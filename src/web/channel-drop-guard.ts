/**
 * Channel drop guard (CHANALLOWGUARD1209): says so when the main session's channel plugin fetches messages that
 * Claude Code then drops.
 *
 * Measured case (2026-12-09). A set-up step wrote the machine-wide managed-settings.json with an
 * allowedChannelPlugins list that held one other plugin. Such a list replaces Claude Code's default one, so at the
 * main session's next start Claude Code logged "Channel notifications skipped: plugin telegram@claude-plugins-official
 * is not on your org's approved channels list" once, into the session's MCP log, and from then on dropped every
 * inbound notification. The bot kept polling, the plugin kept writing its evidence line, replies kept going out, and
 * every monitor stayed green: the intake monitor sees an empty Telegram queue (the plugin does fetch), the health
 * monitor sees no failed plugin. The owner wrote five messages into the void before reaching the agent another way.
 *
 * Three read-only signals, for the main agent's primary channel:
 *   1. the local managed-settings.json has an allowedChannelPlugins list without the primary plugin
 *      (org-managed-settings.ts, orgChannelVerdict's 'not-listed'): the NEXT start will be deaf, or this one is;
 *   2. the newest MCP log of the plugin's server has the "skipped" line: THIS session is deaf;
 *   3. Telegram only: the plugin logged a message (inbound-evidence.jsonl, the `evid` patch) and no transcript
 *      holds its channel tag DROP_GRACE_MS later. This also catches the causes 1 and 2 do not know about.
 *
 * It only alerts (sendOwnerActionAlert, which the dashboard sends itself, so it arrives while the session is deaf)
 * and logs. Nothing is replayed, restarted or written: a forged evidence line can raise a false alert, nothing more.
 * The message text and the chat id are never logged or put in an alert.
 */

import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { logger } from '../logger.js'
import { CHANNEL_PROVIDER, PROJECT_ROOT } from '../config.js'
import { channelStateDir, getProvider } from '../channel-provider.js'
import { mainTranscriptDirs } from './inbound-probe.js'
import { MAIN_CHANNELS_SESSION } from './main-agent.js'
import { mainChannelUnconfigured } from './main-channel-configured.js'
import {
  channelEntryOf, channelSkippedInNewestLog, claudeCacheRoot, managedSettingsPath, mcpLogDirOf, readLocalAllowlistLeavesOut,
} from './org-managed-settings.js'
import { sendOwnerActionAlert } from './routine-alert.js'
import { readEvidence, scanTranscripts, type EvidenceEntry, type TranscriptStatus } from './telegram-inbound-replay.js'

const MINUTE_MS = 60 * 1000

// Claude Code writes a channel message into the transcript when it arrives (the enqueue record). Measured on one
// install, 2026-12-08: 8 of 8 messages had the record within 1.1 s of their Telegram timestamp. A minute leaves
// room for a loaded machine; older than the lookback is not worth an alert any more.
export const DROP_GRACE_MS = MINUTE_MS
export const DROP_LOOKBACK_MS = 15 * MINUTE_MS

// The list is either wrong or it is not: one message, then the fleet's 3h re-alert cadence (see channel-intake-monitor).
export const ALLOWLIST_ALERT_COOLDOWN_MS = 3 * 60 * MINUTE_MS

// ALERTINBOX1128: every alert of this guard is about the MAIN session being deaf to the owner's messages, and only
// the owner can act (the header's "it arrives while the session is deaf"). So it is ownerDirect: ALERT_ROUTE=main-agent
// never takes it to the inbox of the agent it is about.
function ownerDirectAlert(key: string, text: string, cooldownMs?: number): void {
  sendOwnerActionAlert(key, text, { cooldownMs, ownerDirect: true })
}

const CHECK_INTERVAL_MS = MINUTE_MS
// After the boot burst, and off the 30s/45s/90s/100s first ticks of the other channel monitors.
const INITIAL_DELAY_MS = 75 * 1000

