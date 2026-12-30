import { tmuxStderr } from './tmux-stderr.js'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, readFileSync, writeFileSync, readdirSync, lstatSync, symlinkSync, realpathSync, renameSync } from 'node:fs'
import { writeMcpJsonFile } from './atomic-write.js'
import { join } from 'node:path'
import { homedir, tmpdir, userInfo } from 'node:os'
import { createHash } from 'node:crypto'
import { resolveFromPath, tryResolveFromPath } from '../platform.js'
import { logger } from '../logger.js'
import { launchableInstallDefaultSync, launchableDistributionDefaultSync } from './default-model-guard.js'
import { measureClaudeCliVersionSync } from './claude-cli-version.js'
import { CLAUDE_MODEL_MIN_CLI, baseModelId, isModelUnsupportedByCli } from '../claude-cli-support.js'
import { MAIN_AGENT_ID, PROJECT_ROOT, DEFAULT_AGENT_MODEL, DEFAULT_AGENT_MODEL_IS_DISTRIBUTION, WORKER_AUTOUPDATE, WORKER_MODEL_FAST, WORKER_OAUTH_TOKEN_FILE, WORKER_OAUTH_TOKEN_FILE_FAST } from '../config.js'
import { decideWorkerOauthToken, workerOauthTokenExport, type WorkerOauthTokenDecision } from './agent-oauth-token-file.js'
import {
  capturePane,
  isSessionReadyForPrompt,
  sendPromptToSession,
  sessionExistsOnHost,
  hasFleetOauthToken,
  FLEET_OAUTH_TOKEN_PATH,
  buildCustomProviderLaunchEnv,
  stampCustomApiKeyApproval,
} from './agent-process.js'
import { withSessionSendLock } from './session-send-lock.js'
import { readClaudeCodeOauthJson } from './claude-credentials.js'
import { detectPaneState } from '../pane-state.js'
import { notifyChannel } from '../notify.js'
import { ROOT_SANDBOX_ENV } from './root-sandbox-env.js'
import { shouldRunBackgroundServices, ALLOW_SECOND_INSTANCE_SERVICES_KEY } from './hook-registration-guard.js'
import { exactTmuxTarget } from '../tmux-target.js'
import { workerEffortLevel, injectDbWriteGate, injectEmailSendGate, pythonHookCommand, isUnsafeHookCommand, EMAIL_GATE_MATCHER, failClosedGateRun, gateHookHandler } from './agent-scaffold.js'
import { markFailClosedHandlers } from './hook-fail-closed.js'

// =============================================================================
// Interactive-tmux agent worker (jun.15 subscription migration).
//
// runAgent() used to spawn the Claude Agent SDK (`query`), which bills on the
// API (the jun.15 change). This drives a SINGLE always-on INTERACTIVE Claude
// Code session in tmux instead -- which runs on the host's own ~/.claude
// SUBSCRIPTION login, exactly like the fleet agents. The 4 runAgent callers
// (heartbeat, memory digest, schedules, scaffold) and llm-breakdown all route
// through here unchanged.
//
// Reliability bonus (beyond billing): the worker is launched WITHOUT any
// channel plugin (isolated CLAUDE_CONFIG_DIR with enabledPlugins:{}), so it can
// never open a second Telegram getUpdates long-poll -- which is what caused the
// 409 Conflict that killed the live bot and clustered ~65% of restarts right
// after every hourly heartbeat.
//
// Output capture is via a TEMP-FILE sentinel, NOT pane-scrape: the callers need
// clean multi-line markdown (full CLAUDE.md / SOUL.md) and JSON, which terminal
// wrapping + ANSI + scrollback would corrupt. The worker is told to Write its
// answer to <reqid>.out and signal with <reqid>.done; runAgent polls the files.
// =============================================================================

const TMUX = resolveFromPath('tmux')

// MARVEEN_WORKER_MODEL is an escape hatch (systemd `Environment=`); when set it
// wins over everything else. Without it the worker inherits the main agent's
// custom provider (model + endpoint env) if one is configured, so a
// Claude-subscription-less fleet (e.g. custom LiteLLM endpoint) gets working
// background workers without any extra config. Falls back to DEFAULT_AGENT_MODEL
// when neither override nor custom provider is in play.
const WORKER_MODEL_OVERRIDE = process.env.MARVEEN_WORKER_MODEL ?? null


// WORKERMODEL1773 (#1773): the worker's --model, resolved in one pure place
// (it also carries the launch log's source label, APRO920 (c)(2): replaces
// workerModelSource, which called a custom-provider or an explicit
// DEFAULT_AGENT_MODEL launch "default").
// The #1609 guard (DEFAULTCLIGUARD927) only ever looked at the SHIPPED default:
// an explicit value -- MARVEEN_WORKER_MODEL, or a configured DEFAULT_AGENT_MODEL
// -- reached --model unchecked, so on a CLI below the model's minimum the worker
// came up and every prompt got 400 unrecognized_model. Measured 2026-10-07 with
// the real guard and CLI 2.1.110: an explicit claude-opus-5-5[1m] passed through
// unchanged, while the shipped default fell back to claude-opus-5[1m].
//
// The decision now carries `unlaunchable` for an explicit value the measured
// CLI cannot run (fail-open: an unmeasured CLI flags nothing; a custom-provider
// model is not a Claude model and is not checked).
export type WorkerModelSourceLabel = 'env:MARVEEN_WORKER_MODEL' | 'env:MARVEEN_WORKER_MODEL_FAST' | 'custom-provider' | 'env:DEFAULT_AGENT_MODEL' | 'default'
export interface WorkerModelDecision {
  model: string
  source: WorkerModelSourceLabel
  /**
   * Set when the explicitly configured model cannot be launched by the
   * measured CLI. `requested` is the configured value; `fallback` is the model
   * this run uses instead (the owner's decision (A), WORKERMODEL1773 part 2),
   * or null when the fallback is not launchable either and the requested model
   * is kept (nothing better to run).
   */
  unlaunchable: { requested: string; minCli: string; installedCli: string; fallback: string | null } | null
}
export interface WorkerModelInputs {
  /** MARVEEN_WORKER_MODEL, or null. */
  override: string | null
  /** Source label for `override` (the fast session's own model reports its own key). */
  overrideSource?: WorkerModelSourceLabel
  /** The main agent's custom-provider model, or null when none is configured. */
  customProviderModel: string | null
  /** DEFAULT_AGENT_MODEL as resolved by config. */
  configuredDefault: string
  /** True when no operator configured DEFAULT_AGENT_MODEL (the shipped default). */
  defaultIsDistribution: boolean
  /** The #1609 guard for the shipped default (called only on that path). */
  launchableDefault: () => string
  /**
   * The distribution default as the #1609 guard launches it on this CLI (the
   * shipped default, or its previous tier). Called only when an explicit value
   * is unlaunchable: it is the model that run falls back to.
   */
  launchableFallback: () => string
  /** The measured installed CLI version, or null when unmeasured. */
  installedCli: () => string | null
}
export function resolveWorkerModel(i: WorkerModelInputs): WorkerModelDecision {
  // The owner's decision (A), WORKERMODEL1773 part 2: an explicit model the
  // measured CLI cannot run is replaced FOR THIS RUN by the model a model-less
  // launch would use (the #1609 guard's choice). The setting itself is only
  // read here, never written: the next launch decides again, so a CLI upgrade
  // brings the configured model back without anyone touching it.
  const explicit = (model: string, source: WorkerModelSourceLabel): WorkerModelDecision => {
    const installed = i.installedCli()
    const req = CLAUDE_MODEL_MIN_CLI[baseModelId(model)]
    if (!(installed && req && isModelUnsupportedByCli(model, installed))) return { model, source, unlaunchable: null }
    const candidate = i.launchableFallback()
    const fallback = isModelUnsupportedByCli(candidate, installed) ? null : candidate
    return { model: fallback ?? model, source, unlaunchable: { requested: model, minCli: req.minCli, installedCli: installed, fallback } }
  }
  if (i.override) return explicit(i.override, i.overrideSource ?? 'env:MARVEEN_WORKER_MODEL')
  if (i.customProviderModel) return { model: i.customProviderModel, source: 'custom-provider', unlaunchable: null }
  if (!i.defaultIsDistribution) return explicit(i.configuredDefault, 'env:DEFAULT_AGENT_MODEL')
  return { model: i.launchableDefault(), source: 'default', unlaunchable: null }
}

// WORKERMODELFAST1109: the fast session's own model. Order: the process env (a
// systemd `Environment=`), then the config value (.env / dashboard settings). With
// neither, null: the fast session walks the same chain as the slow one
// (resolveWorkerModel), so an install that does not set it behaves exactly as before.
// The config step is deliberate: as noted above, a MARVEEN_WORKER_MODEL line in .env
// is silently ignored, and that trap is not worth building a second time. The value
// becomes resolveWorkerModel's override, so the CLI launchability guard
// (WORKERMODEL1773) runs on the fast model too.
const WORKER_MODEL_FAST_OVERRIDE: string | null =
  process.env.MARVEEN_WORKER_MODEL_FAST || WORKER_MODEL_FAST || null

// How long to wait for a freshly launched worker to reach an idle prompt.
const WORKER_BOOT_TIMEOUT_MS = 90_000
// Poll cadence while waiting for the <reqid>.done sentinel.
const CAPTURE_POLL_MS = 1_500
// How often to re-check the pane while waiting for /clear to return an idle prompt.
const CLEAR_READY_POLL_MS = 400
// Total budget for that pane-state wait before failing open (delivery must go out).
const CLEAR_READY_BUDGET_MS = 8_000
// Settle before the FIRST readiness poll after Enter. Until the TUI actually reads
// the queued Enter, the pane still shows the pre-/clear idle prompt (the R1 review
// corner: both confirm captures can land in that stale window), so the first poll
// must not end before the old fixed 0.5s sleep would have -- delivery is never
// earlier than the pre-change code in any path, and strictly later in the corner.
const CLEAR_READY_SETTLE_MS = 500
// Channel plugins to force-disable in the worker's isolated settings.json.
const WORKER_DISABLED_PLUGINS = ['telegram', 'slack-channel']
// ~/.claude entries NOT symlinked into the isolated config dir:
//  - settings.json: we own it (enabledPlugins:{} override).
//  - CLAUDE.md: skipped so global user memory never tints one-shot gens (refinement #1).
// .claude.json is in this set for the same reason settings.json is: the worker
// OWNS it (ensureWorkerCwd writes it below, stamping projects[ctx.home] trusted).
// Symlinked, that write lands in the SHARED ~/.claude/.claude.json instead, and
// then every claude process on the host -- both workers, the channels session,
// each agent -- rewrites that one file wholesale from its own stale in-memory
// copy. Measured 2026-08-29: the slow worker's home read trusted, the FAST
// worker's home read hasTrustDialogAccepted:false, so every restart parked the
// fast session on the "Do you trust the files in this folder?" modal until a
// human answered it in the terminal. Nothing was wrong with the stamping code:
// its write was simply being overwritten through the alias.
const WORKER_CONFIG_SKIP = new Set(['settings.json', 'CLAUDE.md', '.claude.json', '.DS_Store', '.lock'])

