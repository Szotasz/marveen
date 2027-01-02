import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { PROJECT_ROOT } from '../config.js'
import { expandAndValidateConfigDir } from '../config-dir-path.js'
import { atomicWriteFileSync, readAgentConfigFile } from './atomic-write.js'
import { logger } from '../logger.js'
import { getEffectiveSettingValue } from '../settings-store.js'
import { MXD_AGENT_SOCK_DEFAULT } from './agent-extra-channels.js'
import { codexBinForLaunch, onPath } from './codex-cli.js'

export type AgentEngine = 'claude' | 'codex'

// How a Codex agent carries its identity (its workspace trust entry and its MCP
// server) into `codex`:
//  - 'seat' (default): rendered once into <codexConfigDir>/config.toml by
//    renderCodexConfig. Simple, but that file is agent-specific, so one
//    CODEX_HOME ("seat") can host exactly ONE engine agent, and any other tool
//    running `codex exec` on the same seat inherits that agent's MCP identity.
//  - 'overrides': nothing is written into the seat; the same settings travel as
//    `codex -c key=value` argv overrides read from codexLaunchFilePath(),
//    so many agents (and unrelated `codex exec` runs) can share one seat.
export type CodexIdentity = 'seat' | 'overrides'

// How much of the host a Codex agent may touch:
//  - 'relay' (default for engine codex): workspace-write sandbox with
//    network_access off. Only the dashboard MCP entry is rendered, replaced by
//    the file-relay MCP shim (scripts/codex-relay/mcp-shim.mjs), which holds no
//    secret. Codex starts this MCP server outside the command sandbox (measured
//    on Codex 0.163.0, Linux); the token stays with the relay daemon. The spool
//    lives under store/, hidden with the Codex home, mxd run dir, install .env,
//    agents/, the main agent's channel state, ~/.claude, ~/.claude.json, ~/.codex, ~/.config/gh, ~/.ssh, ~/.gmail-mcp and the other credential homes.
//    web_search = "disabled" and features.apps = false; other MCP servers are dropped.
//  - 'full-access': explicit, owner-only opt-in that REMOVES the sandbox
//    (danger-full-access: the agent can write anywhere the dashboard user can
//    and has the network), never asks for approval, and passes the inherited
//    MCP servers through.
export type CodexSandboxProfile = 'full-access' | 'relay'

export interface AgentEngineConfig {
  engine: AgentEngine; codexConfigDir: string | null; codexIdentity: CodexIdentity; codexSandbox: CodexSandboxProfile
  /** CODEXCONFHATAR1212: boundary values the owner has not confirmed yet (agent-engine-boundary.ts); no start while set. */
  pending?: Array<'engine' | 'codexSandbox'>
  /** CODEXUI1213: the model and reasoning effort a Codex agent starts with (`-m`, `-c model_reasoning_effort=`); absent = Codex's own default. */
  codexModel?: string
  codexEffort?: string
  /** The owner's per-agent Codex executable (a canary); absolute path, held only in the boundary record. */
  codexBinary?: string
  /** CODEXWEBSEARCH1224: the owner's web search switch of a relay agent (web_search = "cached"); absent = disabled. */
  codexWebSearch?: true
}

// CODEXUI1213: a Codex model or effort value travels on the launch argv, so it is held to an argv-safe shape: letters,
// digits, dot, dash, underscore, at most 64, and (CODEXLAUNCHDASH1213) a letter or digit first, so no value can read as
// an option. The same literal is in scripts/codex-agent.sh and web/app.js; codex-launch-value-pattern.test.ts pins them. No fixed list: Codex 0.172.0's app-server schema says the effort is "a
// non-empty reasoning effort value advertised by the model", and the model list needs a login to read (Samu 96600).
export const CODEX_LAUNCH_VALUE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
export type CodexLaunchField = 'codexModel' | 'codexEffort'

/** Absent or null = not set (Codex's default); a value is only valid on engine codex and must match CODEX_LAUNCH_VALUE_RE. */
export function resolveCodexLaunchValue(field: CodexLaunchField, value: unknown, engine: AgentEngine): string | undefined {
  if (value === undefined || value === null) return undefined
  if (engine !== 'codex') throw new Error(`${field} is only valid for engine=codex`)
  if (typeof value !== 'string' || !CODEX_LAUNCH_VALUE_RE.test(value)) {
    throw new Error(`${field} must be 1 to 64 letters, digits, '.', '-' or '_', starting with a letter or digit`)
  }
  return value
}

/** The resolved launch values, only the ones that are set (so a config without them keeps its old shape). */
export function codexLaunchValues(config: Record<string, unknown>, engine: AgentEngine): Pick<AgentEngineConfig, CodexLaunchField> {
  const out: Pick<AgentEngineConfig, CodexLaunchField> = {}
  const model = resolveCodexLaunchValue('codexModel', config.codexModel, engine)
  const effort = resolveCodexLaunchValue('codexEffort', config.codexEffort, engine)
  if (model !== undefined) out.codexModel = model
  if (effort !== undefined) out.codexEffort = effort
  return out
}

export function resolveCodexBinary(value: unknown, engine: AgentEngine): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || !isAbsolute(value) || value.split('/').includes('..') || /[\x00-\x1f\x7f-\x9f]/.test(value)) {
    throw new Error('codexBinary must be an absolute executable path without parent traversal or control characters')
  }
  if (engine !== 'codex') throw new Error('codexBinary is only valid for engine=codex')
  return value
}

// CODEXBINWS1216 (the security review of #3499, 2026-12-16): a relay Codex agent writes its own workspace (its
// sandbox's only writable root: /tmp and $TMPDIR are excluded) and its codexConfigDir is its Codex home. A codexBinary
// inside either could be replaced by the agent itself, and the next start would run it outside the sandbox. The
// literal path and the real path both count, for the binary and for each root; a path that does not exist (yet)
// resolves through its deepest existing ancestor. A path that cannot be examined is refused.
// Every symlink the resolution passes through counts too, at its real location: an agent could repoint a link
// inside a root. So does the first missing entry a symlink leads to (an agent could create it), and a root that
// is a dangling symlink counts where it would be created.
function realPathThroughAncestors(p: string): string {
  const rest: string[] = []
  let cur = p
  for (;;) {
    try {
      return join(realpathSync.native(cur), ...rest)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw new Error(`codexBinary cannot be examined (${code ?? 'error'} at ${cur})`)
      const parent = dirname(cur)
      if (parent === cur) return p
      rest.unshift(basename(cur))
      cur = parent
    }
  }
}

function isAtOrBelow(path: string, root: string): boolean {
  const r = relative(root, path)
  return r === '' || (r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r))
}

// CODEXBINWS1216 follow-up: walk `p` the way the system resolves it. `cur` is always a fully resolved directory, so
// join(cur, segment) is where that entry really lives. Returns the real location of every symlink passed through, in
// order, and where the path ends: its real path, or, at the first missing entry, that entry's location (`missing`) and
// the path the rest would take below it (`end`). Whoever can create the missing entry decides what the rest resolves
// to, so its location counts like a hop. Any other error, or more than 40 links, means the path cannot be examined and
// is refused.
function walkSymlinks(p: string): { hops: string[]; missing?: string; end: string } {
  const hops: string[] = []
  let pending = p.split(sep).filter(s => s !== '')
  let cur: string = sep
  let links = 0
  while (pending.length) {
    const seg = pending.shift() as string
    if (seg === '.') continue
    if (seg === '..') { cur = dirname(cur); continue }
    const next = join(cur, seg)
    let isLink: boolean
    try {
      isLink = lstatSync(next).isSymbolicLink()
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return { hops, missing: next, end: join(next, ...pending) }
      throw new Error(`codexBinary cannot be examined (${code ?? 'error'} at ${next})`)
    }
    if (!isLink) { cur = next; continue }
    if (++links > 40) throw new Error(`codexBinary cannot be examined (too many symbolic links at ${next})`)
    hops.push(next)
    let target: string
    try {
      target = readlinkSync(next)
    } catch (err) {
      throw new Error(`codexBinary cannot be examined (${(err as NodeJS.ErrnoException).code ?? 'error'} at ${next})`)
    }
    if (isAbsolute(target)) cur = sep
    pending = [...target.split(sep).filter(s => s !== ''), ...pending]
  }
  return { hops, end: cur }
}

export function refuseAgentWritableCodexBinary(binary: string | undefined, roots: Array<string | null | undefined>): void {
  if (binary === undefined) return
  const real = realPathThroughAncestors(binary)
  const walk = walkSymlinks(binary)
  const baseForms = [binary, real, ...walk.hops, ...(walk.missing !== undefined ? [walk.missing] : []), walk.end]
  // On a case-insensitive file system (macOS) the canonical letter case comes only from realpath(3), so each form
  // also counts with its parent resolved, on the binary side and on the root side (CODEXBINCASE1216).
  const withParent = (f: string): string => join(realPathThroughAncestors(dirname(f)), basename(f))
  const forms = [...baseForms, ...baseForms.map(withParent)]
  for (const root of roots) {
    if (!root) continue
    const baseRootForms = [root, realPathThroughAncestors(root), walkSymlinks(root).end]
    const rootForms = [...baseRootForms, ...baseRootForms.map(withParent)]
    if (forms.some(f => rootForms.some(r => isAtOrBelow(f, r)))) {
      throw new Error(`codexBinary must not be inside the agent's workspace or its codexConfigDir (${root}): the agent could replace it`)
    }
  }
}

export function resolveAgentEngine(value: unknown): AgentEngine {
  if (value === undefined || value === '' || value === 'claude') return 'claude'
  if (value === 'codex') return 'codex'
  throw new Error('engine must be claude or codex')
}

// Resolve the per-agent codexIdentity field. Same shape as resolveAgentEngine:
// absent/blank means the default ('seat'), anything else must be one of the two
// allowed values -- and the field is only meaningful on the codex engine, so a
// value on a claude agent is refused rather than ignored.
export function resolveCodexIdentity(value: unknown, engine: AgentEngine): CodexIdentity {
  // null clears the field (the PUT routes clear with null); an empty string is a value, and an invalid one.
  if (value === undefined || value === null) return 'seat'
  if (engine !== 'codex') throw new Error('codexIdentity is only valid for engine=codex')
  if (value === 'seat' || value === 'overrides') return value
  throw new Error('codexIdentity must be "seat" or "overrides"')
}

// Resolve the per-agent codexSandbox field. Absent/null means the default:
// 'relay' for engine codex, 'full-access' for any other engine (which never
// uses the field, so its resolved config stays unchanged). 'full-access' on
// codex is the explicit opt-in; 'relay' on a non-codex engine is refused. The
// caller that knows the agent name (readAgentEngineConfig) prefixes the message
// with it.
export function resolveCodexSandbox(value: unknown, engine: AgentEngine): CodexSandboxProfile {
  if (value === undefined || value === null) return engine === 'codex' ? 'relay' : 'full-access'
  if (value === 'full-access' || value === 'relay') {
    if (value === 'relay' && engine !== 'codex') throw new Error(`codexSandbox requires engine 'codex'`)
    return value
  }
  throw new Error(`codexSandbox must be 'full-access' or 'relay'`)
}

// CODEXWEBSEARCH1224 (owner decision 12-24): off unless it is exactly true, and only under relay. Codex raises "cached"
// to "live" at full access, so there the switch would promise a mode Codex does not keep.
export function resolveCodexWebSearch(value: unknown, engine: AgentEngine, sandbox: CodexSandboxProfile): true | undefined {
  if (value === undefined || value === null || value === false) return undefined
  if (value !== true) throw new Error('codexWebSearch must be true or false')
  if (engine !== 'codex' || sandbox !== 'relay') throw new Error(`codexWebSearch needs engine 'codex' with codexSandbox 'relay'`)
  return true
}

/** The one web_search value a relay config carries. It is always written out: an absent line lets Codex pick its own mode. */
function relayWebSearchMode(opts: CodexRenderOptions): 'cached' | 'disabled' {
  return opts.webSearch ? 'cached' : 'disabled'
}

// The persisted form of an agent-config.json: the DEFAULT identity is not
// written (the resolver would refuse `codexIdentity: "seat"` on a claude agent).
// codexSandbox is dropped for non-codex engines and when it is 'relay' (the
// codex default); 'full-access' on codex is the explicit opt-in and is kept.
export function omitDefaultCodexIdentity(config: AgentEngineConfig | Record<string, unknown>): Record<string, unknown> {
  const persisted: Record<string, unknown> = { ...config }
  if (persisted.codexIdentity === 'seat') delete persisted.codexIdentity
  if (persisted.engine !== 'codex' || persisted.codexSandbox === 'relay') delete persisted.codexSandbox
  delete persisted.pending
  // CODEXUI1213: the model and the effort are owner values and live only in the boundary store; the agent's own file
  // (its writable workspace) never carries them, so a stale copy there cannot outlive a clear.
  delete persisted.codexModel
  delete persisted.codexEffort
  delete persisted.codexBinary
  delete persisted.codexWebSearch
  return persisted
}

export function resolveCodexConfigDir(raw: unknown): string | null {
  return typeof raw === 'string' && isAbsolute(raw) ? expandAndValidateConfigDir(raw, '') : null
}

