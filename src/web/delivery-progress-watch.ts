import { assessDeliveryStall, type DeliveryProgress } from './delivery-progress-guard.js'
import { classifyDeliveryPaneRefusal } from './delivery-refusal-banner.js'

export interface DeliveryProgressRequest { agent: string; msgId: number; sentAtMs: number; local: boolean }
export interface DeliveryProgressEvidence {
  pending: boolean | null
  ownAlert: boolean
  progress: DeliveryProgress
  lastTurnActivityMs: number | null
}
export interface DeliveryPaneSnapshot {
  state: 'idle' | 'busy' | 'unknown' | 'dead'
  text: string | null
  turnInFlight: boolean | null
}
export interface DeliveryProgressDeps {
  now(): number
  read(req: DeliveryProgressRequest): Promise<DeliveryProgressEvidence>
  pane(agent: string): Promise<DeliveryPaneSnapshot>
  children(agent: string): Promise<boolean | null>
  leader(agent: string): string | null
  notify(leader: string, content: string): Promise<boolean | void> | boolean | void
}
export interface DeliveryProgressConfig {
  graceMs: number
  cooldownMs: number
  pollMs: number
  maxAgeMs: number
  maxAgents: number
  maxMessages: number
}
export interface DeliveryProgressCheckResult {
  outcome: string
  terminal: boolean
  lastAlertAtMs: number | null
  /** Present only when a delivered alert could not read a valid completion clock. */
  deferredCooldown?: boolean
}

const AGENT_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$/
const MARKER = '[DELIVERY-PROGRESS]'

/** Fixed diagnostic labels only; never assembled from input values. */
export type DeliveryProgressAlertReason = 'model-refusal' | 'pane-refusal' | 'idle-no-activity' | 'stalled'

// Constant English sentences: what was observed, that the observation changed
// nothing, and where to look. They never ask for or authorize a retry or
// restart, and never carry transcript, pane or message content.
const DIAGNOSTIC_TAIL =
  ' This is a diagnostic only: no session or message state was changed. ' +
  'Inspect the recipient transcript and the current session. ' +
  'This is not a request to restart or retry anything.'
const DIAGNOSTIC: Record<DeliveryProgressAlertReason, string> = {
  'model-refusal': 'The recipient model refused this delivered message.' + DIAGNOSTIC_TAIL,
  'pane-refusal': 'The idle recipient pane shows a refusal banner.' + DIAGNOSTIC_TAIL,
  'idle-no-activity': 'The recipient is idle and this delivered message has not started processing.' + DIAGNOSTIC_TAIL,
  stalled: 'The recipient is idle and this delivered message has not started processing.' + DIAGNOSTIC_TAIL,
}

/**
 * The whole alert: the four-field metadata prefix followed by one constant
 * sentence. The runtime validator regenerates and compares the full text, so
 * nothing else can be sent under this marker. Only fixed reason labels are
 * emitted; any other value degrades to the generic label.
 */
export function formatDeliveryProgressAlert(
  agent: string,
  msgId: number,
  reason: string,
  ageSeconds: number,
): string {
  const safeReason: DeliveryProgressAlertReason =
    reason === 'model-refusal' || reason === 'pane-refusal' || reason === 'idle-no-activity' ? reason : 'stalled'
  const age = Number.isFinite(ageSeconds) ? Math.max(0, Math.floor(ageSeconds)) : 0
  return `${MARKER} agent=${agent} msgId=${msgId} reason=${safeReason} age=${age} ${DIAGNOSTIC[safeReason]}`
}

const MIN_POLL_MS = 1000
const MAX_AGE_CAP_MS = 24 * 60 * 60 * 1000
const MAX_TIMER_MS = 0x7fffffff
const MAX_QUEUE_SCAN = 32

const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0
const isMsgId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const isAgent = (value: unknown): value is string =>
  typeof value === 'string' && AGENT_RE.test(value)
const result = (outcome: string, terminal: boolean, lastAlertAtMs: number | null) =>
  ({ outcome, terminal, lastAlertAtMs })