// --- Per-session context ------------------------------------------------------
//
// Each interactive Claude Code session (slow + fast) has its own home dir and
// isolated CLAUDE_CONFIG_DIR so they never share a Telegram long-poll connection
// (the root cause of the 409 Conflicts; see the comment at the top of this file).
// All per-session mutable state (promise-chain mutex, stuck-alert timer) lives
// in WorkerCtx so tests can instantiate independent contexts.

export interface WorkerCtx {
  readonly session: string
  readonly home: string
  /** An explicit model for this session (fast vs slow), or null: then the shared
   *  chain decides (MARVEEN_WORKER_MODEL > custom provider > default). */
  readonly modelOverride: string | null
  /** The install setting naming this worker's OWN setup-token file, or null/'' =
   *  not set (the worker keeps the fleet token). See decideWorkerOauthToken. */
  readonly oauthTokenFile: string | null
  /** The install setting's name for this worker, for the refusal alert. */
  readonly oauthTokenSetting: string
  readonly configDir: string
  readonly scratchDir: string
  chain: Promise<unknown>
  lastStuckAlert: number
}

export function makeWorkerCtx(
  session: string,
  homeDir: string,
  modelOverride: string | null = null,
  oauthTokenFile: string | null = null,
  oauthTokenSetting: string = 'WORKER_OAUTH_TOKEN_FILE',
): WorkerCtx {
  return {
    session,
    home: homeDir,
    modelOverride,
    oauthTokenFile,
    oauthTokenSetting,
    configDir: join(homeDir, '.claude-config'),
    scratchDir: join(homeDir, 'scratch'),
    chain: Promise.resolve() as Promise<unknown>,
    lastStuckAlert: 0,
  }
}

/**
 * Default worker home for an agent id. Derived from MAIN_AGENT_ID exactly like
 * the session name (WORKERHOME1): a sandbox or renamed install booted with its
 * own MAIN_AGENT_ID must never resolve to -- and write into -- the default
 * install's live worker config dir (the 2026-07-28 same-host sandbox boot
 * seeded credentials into the live ~/.marveen-worker/.claude-config this way).
 * The default id 'marveen' keeps the historical .marveen-worker path, so
 * existing installs see no migration and their Keychain path-hash
 * (configDirKeychainService) is unchanged; any other id derives its own dir,
 * which hashes to its own Keychain service automatically.
 */
export function workerHomeFor(agentId: string, variant: 'slow' | 'fast'): string {
  return join(homedir(), `.${agentId}-worker${variant === 'fast' ? '-fast' : ''}`)
}

/**
 * WEB_ONLY=true marks a staging/preview instance that must not touch the live
 * fleet. The boot-time pre-start in web.ts is already gated, but the worker
 * also LAZY-starts from runViaWorker (scaffold generation, heartbeat, digest),
 * which is how a WEB_ONLY sandbox still created live tmux sessions and wrote
 * into worker config dirs (WORKERHOME1). Read at call time, so the gate
 * is unit-testable and follows env changes in tests.
 *
 * A second instance (a worktree checkout or a temp-dir clone) is refused too, by the same decision as the
 * background services in web.ts (#2419, Samu 64972): a dashboard action in its UI must not start a live worker
 * session or write the live worker's config dir either. MARVEEN_ALLOW_SECOND_INSTANCE_SERVICES=1 in the process
 * environment opts in, as it does for the services; WEB_ONLY=true always refuses.
 */
export function workerStartAllowed(
  env: NodeJS.ProcessEnv = process.env,
  where: { projectRoot?: string; isGitFile?: (root: string) => boolean; tmpDir?: string } = {},
): boolean {
  return shouldRunBackgroundServices({
    projectRoot: where.projectRoot ?? PROJECT_ROOT,
    webOnly: env['WEB_ONLY'] === 'true',
    allowSecondInstance: env[ALLOW_SECOND_INSTANCE_SERVICES_KEY] === '1',
    isGitFile: where.isGitFile,
    tmpDir: where.tmpDir ?? tmpdir(),
  }).run
}

/**
 * WORKERAUTOUPDATE1011: the worker launch line's auto-updater clause.
 *
 * Both workers used to launch WITHOUT DISABLE_AUTOUPDATER. channels.sh exports
 * it and also sets it in the tmux global env, but -g only reaches sessions
 * created AFTER it: after a reboot the dashboard's worker session is usually
 * what creates the tmux server, so both workers came up with a live updater
 * (measured 2026-10-11: two updater-enabled workers 14s before a native
 * 2.1.296 landed and the launcher symlink moved, while channels and every
 * sub-agent had the variable). So the clause is explicit, never inherited.
 *
 * Default: every worker is pinned. With WORKER_AUTOUPDATE on a native install,
 * the SLOW worker alone is the designated updater -- `unset`, not merely "no
 * export", because the tmux global env may still carry the variable.
 */
export function workerAutoUpdaterEnv(i: { role: 'slow' | 'fast'; optIn: boolean; nativeInstall: boolean }): string {
  return i.role === 'slow' && i.optIn && i.nativeInstall
    ? 'unset DISABLE_AUTOUPDATER; '
    : 'export DISABLE_AUTOUPDATER=1; '
}

/**
 * True when `bin` resolves into the native installer's versions dir
 * (~/.local/share/claude/versions/<v>). Mirrors claude_is_native in
 * channels.sh: on an npm-global install the in-process updater would race the
 * boot-time claude_ensure, so the opt-in is honoured on native installs only.
 */
export function isNativeClaudeBin(bin: string | null, home: string = homedir()): boolean {
  if (!bin) return false
  try {
    const root = realpathSync(join(home, '.local', 'share', 'claude', 'versions'))
    return realpathSync(bin).startsWith(root + '/')
  } catch {
    return false
  }
}

// Slow session: long-running tasks (analysis, reports, search). The original
// worker -- all existing callers default to this. Session name AND worker home
// key off MAIN_AGENT_ID (per #611 + WORKERHOME1) so notify.sh's
// "${MAIN_AGENT_ID}-worker" branch matches on renamed installs and a non-default
// id gets its own isolated home; default installs stay "marveen-worker" /
// ~/.marveen-worker (byte-identical to the historical fixed path).
const ctxSlow = makeWorkerCtx(
  process.env.MARVEEN_WORKER_SESSION || `${MAIN_AGENT_ID}-worker`,
  process.env.MARVEEN_WORKER_DIR || workerHomeFor(MAIN_AGENT_ID, 'slow'),
  null,
  WORKER_OAUTH_TOKEN_FILE,
)
// Fast session: short, conversational tasks (< 300 chars, no analysis keywords).
// Separate home + config dir eliminates any shared state with the slow session.
const ctxFast = makeWorkerCtx(
  process.env.MARVEEN_WORKER_SESSION_FAST || `${MAIN_AGENT_ID}-worker-fast`,
  process.env.MARVEEN_WORKER_DIR_FAST || workerHomeFor(MAIN_AGENT_ID, 'fast'),
  WORKER_MODEL_FAST_OVERRIDE,
  WORKER_OAUTH_TOKEN_FILE_FAST,
  'WORKER_OAUTH_TOKEN_FILE_FAST',
)

// WORKEROAUTHFILE: the worker's own setup-token decision (pure logic and the
// fail-closed rules live in agent-oauth-token-file.ts). Only the path and a
// fingerprint are ever logged, never the token value.
function workerOauthDecision(ctx: WorkerCtx): WorkerOauthTokenDecision {
  return decideWorkerOauthToken({
    configured: ctx.oauthTokenFile,
    usesCustomProvider: () => workerUsesCustomProvider(ctx),
    fleetTokenPath: FLEET_OAUTH_TOKEN_PATH,
    uid: typeof process.getuid === 'function' ? process.getuid() : null,
  })
}

/** Mirrors the launch's own custom-provider resolution: the main agent's custom provider rides along
 *  (ANTHROPIC_BASE_URL ...) unless an explicit worker model override is set. A resolution error means
 *  no custom env, exactly as in the launch. */
function workerUsesCustomProvider(ctx: WorkerCtx): boolean {
  if (ctx.modelOverride || WORKER_MODEL_OVERRIDE) return false
  try {
    return !!buildCustomProviderLaunchEnv(MAIN_AGENT_ID)
  } catch {
    return false
  }
}

/** One loud, specific refusal: log + a channel alert naming the reason and the path (never a token),
 *  rate-limited with the same cooldown as the stuck alert. The generic "stuck dialog" alert would
 *  hide the real cause. */
function refuseWorkerOwnToken(ctx: WorkerCtx, own: Extract<WorkerOauthTokenDecision, { kind: 'refused' }>): void {
  logger.error(
    { session: ctx.session, path: own.path, reason: own.reason, detail: own.detail },
    'WORKEROAUTHFILE: the worker setup-token setting is set but unusable; refusing to start the worker (it does NOT fall back to the fleet token)',
  )
  if (Date.now() - ctx.lastStuckAlert < WORKER_STUCK_ALERT_COOLDOWN_MS) return
  ctx.lastStuckAlert = Date.now()
  void notifyChannel(
    `⚠️ Marveen worker [${ctx.session}]: a saját setup-token beállítás (${ctx.oauthTokenSetting}) hibás, ezért a worker NEM indult el, és nem esik vissza a flotta-tokenre. Ok: ${own.reason}${own.path ? `, fájl: ${own.path}` : ''}. Javítsd a beállítást vagy a fájlt, vagy töröld a beállítást (akkor a flotta-token marad).`,
  ).catch(() => { /* notifyChannel logs internally */ })
}

/** The worker's file-based login must not coexist with its own setup-token: Claude Code prefers an
 *  on-disk credential over CLAUDE_CODE_OAUTH_TOKEN, so any plain file or link left in the config dir
 *  would silently win. */
function removeWorkerCredentialsFile(ctx: WorkerCtx): void {
  rmSync(join(ctx.configDir, '.credentials.json'), { force: true })
}

// --- Message priority routing -------------------------------------------------
//
// Short, conversational messages go to the fast session; anything that suggests
// a long-running analysis or search goes to the slow session. Exported so the
// routing logic is unit-testable without live sessions.

const SLOW_MESSAGE_KEYWORDS = /elemezd|keresd|összefoglaló|analyze|search|summary|report/i
const FAST_MESSAGE_MAX_LEN = 300

export function classifyPriority(message: string): 'fast' | 'slow' {
  if (message.length >= FAST_MESSAGE_MAX_LEN) return 'slow'
  if (SLOW_MESSAGE_KEYWORDS.test(message)) return 'slow'
  return 'fast'
}

// =============================================================================
// macOS auth precedence (discovered 2026-06-10 debugging the worker 401):
// when CLAUDE_CONFIG_DIR is a non-default path, Claude Code reads the OAuth
// token from a PATH-HASHED macOS Keychain service:
//     "Claude Code-credentials-<sha256(CLAUDE_CONFIG_DIR)[0:8]>"  (acct = $USER)
// and this Keychain entry takes PRECEDENCE over <CONFIG_DIR>/.credentials.json.
// The interactive worker wrote this entry on a prior login; its access token
// then expired, and Claude kept reading the STALE Keychain entry -- ignoring a
// freshly re-seeded .credentials.json -- which is the silent 401 from the bake.
//
// Fix: the file must be authoritative. We (1) re-seed .credentials.json from the
// host's default `Claude Code-credentials` Keychain entry (which the host's own
// interactive sessions keep fresh), and (2) DELETE the path-hashed Keychain
// entry so Claude falls back to the fresh file. Verified: with the path-hashed
// entry absent, the worker config dir authenticates from the file; a `-p` run
// does not recreate it. See [[claude-config-dir-isolation-auth]].
// =============================================================================