export function validateAgentEngine(config: Record<string, unknown>, hasChannel = false): AgentEngineConfig {
  const engine = resolveAgentEngine(config.engine)
  const raw = config.codexConfigDir
  let codexConfigDir: string | null = null
  if (raw !== undefined && raw !== null && raw !== '') {
    if (!resolveCodexConfigDir(raw)) {
      throw new Error('codexConfigDir must be an absolute, shell-safe config directory without parent traversal')
    }
    codexConfigDir = resolveCodexConfigDir(raw)
  }
  if (engine === 'codex') {
    if (!codexConfigDir) throw new Error('codexConfigDir is required for engine=codex')
    // CODEXGROMZOCH1213: a Codex agent may have Gromzo (gromzo: true); the dashboard holds its mxd connection
    // (gromzo-codex-bridge.ts) and the reply goes out through the relay shim. CODEXOPEN1214: in full-access mode too.
    // The one other allowed channel is the agent's own Telegram bot (channelProvider: 'telegram', telegram-codex-bridge.ts).
    // Every other channel stays refused.
    const bindings = Object.entries(config).some(([key, value]) =>
      !(key === 'gromzo' && value === true) &&
      !(key === 'channelProvider' && value === 'telegram') &&
      /channel|telegram|teams|slack|discord|googlechat|gromzo/i.test(key) &&
      value !== undefined && value !== null && value !== false && value !== '' &&
      !(Array.isArray(value) && value.length === 0))
    if (hasChannel || bindings) throw new Error('Codex agents cannot own channel bindings')
    if (config.remoteHost || config.runAsUser) throw new Error('Codex pilot agents must run locally as the dashboard user')
  }
  const codexIdentity = resolveCodexIdentity(config.codexIdentity, engine)
  const codexSandbox = resolveCodexSandbox(config.codexSandbox, engine)
  const launch = codexLaunchValues(config, engine)
  const codexBinary = resolveCodexBinary(config.codexBinary, engine)
  const codexWebSearch = resolveCodexWebSearch(config.codexWebSearch, engine, codexSandbox)
  return { engine, codexConfigDir, codexIdentity, codexSandbox, ...launch, ...(codexBinary !== undefined ? { codexBinary } : {}), ...(codexWebSearch ? { codexWebSearch } : {}) }
}

// CODEXUI1213: the Codex home the server gives an agent created without a codexConfigDir (the form never sends a path):
// store/codex-homes/<name>. store/ is hidden from every relay sandbox, so no Codex agent can read another one's home,
// and it is gitignored. The ONE place this path is formed; the Codex login (CODEXCHGATE1213 D) uses it too. The
// folder is made 0700 where it is created (scaffoldCodexHome), never here.
export function codexHomeFor(agentName: string): string {
  if (!agentName || agentName === '.' || agentName === '..' || /[/\\\0]/.test(agentName)) {
    throw new Error('Codex home agent name must be non-empty, not dot or dot-dot, and contain no slash, backslash or NUL')
  }
  return join(PROJECT_ROOT, 'store', 'codex-homes', agentName)
}

// CODEXUI1213 (Samu 96600, 5): a Codex agent may be created before its login, but it does not start until its home
// holds a login. The sign is only that auth.json is there as a regular file (a link is not one); its content is never
// read. The login itself is CODEXCHGATE1213 D.
export function codexHomeLoggedIn(home: string): boolean {
  try {
    return lstatSync(join(home, 'auth.json')).isFile()
  } catch {
    return false
  }
}

export function codexLoginMissingError(home: string): string {
  return `The Codex agent has no login yet: its Codex home ${home} holds no auth.json. ` +
    'It does not start until the Codex login is done for this agent.'
}

// GCALMAINAGENTID1219: MARVEEN_MAIN_SESSION_ID marks the main session (channels.sh); a sub-agent never carries it.
export const CHANNEL_SCRUB_VARS = ['TELEGRAM_BOT_TOKEN', 'SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN', 'DISCORD_BOT_TOKEN', 'TELEGRAM_STATE_DIR', 'SLACK_STATE_DIR', 'DISCORD_STATE_DIR', 'GOOGLECHAT_STATE_DIR', 'TEAMS_STATE_DIR', 'MARVEEN_MAIN_SESSION_ID'] as const
export const CHANNEL_TOKEN_UNSET = `unset ${CHANNEL_SCRUB_VARS.join(' ')}`

/** Options shared by both Codex renderers (and their preflight/scaffold wrappers). */
export interface CodexRenderOptions {
  /** Sandbox profile to render; omitted/'full-access' keeps the historical output. */
  profile?: CodexSandboxProfile
  /** Required by profile 'relay': names the agent in the MCP shim's env. */
  agentName?: string
  /** Required by profile 'relay': the Codex home (CODEX_HOME) the agent runs with; the relay sandbox hides it (auth.json, sessions, history). */
  codexHome?: string
  /** Profile 'relay' only: the agent has Gromzo (agent-config `gromzo: true`). Its replies go out through the shim,
   *  so the shim entry is rendered even when the agent's .mcp.json names no marveen-dashboard server (CODEXGROMZOREPLY1214). */
  gromzo?: boolean
  /** The agent's channel is its own Telegram bot (codexTelegramChannel): its replies (marveen_telegram_reply) go out
   *  through the shim, so the shim entry is rendered as for Gromzo, in either profile (CODEXTGREPLY1216). */
  telegram?: boolean
  /** Profile 'relay' only: the owner turned web search on (web_search = "cached" instead of "disabled", CODEXWEBSEARCH1224). */
  webSearch?: boolean
  /** Profile 'relay' only: the agent's own codexBinary, when the owner set one; a folder that holds it is never hidden (RELAYBACKUPS0102). */
  codexBinary?: string
}

// The one MCP entry the relay profile rewrites: the inherited dashboard server
// carries the agent's dashboard token, and under 'relay' no secret may reach
// the sandbox config, argv or environment. The shim is a plain stdio MCP
// server whose only configuration is the agent name and the relay spool
// directory -- the token stays with the daemon outside the sandbox. Every
// other server entry is dropped under 'relay'; under 'full-access' (or with
// opts omitted) NOTHING is replaced.
// Relay hides store/, the Codex home, mxd run dir, install .env, agents/,
// the main agent's channel state, ~/.claude, ~/.claude.json, ~/.codex, ~/.config/gh, ~/.ssh, ~/.gmail-mcp and the other credential homes, and sets
// web_search = "disabled" and features.apps = false.
const DASHBOARD_MCP_SERVER = 'marveen-dashboard'
// CODEXGROMZOREPLY1214: measured on Codex 0.177.4 (macOS): under approval_policy = "never" a shim tool call without
// this setting is refused ("MCP tool call requires approval, but approval policy is never"), and so it is with
// "auto", "prompt" and "writes" (the shim declares no read-only hints). Only "approve" lets the call reach the shim;
// the relay routes behind it keep their own checks. Rendered on the shim entry only, never on another server.
const RELAY_SHIM_APPROVAL_LINE = 'default_tools_approval_mode = "approve"'
export const CODEX_RELAY_PERMISSION_PROFILE = 'marveen-relay'
// Measured on Codex 0.163.0: its 32 KiB default truncates the synced AGENTS.md;
// the fallback lets Codex load the install-root CLAUDE.md as Claude Code does.
export const CODEX_PROJECT_DOC_MAX_BYTES = 262144
export const CODEX_PROJECT_DOC_FALLBACK_FILENAMES: readonly string[] = ['CLAUDE.md']

