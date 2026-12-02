import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { atomicWriteFileSync } from './atomic-write.js'
import { logger } from '../logger.js'

// Guard + self-heal for hook registration into user-global settings.json.
//
// Incident (2026-07-11): an app instance started from a git worktree (a
// WEB_ONLY smoke instance under .claude/worktrees/agent-XXXX) ran the startup
// hook backfill and registered UserPromptSubmit / SessionStart hooks into the
// USER-GLOBAL ~/.claude/settings.json with absolute paths rooted in its own
// (temporary) PROJECT_ROOT. When the worktree was deleted, python3 exited 2
// ("can't open file") -- and a non-zero UserPromptSubmit hook BLOCKS the
// prompt, so the main agent went deaf to all inbound messages until the stale
// entries were removed by hand.
//
// Two layers:
//   1. shouldRegisterHooks(): skip registration entirely when the running
//      instance is a worktree checkout (its PROJECT_ROOT is temporary) or a
//      WEB_ONLY staging instance (not the install that owns the settings).
//   2. pruneStaleHookEntries(): during normal startup, remove entries THIS
//      app previously wrote whose script file no longer exists. Foreign hook
//      entries (not our script names, not worktree-pathed) are never touched.

// Hook script filenames this app registers into settings.json files
// (templates/settings.json.template, ensureAgentStalenessHook, the
// PreToolUse gates, and the telegram/slack-progress watchdog installers).
// Used to decide whether a missing-file hook entry is OURS (prunable) or
// foreign (kept).
export const KNOWN_HOOK_SCRIPTS: readonly string[] = [
  'taskstate-replay.py',
  'voice-reply-directive.py',
  'staleness-guard.py',
  'provenance-gate.py',
  'email-send-gate.mjs',
  'self-pace-gate.mjs',
  'db-write-gate.mjs',
  'mxd-path-gate.mjs',
  'telegram_progress.py',
  'telegram_progress_clear.py',
  'telegram_progress_watchdog.py',
  // The Slack counterpart: the three settings hooks are repo-shipped in
  // .claude/settings.json (#1305); the watchdog comes from
  // scripts/install-slack-progress-hook.sh.
  'slack_progress.py',
  'slack_progress_clear.py',
  'slack_progress_reply_clear.py',
  'slack_progress_watchdog.py',
  // PELENKAGCHAT1113: one script on two events (UserPromptSubmit records the
  // inbound's thread, PreToolUse judges the Google Chat reply), in both the
  // project settings and the sub-agent template.
  'googlechat-thread-guard.py',
  // OWNERSTEP1202: the owner-step gate on the channel reply tools, project settings and the sub-agent scaffold.
  'owner-action-gate.py',
  'inbox-drain.py',
  'channel-inbox-drain.py',
  'ledger-capture.py',
  // The Telegram sub-agent reply fix trio (telegram-subagent-reply-fix.py):
  // without these here a stale entry survives every boot while its
  // ledger-capture sibling is pruned (KNOWNTRIO924, review 2026-09-24).
  'ledger-outbound.py',
  'telegram-reply-guard.py',
  'telegram-reply-directive.py',
  'skill-usage-capture.py',
  'tool-log-capture.py',
  'memory-frontmatter-gate.py',
  'memory-frontmatter-bash-gate.py',
  'shell-rescan-guard.py',
  // The /clear continuity pair: SessionEnd capture + SessionStart replay.
  'clear-capture.py',
  'clear-replay.py',
  // Prompt-arrival stub writer that backstops the PreCompact taskstate write.
  'taskstate-stub.py',
  // LOGINKIESES1119: the owner alert for a lost Claude login (Stop + StopFailure), project settings and template.
  'login-lost-alert.py',
]

// Path fragment that marks a checkout as an agent worktree. Kept
// separator-agnostic by normalizing before matching.
const WORKTREES_FRAGMENT = '/.claude/worktrees/'

function normalizeSeparators(p: string): string {
  return p.split(sep).join('/')
}

