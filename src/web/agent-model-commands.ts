// `/model <agent> ...`: effort and ultracode for ONE named agent, from the owner chat (AGENTEFFORT1211).
//
//   /model <ügynök>                             -> what that agent runs on (effort, ultracode)
//   /model <ügynök> <low|medium|high|xhigh|max> -> persistent effort (AGENT_EFFORT_LEVEL entry, next start)
//   /model <ügynök> default                     -> its own entry removed (back to the '*' entry, if any)
//   /model <ügynök> ultracode on [<idő>|keep]   -> ultracode for a window (default 2 h), see agent-ultracode.ts
//   /model <ügynök> ultracode off               -> ultracode off now
//
// The plain /model forms (main agent, temporary hold) are unchanged; this entry claims only a first word that is a
// known agent and NOT a model choice, an effort level, a time or a /model keyword, so no existing line changes
// meaning. The write entry is a registry WRITE: owner chat, Telegram inbound evidence, main session only
// (routes/commands.ts), exactly like /model.

import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { MAIN_AGENT_ID, PROJECT_ROOT } from '../config.js'
import { logger } from '../logger.js'
import { registerCommand, type CommandContext } from './commands.js'
import {
  EFFORT_LEVELS, parseHold, readModelChoices, setEffort, withRetry, readHold, writeHold, clearHold, scheduleHoldExpiry,
  MODEL_CHOICES_FILE, MODEL_HOLD_FILE, type StepResult,
} from './main-model.js'
import { readConfiguredMainModel } from './channel-monitor.js'
import { isKnownAgent, listAllAgentNames, readAgentRemoteConfig } from './agent-config.js'
import { AGENT_NAME_RE } from '../config-registry.js'
import { readAgentEffort, writeAgentEffort, effortWhenText, isEffortLevel } from './agent-effort.js'
import {
  ultracodeOn, ultracodeOff, sweepUltracode, ultracodeStatusLine, ultracodeView, readUltracodeState, startTicksFromProcStat,
  ULTRACODE_FILE, ULTRACODE_DEFAULT_MINUTES,
  type UltracodeDeps,
} from './agent-ultracode.js'
import { agentRunState, agentSessionName, capturePane, panePidOf, mainAgentConfigDirIfSeparate } from './agent-process.js'
import { MAIN_CHANNELS_SESSION } from './main-agent.js'
import { gatherGateInputs, sendSlashCommand } from './context-restart-gate-runner.js'
import { switchVerdict, humanBusy } from './session-control.js'
import { notifyChannel } from '../notify.js'
import { listScheduledTasks } from './scheduled-tasks-io.js'

// ---- parsing ------------------------------------------------------------------------------------------------------

/** Words the plain /model forms own: an agent with such a name is reached through the dashboard, not this command. */
const RESERVED = new Set(['set', 'back', 'default', 'details', 'effort', 'keep', 'ultracode', 'on', 'off'])

/**
 * The agent a first /model word names, canonical case, or null: not an agent, or a word the plain /model already
 * reads (a model choice by name or id, an effort level, a time, a keyword). `choices` are the model-choice names and
 * ids, lowercase.
 */
export function agentTarget(word: string | undefined, choices: string[], agents: string[]): string | null {
  if (!word) return null
  const w = word.trim()
  const lw = w.toLowerCase()
  if (!AGENT_NAME_RE.test(w) || RESERVED.has(lw) || choices.includes(lw) || isEffortLevel(lw)) return null
  const hold = parseHold(lw)
  if (hold !== null && hold !== undefined) return null
  const exact = agents.find((a) => a === w)
  if (exact) return exact
  const ci = agents.filter((a) => a.toLowerCase() === lw)
  return ci.length === 1 ? ci[0] : null
}

export type AgentModelArgs =
  | { kind: 'show'; agent: string }
  | { kind: 'effort'; agent: string; level: string | null }
  | { kind: 'ultracode-on'; agent: string; minutes: number | 'keep' | undefined }
  | { kind: 'ultracode-off'; agent: string }