export function codexRelayDeniedReadRoots(): string[] {
  const lexical = join(PROJECT_ROOT, 'store')
  const roots = [lexical]
  try {
    const physical = realpathSync(lexical)
    if (physical !== lexical) roots.push(physical)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  return roots
}

// CODEXRELAYHARD1213: besides the install's own secrets, the host user's credential homes (the default Codex home
// with its auth.json, the gh login, SSH keys, the whole ~/.claude and ~/.claude.json) and the main agent's channel
// state (its isolated config dir and the install-scoped .claude/channels), which the shim could otherwise carry out.
export function codexRelaySecretReadRoots(): string[] {
  return [
    join(PROJECT_ROOT, '.env'),
    join(PROJECT_ROOT, 'agents'),
    join(PROJECT_ROOT, '.channels-config'),
    join(PROJECT_ROOT, '.claude', 'channels'),
    join(homedir(), '.claude'),
    join(homedir(), '.claude.json'),
    join(homedir(), '.codex'),
    join(homedir(), '.config', 'gh'),
    join(homedir(), '.ssh'),
    join(homedir(), '.gmail-mcp'),
    // CODEXRELAYMAINCFG1213: other credential homes measured readable from the relay sandbox (Geri, 41951), and the
    // main agent's own Claude login when the owner points MAIN_AGENT_CONFIG_DIR at it.
    join(homedir(), '.git-credentials'),
    join(homedir(), '.docker', 'config.json'),
    join(homedir(), '.supabase'),
    join(homedir(), '.config', 'rclone'),
    join(homedir(), '.config', 'stripe'),
    join(homedir(), '.marveen-bridge-signing'),
    join(homedir(), 'Library', 'Keychains'),
    join(homedir(), '.marveen'),
    join(homedir(), '.local', 'share', 'marveen-voice'),
    // RELAYBACKUPS0102: the install's own backups folder and MCP server list, the folder the drift repair copies
    // replaced files to, and the copy Claude Code keeps of ~/.claude.json.
    join(PROJECT_ROOT, 'backups'),
    join(PROJECT_ROOT, '.mcp.json'),
    join(homedir(), '.marveen-repair'),
    join(homedir(), '.claude.json.backup'),
    // The rest of SECRET_HOME_DIRS (drive-folder-allow-approval.ts); a test holds that list covered here.
    join(homedir(), '.config', 'google-calendar-mcp'),
    join(homedir(), '.config', 'marveen', 'google-service-account.json'),
    join(homedir(), '.config', 'google-drive-mcp'),
    join(homedir(), '.config', 'gcloud'),
    join(homedir(), '.aws'),
    join(homedir(), '.gnupg'),
    ...mainAgentConfigDirRoot(),
    ...claudeLoginDirRoots(),
  ]
}

// The same reading as resolveMainAgentConfigDir (agent-process.ts), without its existence check: a path the owner set
// is hidden whether or not it exists yet. Unset or not a valid config dir path: nothing is added.
function mainAgentConfigDirRoot(): string[] {
  let raw = ''
  try { raw = String(getEffectiveSettingValue('MAIN_AGENT_CONFIG_DIR') ?? '').trim() } catch { return [] }
  if (!raw) return []
  const dir = expandAndValidateConfigDir(raw, homedir())
  return dir ? [dir] : []
}

// RELAYBACKUPS0102: a folder that is or holds one of these places cannot be hidden: the agent would not start. Each place
// counts by its real path and as an entry of its real folder (a link there is used too). The real path is realpath(3)'s:
// on a file system that ignores letter case, realpathSync alone keeps the case as it was typed.
function relayOpenPlaces(paths: string[]): string[] {
  return paths.flatMap(p => {
    try { return [realPathThroughAncestors(p), join(realPathThroughAncestors(dirname(p)), basename(p))] } catch { return [resolve(p)] }
  })
}

/** Whether the folder with the real path [physical] is or holds one of [places] (relayOpenPlaces). */
function holdsOpenPlace(physical: string, places: string[]): boolean {
  return places.some(p => isAtOrBelow(p, physical))
}

// System folders a backup may point straight at; a folder of its own below one of them can be hidden.
const RELAY_SYSTEM_PLACES = ['/usr', '/usr/local', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/dev', '/proc', '/run', '/opt', '/var',
  '/var/tmp', '/tmp', '/private', '/System', '/Library']

// RELAYBACKUPS0102: the folders scripts/backup.sh wrote backups to outside the install's own backups/, one per line in
// store/backup-dirs.txt: each as written and by its real path. A line that cannot be used, or that names a folder which
// holds something the agent needs, is left out with a warning, and the agent starts. A folder that cannot be resolved
// now (a disk that is away, no right to look) is listed as written.
function relayBackupPlaces(workspace: string, codexBinary: string | undefined): string[] {
  const file = join(PROJECT_ROOT, 'store', 'backup-dirs.txt')
  let content: Buffer
  try { content = readFileSync(file) } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') logger.warn({ file, code }, 'codex relay: the list of backup folders cannot be read, so the folders on it are not hidden')
    return []
  }
  const agentsRoot = join(PROJECT_ROOT, 'agents')
  let names: string[] = []
  try { names = readdirSync(agentsRoot) } catch { names = [] }
  const node = onPath('node', process.env.PATH)
  const places = relayOpenPlaces([PROJECT_ROOT, agentsRoot, ...names.map(name => join(agentsRoot, name)), workspace, homedir(),
    process.execPath, ...(node ? [node] : []), codexBinary ?? codexBinForLaunch(), relayShimPath(), tmpdir(), ...RELAY_SYSTEM_PLACES])
  // As in relayLeftoverDenials: the seat check refuses an escaped path. And Codex reads a path with * ? [ or ] as a pattern,
  // which need not match the folder of that name (contains_glob_chars_for_platform in its permission_path.rs, 0.177.4).
  const plain = /^[^"\\*?[\]\p{Cc}]+$/u
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const found: string[] = []
  content.toString('latin1').split('\n').forEach((bytes, i) => {
    if (bytes === '') return
    let dir: string | undefined
    try { dir = utf8.decode(Buffer.from(bytes, 'latin1')) } catch { dir = undefined }
    if (dir === undefined || !plain.test(dir) || !isAbsolute(dir) || resolve(dir) !== dir) {
      logger.warn({ file, line: i + 1 }, 'codex relay: a line in the list of backup folders is not a usable path, so the folder it names is not hidden')
      return
    }
    let physical: string
    try { physical = realPathThroughAncestors(dir) } catch {
      logger.warn({ dir }, 'codex relay: a backup folder cannot be resolved now; it is hidden by the path it was written with')
      found.push(dir)
      return
    }
    // The third: a link to a folder that is away now. On Linux the link's own line can go out only when that one is listed.
    const forms = [dir, physical, relayRealPlace(dir)]
    if (!forms.every(form => plain.test(form))) {
      logger.warn({ dir }, 'codex relay: the real path of a backup folder cannot be written in the Codex config, so it is not hidden')
    } else if (holdsOpenPlace(physical, places)) {
      logger.warn({ dir, physical }, 'codex relay: a backup folder that is or holds the install, an agent folder, the home dir, a system folder or a program the agent runs is not hidden; give the backups a folder of their own (BACKUP_DIR, MARVEEN_BACKUP_COPY_DIR)')
    } else {
      found.push(...forms)
    }
  })
  return found
}

// CODEXRELAYOWNCFG1213: the other Claude logins the product itself points at. These are every configDir-mode plan in
// store/claude-plans.json (any of them can be rotated in for the main agent or named by an agent), and every agent's
// own claudeConfigDir. The files are read here rather than through claude-plans.ts / agent-config.ts, which import
// this module. A missing or unreadable file, bad JSON or an invalid path adds nothing, as the launcher would not use
// it either. CODEXRELAYOWNCFG2-1213: a claudeConfigDir inside agents/ is listed too, because a link there can point
// out of agents/ and the sandbox reads the target by its real path; the physical pair is added by the caller. The
// default agents/<name>/.claude-config (used with no claudeConfigDir) is listed when its real path is outside the
// real agents/ root; one that cannot be resolved (a link loop) points at nothing readable and adds nothing.
function claudeLoginDirRoots(): string[] {
  const home = homedir()
  const readJson = (path: string): unknown => {
    try { return JSON.parse(readFileSync(path, 'utf-8')) } catch { return null }
  }
  const dirs: string[] = []
  const plans = readJson(join(PROJECT_ROOT, 'store', 'claude-plans.json'))
  for (const plan of Array.isArray(plans) ? plans : []) {
    const raw = (plan as { configDir?: unknown } | null)?.configDir
    const dir = typeof raw === 'string' ? expandAndValidateConfigDir(raw, home) : null
    if (dir) dirs.push(dir)
  }
  const agentsRoot = join(PROJECT_ROOT, 'agents')
  let names: string[] = []
  try { names = readdirSync(agentsRoot) } catch { names = [] }
  // CODEXRELAYROOTBOUND1214: an agent's folder is writable from its relay box, so its claudeConfigDir field and its
  // .claude-config link are the agent's own words. A dir that is or holds an agent's folder (the install root and
  // agents/ hold them all) or the home dir would hide relay workspaces (each such launch refused), and one that cannot
  // be resolved would make the caller fail closed: such an entry is not listed, and a warning names it.
  const places = relayOpenPlaces([...names.map(name => join(agentsRoot, name)), home])
  const listable = (dir: string, name: string): boolean => {
    let physical: string
    try { physical = realPathThroughAncestors(dir) } catch {
      logger.warn({ agent: name, dir }, 'codex relay: a Claude config dir that cannot be resolved is not hidden (nothing readable behind it)')
      return false
    }
    const wide = holdsOpenPlace(physical, places)
    if (wide) logger.warn({ agent: name, dir, physical }, 'codex relay: a Claude config dir that is or holds the install, agents/, an agent folder or the home dir is not hidden (it would hide relay workspaces)')
    return !wide
  }
  for (const name of names.sort()) {
    const raw = (readJson(join(agentsRoot, name, 'agent-config.json')) as { claudeConfigDir?: unknown } | null)?.claudeConfigDir
    const dir = typeof raw === 'string' ? expandAndValidateConfigDir(raw, home) : null
    if (dir && listable(dir, name)) dirs.push(dir)
    const own = join(agentsRoot, name, '.claude-config')
    try {
      if (!codexPhysicalPath(own).startsWith(codexPhysicalPath(agentsRoot) + sep) && listable(own, name)) dirs.push(own)
    } catch { /* unresolvable: nothing readable behind it */ }
  }
  return dirs
}

/** The mxd run dir (agent.sock, dash.sock, per-agent token files); hidden from the relay sandbox. */
export function codexRelayMxdRunDir(): string {
  return dirname(MXD_AGENT_SOCK_DEFAULT)
}

type RelayTableEntry = { path: string; access: 'read' | 'write' | 'none'; since: 0 | 1 | 2 | 3 }

function codexRelayFilesystemTable(workspace: string, codexHome: string, webSearch = false, codexBinary?: string): RelayTableEntry[] {
  if (typeof codexHome !== 'string' || !codexHome || !isAbsolute(codexHome)) {
    throw new Error('relay sandbox profile needs the absolute Codex home (codexConfigDir) to hide it from the sandbox')
  }
  const runDir = codexRelayMxdRunDir()
  const ownRoots = [...codexRelayDeniedReadRoots(), resolve(codexHome), codexPhysicalPath(codexHome),
    runDir, codexPhysicalPath(runDir)]
  const secretRoots = codexRelaySecretReadRoots()
  const secretPaths = secretRoots.map(p => [resolve(p), codexPhysicalPath(p)])
  const denied = [...ownRoots, ...secretPaths.flat(), ...relayBackupPlaces(workspace, codexBinary)]
  const workspacePaths = [resolve(workspace), codexPhysicalPath(workspace)]
  const hidden = denied.find(path => workspacePaths.includes(path))
  if (hidden !== undefined) {
    throw new Error(`relay sandbox profile refuses workspace ${workspace}: it is ${hidden}, which the relay hides from the sandbox (store/, the Codex home, the mxd run dir, the install dotenv file, agents/, the main agent's channel state, ~/.claude, ~/.claude.json, ~/.codex, ~/.config/gh, ~/.ssh, ~/.gmail-mcp or another credential home); the workspace grant would replace that denial`)
  }
  // Agent workspaces live under agents/<name> by design, so the containment
  // check skips the two entries the agents/ root contributes (lexical and
  // physical). It skips them by origin, not by value: when agents/ resolves to
  // another hidden root, that root's own entry still refuses the workspace.
  const agents = join(PROJECT_ROOT, 'agents')
  const containmentRoots = [...ownRoots, ...secretPaths.filter((_, i) => secretRoots[i] !== agents).flat()]
  const root = containmentRoots.find(parent =>
    workspacePaths.some(child => child !== parent && child.startsWith(parent.endsWith(sep) ? parent : parent + sep)))
  if (root !== undefined) {
    throw new Error(`relay sandbox profile refuses workspace ${workspace}: it is inside ${root}, which the relay hides from the sandbox (store/, the Codex home, the mxd run dir, the install dotenv file, the main agent's channel state, ~/.claude, ~/.claude.json, ~/.codex, ~/.config/gh, ~/.ssh, ~/.gmail-mcp or another credential home); the workspace grant would open part of that hidden root`)
  }
  const entries: RelayTableEntry[] = [
    { path: '/', access: 'read', since: 0 }, { path: workspace, access: 'write', since: 0 },
    ...denied.map((path): RelayTableEntry => ({ path, access: 'none', since: 0 })),
    // CODEXRELAYOWNWORDS1214: the workspace is the agent's folder, and the server reads these two as the agent's
    // settings, so the box may not write them. After the hidden roots: a .claude-config link out stays 'none'.
    ...relayOwnWordsPaths(workspace).map((path): RelayTableEntry => ({ path, access: 'read', since: 1 })),
    // CODEXRELAYCHANNELS1216: after everything else, so the agent's own channel state is 'none' even inside the writable workspace.
    ...codexRelayChannelStatePaths(workspace).map((path): RelayTableEntry => ({ path, access: 'none', since: 2 })),
    // With web search on, the files the agent starts from are read-only in the box, absent ones included.
    ...(webSearch ? [...RELAY_PLAIN_FILES, RELAY_AGENTS_FOLDER] : [])
      .map((name): RelayTableEntry => ({ path: join(workspace, name), access: 'read', since: 3 })),
  ]
  const seen = new Set<string>()
  return entries.filter(({ path }) => {
    if (seen.has(path)) return false
    seen.add(path)
    return true
  })
}

// CODEXRELAYNESTED1225: a 'none' entry whose closest listed parent is 'none' too hides nothing more, and on Linux it
// stops the agent: Codex mounts the hidden parent read-only and empty, then bubblewrap cannot create the mount point
// inside it ("Can't mkdir parents for <install>/store/codex-homes/<agent>: Read-only file system"; measured with Codex
// 0.177.4 and bubblewrap 0.11.1). Such an entry is not rendered. The closest parent decides, so a 'none' entry in the
// agent's own writable folder stays, although agents/ above that folder is hidden.
function withoutNestedDenials(fullTable: RelayTableEntry[]): RelayTableEntry[] {
  const table = withoutLinkedDenials(fullTable)
  return table.filter((e) => e.access !== 'none' || accessAbove(table, e.path) !== 'none')
}

/** The access of the closest entry above [path] in the table; the path's own entry does not count. */
function accessAbove(table: RelayTableEntry[], path: string): RelayTableEntry['access'] | undefined {
  for (let at = path; at !== dirname(at);) {
    at = dirname(at)
    const above = table.find((e) => e.path === at)
    if (above !== undefined) return above.access
  }
  return undefined
}

// RELAYBACKUPS0102: on Linux bubblewrap cannot mount over a path that is a link or goes through one, and no command of the
// agent starts ("Can't mount tmpfs on <install>/backups: No such file or directory"; measured with Codex 0.177.4 and
// bubblewrap 0.9.0). Reading through the link ends at the real place, so where that one is hidden, the link's own line is
// not rendered. In the agent's own writable folder the line stays: the agent could put another link there.
function withoutLinkedDenials(table: RelayTableEntry[]): RelayTableEntry[] {
  if (process.platform !== 'linux') return table
  return table.filter((e) => {
    if (e.access !== 'none' || accessAbove(table, e.path) === 'write') return true
    const real = relayRealPlace(e.path)
    if (real === e.path) return true
    return (table.find((o) => o.path === real)?.access ?? accessAbove(table, real)) !== 'none'
  })
}

/** Where [path] leads, also when it is a link to a folder that is away now; the path itself when that cannot be told. */
function relayRealPlace(path: string): string {
  try {
    const real = codexPhysicalPath(path)
    return lstatSync(real, { throwIfNoEntry: false })?.isSymbolicLink()
      ? codexPhysicalPath(resolve(dirname(real), readlinkSync(real)))
      : real
  } catch {
    return path
  }
}

/**
 * The 'none' lines of a seat's filesystem table that are not in today's [table]: a place that was on the list when the
 * line was written (the real folder behind a link whose disk is away now, a Claude login taken out of the plans). Such a
 * line only hides more, so it stays and the agent starts; a disk that comes back while the agent runs is still hidden.
 * Only a path written the way the renderer writes one counts, and none that is, holds or is inside the agent's own folder,
 * by its path or by the real one, or holds another entry the agent may read: the strict check refuses those lines.
 */
function relayLeftoverDenials(lines: string[], fullTable: RelayTableEntry[]): RelayTableEntry[] {
  const listed = new Set(fullTable.map((e) => e.path))
  const own = fullTable.filter((e) => e.access === 'write').flatMap((e) => [e.path, codexPhysicalPath(e.path)])
  const granted = [...own, ...fullTable.filter((e) => e.access === 'read').map((e) => e.path)]
  const inside = (path: string, folder: string) => path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep)
  const real = (path: string) => {
    try {
      return codexPhysicalPath(path)
    } catch {
      return path // it cannot be resolved (a link that goes round): its written path decides
    }
  }
  return [...new Set(lines)].flatMap((l) => /^"([^"\\\p{Cc}]+)" = "none"$/u.exec(l)?.[1] ?? [])
    .filter((path) => !listed.has(path) && isAbsolute(path) && resolve(path) === path
      && [path, real(path)].every((p) => !granted.some((g) => inside(g, p)) && !own.some((folder) => inside(p, folder))))
    .map((path): RelayTableEntry => ({ path, access: 'none', since: 0 }))
}

/** What a seat's filesystem table has to hold: today's entries and the leftover ones in [lines], none below another that
 *  is hidden anyway (withoutNestedDenials), whichever of the two is above. */
function relaySeatTable(lines: string[], fullTable: RelayTableEntry[]): { table: RelayTableEntry[]; leftover: RelayTableEntry[] } {
  const leftover = relayLeftoverDenials(lines, fullTable)
  return { table: withoutNestedDenials([...fullTable, ...leftover]), leftover }
}

export function codexRelayFilesystemEntries(workspace: string, codexHome: string, webSearch = false, codexBinary?: string): Array<[string, 'read' | 'write' | 'none']> {
  return withoutNestedDenials(codexRelayFilesystemTable(workspace, codexHome, webSearch, codexBinary)).map(({ path, access }): [string, 'read' | 'write' | 'none'] => [path, access])
}

// What a relay agent starts from, in its folder.
const RELAY_PLAIN_FILES = ['CLAUDE.md', 'AGENTS.md', 'AGENTS.override.md', '.mcp.json']
const RELAY_AGENTS_FOLDER = '.agents'
const RELAY_AGENTS_FOLDER_MAX_ENTRIES = 5000

function relayOwnWordsPaths(workspace: string): string[] {
  return [join(workspace, 'agent-config.json'), join(workspace, '.claude-config')]
}

/** CODEXRELAYCHANNELS1216: the agent's own channel state (its bot token and access.json) lives in its folder, under
 *  .claude; the relay hides the agent's whole .claude folder, lexically and physically (a .claude that links out of
 *  the folder). Hiding only the channels subfolder was not enough: its parent stays writable, so a process inside the
 *  box could rename .claude and the next box read the channel state under the new name (measured, Codex 0.163.0).
 *  A hidden .claude itself cannot be renamed from inside the box (EBUSY). */
export function codexRelayChannelStatePaths(workspace: string): string[] {
  const dir = join(workspace, '.claude')
  return [dir, codexPhysicalPath(dir)]
}

/**
 * A relay seat rendered earlier lacks entries of today's filesystem table. This brings it up to date, in place: the
 * lines go where the renderer puts them, so the file matches a fresh render. Any number of 'none' lines may be missing
 * (RELAYBACKUPS0102: the hidden places grow with the product, and with each Claude login the owner adds); a 'read' line
 * may be missing only the way an earlier render lacks it (before CODEXRELAYOWNWORDS1214, or before the files the agent
 * starts from). A seat rendered before CODEXRELAYNESTED1225 also holds the 'none' lines below a hidden parent: those
 * lines go out. A 'none' line for a place no longer on the list stays where it is (relayLeftoverDenials). Anything else,
 * a 'read' or 'write' line that is not in today's table above all, is left for the strict check
 * (assertCodexSeatConfigCompatible) to judge. A link or a non-plain file in place of config.toml is refused, never
 * written through. Returns whether it wrote.
 */