// True when the .git entry at the given root is a FILE (a linked worktree's
// gitdir pointer) rather than a directory (a normal checkout's object store).
// This is the generic worktree signal: in every `git worktree add` checkout,
// .git is a plain file, so PROJECT_ROOT differs from the common dir's toplevel.
function gitEntryIsFile(root: string): boolean {
  try {
    return statSync(join(root, '.git')).isFile()
  } catch {
    return false
  }
}

// Is the resolved project root a git-worktree checkout (and therefore a
// temporary location that must never be baked into user-global settings)?
// The isGitFile dependency is injectable so the decision logic is unit-testable
// without a real filesystem.
export function isWorktreeRoot(
  projectRoot: string,
  deps: { isGitFile?: (root: string) => boolean } = {},
): boolean {
  const normalized = normalizeSeparators(projectRoot)
  if (normalized.includes(WORKTREES_FRAGMENT)) return true
  return (deps.isGitFile ?? gitEntryIsFile)(projectRoot)
}

// Temp-dir prefixes that mark a checkout as transient. A plain `git clone` under
// a temp dir (NOT a git worktree, so isWorktreeRoot misses it) is exactly the
// canary / second-instance case: 2026-07-13 a develop canary started from
// /private/tmp/marveen-work registered hooks into the USER-GLOBAL settings.json
// with /tmp-rooted paths -- the same deaf-agent trap isWorktreeRoot was added to
// prevent, one class wider. A real install never runs from a temp dir, so
// skipping here can never suppress a legitimate owner's registration.
const TEMP_ROOT_PREFIXES = ['/tmp/', '/private/tmp/', '/var/folders/', '/private/var/folders/']

// Is the project root under a temporary directory (a transient second instance
// -- canary, throwaway clone -- that does not own the user's settings)? The
// tmpDir dependency is injectable so the OS tmpdir is included and the logic is
// unit-testable without touching the environment.
export function isTemporaryRoot(
  projectRoot: string,
  deps: { tmpDir?: string } = {},
): boolean {
  const normalized = normalizeSeparators(projectRoot)
  const prefixes = [...TEMP_ROOT_PREFIXES]
  if (deps.tmpDir) {
    const t = normalizeSeparators(deps.tmpDir).replace(/\/+$/, '') + '/'
    prefixes.push(t)
  }
  return prefixes.some((p) => normalized.startsWith(p))
}

export interface HookRegistrationDecision {
  register: boolean
  reason?: string
}

// Central decision: may this instance register hooks into settings.json?
// Skips worktree checkouts, temp-dir clones (both temporary PROJECT_ROOTs), and
// WEB_ONLY staging instances (not the install that owns the user's settings).
export function shouldRegisterHooks(opts: {
  projectRoot: string
  webOnly: boolean
  isGitFile?: (root: string) => boolean
  tmpDir?: string
}): HookRegistrationDecision {
  if (isWorktreeRoot(opts.projectRoot, { isGitFile: opts.isGitFile })) {
    return { register: false, reason: 'project root is a git worktree checkout (temporary path)' }
  }
  if (isTemporaryRoot(opts.projectRoot, { tmpDir: opts.tmpDir })) {
    return { register: false, reason: 'project root is under a temp dir (transient second instance)' }
  }
  if (opts.webOnly) {
    return { register: false, reason: 'WEB_ONLY staging mode' }
  }
  return { register: true }
}

// The opt-in for a second instance that runs the background services on purpose (Samu 64702, 64709):
// read from the PROCESS environment, where WEB_ONLY is read (src/web.ts; there is no dotenv, so neither
// of the two has any effect in the instance's .env file), and logged at start when it is on.
export const ALLOW_SECOND_INSTANCE_SERVICES_KEY = 'MARVEEN_ALLOW_SECOND_INSTANCE_SERVICES'

export interface BackgroundServicesDecision {
  run: boolean
  /** Why the services are off, or why they run although this is a second instance. */
  reason?: string
  /** True when a second instance runs them only because of the opt-in. */
  override?: boolean
}