export function agentModelUsage(agent = '<ügynök>'): string {
  return `Használat: /model ${agent} <${EFFORT_LEVELS.join('|')}> (tartós) · /model ${agent} default · /model ${agent} ultracode on [<idő>|keep] · /model ${agent} ultracode off`
}

/** args[0] is the agent (already resolved by agentTarget). A string is the refusal to send back. */
export function parseAgentModelArgs(agent: string, rest: string[]): AgentModelArgs | string {
  const a = rest.map((x) => x.trim().toLowerCase()).filter((x) => x !== '')
  // "/model vince effort xhigh" = "/model vince xhigh", as on the plain form
  const r = a[0] === 'effort' ? a.slice(1) : a
  if (r.length === 0) return a.length === 0 ? { kind: 'show', agent } : agentModelUsage(agent)
  if (r[0] === 'ultracode') {
    const sw = r[1]
    if (sw === 'off') return r.length === 2 ? { kind: 'ultracode-off', agent } : `Az „ultracode off” után nem jár semmi. ${agentModelUsage(agent)}`
    if (sw !== 'on') return `Mondd ki: /model ${agent} ultracode on [<idő>|keep] vagy /model ${agent} ultracode off.`
    if (r.length > 3) return agentModelUsage(agent)
    if (r.length === 2) return { kind: 'ultracode-on', agent, minutes: undefined }
    const hold = parseHold(r[2])
    if (hold === null || hold === undefined) return `Nem értem az időt: „${rest[rest.length - 1]}”. Pl. 30m, 2h, keep.`
    return { kind: 'ultracode-on', agent, minutes: hold }
  }
  if (r.length > 1) {
    const hold = parseHold(r[1])
    if (isEffortLevel(r[0]) && hold !== null && hold !== undefined) {
      return `Ügynökre az effort tartós, időt nem kap; idő csak az ultracode-hoz jár (pl. /model ${agent} ultracode on 2h).`
    }
    return agentModelUsage(agent)
  }
  if (r[0] === 'default') return { kind: 'effort', agent, level: null }
  if (isEffortLevel(r[0])) return { kind: 'effort', agent, level: r[0] }
  return `Nem értem: „${rest[0]}”. Ügynöknek itt csak effortot és ultracode-ot állítok; a modellje a dashboardon váltható. ${agentModelUsage(agent)}`
}

// ---- live wiring --------------------------------------------------------------------------------------------------

function sessionOf(agent: string): string {
  return agent === MAIN_AGENT_ID ? MAIN_CHANNELS_SESSION : agentSessionName(agent)
}

/**
 * The pane process of a session: "<pane pid>:<its start time>" (Linux: the start ticks from /proc/<pid>/stat; elsewhere
 * `ps -o lstart=`), so a respawn (`respawn-pane -k` keeps the tmux session) and a reused pid both read as new. Null when
 * the pane cannot be read.
 */