export function upgradeRelaySeatOwnWords(home: string, workspace: string, identity: CodexIdentity, opts: CodexRenderOptions = {}): boolean {
  if (opts.profile !== 'relay' || identity !== 'seat') return false
  const configPath = join(home, 'config.toml')
  if (!existsSync(configPath)) return false
  const fullTable = codexRelayFilesystemTable(workspace, opts.codexHome ?? home, opts.webSearch, opts.codexBinary)
  const line = (e: RelayTableEntry) => `${JSON.stringify(e.path)} = ${JSON.stringify(e.access)}`
  const content = readFileSync(configPath, 'utf-8')
  // A file whose web search line is not the one wanted here is left to the strict check, unwritten.
  if (opts.webSearch && seatTopLevelLines(content).filter((l) => /^web_search\s*=/.test(l)).join('\n') !== `web_search = "${relayWebSearchMode(opts)}"`) return false
  const lines = content.split('\n')
  const header = `[permissions.${CODEX_RELAY_PERMISSION_PROFILE}.filesystem]`
  const start = lines.findIndex((l) => stripTomlComment(l).trim() === header)
  if (start === -1 || lines.findIndex((l, i) => i > start && stripTomlComment(l).trim() === header) !== -1) return false
  let end = start + 1
  while (end < lines.length && !stripTomlComment(lines[end]).trim().startsWith('[')) end++
  const body = lines.slice(start + 1, end).map((l) => stripTomlComment(l).trim()).filter((l) => l !== '')
  const present = new Set(body)
  const { table, leftover } = relaySeatTable(body, fullTable)
  const rendered = new Set(table.map(line))
  const known = new Set([...fullTable, ...leftover].map(line))
  if (present.size !== body.length || body.some((l) => !known.has(l))) return false
  const kept = leftover.filter((e) => rendered.has(line(e))).map((e) => e.path)
  if (kept.length > 0) logger.warn({ agent: opts.agentName, configPath, kept }, 'codexSandbox=relay: places no longer on the list stay hidden from the agent')
  const added = table.filter((e) => !present.has(line(e)))
  const grants = added.filter((e) => e.access !== 'none')
  // A missing 'read' or 'write' line is an earlier render only when every such line of that render and later is missing.
  if (grants.length > 0 && ![1, 3].some((gen) => {
    const later = table.filter((e) => e.access !== 'none' && e.since >= gen)
    return later.length === grants.length && grants.every((e) => e.since >= gen)
  })) return false
  if (added.length === 0 && body.every((l) => rendered.has(l))) return false
  if (!lstatSync(configPath).isFile()) {
    throw new Error(`codexSandbox=relay refuses the existing ${configPath}: it needs relay filesystem entries it does not have, and it is not a plain file, so they are not written through it. Delete it and start the agent so it is re-rendered`)
  }
  let removed = 0
  for (let i = end - 1; i > start; i--) {
    const l = stripTomlComment(lines[i]).trim()
    if (l === '' || rendered.has(l)) continue
    lines.splice(i, 1)
    end--
    removed++
  }
  // Each missing line goes right after the line the renderer puts before it.
  let at = start + 1
  for (const l of table.map(line)) {
    const found = lines.findIndex((x, i) => i > start && i < end && stripTomlComment(x).trim() === l)
    if (found === -1) {
      lines.splice(at, 0, l)
      end++
      at++
    } else {
      at = found + 1
    }
  }
  atomicWriteFileSync(configPath, lines.join('\n'), { mode: 0o600 })
  const parts: string[] = []
  if (added.some((e) => e.since === 1)) parts.push("the read entries for the agent's own settings (CODEXRELAYOWNWORDS1214)")
  if (added.some((e) => e.since === 2)) parts.push("the none entry for the agent's channel state (CODEXRELAYCHANNELS1216)")
  if (added.some((e) => e.since === 3)) parts.push('the read entries for the files the agent starts from')
  const hidden = added.filter((e) => e.since === 0).length
  if (hidden > 0) parts.push(`${hidden} none entr${hidden === 1 ? 'y' : 'ies'} for places hidden since (RELAYBACKUPS0102)`)
  const done = [
    ...(parts.length > 0 ? [`added ${parts.join(' and ')}`] : []),
    ...(removed > 0 ? [`removed ${removed} none line(s) for places hidden by another line (CODEXRELAYNESTED1225)`] : []),
  ]
  logger.info({ agent: opts.agentName, configPath }, `codexSandbox=relay: ${done.join('; ')}`)
  return true
}

/**
 * CODEXGROMZOREPLY1214: a relay seat of a Gromzo agent rendered before the shim entry was rendered for Gromzo has no
 * marveen-dashboard entry, so the agent receives Gromzo messages but has no tool to answer. Only a file that names no
 * marveen-dashboard at all (outside comments) gets the shim section a fresh render has, appended as written there.
 * A shim section rendered before RELAY_SHIM_APPROVAL_LINE (its tool calls are refused under approval_policy = "never")
 * gets the line only when the file holds that older render byte for byte, once; any other file that names
 * marveen-dashboard is left for the strict check (assertCodexSeatConfigCompatible) to judge. Whether a shim belongs
 * is the render's decision (relayServers, from the same servers and options the start renders with): without one the
 * fresh render has no shim section, and nothing is written. A link or a non-plain file in place of config.toml is
 * refused, never written through. An agent whose channel is its own Telegram bot gets the same upgrade
 * (CODEXTGREPLY1216). Returns whether it wrote.
 */
export function upgradeRelaySeatGromzoShim(home: string, workspace: string, servers: Record<string, unknown>, identity: CodexIdentity, opts: CodexRenderOptions = {}): boolean {
  // CODEXOPEN1214: a full-access seat only for a Gromzo agent, where the render's marveen-dashboard entry is the shim.
  if (!rendersRelayShim(opts) || identity !== 'seat') return false
  const configPath = join(home, 'config.toml')
  if (!existsSync(configPath)) return false
  const rendered = renderCodexConfig(workspace, servers, { ...opts, codexHome: opts.codexHome ?? home })
  const at = rendered.indexOf(`\n[mcp_servers.${JSON.stringify(DASHBOARD_MCP_SERVER)}]`)
  if (at === -1) return false
  const shim = rendered.slice(at)
  const text = readFileSync(configPath, 'utf-8')
  let next: string
  let what: string
  if (!text.split('\n').some((line) => stripTomlComment(line).includes(DASHBOARD_MCP_SERVER))) {
    // R4-F8: the shim section only. In a full-access render it can sit before other servers, which the file already
    // holds: appending the render from the entry to its end wrote their tables a second time (invalid TOML).
    const section = dashboardSection(rendered)
    if (section === null) return false
    // R6: another spelling of the entry key (a quoted or escaped name) is not a mention of the plain name, so the
    // file reached this branch; on a full-access seat it is not written, and the start is refused.
    if (opts.profile !== 'relay' && (!lineBasedTomlReadable(text) || text.split('\n').some(namesDashboardEntry))) return false
    next = `${text.endsWith('\n') ? text : `${text}\n`}${section.endsWith('\n') ? section : `${section}\n`}`
    what = 'added the relay shim entry for the agent\'s Gromzo or Telegram replies'
  } else {
    const olderShim = shim.replace(`\n${RELAY_SHIM_APPROVAL_LINE}\n`, '\n')
    if (olderShim !== shim && text.split(olderShim).length === 2) {
      next = text.replace(olderShim, () => shim)
      what = 'added the tool approval setting to the relay shim entry'
    } else {
      // R4-F7: a full-access seat rendered before the agent got its Telegram bot or Gromzo holds the inherited
      // marveen-dashboard entry (no reply tool). That entry, exactly as the render without the option writes it, is
      // replaced by the shim section of the fresh render; the entry keeps its position in both renders.
      if (opts.profile === 'relay') return false
      const inherited = dashboardSection(renderCodexConfig(workspace, servers, { ...opts, codexHome: opts.codexHome ?? home, gromzo: false, telegram: false }))
      const fresh = dashboardSection(rendered)
      if (inherited === null || fresh === null || inherited === fresh || text.split(inherited).length !== 2) return false
      // The match must be the whole entry: what follows it opens a new table or ends the file. A key added by hand
      // after the inherited lines would otherwise stay, under the shim's tables.
      const i = text.indexOf(inherited)
      if (!SECTION_BOUNDARY.test(text.slice(i + inherited.length))) return false
      // R5: the substring match does not see the TOML structure. A file this line-based reading cannot follow, or a
      // line naming marveen-dashboard outside the matched entry (a hand-added subtable such as its .env or .tools.x,
      // anywhere in the file), is not written over: the shim's own tables would appear twice, or the subtable would
      // stay in effect under the shim. The start is then refused by assertCodexReplyShimSeat.
      if (!lineBasedTomlReadable(text) || !namedOnlyWithin(text, i, i + inherited.length)) return false
      next = text.replace(inherited, () => fresh)
      what = 'replaced the inherited marveen-dashboard entry by the relay shim for the agent\'s Gromzo or Telegram replies (R4-F7)'
    }
  }
  if (!lstatSync(configPath).isFile()) {
    throw new Error(`codexSandbox=${opts.profile === 'relay' ? 'relay' : 'full-access'} refuses the existing ${configPath}: it needs the relay shim entry for the agent's Gromzo or Telegram replies, and it is not a plain file, so it is not written through. Delete it and start the agent so it is re-rendered`)
  }
  atomicWriteFileSync(configPath, next, { mode: 0o600 })
  logger.info({ agent: opts.agentName, configPath }, `codexSandbox=${opts.profile === 'relay' ? 'relay' : 'full-access'}: ${what} (CODEXGROMZOREPLY1214)`)
  return true
}

// The marveen-dashboard section of a render: from its header line up to the next table that opens a new block
// ("\n\n[") or the end of the string, so its .env subtable belongs to it. Null when the render has none.
function dashboardSection(rendered: string): string | null {
  const at = rendered.indexOf(`\n[mcp_servers.${JSON.stringify(DASHBOARD_MCP_SERVER)}]`)
  if (at === -1) return null
  const end = rendered.indexOf('\n\n[', at + 1)
  return end === -1 ? rendered.slice(at) : rendered.slice(at, end)
}

/**
 * R4-F7: a full-access seat of an agent with a Telegram bot or Gromzo needs the relay shim as its marveen-dashboard
 * entry, its only reply path. After the upgrade the file must (R5):
 *  a. be readable line by line: no TOML multi-line string (''' or """) and every value closes on its own line;
 *  b. hold the fresh render's shim section exactly once;
 *  c. have only blank or comment lines after that section, then a table header or the end of the file (a key added
 *     after it would land in the shim's env table);
 *  d. name marveen-dashboard as a key (a table header, a subtable, a dotted or plain key) only inside that section.
 * Otherwise (an edited inherited entry the upgrade could not replace, a hand-added subtable, no marveen-dashboard
 * table at all because another line only mentions the name) the start is refused with the remedy. The relay
 * profile is judged by assertCodexSeatConfigCompatible; the overrides identity gets the shim through -c overrides and
 * is not touched.
 */
export function assertCodexReplyShimSeat(home: string, workspace: string, servers: Record<string, unknown>, identity: CodexIdentity, opts: CodexRenderOptions = {}): void {
  if (!rendersRelayShim(opts) || opts.profile === 'relay' || identity !== 'seat') return
  const configPath = join(home, 'config.toml')
  if (!existsSync(configPath)) return
  const text = readFileSync(configPath, 'utf-8')
  if (!lineBasedTomlReadable(text)) {
    throw new Error(`codexSandbox=full-access refuses the existing ${configPath}: the agent has a Telegram or Gromzo channel, and the file has a TOML multi-line string or a value that does not close on its own line, which this line-based check cannot read, so it cannot confirm the relay shim entry. Delete the file and start the agent so it is re-rendered`)
  }
  const fresh = dashboardSection(renderCodexConfig(workspace, servers, { ...opts, codexHome: opts.codexHome ?? home }))
  if (fresh !== null && text.split(fresh).length === 2) {
    const i = text.indexOf(fresh)
    if (SECTION_BOUNDARY.test(text.slice(i + fresh.length)) && namedOnlyWithin(text, i, i + fresh.length)) return
  }
  throw new Error(`codexSandbox=full-access refuses the existing ${configPath}: the agent has a Telegram or Gromzo channel, and its marveen-dashboard entry is missing or is not the relay shim, so it could not reply. Delete the file and start the agent so it is re-rendered`)
}

// Read at call time: PROJECT_ROOT may be a lazily mocked getter in tests, which an import-time read would break.
export function relayShimPath(): string {
  return join(PROJECT_ROOT, 'scripts', 'codex-relay', 'mcp-shim.mjs')
}

// Like relayShimPath, resolve PROJECT_ROOT only when called.
export function codexRelayDir(agentName: string): string {
  if (!agentName || agentName === '.' || agentName === '..' || /[/\\\0]/.test(agentName)) {
    throw new Error('relay agent name must be non-empty, not dot or dot-dot, and contain no slash, backslash or NUL')
  }
  return join(PROJECT_ROOT, 'store', 'codex-relay', agentName)
}

/**
 * The `-c` overrides file of a codexIdentity=overrides agent. The one place its path is decided: the writer below, the
 * launcher call (agent-process.ts), the trace check and the removal all ask here.
 */
export function codexLaunchFilePath(agentName: string): string {
  // The same rule for a usable agent name as the relay spool's.
  return join(PROJECT_ROOT, 'store', 'codex-launch', `${basename(codexRelayDir(agentName))}.overrides`)
}

/** Where earlier versions wrote the overrides file: the agent's own folder. Never read any more; a start removes it. */
export function workspaceCodexOverridesPath(workspace: string): string {
  return join(workspace, '.codex-overrides')
}

function writeCodexLaunchFile(agentName: string, content: string): void {
  const path = codexLaunchFilePath(agentName)
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!lstatSync(dir).isDirectory()) throw new Error(`The Codex launch folder ${dir} is a link, not a plain folder. Move it aside and start the agent again`)
  chmodSync(dir, 0o700)
  const current = lstatSync(path, { throwIfNoEntry: false })
  if (current && !current.isFile()) throw new Error(`The Codex launch file ${path} is a link or not a plain file. Move it aside and start the agent again`)
  atomicWriteFileSync(path, content, { mode: 0o600 })
}