// Claude Code prints these in its own error chrome when auth is dead. Matched
// against the pane TAIL only (its status area), so unrelated task content
// deeper in scrollback that merely mentions "401" does not false-trip.
const WORKER_AUTH_FAILURE_RX =
  /Please run \/login|Not logged in|Invalid bearer token|Invalid authentication credentials|API Error:\s*401|OAuth (?:token|authentication) (?:has )?expired|Failed to authenticate/i

/**
 * The macOS Keychain service name Claude Code uses for a given CLAUDE_CONFIG_DIR.
 * sha256(configDir)[0:8] suffix -- reverse-engineered + verified 2026-06-10
 * against the live worker (sha256("/Users/marvin/.marveen-worker/.claude-config")
 * -> "1d2e1367"). Pure + exported so the locked test vector guards the algorithm.
 */
export function configDirKeychainService(configDir: string): string {
  const suffix = createHash('sha256').update(configDir).digest('hex').slice(0, 8)
  return `Claude Code-credentials-${suffix}`
}

function workerKeychainService(ctx: WorkerCtx): string {
  return configDirKeychainService(ctx.configDir)
}

/** Delete the worker's path-hashed Keychain entry so .credentials.json is the
 * authoritative source. No-op if absent. Never touches the host default entry. */
function clearWorkerKeychainEntry(ctx: WorkerCtx): void {
  try {
    execFileSync('/usr/bin/security',
      ['delete-generic-password', '-s', workerKeychainService(ctx), '-a', userInfo().username],
      { timeout: 3000, stdio: ['ignore', 'ignore', 'ignore'] })
  } catch { /* absent -> nothing to clear */ }
}

/**
 * Make the worker's file-based credentials authoritative + fresh:
 *  1. materialise the host's current login JSON as <CONFIG_DIR>/.credentials.json
 *     (the host keeps its `Claude Code-credentials` token fresh);
 *  2. delete the stale path-hashed Keychain entry that would otherwise shadow it.
 * Cheap (two `security` calls) so it is safe to run before every (re)boot. Off
 * macOS readClaudeCodeOauthJson returns null and the worker runs logged-out.
 * Returns true if a credential file was written.
 */
export function seedWorkerCredentials(ctx: WorkerCtx, own: WorkerOauthTokenDecision = workerOauthDecision(ctx)): boolean {
  if (process.platform === 'darwin') clearWorkerKeychainEntry(ctx)
  // WORKEROAUTHFILE: a worker with its own setup-token (or one whose own-token setting is refused) NEVER gets the host's
  // login copied in, and a plain .credentials.json left in its config dir is removed: the host's Keychain login
  // would otherwise be the worker's real auth while the log says "own setup-token".
  if (own.kind !== 'unset') {
    removeWorkerCredentialsFile(ctx)
    return false
  }
  // WORKERLOGOUTWARN1121: with a fleet setup-token the worker is launched with CLAUDE_CODE_OAUTH_TOKEN from it (see the
  // launch line), so a Keychain miss is not a logged-out worker: no warning then (seen on a standard user started
  // without a GUI session: the read failed and the warning fired although the worker had its token).
  const credentialsJson = readClaudeCodeOauthJson({ warnOnMiss: !hasFleetOauthToken() })
  if (!credentialsJson) return false
  if (!existsSync(ctx.configDir)) mkdirSync(ctx.configDir, { recursive: true })
  writeFileSync(join(ctx.configDir, '.credentials.json'), credentialsJson, { mode: 0o600 })
  return true
}

/** Scan the worker pane tail for Claude Code's auth-failure chrome. */
function workerPaneHasAuthFailure(ctx: WorkerCtx): boolean {
  const pane = capturePane(ctx.session)
  if (!pane) return false
  const tail = pane.split('\n').slice(-30).join('\n')
  return WORKER_AUTH_FAILURE_RX.test(tail)
}

// --- pure, unit-testable logic -------------------------------------------------

/**
 * Build the per-request prompt: the caller's prompt verbatim, plus a transport
 * directive telling the worker to Write its answer to a scratch file (capture
 * mechanism) instead of printing it. The directive is transport, NOT content --
 * the caller prompt remains the only *content* instruction.
 */
export function buildWorkerPrompt(callerPrompt: string, outPath: string, donePath: string): string {
  return [
    callerPrompt,
    '',
    '---',
    'OUTPUT INSTRUCTIONS (delivery mechanism, not part of the task):',
    `1. Write your COMPLETE response -- and nothing else, no commentary, no code fences around it unless the task itself asks -- to this exact file using the Write tool:`,
    `   ${outPath}`,
    `2. Then write the single word done to:`,
    `   ${donePath}`,
    'Do not print the response in the chat. Those two files are your only output.',
  ].join('\n')
}

/**
 * Coarse classification of a NOT-ready worker pane, used by the boot-time
 * self-heal. TS port of scripts/stuck-modal-guard.sh classify_pane (the
 * channels-session guard), tuned for the worker:
 *  - 'busy'/'idle': a live turn or a healthy prompt -- never self-heal these;
 *  - 'auth': the login/401 chrome -- handled by the existing auth recovery;
 *  - 'modal': confirm/option-list chrome without an idle footer (e.g. the CC
 *    2.1.202 fullscreen-renderer upsell, or whatever first-run dialog a future
 *    CC ships) -- the self-heal target;
 *  - 'empty': inconclusive (still booting);
 *  - 'unknown': text without any recognised marker -- also a self-heal target,
 *    because an unrecognised full-screen overlay hides the idle footer.
 */
export type WorkerPaneClass = 'idle' | 'busy' | 'auth' | 'modal' | 'empty' | 'unknown'

export function classifyWorkerPane(pane: string | null): WorkerPaneClass {
  if (pane == null || pane.trim() === '') return 'empty'
  const tail = pane.split('\n').slice(-30).join('\n')
  if (WORKER_AUTH_FAILURE_RX.test(tail)) return 'auth'
  const st = detectPaneState(pane)
  if (st === 'busy') return 'busy'
  if (st === 'idle' || st === 'typing') return 'idle'
  // Modal chrome: a numbered option list or a confirm footer. Matches the
  // fullscreen-upsell dialog captured live on 2026-07-08 and the Trust-folder /
  // onboarding dialog family.
  if (/Enter to confirm|Esc to cancel|❯\s*1\./.test(pane)) return 'modal'
  return 'unknown'
}

/** Pure decision: should the boot poll attempt a self-heal for this pane class? */
export function shouldSelfHeal(cls: WorkerPaneClass): boolean {
  return cls === 'modal' || cls === 'unknown'
}

export type PollDecision = 'ready' | 'timeout' | 'dead' | 'wait'

/**
 * Decide the next poll action from observable state. Pure so the
 * done/timeout/liveness policy is testable without a live session.
 *  - done sentinel present            -> 'ready'
 *  - past the deadline                -> 'timeout'
 *  - worker session vanished mid-run  -> 'dead' (fail-fast, don't wait out the
 *                                        full timeout; refinement #2)
 *  - otherwise                        -> 'wait'
 * `done` is checked FIRST so a request that completed in the same tick the
 * session died still returns its result.
 */
export function decidePoll(opts: {
  doneExists: boolean
  sessionAlive: boolean
  elapsedMs: number
  timeoutMs: number
}): PollDecision {
  if (opts.doneExists) return 'ready'
  if (opts.elapsedMs >= opts.timeoutMs) return 'timeout'
  if (!opts.sessionAlive) return 'dead'
  return 'wait'
}

// --- per-session mutex ---------------------------------------------------------

function withWorkerLockFor<T>(ctx: WorkerCtx, fn: () => Promise<T>): Promise<T> {
  const run = ctx.chain.then(fn, fn)
  // Keep the chain alive regardless of this call's outcome.
  ctx.chain = run.then(() => undefined, () => undefined)
  return run
}

// --- isolated worker cwd / config ---------------------------------------------

function lstatSyncSafe(p: string): ReturnType<typeof lstatSync> | null {
  try { return lstatSync(p) } catch { return null }
}

interface WorkerSettings { enabledPlugins?: Record<string, boolean>; [k: string]: unknown }

/** The fleet-freeze PreToolUse gate in the worker's own settings (KILLSWITCH1022), fail-closed: a missing or broken
 * gate file (exit 127/1), a signal or a timeout blocks the call instead of letting it through while the fleet is frozen. */
export const WORKER_FREEZE_GATE_CMD = failClosedGateRun(`bash "${join(PROJECT_ROOT, 'scripts', 'hooks', 'fleet-freeze-gate.sh')}"`, 'fleet-freeze-gate.sh', 15)

/**
 * KILLSWITCH1022: the worker runs tools too (--dangerously-skip-permissions),
 * and its cwd is outside the project, so the project .claude/settings.json never
 * reaches it. The fleet-freeze gate goes into its OWN settings, first in
 * PreToolUse: every other entry (and every other hook event) Claude Code may have
 * written is kept, and the gate entry is replaced, never duplicated.
 */
export function withFleetFreezeGate(settings: WorkerSettings): WorkerSettings {
  const hooks = (settings.hooks && typeof settings.hooks === 'object' && !Array.isArray(settings.hooks) ? settings.hooks : {}) as Record<string, unknown>
  const pre = (Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : []) as unknown[]
  const preToolUse = [
    { matcher: '*', hooks: [gateHookHandler(WORKER_FREEZE_GATE_CMD, 15)] },
    ...pre.filter((e) => !JSON.stringify(e).includes('fleet-freeze-gate.sh')),
  ]
  return { ...settings, hooks: { ...hooks, PreToolUse: preToolUse } }
}

// ENVRELAXGATE1104 (Samu 67818, Marveen 67806). Lives here, not in agent-scaffold.ts: these entries reach the two
// workers ONLY, never a sub-agent (sub-agents keep the email-send-gate's hard deny). The two workers (marveen-worker, marveen-worker-fast) run the main
// agent's runAgent prompts (heartbeat, daily digest, second review, schedule prompts) on untrusted text, with Bash and
// Write, in their own CLAUDE_CONFIG_DIR. The main agent's tracked project settings never reach them (their cwd is
// outside the install), so only the fleet-freeze gate ran there. This puts the outgoing-copy gate on them the way the
// main agent carries it, on Bash and the email tools. EMAIL_GATE_MATCHER already starts with `Bash|`, so ONE entry
// covers both (two entries would run the gate twice on every Bash call). The Telegram/Discord copy entries are left
// out: the worker has every channel plugin disabled. The command is absolute (the tracked file's $CLAUDE_PROJECT_DIR
// form would point into the worker's own home there). The send side is the sub-agents' hard email-send-gate (see
// withWorkerGates), not the main agent's approval gate.
export const WORKER_MAIL_GATE_MATCHER = EMAIL_GATE_MATCHER