export interface GuardedChannel {
  /** The provider type, e.g. 'telegram'. */
  type: string
  /** 'telegram@claude-plugins-official' */
  pluginId: string
  /** 'plugin:telegram:telegram' */
  mcpServerName: string
}

export type DropFinding =
  | { kind: 'not-listed'; pluginId: string }
  | { kind: 'skipped-log'; pluginId: string; notListed: boolean }
  | { kind: 'undelivered'; count: number; oldestAgeMs: number }

export interface DropGuardDeps {
  now: () => number
  /** The main agent's primary channel, or null when it has none to guard (no token yet). */
  primary: () => GuardedChannel | null
  allowlistLeavesOut: (pluginId: string) => boolean
  skippedInNewestLog: (logDir: string, plugin: string) => boolean
  /** The plugin's evidence log; [] for a provider without one. */
  evidence: (channel: GuardedChannel) => EvidenceEntry[]
  transcriptDirs: () => string[]
  scan: (dirs: string[], entries: EvidenceEntry[]) => Promise<Map<string, TranscriptStatus>>
  transcriptsExist: (dirs: string[]) => Promise<boolean>
  alert: (key: string, text: string, cooldownMs?: number) => void
}

/** True when any of the dirs holds a transcript: only then does "no tag anywhere" say something about delivery. */
export async function anyTranscriptIn(dirs: string[]): Promise<boolean> {
  for (const dir of dirs) {
    try {
      if ((await readdir(dir)).some(n => n.endsWith('.jsonl'))) return true
    } catch { /* not there */ }
  }
  return false
}

/**
 * Which of the logged messages did the session not get? 'missing' is a transcript written since the message without
 * its tag. 'blind' is no transcript written since it at all: an idle session that had received the message would
 * have written its enqueue record, so with transcripts present this is the same answer (the measured case was
 * exactly this, the session sat idle for seven minutes). Without any transcript we are not looking where the
 * session writes, and nothing is claimed.
 */
export function undeliveredOf(
  entries: EvidenceEntry[], status: Map<string, TranscriptStatus>, transcriptsExist: boolean,
): EvidenceEntry[] {
  return entries.filter((e) => {
    const s = status.get(`${e.chatId}:${e.messageId}`) ?? 'blind'
    return s === 'missing' || (s === 'blind' && transcriptsExist)
  })
}

function fixCommand(pluginId: string, file: string, projectRoot: string): string {
  return `sudo python3 -I "${join(projectRoot, 'scripts', 'lib', 'managed-settings-write.py')}" "${file}" --add-plugin ${pluginId}`
}

export function formatNotListedAlert(pluginId: string, session: string, file: string, projectRoot: string): string {
  return `🔇 A gépszintű Claude Code beállítás (${file}) engedélyezett csatornáinak listáján nincs rajta a fő csatorna pluginja (${pluginId}). `
    + `Ez a lista felváltja az alapértelmezettet, ezért a ${session} session a következő indulásától nem kap bejövő üzenetet, miközben a válaszai kimennek. `
    + `Javítás rootként: ${fixCommand(pluginId, file, projectRoot)} , utána a session újraindítása.`
}

export function formatSkippedAlert(pluginId: string, session: string, notListed: boolean, file: string, projectRoot: string): string {
  const head = `🔇 A ${session} session most nem kap bejövő csatorna-üzenetet: a Claude Code induláskor eldobta a ${pluginId} plugin értesítéseit `
    + `(„Channel notifications skipped” sor a session MCP-naplójában). A válaszok közben kimennek. `
  return notListed
    ? head + `Ok: a ${file} engedélyezett csatornáinak listáján nincs rajta a plugin. Javítás rootként: ${fixCommand(pluginId, file, projectRoot)} , utána a session újraindítása.`
    : head + `A gépszintű lista (${file}) nem zárja ki a plugint: nézd meg a szervezet claude.ai-on kezelt beállításait.`
}