/** Remove an agent's launch file, when the agent itself is removed or replaced. */
export function removeCodexLaunchFile(agentName: string): void {
  unlinkIfPresent(codexLaunchFilePath(agentName))
}

// unlink removes a link itself, never the file it points to.
function unlinkIfPresent(path: string): void {
  try {
    unlinkSync(path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
}

// The earlier file can hold token values, so it does not stay in the agent's folder. A relay agent does not start
// while it is there; a full-access agent does, with a warning.
function removeWorkspaceCodexOverrides(workspace: string, opts: CodexRenderOptions): void {
  const path = workspaceCodexOverridesPath(workspace)
  try {
    unlinkIfPresent(path)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? String(err)
    if (opts.profile === 'relay') throw new Error(`codexSandbox=relay refuses to start: ${path}, left there by an earlier version, cannot be removed (${code}). Remove it yourself, then start the agent`)
    logger.warn({ agent: opts.agentName, path, code }, 'the Codex overrides file of an earlier version cannot be removed from the agent folder; it is not read any more')
  }
}

// Whether a rendered marveen-dashboard entry is the relay shim: always under relay, and in full-access mode for a
// Gromzo agent (CODEXOPEN1214) or an agent whose channel is
// its own Telegram bot (CODEXTGREPLY1216). Otherwise a full-access agent's inherited servers pass through as they are.
function rendersRelayShim(opts: CodexRenderOptions): boolean {
  return opts.profile === 'relay' || opts.gromzo === true || opts.telegram === true
}

function relayServers(servers: Record<string, unknown>, opts: CodexRenderOptions): Record<string, unknown> {
  if (!rendersRelayShim(opts)) return servers
  const agentName = opts.agentName
  if (typeof agentName !== 'string' || !agentName) {
    throw new Error('relay sandbox profile needs the agent name for the MCP shim entry')
  }
  const relayDir = codexRelayDir(agentName)
  // CODEXGROMZOREPLY1214: a Gromzo agent and an agent with its own Telegram bot get the shim without a marveen-dashboard
  // entry too (their only reply path); an agent with none of these keeps no MCP server, as before.
  if (!(DASHBOARD_MCP_SERVER in servers) && opts.gromzo !== true && opts.telegram !== true) return {}
  const shim = {
    command: 'node',
    args: [relayShimPath()],
    env: {
      MARVEEN_AGENT_NAME: agentName,
      MARVEEN_RELAY_DIR: relayDir,
    },
  }
  // CODEXOPEN1214: a full-access Gromzo agent keeps its inherited servers, and the shim is its marveen-dashboard entry
  // (an inherited entry of that name is replaced: the shim serves the same tools without holding the token).
  if (opts.profile !== 'relay') return { ...servers, [DASHBOARD_MCP_SERVER]: shim }
  return { [DASHBOARD_MCP_SERVER]: shim }
}

/** Names of inherited MCP servers that the relay profile does not render. */
export function relayDroppedMcpServers(servers: Record<string, unknown>, opts: CodexRenderOptions = {}): string[] {
  if (opts.profile !== 'relay') return []
  return Object.keys(servers).filter(name => name !== DASHBOARD_MCP_SERVER).sort()
}

export function renderCodexConfig(workspace: string, servers: Record<string, unknown>, opts: CodexRenderOptions = {}): string {
  const rendered = relayServers(servers, opts)
  // workspace-write has no full-access warning to hide, so under 'relay' the
  // [notice] block is omitted entirely (and the sandbox is nailed to the
  // workspace with the network off). Hide store/, the Codex home, mxd run dir,
  // install .env, agents/, the main agent's channel state, ~/.claude, ~/.claude.json, ~/.codex, ~/.config/gh, ~/.ssh, ~/.gmail-mcp and the other credential homes;
  // set web_search = "disabled", features.apps = false and features.daemon_auto_start = false; disable startup update checks.
  const lines = opts.profile === 'relay'
    ? ['sandbox_mode = "workspace-write"', 'approval_policy = "never"',
      `project_doc_max_bytes = ${CODEX_PROJECT_DOC_MAX_BYTES}`,
      `project_doc_fallback_filenames = ${JSON.stringify(CODEX_PROJECT_DOC_FALLBACK_FILENAMES)}`,
      `default_permissions = ${JSON.stringify(CODEX_RELAY_PERMISSION_PROFILE)}`,
      `web_search = "${relayWebSearchMode(opts)}"`,
      'check_for_update_on_startup = false',
      '', '[sandbox_workspace_write]', 'network_access = false',
      'exclude_slash_tmp = true', 'exclude_tmpdir_env_var = true', '',
      '[shell_environment_policy]', 'inherit = "core"', '',
      `[permissions.${CODEX_RELAY_PERMISSION_PROFILE}.filesystem]`,
      ...codexRelayFilesystemEntries(workspace, opts.codexHome!, opts.webSearch, opts.codexBinary).map(([path, access]) => `${JSON.stringify(path)} = ${JSON.stringify(access)}`), '',
      '[features]', 'apps = false', 'daemon_auto_start = false', '',
      `[projects.${JSON.stringify(workspace)}]`, 'trust_level = "trusted"', '', '[mcp_servers]']
    : ['sandbox_mode = "danger-full-access"', 'approval_policy = "never"',
      `project_doc_max_bytes = ${CODEX_PROJECT_DOC_MAX_BYTES}`,
      `project_doc_fallback_filenames = ${JSON.stringify(CODEX_PROJECT_DOC_FALLBACK_FILENAMES)}`,
      'check_for_update_on_startup = false',
      '', '[notice]', 'hide_full_access_warning = true', '',
      `[projects.${JSON.stringify(workspace)}]`, 'trust_level = "trusted"', '', '[mcp_servers]']
  for (const [name, raw] of Object.entries(rendered)) {
    const server = raw as { command?: string; args?: string[]; env?: Record<string, string>; cwd?: string }
    if (!server?.command) throw new Error('Codex pilot requires inherited stdio MCP servers')
    lines.push('', `[mcp_servers.${JSON.stringify(name)}]`, `command = ${JSON.stringify(server.command)}`)
    if (server.args) lines.push(`args = ${JSON.stringify(server.args)}`)
    if (server.cwd) lines.push(`cwd = ${JSON.stringify(server.cwd)}`)
    if (rendersRelayShim(opts) && name === DASHBOARD_MCP_SERVER) lines.push(RELAY_SHIM_APPROVAL_LINE)
    if (server.env) {
      const forwarded = forwardedEnvKeys(server.env)
      for (const key of forwarded) {
        if (withheldFromCodex(key)) throw new Error(`MCP environment variable ${key} is withheld from Codex agents`)
      }
      if (forwarded.length) lines.push(`env_vars = ${JSON.stringify(forwarded)}`)
      const literal = Object.entries(server.env).filter(([key]) => !forwarded.includes(key))
      for (const [key] of literal) {
        if (withheldFromCodex(key)) throw new Error(`MCP environment variable ${key} is withheld from Codex agents`)
        const shimKey = rendersRelayShim(opts) && name === DASHBOARD_MCP_SERVER && (key === 'MARVEEN_AGENT_NAME' || key === 'MARVEEN_RELAY_DIR')
        if (!shimKey) {
          throw new Error(`MCP environment variable ${key} of server ${name} would be written into config.toml as a literal value; config.toml takes MCP env values only by reference: set it to \${${key}} (forwarded through env_vars) and provide ${key} in the dashboard's environment`)
        }
      }
      if (literal.length) {
        lines.push(`[mcp_servers.${JSON.stringify(name)}.env]`)
        for (const [key, value] of literal) lines.push(`${JSON.stringify(key)} = ${JSON.stringify(value)}`)
      }
    }
  }
  return `${lines.join('\n')}\n`
}

/** Env entries whose value is exactly the forwarding sentinel `${KEY}`: codex takes those from its own environment. */
function forwardedEnvKeys(env: Record<string, string>): string[] {
  return Object.entries(env).filter(([key, value]) => value === '${' + key + '}').map(([key]) => key)
}

// A dotted `-c` key is split on '.', so a segment carrying a '.' cannot be
// expressed at all -- which is why the workspace path (and every server / env
// name) is restricted instead of escaped.
const CODEX_OVERRIDE_SEGMENT_ALLOWED = /^[A-Za-z0-9_-]+$/
// The workspace becomes part of the key (`projects.<workspace>.trust_level`):
// '.' would split it, quotes would break the key=value line, and whitespace (a
// newline included) would break the one-override-per-line file the launcher reads.
// R1 review: '=' would end the key (codex splits key=value at the first '='), so the
// workspace is held to an allow-list instead of a deny-list.
const CODEX_OVERRIDE_WORKSPACE_ALLOWED = /^\/[A-Za-z0-9_\/-]+$/
// R1 review: a literal value lands on argv (world-readable /proc/<pid>/cmdline), so a
// withheld name or a credential-shaped name is refused as a literal too; a *_PATH,
// *_FILE, *_DIR or *_URL name carries a location, not the secret itself.
const CODEX_OVERRIDE_SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|CREDENTIAL|AUTH|COOKIE|PRIVATE)/i
const CODEX_OVERRIDE_LOCATION_NAME = /_(PATH|FILE|DIR|URL)$/i
function withheldFromCodex(key: string): boolean {
  return /^(CLAUDE|ANTHROPIC)/.test(key) || CHANNEL_SCRUB_VARS.some(scrub => scrub === key)
}

/**
 * codexIdentity='overrides': the SAME settings renderCodexConfig writes into the
 * seat's config.toml, expressed as `codex -c key=value` overrides (value side is
 * valid TOML, strings via JSON.stringify). Relay hides store/, the Codex home,
 * mxd run dir, install .env, agents/, the main agent's channel state, ~/.claude, ~/.claude.json, ~/.codex, ~/.config/gh, ~/.ssh, ~/.gmail-mcp and the other credential homes;
 * sets web_search = "disabled" and features.apps = false; disables startup update checks.
 * Neither renderer expands `${VAR}`; here the result also lands on argv
 * (visible in `ps`), so only env_vars forwarding is allowed for secrets.
 */
export function renderCodexOverrides(workspace: string, servers: Record<string, unknown>, opts: CodexRenderOptions = {}): string[] {
  if (!isAbsolute(workspace) || !CODEX_OVERRIDE_WORKSPACE_ALLOWED.test(workspace)) {
    throw new Error(`codexIdentity=overrides needs an absolute workspace path of letters, digits, '_', '-' and '/' only (no '.', quotes, '=' or whitespace): ${JSON.stringify(workspace)}`)
  }
  const rendered = relayServers(servers, opts)
  const entries = opts.profile === 'relay' ? codexRelayFilesystemEntries(workspace, opts.codexHome!, opts.webSearch, opts.codexBinary) : []
  if (entries.some(([path]) => path.includes('\n') || path.includes('\0'))) {
    throw new Error('relay filesystem entry path must not contain a newline or NUL')
  }
  // Same settings as the relay branch of renderCodexConfig, in -c form; no
  // notice.hide_full_access_warning line (there is no warning to hide).
  const overrides = opts.profile === 'relay'
    ? [
      'sandbox_mode="workspace-write"',
      'approval_policy="never"',
      `default_permissions=${JSON.stringify(CODEX_RELAY_PERMISSION_PROFILE)}`,
      `web_search="${relayWebSearchMode(opts)}"`,
      'check_for_update_on_startup=false',
      'sandbox_workspace_write.network_access=false',
      'sandbox_workspace_write.exclude_slash_tmp=true',
      'sandbox_workspace_write.exclude_tmpdir_env_var=true',
      'shell_environment_policy.inherit="core"',
      `permissions.${CODEX_RELAY_PERMISSION_PROFILE}.filesystem={${entries.map(([path, access]) => `${JSON.stringify(path)}=${JSON.stringify(access)}`).join(',')}}`,
      'features.apps=false',
      'features.daemon_auto_start=false',
      `projects.${workspace}.trust_level="trusted"`,
      `project_doc_max_bytes=${CODEX_PROJECT_DOC_MAX_BYTES}`,
      `project_doc_fallback_filenames=${JSON.stringify(CODEX_PROJECT_DOC_FALLBACK_FILENAMES)}`,
    ]
    : [
      'sandbox_mode="danger-full-access"',
      'approval_policy="never"',
      'check_for_update_on_startup=false',
      'notice.hide_full_access_warning=true',
      `projects.${workspace}.trust_level="trusted"`,
      `project_doc_max_bytes=${CODEX_PROJECT_DOC_MAX_BYTES}`,
      `project_doc_fallback_filenames=${JSON.stringify(CODEX_PROJECT_DOC_FALLBACK_FILENAMES)}`,
    ]
  for (const [name, raw] of Object.entries(rendered)) {
    if (!CODEX_OVERRIDE_SEGMENT_ALLOWED.test(name)) {
      throw new Error(`MCP server name ${JSON.stringify(name)} cannot be expressed as a Codex -c override`)
    }
    const server = raw as { command?: string; args?: string[]; env?: Record<string, string>; cwd?: string }
    if (typeof server?.command !== 'string' || !server.command) throw new Error('Codex pilot requires inherited stdio MCP servers')
    overrides.push(`mcp_servers.${name}.command=${JSON.stringify(server.command)}`)
    if (server.args) overrides.push(`mcp_servers.${name}.args=${JSON.stringify(server.args)}`)
    if (server.cwd) overrides.push(`mcp_servers.${name}.cwd=${JSON.stringify(server.cwd)}`)
    if (rendersRelayShim(opts) && name === DASHBOARD_MCP_SERVER) overrides.push(`mcp_servers.${name}.default_tools_approval_mode="approve"`)
    if (server.env) {
      for (const key of Object.keys(server.env)) {
        if (!CODEX_OVERRIDE_SEGMENT_ALLOWED.test(key)) {
          throw new Error(`MCP environment variable name ${JSON.stringify(key)} cannot be expressed as a Codex -c override`)
        }
      }
      const forwarded = forwardedEnvKeys(server.env)
      for (const key of forwarded) {
        if (withheldFromCodex(key)) {
          throw new Error(`MCP environment variable ${key} is withheld from Codex agents`)
        }
      }
      if (forwarded.length) overrides.push(`mcp_servers.${name}.env_vars=${JSON.stringify(forwarded)}`)
      const literal = Object.entries(server.env).filter(([key]) => !forwarded.includes(key))
      for (const [key, value] of literal) {
        if (typeof value !== 'string') throw new Error(`MCP environment variable ${key} must have a string value`)
        if (withheldFromCodex(key)) throw new Error(`MCP environment variable ${key} is withheld from Codex agents`)
        if (CODEX_OVERRIDE_SECRET_NAME.test(key) && !CODEX_OVERRIDE_LOCATION_NAME.test(key)) {
          throw new Error(`MCP environment variable ${key} looks like a credential and would land on argv with codexIdentity=overrides; forward it via env_vars instead`)
        }
        if (value.includes('${')) {
          throw new Error(`MCP environment variable ${key} cannot use \${...} expansion with codexIdentity=overrides; forward it via env_vars instead`)
        }
        if (value.includes('\n') || value.includes('\0')) {
          throw new Error(`MCP environment variable ${key} must not contain a newline or NUL`)
        }
        overrides.push(`mcp_servers.${name}.env.${key}=${JSON.stringify(value)}`)
      }
    }
  }
  return overrides
}

// R2-1 review (fix 7): the dashboard entry's table header has TWO spellings --
// the renderer's quoted key and a hand-written bare key -- and a config.toml
// may contain either or both, so both markers are scanned, at every position.
const DASHBOARD_ENTRY_MARKERS = ['[mcp_servers."marveen-dashboard"', '[mcp_servers.marveen-dashboard'] as const
// An assignment line is `key = value`, where the key may be bare,
// basic-quoted ("...") or literal-quoted ('...'); a comment line is not an
// assignment, whatever it mentions.
const DASHBOARD_ENTRY_ASSIGNMENT = /^\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*=/

// R5/R6: does a line (cut at its comment) NAME the marveen-dashboard entry as a key: a table header or
// array-of-tables header whose key starts mcp_servers.<name>, or a key/value line whose dotted key starts <name> or
// mcp_servers.<name>? The key is read segment by segment (R6), so a quoted, literal-quoted or escaped spelling of
// either part is the same key; a longer name (marveen-dashboard-dev) and a value that merely contains the word do
// not match. A key this reading cannot decode counts as naming the entry: the start is refused, never let through.
function namesDashboardEntry(line: string): boolean {
  const read = tomlLineKey(stripTomlComment(line).trim())
  if (read === null) return true
  const { header, key } = read
  if (key[0] === 'mcp_servers' && key[1] === DASHBOARD_MCP_SERVER) return true
  return !header && key[0] === DASHBOARD_MCP_SERVER
}

// R6: the dotted key a line defines: a table or array-of-tables header's key, or the key before '=' of a key/value
// line (an empty key for any other line); null when the line starts a key this reading cannot decode.
const TOML_KEY_SEGMENT = /^[ \t]*("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)[ \t]*/
function tomlLineKey(line: string): { header: boolean, key: string[] } | null {
  const header = line.startsWith('[')
  let rest = header ? line.slice(line.startsWith('[[') ? 2 : 1) : line
  const key: string[] = []
  for (;;) {
    const m = TOML_KEY_SEGMENT.exec(rest)
    if (m === null) return header ? null : { header, key: [] }
    const segment = tomlKeySegment(m[1])
    if (segment === null) return null
    key.push(segment)
    rest = rest.slice(m[0].length)
    if (!rest.startsWith('.')) break
    rest = rest.slice(1)
  }
  if (header) return rest.startsWith(']') ? { header, key } : null
  return rest.startsWith('=') ? { header, key } : { header, key: [] }
}

// R6: one key segment as TOML reads it: a bare key as written, a literal string without its quotes, a basic string
// with its escapes decoded (\b \t \n \f \r \e \" \\ \xHH \uHHHH \UHHHHHHHH); null for any other escape.
const TOML_SIMPLE_ESCAPES: Record<string, string> = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', e: '\x1b', '"': '"', '\\': '\\' }
function tomlKeySegment(raw: string): string | null {
  if (raw.startsWith("'")) return raw.slice(1, -1)
  if (!raw.startsWith('"')) return raw
  const body = raw.slice(1, -1)
  let out = ''
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== '\\') {
      out += body[i]
      continue
    }
    const c = body[i + 1] ?? ''
    const width = c === 'u' ? 4 : c === 'U' ? 8 : c === 'x' ? 2 : 0
    if (width > 0) {
      const hex = body.slice(i + 2, i + 2 + width)
      if (!new RegExp(`^[0-9A-Fa-f]{${width}}$`).test(hex)) return null
      const code = parseInt(hex, 16)
      if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return null
      out += String.fromCodePoint(code)
      i += 1 + width
    } else if (Object.prototype.hasOwnProperty.call(TOML_SIMPLE_ESCAPES, c)) {
      out += TOML_SIMPLE_ESCAPES[c]
      i += 1
    } else {
      return null
    }
  }
  return out
}