function injectWorkerMailGate(existing: Record<string, unknown>, script: string): void {
  const hooks = (existing.hooks && typeof existing.hooks === 'object'
    ? existing.hooks
    : (existing.hooks = {})) as Record<string, unknown>
  const command = pythonHookCommand(join(PROJECT_ROOT, 'scripts', 'hooks', script))
  // Registration guard: a /tmp or missing path must never enter shared settings.
  if (isUnsafeHookCommand(command)) return
  const prev = Array.isArray(hooks.PreToolUse) ? (hooks.PreToolUse as unknown[]) : []
  hooks.PreToolUse = [
    // same dedupe discipline as injectTelegramCopyGate: only this script under this matcher is replaced
    ...prev.filter((e) => !(JSON.stringify(e).includes(script) && (e as { matcher?: unknown })?.matcher === WORKER_MAIL_GATE_MATCHER)),
    { matcher: WORKER_MAIL_GATE_MATCHER, hooks: [gateHookHandler(command)] },
  ]
}

export function injectWorkerCopyGate(existing: Record<string, unknown>): void {
  injectWorkerMailGate(existing, 'outgoing-copy-gate.py')
}

/**
 * ENVRELAXGATE1104 (Samu 67818, 67900): the worker's gates, written into its own settings on every boot. The
 * fleet-freeze gate stays FIRST; then the db-write-gate and the email-send-gate (both the sub-agents' own generators)
 * and the outgoing-copy gate on Bash and the email tools. The email-send-gate is the sub-agents' HARD one, not the
 * main agent's approval gate (Dani 67895, least privilege): a worker has no legitimate send, a send is always refused,
 * a draft is held to the recipient ledger, and no approval request would appear under the main agent's name. Every
 * other entry is kept, and none is duplicated.
 *
 * The worker's hook has CLAUDE_PROJECT_DIR = its own home (ctx.home, outside the install), so the db-write-gate takes
 * it for a sub-agent: its sub-agent list applies (the install .env, the gate-rule files, the shared ~/.claude
 * settings, its own config dir's settings). That is right: it works on untrusted text.
 */
export function withWorkerGates(settings: WorkerSettings): WorkerSettings {
  const out = withFleetFreezeGate(settings)
  injectDbWriteGate(out)
  injectEmailSendGate(out)
  injectWorkerCopyGate(out)
  // HOOKONFAILURE1203: every fail-closed gate in the worker's settings says onFailure "block", an entry an older
  // version wrote included (the injectors above write it themselves).
  markFailClosedHandlers(out)
  return out
}

type OauthPair = { accessToken?: unknown; refreshToken?: unknown; expiresAt?: unknown }

function readCredentialsJson(p: string): { whole: Record<string, unknown>; oauth: OauthPair | null } | null {
  try {
    const whole = JSON.parse(readFileSync(p, 'utf-8'))
    if (!whole || typeof whole !== 'object' || Array.isArray(whole)) return null
    const o = (whole as Record<string, unknown>).claudeAiOauth
    return { whole: whole as Record<string, unknown>, oauth: o && typeof o === 'object' ? (o as OauthPair) : null }
  } catch {
    return null
  }
}

/**
 * WORKERCREDPROMOTE: without a fleet token the worker's .credentials.json is a symlink to the shared
 * ~/.claude/.credentials.json. Claude Code writes a refreshed OAuth pair with a staging file and a rename,
 * so a worker's own (proactive) refresh replaces that symlink with a private file. The refresh token is
 * single-use: the private file then holds the only live pair and the shared login the spent one; the next
 * refresher on the shared root gets invalid_grant and Claude Code empties the shared login. Relinking by
 * deleting the private file threw the live pair away, and the install needed a new /login.
 *
 * Before the relink: when the worker's pair is newer than the shared one (a non-empty refresh token that
 * differs from the shared one, and a later expiresAt, or a shared login that is missing, unreadable or
 * already emptied), only its claudeAiOauth block is written into the shared login (every other key of the
 * shared file stays), via a 0600 staging file and a rename. Token values are never logged.
 * Returns what it did; it never throws.
 */
export function promoteWorkerCredentials(workerPath: string, sharedPath: string): 'promoted' | 'shared-kept' | 'skipped' {
  try {
    const w = readCredentialsJson(workerPath)
    const wo = w?.oauth
    if (!wo || typeof wo.refreshToken !== 'string' || wo.refreshToken === '') return 'skipped'
    const s = existsSync(sharedPath) ? readCredentialsJson(sharedPath) : null
    const so = s?.oauth
    const sharedDead = !so || typeof so.refreshToken !== 'string' || so.refreshToken === ''
    const wExp = typeof wo.expiresAt === 'number' ? wo.expiresAt : 0
    const sExp = so && typeof so.expiresAt === 'number' ? so.expiresAt : 0
    // An equal expiresAt keeps the shared login: without a later expiry there is no evidence the worker's pair is newer.
    if (!sharedDead && (so!.refreshToken === wo.refreshToken || wExp <= sExp)) return 'shared-kept'
    // A symlinked shared login (some hosts link ~/.claude/.credentials.json elsewhere) keeps its link: write its target.
    const target = existsSync(sharedPath) ? realpathSync(sharedPath) : sharedPath
    // Re-read right before the write: if the main session refreshed the shared login meanwhile, that pair is the live
    // one and stays (the read-modify-write window is then the few lines below, not the whole decision above).
    const s2 = existsSync(target) ? readCredentialsJson(target) : null
    if ((s2?.oauth?.refreshToken ?? null) !== (so?.refreshToken ?? null)) return 'shared-kept'
    const merged = { ...(s2?.whole ?? {}), claudeAiOauth: w!.whole.claudeAiOauth }
    const tmp = `${target}.tmp.${process.pid}.workerpromote`
    // A leftover staging file (a crash between write and rename) would keep its old mode: remove it, then create
    // exclusively, so the 0600 always applies.
    rmSync(tmp, { force: true })
    writeFileSync(tmp, JSON.stringify(merged), { mode: 0o600, flag: 'wx' })
    renameSync(tmp, target)
    logger.warn({ workerPath, sharedDead }, 'worker: promoted the worker-written OAuth pair into the shared login before relinking (WORKERCREDPROMOTE)')
    return 'promoted'
  } catch (err) {
    // the code only: a message could carry a fragment of the file it failed on
    logger.warn({ code: (err as NodeJS.ErrnoException | null)?.code ?? 'unknown' }, 'worker: could not promote the worker-written OAuth pair')
    return 'skipped'
  }
}

/**
 * Build (idempotently) the worker's isolated cwd + CLAUDE_CONFIG_DIR:
 *  - empty project .mcp.json (defense in depth);
 *  - config dir symlinks every ~/.claude entry EXCEPT settings.json + CLAUDE.md
 *    (so auth/transcripts/marketplaces stay shared, persona memory does not);
 *  - settings.json with every channel plugin disabled (no 409);
 *  - .credentials.json seeded from the host login (subscription auth);
 *  - .claude.json with projects[ctx.home] mirroring projects[PROJECT_ROOT],
 *    but with NO user-scope MCP server and only the allowlisted mail server
 *    of the project scope (buildWorkerClaudeJson, WORKERMCPSEND1104).
 * No CLAUDE.md is written here: the cwd is outside PROJECT_ROOT, so the worker
 * boots with a neutral context.
 */
export function ensureWorkerCwd(ctx: WorkerCtx = ctxSlow, own: WorkerOauthTokenDecision = workerOauthDecision(ctx)): void {
  if (!existsSync(ctx.home)) mkdirSync(ctx.home, { recursive: true })
  if (!existsSync(ctx.scratchDir)) mkdirSync(ctx.scratchDir, { recursive: true })

  const mcpPath = join(ctx.home, '.mcp.json')
  if (!existsSync(mcpPath)) writeMcpJsonFile(mcpPath, '{"mcpServers":{}}\n')

  if (!existsSync(ctx.configDir)) mkdirSync(ctx.configDir, { recursive: true })
  // WORKEROAUTHFILE: the decision is made ONCE per start and handed in (not re-derived from the file three times).
  // With an own token the config dir must hold no login file at all, whether or not ~/.claude exists.
  if (own.kind !== 'unset') removeWorkerCredentialsFile(ctx)

  const realClaude = join(homedir(), '.claude')
  if (existsSync(realClaude)) {
    // With a fleet setup-token present the worker authenticates from the
    // CLAUDE_CODE_OAUTH_TOKEN env injected at launch (env strictly overrides
    // the credentials file anyway); symlinking the shared rotating
    // ~/.claude/.credentials.json would re-join the worker to the very
    // cross-process refresh race the fleet token exists to avoid (the Linux
    // #537 failure family; 2026-07-15 bootcamp). Without a fleet token the
    // symlink stays -- it is then the worker's only auth source.
    const skipSharedCreds = hasFleetOauthToken() || own.kind === 'own'
    if (skipSharedCreds) {
      const credsLink = join(ctx.configDir, '.credentials.json')
      if (lstatSyncSafe(credsLink)?.isSymbolicLink()) rmSync(credsLink, { force: true })
    }
    for (const entry of readdirSync(realClaude)) {
      if (WORKER_CONFIG_SKIP.has(entry)) continue
      if (skipSharedCreds && entry === '.credentials.json') continue
      const linkPath = join(ctx.configDir, entry)
      const target = join(realClaude, entry)
      let needsLink = true
      const st = lstatSyncSafe(linkPath)
      if (st) {
        if (st.isSymbolicLink()) needsLink = false
        else {
          // WORKERCREDPROMOTE: a worker-written OAuth pair newer than the shared login goes into the shared login first.
          if (entry === '.credentials.json') promoteWorkerCredentials(linkPath, target)
          rmSync(linkPath, { recursive: true, force: true })
        }
      }
      if (needsLink) {
        try { symlinkSync(target, linkPath) }
        catch (err) { logger.warn({ err, target, linkPath }, 'worker: failed to symlink config entry') }
      }
    }
  }

  // settings.json: own it; force all channel plugins off (merge-preserve any
  // hook config Claude Code wrote in a prior run).
  const settingsPath = join(ctx.configDir, 'settings.json')
  let current: WorkerSettings = {}
  const sst = lstatSyncSafe(settingsPath)
  if (sst?.isSymbolicLink()) {
    rmSync(settingsPath, { force: true })
  } else if (existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(settingsPath, 'utf-8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) current = parsed as WorkerSettings
    } catch { /* rewrite */ }
  }
  const enabledPlugins: Record<string, boolean> = { ...(current.enabledPlugins ?? {}) }
  for (const p of WORKER_DISABLED_PLUGINS) enabledPlugins[p] = false
  // skipDangerousModePermissionPrompt: suppress the "Bypass Permissions mode"
  // first-run warning so the headless worker (launched with
  // --dangerously-skip-permissions) reaches its prompt without a blocking modal.
  // WORKERMCPSEND1104 part 2: the kept mail server's non-reading tools denied by name; disableAllHooks and env dropped.
  // The same kept server is the ONLY entry of the strict MCP config the worker is launched with.
  const keptMcp = existsSync(join(homedir(), '.claude.json')) ? workerMcpServers() : {}
  const mailServers = Object.keys(keptMcp)
  writeFileSync(workerMcpConfigPath(ctx), JSON.stringify({ mcpServers: keptMcp }, null, 2) + '\n', { mode: 0o600 })
  writeFileSync(settingsPath, JSON.stringify(withWorkerGates(withWorkerMailDeny({ ...current, enabledPlugins, skipDangerousModePermissionPrompt: true }, mailServers)), null, 2) + '\n')

  // Subscription auth: materialise the host login JSON as .credentials.json AND
  // clear the stale path-hashed Keychain entry that would shadow it (see the
  // macOS auth-precedence note at the top of this file).
  seedWorkerCredentials(ctx, own)

  // Inherit project-scoped MCP servers under the worker's own cwd key, AND
  // pre-accept the first-run dialogs so the headless interactive session never
  // parks on a modal (Trust folder / project onboarding). hasCompletedOnboarding
  // (global) suppresses the theme picker + login onboarding. We stamp the trust
  // flags on BOTH ctx.home and its realpath (macOS /var, symlinked $HOME
  // edge-cases) since Claude Code keys trust by the resolved workspace path.
  try {
    // Heal an install that already has the alias: the skip-set above only stops
    // NEW symlinks, so without this an existing worker dir keeps writing into
    // the shared file forever. Same guard settings.json has had all along.
    const workerClaudeJson = join(ctx.configDir, '.claude.json')
    if (lstatSyncSafe(workerClaudeJson)?.isSymbolicLink()) rmSync(workerClaudeJson, { force: true })
    const homeClaudeJson = join(homedir(), '.claude.json')
    const parsed: { projects?: Record<string, unknown>; hasCompletedOnboarding?: boolean; [k: string]: unknown } =
      existsSync(homeClaudeJson) ? JSON.parse(readFileSync(homeClaudeJson, 'utf-8')) : {}
    const keys = new Set<string>([ctx.home])
    try { keys.add(realpathSync(ctx.home)) } catch { /* dir may not resolve yet */ }
    const { droppedUser, droppedProject } = buildWorkerClaudeJson(parsed, PROJECT_ROOT, keys, tryResolveFromPath('npx'))
    if (droppedUser.length || droppedProject.length) {
      logger.info({ droppedUser, droppedProject }, 'worker: MCP servers left out of the worker config (only the allowlisted mail server stays)')
    }
    writeFileSync(join(ctx.configDir, '.claude.json'), JSON.stringify(parsed, null, 2) + '\n', { mode: 0o600 })
  } catch (err) {
    logger.warn({ err }, 'worker: failed to materialise .claude.json (worker may park on a first-run modal)')
  }
}

