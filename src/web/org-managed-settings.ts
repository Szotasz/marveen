// GROMZOORGWARN1129: the organization's claude.ai managed settings can leave the Gromzo channel off, silently.
//
// Claude Code reads its managed settings from the highest-ranked source that delivers at least one policy key
// (server-managed on claude.ai first, then the OS policy, then managed-settings.json) and ignores the rest instead of
// merging them (code.claude.com, managed settings: "first-wins"). So when an organization sets ANY Claude Code policy
// key on claude.ai, the install's managed-settings.json (where the installer allows gromzo-channel@gromzo-local) is
// skipped as a whole. Without an allowedChannelPlugins list only the default channels pass, so gromzo-channel's
// inbound notifications are dropped ("Channel notifications skipped: plugin gromzo-channel@gromzo-local is not on the
// approved channels allowlist"), while the outbound side keeps working. Claude Code shows no warning for a skipped
// source, and a headless agent session shows nobody its start-up line.
//
// Two read-only signals, both for the dashboard's Gromzo card only (no log line per read, no owner notice):
//   1. <config-dir>/remote-settings.json, the cache of the organization's settings: a policy key there, and
//      gromzo-channel not allowed by it.
//   2. The newest Gromzo MCP log of the agent's session carries the "skipped ... allowlist" line.
//
// A missing file, {} and a non-object are all "no organization settings": the docs' rule is "at least one policy
// key". That they behave alike inside Claude Code is inferred from that sentence, not measured (it needs an
// organization account). Our own installs carry {} and their channels work.
import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type OrgBlockReason = 'channels-off' | 'no-allowlist' | 'not-listed'

export interface OrgSettingsVerdict {
  /** The organization delivers at least one policy key. */
  policy: boolean
  /** The file is there but is not JSON (or too big): nothing is claimed about it. */
  unreadable: boolean
  /** Why the organization's settings leave the channel off; null when they allow it or there are none. */
  block: OrgBlockReason | null
}

export interface ChannelEntry { plugin: string; marketplace: string }

/** 'gromzo-channel@gromzo-local' -> { plugin, marketplace }, the shape of an allowedChannelPlugins entry. */
export function channelEntryOf(pluginId: string): ChannelEntry {
  const at = pluginId.lastIndexOf('@')
  return at > 0 ? { plugin: pluginId.slice(0, at), marketplace: pluginId.slice(at + 1) } : { plugin: pluginId, marketplace: '' }
}

const NONE: OrgSettingsVerdict = { policy: false, unreadable: false, block: null }

/** The verdict on remote-settings.json's text (null: no file). Pure. */
export function orgChannelVerdict(raw: string | null, entry: ChannelEntry): OrgSettingsVerdict {
  if (raw === null) return NONE
  let data: unknown
  try { data = JSON.parse(raw) } catch { return { policy: false, unreadable: true, block: null } }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return NONE
  const settings = data as Record<string, unknown>
  if (Object.keys(settings).length === 0) return NONE
  if (settings.channelsEnabled !== true) return { policy: true, unreadable: false, block: 'channels-off' }
  const list = settings.allowedChannelPlugins
  if (!Array.isArray(list)) return { policy: true, unreadable: false, block: 'no-allowlist' }
  // The Claude Code shape, {plugin, marketplace}: another marketplace is another plugin.
  const listed = list.some((e) => !!e && typeof e === 'object'
    && (e as Record<string, unknown>).plugin === entry.plugin && (e as Record<string, unknown>).marketplace === entry.marketplace)
  return { policy: true, unreadable: false, block: listed ? null : 'not-listed' }
}

/** remote-settings.json is a small settings object; anything bigger is not read (and claims nothing). */
export const REMOTE_SETTINGS_MAX_BYTES = 256 * 1024
/** The tail of a log that is searched: the line comes at the session's start, but the file can grow. */
export const MCP_LOG_TAIL_BYTES = 256 * 1024