// R5: what may follow a whole marveen-dashboard section: only blank or comment lines, then a table header or the end
// of the file. Shared by the R4-F7 upgrade and assertCodexReplyShimSeat.
const SECTION_BOUNDARY = /^(?:[ \t]*(?:#[^\n]*)?\n)*[ \t]*(?:\[|$)/

// R5: the limits of the line-based reading (the same two the relay check enforces): no TOML multi-line string, and
// every line, cut at its comment, closes its braces and brackets on its own. R6: a multi-line string is one that
// STARTS with ''' or """ outside another string; three apostrophes inside a rendered basic string (a server name or
// argument) are text, and refusing them refused every start after the first.
function lineBasedTomlReadable(text: string): boolean {
  return text.split('\n').every((line) => {
    const code = stripTomlComment(line).trim()
    return !opensMultilineString(code) && tomlLineCloses(code)
  })
}

// R6: does a ''' or """ start a string on this line (outside a basic or literal string)?
function opensMultilineString(line: string): boolean {
  let quote = ''
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote === '"') {
      if (ch === '\\') i++
      else if (ch === '"') quote = ''
    } else if (quote === "'") {
      if (ch === "'") quote = ''
    } else if (ch === '"' || ch === "'") {
      if (line[i + 1] === ch && line[i + 2] === ch) return true
      quote = ch
    }
  }
  return false
}

// R5: does every line of text that names the marveen-dashboard entry start inside the character range [start, end)?
function namedOnlyWithin(text: string, start: number, end: number): boolean {
  let offset = 0
  for (const line of text.split('\n')) {
    if (namesDashboardEntry(line) && (offset < start || offset >= end)) return false
    offset += line.length + 1
  }
  return true
}

// Cut a line at a TOML comment ('#' outside a string): what follows a value is
// prose, never configuration, so a shim path mentioned only in a comment (a
// full-line or a trailing one) must not make a section look safe.
function stripTomlComment(line: string): string {
  let quote = ''
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote === '"') {
      if (ch === '\\') i++
      else if (ch === '"') quote = ''
    } else if (quote === "'") {
      if (ch === "'") quote = ''
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '#') {
      return line.slice(0, i)
    }
  }
  return line
}

// CODEXSEATINLINE1213: does every brace and bracket opened outside a string close on the same line?
// A value spread over several lines would put its inner lines in front of this line-based check as top-level ones.
function tomlLineCloses(line: string): boolean {
  let quote = ''
  let depth = 0
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote === '"') {
      if (ch === '\\') i++
      else if (ch === '"') quote = ''
    } else if (quote === "'") {
      if (ch === "'") quote = ''
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '{' || ch === '[') {
      depth++
    } else if (ch === '}' || ch === ']') {
      if (--depth < 0) return false
    }
  }
  return depth === 0
}