const retryUnknown = (lastAlertAtMs: number | null) => result('unknown', false, lastAlertAtMs)
const freshTime = (deps: DeliveryProgressDeps): number | null => {
  try {
    const value = deps.now()
    return isTime(value) ? value : null
  } catch {
    return null
  }
}

async function attemptAlert(
  req: DeliveryProgressRequest,
  deps: DeliveryProgressDeps,
  cooldownMs: number,
  lastAlertAtMs: number | null,
  reason: string,
): Promise<DeliveryProgressCheckResult> {
  let leader: string | null
  try {
    leader = deps.leader(req.agent)
  } catch {
    return retryUnknown(lastAlertAtMs)
  }
  // Injected leader only: never self, never an owner fallback.
  if (!isAgent(leader) || leader === req.agent) return result('no-leader', false, lastAlertAtMs)
  // Observation may have waited on a shared reader slot: evaluate cooldown
  // with a fresh valid clock immediately before sending.
  const sendNow = freshTime(deps)
  if (sendNow === null) return retryUnknown(lastAlertAtMs)
  if (lastAlertAtMs !== null && isTime(lastAlertAtMs) && sendNow - lastAlertAtMs < cooldownMs) {
    return result('cooldown', false, lastAlertAtMs)
  }
  // Same message and reason may legitimately alert again after the recipient
  // cooldown: the diagnostic is deliberately repeatable, never escalating.
  const content = formatDeliveryProgressAlert(req.agent, req.msgId, reason, (sendNow - req.sentAtMs) / 1000)
  let notified: boolean | void
  try {
    notified = await deps.notify(leader, content)
  } catch {
    return retryUnknown(lastAlertAtMs)
  }
  // Explicit false means the runtime rechecked the mutable row and skipped.
  if (notified === false) return result('skipped', true, lastAlertAtMs)
  // Cooldown starts when delivery actually completed, not when the check began.
  const deliveredAt = freshTime(deps)
  // Never fall back to the pre-send clock: an asynchronous send can outlast the
  // cooldown. The watcher anchors the full cooldown at the next valid clock.
  if (deliveredAt === null) return { outcome: 'alerted', terminal: false, lastAlertAtMs, deferredCooldown: true }
  return result('alerted', false, deliveredAt)
}