export function formatUndeliveredAlert(count: number, oldestAgeMs: number, session: string): string {
  const minutes = Math.max(1, Math.round(oldestAgeMs / MINUTE_MS))
  return `🔇 ${count} Telegram-üzenet megérkezett a bothoz, de a ${session} session nem kapta meg (a legrégebbi ${minutes} perce érkezett). `
    + `A plugin naplózta, a session transcriptjében nincs nyoma. Írd meg újra, vagy a dashboardon szólj az ügynöknek.`
}

/**
 * The start-up half, for the respawn paths: called right before the main session is (re)launched. Warns in the log
 * and alerts the owner when the local list leaves the primary plugin out. Never throws, never blocks the launch: a
 * session that can answer is still better than none.
 */
export function warnIfPrimaryNotAllowlisted(
  pluginId: string,
  where: string,
  deps: { leavesOut?: (pluginId: string) => boolean; alert?: (key: string, text: string, cooldownMs?: number) => void; file?: string } = {},
): boolean {
  try {
    const file = deps.file ?? managedSettingsPath()
    const leavesOut = deps.leavesOut ?? ((id: string) => readLocalAllowlistLeavesOut(id, file))
    if (!leavesOut(pluginId)) return false
    logger.warn(
      { pluginId, file, where },
      'channel-drop-guard: the managed-settings allowlist leaves the primary channel plugin out; this session will get NO inbound channel message',
    )
    const alert = deps.alert ?? ownerDirectAlert
    alert(`channel-allowlist:${pluginId}`, formatNotListedAlert(pluginId, MAIN_CHANNELS_SESSION, file, PROJECT_ROOT), ALLOWLIST_ALERT_COOLDOWN_MS)
    return true
  } catch (err) {
    logger.debug({ err, where }, 'channel-drop-guard: allowlist check failed')
    return false
  }
}

// `${chatId}:${messageId}` -> the evidence `at`: messages already decided this process lifetime.
const settled = new Map<string, number>()
// The (plugin, finding) pairs already written to the log as a warning; the alert has its own cooldown.
const warned = new Set<string>()

/** Test seam: forget what was already decided and logged. */
export function resetDropGuardState(): void {
  settled.clear()
  warned.clear()
}

function warnOnce(key: string, obj: Record<string, unknown>, msg: string): void {
  if (warned.has(key)) return
  warned.add(key)
  logger.warn(obj, msg)
}

function resolveDeps(over?: Partial<DropGuardDeps>): DropGuardDeps {
  return {
    now: () => Date.now(),
    primary: () => {
      if (mainChannelUnconfigured(CHANNEL_PROVIDER)) return null
      const p = getProvider(CHANNEL_PROVIDER)
      // mcpServerName is omitted when it equals the pane id (channel-provider.ts).
      return { type: p.type, pluginId: p.pluginId, mcpServerName: p.mcpServerName ?? p.pluginPaneId }
    },
    allowlistLeavesOut: pluginId => readLocalAllowlistLeavesOut(pluginId),
    skippedInNewestLog: (logDir, plugin) => channelSkippedInNewestLog(claudeCacheRoot(), PROJECT_ROOT, logDir, plugin),
    evidence: channel => channel.type === 'telegram' ? readEvidence(channelStateDir('telegram')) : [],
    transcriptDirs: () => mainTranscriptDirs(),
    scan: scanTranscripts,
    transcriptsExist: anyTranscriptIn,
    alert: ownerDirectAlert,
    ...over,
  }
}