/** At most `max` bytes from `offset`, or null when the file is not there or not a regular file. */
function readBytes(file: string, max: number, fromEnd: boolean): string | null {
  let fd: number | null = null
  try {
    const st = statSync(file)
    if (!st.isFile()) return null
    const len = Math.min(st.size, max)
    const buf = Buffer.alloc(len)
    fd = openSync(file, 'r')
    readSync(fd, buf, 0, len, fromEnd ? st.size - len : 0)
    return buf.toString('utf-8')
  } catch {
    return null
  } finally {
    if (fd !== null) try { closeSync(fd) } catch { /* already closed */ }
  }
}

/** The verdict for one config dir's remote-settings.json, read with a size cap. */
export function readOrgChannelVerdict(configDir: string, entry: ChannelEntry): OrgSettingsVerdict {
  const file = join(configDir, 'remote-settings.json')
  let size: number
  try { size = statSync(file).size } catch { return NONE }
  if (size > REMOTE_SETTINGS_MAX_BYTES) return { policy: false, unreadable: true, block: null }
  return orgChannelVerdict(readBytes(file, REMOTE_SETTINGS_MAX_BYTES, false), entry)
}

/** Claude Code's cache root for the MCP logs (macOS ~/Library/Caches, Linux XDG cache); null elsewhere. */
export function claudeCacheRoot(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string | null {
  if (platform === 'darwin') return join(home, 'Library', 'Caches', 'claude-cli-nodejs')
  if (platform === 'linux') return join(env.XDG_CACHE_HOME || join(home, '.cache'), 'claude-cli-nodejs')
  return null
}

/** The folder name Claude Code keys a working dir by: every non-alphanumeric character becomes '-'. */
export function cwdSlug(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-')
}

/** The plugin's MCP server folder: mcp-logs-plugin-<plugin>-<server> (gromzo-channel's server is "gromzo"). */
export const GROMZO_MCP_LOG_DIR = 'mcp-logs-plugin-gromzo-channel-gromzo'

/**
 * The folder of one MCP server's logs under the working dir's cache folder: 'plugin:telegram:telegram' ->
 * 'mcp-logs-plugin-telegram-telegram' (measured on a 2.1.339 install; a hyphen in the name stays).
 */
export function mcpLogDirOf(mcpServerName: string): string {
  return 'mcp-logs-' + mcpServerName.replace(/[^a-zA-Z0-9_-]/g, '-')
}

/**
 * The line Claude Code writes at the session's start when the allowlist drops a channel plugin's notifications.
 * `plugin` is the name before the '@'. This check was first written against "is not on the approved channels
 * allowlist"; a 2.1.339 session logged "is not on your org's approved channels list (set allowedChannelPlugins in
 * managed settings)" (measured 2026-12-09), which that wording did not match. Only the part both share is matched.
 * The '@' or space after the name keeps 'telegram' from matching 'telegram-coordinator'.
 */
export function isChannelSkippedLine(text: string, plugin: string): boolean {
  if (!plugin || !text.includes('approved channels')) return false
  const head = 'Channel notifications skipped: plugin ' + plugin
  for (let i = text.indexOf(head); i !== -1; i = text.indexOf(head, i + 1)) {
    const next = text[i + head.length]
    if (next === '@' || next === ' ') return true
  }
  return false
}

/** The line Claude Code writes when the allowlist drops gromzo-channel's notifications. */
export function isGromzoSkippedLine(text: string): boolean {
  return isChannelSkippedLine(text, 'gromzo-channel')
}

/**
 * Whether the NEWEST session log in one MCP server's folder has the "skipped" line for `plugin`.
 * Only the newest file counts: after the fix and a restart the new session's file has no such line, while the old
 * file stays on disk. Reading the old ones too would keep the warning up after the fix.
 */
export function channelSkippedInNewestLog(cacheRoot: string | null, cwd: string, logDir: string, plugin: string): boolean {
  if (!cacheRoot) return false
  const dir = join(cacheRoot, cwdSlug(cwd), logDir)
  let newest: { file: string; mtime: number } | null = null
  let names: string[]
  try { names = readdirSync(dir) } catch { return false }
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue
    const file = join(dir, name)
    let mtime: number
    try { mtime = statSync(file).mtimeMs } catch { continue }
    if (!newest || mtime > newest.mtime) newest = { file, mtime }
  }
  if (!newest) return false
  const tail = readBytes(newest.file, MCP_LOG_TAIL_BYTES, true)
  return tail !== null && isChannelSkippedLine(tail, plugin)
}

