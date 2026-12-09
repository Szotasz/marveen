import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { MAIN_AGENT_ID, PROJECT_ROOT } from '../config.js'
import { readEnvFile } from '../env.js'
import { createAgentMessage, getAgentMessage } from '../db.js'
import { detectPaneState, paneTurnInFlight } from '../pane-state.js'
import { agentDir, readAgentEngineConfigSafe, readAgentRunAsUser } from './agent-config.js'
import { agentSessionName, capturePaneAsync } from './agent-process.js'
import { MAIN_CHANNELS_SESSION } from './main-agent.js'
import { configDirFor } from './main-transcript-root.js'
import { projectsDirFor } from './active-model.js'
import { codexRolloutFiles, codexSessionDirsFor } from './codex-transcript-root.js'
import { gatherGateInputs } from './context-restart-gate-runner.js'
import { readAgentTeam } from './agent-team.js'
import type { TurnCheckRequest } from './delivery-turn-check.js'
import { DeliveryProgressWatcher, formatDeliveryProgressAlert, type DeliveryProgressDeps } from './delivery-progress-watch.js'
import { readDeliveryProgressFiles } from './delivery-progress-reader.js'
import { selectCodexProgressFiles } from './delivery-progress-session.js'

const MARKER = '[DELIVERY-PROGRESS]'
const KEYS = ['DELIVERY_PROGRESS_GUARD_ENABLED', 'DELIVERY_PROGRESS_GRACE_SEC', 'DELIVERY_PROGRESS_ALERT_WINDOW_MIN']
// Strict opt-in: only the exact string "1" enables observations. Unset, empty,
// "0", "true", "yes" and "01" are all disabled.
const observationsEnabled = (env: ReturnType<typeof readEnvFile>) => env.DELIVERY_PROGRESS_GUARD_ENABLED === '1'
// Fixed metadata prefix; the trailing group is the sentence checked by regeneration.
const ALERT_SHAPE = /^\[DELIVERY-PROGRESS\] agent=([A-Za-z0-9][A-Za-z0-9_.-]{0,80}) msgId=(\d+) reason=([a-z-]+) age=(\d+) (.*)$/
const unknown = () => ({ pending: null, ownAlert: false, progress: 'unknown' as const, lastTurnActivityMs: null })
const workingDir = (agent: string) => agent === MAIN_AGENT_ID ? PROJECT_ROOT : agentDir(agent)
const leaderFor = (agent: string) => {
  const leader = readAgentTeam(agent).reportsTo ?? MAIN_AGENT_ID
  return leader === agent ? null : leader
}

// Across recipients, at most two bounded transcript reads may occupy memory.
let reading = 0
const readers: Array<() => void> = []
async function withReadSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (reading < 2) reading++
  else {
    if (readers.length >= 128) throw new Error('delivery observation capacity')
    await new Promise<void>(resolve => readers.push(resolve))
  }
  try { return await fn() }
  finally {
    const next = readers.shift()
    if (next) next()
    else reading--
  }
}