/** One tick: what was found this time (an undelivered message is reported once). */
export async function checkChannelDrops(deps?: Partial<DropGuardDeps>): Promise<DropFinding[]> {
  const d = resolveDeps(deps)
  const channel = d.primary()
  if (!channel) return []
  const now = d.now()
  for (const [k, at] of settled) {
    if (now - at > DROP_LOOKBACK_MS + MINUTE_MS) settled.delete(k)
  }

  const findings: DropFinding[] = []
  const { pluginId } = channel
  const file = managedSettingsPath()

  const notListed = d.allowlistLeavesOut(pluginId)
  const skipped = d.skippedInNewestLog(mcpLogDirOf(channel.mcpServerName), channelEntryOf(pluginId).plugin)
  if (skipped) {
    // The running session is deaf: the stronger statement, and it names the list when the list is the cause.
    findings.push({ kind: 'skipped-log', pluginId, notListed })
    warnOnce(`skipped:${pluginId}`, { pluginId, notListed },
      'channel-drop-guard: the session MCP log says Claude Code skipped the primary channel plugin; inbound channel messages are being dropped')
    d.alert(`channel-skipped:${pluginId}`, formatSkippedAlert(pluginId, MAIN_CHANNELS_SESSION, notListed, file, PROJECT_ROOT), ALLOWLIST_ALERT_COOLDOWN_MS)
  } else if (notListed) {
    findings.push({ kind: 'not-listed', pluginId })
    warnOnce(`not-listed:${pluginId}`, { pluginId, file },
      'channel-drop-guard: the managed-settings allowlist leaves the primary channel plugin out; the next session start will get NO inbound channel message')
    d.alert(`channel-allowlist:${pluginId}`, formatNotListedAlert(pluginId, MAIN_CHANNELS_SESSION, file, PROJECT_ROOT), ALLOWLIST_ALERT_COOLDOWN_MS)
  } else {
    // Fixed: a later regression is logged again.
    warned.delete(`skipped:${pluginId}`)
    warned.delete(`not-listed:${pluginId}`)
  }

  const fresh = d.evidence(channel).filter(e =>
    now - e.at <= DROP_LOOKBACK_MS
    && now - e.at >= DROP_GRACE_MS
    && !settled.has(`${e.chatId}:${e.messageId}`))
  if (fresh.length > 0) {
    const dirs = d.transcriptDirs()
    const status = await d.scan(dirs, fresh)
    const exist = await d.transcriptsExist(dirs)
    const undelivered = undeliveredOf(fresh, status, exist)
    for (const e of fresh) {
      // 'seen' and 'undelivered' are final; a message nothing can be said about is looked at again next tick.
      const s = status.get(`${e.chatId}:${e.messageId}`)
      if (s === 'seen' || undelivered.includes(e)) settled.set(`${e.chatId}:${e.messageId}`, e.at)
    }
    if (undelivered.length > 0) {
      const oldestAgeMs = now - Math.min(...undelivered.map(e => e.at))
      findings.push({ kind: 'undelivered', count: undelivered.length, oldestAgeMs })
      // Never the text, never the chat id.
      logger.warn(
        { count: undelivered.length, oldestAgeMs, messageIds: undelivered.map(e => e.messageId) },
        'channel-drop-guard: the plugin logged inbound messages the main session never received',
      )
      d.alert('channel-undelivered:main', formatUndeliveredAlert(undelivered.length, oldestAgeMs, MAIN_CHANNELS_SESSION))
    }
  }
  return findings
}

let running = false

/** Starts the ticks; the returned function stops them. `run` is a test seam. */
export function startChannelDropGuard(run: () => Promise<unknown> = () => checkChannelDrops()): () => void {
  const tick = (): void => {
    // A slow tick (a big transcript) must not overlap the next one.
    if (running) return
    running = true
    void run()
      .catch(err => logger.debug({ err }, 'channel-drop-guard: tick failed'))
      .finally(() => { running = false })
  }
  let interval: NodeJS.Timeout | undefined
  const first = setTimeout(() => {
    tick()
    interval = setInterval(tick, CHECK_INTERVAL_MS)
  }, INITIAL_DELAY_MS)
  return () => {
    clearTimeout(first)
    if (interval) clearInterval(interval)
  }
}
