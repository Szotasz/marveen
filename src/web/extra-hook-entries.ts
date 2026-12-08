/**
 * Install-local extra hook entries for the sub-agents' generated settings.
 *
 * An install that wants one more hook in every sub-agent (a local PreToolUse
 * gate, an action log) used to patch agent-scaffold.ts and the startup
 * migration in web.ts, and that patch conflicted on every upgrade. Instead the
 * operator lists the entries in store/extra-hooks.json (store/ is gitignored,
 * the same place as egress-allowlist.json), and the scaffold appends them to
 * each sub-agent's settings.json after the built-in gates.
 *
 * What an entry can NOT do, by construction:
 *   - replace, remove or reorder a built-in hook: extras are appended after
 *     the built-ins of their event, and the only entries this module ever
 *     removes are the ones it wrote itself (recognised by EXTRA_HOOK_MARK);
 *   - use a path or matcher that contains the file name of a shipped script
 *     (scripts/ and scripts/hooks/, where every built-in gate lives): the
 *     built-in injectors find their own entries by script name
 *     (`JSON.stringify(entry).includes('egress-gate.mjs')`), so such an extra
 *     would be deleted by them, or would make a backfill believe the built-in
 *     gate is already wired;
 *   - point anywhere but the dedicated <root>/local-hooks/ directory
 *     (symlinks resolved), under a volatile tmp directory, or at a file that
 *     does not exist (the same registration guard the built-in gates use,
 *     isUnsafeHookCommand).
 *
 * Trust: store/extra-hooks.json and local-hooks/ decide what runs in EVERY
 * sub-agent's session. The writer is the operator; the main agent too, but
 * only while the owner has switched EXTRA_HOOKS_MAIN_AGENT_WRITE on in
 * store/config-overrides.json (MAINEXTRAHOOKS1123, fleet review of #3064):
 *   (a) the db-write-gate denies the pair to the main agent unless the switch
 *       is on, and to every sub-agent always (EXTRA_HOOKS_PAIR there; the
 *       switch file itself is denied to every agent);
 *   (b) while the switch is on, the file is agent-writable, so only
 *       AGENT_WRITABLE_EXTRA_HOOK_EVENTS (PreToolUse, PostToolUse, Elicitation) load and no
 *       "scope": "main" entry does; the rest is skipped and logged. Off, the
 *       file is the operator's and keeps the full set. Stated limit: switching
 *       it off does not vet what was written while it was on;
 *   (c) every sync compares the digest with the one last announced
 *       (store/.extra-hooks-digest.json, also denied to every agent) and tells
 *       the owner on a difference (checkExtraHooksDigestState).
 * What is actually enforced is narrower than "a sub-agent cannot write them",
 * and it is stated here so nobody reads more into it:
 *   - the db-write-gate (every agent) denies a sub-agent's write of either by
 *     resolved real path (its SUBAGENT_PROTECTED_INSTALL_PATHS), in the file
 *     tools, MCP file tools and Bash;
 *   - the sub-agents' self-pace gate denies a native file-tool write to either
 *     (by name and by resolved real path), and a Bash command that SPELLS a
 *     protected name: in plain text, through quoting, escapes or literal string
 *     concatenation, through a variable assigned a literal in the same command,
 *     as a glob or partly-unresolved word that can expand onto it, or a
 *     cp/mv/tar/rsync/... pointed at the project root or the store dir itself
 *     (the exact list is in scripts/self-pace-gate.mjs, "WHAT MENTIONS MEANS");
 *   - it does NOT stop a sub-agent that wants to write the file: a path built
 *     at run time, a script file written earlier and then run, an interpreter
 *     or git writing under a directory it picks. Every agent runs as the same
 *     OS user, so these files are in the same trust domain as every agent's own
 *     settings.json (which a sub-agent can also edit, and where a hand-added
 *     hook survives a respawn);
 *   - what the gate misses is made visible, not prevented: every time the
 *     extras are synced (dashboard start, sub-agent spawn), the sha256 of the
 *     file, of every script it names and of every other local-hooks/ file is
 *     logged once per content (logExtraHooksDigest in agent-scaffold.ts), and
 *     a content the owner was not yet told about goes to the owner as a
 *     security notice (c).
 * A script may not live in an agent's own directory (agents/<name>/) for the
 * same reason: that one the agent writes with no gate at all.
 *
 * Absent, empty or `{"entries": []}`: nothing is added and nothing is removed,
 * so the generated settings are byte-identical to a scaffold without this
 * module. A file that does not parse, or has the wrong shape, adds nothing; an
 * invalid entry is skipped on its own. Both are logged at error level, and
 * neither can touch a built-in gate.
 *
 * The main agent is not covered: its hooks are the repo-shipped project
 * settings, which the scaffold never writes (#1305).
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, extname, isAbsolute, join, relative } from 'node:path'

export const EXTRA_HOOKS_FILE = 'extra-hooks.json'
/** The only directory an extra's script may live in, relative to the project root. */
export const EXTRA_HOOKS_DIR = 'local-hooks'