// May this instance run the background services (schedule runner, message router, monitors, worker
// pre-start, persona-file ensures)? The same second-instance decision as the hook registration: a
// worktree checkout or a temp-dir clone reads the user-global scheduled tasks and the shared tmux
// server, so its schedule runner fires the live fleet's tasks into live sessions (2026-11-01 15:23,
// Abel's worktree instance without WEB_ONLY). WEB_ONLY=true always turns them off; a second instance
// turns them back on only with the explicit opt-in (allowSecondInstance).
export function shouldRunBackgroundServices(opts: {
  projectRoot: string
  webOnly: boolean
  allowSecondInstance: boolean
  isGitFile?: (root: string) => boolean
  tmpDir?: string
}): BackgroundServicesDecision {
  if (opts.webOnly) return { run: false, reason: 'WEB_ONLY staging mode' }
  const second = shouldRegisterHooks({ projectRoot: opts.projectRoot, webOnly: false, isGitFile: opts.isGitFile, tmpDir: opts.tmpDir })
  if (second.register) return { run: true }
  if (opts.allowSecondInstance) return { run: true, override: true, reason: second.reason }
  return { run: false, reason: second.reason }
}

type CommandHook = { type?: string; command?: string; [k: string]: unknown }
type HookGroup = { hooks?: CommandHook[]; [k: string]: unknown }