function relayKeySegments(line: string): string[] {
  const prefix = line.match(/^(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^"'=])*/)![0]
  const key = line.startsWith('[') ? line.slice(1, line.lastIndexOf(']')) : (line[prefix.length] === '=' ? prefix : line)
  // A quoted bare key is the same TOML key; a quoted path is not.
  return key.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, s => /^[A-Za-z0-9_-]+$/.test(s.slice(1, -1)) ? s.slice(1, -1) : '""').split(/[.\[\]\s]+/).filter(Boolean)
}

function relayWebAppsKey(line: string): boolean {
  return relayKeySegments(line).some(key => ['web_search', 'features', 'profile', 'profiles', 'tools'].includes(key))
}

/**
 * Relay refuses stale sandbox or MCP settings in the config.toml both renderers
 * preserve. It hides store/, the Codex home, mxd run dir, install .env, agents/,
 * the main agent's channel state, ~/.claude, ~/.claude.json, ~/.codex, ~/.config/gh, ~/.ssh, ~/.gmail-mcp and the other credential homes, and requires
 * web_search = "disabled" and features.apps = false. No-op for full-access.
 * CODEXWEBSEARCH1224: with the owner's switch on (opts.webSearch) the one accepted line is web_search = "cached".
 */
export function assertCodexSeatConfigCompatible(home: string, workspace: string, identity: CodexIdentity, opts: CodexRenderOptions = {}): void {
  if (opts.profile !== 'relay') return
  const configPath = join(home, 'config.toml')
  // Under overrides the file is the shared seat's own and nothing re-renders it,
  // so deleting it would only drop the seat's settings for everyone using it.
  const remedy = identity === 'overrides'
    ? 'Remove those settings from it: under codexIdentity=overrides the dashboard never re-renders this shared seat file'
    : 'Delete the file and start the agent so it is re-rendered'
  const refuseSeatConfig = (reason: string): never => {
    throw new Error(
      `codexSandbox=relay refuses the existing ${configPath}: ${reason}. ${remedy}`)
  }
  if (identity === 'seat' && !opts.agentName) refuseSeatConfig('the relay seat needs the agent name')
  const relayDir = identity === 'seat' ? codexRelayDir(opts.agentName!) : undefined
  let content: string
  try {
    content = readFileSync(configPath, 'utf-8')
  } catch (err) {
    // existsSync said yes a moment ago: the file vanished underneath us. An
    // absent file is the no-op case above; anything else is a real read error.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
    throw err
  }
  // F4: measured on Codex 0.163.0, Linux: -c filesystem tables merge with
  // the seat's permissions tables, so overrides cannot remove extra grants.
  if (identity === 'overrides') {
    const mergeReason = "the relay profile table would be merged with this file's permissions settings"
    if (content.includes('\\')) {
      refuseSeatConfig(`it contains a backslash (a TOML escape), which this check cannot decode; ${mergeReason}`)
    }
    let tableSeen = false
    let envTable = false
    for (const rawLine of content.split('\n')) {
      const line = stripTomlComment(rawLine).trim()
      if (!line) continue
      if (line.startsWith('[')) tableSeen = true
      if (line.includes('permissions') && !(!tableSeen && /^default_permissions\s*=/.test(line))) {
        refuseSeatConfig(mergeReason)
      }
      if (relayWebAppsKey(line)) {
        refuseSeatConfig(`it sets Codex web search, ChatGPT apps, tools or a config profile (${line}), which could re-enable them over the relay overrides`)
      }
      // Only the relay's own [shell_environment_policy] inherit = "core" may stand here: any other key in that table
      // (exclude, set, include_only, ...) would be merged with the -c override.
      if (line.startsWith('[')) envTable = line === '[shell_environment_policy]'
      if ((envTable && !line.startsWith('[') && line !== 'inherit = "core"')
        || (line.includes('shell_environment_policy') && line !== '[shell_environment_policy]')) {
        refuseSeatConfig(`it sets the command environment policy (${line}), which would be merged with the relay's inherit = "core"`)
      }
    }
  }
  if (identity === 'seat' && content.includes('danger-full-access')) {
    throw new Error(
      `codexSandbox=relay refuses the existing ${configPath}: it still contains 'danger-full-access' from an earlier full-access profile. ` +
      `Remove or re-render ${configPath} for this agent (delete the file and start the agent, so the relay profile can seed the workspace-write sandbox)`)
  }
  for (const marker of DASHBOARD_ENTRY_MARKERS) {
    let markerAt = content.indexOf(marker)
    while (markerAt !== -1) {
      // Only a header the marker itself closes names the entry's table; a
      // longer key (the renderer's [mcp_servers."marveen-dashboard".env]
      // subsection, a similarly named sibling server) is not this entry. The
      // check spans the rest of the header LINE -- from the marker to the next
      // newline (or end of file), so it cannot run onto a later line -- and
      // allows any number of spaces/tabs (and a CRLF carriage return) before
      // ']', however many.
      const lineEnd = content.indexOf('\n', markerAt + marker.length)
      const headerRest = content.slice(markerAt + marker.length, lineEnd === -1 ? undefined : lineEnd)
      if (!/^[ \t\r]*\]/.test(headerRest)) {
        markerAt = content.indexOf(marker, markerAt + 1)
        continue
      }
      // The section runs from its header to the next line starting with '['
      // (a following [mcp_servers] or subsection header) or end of file, and
      // it is acceptable only when at least one ASSIGNMENT line carries
      // mcp-shim.mjs -- a mention inside a comment does not count. Applies to
      // BOTH identity modes: overrides mode never rewrites config.toml
      // either, and the stale entry would still start a token-holding MCP
      // process outside the command sandbox.
      const nextHeader = content.indexOf('\n[', markerAt + 1)
      const section = content.slice(markerAt, nextHeader === -1 ? undefined : nextHeader)
      const shimAssignment = section.split('\n').some(line => DASHBOARD_ENTRY_ASSIGNMENT.test(line) && stripTomlComment(line).includes('mcp-shim.mjs'))
      if (!shimAssignment) {
        throw new Error(
          `codexSandbox=relay refuses the existing ${configPath}: its ${marker}...] entry does not use mcp-shim.mjs, and a non-shim marveen-dashboard entry can carry the dashboard token into the sandbox. ` +
          `Replace it with the shim entry (delete the file and start the agent to re-render it) or remove it`)
      }
      markerAt = content.indexOf(marker, markerAt + 1)
    }
  }
  const allowedHeaders = ['[mcp_servers]', '[mcp_servers."marveen-dashboard"]', '[mcp_servers.marveen-dashboard]', '[mcp_servers."marveen-dashboard".env]', '[mcp_servers.marveen-dashboard.env]']
  let currentKey = ''
  let dashboardSeen = false
  let commandSeen = false
  let argsSeen = false
  let shimApprovalSeen = false
  const argsLine = `args = ${JSON.stringify([relayShimPath()])}`
  const refuseShimEntry = (line: string): never => {
    throw new Error(
      `codexSandbox=relay refuses the existing ${configPath}: its marveen-dashboard entry is not the relay shim entry (${line}); under relay only command = "node" with args = [the dashboard's mcp-shim.mjs], ${RELAY_SHIM_APPROVAL_LINE} and the shim's MARVEEN_AGENT_NAME / MARVEEN_RELAY_DIR env keys are accepted. ${remedy}`)
  }
  const sandboxLines = new Set([
    'network_access = false',
    'exclude_slash_tmp = true',
    'exclude_tmpdir_env_var = true',
  ])
  const sandboxSeen = new Set<string>()
  let sandboxHeaders = 0
  const filesystemHeader = `[permissions.${CODEX_RELAY_PERMISSION_PROFILE}.filesystem]`
  const filesystemLines = new Set(identity === 'seat'
    ? relaySeatTable(content.split('\n').map((l) => stripTomlComment(l).trim()), codexRelayFilesystemTable(workspace, home, opts.webSearch, opts.codexBinary))
      .table.map(({ path, access }) => `${JSON.stringify(path)} = ${JSON.stringify(access)}`)
    : [])
  const filesystemSeen = new Set<string>()
  let filesystemHeaders = 0
  let defaultPermissionsSeen = false
  const webSearchLine = `web_search = "${relayWebSearchMode(opts)}"`
  let webSearchSeen = false
  let featuresHeaders = 0
  let appsSeen = false
  let daemonAutoStartSeen = false
  let approvalSeen = false
  let envHeaders = 0
  let envInheritSeen = false
  let tableSeen = false
  for (const rawLine of content.split('\n')) {
    const line = stripTomlComment(rawLine).trim()
    if (!line) continue
    // An exact rendered filesystem entry is "<path>" = "<access>" for a path derived above; its path may contain
    // words the substring checks below look for (writable_roots, mcp_servers, features=...), so it skips them.
    if (identity === 'seat' && currentKey === filesystemHeader && filesystemLines.has(line)) {
      if (filesystemSeen.has(line)) refuseSeatConfig(`unexpected or duplicate relay filesystem setting (${line})`)
      filesystemSeen.add(line)
      continue
    }
    if (identity === 'seat') {
      const refuseWebApps = (): never => refuseSeatConfig(`Codex web search and ChatGPT apps settings other than the relay's ${webSearchLine} and [features] apps = false / daemon_auto_start = false are not allowed (${line})`)
      if (line === webSearchLine && !tableSeen && !webSearchSeen) {
        webSearchSeen = true
      } else if (line === '[features]' && featuresHeaders === 0) {
        featuresHeaders += 1
      } else if (!line.startsWith('[') && currentKey === '[features]') {
        // Besides apps = false, only the rendered daemon_auto_start = false, once (#3338: with the feature on, Codex
        // starts its shared local daemon, which was reported to fail inside the relay sandbox).
        if (line === 'daemon_auto_start = false' && !daemonAutoStartSeen) daemonAutoStartSeen = true
        else if (line !== 'apps = false' || appsSeen) refuseWebApps()
        else appsSeen = true
      } else if (relayWebAppsKey(line)) {
        refuseWebApps()
      }
      if (line.includes('writable_roots')) refuseSeatConfig(`writable_roots is not allowed (${line})`)
      // CODEXRELAYHARD1213: no approval prompt (a keystroke in the pane could approve a command outside the
      // sandbox), and model-run commands get only the core environment variables.
      if (line.includes('approval_policy')) {
        if (line !== 'approval_policy = "never"' || tableSeen || approvalSeen) refuseSeatConfig(`unexpected or duplicate approval_policy setting (${line})`)
        approvalSeen = true
      }
      if (line === '[shell_environment_policy]') {
        envHeaders += 1
        if (envHeaders > 1) refuseSeatConfig('the shell_environment_policy table must appear exactly once')
      } else if (!line.startsWith('[') && currentKey === '[shell_environment_policy]') {
        if (line !== 'inherit = "core"' || envInheritSeen) refuseSeatConfig(`unexpected or duplicate shell_environment_policy setting (${line})`)
        envInheritSeen = true
      } else if (line.includes('shell_environment_policy')) {
        refuseSeatConfig(`shell_environment_policy settings outside its table (${line})`)
      }
      if (line.includes('default_permissions')) {
        if (line !== `default_permissions = ${JSON.stringify(CODEX_RELAY_PERMISSION_PROFILE)}` || tableSeen || defaultPermissionsSeen) {
          refuseSeatConfig(`unexpected or duplicate default_permissions setting (${line})`)
        }
        defaultPermissionsSeen = true
      }
      if (line.startsWith('[')) {
        tableSeen = true
        if (line === filesystemHeader) {
          filesystemHeaders += 1
          if (filesystemHeaders > 1) refuseSeatConfig('the relay filesystem table must appear exactly once')
        } else if (line.includes('permissions') || line.includes('extends')) {
          refuseSeatConfig(`unexpected permissions table (${line})`)
        }
      } else if (currentKey === filesystemHeader) {
        if (!filesystemLines.has(line) || filesystemSeen.has(line)) refuseSeatConfig(`unexpected or duplicate relay filesystem setting (${line})`)
        filesystemSeen.add(line)
      } else if (line.includes('permissions.') || line.includes('extends')) {
        refuseSeatConfig(`permissions settings outside the relay filesystem table (${line})`)
      }
      if (line === '[sandbox_workspace_write]') {
        sandboxHeaders += 1
        if (sandboxHeaders > 1) refuseSeatConfig('the sandbox_workspace_write table must appear exactly once')
      } else if (!line.startsWith('[') && currentKey === '[sandbox_workspace_write]') {
        if (!sandboxLines.has(line) || sandboxSeen.has(line)) refuseSeatConfig(`unexpected or duplicate sandbox_workspace_write setting (${line})`)
        sandboxSeen.add(line)
      } else if (['sandbox_workspace_write', 'writable_roots', 'exclude_slash_tmp', 'exclude_tmpdir_env_var', 'network_access'].some(key => line.includes(key))) {
        refuseSeatConfig(`sandbox settings outside the sandbox_workspace_write table (${line})`)
      }
    }
    let violation = false
    // Compare headers as written: any whitespace inside a header mentioning mcp_servers is refused,
    // because the dashboard entry is located by its exact header text. Quoted or escaped table names
    // off the allowed list, and headers or keys carrying a backslash, are also refused rather than normalized.
    if (line.startsWith('[')) {
      currentKey = line
      if (line === '[mcp_servers."marveen-dashboard"]' || line === '[mcp_servers.marveen-dashboard]') dashboardSeen = true
      // An array-of-tables header ([[...]]) is never on the allowed list, so it falls to the last branch.
      if (line.includes('\\')) violation = true
      else if (line.includes('mcp_servers') && !allowedHeaders.includes(line)) violation = true
    } else if (line.includes('mcp_servers')) {
      violation = true
    } else if (line.includes('=') && line.slice(0, line.indexOf('=')).includes('\\')) {
      violation = true
    } else if (currentKey === '[mcp_servers]') {
      // Directly under [mcp_servers] every key names a server (x = {...}, x.command = ...), so no line is allowed.
      violation = true
    } else if (currentKey === '[mcp_servers."marveen-dashboard"]' || currentKey === '[mcp_servers.marveen-dashboard]') {
      if (line === 'command = "node"' && !commandSeen) commandSeen = true
      else if (line === argsLine && !argsSeen) argsSeen = true
      else if (line === RELAY_SHIM_APPROVAL_LINE && !shimApprovalSeen) shimApprovalSeen = true
      else refuseShimEntry(line)
    } else if (currentKey === '[mcp_servers."marveen-dashboard".env]' || currentKey === '[mcp_servers.marveen-dashboard.env]') {
      // The whole line must be one shim key and a one-line string without quotes or escapes: a value that opens a
      // multi-line string or array could make a later line look like a table header to this scan.
      if (!/^(?:"MARVEEN_AGENT_NAME"|MARVEEN_AGENT_NAME|"MARVEEN_RELAY_DIR"|MARVEEN_RELAY_DIR)\s*=\s*"[^"\\]*"$/.test(line)) refuseShimEntry(line)
      if (identity === 'seat') {
        const [, key, value] = line.match(/^"?(MARVEEN_AGENT_NAME|MARVEEN_RELAY_DIR)"?\s*=\s*"([^"\\]*)"$/)!
        if (value !== (key === 'MARVEEN_AGENT_NAME' ? opts.agentName : relayDir)) refuseSeatConfig(`incorrect ${key} in the relay shim env`)
      }
    }
    if (violation) {
      throw new Error(
        `codexSandbox=relay refuses the existing ${configPath}: it defines an MCP server other than marveen-dashboard (${line}), and under relay only the dashboard relay shim may run. Remove that entry from ${configPath}, or delete the file and start the agent so it is re-rendered`)
    }
  }
  if (identity === 'seat' && (sandboxHeaders !== 1 || sandboxSeen.size !== sandboxLines.size)) {
    refuseSeatConfig('the sandbox_workspace_write table must contain exactly the three relay sandbox settings')
  }
  if (identity === 'seat' && !defaultPermissionsSeen) refuseSeatConfig('default_permissions must name the relay profile exactly once before any table')
  if (identity === 'seat' && !approvalSeen) refuseSeatConfig('approval_policy = "never" must appear exactly once before any table')
  if (identity === 'seat' && (envHeaders !== 1 || !envInheritSeen)) refuseSeatConfig('the shell_environment_policy table must contain exactly inherit = "core"')
  if (identity === 'seat' && (filesystemHeaders !== 1 || filesystemSeen.size !== filesystemLines.size)) {
    refuseSeatConfig('the relay filesystem table must contain exactly the rendered filesystem entries for this workspace')
  }
  if (identity === 'seat' && (!webSearchSeen || featuresHeaders !== 1 || !appsSeen)) {
    refuseSeatConfig(`the relay config must ${opts.webSearch ? 'set' : 'disable'} Codex web search (${webSearchLine}, before any table) and disable ChatGPT apps ([features] apps = false) exactly once`)
  }
  if (dashboardSeen && (!commandSeen || !argsSeen)) refuseShimEntry('missing command/args')
  // CODEXOPEN1214 (Samu, #3540): a shim entry without the approval line that the upgrade did not recognise as the
  // older render (a hand edit, CRLF line ends): the agent starts, but Codex refuses its shim tool calls, so it cannot
  // answer. Told, not refused: the rest of the entry is the relay shim.
  if (dashboardSeen && !shimApprovalSeen) {
    logger.warn({ agent: opts.agentName, configPath }, `codexSandbox=relay: the marveen-dashboard shim entry in ${configPath} has no ${RELAY_SHIM_APPROVAL_LINE} line, so Codex refuses its tool calls (Gromzo replies). ${remedy}`)
  }
  // Last, so the specific shim-entry and permissions refusals above keep priority.
  if (identity === 'seat' && (content.includes("'''") || content.includes('"""'))) {
    refuseSeatConfig('it contains a TOML multi-line string (\'\'\' or \"\"\"), which this line-based check cannot parse, so it could hide or fake a setting')
  }
  if (identity === 'seat') {
    const open = content.split('\n').map(raw => stripTomlComment(raw).trim()).find(line => !tomlLineCloses(line))
    if (open !== undefined) refuseSeatConfig(`it has a value that does not close on its own line (${open}), which this line-based check cannot parse, so it could hide or fake a setting`)
  }
  if (identity === 'seat' && content.includes('\\')) {
    throw new Error(
      `codexSandbox=relay refuses the existing ${configPath}: it contains a backslash (a TOML escape), which this check cannot decode, so an escaped 'danger-full-access' could hide behind it. Delete the file and start the agent so it is re-rendered`)
  }
}

function projectCodexEntryExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch (err) {
    const error = err as NodeJS.ErrnoException
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    const code = error.code ?? error.message
    throw new Error(`codexSandbox=relay cannot check ${path} (${code}); refusing to start (fail closed)`)
  }
}

function codexProjectLevels(start: string): string[] {
  let levels: string[] = []
  for (let dir = start; ; dir = dirname(dir)) {
    levels.push(dir)
    if (projectCodexEntryExists(join(dir, '.git'))) break
    if (dirname(dir) === dir) {
      levels = [start]
      break
    }
  }
  return levels
}

// Codex loads .codex/config.toml from every trusted directory between the git root
// and workspace (inclusive), or only the workspace without a git root. Relay must
// refuse any .codex entry there: its MCP servers would run next to the sandbox.
// The launcher `cd`s into the workspace, so Codex walks from the physical working
// directory; both the lexical and physical chains are checked.
export function assertNoProjectCodexConfig(workspace: string, opts: CodexRenderOptions = {}): void {
  if (opts.profile !== 'relay') return
  const lexical = resolve(workspace)
  let physical: string | undefined
  try {
    physical = realpathSync(lexical)
  } catch (err) {
    const error = err as NodeJS.ErrnoException
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
      const code = error.code ?? error.message
      throw new Error(`codexSandbox=relay cannot resolve ${lexical} (${code}); refusing to start (fail closed)`)
    }
  }
  const levels = new Set([
    ...codexProjectLevels(lexical),
    ...(physical === undefined ? [] : codexProjectLevels(physical)),
  ])
  for (const level of levels) {
    const candidate = join(level, '.codex')
    if (projectCodexEntryExists(candidate)) {
      throw new Error(`codexSandbox=relay refuses ${candidate}: Codex loads .codex/config.toml from every trusted directory between the project root and the workspace, so an MCP server defined there would run next to the relay sandbox. Remove or move ${candidate}, then start the agent`)
    }
  }
}