// Leading shell no-op that marks a command this module wrote. `:` does nothing
// and returns 0, so the command behaves exactly as without it; the marker is
// how a later pass (a changed or deleted file) finds its own entries and never
// a built-in one.
export const EXTRA_HOOK_MARK = ': extra-hook;'

export const EXTRA_HOOK_EVENTS = [
  'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'UserPromptSubmit',
  'Stop', 'SubagentStop', 'SessionStart', 'SessionEnd', 'PreCompact', 'Notification', 'Elicitation',
] as const

/**
 * The events an AGENT-WRITABLE file may use (MAINEXTRAHOOKS1123, fleet review of #3064 (b)): while the owner's
 * EXTRA_HOOKS_MAIN_AGENT_WRITE switch is on, the main agent may write store/extra-hooks.json, so the file only gets
 * gate-shaped extras. Every other event of EXTRA_HOOK_EVENTS is refused there: UserPromptSubmit, SessionStart and
 * PreCompact put their output into the session as hook context (which the harness reads as user feedback, outside the
 * trusted-peer envelope), and Stop, SubagentStop, Notification, SessionEnd and PostToolUseFailure are not a gate. A
 * PreToolUse or PostToolUse hook can still answer the model (a deny reason, additionalContext), but only tied to one
 * tool call (stated limit). Elicitation is accepted here deliberately, and it IS more than the other two: with the
 * switch on, the main agent can answer a NAMED MCP server's elicitation (the server's own "ask the human" question,
 * which a bypass-permissions session does not answer either) in every sub-agent, accept plus any content, instead of
 * the human. That is a protocol-level answer, not code execution (an agent that writes this file can already run code
 * through local-hooks/). Accepted by the install owner as a design choice, so the limits are in code: an Elicitation
 * entry needs a literal server-name matcher (validateEntry), it is never fail-closed (failClosed is PreToolUse-only,
 * a crashing hook leaves the dialog to the user), and the owner's change notice names the servers it covers.
 * With the switch off the file is the operator's own and keeps the full set.
 */
export const AGENT_WRITABLE_EXTRA_HOOK_EVENTS = ['PreToolUse', 'PostToolUse', 'Elicitation'] as const
export const EXTRA_HOOKS_SWITCH_KEY = 'EXTRA_HOOKS_MAIN_AGENT_WRITE'

const ENTRY_KEYS = new Set(['event', 'matcher', 'script', 'timeout', 'failClosed', 'scope', 'description'])
const SCRIPT_RE = /^[A-Za-z0-9_][A-Za-z0-9_./@+-]*$/
const SCRIPT_EXTS = new Set(['.py', '.mjs', '.js'])
/** The plain (non-fail-closed) .py launch: -B, so the run writes no __pycache__/ (see validateEntry). */
const PY_NO_BYTECODE = 'python3 -B'
const MAX_MATCHER = 500
const ELICITATION_SERVER_RE = /^[A-Za-z0-9_-]+$/
const MAX_TIMEOUT_SEC = 600
const DEFAULT_TIMEOUT_SEC = 10