export const deliveryProgressRuntimeDeps: DeliveryProgressDeps = {
  now: () => Date.now(),
  async read(req) {
    if (!observationsEnabled(readEnvFile(KEYS))) {
      resetDeliveryProgressRuntime()
      return unknown()
    }
    const message = getAgentMessage(req.msgId)
    // Immutable identity/closure evidence: a missing row or a row addressed
    // elsewhere can never become an alert, so it is terminal, not unknown.
    if (!message || message.to_agent !== req.agent) return { ...unknown(), pending: false }
    if (message.status === 'done' || message.status === 'failed') return { ...unknown(), pending: false }
    if (message.from_agent === 'system' && message.content.startsWith(MARKER)) return { ...unknown(), ownAlert: true }
    if (message.status !== 'delivered') return unknown()
    return withReadSlot(async () => {
      // A queued read must not begin discovery after the guard was disabled
      // while it waited for a shared reader slot.
      if (!observationsEnabled(readEnvFile(KEYS))) {
        resetDeliveryProgressRuntime()
        return unknown()
      }
      const engine = readAgentEngineConfigSafe(req.agent).engine
      let paths: string[]
      if (engine === 'codex') {
        const files = await codexRolloutFiles(await codexSessionDirsFor(req.agent))
        const candidates = files.filter(f => f.mtimeMs >= req.sentAtMs - 5000).sort((a, b) => b.mtimeMs - a.mtimeMs)
        paths = await selectCodexProgressFiles(candidates.map(f => f.path), workingDir(req.agent))
      } else {
        const dir = projectsDirFor(workingDir(req.agent), configDirFor(req.agent))
        const files = await readdir(dir)
        const candidates = []
        for (const name of files) {
          if (!name.endsWith('.jsonl')) continue
          const path = join(dir, name)
          try {
            const info = await stat(path)
            if (info.mtimeMs >= req.sentAtMs - 5000) candidates.push({ path, mtimeMs: info.mtimeMs })
          } catch { /* An unreadable candidate cannot prove progress. */ }
        }
        paths = candidates.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 8).map(f => f.path)
      }
      const evidence = await readDeliveryProgressFiles(paths, engine === 'codex' ? 'codex' : 'claude', req.msgId, req.sentAtMs)
      return { pending: true, ownAlert: false, ...evidence }
    })
  },
  async pane(agent) {
    const text = await capturePaneAsync(agent === MAIN_AGENT_ID ? MAIN_CHANNELS_SESSION : agentSessionName(agent))
    if (text == null) return { text: null, state: 'unknown', turnInFlight: null }
    const observed = detectPaneState(text)
    return { text, state: observed === 'idle' || observed === 'busy' ? observed : 'unknown', turnInFlight: paneTurnInFlight(text) }
  },
  async children(agent) {
    // The existing probe understands Claude only. Unknown never authorizes a
    // technical-stall diagnosis; refusal remains an independent observation.
    if (readAgentEngineConfigSafe(agent).engine !== 'claude' || readAgentRunAsUser(agent)) return null
    return gatherGateInputs(agent, Date.now()).inputs.hasChildProcesses
  },
  leader: leaderFor,
  notify(leader, content) {
    if (!observationsEnabled(readEnvFile(KEYS))) {
      resetDeliveryProgressRuntime()
      throw new Error('delivery observation disabled')
    }
    // Parse the fixed metadata, then regenerate the whole alert and compare:
    // only the exact generated shape passes, so no altered or appended text
    // and no reason label outside the fixed set can ride on this marker.
    const fields = ALERT_SHAPE.exec(content)
    if (!fields) throw new Error('invalid delivery observation')
    const agent = fields[1]
    if (formatDeliveryProgressAlert(agent, Number(fields[2]), fields[3], Number(fields[4])) !== content) {
      throw new Error('invalid delivery observation')
    }
    const message = getAgentMessage(Number(fields[2]))
    // Recheck the mutable row and leader after asynchronous observations.
    if (!message || message.status !== 'delivered' || message.to_agent !== agent) return false
    if (leaderFor(agent) !== leader) throw new Error('delivery leader changed')
    createAgentMessage('system', leader, content)
    return true
  },
}

let watcher: DeliveryProgressWatcher | null = null
const bounded = (raw: string | undefined, fallback: number, min: number, max: number) => {
  const n = raw && /^\d+$/.test(raw) ? Number(raw) : NaN
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
}

/** Additional observation only; the existing arrival check remains intact. */
export function scheduleDeliveryProgressCheck(req: TurnCheckRequest): void {
  try {
    const env = readEnvFile(KEYS)
    if (!observationsEnabled(env)) { resetDeliveryProgressRuntime(); return }
    if (req.host !== null) return
    watcher ??= new DeliveryProgressWatcher(deliveryProgressRuntimeDeps, {
      graceMs: bounded(env.DELIVERY_PROGRESS_GRACE_SEC, 300, 30, 7200) * 1000,
      cooldownMs: bounded(env.DELIVERY_PROGRESS_ALERT_WINDOW_MIN, 30, 1, 1440) * 60_000,
      pollMs: 60_000, maxAgeMs: 86_400_000, maxAgents: 128, maxMessages: 32,
    })
    for (const msgId of req.msgIds.slice(0, 32)) watcher.schedule({ agent: req.toAgent, msgId, sentAtMs: req.sentAtMs, local: true })
  } catch { /* Observation must never interrupt delivery. */ }
}

export function resetDeliveryProgressRuntime(): void {
  watcher?.dispose()
  watcher = null
}