/**
 * Pre-accept Claude Code's global first-run chrome for the worker so a fresh
 * install's very first generation call never parks on a modal:
 *  - hasCompletedOnboarding: theme picker + login onboarding;
 *  - fullscreenUpsellSeenCount: the CC >=2.1.202 "Try the new fullscreen
 *    renderer?" upsell, which otherwise sits over the input box and the 90s
 *    boot poll times out. Stamped HIGH (never lowered) so the modal never
 *    renders. We deliberately do NOT opt INTO the fullscreen renderer: the
 *    worker's whole output pipeline is a tmux capture-pane scrape and the
 *    pane-state heuristics assume the classic renderer's layout.
 * Pure (mutates the parsed object only) so it is unit-testable; idempotent and
 * harmless on CC versions that do not know these keys.
 */
// WORKERMCPSEND1104: the MCP servers a worker may keep. The only worker prompt that uses MCP is the heartbeat, and it
// only READS mail (src/heartbeat.ts); no worker prompt uses any other server. A server stays only when its launch has
// EXACTLY this shape: `npx` (or the host's resolved npx path), then only -y/--yes flags, then one of these packages
// (an optional @version suffix allowed), and nothing after it (Dani's #2499 review: an "any argv word" match kept a
// `sh -c ...` or another package that merely named this one), a plain version or `latest` only after the @, and no
// env key or unknown config key (the #2499 delta). Every other server, and every non-stdio (url) server, drops out. Fail-closed: an install with another mail server loses mail in the heartbeat, visibly.
export const WORKER_MAIL_MCP_PACKAGES: readonly string[] = ['@gongrzhe/server-gmail-autoauth-mcp']

// What may follow `<package>@`: a plain semver version or the `latest` tag. Any other npm spec after the @ (an
// `npm:` alias, a URL, `file:`, `github:`) installs something else under the allowlisted name (Dani's #2499 delta).
const PLAIN_VERSION_RE = /^(?:[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?|latest)$/

/** Is this npx argument exactly an allowlisted package, bare or with a plain @version / @latest? */
function isAllowlistedPackageSpec(token: string): boolean {
  return WORKER_MAIL_MCP_PACKAGES.some((pkg) =>
    token === pkg || (token.startsWith(pkg + '@') && PLAIN_VERSION_RE.test(token.slice(pkg.length + 1))))
}

// The config keys a kept mail server may carry. An `env` with any key drops the entry: NODE_OPTIONS or
// npm_config_* change what npx runs, and the mail server needs none (measured on this install: an empty env).
const WORKER_MCP_CONFIG_KEYS = new Set(['type', 'command', 'args', 'env'])
function hasOnlyPlainConfig(c: Record<string, unknown>): boolean {
  if (!Object.keys(c).every((k) => WORKER_MCP_CONFIG_KEYS.has(k))) return false
  if (c.env === undefined) return true
  return !!c.env && typeof c.env === 'object' && !Array.isArray(c.env) && Object.keys(c.env as object).length === 0
}

const NPX_YES_FLAGS = new Set(['-y', '--yes'])

/** Is this launch exactly `npx [-y|--yes]... <allowlisted package>[@version]`? */
function isAllowlistedMailLaunch(command: string, args: unknown[], npxPath: string | null): boolean {
  if (command !== 'npx' && !(npxPath && command === npxPath)) return false
  if (!args.every((a) => typeof a === 'string')) return false
  const words = args as string[]
  let i = 0
  while (i < words.length && NPX_YES_FLAGS.has(words[i])) i++
  return i === words.length - 1 && isAllowlistedPackageSpec(words[i])
}

/**
 * Splits project MCP servers into the ones a worker keeps (the allowlisted mail server) and the dropped names.
 * npxPath: the host's resolved npx (an absolute path), accepted as the command besides the bare `npx`.
 */
export function filterWorkerMcpServers(servers: unknown, npxPath: string | null = null): { kept: Record<string, unknown>; dropped: string[] } {
  const kept: Record<string, unknown> = {}
  const dropped: string[] = []
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return { kept, dropped }
  for (const [name, cfg] of Object.entries(servers as Record<string, unknown>)) {
    const c = (cfg && typeof cfg === 'object' && !Array.isArray(cfg)) ? cfg as { type?: unknown; command?: unknown; args?: unknown; url?: unknown } : null
    const stdio = !!c && (c.type === undefined || c.type === 'stdio') && c.url === undefined && typeof c.command === 'string'
    const args = stdio ? (c!.args === undefined ? [] : c!.args) : null
    if (stdio && Array.isArray(args) && hasOnlyPlainConfig(c as Record<string, unknown>) && isAllowlistedMailLaunch(c!.command as string, args, npxPath)) kept[name] = cfg
    else dropped.push(name)
  }
  return { kept, dropped }
}

/**
 * The worker's .claude.json from the host's (parsed ~/.claude.json): the first-run chrome pre-accepted, the
 * user-scope MCP servers REMOVED (WORKERMCPSEND1104: they reached every worker), and projects[<worker home keys>]
 * mirroring projects[projectRoot] trusted, with only the allowlisted mail server kept. Pure; mutates `parsed`.
 * Returns the dropped server names (names only, for the log).
 */
export function buildWorkerClaudeJson(
  parsed: { projects?: Record<string, unknown>; mcpServers?: unknown; hasCompletedOnboarding?: boolean; [k: string]: unknown },
  projectRoot: string,
  homeKeys: Iterable<string>,
  npxPath: string | null = null,
): { droppedUser: string[]; droppedProject: string[] } {
  stampWorkerFirstRun(parsed)
  const droppedUser = (parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers))
    ? Object.keys(parsed.mcpServers as Record<string, unknown>)
    : []
  parsed.mcpServers = {}
  const projects: Record<string, unknown> = (parsed.projects && typeof parsed.projects === 'object') ? parsed.projects : {}
  const base = (projects[projectRoot] && typeof projects[projectRoot] === 'object')
    ? projects[projectRoot] as Record<string, unknown>
    : {}
  const { kept, dropped } = filterWorkerMcpServers(base.mcpServers, npxPath)
  const trusted = { ...base, mcpServers: kept, hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true, projectOnboardingSeenCount: 1 }
  for (const k of homeKeys) projects[k] = { ...trusted }
  parsed.projects = projects
  return { droppedUser, droppedProject: dropped }
}

// WORKERMCPSEND1104 part 2: the kept mail server's tools, classified. A worker may only READ mail (the heartbeat's
// search); every other tool of the server is denied by name in the worker's own settings. Deny binds in bypass mode,
// an allow cannot carve out of a deny, so a per-tool deny list is the documented form; a test pins the server's
// measured tool list against these two sets, and an unknown tool name fails it (fail-closed classification).
export const WORKER_MAIL_READ_TOOLS: readonly string[] = ['search_emails', 'read_email', 'list_email_labels', 'list_filters', 'get_filter']
export const WORKER_MAIL_DENIED_TOOLS: readonly string[] = [
  'send_email', 'draft_email', 'modify_email', 'batch_modify_emails', 'delete_email', 'batch_delete_emails',
  'create_label', 'update_label', 'delete_label', 'get_or_create_label',
  'create_filter', 'create_filter_from_template', 'delete_filter', 'download_attachment',
]

/** 'read' or 'deny' for a known mail-server tool; 'unknown' otherwise (a test fails on it). */
export function classifyWorkerMailTool(tool: string): 'read' | 'deny' | 'unknown' {
  if (WORKER_MAIL_READ_TOOLS.includes(tool)) return 'read'
  if (WORKER_MAIL_DENIED_TOOLS.includes(tool)) return 'deny'
  return 'unknown'
}

/** The server segment of an MCP tool name as Claude Code builds it: characters other than [A-Za-z0-9_-] become `_`. */
export function mcpServerSegment(server: string): string {
  return server.replace(/[^A-Za-z0-9_-]/g, '_')
}

// The keys a worker's settings.json must not carry: disableAllHooks switches its gates off, env rewrites the
// environment of the worker and of every MCP server it starts (NODE_OPTIONS, npm_config_*). The same two keys the
// agent scaffold drops on spawn (#2497); here ensureWorkerCwd drops them on every worker start.
export const WORKER_SETTINGS_STRIPPED_KEYS: readonly string[] = ['disableAllHooks', 'env']

/**
 * The worker settings with the stripped keys gone and permissions.deny carrying one entry per denied mail tool of each
 * kept mail server. Earlier entries of that shape are replaced, never duplicated; every other deny entry is kept.
 * Pure (returns a new object).
 */
export function withWorkerMailDeny(settings: WorkerSettings, mailServers: string[]): WorkerSettings {
  const out: WorkerSettings = { ...settings }
  for (const k of WORKER_SETTINGS_STRIPPED_KEYS) delete out[k]
  const perms = (out.permissions && typeof out.permissions === 'object' && !Array.isArray(out.permissions)
    ? { ...(out.permissions as Record<string, unknown>) }
    : {}) as Record<string, unknown>
  const isOurs = (e: unknown) => typeof e === 'string' && /^mcp__.+__(.+)$/.test(e) && WORKER_MAIL_DENIED_TOOLS.includes(e.replace(/^mcp__.+__/, ''))
  const prev = Array.isArray(perms.deny) ? (perms.deny as unknown[]).filter((e) => !isOurs(e)) : []
  const ours = mailServers.flatMap((srv) => WORKER_MAIL_DENIED_TOOLS.map((t) => `mcp__${mcpServerSegment(srv)}__${t}`))
  perms.deny = [...prev, ...ours]
  out.permissions = perms
  return out
}