export function sessionIdentityOf(session: string, pidOf: (s: string) => number | null = panePidOf): string | null {
  const pid = pidOf(session)
  if (pid === null) return null
  let start: string | null = null
  try {
    start = startTicksFromProcStat(readFileSync(`/proc/${pid}/stat`, 'utf-8'))
  } catch {
    try { start = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf-8', timeout: 3000 }).trim() || null } catch { start = null }
  }
  return `${pid}:${start ?? '?'}`
}

let ultracodeTimer: ReturnType<typeof setTimeout> | null = null

export function scheduleUltracodeExpiry(untilMs: number | null, nowMs = Date.now()): void {
  if (ultracodeTimer) { clearTimeout(ultracodeTimer); ultracodeTimer = null }
  if (untilMs === null) return
  // setTimeout caps at ~24.8 days; a longer (keep-free) window is re-armed by the sweep.
  const delay = Math.min(Math.max(0, untilMs - nowMs) + 1000, 2 ** 31 - 1)
  ultracodeTimer = setTimeout(() => {
    ultracodeTimer = null
    sweepUltracode(Date.now(), liveUltracodeDeps).catch((err) => logger.warn({ err }, 'agent-ultracode: expiry sweep failed'))
  }, delay)
  ultracodeTimer.unref?.()
}

export const liveUltracodeDeps: UltracodeDeps = {
  now: () => Date.now(),
  file: ULTRACODE_FILE,
  runState: (agent) => {
    if (agent === MAIN_AGENT_ID) return capturePane(MAIN_CHANNELS_SESSION) !== null ? 'running' : 'stopped'
    if (readAgentRemoteConfig(agent).host) return 'remote'
    return agentRunState(agent) === 'running' ? 'running' : 'stopped'
  },
  sessionId: (agent) => sessionIdentityOf(sessionOf(agent)),
  exists: (agent) => isKnownAgent(agent),
  quiet: (agent, nowMs) => {
    const { cfg, inputs } = gatherGateInputs(agent, nowMs)
    return switchVerdict(inputs, cfg)
  },
  send: (agent, command) => sendSlashCommand(sessionOf(agent), command),
  pane: (agent) => capturePane(sessionOf(agent)),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  notify: (text) => notifyChannel(text),
  humanBusy,
  scheduleExpiry: (untilMs) => scheduleUltracodeExpiry(untilMs),
  // command-type tasks run a shell command, not a model turn: they are not affected
  scheduledTasksFor: (agent) => {
    try {
      return listScheduledTasks().filter((t) => t.enabled && t.agent === agent && t.type !== 'command').map((t) => t.name)
    } catch { return [] }
  },
}

/** At boot: re-arm the expiry timer from entries that survived the restart. */
export function armUltracodeExpiryFromFile(file: string = ULTRACODE_FILE): void {
  const now = Date.now()
  const ends = Object.values(readUltracodeState(file).state).filter((e) => e.on && e.until !== null).map((e) => e.until as number)
  if (ends.length) scheduleUltracodeExpiry(Math.min(...ends), now)
}

function choiceWords(): string[] {
  try {
    const list = readModelChoices(MODEL_CHOICES_FILE, readConfiguredMainModel(PROJECT_ROOT))
    return list.choices.flatMap((c) => [c.name.toLowerCase(), c.id.toLowerCase()])
  } catch { return [] }
}

function agentWords(): string[] {
  try { return [MAIN_AGENT_ID, ...listAllAgentNames()] } catch { return [MAIN_AGENT_ID] }
}

function resolveTarget(word: string | undefined): string | null {
  const a = agentTarget(word, choiceWords(), agentWords())
  return a && isKnownAgent(a) ? a : null
}

// ---- running the forms --------------------------------------------------------------------------------------------

export function agentModelShowText(agent: string, nowMs: number): string {
  const e = readAgentEffort(agent)
  const effort = e.own ? `${e.own} (saját)` : e.effective ? `${e.effective} (a * szerint)` : 'nincs beállítva (a Claude Code alapja)'
  const lines = [`${agent}`, `Effort: ${effort}`, `Ultracode: ${ultracodeStatusLine(agent, nowMs) ?? 'ki'}`]
  if (agent === MAIN_AGENT_ID && !mainAgentConfigDirIfSeparate()) lines.push('(A fő ügynöknél a tartós effort csak saját config-gyökérrel jut el az induláshoz.)')
  lines.push(agentModelUsage(agent))
  return lines.join('\n')
}

/**
 * Drops the effort part of the main agent's /model hold: an effort-only hold goes (and its expiry timer), a model hold
 * keeps its model and its model revert. Returns the effort that was held, or null (no hold, no effort in it, or an
 * unreadable hold file, which is left alone: the /model status names it).
 */
export function dropEffortHold(holdFile: string, schedule: (untilMs: number | null) => void = scheduleHoldExpiry): string | null {
  const { state } = readHold(holdFile)
  if (!state || state.effort === null) return null
  if (state.model === null) {
    clearHold(holdFile)
    schedule(null)
  } else {
    writeHold(holdFile, { ...state, effort: null, revert_effort: null })
  }
  logger.info({ effort: state.effort, keptModel: state.model }, 'agent-model: the effort part of the main hold dropped by /model <main> <level>')
  return state.effort
}

async function runEffort(ctx: CommandContext, text: string, agent: string, level: string | null): Promise<void> {
  const w = writeAgentEffort(agent, level, 'owner-command')
  if (!w.ok) { await ctx.reply(`Nem állítottam: ${w.error}`); return }
  const lines: string[] = []
  if (level === null) {
    lines.push(w.changed ? `Effort: ${agent} saját beállítása törölve.` : `Effort: ${agent} nem volt saját beállítása.`)
    lines.push(w.now.effective ? `Következő indítástól a * szerinti szint jár neki: ${w.now.effective}.` : 'A dashboard ezután nem nyúl az effortjához.')
    lines.push('A korábban beírt szint az ügynök fájljaiban marad: visszaállni egy szint kifejezett megadásával lehet.')
    await ctx.reply(lines.join('\n'))
    return
  }
  lines.push(w.changed ? `Effort: ${agent} -> ${level} (tartós).` : `Effort: ${agent} már ${level} (tartós), nem változott.`)
  const mainOwn = mainAgentConfigDirIfSeparate() !== null
  lines.push(effortWhenText(agent, mainOwn))
  if (agent === MAIN_AGENT_ID) {
    // A temporary effort hold (/model <effort> 1h) would type its old revert level over this one at expiry (review 9):
    // its effort part goes; a model it holds stays, with its own revert.
    const dropped = dropEffortHold(MODEL_HOLD_FILE)
    if (dropped) lines.push(`A korábbi ideiglenes effort-tartás (${dropped}) törölve: lejáratkor nem állítja vissza.`)
    // The main session's level changes now too, as /model <effort> always did (/effort into the main pane).
    const live: StepResult = await setEffort(level)
    lines.push(live.ok ? `Most is: ${live.text}` : live.text)
    const out = lines.join('\n')
    await ctx.reply(live.ok ? out : withRetry(text, { ...live, text: out }, ctx))
    return
  }
  if (liveUltracodeDeps.runState(agent) === 'running') {
    lines.push('Most fut: a mostani munkamenete a régi szinten marad (az indításkor kapott beállítás rögzíti), amíg újra nem indul; újraindítás: dashboard.')
  }
  await ctx.reply(lines.join('\n'))
}

export async function runAgentModel(ctx: CommandContext, args: string[]): Promise<void> {
  const agent = resolveTarget(args[0])
  if (!agent) { await ctx.reply(`Nincs ilyen ügynök: ${args[0] ?? ''}.`); return }
  const parsed = parseAgentModelArgs(agent, args.slice(1))
  if (typeof parsed === 'string') { await ctx.reply(parsed); return }
  const text = `/model ${args.join(' ')}`
  switch (parsed.kind) {
    case 'show': await ctx.reply(agentModelShowText(agent, ctx.now)); return
    case 'effort': await runEffort(ctx, text, agent, parsed.level); return
    case 'ultracode-on': await ctx.reply((await ultracodeOn(agent, parsed.minutes, liveUltracodeDeps)).text); return
    case 'ultracode-off': await ctx.reply((await ultracodeOff(agent, liveUltracodeDeps)).text); return
  }
}

export function agentModelHelpLines(): string[] {
  return [
    'Ügynökre (a fő ügynökre is, a nevével):',
    '/model <ügynök>                     mire fut: effort, ultracode',
    `/model <ügynök> <${EFFORT_LEVELS.join('|')}>`,
    '                                    tartós effort, a következő indítástól',
    '/model <ügynök> default             a saját effort-beállítás törlése',
    `/model <ügynök> ultracode on [<idő>|keep]`,
    `                                    ultracode (több-ügynökös workflow minden feladatra); alap: ${ULTRACODE_DEFAULT_MINUTES / 60} óra, keep = kikapcsolásig`,
    '/model <ügynök> ultracode off       ultracode ki, most',
  ]
}

// Registered BEFORE the plain /model write entry (builtin-commands.ts): dispatch tries matchers in registration
// order, and the plain entry's matcher takes any first word.
export function registerAgentModelCommands(): void {
  registerCommand({
    name: 'model', kind: 'read', usage: '/model <ügynök>', description: 'egy ügynök effortja és ultracode-ja',
    matches: (args) => args.length === 1 && resolveTarget(args[0]) !== null,
    run: (ctx, args) => runAgentModel(ctx, args),
  })
  registerCommand({
    name: 'model', kind: 'write',
    usage: `/model <ügynök> <${EFFORT_LEVELS.join('|')}>|default|ultracode on [<idő>|keep]|ultracode off`,
    description: 'egy ügynök tartós effortja (következő indítástól), vagy ultracode be (alap 2 óra) / ki',
    matches: (args) => args.length >= 2 && resolveTarget(args[0]) !== null,
    run: (ctx, args) => runAgentModel(ctx, args),
  })
}

// ---- PUT /api/agents/:name/ultracode (the dashboard's toggle) -------------------------------------------------------
//
// The same ultracodeOn / ultracodeOff as the chat command, on the same deps (the route passes liveUltracodeDeps): one
// state file, one busy/pending path, one expiry timer, one restart re-apply, one expiry notice. Only the request shape
// is the dashboard's: { on: true, duration?: "30m" | "1h" | "2h" | ... | "keep" } or { on: false }. The duration uses
// the chat grammar (parseHold: minutes, Nm, Nh, keep; at most 7 days); without one the window is the default 2 hours.

/** The durations the dashboard offers (any parseHold value is accepted, these are the select's options). */
export const ULTRACODE_DASHBOARD_DURATIONS = ['30m', '1h', '2h', '4h', '8h', 'keep'] as const

/** The caller has checked the owner gate and that the agent exists. */
export async function agentUltracodePut(agent: string, body: unknown, deps: UltracodeDeps):
  Promise<{ status: number; body: Record<string, unknown> }> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { status: 400, body: { error: 'Request body must be a JSON object.' } }
  const b = body as Record<string, unknown>
  const unknown = Object.keys(b).filter((k) => k !== 'on' && k !== 'duration')
  if (unknown.length || typeof b.on !== 'boolean') {
    return { status: 400, body: { error: 'Expected {"on": true, "duration"?: "<30m|1h|2h|4h|8h|keep>"} or {"on": false}.', rejected: unknown } }
  }
  let minutes: number | 'keep' | undefined
  if (b.duration !== undefined && b.duration !== null) {
    if (!b.on) return { status: 400, body: { error: 'duration goes with "on": true only.' } }
    const hold = typeof b.duration === 'string' ? parseHold(b.duration) : null
    if (hold === null || hold === undefined) {
      return { status: 400, body: { error: `Invalid duration: ${JSON.stringify(String(b.duration).slice(0, 20))}. Use e.g. ${ULTRACODE_DASHBOARD_DURATIONS.join(', ')} (at most 7 days).` } }
    }
    minutes = hold
  }
  const r = b.on ? await ultracodeOn(agent, minutes, deps) : await ultracodeOff(agent, deps)
  const view = ultracodeView(agent, deps.now(), deps.file)
  if (!r.ok) return { status: 409, body: { error: r.text, kind: r.kind, ...(r.why ? { why: r.why } : {}), ultracode: view } }
  return { status: 200, body: { ok: true, kind: r.kind, text: r.text, ultracode: view } }
}