export function codexPhysicalPath(p: string): string {
  let cur = resolve(p)
  const tail: string[] = []
  for (;;) {
    try {
      return join(realpathSync(cur), ...tail)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw new Error(`codexSandbox=relay cannot resolve ${p} (${code}); refusing to start (fail closed)`)
      }
      const parent = dirname(cur)
      if (parent === cur) throw new Error(`codexSandbox=relay cannot resolve ${p} (${code}); refusing to start (fail closed)`)
      tail.unshift(cur.slice(parent.length).replace(/^[\\/]+/, ''))
      cur = parent
    }
  }
}

export function assertCodexHomeOutsideWorkspace(home: string, workspace: string, opts: CodexRenderOptions = {}): void {
  if (opts.profile !== 'relay') return
  const inside = (a: string, b: string): boolean => a === b || a.startsWith(b.endsWith(sep) ? b : b + sep)
  if (inside(resolve(home), resolve(workspace)) || inside(codexPhysicalPath(home), codexPhysicalPath(workspace))) {
    throw new Error(`codexSandbox=relay refuses codexConfigDir ${home}: it is inside the agent workspace ${workspace}, which the sandboxed agent can write, so the agent could rewrite its own Codex config. Move codexConfigDir outside the workspace`)
  }
}

/** The settings of a seat config.toml that stand before its first table, without comments. */
function seatTopLevelLines(content: string): string[] {
  const top: string[] = []
  for (const raw of content.split('\n')) {
    const line = stripTomlComment(raw).trim()
    if (line.startsWith('[')) break
    if (line) top.push(line)
  }
  return top
}

/** The profile a seat config.toml was rendered for, from its own top-level settings; null when it names neither. */
export function codexSeatConfigProfile(content: string): 'relay' | 'full-access' | null {
  const top = seatTopLevelLines(content)
  const sandbox = top.filter((line) => /^sandbox_mode\s*=/.test(line))
  if (sandbox.length !== 1) return null
  if (/^sandbox_mode\s*=\s*"danger-full-access"$/.test(sandbox[0])) return 'full-access'
  if (/^sandbox_mode\s*=\s*"workspace-write"$/.test(sandbox[0])
    && top.some((line) => line === `default_permissions = ${JSON.stringify(CODEX_RELAY_PERMISSION_PROFILE)}`)) return 'relay'
  return null
}

/**
 * CODEXOPEN1214: the seat config.toml is seeded once, so after a profile switch on an existing agent the start would
 * keep the old profile's file: relay -> full-access stayed closed (the relay sandbox, no inherited servers), and
 * full-access -> relay was refused. When the file's own sandbox_mode names the other profile, it is moved aside to
 * config.toml.bak-<old profile>-<time> (mode 0600, kept, since it may hold manual edits), and the start renders the
 * chosen profile fresh. Seat identity only: under overrides the file is a shared seat's own and is never moved. A file
 * that names neither profile is left as it is (the strict check judges it under relay). A link or a non-plain file in
 * place of config.toml is refused, never moved. Returns the backup path, or null when nothing was moved.
 * CODEXWEBSEARCH1224: a relay file rendered with the other position of the web search switch is moved aside the same
 * way. Only the two rendered values count: any other web_search setting stays for the strict check to refuse.
 */
export function moveAsideSeatConfigOnProfileSwitch(home: string, identity: CodexIdentity, opts: CodexRenderOptions = {}): string | null {
  if (identity !== 'seat') return null
  const configPath = join(home, 'config.toml')
  if (!existsSync(configPath)) return null
  const wanted = opts.profile === 'relay' ? 'relay' : 'full-access'
  const content = readFileSync(configPath, 'utf-8')
  const current = codexSeatConfigProfile(content)
  if (current === null) return null
  let change = `profile switch ${current} -> ${wanted}`
  if (current === wanted) {
    if (wanted !== 'relay') return null
    const search = seatTopLevelLines(content).filter((line) => /^web_search\s*=/.test(line))
    const otherMode = relayWebSearchMode({ webSearch: !opts.webSearch })
    if (search.length !== 1 || search[0] !== `web_search = "${otherMode}"`) return null
    change = `web search switch ${otherMode} -> ${relayWebSearchMode(opts)}`
  }
  if (!lstatSync(configPath).isFile()) {
    throw new Error(`The Codex config ${configPath} was rendered before the ${change}, and it is not a plain file, so it is not moved aside. Move it aside yourself and start the agent so it is re-rendered`)
  }
  const backup = join(home, `config.toml.bak-${current}-${new Date().toISOString().replace(/[:.]/g, '-')}`)
  if (existsSync(backup)) throw new Error(`The Codex config ${configPath} cannot be moved aside: ${backup} already exists. Try again`)
  renameSync(configPath, backup)
  chmodSync(backup, 0o600)
  logger.warn({ agent: opts.agentName, configPath, backup }, `Codex ${change}: the old config.toml is kept as ${backup}, and the start renders the ${wanted} profile fresh (CODEXOPEN1214)`)
  return backup
}

export function preflightCodexHome(home: string, workspace: string, servers: Record<string, unknown>, identity: CodexIdentity = 'seat', opts: CodexRenderOptions = {}): void {
  const renderOpts = { ...opts, codexHome: home }
  assertCodexHomeOutsideWorkspace(home, workspace, renderOpts)
  assertPlainRelayAgentFiles(workspace, renderOpts)
  // The switch the start would make, made here: the owner's profile change is judged against the fresh render.
  moveAsideSeatConfigOnProfileSwitch(home, identity, renderOpts)
  // The one write here: the same in-place upgrade the start does, so an existing relay seat is judged as it will run.
  upgradeRelaySeatOwnWords(home, workspace, identity, renderOpts)
  upgradeRelaySeatGromzoShim(home, workspace, servers, identity, renderOpts)
  assertCodexReplyShimSeat(home, workspace, servers, identity, renderOpts)
  assertCodexSeatConfigCompatible(home, workspace, identity, renderOpts)
  assertNoProjectCodexConfig(workspace, renderOpts)
  // Validation only, before anything is written: in overrides mode the seat's
  // config.toml (which may belong to another agent) is deliberately not consulted.
  if (identity === 'overrides') {
    renderCodexOverrides(workspace, servers, renderOpts)
    return
  }
  if (existsSync(join(home, 'config.toml'))) return
  renderCodexConfig(workspace, servers, renderOpts)
}

/** Seed only once: operator edits remain the source of truth on subsequent starts. */
export function scaffoldCodexHome(home: string, workspace: string, servers: Record<string, unknown>, identity: CodexIdentity = 'seat', opts: CodexRenderOptions = {}): void {
  const renderOpts = { ...opts, codexHome: home }
  assertCodexHomeOutsideWorkspace(home, workspace, renderOpts)
  moveAsideSeatConfigOnProfileSwitch(home, identity, renderOpts)
  upgradeRelaySeatOwnWords(home, workspace, identity, renderOpts)
  upgradeRelaySeatGromzoShim(home, workspace, servers, identity, renderOpts)
  assertCodexReplyShimSeat(home, workspace, servers, identity, renderOpts)
  assertCodexSeatConfigCompatible(home, workspace, identity, renderOpts)
  assertNoProjectCodexConfig(workspace, renderOpts)
  const dropped = relayDroppedMcpServers(servers, renderOpts)
  if (dropped.length) logger.warn({ workspace, dropped }, 'codexSandbox=relay: inherited MCP servers are not rendered; only the dashboard relay shim runs under relay')
  removeWorkspaceCodexOverrides(workspace, renderOpts)
  if (identity === 'overrides') {
    // Shared seat: never create or touch <home>/config.toml, and never chmod the
    // home directory. The agent's identity lives in its own launch file, mode 0600
    // (it names the MCP server and can carry literal token values).
    writeCodexLaunchFile(renderOpts.agentName ?? '', `${renderCodexOverrides(workspace, servers, renderOpts).join('\n')}\n`)
    syncCodexInstructions(workspace, renderOpts)
    return
  }
  const configPath = join(home, 'config.toml')
  const config = existsSync(configPath) ? null : renderCodexConfig(workspace, servers, renderOpts)
  mkdirSync(home, { recursive: true, mode: 0o700 })
  chmodSync(home, 0o700)
  if (config !== null) {
    try {
      writeFileSync(configPath, config, { mode: 0o600, flag: 'wx' })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    }
  } else if (renderOpts.profile === 'relay' && addRelayDaemonAutoStartOff(configPath)) {
    logger.info({ configPath }, 'codexSandbox=relay: added daemon_auto_start = false to a seat rendered before #3338')
  }
  // #3338 follow-up: a daemon Codex installed before daemon_auto_start = false can keep the agent hanging. This only
  // tells the operator; the daemon, its processes and its folder are left as they are (decision: no automatic stop).
  if (renderOpts.profile === 'relay' && existsSync(join(home, 'packages', 'app-server-daemon'))) {
    logger.warn({ home }, RELAY_DAEMON_FOLDER_NOTICE)
  }
  syncCodexInstructions(workspace, renderOpts)
}

export const RELAY_DAEMON_FOLDER_NOTICE = 'codexSandbox=relay: this Codex seat holds packages/app-server-daemon, a Codex app-server daemon '
  + 'installed before daemon_auto_start = false (#3338). If the agent hangs at startup with a bubblewrap "Permission denied" '
  + 'error, stop the agent, run `codex app-server daemon stop` with CODEX_HOME set to this seat, move the '
  + 'packages/app-server-daemon folder aside (do not delete it), and start the agent again. These are the steps reported '
  + 'on #3338; we have not measured them end to end. The Codex updater process (app-server daemon pid-update-loop) '
  + 'keeps running after the stop. The dashboard does not touch the daemon or the folder.'

// #3338 follow-up: a relay seat rendered before the renderer wrote daemon_auto_start = false keeps working without it,
// because the seat is seeded once. The check above has just accepted the file, so its [features] table holds
// apps = false once and nothing else but this line; the line goes in right after apps = false. Returns whether it wrote.
function addRelayDaemonAutoStartOff(configPath: string): boolean {
  // The rename below would replace a symlinked seat with a plain file; such a seat is left as the operator set it up.
  if (lstatSync(configPath).isSymbolicLink()) {
    logger.warn({ configPath }, 'codexSandbox=relay: the seat config is a symlink, so daemon_auto_start = false (#3338) is not added to it')
    return false
  }
  const lines = readFileSync(configPath, 'utf-8').split('\n')
  let table = ''
  let appsAt = -1
  for (let i = 0; i < lines.length; i++) {
    const line = stripTomlComment(lines[i]).trim()
    if (line.startsWith('[')) table = line
    else if (table === '[features]' && line === 'daemon_auto_start = false') return false
    else if (table === '[features]' && line === 'apps = false') appsAt = i
  }
  if (appsAt === -1) return false
  lines.splice(appsAt + 1, 0, 'daemon_auto_start = false')
  atomicWriteFileSync(configPath, lines.join('\n'), { mode: 0o600 })
  return true
}

export function syncCodexInstructions(workspace: string, opts: CodexRenderOptions = {}): void {
  const source = join(workspace, 'CLAUDE.md')
  if (!existsSync(source)) return
  atomicWriteFileSync(join(workspace, 'AGENTS.md'), opts.profile === 'relay' ? readAgentConfigFile(source, true) : readFileSync(source))
}

/**
 * codexSandbox=relay starts from plain files only: each of these is a regular file with one name, or absent. With web
 * search on, the .agents folder is a real folder or absent too, and holds nothing but folders and such files.
 */
export function assertPlainRelayAgentFiles(workspace: string, opts: CodexRenderOptions = {}): void {
  if (opts.profile !== 'relay') return
  const isPlain = (path: string): boolean => {
    const st = lstatSync(path, { throwIfNoEntry: false })
    return !st || (st.isFile() && st.nlink === 1)
  }
  for (const file of RELAY_PLAIN_FILES) {
    const path = join(workspace, file)
    if (!isPlain(path)) {
      throw new Error(`codexSandbox=relay refuses ${path}: it must be a plain file, not a link. Replace it with a plain file, then start the agent`)
    }
  }
  // Where letter case does not matter to the file system, another spelling opens as the same file.
  for (const name of [...RELAY_PLAIN_FILES, RELAY_AGENTS_FOLDER]) {
    const path = join(workspace, name)
    if (lstatSync(path, { throwIfNoEntry: false }) && !readdirSync(workspace).includes(name)) {
      throw new Error(`codexSandbox=relay refuses ${path}: the folder holds it under another spelling of the name. Check what is in it, then rename it to ${name} or remove it, and start the agent`)
    }
  }
  if (!opts.webSearch) return
  const folder = join(workspace, RELAY_AGENTS_FOLDER)
  if (!lstatSync(folder, { throwIfNoEntry: false })) return
  // Not readdir's own recursive mode: that one walks through links.
  const paths = [folder]
  for (let i = 0; i < paths.length; i++) {
    if (paths.length > RELAY_AGENTS_FOLDER_MAX_ENTRIES) {
      throw new Error(`codexSandbox=relay with web search on refuses ${folder}: it holds more than ${RELAY_AGENTS_FOLDER_MAX_ENTRIES} entries. Remove what the agent does not need, then start the agent`)
    }
    if (lstatSync(paths[i]).isDirectory()) for (const name of readdirSync(paths[i])) paths.push(join(paths[i], name))
    else if (i === 0 || !isPlain(paths[i])) {
      throw new Error(`codexSandbox=relay with web search on refuses ${paths[i]}: ${folder} must be a real folder with plain files, without links. Replace the link with what it points to, then start the agent`)
    }
  }
}