/** The MCP servers a worker keeps (the allowlisted mail server), from the host's ~/.claude.json; none on any error. */
export function workerMcpServers(hostClaudeJson: string = join(homedir(), '.claude.json'), npxPath: string | null = tryResolveFromPath('npx')): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(hostClaudeJson, 'utf-8')) as { projects?: Record<string, { mcpServers?: unknown }> }
    return filterWorkerMcpServers(parsed.projects?.[PROJECT_ROOT]?.mcpServers, npxPath).kept
  } catch {
    return {}
  }
}

/** The names of the mail servers a worker keeps (none on any read error). */
export function workerMailServerNames(hostClaudeJson: string = join(homedir(), '.claude.json'), npxPath: string | null = tryResolveFromPath('npx')): string[] {
  return Object.keys(workerMcpServers(hostClaudeJson, npxPath))
}

/**
 * WORKERMCPSEND1104 part 2 (measured 2026-11-04, work/workermcpsend-docs.md): the worker starts with
 * --strict-mcp-config --mcp-config <this file>, which loads ONLY the servers in the file: no user-scope server, no
 * project .mcp.json, no ancestor .mcp.json. ensureWorkerCwd writes it on every start with the kept mail server alone.
 */
export function workerMcpConfigPath(ctx: { configDir: string }): string {
  return join(ctx.configDir, 'worker-mcp.json')
}

export function stampWorkerFirstRun(parsed: { hasCompletedOnboarding?: boolean; fullscreenUpsellSeenCount?: unknown; [k: string]: unknown }): void {
  parsed.hasCompletedOnboarding = true
  const seen = Number(parsed.fullscreenUpsellSeenCount)
  parsed.fullscreenUpsellSeenCount = Number.isFinite(seen) ? Math.max(99, seen) : 99
}

// --- session lifecycle ---------------------------------------------------------

function workerSessionExists(ctx: WorkerCtx): boolean {
  return sessionExistsOnHost(null, ctx.session)
}

function sleepMs(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms))
}

/**
 * Launch one interactive worker session if it is not already up. Subscription
 * login via the isolated CLAUDE_CONFIG_DIR; no --channels, bypassPermissions so
 * the Write-to-scratch capture works. Idempotent.
 */
export function startWorkerSessionFor(ctx: WorkerCtx): void {
  // Gate BEFORE any side effect: in WEB_ONLY staging neither the tmux session
  // nor the ensureWorkerCwd config-dir writes may happen (WORKERHOME1).
  if (!workerStartAllowed()) {
    logger.warn({ session: ctx.session }, 'agent-worker: WEB_ONLY or second instance -- refusing to start a worker session or write its config dir')
    return
  }
  if (workerSessionExists(ctx)) return
  // WORKEROAUTHFILE, fail-closed and BEFORE any side effect: a worker that was
  // given its own token file but cannot use it must not start, and must never
  // quietly run on the fleet token instead (that would spend the quota the
  // setting exists to protect). No token value is ever in this log line.
  const ownToken = workerOauthDecision(ctx)
  if (ownToken.kind === 'refused') {
    refuseWorkerOwnToken(ctx, ownToken)
    return
  }
  ensureWorkerCwd(ctx, ownToken)
  // Detached session; launch claude via a login shell so PATH + the config-dir
  // env are set. The model suffix ([1m]) is single-quoted so it is not globbed.
  // Fleet setup-token (when present) via $(cat) at launch so the secret never
  // lands in argv/`ps` -- same pattern as startAgentProcess. Keeps the worker
  // on the stable token instead of the shared rotating credentials file.
  // Launch claude by RESOLVED absolute path, not by bare name: `bash -lc` gets
  // the login-shell PATH, which on stock Debian/Ubuntu roots does NOT include
  // ~/.local/bin (the native installer's default target). The channels session
  // launcher already compensates; the bare `claude` here made the worker die
  // within seconds of every boot on such Linux installs (command not found,
  // measured on vps47 during the WORKERHOME1 cold-start probe: session created,
  // gone before the first 5s poll). tryResolveFromPath probes the known install
  // dirs; fall back to the bare name so an exotic layout keeps the old behavior.
  //
  // CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false (2026-06-29): without it the
  // worker's empty input box shows a DIM history-based ghost suggestion (e.g.
  // `❯ Try "refactor channel-monitor.ts"`). isSessionReadyForPrompt scrapes the
  // pane colourless via capture-pane, so PARKED_INPUT_RX matches the ghost and
  // detectPaneState returns 'typing' -- the worker reads "not ready" FOREVER and
  // every agent-create fails with "worker session not ready" (observed: agent-create
  // failed 4x after a cold start). Mirror the agent-process.ts launcher,
  // which already disables the suggestion for the same scrape-misread reason.
  // Resolve model and optional custom-provider env prefix.
  // Priority: MARVEEN_WORKER_MODEL override > main-agent custom provider > default.
  let customEnvPrefix = ''
  let customProviderModel: string | null = null
  if (!WORKER_MODEL_OVERRIDE) {
    try {
      const cpEnv = buildCustomProviderLaunchEnv(MAIN_AGENT_ID)
      if (cpEnv) {
        // Defense in depth (the decision above already refuses 'custom-provider'), placed before the key-approval
        // stamp below: never export an own token next to a custom-provider endpoint env.
        if (ownToken.kind === 'own' && !ctx.modelOverride) {
          refuseWorkerOwnToken(ctx, { kind: 'refused', path: ownToken.path, reason: 'custom-provider', detail: '' })
          return
        }
        customProviderModel = cpEnv.model
        customEnvPrefix = cpEnv.envPrefix
        if (cpEnv.customApiKeyForApproval) {
          stampCustomApiKeyApproval(join(ctx.configDir, '.claude.json'), cpEnv.customApiKeyForApproval)
        }
      }
    } catch (err) {
      logger.warn({ err }, 'agent-worker: could not resolve main-agent custom provider; falling back to default model')
    }
  }
  // WORKERMODELFAST1109: the fast session may carry its own model (MARVEEN_WORKER_MODEL_FAST).
  // It is an explicit Claude model like MARVEEN_WORKER_MODEL, so the main agent's
  // custom provider (model AND endpoint env) must not ride along with it.
  const override = ctx.modelOverride ?? WORKER_MODEL_OVERRIDE
  if (ctx.modelOverride) { customEnvPrefix = ''; customProviderModel = null }
  // DEFAULTCLIGUARD927 keeps guarding the shipped default inside; WORKERMODEL1773
  // flags an explicit value the measured CLI cannot run.
  const decision = resolveWorkerModel({
    override,
    overrideSource: ctx.modelOverride ? 'env:MARVEEN_WORKER_MODEL_FAST' : 'env:MARVEEN_WORKER_MODEL',
    customProviderModel,
    configuredDefault: DEFAULT_AGENT_MODEL,
    defaultIsDistribution: DEFAULT_AGENT_MODEL_IS_DISTRIBUTION,
    launchableDefault: () => launchableInstallDefaultSync('worker'),
    launchableFallback: () => launchableDistributionDefaultSync('worker'),
    installedCli: () => measureClaudeCliVersionSync().version,
  })
  const workerModel = decision.model
  if (decision.unlaunchable) {
    logger.warn(
      { session: ctx.session, model: decision.model, source: decision.source, ...decision.unlaunchable },
      decision.unlaunchable.fallback
        ? 'WORKERMODEL1773: the configured worker model is not launchable by the installed Claude Code CLI; this run falls back (the setting is unchanged)'
        : 'WORKERMODEL1773: the configured worker model is not launchable by the installed Claude Code CLI, and neither is the fallback; launching it anyway, every prompt will be refused (400 unrecognized_model)',
    )
    notifyWorkerModelFallback(decision, Date.now())
  }

  const claudeLaunchBin = tryResolveFromPath('claude') ?? 'claude'
  const autoUpdaterEnv = workerAutoUpdaterEnv({
    role: ctx === ctxSlow ? 'slow' : 'fast',
    optIn: WORKER_AUTOUPDATE,
    nativeInstall: isNativeClaudeBin(tryResolveFromPath('claude')),
  })
  if (WORKER_AUTOUPDATE && ctx === ctxSlow && autoUpdaterEnv.startsWith('export')) {
    logger.warn({ session: ctx.session }, 'WORKERAUTOUPDATE1011: WORKER_AUTOUPDATE is on but claude is not a native install; the slow worker stays pinned')
  }
  const oauthExport = ownToken.kind === 'own'
    ? workerOauthTokenExport(ownToken.path)
    : hasFleetOauthToken() ? `export CLAUDE_CODE_OAUTH_TOKEN="$(cat ${shArg(FLEET_OAUTH_TOKEN_PATH)})"; ` : ''
  // GCALAUTONOMY1219: the unset below: a worker is never the main session, also when the tmux server inherited
  // the main marker.
  const workerEffort = workerEffortLevel()
  const launch =
    oauthExport +
    `export CLAUDE_CONFIG_DIR=${shArg(ctx.configDir)}; ` +
    autoUpdaterEnv +
    `unset MARVEEN_MAIN_SESSION_ID; ` +
    `export CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false; ` +
    // CHANSPARE925: no Agent view (Left would background the worker into the daemon).
    `export CLAUDE_CODE_DISABLE_AGENT_VIEW=1; ` +
    // ROOTRESPAWN1001: IS_SANDBOX=1 on a root host (see root-sandbox-env.ts).
    `${ROOT_SANDBOX_ENV}; ` +
    // AGENT_EFFORT_LEVEL for the worker: only an explicit worker=<level> pair.
    (workerEffort ? `export CLAUDE_CODE_EFFORT_LEVEL=${shArg(workerEffort)}; ` : '') +
    customEnvPrefix +
    `cd ${shArg(ctx.home)} && ` +
    `${shArg(claudeLaunchBin)} --dangerously-skip-permissions --model ${shArg(workerModel)} ` +
    // WORKERMCPSEND1104 part 2: only the servers in the worker's own MCP config, nothing from any other source.
    `--strict-mcp-config --mcp-config ${shArg(workerMcpConfigPath(ctx))}`
  execFileSync(TMUX, ['new-session', '-d', '-s', ctx.session, '-c', ctx.home, 'bash', '-lc', launch], { timeout: 8000 })
  logger.info({ session: ctx.session, cwd: ctx.home }, 'agent-worker: launched interactive worker session')
  if (ownToken.kind === 'own') {
    logger.info(
      { session: ctx.session, path: ownToken.path, fingerprint: ownToken.fingerprint },
      'WORKEROAUTHFILE: worker launched with its own setup-token file',
    )
  }
  // APRO920 (c)(2): same rationale as startAgentProcess's model-resolved log --
  // which config-chain element supplied the --model value.
  logger.info(
    { session: ctx.session, model: workerModel, source: decision.source },
    'agent-worker: launch model resolved',
  )
  logWorkerClaudeVersion(ctx)
}

/**
 * The worker sessions the boot pre-start creates, and a liveness probe for
 * them. Exported for the liveness monitor (WORKERBOOT1): nothing watched these
 * sessions, so a death went unrecorded and the cause stayed unknowable.
 */
export function workerContexts(): WorkerCtx[] {
  return [ctxSlow, ctxFast]
}