export async function checkDeliveryProgress(
  req: DeliveryProgressRequest,
  deps: DeliveryProgressDeps,
  config: DeliveryProgressConfig,
  lastAlertAtMs: number | null,
): Promise<DeliveryProgressCheckResult> {
  try {
    if (!req || !isAgent(req.agent) || !isMsgId(req.msgId) || !isTime(req.sentAtMs) || typeof req.local !== 'boolean') {
      return result('invalid-request', true, lastAlertAtMs)
    }
    if (!req.local) return result('remote', true, lastAlertAtMs)
    if (!config || !isTime(config.graceMs) || config.graceMs <= 0 || !isTime(config.cooldownMs)) {
      return retryUnknown(lastAlertAtMs)
    }
    const now = deps.now()
    if (!isTime(now)) return retryUnknown(lastAlertAtMs)
    const ageMs = now - req.sentAtMs
    if (ageMs < 0) return retryUnknown(lastAlertAtMs)

    const evidence = await deps.read(req)
    if (!evidence || typeof evidence !== 'object') return retryUnknown(lastAlertAtMs)
    if (evidence.pending === false) return result('closed', true, lastAlertAtMs)
    if (evidence.ownAlert === true) return result('own-alert', true, lastAlertAtMs)
    if (evidence.progress === 'progress') return result('progress', true, lastAlertAtMs)
    if (evidence.pending !== true) return retryUnknown(lastAlertAtMs)

    const progress = evidence.progress
    if (progress === 'unseen') return result('unseen', false, lastAlertAtMs)
    if (progress !== 'waiting' && progress !== 'model-refusal') return retryUnknown(lastAlertAtMs)
    if (ageMs < config.graceMs) return result('not-due', false, lastAlertAtMs)

    const pane = await deps.pane(req.agent)
    if (!pane || !['idle', 'busy', 'dead', 'unknown'].includes(pane.state)) {
      return retryUnknown(lastAlertAtMs)
    }
    if (pane.state !== 'idle') return result(`pane-${pane.state}`, false, lastAlertAtMs)
    if (pane.turnInFlight !== false) {
      return result(pane.turnInFlight === true ? 'turn-in-flight' : 'turn-unknown', false, lastAlertAtMs)
    }

    const paneRefusal = classifyDeliveryPaneRefusal(typeof pane.text === 'string' ? pane.text : null)
    // Independent diagnostic: no child-process or activity proof required.
    if (progress === 'model-refusal' || paneRefusal) {
      return await attemptAlert(
        req, deps, config.cooldownMs, lastAlertAtMs,
        progress === 'model-refusal' ? 'model-refusal' : 'pane-refusal',
      )
    }

    const child = await deps.children(req.agent)
    const assessment = assessDeliveryStall({
      pending: true,
      local: true,
      nowMs: now,
      sentAtMs: req.sentAtMs,
      graceMs: config.graceMs,
      paneState: 'idle',
      turnInFlight: false,
      hasChildProcesses: child === true ? true : child === false ? false : null,
      lastTurnActivityMs:
        isTime(evidence.lastTurnActivityMs) && evidence.lastTurnActivityMs > 0
          ? evidence.lastTurnActivityMs
          : null,
      progress,
      paneRefusal,
    })
    if (assessment.kind !== 'stalled') return result(assessment.kind, false, lastAlertAtMs)
    return await attemptAlert(req, deps, config.cooldownMs, lastAlertAtMs, assessment.reason)
  } catch {
    return retryUnknown(lastAlertAtMs)
  }
}

interface QueueEntry {
  req: DeliveryProgressRequest
  seq: number
  checked: boolean
  retryAt: number | null
}
interface AgentState {
  agent: string
  queue: QueueEntry[]
  timer: ReturnType<typeof setTimeout> | null
  checking: boolean
  lastAlertAtMs: number | null
  /** An unclocked delivery: no check runs until a valid clock anchors its cooldown. */
  deferredCooldown: boolean
}

const clampCount = (value: unknown, max: number, fallback: number) =>
  typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(0, Math.floor(value)))
    : fallback

function normalizeConfig(config: DeliveryProgressConfig): DeliveryProgressConfig {
  const c = config ?? ({} as DeliveryProgressConfig)
  const timesValid = isTime(c.graceMs) && c.graceMs > 0 && isTime(c.cooldownMs)
  return {
    // Invalid timing config must never become alert-capable by defaulting.
    graceMs: timesValid ? c.graceMs : 0,
    cooldownMs: timesValid ? c.cooldownMs : 0,
    pollMs: Math.max(MIN_POLL_MS, isTime(c.pollMs) && c.pollMs > 0 ? c.pollMs : MIN_POLL_MS),
    maxAgeMs: Math.min(MAX_AGE_CAP_MS, isTime(c.maxAgeMs) ? c.maxAgeMs : MAX_AGE_CAP_MS),
    maxAgents: clampCount(c.maxAgents, 128, 16),
    maxMessages: clampCount(c.maxMessages, 32, 8),
  }
}

export class DeliveryProgressWatcher {
  private readonly deps: DeliveryProgressDeps
  private readonly config: DeliveryProgressConfig
  private readonly agents = new Map<string, AgentState>()
  private seq = 0
  private disposed = false

  constructor(deps: DeliveryProgressDeps, config: DeliveryProgressConfig) {
    this.deps = deps
    this.config = normalizeConfig(config)
  }