export interface ExtraHookDeps {
  projectRoot: string
  /** The shipped scripts/ tree: the file names of scripts/ and scripts/hooks/
   *  (the built-in gates) are reserved. */
  shippedScriptsDir: string
  /** Absolute node binary for a non-fail-closed .mjs/.js entry. */
  nodeBin: string
  /** Fail-closed builders: the same ones the built-in gates use. */
  nodeGateCommand: (scriptPath: string, timeoutSec: number) => string
  /** Must start python3 with -B (MAINEXTRAHOOKS1123 (c)): the digest hashes compiled Python, so a run that wrote
   *  __pycache__/ would announce a change on every first import. agent-scaffold.ts: pythonHookCommand(..., { noBytecode }). */
  pythonGateCommand: (scriptPath: string, timeoutSec: number) => string
  isUnsafe: (command: string) => boolean
  /** MAINEXTRAHOOKS1123 (b): the owner's EXTRA_HOOKS_MAIN_AGENT_WRITE switch is on, so the file may be agent-written:
   *  only AGENT_WRITABLE_EXTRA_HOOK_EVENTS and no "scope": "main". Unset/false: the operator's file, the full set. */
  agentWritable?: boolean
}

export interface ExtraHookEntry {
  event: string
  matcher?: string
  command: string
  timeout: number
  /** 'subagents' (default): every sub-agent's settings.json. 'main': the main agent's project-local
   *  .claude/settings.local.json, behind a guard that is a no-op in any other session. */
  scope: 'subagents' | 'main'
}

/**
 * The guard in front of a main-scope command. A sub-agent session (cwd agents/<name>) loads the project's
 * .claude/settings.local.json too (measured 2026-11-18 on an install), and there $CLAUDE_PROJECT_DIR is the
 * agent's own directory: the hook then exits 0 at once, so it neither runs twice nor fails closed on a path.
 */