export function isWorkerSessionAlive(session: string): boolean {
  return sessionExistsOnHost(null, session)
}

/**
 * Pre-start both worker sessions. Called at server startup to amortise boot
 * latency across first requests. Idempotent -- a running session is a no-op.
 */
export function startWorkerSession(): void {
  startWorkerSessionFor(ctxSlow)
  startWorkerSessionFor(ctxFast)
}

/**
 * Log the Claude Code version the worker will run and persist the last seen
 * value; a change since the previous boot gets a WARN so a CC upgrade (the
 * usual source of brand-new first-run chrome, like the 2.1.202 fullscreen
 * upsell) is visible in the log timeline instead of being reverse-engineered
 * from a stuck pane. Best effort: a probe failure never blocks the boot.
 */
function logWorkerClaudeVersion(ctx: WorkerCtx): void {
  try {
    const claudeBin = resolveFromPath('claude')
    const v = execFileSync(claudeBin, ['--version'], { encoding: 'utf-8', timeout: 10_000 }).trim()
    const stampPath = join(ctx.home, '.last-claude-version')
    const prev = existsSync(stampPath) ? readFileSync(stampPath, 'utf-8').trim() : null
    if (prev && prev !== v) {
      logger.warn({ prev, current: v }, 'agent-worker: Claude Code version changed since the last worker boot -- watch for new first-run chrome')
    } else {
      logger.info({ version: v }, 'agent-worker: claude version')
    }
    writeFileSync(stampPath, v + '\n')
  } catch (err) {
    logger.warn({ err }, 'agent-worker: claude version probe failed (continuing)')
  }
}