  /** Queue only: no read/pane/children/leader/notify observation. */
  schedule(req: DeliveryProgressRequest): boolean {
    try {
      if (this.disposed) return false
      if (!req || !isAgent(req.agent) || !isMsgId(req.msgId) || !isTime(req.sentAtMs) || req.local !== true) {
        return false
      }
      let state = this.agents.get(req.agent)
      if (state) {
        if (state.queue.some(entry => entry.req.msgId === req.msgId)) return false
        if (state.queue.length >= this.config.maxMessages) return false
      } else {
        // Reclaim slots from empty states whose cooldown is over before applying the cap.
        const now = this.now()
        for (const existing of this.agents.values()) this.releaseIfIdle(existing, now)
        if (this.agents.size >= this.config.maxAgents || this.config.maxMessages === 0) return false
        state = { agent: req.agent, queue: [], timer: null, checking: false, lastAlertAtMs: null, deferredCooldown: false }
        this.agents.set(req.agent, state)
      }
      const entry: QueueEntry = {
        req: { agent: req.agent, msgId: req.msgId, sentAtMs: req.sentAtMs, local: true },
        seq: this.seq++,
        checked: false,
        retryAt: null,
      }
      state.queue.push(entry)
      state.queue.sort((a, b) => a.req.sentAtMs - b.req.sentAtMs || a.seq - b.seq)
      if (state.queue[0] === entry) {
        // A new oldest request gets its own first check; do not fire an older retry early.
        if (state.timer !== null) clearTimeout(state.timer)
        state.timer = null
      }
      if (state.timer === null && !state.checking) this.armNext(state)
      return true
    } catch {
      return false
    }
  }

  dispose(): void {
    this.disposed = true
    for (const state of this.agents.values()) {
      if (state.timer !== null) clearTimeout(state.timer)
      state.timer = null
    }
    this.agents.clear()
  }

  private now(): number | null {
    try {
      const value = this.deps.now()
      return isTime(value) ? value : null
    } catch {
      return null
    }
  }

  // Empty queues keep an unexpired recipient cooldown, but never a timer.
  private releaseIfIdle(state: AgentState, now: number | null): void {
    if (state.queue.length > 0 || state.timer !== null || state.checking) return
    if (this.agents.get(state.agent) !== state) return
    // An unresolved deferred cooldown is never reclaimed: unknown time cannot
    // show it elapsed, and a valid clock anchors it like any other cooldown.
    if (state.deferredCooldown) {
      if (now === null) return
      state.lastAlertAtMs = now
      state.deferredCooldown = false
    }
    if (state.lastAlertAtMs === null) {
      this.agents.delete(state.agent)
      return
    }
    if (now !== null && now - state.lastAlertAtMs >= this.config.cooldownMs) {
      this.agents.delete(state.agent)
    }
  }

  /**
   * Earliest next-eligible entry in the bounded queue. A checked entry whose
   * retry time could not be recorded because the clock was unavailable gets a
   * finite retry at least one poll away once valid time returns.
   */
  private selectNext(state: AgentState, now: number): { entry: QueueEntry; eligibleAt: number } | null {
    let best: QueueEntry | null = null
    let bestAt = 0
    const limit = Math.min(state.queue.length, MAX_QUEUE_SCAN)
    for (let i = 0; i < limit; i++) {
      const entry = state.queue[i]
      let eligibleAt: number
      if (!entry.checked) {
        eligibleAt = entry.req.sentAtMs + this.config.graceMs
      } else {
        if (entry.retryAt === null) entry.retryAt = now + this.config.pollMs
        eligibleAt = entry.retryAt
      }
      // Strict comparison keeps original queue (send) order for ties.
      if (best === null || eligibleAt < bestAt) {
        best = entry
        bestAt = eligibleAt
      }
    }
    return best === null ? null : { entry: best, eligibleAt: bestAt }
  }

  private armNext(state: AgentState): void {
    const now = this.now()
    if (now === null) {
      this.arm(state, this.config.pollMs)
      return
    }
    const next = this.selectNext(state, now)
    if (!next) return
    this.arm(state, next.eligibleAt - now)
  }