export function mainScopeGuard(projectRoot: string): string {
  return `[ "$CLAUDE_PROJECT_DIR" = '${projectRoot.replace(/'/g, `'\\''`)}' ] || exit 0;`
}

export interface ExtraHookLoad {
  entries: ExtraHookEntry[]
  /** Human-readable reasons, one per rejected entry (or one for the file). */
  errors: string[]
}

function realInside(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

// The FILE names of the shipped script directories (a sub-directory such as
// __pycache__ names no hook).
function shippedNames(scriptsDir: string): string[] {
  const names: string[] = []
  for (const dir of [scriptsDir, join(scriptsDir, 'hooks')]) {
    try {
      names.push(...readdirSync(dir, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name))
    } catch { /* missing dir: nothing reserved from it */ }
  }
  return names
}

function validateEntry(raw: unknown, i: number, deps: ExtraHookDeps, reserved: string[]): ExtraHookEntry | string {
  const at = `entries[${i}]`
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return `${at}: must be an object`
  const e = raw as Record<string, unknown>
  const unknown = Object.keys(e).filter((k) => !ENTRY_KEYS.has(k))
  if (unknown.length) return `${at}: unknown key(s) ${unknown.join(', ')}`

  const event = e.event
  if (typeof event !== 'string' || !(EXTRA_HOOK_EVENTS as readonly string[]).includes(event)) {
    return `${at}: event must be one of ${EXTRA_HOOK_EVENTS.join(', ')}`
  }
  if (e.scope !== undefined && e.scope !== 'subagents' && e.scope !== 'main') return `${at}: scope must be "subagents" or "main"`
  const scope: ExtraHookEntry['scope'] = e.scope === 'main' ? 'main' : 'subagents'
  // MAINEXTRAHOOKS1123 (b): an agent-writable file gets gate-shaped extras only
  if (deps.agentWritable) {
    if (!(AGENT_WRITABLE_EXTRA_HOOK_EVENTS as readonly string[]).includes(event)) {
      return `${at}: event ${event} is refused while ${EXTRA_HOOKS_SWITCH_KEY} is on (the main agent may write this file): ` +
        `only ${AGENT_WRITABLE_EXTRA_HOOK_EVENTS.join(', ')}, no context injector or non-gate event`
    }
    if (scope === 'main') {
      return `${at}: "scope": "main" is refused while ${EXTRA_HOOKS_SWITCH_KEY} is on ` +
        '(it would write the main agent\'s own .claude/settings.local.json, which no agent may change)'
    }
  }
  let matcher: string | undefined
  if (e.matcher !== undefined) {
    if (typeof e.matcher !== 'string' || e.matcher.length === 0 || e.matcher.length > MAX_MATCHER) {
      return `${at}: matcher must be a non-empty string of at most ${MAX_MATCHER} characters`
    }
    try { new RegExp(e.matcher) } catch { return `${at}: matcher is not a valid regular expression` }
    matcher = e.matcher
  }
  // An Elicitation extra answers for the human, so it names the one MCP server it covers: no regex, no wildcard, no empty.
  if (event === 'Elicitation' && (matcher === undefined || !ELICITATION_SERVER_RE.test(matcher))) {
    return `${at}: an Elicitation entry needs a matcher that is one literal MCP server name (letters, digits, _ and -; no regex, no wildcard)`
  }
  let timeout = DEFAULT_TIMEOUT_SEC
  if (e.timeout !== undefined) {
    if (typeof e.timeout !== 'number' || !Number.isInteger(e.timeout) || e.timeout < 1 || e.timeout > MAX_TIMEOUT_SEC) {
      return `${at}: timeout must be an integer number of seconds, 1..${MAX_TIMEOUT_SEC}`
    }
    timeout = e.timeout
  }
  if (typeof e.failClosed !== 'boolean') return `${at}: failClosed must be set to true or false`
  // A fail-closed wrapper turns a crash into exit 2. On PreToolUse that denies
  // one tool call, which is the point of a gate; on UserPromptSubmit or
  // SessionStart it would block every prompt of the session.
  if (e.failClosed && event !== 'PreToolUse') return `${at}: failClosed is only allowed on PreToolUse`

  const script = e.script
  if (typeof script !== 'string' || !SCRIPT_RE.test(script) || script.split('/').some((s) => s === '..' || s === '.' || s === '')) {
    return `${at}: script must be a plain relative path inside the project (letters, digits, _ . / @ + -, no ..)`
  }
  const ext = extname(script)
  if (!SCRIPT_EXTS.has(ext)) return `${at}: script must end in .py, .mjs or .js`
  const text = `${script}\n${matcher ?? ''}`
  const clash = reserved.find((n) => text.includes(n))
  if (clash) return `${at}: script or matcher contains the shipped script name ${clash}; extras may not name a built-in hook`
  if (script.split('/')[0] !== EXTRA_HOOKS_DIR) return `${at}: script must live in ${EXTRA_HOOKS_DIR}/ (the directory sub-agents cannot write)`
  const abs = join(deps.projectRoot, script)
  let realAbs: string
  try {
    if (!statSync(abs).isFile()) return `${at}: script ${script} is not a file`
    realAbs = realpathSync(abs)
  } catch {
    return `${at}: script ${script} does not exist`
  }
  let realRoot = deps.projectRoot
  try { realRoot = realpathSync(deps.projectRoot) } catch { /* keep as given */ }
  if (!realInside(join(realRoot, EXTRA_HOOKS_DIR), realAbs)) return `${at}: script ${script} resolves outside ${EXTRA_HOOKS_DIR}/`

  // A .py extra runs with -B (both forms): it writes no bytecode, which the digest would otherwise report as a change
  // on its first run (MAINEXTRAHOOKS1123 (c)). An existing .pyc is still read, and that is what the digest hashes.
  const body = e.failClosed
    ? (ext === '.py' ? deps.pythonGateCommand(abs, timeout) : deps.nodeGateCommand(abs, timeout))
    : (ext === '.py' ? `${PY_NO_BYTECODE} "${abs}"` : `"${deps.nodeBin}" "${abs}"`)
  const command = scope === 'main'
    ? `${EXTRA_HOOK_MARK} ${mainScopeGuard(deps.projectRoot)} ${body}`
    : `${EXTRA_HOOK_MARK} ${body}`
  if (deps.isUnsafe(command)) return `${at}: script ${script} fails the hook registration guard (volatile tmp path or missing file)`
  // Anchored for Elicitation: older Claude Code builds treat a name with "-" as an unanchored regex, so "gmail" or "-"
  // would also cover "gmail-google". ^name$ matches the server name exactly on every build.
  const written = event === 'Elicitation' && matcher !== undefined ? `^${matcher}$` : matcher
  return { event, ...(written !== undefined ? { matcher: written } : {}), command, timeout, scope }
}

/** Pure: validate a parsed config object. */
export function parseExtraHookEntries(raw: unknown, deps: ExtraHookDeps): ExtraHookLoad {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray((raw as { entries?: unknown }).entries)) {
    return { entries: [], errors: ['the file must be an object with an "entries" array; every extra ignored'] }
  }
  const reserved = shippedNames(deps.shippedScriptsDir)
  const entries: ExtraHookEntry[] = []
  const errors: string[] = []
  ;((raw as { entries: unknown[] }).entries).forEach((item, i) => {
    const r = validateEntry(item, i, deps, reserved)
    if (typeof r === 'string') errors.push(r)
    else entries.push(r)
  })
  return { entries, errors }
}

/** Read and validate the config file. A missing or blank file is no extras and no error. */
export function loadExtraHookEntries(path: string, deps: ExtraHookDeps): ExtraHookLoad {
  if (!existsSync(path)) return { entries: [], errors: [] }
  let text: string
  try { text = readFileSync(path, 'utf-8') } catch (err) {
    return { entries: [], errors: [`unreadable: ${(err as Error).message}; every extra ignored`] }
  }
  if (text.trim() === '') return { entries: [], errors: [] }
  let raw: unknown
  try { raw = JSON.parse(text) } catch (err) {
    return { entries: [], errors: [`not valid JSON: ${(err as Error).message}; every extra ignored`] }
  }
  return parseExtraHookEntries(raw, deps)
}

type Group = { matcher?: string; hooks?: Array<{ command?: unknown }> }

/** A matcher group this module wrote: every handler carries the marker. */
export function isExtraHookGroup(group: unknown): boolean {
  const hooks = (group as Group | null)?.hooks
  return Array.isArray(hooks) && hooks.length > 0
    && hooks.every((h) => typeof h?.command === 'string' && h.command.startsWith(EXTRA_HOOK_MARK))
}

/**
 * Pure: drop the groups an earlier pass wrote, then append `entries` at the end
 * of their events. Every other group keeps its place and its bytes. Returns
 * whether the hooks block changed.
 */
export function applyExtraHookEntries(settings: Record<string, unknown>, entries: readonly ExtraHookEntry[]): boolean {
  const before = JSON.stringify(settings.hooks ?? null)
  const current = settings.hooks
  if (current === undefined || current === null) {
    if (entries.length === 0) return false
    settings.hooks = {}
  } else if (typeof current !== 'object' || Array.isArray(current)) {
    return false // not a hooks block this module understands: leave it alone
  }
  const hooks = settings.hooks as Record<string, unknown>
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue
    const kept = groups.filter((g) => !isExtraHookGroup(g))
    if (kept.length === groups.length) continue
    if (kept.length === 0) delete hooks[event]
    else hooks[event] = kept
  }
  for (const e of entries) {
    if (hooks[e.event] !== undefined && !Array.isArray(hooks[e.event])) continue // never overwrite a malformed event
    const list = (hooks[e.event] ??= []) as unknown[]
    list.push({
      ...(e.matcher !== undefined ? { matcher: e.matcher } : {}),
      hooks: [{ type: 'command', command: e.command, timeout: e.timeout }],
    })
  }
  return JSON.stringify(settings.hooks ?? null) !== before
}

export interface ExtraHooksDigest {
  /** sha256 of the file's bytes. */
  sha256: string
  /** sha256 of each local-hooks/ script the file names (null: not readable). */
  scripts: Record<string, string | null>
  /** sha256 of every OTHER file under local-hooks/ (MAINEXTRAHOOKS1123 (c)): a named script runs with local-hooks/
   *  on its import path, so a helper it imports changes what runs without changing the script. By path from the
   *  project root, sorted; null: not readable. */
  files: Record<string, string | null>
  /** Present (true) only when local-hooks/ held more than MAX_DIGEST_FILES files and the rest went unhashed. */
  filesTruncated?: true
  /** The literal MCP server names the file's Elicitation entries cover (sorted, unique); absent when none: the owner's
   *  change notice names them, since such a hook answers a server's question instead of the human. */
  elicitationServers?: string[]
}

const sha256Hex = (b: Buffer): string => createHash('sha256').update(b).digest('hex')

const MAX_DIGEST_FILES = 500
// Finder metadata only. Compiled Python is hashed like any other file (fleet re-review of #3064): Python RUNS a
// __pycache__/<mod>.cpython-XY.pyc whose header matches the source's mtime and size, and a sourceless <mod>.pyc next
// to the importer, so skipping them let planted code run while every hashed file stayed byte-identical. A .py extra
// is started with -B (validateEntry), so a normal run writes no bytecode and causes no notice.
const DIGEST_SKIP = (name: string): boolean => name === '.DS_Store'

// Every file reachable under <root>/local-hooks/, by path from the root, sorted. A symlink is followed (a helper
// directory linked in from elsewhere, an agent's own directory included, is code a named script can import), each real
// directory once (no loop); a dangling link is listed and hashes to null. At most MAX_DIGEST_FILES files.
function localHookFiles(projectRoot: string): { files: string[]; truncated: boolean } {
  const files: string[] = []
  const seen = new Set<string>()
  let truncated = false
  const walk = (dir: string, rel: string): void => {
    let real: string
    try { real = realpathSync(dir) } catch { return }
    if (seen.has(real)) return
    seen.add(real)
    let ents
    try { ents = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const d of ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (DIGEST_SKIP(d.name)) continue
      if (files.length >= MAX_DIGEST_FILES) { truncated = true; return }
      const abs = join(dir, d.name)
      const r = `${rel}/${d.name}`
      let isDir = d.isDirectory()
      let isFile = d.isFile()
      if (d.isSymbolicLink()) {
        try { const st = statSync(abs); isDir = st.isDirectory(); isFile = st.isFile() } catch { isFile = true }
      }
      if (isDir) walk(abs, r)
      else if (isFile) files.push(r)
    }
  }
  walk(join(projectRoot, EXTRA_HOOKS_DIR), EXTRA_HOOKS_DIR)
  return { files, truncated }
}

/**
 * The file names of the scripts the config names under local-hooks/, valid entry or not. The boot prune
 * (pruneStaleHooksFromSettingsFile) counts a missing-file hook entry with one of these names as ours: a hook an
 * install moved from scripts/hooks/ into local-hooks/ otherwise keeps its old entry, and a fail-closed gate on a
 * deleted path denies every call. [] when the file is missing or does not parse.
 */
export function extraHookScriptNames(path: string): string[] {
  let raw: unknown
  try { raw = JSON.parse(readFileSync(path, 'utf-8')) } catch { return [] }
  const list = raw && typeof raw === 'object' && Array.isArray((raw as { entries?: unknown }).entries)
    ? (raw as { entries: unknown[] }).entries : []
  const names = new Set<string>()
  for (const e of list) {
    const script = (e as { script?: unknown } | null)?.script
    if (typeof script !== 'string' || !SCRIPT_RE.test(script)) continue
    const parts = script.split('/')
    if (parts[0] !== EXTRA_HOOKS_DIR || parts.length < 2 || parts.some((x) => x === '..' || x === '.' || x === '')) continue
    names.add(parts[parts.length - 1])
  }
  return [...names]
}

/**
 * The fingerprint the dashboard logs when it syncs the extras: the file, and
 * every script it names under <projectRoot>/local-hooks/, whether or not the
 * entry is valid (a rejected entry today can be a valid one after the next
 * edit), and every other file under local-hooks/ (`files`). Null when the file
 * does not exist: then nothing is logged, as nothing is wired. A file that
 * does not parse still gets its own hash.
 */
export function extraHooksDigest(path: string, projectRoot: string): ExtraHooksDigest | null {
  if (!existsSync(path)) return null
  let bytes: Buffer
  try { bytes = readFileSync(path) } catch { return { sha256: 'unreadable', scripts: {}, files: {} } }
  let raw: unknown = null
  try { raw = JSON.parse(bytes.toString('utf-8')) } catch { /* the file hash alone */ }
  const list = raw && typeof raw === 'object' && Array.isArray((raw as { entries?: unknown }).entries)
    ? (raw as { entries: unknown[] }).entries : []
  const scripts: Record<string, string | null> = {}
  for (const e of list) {
    const script = (e as { script?: unknown } | null)?.script
    if (typeof script !== 'string' || !SCRIPT_RE.test(script) || script in scripts) continue
    if (script.split('/')[0] !== EXTRA_HOOKS_DIR || script.split('/').some((x) => x === '..' || x === '.' || x === '')) continue
    try { scripts[script] = sha256Hex(readFileSync(join(projectRoot, script))) } catch { scripts[script] = null }
  }
  const files: Record<string, string | null> = {}
  const walked = localHookFiles(projectRoot)
  for (const rel of walked.files) {
    if (rel in scripts) continue
    try { files[rel] = sha256Hex(readFileSync(join(projectRoot, rel))) } catch { files[rel] = null }
  }
  const servers = [...new Set(list.flatMap((e) => {
    const { event, matcher } = (e ?? {}) as { event?: unknown; matcher?: unknown }
    return event === 'Elicitation' && typeof matcher === 'string' && ELICITATION_SERVER_RE.test(matcher) ? [matcher] : []
  }))].sort()
  return {
    sha256: sha256Hex(bytes), scripts, files,
    ...(walked.truncated ? { filesTruncated: true as const } : {}),
    ...(servers.length ? { elicitationServers: servers } : {}),
  }
}

export type ExtraHooksChangeKind = 'new' | 'changed' | 'removed'
export interface ExtraHooksChange {
  /** The config file itself; null when its bytes are the same. */
  file: ExtraHooksChangeKind | null
  /** Each local-hooks/ file (named script or helper) that appeared, changed or went, sorted by path. */
  paths: Array<{ path: string; change: ExtraHooksChangeKind }>
  /** The set of servers the Elicitation entries cover differs (also when the file bytes are the same, e.g. an entry
   *  that was refused before the event existed and loads now). */
  elicitation?: true
}

// A named script that is missing hashes to null: for the comparison that is the same as not being there.
function digestPaths(d: ExtraHooksDigest | null): Map<string, string> {
  const m = new Map<string, string>()
  if (!d) return m
  for (const src of [d.files ?? {}, d.scripts ?? {}]) for (const [p, h] of Object.entries(src)) if (typeof h === 'string') m.set(p, h)
  return m
}

/** Pure: what differs between two digests (null: no file). No change at all: null. */
export function diffExtraHooksDigest(prev: ExtraHooksDigest | null, cur: ExtraHooksDigest | null): ExtraHooksChange | null {
  const file: ExtraHooksChangeKind | null = !prev && !cur ? null : !prev ? 'new' : !cur ? 'removed'
    : prev.sha256 !== cur.sha256 ? 'changed' : null
  // No file now: nothing is wired, and its scripts are not "removed" from the disk, so only the file is reported.
  if (!cur) return file ? { file, paths: [] } : null
  const a = digestPaths(prev)
  const b = digestPaths(cur)
  const paths: ExtraHooksChange['paths'] = []
  for (const p of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const x = a.get(p); const y = b.get(p)
    if (x === y) continue
    paths.push({ path: p, change: x === undefined ? 'new' : y === undefined ? 'removed' : 'changed' })
  }
  const elicitation = (prev?.elicitationServers ?? []).join('|') !== (cur.elicitationServers ?? []).join('|')
  if (!file && !paths.length && !elicitation && !!prev?.filesTruncated === !!cur?.filesTruncated) return null
  return { file, paths, ...(elicitation ? { elicitation: true as const } : {}) }
}

const CHANGE_WORD: Record<ExtraHooksChangeKind, string> = { new: 'új', changed: 'módosult', removed: 'törölve' }
const NOTICE_MAX_PATHS = 10

/**
 * The owner's security notice for a change of the extras (MAINEXTRAHOOKS1123 (c)), in the Hungarian of the other
 * notifySecurityEvent texts. `first`: no digest was recorded yet (the first sync of this install, or a lost record).
 */
export function extraHooksChangeNotice(change: ExtraHooksChange, opts: { switchOn: boolean; first: boolean; before: string | null; after: string | null; elicitation?: string[] }): string {
  const parts: string[] = []
  if (opts.first) parts.push('store/extra-hooks.json: első rögzítés (eddig nem volt mentett lenyomat)')
  else if (change.file) parts.push(`store/extra-hooks.json ${CHANGE_WORD[change.file]}`)
  const shown = change.paths.slice(0, NOTICE_MAX_PATHS).map((p) => `${p.path} ${CHANGE_WORD[p.change]}`)
  if (change.paths.length > NOTICE_MAX_PATHS) shown.push(`és még ${change.paths.length - NOTICE_MAX_PATHS} fájl`)
  if (shown.length) parts.push(shown.join(', '))
  if (!parts.length && change.elicitation) parts.push('az Elicitation-hookok hatóköre változott')
  const short = (h: string | null) => (h ? h.slice(0, 12) : 'nincs')
  return `🪝 [Biztonság] Változtak a telepítés-helyi plusz hookok (MAINEXTRAHOOKS1123): ${parts.join('; ')}. ` +
    'Ezek minden sub-ügynök sessionjében futnak, kapu nélkül. ' +
    (opts.elicitation?.length
      ? `Elicitation-hook van rajta: ${opts.elicitation.join(', ')} (a hook az ember helyett válaszolhat az MCP-szerver kérdésére). `
      : '') +
    (opts.switchOn
      ? `${EXTRA_HOOKS_SWITCH_KEY}: BE, tehát a fő ügynök is írhatja őket. `
      : `${EXTRA_HOOKS_SWITCH_KEY}: KI, tehát csak kézzel írhatók. `) +
    'Ha nem te kérted, nézd át a store/extra-hooks.json-t és a local-hooks/ mappát' +
    (opts.switchOn ? ', és kapcsold ki a kapcsolót a Beállításokban. ' : '. ') +
    `sha256: ${short(opts.before)} -> ${short(opts.after)}.`
}

/** Where the last announced digest is kept: next to the config file (store/.extra-hooks-digest.json in production). */
export const EXTRA_HOOKS_DIGEST_STATE = '.extra-hooks-digest.json'
export function extraHooksDigestStatePath(configPath: string): string {
  return join(dirname(configPath), EXTRA_HOOKS_DIGEST_STATE)
}

interface DigestState { digest: ExtraHooksDigest | null }
function readDigestState(p: string): DigestState | null {
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8')) as unknown
    if (!raw || typeof raw !== 'object' || !('digest' in raw)) return null
    const d = (raw as { digest: unknown }).digest
    if (d === null) return { digest: null }
    if (!d || typeof d !== 'object' || typeof (d as ExtraHooksDigest).sha256 !== 'string') return null
    return { digest: d as ExtraHooksDigest }
  } catch {
    return null
  }
}

export interface ExtraHooksDigestCheck {
  /** The notice sent to the owner, or null (nothing changed, the very first sight of a blank file, or no file). */
  notice: string | null
  /** The record was (re)written. */
  recorded: boolean
}

/**
 * MAINEXTRAHOOKS1123 (c): compare the extras' digest with the one last announced (the state file), tell the owner on
 * a difference and record the new one. The record is behind the db-write-gate for every agent, so an agent cannot
 * pre-write the next digest to hide its change. A missing or unparsable record counts as "never announced", so it
 * can only cause a notice, never suppress one: the first sync with a non-blank file announces it once. A file that
 * went away is announced too. Never throws; a failed write is logged by the caller's `onError`.
 */
export function checkExtraHooksDigestState(
  configPath: string,
  digest: ExtraHooksDigest | null,
  opts: { statePath?: string; switchOn: boolean; notify: (text: string) => void; write: (p: string, data: string) => void; onError?: (err: unknown) => void },
): ExtraHooksDigestCheck {
  const statePath = opts.statePath ?? extraHooksDigestStatePath(configPath)
  // The notice goes first: a record that cannot be written means the next start announces again, never silence.
  const announce = (notice: string | null): ExtraHooksDigestCheck => {
    if (notice) { try { opts.notify(notice) } catch (err) { opts.onError?.(err) } }
    try {
      opts.write(statePath, JSON.stringify({ digest }, null, 2))
      return { notice, recorded: true }
    } catch (err) {
      opts.onError?.(err)
      return { notice, recorded: false }
    }
  }
  const state = readDigestState(statePath)
  if (!state) {
    if (!digest) return { notice: null, recorded: false }
    let blank = false
    try { blank = readFileSync(configPath, 'utf-8').trim() === '' } catch { /* unreadable: announce it */ }
    return announce(blank ? null : extraHooksChangeNotice(diffExtraHooksDigest(null, digest) ?? { file: 'new', paths: [] },
      { switchOn: opts.switchOn, first: true, before: null, after: digest.sha256, elicitation: digest.elicitationServers }))
  }
  const change = diffExtraHooksDigest(state.digest, digest)
  if (!change) return { notice: null, recorded: false }
  return announce(extraHooksChangeNotice(change,
    { switchOn: opts.switchOn, first: false, before: state.digest?.sha256 ?? null, after: digest?.sha256 ?? null, elicitation: digest?.elicitationServers }))
}