function shArg(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`
}

// Give a booting worker this long to reach an idle prompt on its own before
// the self-heal inspects the pane: normal boot chrome (MOTD, plugin load)
// resolves well within this window, so Escape is never fired into a healthy
// startup sequence.
const WORKER_SELF_HEAL_GRACE_MS = 20_000
// Bounded Escape presses against a parked dialog, with a ready-recheck between.
const WORKER_SELF_HEAL_MAX_ESCAPES = 3
// Operator alert at most once per hour per session, so a persistently broken
// worker does not spam the channel while still never failing silently.
const WORKER_STUCK_ALERT_COOLDOWN_MS = 60 * 60 * 1000

/**
 * One bounded self-heal pass for a worker parked on unexpected chrome:
 * Escape up to N times (rechecking between), then a full session restart if
 * the pane still is not healthy. Never touches a busy/idle/auth pane.
 * Returns true if it acted.
 */
function selfHealWorkerOnce(ctx: WorkerCtx): boolean {
  const cls = classifyWorkerPane(capturePane(ctx.session))
  if (!shouldSelfHeal(cls)) return false
  logger.warn({ cls, session: ctx.session }, 'agent-worker: pane parked on unexpected chrome -- bounded Escape self-heal')
  for (let i = 0; i < WORKER_SELF_HEAL_MAX_ESCAPES; i++) {
    try { execFileSync(TMUX, ['send-keys', '-t', exactTmuxTarget(ctx.session), 'Escape'], { timeout: 5000 }) } catch { break }
    try { execFileSync('/bin/sleep', ['0.5'], { timeout: 2000 }) } catch { /* best effort */ }
    const now = classifyWorkerPane(capturePane(ctx.session))
    if (now === 'idle' || now === 'busy') {
      logger.info({ escapes: i + 1, session: ctx.session }, 'agent-worker: self-heal cleared the parked chrome via Escape')
      return true
    }
  }
  logger.warn({ session: ctx.session }, 'agent-worker: Escape did not clear the parked chrome -- restarting the worker session')
  restartWorkerSession(ctx)
  return true
}

// WORKERMODEL1773 part 2: one operator signal per configured model and CLI
// version per day. Every worker (re)start resolves the model again, and a
// restart loop must not turn into a message loop; a CLI upgrade or a changed
// setting is a new key and is announced at once.
export const WORKER_MODEL_FALLBACK_NOTIFY_WINDOW_MS = 24 * 60 * 60 * 1000
const workerModelFallbackNotified = new Map<string, number>()

/** Pure: should this decision be announced now? Records the announcement when it says yes. */
export function shouldNotifyWorkerModelFallback(
  sent: Map<string, number>,
  key: string,
  nowMs: number,
  windowMs: number = WORKER_MODEL_FALLBACK_NOTIFY_WINDOW_MS,
): boolean {
  const last = sent.get(key)
  if (last !== undefined && nowMs - last < windowMs) return false
  sent.set(key, nowMs)
  return true
}

/** Pure: the rate-limit key -- the configured model AND the CLI version, so an upgrade announces again. */
export function workerModelFallbackKey(d: WorkerModelDecision): string {
  const u = d.unlaunchable!
  return `${u.requested}|${u.installedCli}`
}

/** Pure: the operator text for an unlaunchable configured worker model. */
export function workerModelFallbackText(d: WorkerModelDecision): string {
  const u = d.unlaunchable!
  const head = `⚠️ Marveen worker: a beállított worker-modellt (${u.requested}, forrás: ${d.source}) a telepített Claude Code ${u.installedCli} nem tudja elindítani (legalább ${u.minCli} kell).`
  return u.fallback
    ? `${head} Ez a futás helyette ezzel indult: ${u.fallback}. A beállítást nem írtuk át; Claude Code-frissítés után a beállított modell magától visszajön.`
    : `${head} A tartalék modell sem indítható ezen a verzión, ezért a beállított modellel indult: minden kérés hibát fog adni. Frissítsd a Claude Code-ot, vagy állíts be indítható modellt.`
}

function notifyWorkerModelFallback(d: WorkerModelDecision, nowMs: number): void {
  const u = d.unlaunchable
  if (!u) return
  if (!shouldNotifyWorkerModelFallback(workerModelFallbackNotified, workerModelFallbackKey(d), nowMs)) return
  void notifyChannel(workerModelFallbackText(d)).catch(() => { /* notifyChannel logs internally */ })
}

/** Test hook: forget which fallbacks were already announced. */
export function resetWorkerModelFallbackNotices(): void { workerModelFallbackNotified.clear() }

/** Loud, rate-limited operator signal: the worker never became ready. */
function alertWorkerStuck(ctx: WorkerCtx, paneTail: string): void {
  logger.error({ paneTail, session: ctx.session }, 'agent-worker: worker never became ready (agent-gen / capability-summary / heartbeat / digest consumers will fail)')
  if (Date.now() - ctx.lastStuckAlert < WORKER_STUCK_ALERT_COOLDOWN_MS) return
  ctx.lastStuckAlert = Date.now()
  void notifyChannel(
    `⚠️ Marveen worker [${ctx.session}]: a háttér-worker session nem áll készen (beragadt dialógus vagy ismeretlen képernyő). Önjavítás lefutott (Escape + restart), de a készenlét nem állt helyre. Érintett: ágens-generálás, capability-összefoglaló, heartbeat, digest. Nézz rá: tmux attach -t ${ctx.session}`,
  ).catch(() => { /* notifyChannel logs internally */ })
}

const OWN_TOKEN_EXIT_GRACE_MS = 4000

export async function ensureWorkerReady(ctx: WorkerCtx, until = Infinity): Promise<boolean> {
  // Fail fast in WEB_ONLY: without this the 90s readiness poll would spin on a
  // session that the gated start never created, then alertWorkerStuck would
  // notifyChannel the LIVE channel from a staging instance.
  if (!workerStartAllowed()) {
    logger.warn({ session: ctx.session }, 'agent-worker: WEB_ONLY or second instance -- worker disabled, failing the request fast')
    return false
  }
  // WORKEROAUTHFILE: a refused own-token setting fails the request fast and loudly. Without this the 90 s
  // readiness poll would spin on a session that was never created, run the self-heal, and then send the
  // generic "stuck dialog" alert that hides the real cause.
  const ownCheck = workerOauthDecision(ctx)
  if (ownCheck.kind === 'refused') {
    refuseWorkerOwnToken(ctx, ownCheck)
    return false
  }
  startWorkerSessionFor(ctx)
  const start = Date.now()
  const deadline = Math.min(start + WORKER_BOOT_TIMEOUT_MS, until)
  let healed = false
  while (Date.now() < deadline) {
    if (await isSessionReadyForPrompt(ctx.session)) return true
    // WORKEROAUTHFILE: the launch shell re-checks the token file and exits when it is unreadable, empty or not a
    // setup-token (the file changed after the JS check). The session is then gone within a moment: say so
    // at once instead of waiting out the boot timeout and sending the generic stuck-dialog alert.
    if (ownCheck.kind === 'own' && Date.now() - start > OWN_TOKEN_EXIT_GRACE_MS && !workerSessionExists(ctx)) {
      logger.error({ session: ctx.session, path: ownCheck.path }, 'WORKEROAUTHFILE: the worker launch shell exited at once (the own token file changed or became unusable after the check); no fallback')
      if (Date.now() - ctx.lastStuckAlert >= WORKER_STUCK_ALERT_COOLDOWN_MS) {
        ctx.lastStuckAlert = Date.now()
        void notifyChannel(
          `⚠️ Marveen worker [${ctx.session}]: a worker azonnal kilépett az indításkor: a saját setup-token fájl (${ctx.oauthTokenSetting}: ${ownCheck.path}) az ellenőrzés után olvashatatlanná, üressé vagy hibássá vált. A worker nem indult el, és nem esik vissza a flotta-tokenre.`,
        ).catch(() => { /* notifyChannel logs internally */ })
      }
      return false
    }
    if (!healed && Date.now() - start > WORKER_SELF_HEAL_GRACE_MS) {
      healed = true
      try { selfHealWorkerOnce(ctx) } catch (err) { logger.warn({ err }, 'agent-worker: self-heal pass failed') }
    }
    await sleepMs(2000)
  }
  // Cut short by the caller's own limit: the session may still be starting, so it is not reported as stuck.
  if (deadline === until) return false
  const pane = capturePane(ctx.session)
  alertWorkerStuck(ctx, (pane ?? '').split('\n').slice(-12).join('\n'))
  return false
}

function restartWorkerSession(ctx: WorkerCtx): void {
  // Defense-in-depth (WORKERHOME1): every WEB_ONLY-reachable path is already
  // gated upstream, but a restart here would kill-session a LIVE worker from a
  // staging instance -- never do that.
  if (!workerStartAllowed()) {
    logger.warn({ session: ctx.session }, 'agent-worker: WEB_ONLY or second instance -- refusing to restart (kill) a worker session')
    return
  }
  // TMUXWINDOWATTR920: stderr piped; "not running" is the expected case here,
  // so it is logged at debug with the site instead of copied onto stderr.
  try { execFileSync(TMUX, ['kill-session', '-t', exactTmuxTarget(ctx.session)], { timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }) } catch (err) { logger.debug({ site: 'agent-worker.restart', session: ctx.session, tmux: tmuxStderr(err) }, 'tmux kill-session: not running') }
  try { startWorkerSessionFor(ctx) } catch (err) { logger.warn({ err, session: ctx.session }, 'agent-worker: restart failed') }
}

// Reset context between requests so unrelated one-shots never share/grow context.
async function clearWorkerContext(ctx: WorkerCtx): Promise<void> {
  try {
    execFileSync(TMUX, ['send-keys', '-t', exactTmuxTarget(ctx.session), '-l', '/clear'], { timeout: 5000 })
    execFileSync('/bin/sleep', ['0.2'], { timeout: 2000 })
    execFileSync(TMUX, ['send-keys', '-t', exactTmuxTarget(ctx.session), 'Enter'], { timeout: 5000 })
    // Typed-ahead floor (R1 review corner): see CLEAR_READY_SETTLE_MS. The pane can
    // still show the pre-/clear idle prompt until the TUI reads the Enter, so the
    // first readiness poll runs only after the old fixed-sleep floor has passed.
    // Async on purpose: these waits are up to the 8s budget long, and a synchronous
    // /bin/sleep here would block the dashboard event loop (42b085b3).
    await sleepMs(CLEAR_READY_SETTLE_MS)
    // Loaded TUIs can take ~3.5s to process /clear (0038ce9c), so poll the pane
    // state instead of sleeping a fixed time. Fail open past the budget: a dispatch
    // must deliver, the request is never dropped here (the exhaustion is logged).
    const clearDeadline = Date.now() + CLEAR_READY_BUDGET_MS
    let clearReady = false
    while (Date.now() < clearDeadline) {
      if (await isSessionReadyForPrompt(ctx.session)) { clearReady = true; break }
      await sleepMs(CLEAR_READY_POLL_MS)
    }
    if (!clearReady) {
      logger.warn({ session: ctx.session }, 'agent-worker: /clear did not return an idle prompt within budget (continuing)')
    }
  } catch (err) {
    logger.warn({ err }, 'agent-worker: /clear failed (continuing)')
  }
}

let reqCounter = 0
function nextReqId(): string {
  reqCounter = (reqCounter + 1) % 1_000_000
  return `${Date.now().toString(36)}-${reqCounter}`
}

// Outcome of one worker attempt. 'auth' is split out from 'fail' so the caller
// can recover (reseed + restart) once, then signal an SDK fallback.
type AttemptResult =
  | { kind: 'ok'; text: string | null; error?: string }
  | { kind: 'auth' }
  | { kind: 'fail'; error: string }

async function runWorkerAttempt(ctx: WorkerCtx, message: string, requestTimeoutMs: number, until: number): Promise<AttemptResult> {
  const ready = await ensureWorkerReady(ctx, until)
  if (!ready) {
    // A non-ready worker can be a dead auth (the session boots, prints the
    // login/401 chrome, never reaches an idle prompt) -- distinguish it.
    if (workerPaneHasAuthFailure(ctx)) return { kind: 'auth' }
    logger.warn({ session: ctx.session }, 'agent-worker: worker not ready, failing request (text=null)')
    return { kind: 'fail', error: 'worker session not ready' }
  }

  const reqId = nextReqId()
  const outPath = join(ctx.scratchDir, `${reqId}.out`)
  const donePath = join(ctx.scratchDir, `${reqId}.done`)
  // The whole request closes on the .done sentinel appearing in scratchDir; if
  // that dir is missing (worker home wiped while the tmux session stayed up),
  // the worker cannot ever write it and the request is silently lost to a
  // timeout. Idempotent no-op when the dir is already there.
  try { mkdirSync(ctx.scratchDir, { recursive: true }) } catch { /* best effort */ }
  for (const p of [outPath, donePath]) { try { rmSync(p, { force: true }) } catch { /* none */ } }

  // PANEWRITERS805: /clear + prompt-send is ONE atomic delivery. Unlocked, the
  // /clear could eat another writer's in-flight text, and a writer slipping in
  // between the clear and our send would land its text into the freshly
  // cleared context ahead of ours. Deliver mode (not recover): a dispatch must
  // deliver; on a wedged holder we fail open past the budget, logged.
  const sendRes = await withSessionSendLock(ctx.session, null, 'deliver', async () => {
    await clearWorkerContext(ctx)
    await sendPromptToSession(ctx.session, buildWorkerPrompt(message, outPath, donePath), null, { lockMode: 'held' })
  })
  if (sendRes.failedOpen) {
    logger.warn({ session: ctx.session, reqId }, 'agent-worker: dispatch ran without the send lane (fail-open past wait budget)')
  }

  const start = Date.now()
  const timeoutMs = Math.min(requestTimeoutMs, Math.max(0, until - start))
  try {
    while (true) {
      await sleepMs(CAPTURE_POLL_MS)
      const decision = decidePoll({
        doneExists: existsSync(donePath),
        sessionAlive: workerSessionExists(ctx),
        elapsedMs: Date.now() - start,
        timeoutMs,
      })
      if (decision === 'ready') {
        const text = existsSync(outPath) ? readFileSync(outPath, 'utf-8') : null
        return { kind: 'ok', text: text && text.trim() ? text : null, error: text && text.trim() ? undefined : 'worker produced empty output' }
      }
      // Not done yet: catch a mid-flight auth failure (the access token can
      // expire while the session is up) BEFORE burning the full timeout.
      if (workerPaneHasAuthFailure(ctx)) {
        logger.warn({ reqId, session: ctx.session }, 'agent-worker: auth failure detected mid-request')
        return { kind: 'auth' }
      }
      if (decision === 'timeout') {
        // The session still holds the request, running or never submitted: the next one's /clear would be typed
        // behind it and send it late.
        logger.warn({ reqId, timeoutMs, session: ctx.session }, 'agent-worker: request timed out, restarting the session')
        restartWorkerSession(ctx)
        return { kind: 'fail', error: `worker timeout after ${Math.round(timeoutMs / 1000)}s` }
      }
      if (decision === 'dead') {
        logger.warn({ reqId, session: ctx.session }, 'agent-worker: session died mid-request, restarting (fail-fast)')
        restartWorkerSession(ctx)
        return { kind: 'fail', error: 'worker session died mid-request' }
      }
    }
  } finally {
    for (const p of [outPath, donePath]) { try { rmSync(p, { force: true }) } catch { /* best effort */ } }
  }
}

/**
 * What runViaWorker returns when the worker's auth failed for good. A worker with its own setup-token (or a
 * refused own-token setting) must NOT fall through to the SDK path (API billing, the host's auth): no authFailed,
 * so runAgent returns the error instead of silently using other credentials. Otherwise the old behaviour.
 */
export function workerAuthFailureResult(
  own: WorkerOauthTokenDecision,
  afterRecovery: boolean,
): { text: null; error: string; authFailed?: boolean } {
  if (own.kind !== 'unset') {
    logger.error({ afterRecovery }, 'agent-worker: auth failure with the worker own setup-token -> NO SDK fallback (error returned)')
    return { text: null, error: 'worker auth failed (401/login)' + (afterRecovery ? ' after recovery' : '') + '; own setup-token, no SDK fallback' }
  }
  if (afterRecovery) {
    logger.error('agent-worker: auth failure persists after recovery -> signalling SDK fallback (authFailed)')
    return { text: null, error: 'worker auth failed (401/login) after recovery', authFailed: true }
  }
  return { text: null, error: 'worker auth failed', authFailed: true }
}

/**
 * Run one prompt through the interactive worker and return its text output.
 * Routes to the fast or slow session based on message length + keyword heuristic
 * (overridable via the `priority` parameter). Serialized within each session via
 * its own mutex so slow and fast tasks never block each other. Returns
 * text=null + error on timeout, a mid-flight worker death (fail-fast + restart),
 * or a non-ready worker.
 *
 * Auth self-healing: on an auth failure (stale path-hashed Keychain token /
 * expired login) the worker re-seeds its credentials, clears the shadowing
 * Keychain entry, restarts, and retries ONCE. If it still fails, it returns
 * authFailed=true so runAgent can fall back to the SDK backend for this call
 * rather than dying silently (the 2026-06-10 bake failure mode).
 *
 * `holdMs` limits how long the request may keep its place once its turn has come, start-up wait and retry included, for
 * a caller that must not hold up the requests behind it. Without it `timeoutMs` applies to each try, as before.
 */
export async function runViaWorker(
  message: string,
  timeoutMs: number,
  priority?: 'fast' | 'slow',
  holdMs = Infinity,
): Promise<{ text: string | null; error?: string; authFailed?: boolean }> {
  const p = priority ?? classifyPriority(message)
  const ctx = p === 'fast' ? ctxFast : ctxSlow
  return withWorkerLockFor(ctx, async () => {
    const until = Date.now() + holdMs
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await runWorkerAttempt(ctx, message, timeoutMs, until)
      if (r.kind === 'ok') return { text: r.text, error: r.error }
      if (r.kind === 'fail') {
        // A momentary not-ready is TRANSIENT, not terminal: the boot-time
        // self-heal (or a plain restart here) usually brings the worker back,
        // and every consumer (agent-gen, capability-summary, heartbeat,
        // digest) reaches this single choke point -- so one central retry
        // fixes them all. Mirrors the auth-recovery retry-once shape above.
        if (r.error === 'worker session not ready' && attempt === 0) {
          logger.warn({ session: ctx.session }, 'agent-worker: worker not ready -- restarting once and retrying the request')
          restartWorkerSession(ctx)
          continue
        }
        return { text: null, error: r.error }
      }
      // r.kind === 'auth'
      if (attempt === 0) {
        logger.warn({ session: ctx.session }, 'agent-worker: auth failure -> recovering (reseed creds + clear keychain + restart)')
        seedWorkerCredentials(ctx)
        restartWorkerSession(ctx)
        continue
      }
      return workerAuthFailureResult(workerOauthDecision(ctx), true)
    }
    return workerAuthFailureResult(workerOauthDecision(ctx), false)
  })
}

/**
 * How long a runBesideWorker request may keep its place in the fast queue, retry included. Short requests wait behind it
 * there, and it takes well under a minute when it works (16 s measured for a SOUL.md).
 */
export const BESIDE_LIMIT_MS = 3 * 60_000

/**
 * Whether the fast session is set up to write what the slow one would: no model of its own is configured (a smaller one
 * is meant for short, conversational tasks), and the same account is configured. This compares the settings, not the
 * running sessions. Everything else about the two is the same.
 */
export function sessionsWriteAlike(slow: WorkerCtx, fast: WorkerCtx): boolean {
  return fast.modelOverride === null && (fast.oauthTokenFile || null) === (slow.oauthTokenFile || null)
}

/**
 * runViaWorker for a request that goes out together with another one the slow session is already given: this one runs in
 * the fast session, at the same time, instead of waiting for the first to finish. Only when the two sessions write
 * alike; otherwise the slow session does both, in turn. When the fast session gives nothing back (not ready, died, lost
 * its login, or BESIDE_LIMIT_MS is used up) the slow one does it in the time that is left, so a broken second session
 * costs time, not the text.
 */
export async function runBesideWorker(
  message: string,
  timeoutMs: number,
  run: typeof runViaWorker = runViaWorker,
  [slow, fast]: WorkerCtx[] = workerContexts(),
): ReturnType<typeof runViaWorker> {
  if (!sessionsWriteAlike(slow, fast)) return run(message, timeoutMs, 'slow')
  const start = Date.now()
  const result = await run(message, timeoutMs, 'fast', BESIDE_LIMIT_MS)
  const left = timeoutMs - (Date.now() - start)
  if (result.text || left <= 0) return result
  logger.warn({ session: fast.session, error: result.error }, 'agent-worker: the fast session gave no text, the slow one takes the request')
  return run(message, left, 'slow')
}