  private arm(state: AgentState, delayMs: number): void {
    if (this.disposed || state.checking || state.queue.length === 0 || state.timer !== null) return
    if (this.agents.get(state.agent) !== state) return
    const now = this.now()
    let delay =
      typeof delayMs === 'number' && Number.isFinite(delayMs) ? Math.floor(delayMs) : this.config.pollMs
    if (now === null) {
      delay = Math.max(delay, this.config.pollMs)
    } else {
      const expiresIn = state.queue[0].req.sentAtMs + this.config.maxAgeMs - now
      delay = Math.min(delay, Math.max(0, Math.floor(expiresIn)))
      // Re-evaluate the bounded queue at poll cadence so a long retry/cooldown
      // on one row cannot hide a newer row that becomes eligible meanwhile.
      delay = Math.min(delay, this.config.pollMs)
    }
    const timer = setTimeout(() => {
      state.timer = null
      void this.tick(state).catch(() => {})
    }, Math.min(Math.max(0, delay), MAX_TIMER_MS))
    if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
      const unref = (timer as { unref?: unknown }).unref
      if (typeof unref === 'function') unref.call(timer)
    }
    state.timer = timer
  }

  private guardedDeps(): DeliveryProgressDeps {
    const guard = <T,>(fn: () => T): T => {
      if (this.disposed) throw new Error('delivery watcher disposed')
      return fn()
    }
    return {
      now: () => guard(() => this.deps.now()),
      read: req => guard(() => this.deps.read(req)),
      pane: agent => guard(() => this.deps.pane(agent)),
      children: agent => guard(() => this.deps.children(agent)),
      leader: agent => guard(() => this.deps.leader(agent)),
      notify: (leader, content) => guard(() => this.deps.notify(leader, content)),
    }
  }

  private async tick(state: AgentState): Promise<void> {
    if (this.disposed || state.checking || this.agents.get(state.agent) !== state) return
    const now = this.now()
    if (now === null) {
      // Unknown time cannot establish eligibility or authorize an alert.
      this.arm(state, this.config.pollMs)
      return
    }
    // First valid clock after an unclocked delivery anchors the full recipient
    // cooldown before any further check (and so any alert) may run.
    if (state.deferredCooldown) {
      state.lastAlertAtMs = now
      state.deferredCooldown = false
    }
    state.queue = state.queue.filter(entry => now - entry.req.sentAtMs < this.config.maxAgeMs)
    if (state.queue.length === 0) {
      this.releaseIfIdle(state, now)
      return
    }

    const next = this.selectNext(state, now)
    if (!next) return
    if (now < next.eligibleAt) {
      this.arm(state, next.eligibleAt - now)
      return
    }

    const entry = next.entry
    entry.checked = true
    state.checking = true
    let checked: DeliveryProgressCheckResult
    try {
      checked = await checkDeliveryProgress(entry.req, this.guardedDeps(), this.config, state.lastAlertAtMs)
    } catch {
      checked = retryUnknown(state.lastAlertAtMs)
    } finally {
      state.checking = false
    }
    if (this.disposed || this.agents.get(state.agent) !== state) return

    if (checked.deferredCooldown === true) state.deferredCooldown = true
    if (checked.lastAlertAtMs !== null) state.lastAlertAtMs = checked.lastAlertAtMs
    if (checked.terminal) {
      const index = state.queue.indexOf(entry)
      if (index >= 0) state.queue.splice(index, 1)
    } else {
      const nowAfter = this.now()
      let delay = this.config.pollMs
      if (checked.outcome === 'alerted' || checked.outcome === 'cooldown') {
        if (nowAfter !== null && state.lastAlertAtMs !== null) {
          delay = Math.max(delay, this.config.cooldownMs - (nowAfter - state.lastAlertAtMs))
        }
      }
      entry.retryAt = nowAfter === null ? null : nowAfter + delay
    }
    if (state.queue.length === 0) {
      this.releaseIfIdle(state, this.now())
      return
    }
    this.armNext(state)
  }
}