// Extract the candidate script paths from a hook command string: tokens that
// end with one of our known hook script names, or that point into a
// .claude/worktrees/ checkout. Anything else in the command is ignored, so a
// foreign hook that merely mentions python3 is never considered ours.
function ourScriptPaths(command: string, knownScripts: readonly string[]): string[] {
  const paths: string[] = []
  for (const raw of command.split(/\s+/)) {
    // The fail-closed wrapper writes `python3 -I -S "<path>"; else ...`: a token can end in `";`.
    const token = raw.replace(/^['"]+/, '').replace(/;+$/, '').replace(/['"]+$/, '')
    if (!token) continue
    const normalized = normalizeSeparators(token)
    const base = normalized.slice(normalized.lastIndexOf('/') + 1)
    if (knownScripts.includes(base) || normalized.includes(WORKTREES_FRAGMENT)) {
      paths.push(token)
    }
  }
  return paths
}

export interface PruneResult {
  changed: boolean
  removed: string[]
  /** Fail-closed gate entries kept although their file is missing: it is missing where this install expects it. */
  keptFailClosed: string[]
}

// = GATE_FAIL_CLOSED_TAG in agent-scaffold.ts (not imported: that module pulls in the agent runtime; a test pins the two).
export const FAIL_CLOSED_MARK = 'governance-kapu (fail-closed)'

// Self-heal: remove hook entries this app previously wrote whose script file
// no longer exists on disk. An entry is prunable only when BOTH hold:
//   - its command references a path matching our known hook script names, or
//     a path inside a .claude/worktrees/ checkout, AND
//   - that referenced file is missing.
// Everything else (foreign commands, agent-type hooks, our entries whose file
// still exists) is preserved byte-identically. Mutates `settings` in place;
// the caller persists it (read-modify-write with an atomic write).
export function pruneStaleHookEntries(
  settings: Record<string, unknown>,
  opts: {
    fileExists: (path: string) => boolean
    knownScripts?: readonly string[]
    /** The live root's scripts/ and scripts/hooks/: a fail-closed gate missing there stays and keeps denying. */
    expectedScriptDirs?: readonly string[]
    /** Extra-hook names (their configured path is in the extras dir): on an expected dir, the moved hook's old entry. */
    movedScripts?: readonly string[]
  },
): PruneResult {
  const knownScripts = opts.knownScripts ?? KNOWN_HOOK_SCRIPTS
  const expectedDirs = (opts.expectedScriptDirs ?? []).map(normalizeSeparators)
  const moved = opts.movedScripts ?? []
  const removed: string[] = []
  const keptFailClosed: string[] = []
  const hooks = settings.hooks
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return { changed: false, removed, keptFailClosed }
  const hooksRecord = hooks as Record<string, unknown>

  for (const [event, groups] of Object.entries(hooksRecord)) {
    if (!Array.isArray(groups)) continue
    const keptGroups: HookGroup[] = []
    let eventChanged = false
    for (const group of groups as HookGroup[]) {
      if (!group || typeof group !== 'object' || !Array.isArray(group.hooks)) {
        keptGroups.push(group)
        continue
      }
      const keptHooks = group.hooks.filter((h) => {
        if (!h || typeof h !== 'object' || h.type !== 'command' || typeof h.command !== 'string') return true
        const scriptPaths = ourScriptPaths(h.command, knownScripts)
        if (scriptPaths.length === 0) return true // foreign entry: never touch
        const missing = scriptPaths.filter((p) => !opts.fileExists(p))
        if (missing.length === 0) return true
        // #2874 B1: a shipped fail-closed gate missing where this install runs it from is a broken gate, not a stale
        // entry. Pruned, nothing would put it back (ensureAgentHooks refuses a missing script): it stays and denies.
        const expected = (p: string) => {
          const n = normalizeSeparators(p)
          return expectedDirs.includes(dirname(n)) && !moved.includes(n.slice(n.lastIndexOf('/') + 1))
        }
        if (h.command.includes(FAIL_CLOSED_MARK) && missing.some(expected)) {
          keptFailClosed.push(h.command)
          return true
        }
        removed.push(h.command)
        return false
      })
      if (keptHooks.length !== group.hooks.length) {
        eventChanged = true
        // Drop the group entirely when pruning emptied it; a matcher with no
        // hooks is dead weight. Groups that keep at least one hook survive.
        if (keptHooks.length > 0) keptGroups.push({ ...group, hooks: keptHooks })
      } else {
        keptGroups.push(group)
      }
    }
    if (eventChanged) {
      if (keptGroups.length > 0) hooksRecord[event] = keptGroups
      else delete hooksRecord[event]
    }
  }
  return { changed: removed.length > 0, removed, keptFailClosed }
}

// File-level wrapper: parse a settings.json, prune stale entries, and write it
// back atomically when anything changed. Unparseable or missing files are left
// untouched (never destroy a user's settings on a parse error). Returns the
// pruned command strings for logging. `extraKnownScripts` widens "ours" by the
// install's extra-hook script names (extraHookScriptNames()). `liveRoot` is the root this install runs its shipped
// hooks from: a fail-closed gate missing under its scripts/ or scripts/hooks/ is kept, with an error log.
export function pruneStaleHooksFromSettingsFile(settingsPath: string, extraKnownScripts: readonly string[] = [], liveRoot?: string): string[] {
  if (!existsSync(settingsPath)) return []
  let settings: Record<string, unknown>
  try {
    settings = JSON.parse(readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>
  } catch {
    return []
  }
  if (!settings || typeof settings !== 'object') return []
  // A hook an install moved into local-hooks/ leaves its old entry behind (e.g. a fail-closed gate on a
  // deleted scripts/hooks/ path that denies every call): with its name here, that entry is ours too.
  const knownScripts = extraKnownScripts.length ? [...KNOWN_HOOK_SCRIPTS, ...extraKnownScripts] : KNOWN_HOOK_SCRIPTS
  const expectedScriptDirs = liveRoot ? [join(liveRoot, 'scripts'), join(liveRoot, 'scripts', 'hooks')] : []
  const { changed, removed, keptFailClosed } = pruneStaleHookEntries(settings, {
    fileExists: existsSync, knownScripts, expectedScriptDirs, movedScripts: extraKnownScripts,
  })
  for (const command of keptFailClosed) {
    logger.error({ settingsPath, command }, 'boot-hook-prune: a fail-closed gate is missing where this install expects it; kept, it denies until the file is back')
  }
  if (changed) atomicWriteFileSync(settingsPath, JSON.stringify(settings, null, 2))
  return removed
}