/** Whether the NEWEST session log of the agent's Gromzo MCP server has the "skipped" line. */
export function gromzoSkippedInNewestLog(cacheRoot: string | null, cwd: string): boolean {
  return channelSkippedInNewestLog(cacheRoot, cwd, GROMZO_MCP_LOG_DIR, 'gromzo-channel')
}

/** The machine-wide managed-settings.json Claude Code reads (the file the installers write the allowlist into). */
export function managedSettingsPath(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode/managed-settings.json'
  if (platform === 'win32') return join(env.ProgramData || 'C:\\ProgramData', 'ClaudeCode', 'managed-settings.json')
  return '/etc/claude-code/managed-settings.json'
}

/**
 * CHANALLOWGUARD1209: does the LOCAL managed-settings.json carry an allowedChannelPlugins list that leaves this
 * plugin out? Only the list decides, by orgChannelVerdict's 'not-listed' rule. A file without a list is not a block
 * for a default channel (telegram, discord); a list that exists REPLACES the default one, so a plugin that is not
 * on it loses its inbound side at the next session start, with no warning (measured 2026-12-09: a set-up step wrote
 * the file with gromzo-channel only, and the Telegram session went deaf at its next restart). channelsEnabled is not
 * looked at: the installers set it in their own step, and whether Claude Code applies a list without it was not
 * measured, so a list that leaves the plugin out is reported either way. Shell twin: scripts/channel-allowlist-warn.sh.
 */
export function localAllowlistLeavesOut(raw: string | null, pluginId: string): boolean {
  if (raw === null) return false
  let data: unknown
  try { data = JSON.parse(raw) } catch { return false }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false
  const list = (data as Record<string, unknown>).allowedChannelPlugins
  if (!Array.isArray(list)) return false
  return orgChannelVerdict(JSON.stringify({ channelsEnabled: true, allowedChannelPlugins: list }), channelEntryOf(pluginId)).block === 'not-listed'
}

/** localAllowlistLeavesOut for the file on disk; a missing, oversized or unreadable file claims nothing (false). */
export function readLocalAllowlistLeavesOut(pluginId: string, file: string = managedSettingsPath()): boolean {
  let size: number
  try { size = statSync(file).size } catch { return false }
  if (size > REMOTE_SETTINGS_MAX_BYTES) return false
  return localAllowlistLeavesOut(readBytes(file, REMOTE_SETTINGS_MAX_BYTES, false), pluginId)
}

export interface OrgBlockRow { agent: string; reason: OrgBlockReason | null; logSeen: boolean }

export interface GromzoAgentSite { agent: string; configDir: string; cwd: string }

/** The rows to warn about: an organization block, or the log line, per Gromzo agent. */
export function orgBlockRows(sites: GromzoAgentSite[], pluginId: string, cacheRoot: string | null): OrgBlockRow[] {
  const entry = channelEntryOf(pluginId)
  const rows: OrgBlockRow[] = []
  for (const s of sites) {
    const reason = readOrgChannelVerdict(s.configDir, entry).block
    const logSeen = gromzoSkippedInNewestLog(cacheRoot, s.cwd)
    if (reason || logSeen) rows.push({ agent: s.agent, reason, logSeen })
  }
  return rows
}

/** /api/gromzo/status is read often: the rows are kept this long. */
export const ORG_BLOCK_CACHE_MS = 10_000

/** A small time-boxed cache around a computation. */
export function cachedFor<T>(ms: number, compute: () => T, now: () => number = Date.now): () => T {
  let at = -Infinity
  let value: T
  return () => {
    const t = now()
    if (t - at >= ms) { value = compute(); at = t }
    return value
  }
}
