import { assertPlainRelayAgentFiles, CHANNEL_TOKEN_UNSET, codexHomeLoggedIn, codexLaunchFilePath, codexLoginMissingError, codexRelayDir } from './agent-engine.js'
import { CODEX_WEB_SEARCH_MACOS_ONLY, codexBinForLaunch, codexWebSearchOnThisSystem } from './codex-cli.js'
import { closeSearchMark, engineBoundaryPendingError, searchMarkToClose } from './agent-engine-boundary.js'
import { existsSync, readFileSync, mkdirSync, writeFileSync, readdirSync, lstatSync, symlinkSync, rmSync, realpathSync, renameSync, statSync, chmodSync, mkdtempSync, unlinkSync, readlinkSync, openSync, fstatSync, readSync, closeSync, fchmodSync, constants, constants as fsConstants } from 'node:fs'
import { encodeClaudeProjectDir, latestSession, projectDirHasSession } from '../claude-project-dir.js'
import { join, dirname, resolve } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { brokerExecFile, brokerExecFileSync, isReadOnlyTmuxChain, spawnBrokerActive } from './spawn-broker.js'
import { randomBytes } from 'node:crypto'
import { AGENT_LOCAL_BASE_URL } from '../config.js'
import { makeLazyBinResolver } from '../platform.js'
import { logger } from '../logger.js'
import { lastAgentMessageId } from '../db.js'
import {
  paneLooksIdle,
  paneStateConsideringCodexGhost,
  decideSubmitFollowup,
  shouldClearTruncatedPreamble,
  detectsPastePlaceholder,
  pastePlaceholderLocation,
  inputBoxText,
  detectPaneState,
  parkedInputText,
  parkedInputRowCount,
  parkedClearSequence,
  stripGhostSuggestion,
  stripSessionTitleBanner,
  stripAllAnsi,
  paneShowsContextSaturation,
  paneShowsContextSaturationHardError,
  idleConsideringDimGhost,
  detectsFirstRunGate,
  detectsModelConsentDialog,
  detectsFeedbackDraftModal,
  detectsFeedbackOptOutPrompt,
  feedbackDraftDismissPlan,
  firstRunAcceptKeys,
  stuckInputSignature,
  mcpTrustAcceptKeys,
  devChannelsAcceptKeys,
  externalImportsAcceptKeys,
  externalImportRowsInPane,
  externalImportsApproved,
  detectsBlockingMenu,
  typedTailEchoed,
  TYPED_ECHO_TAIL_CHARS,
  detectsHeldPeerMessage,
  type FirstRunGateKind,
} from '../pane-state.js'
import { scheduleRecoveryBrief, cancelRecoveryBrief } from './restart-recovery-brief.js'
import { requeueAbandonedAndNotify } from './requeue-notice.js'
import { beginRestart, endRestart } from './restart-lock.js'
import { cancelRestartWake, scheduleRestartWake, type RestartWakeRequest } from './restart-wake.js'
import { startGromzoCodexBridge, stopGromzoCodexBridge } from './gromzo-codex-bridge.js'
import { codexTelegramChannel, pickAgentProvider } from './codex-telegram-channel.js'
import { startTelegramCodexBridge, stopTelegramCodexBridge } from './telegram-codex-bridge.js'
import { readAgentEngineConfig, readAgentEngineConfigSafe, validateAgentEngineConfig, engineValidationInput, agentDir, listAgentNames, readAgentModel, resolveAgentModelDetailed, readAgentClaudeConfigDir, readAgentClaudePlan, readAgentChannelProvider, agentConfigCarriesSenderRoleGate, readAgentAuthMode, readAgentDisplayName, readAgentRemoteConfig, readAgentRemoteHost, readAgentRunAsUser, readAgentMemoryIsolation, readAgentCodeMode, readAgentSkillOverrides, readAgentExtraPlugins, readAgentCodeModeLaunched, writeAgentCodeModeLaunched, readAgentProjectsRootLaunched, writeAgentProjectsRootLaunched, readAgentStateObserver, readAgentConnectorsHuToken, readAgentWorksourceChannel, readAgentCustomProvider, readAgentCustomProviderContextTokens, readAgentExtraChannels, readAgentGromzo, readAgentSenderRoleGatePolicy, readFileOr, readJsonObjectForWrite, readAgentSecurityProfile, readAgentApprovedExternalImports } from './agent-config.js'
import { buildExtraChannelLaunch, enableExtraPlugins, gromzoTokenFile, mxdAgentSockUsable } from './agent-extra-channels.js'
import { filterMainGromzoIds, mainGromzoPrimaryReady, MAIN_GROMZO_PLUGIN_ID } from './main-gromzo-launch.js'
import { ensureGromzoMarketplace } from './gromzo-marketplace.js'
import { probeExtraPluginsInTree, combineLiveness } from './extra-channel-liveness.js'
import { loadCustomProvider, type CustomProviderDef } from './custom-providers.js'
import { decideOwnOauthToken, ownOauthTokenExport, ownOauthLaunchVerdict, resolveOauthTokenFileSetting } from './agent-oauth-token-file.js'
import { routerAvailable, routerAuthPresent, subAgentClaudeAuthMissing, HOSTINGER_ROUTER_PROVIDER_ID, HOSTINGER_ROUTER_DEFAULT_MODEL } from './hostinger-router.js'
import { inheritedAuthUnset } from './inherited-auth-unset.js'
import { copyProjectsOnce, currentAuthKeyMode, hostApiKey, isolatedDirReady, stampAllowed } from './auth-key-mode.js'
import { worksourceRootFor } from './worksource-queue.js'
import { syncBashSandboxSettings } from './bash-sandbox.js'
import { resolveAgentConfigDir, readClaudePlans, getClaudePlan } from './claude-plans.js'
import {
  planTokenLaunchDecision, planTokenExport, planTokenStatusPath, writePlanTokenStatus, clearPlanTokenStatus,
  shouldAlertPlanToken, RESOLVE_PLAN_TOKEN_SCRIPT, type PlanTokenLaunchDecision,
} from './plan-token-launch.js'
import { readClaudePlansState } from './claude-plans-state.js'
import { endMemoryIsolation, startMemoryIsolation } from './memory-isolation-change.js'
import { renameSharedCredentialsIfSafe } from './claude-credentials-guard.js'
import { agentCanUseFile, atomicWriteFileSync, readAgentConfigFile, writeMcpJsonFile, writePerUserAgentFile, tightenMcpJsonMode } from './atomic-write.js'
import { agentIsolatedConfigDir, setCodeModeCaveats, syncCodeModeMarker } from './code-mode-caveats.js'
import { dropOwnersParts, readClaudeJsonForAgent } from './per-user-claude-json.js'
import { readyPerUserDir } from './per-user-config-dir.js'
import { paneTyped } from './pane-text.js'
import { withSessionSendLock, tryAcquireSessionSendLane, type SendLockMode } from './session-send-lock.js'
import {
  buildTmuxInvocation,
  buildSshExec,
  buildRemoteClaudeProbe,
  buildRemoteLaunchCommand,
  buildContinueProbeCommand,
  buildRemoteTranscriptMtimeCommand,
  parseRemoteTranscriptMtime,
  classifyRunState,
  classifyRunStateFromExit,
  sessionInList,
  ensureControlDir,
  cleanStaleSshSockets,
  type AgentRunState,
  type TmuxInvocation,
} from './ssh-tmux.js'
import { parseTelegramToken } from './telegram.js'
import { getProvider, getProviderType, channelStateDir, providerCapabilities, readChannelToken, type ChannelProviderType } from '../channel-provider.js'
import { CODE_MODE_SWITCH_REASON, CONFIG_DIR_SWITCH_REASON, CONTINUE_OPT_OUT_REASON, configDirSwitchedSince, decideContinueFlag, readContinueOptOut, resolvedProjectsRoot, verifyContinueLaunch } from './channel-continue-policy.js'
import { buildChannelStateFence } from './channel-state-fence.js'
import { measureClaudeCliVersion, remoteClaudeCliVersion } from './claude-cli-version.js'
import { connectorsHuTokenLaunchEnv } from './connectors-hu-token-env.js'
import { decideStateObserver, stateObserverLaunchEnv } from './state-observer.js'
import { launchableInstallDefault } from './default-model-guard.js'
import { notifyLatestModelSwitch, settleLatestModelForStart } from './latest-model-notify.js'
import { getClaudePidForSession, probeChannelPluginLiveness } from '../channel-coordinator/liveness.js'
import { CHANNEL_PROVIDER, MAIN_AGENT_ID, STORE_DIR, PROJECT_ROOT, SUBAGENT_INBOX_TEE, FLEET_PYTHON_VENV } from '../config.js'
import { fleetVenvBin } from '../fleet-venv.js'

// FLEETVENV923: the `<venv>/bin:` prefix for a launch PATH, or '' when the venv
// has no bin/ directory or its path cannot sit safely inside the double-quoted
// `export PATH="..."` of the launch command (a `"`, `$` or backtick in the
// path would be re-interpreted by the shell; a relative path would resolve
// against each launch's own `cd` -- skipped rather than escaped or guessed,
// with a warning, because a fleet venv at such a path is a config mistake).
// Exported for unit tests; `exists` is the seam.
export function fleetVenvPathPrefix(venvDir: string = FLEET_PYTHON_VENV, exists: (p: string) => boolean = existsSync): string {
  const { prefix, refused } = fleetVenvBin(venvDir, exists)
  if (refused) logger.warn({ venvDir }, 'fleetVenvPathPrefix: venv path is not absolute or contains a shell-active character; PATH prefix skipped')
  return prefix
}
import { getEffectiveSettingValue } from '../settings-store.js'
import { filterInheritableMcpServers, readInheritableMcpServerNames, logNotInherited } from './mcp-inheritance.js'
import { isSingleLineEnvValue, readEnvFile } from '../env.js'
import { loadProfileTemplate, decideStartProfile, profileWantsThinChiefHandoff, type ProfileTemplate } from './profiles.js'
import { resolveAgentSecurityProfile } from './agent-team.js'
import { agentTokenMode, dashboardTokenPathFor, helperTokenEnv, prepareAgentToken, syncAgentTokenOnStart } from './agent-tokens.js'
import { agentVendorHostsEnv } from './agent-egress-env.js'
import { ensureSharedRulesSection } from './shared-rules-section.js'
import { scaffoldAgentDir, enforceStrictPermissionMode, writeAgentSettingsFromProfile, ensureFleetBaseRulesSection, ensureFleetRosterSection, ensureProjectRootInClaudeMd, ensureAutonomySection, ensureSkillsPathTrapSection, ensureSkillSectionCurrent, ensureTimeHandlingSection, ensureSystemDirectiveAuthSection, ensureAgentIdHeaderSection, ensureThinChiefHandoffSection, ensureMemorySearchLabelSection, ensureMemoryFactChangeSection, ensureFleetAuthSection, ensureEvidenceSection, ensureMcpListChannelSection, ensureMessageCloseSection, ensureStrictApiSection, ensureApiHelperSection, ensureBackgroundCheckpointSection, ensurePaneAtEscapeSection, ensureSoulSection, agentEffortLevel, setEffortEnv } from './agent-scaffold.js'
import { packageStartRefusal, reportPackageLayersAtStart, prepareFallbackClaudeMd } from './agent-package/install.js'
import { schedulePluginUnlockAfterRespawn } from './channel-plugin-unlock.js'
import { recordInjectedPrompt, forgetInjectedPrompt } from './injected-prompt-registry.js'
import { getSecret } from './vault.js'
import { resolveOpenRouterModel } from './openrouter-models.js'
import { reapChannelOrphans, reapDetachedChannelClaudes, reapGromzoOrphans } from './channel-poller-reap.js'
import { MAIN_CHANNELS_SESSION } from './main-agent.js'
import { notifyChannel, alertIsRedirected } from '../notify.js'

// Lazy so a transient PATH gap at import time (e.g. the 04:00 auto-update
// restart, where the finalizer omits the bin dir from PATH) cannot hard-crash
// the dashboard boot and take the scheduler down with it. Resolution happens on
// first use; see makeLazyBinResolver.
const tmuxBin = makeLazyBinResolver('tmux')
const claudeBin = makeLazyBinResolver('claude')

/** AGENT_DISALLOWED_TOOLS as a launch flag (leading space), or '' when none is set. */
export function disallowedToolsFlag(): string {
  let tools: string[] = []
  try { tools = disallowedToolList(String(getEffectiveSettingValue('AGENT_DISALLOWED_TOOLS') ?? '')) } catch { return '' }
  return tools.length > 0 ? ` --disallowedTools ${shSingleQuote(tools.join(','))}` : ''
}

// Shared async pacing helper. Replaces the blocking synchronous `/bin/sleep`
// (execFileSync) pauses in the tmux-driving injection hot-path so a pacing wait
// no longer parks the libuv event loop (the dashboard-accepts-TCP-but-never-
// services-HTTP-under-load starvation). Never throws.
export function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

import { CHANNEL_PLUGIN_IDS } from './plugin-ids.js'
import { ROOT_SANDBOX_ENV } from './root-sandbox-env.js'
import { exactTmuxTarget, sessionOfTmuxTarget } from '../tmux-target.js'
import { expandAndValidateConfigDir } from '../config-dir-path.js'
import { isOpenRouterOneMillionModel } from '../context-guard.js'
import { disallowedToolList } from '../config-registry.js'
export { codexTelegramChannel, pickAgentProvider } from './codex-telegram-channel.js'
export { CHANNEL_PLUGIN_IDS }

// Pure: compute the enabledPlugins map for a sub-agent so that exactly its own
// channel plugin is enabled and every other channel plugin is disabled.
// Non-channel plugins in `existing` are preserved untouched.
//
// `explicitProvider` MUST be the agent's EXPLICIT per-agent channelProvider
// (readAgentChannelProvider), or null when unset -- NOT the resolved provider.
// resolveAgentProvider() defaults an agent with no channelProvider to the global
// CHANNEL_PROVIDER (telegram), and a legacy-token fallback then marks it
// hasChannel -- so EVERY channel-less sub-agent (boni/deeper/iris/zara/samu) is
// launched with --channels plugin:telegram and would keep the dup poller. Keying
// on the EXPLICIT provider means a channel-less agent (null) disables all three;
// only an agent that genuinely declares its channel (e.g. slacker=slack) keeps
// its own plugin.
export function scopeChannelPlugins(
  explicitProvider: string | null,
  existing?: Record<string, boolean>,
): Record<string, boolean> {
  const out: Record<string, boolean> = { ...(existing ?? {}) }
  const ownPlugin = explicitProvider ? CHANNEL_PLUGIN_IDS[explicitProvider as keyof typeof CHANNEL_PLUGIN_IDS] : undefined
  for (const pid of Object.values(CHANNEL_PLUGIN_IDS)) {
    out[pid] = pid === ownPlugin
  }
  return out
}

// Pure: which channel provider a sub-agent should ENABLE the plugin for at spawn.
// The enable decision MUST match the --channels launch gate, which is the
// presence of a REAL own bot token in the agent's own channel .env (hasOwnToken).
// Spawn-time scoping originally keyed enabledPlugins on the EXPLICIT channelProvider
// config field, but that field is null for every sub-agent (none set it) -- so a
// sub-agent with a genuine own token still got its plugin forced off: --channels
// loaded it, yet enabledPlugins:false made Claude Code refuse to register it (no
// MCP entry, no bun poller, no bot.pid -> dead bot after any respawn). Gating on
// the own token keeps the dup-poller intent: a channel-less agent (no own token,
// only the legacy/global-token fallback that still marks hasChannel) returns null,
// so scopeChannelPlugins(null) disables all three and it never fights the main
// agent over the shared getUpdates slot.
export function ownChannelProviderForScope(
  hasOwnToken: boolean,
  resolvedProvider: string | null,
): string | null {
  return hasOwnToken && resolvedProvider ? resolvedProvider : null
}

/**
 * Teams name-sync write: set TEAMS_BOT_DISPLAY_NAME in the agent's teams .env
 * to `displayName`, only on drift. Returns whether it wrote.
 *
 * ENVTMPMODE925: the teams .env holds the bot's app secret, so a file this call
 * CREATES is 0600. writeFileSync's `mode` applies only on creation, so an
 * existing .env keeps whatever mode the operator gave it (the write is in
 * place, no rename). Without it a missing .env came up at the umask default.
 */
export function syncTeamsDisplayName(envPath: string, displayName: string | null | undefined): boolean {
  if (!displayName) return false
  // One line only (ENVTEAMSNAME1028): the name comes from agent-config.json, and a
  // line break in it would add a line of its own to this .env.
  if (!isSingleLineEnvValue(displayName)) {
    logger.warn({ envPath }, 'teams name sync: display name is not a single line, not written')
    return false
  }
  const raw = existsSync(envPath) ? readFileSync(envPath, 'utf-8') : ''
  const current = raw.match(/^TEAMS_BOT_DISPLAY_NAME=(.*)$/m)?.[1]?.trim()
  if (current === displayName) return false
  const line = `TEAMS_BOT_DISPLAY_NAME=${displayName}`
  const next = current !== undefined
    ? raw.replace(/^TEAMS_BOT_DISPLAY_NAME=.*$/m, () => line) // a function: "$&" or "$`" in the name stays literal
    : (raw === '' || raw.endsWith('\n') ? raw + line + '\n' : raw + '\n' + line + '\n')
  writeFileSync(envPath, next, { mode: 0o600 })
  return true
}

// Wrap the telegram plugin's bun stdio server in a tee that persists each
// inbound channel notification to <stateDir>/inbox-pending.jsonl, which the
// channel-inbox-drain UserPromptSubmit hook then pulls into the next turn.
// Sub-agents load the plugin as a plain MCP server, so Claude Code drops its
// channel notifications; this tee is what makes SUBAGENT_TELEGRAM_WAKE_ENABLED
// have an inbox to wake on.
export function buildTelegramMcpServerConfig(bunBin: string, pluginDir: string, stateDir: string) {
  const wrapper = join(PROJECT_ROOT, 'scripts', 'channel-inbound-tee.mjs')
  return {
    command: 'node',
    args: [wrapper, bunBin, 'run', '--cwd', pluginDir, '--shell=bun', '--silent', 'start'],
    env: { TELEGRAM_STATE_DIR: stateDir },
  }
}

// The fleet's shared long-lived OAuth token (from `claude setup-token`), stored
// 0600 in store/. Isolated channel sub-agents authenticate via this token in the
// CLAUDE_CODE_OAUTH_TOKEN env var -- NOT via a copied/symlinked .credentials.json.
// See ensureIsolatedChannelConfigDir for why.
export const FLEET_OAUTH_TOKEN_PATH = join(STORE_DIR, '.claude-oauth-token')

/** Where a launch-time secret is parked so the launch COMMAND never carries its value. */
export const LAUNCH_SECRETS_DIR = join(STORE_DIR, '.launch-secrets')

/**
 * A konyvtar es a fajl modja EGY helyen all, mert a kettonek egyutt kell mozognia.
 *
 * ES A `chmodSync` NEM OVATOSSAG: a `mkdirSync` a modot CSAK LETREHOZASKOR allitja be, egy MAR
 * LETEZO konyvtaron nem valtoztat. Ezt a sajat mutansom mutatta meg: a mod 0700 -> 0755 rontasa
 * ZOLD maradt, mert a konyvtar a korabbi futasokbol mar letezett 0700-on. Vagyis egy lazabb modon
 * alljo konyvtar (regebbi verzio, mas umask, kezi beavatkozas) eszrevetlenul tullelne a javitast.
 */
export const LAUNCH_SECRETS_DIR_MODE = 0o700
export const LAUNCH_SECRET_FILE_MODE = 0o600

/**
 * hu: A titkot FAJLBA teszi, es a shell-kifejezest adja vissza, amit a launch-parancsba irunk.
 * Igy a parancs sztringben a HIVAS all, nem az ertek -- a helyettesites az INDITOTT shellben
 * tortenik, tehat a titok nem kerul a `ps`/argv sorba.
 * <br />
 * en: Parks the secret in a file and returns the shell expression to interpolate into the launch
 * command, so the command string carries the CALL and not the value.
 *
 * MIERT: az agens-inditas egy shell-sztring, amit a tmux `new-session -d -s <s> <cmd>` argumentumkent
 * kap. Ami abban a sztringben all, az a folyamatlistaban olvashato, amig a pane wrapper-shellje el.
 * A `$(cat '...')` alakot NEM ez a javitas talalta ki: a flotta OAuth-tokenje mar igy megy
 * (`agent-process.ts` oauthTokenEnv, `agent-worker.ts:510`, es `scripts/channels.sh` -- ott a komment
 * ki is mondja: "evaluated in the launched shell so the secret never lands in the argv/`ps` command
 * string"). A szolgaltatoi kulcsok (BYO, deepseek, minimax, openrouter) voltak az egyetlen kivetelek.
 *
 * A fajl 0600, a konyvtar 0700, es az iras atomi (a tmp-fajl sem all soha 0644-en).
 *
 * AMI EBBOL NEM KOVETKEZIK, ES EZT KI KELL MONDANI: a kitettseg NEM SZUNT MEG, hanem ATKOLTOZOTT.
 * Eddig a folyamatlistaban allt, amit a gep BARMELYIK usere olvashatott; mostantol egy 0600-as
 * fajlban all, tartosan. Ez szigorubb, de nem semmi: PER-AGENS OS-USER NALUNK MEG NINCS, tehat
 * barmelyik flotta-agens, aki shellt tud futtatni, el tudja olvasni egy MASIK agens launch-titkat.
 * Ugyanaz az osztaly, mint a flotta OAuth-token fajlja (`store/.claude-oauth-token`), es ugyanaz
 * zarja: az OS-user izolacio, nem egy ujabb export-alak. Aki ezt a fuggvenyt olvassa, ne vegye
 * megoldottnak azt, ami csak SZIGORUBB lett.
 *
 * ES EGY UJ FUGGOSEG, amit a javitas HOZOTT LETRE (Boni lelete a review-ban): ez a kod mostantol
 * TITKOT IR a repo alatti `store/` konyvtarba. Azt ma a `.gitignore` 17. sora zarja ki (pozitiv
 * kontroll: ugyanazon a soron akad fenn a `store/.dashboard-token` is). Ha az a sor egyszer
 * eltunne, a kovetkezo commit vinne a kulcsot.
 */
/**
 * hu: Egy agens launch-titkait torli a lemezrol (leallitaskor).
 * <br />
 * en: Removes an agent's launch secrets from disk (on stop).
 *
 * MIERT DONTES, ES NEM MULASZTAS (Marveen kikotese a #1478 review-jan): a takaritas hianya azt
 * jelentette volna, hogy egy vaultban ROTALT kulcs REGI erteke a lemezen marad a kovetkezo
 * inditasig, egy leallitott agens titka pedig hataridotlenul. Egy rotacio utan tovabb elo regi
 * kulcs pont az a nyom, amit egy incidensnel keresni fogunk.
 *
 * KET NEVSEMAT KELL TOROLNIE, mert ket hivasi hely van: a provider-kulcs `<agens>.<SECRET_ID>`,
 * a BYO-kulcs `agent-<agens>-api-key`. Egy takaritas, ami csak az egyik elotagra illeszt, a
 * masikat nemán ott hagyja.
 *
 * AMI EZUTAN IS IGAZ: egy OSSZEOMLAS vagy kulso `kill` nem fut ezen az uton, tehat ott a fajl
 * ott marad a kovetkezo inditasig (amikor felulirodik). Rotacio utan a HELYES LEPES az erintett
 * agens UJRAINDITASA: az irja felul a fajlt a friss ertekkel. A torolt agens maradek fajlja
 * kulon kartyan all (LAUNCHSECRETTAKARIT922).
 */
export function clearLaunchSecrets(agentName: string): number {
  if (!existsSync(LAUNCH_SECRETS_DIR)) return 0
  const provider = `${agentName}.`
  const byo = `agent-${agentName}-api-key`
  let torolve = 0
  for (const f of readdirSync(LAUNCH_SECRETS_DIR)) {
    if (f !== byo && !f.startsWith(provider)) continue
    try {
      unlinkSync(join(LAUNCH_SECRETS_DIR, f))
      torolve += 1
    } catch (err) {
      logger.warn({ err, file: f }, 'launch-secret cleanup failed')
    }
  }
  return torolve
}

export function launchSecretRef(secretName: string, value: string): string {
  // A `/` nem eli tul a szurest, tehat utvonal-bejaras nincs. A csupa-pont nev VISZONT elne
  // (`..` -> a szulo konyvtar), ezert azt kulon zarjuk: ez a sajat tesztem lelete volt.
  const szurt = secretName.replace(/[^A-Za-z0-9._-]/g, '_')
  const biztonsagosNev = /^\.+$/.test(szurt) || !szurt ? 'nevtelen' : szurt
  mkdirSync(LAUNCH_SECRETS_DIR, { recursive: true, mode: LAUNCH_SECRETS_DIR_MODE })
  chmodSync(LAUNCH_SECRETS_DIR, LAUNCH_SECRETS_DIR_MODE)
  const utvonal = join(LAUNCH_SECRETS_DIR, biztonsagosNev)
  atomicWriteFileSync(utvonal, value, { mode: LAUNCH_SECRET_FILE_MODE })
  return `"$(cat ${shSingleQuote(utvonal)})"`
}

// True when the fleet OAuth token file exists and is non-empty. Provisioning an
// isolated config dir WITHOUT auth would launch the sub-agent logged-out, so
// isolation is gated on this: no token -> keep the shared ~/.claude (degraded
// dup-poller risk, but never a broken login).
export function hasFleetOauthToken(): boolean {
  try {
    return existsSync(FLEET_OAUTH_TOKEN_PATH) && readFileSync(FLEET_OAUTH_TOKEN_PATH, 'utf-8').trim().length > 0
  } catch {
    return false
  }
}

// HOSTINGERSUBAGENTAUTH1122 (Geri #3045 B1): a key-only install (no fleet token, a non-empty ANTHROPIC_API_KEY in
// .env). The launcher runs a shared-mode Claude sub-agent on that host key, so the agent does have auth.
function hostKeyOnlyInstall(): boolean {
  const env = join(PROJECT_ROOT, '.env')
  return currentAuthKeyMode(env, FLEET_OAUTH_TOKEN_PATH) === 'keyonly' && hostApiKey(env).trim() !== ''
}

// HOSTINGERSUBAGENTAUTH1122: the shared ~/.claude holds a Claude login of its own (explicitConfigDirLacksOwnLogin's
// rules: answers true on macOS, where the login is in the Keychain and a file check proves nothing). Without a
// CLAUDE_CONFIG_DIR, Claude Code keeps its user state in <home>/.claude.json, not in ~/.claude/.claude.json, so a
// Console login's primaryApiKey is read from there too (Dani #3045 F1).
export function sharedClaudeLoginPresent(home: string = homedir(), platform: NodeJS.Platform = process.platform): boolean {
  if (!explicitConfigDirLacksOwnLogin(join(home, '.claude'), platform)) return true
  try {
    const state: unknown = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8'))
    const key = state && typeof state === 'object' ? (state as Record<string, unknown>).primaryApiKey : undefined
    return typeof key === 'string' && key.trim() !== ''
  } catch { return false }
}

/**
 * HOSTINGERSUBAGENTAUTH1122: what the create form needs to know before a new sub-agent is made. On a router install
 * with no Claude login, a new Claude agent could not sign in: the form warns, and when the main agent already runs on
 * the router it preselects the router (the user can still change it). Elsewhere both are false and nothing changes.
 */
export function readSubAgentAuthAdvice(): { claudeAuthMissing: boolean; routerSuggested: boolean; routerProviderId: string; routerModel: string } {
  const claudeAuthMissing = subAgentClaudeAuthMissing({
    routerInstall: routerAvailable(PROJECT_ROOT),
    isMainAgent: false,
    needsClaudeLogin: true,
    tokenExported: hasFleetOauthToken(),
    hostKeyLaunch: hostKeyOnlyInstall(),
    configuredConfigDir: false,
    sharedLoginPresent: sharedClaudeLoginPresent(),
  })
  return {
    claudeAuthMissing,
    routerSuggested: claudeAuthMissing && routerAuthPresent(MAIN_AGENT_ID),
    routerProviderId: HOSTINGER_ROUTER_PROVIDER_ID,
    routerModel: HOSTINGER_ROUTER_DEFAULT_MODEL,
  }
}

// H1 silent-degradation hardening (2026-06-30, refined 2026-07-10).
//
// When the fleet OAuth token is absent, channel sub-agents skip isolation and
// fall back to the SHARED ~/.claude (the pre-isolation behaviour, gated in
// startAgentProcess). ONE channel sub-agent on the shared dir is harmless -- it
// owns the single plugin-install slot and poller. The collision the alert
// guards against needs TWO OR MORE agents actually contending for the SAME
// provider's plugin slot at the same time (only one registers its plugin, the
// rest go deaf -- see ensureIsolatedChannelConfigDir).
//
// 2026-07-10 refinement -- the original check over-triggered ("cried wolf"):
//   - It counted CONFIGURED channel sub-agents. An agent that is not running
//     cannot contend for anything: 6 configured / 2 running must not read as
//     a 6-way collision.
//   - It counted across providers. Plugin installs are keyed per plugin id
//     (telegram/slack/teams/... are separate slots in installed_plugins.json),
//     so a running Teams agent never collides with running Telegram agents.
//   - On macOS the collision does not manifest (verified empirically
//     2026-07-10 on the origin host: three concurrent telegram pollers --
//     main + two sub-agents, distinct own tokens, a live `bun server.ts`
//     each, all on the shared ~/.claude while the installed_plugins.json
//     telegram slot pointed at a THIRD agent's projectPath). Channel agents
//     always launch fresh with an explicit --channels plugin:<id> flag, which
//     loads the plugin regardless of the project-scoped install slot; and
//     macOS auth lives in the Keychain, so the Linux credentials-refresh
//     motive for isolation does not apply either. The guard is
//     process.platform-based -- nothing host-specific is baked into this
//     distribution artifact. On Linux/other the alert stays: the shared-config
//     multi-bot eviction remains the documented failure mode there and has
//     not been empirically cleared. If a real macOS collision is ever
//     observed again, drop the darwin early-return.
//
// The decision stays pure (token, same-provider contender count, platform) so
// it is unit-tested without I/O, mirroring shouldSendDeferAlert. Token PRESENT
// -> isolation works -> never alerts, regardless of agent count.
export function shouldAlertSharedConfigCollision(
  hasToken: boolean,
  sameProviderContenderCount: number,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'darwin') return false
  return !hasToken && sameProviderContenderCount > 1
}

// Pure: the largest number of channel sub-agents contending for a single
// provider's plugin slot. Only RUNNING agents with a channel of their own
// count; agents on different providers occupy different slots and never
// collide with each other.
export function maxSameProviderContenders(
  agents: Array<{ provider: string; running: boolean; hasChannel: boolean }>,
): number {
  const counts = new Map<string, number>()
  for (const a of agents) {
    if (!a.running || !a.hasChannel) continue
    counts.set(a.provider, (counts.get(a.provider) ?? 0) + 1)
  }
  return counts.size ? Math.max(...counts.values()) : 0
}

// Same-provider contender count for the fleet (main agent excluded -- it comes
// up via channels.sh and keeps the shared root by design). Uses the same
// own-token signal as the launch path. `startingName` is the agent being
// spawned right now: its tmux session does not exist yet at alert time, so it
// is treated as running -- otherwise the very launch that completes a real
// collision would never see itself in the count.
export function countSameProviderChannelContenders(startingName: string): number {
  return maxSameProviderContenders(
    listAgentNames()
      .filter((n) => n !== MAIN_AGENT_ID)
      .map((n) => ({
        provider: resolveAgentProvider(n),
        running: n === startingName || agentRunState(n) === 'running',
        hasChannel: agentHasChannel(n) && !codexTelegramChannel(n),
      })),
  )
}

// One operator alert per degradation episode: spamming on every spawn would
// bury the signal. Cleared the moment the token reappears (isolation restored),
// so a later token-loss re-alerts. Process-local, like defer-alert's dedup set.
let sharedConfigCollisionAlerted = false

export function resetSharedConfigCollisionAlert(): void {
  sharedConfigCollisionAlerted = false
}

// SUBPLANTOKEN1110: a token-plan sub-agent that cannot run on its plan's token
// is NOT started. Loud on every path: the error log, the status file the
// dashboard's agent state shows, and an owner alert (throttled per agent and
// reason, so an auto-restart loop does not flood the channel). The returned
// error goes back to the caller (dashboard start/restart, rotate endpoint).
function refusePlanTokenLaunch(name: string, secretId: string, planId: string | undefined, reason: string): { ok: false; error: string } {
  logger.error({ name, plan: planId, secretId, reason }, 'claude-plan: token plan cannot be used -- agent NOT started (no fallback to the fleet token)')
  try {
    writePlanTokenStatus(name, { state: 'refused', secretId, at: Date.now(), reason, ...(planId ? { planId } : {}) })
  } catch (err) {
    logger.error({ name, err: err instanceof Error ? err.name : 'error' }, 'claude-plan: could not write the plan-token launch status')
  }
  if (shouldAlertPlanToken(name, reason, Date.now())) {
    void notifyChannel(
      `⚠️ ${name} nem indult el: a Claude-csomagja (${planId ?? '?'}) tokenes, de nem használható (${reason}). A flotta-tokenre NEM esett vissza. Javítás: a csomag tokenje a vaultban (${secretId}), vagy másik csomag az ügynöknek.`,
    ).catch(() => { /* notifyChannel logs internally */ })
  }
  return { ok: false, error: `claude-plan: ${reason}` }
}

/**
 * SUBPLANTOKEN1110: the rotate endpoint's check BEFORE it writes a token plan
 * into a sub-agent's config: the same decision the launcher makes, from the
 * same reads (the launcher decides again at start). The secret's value is read
 * only to test that it is non-empty and is dropped at once.
 */
export function planTokenPreflight(name: string, tokenSecretId: string): PlanTokenLaunchDecision {
  let secretPresent = false
  try { secretPresent = !!(getSecret(tokenSecretId) ?? '').trim() } catch { secretPresent = false }
  const isCustom = readAgentCustomProvider(name) !== null
  return planTokenLaunchDecision({
    tokenSecretId,
    isMainAgent: name === MAIN_AGENT_ID,
    isClaudeModel: !isCustom && resolveOpenRouterModel(readAgentModel(name)).startsWith('claude-'),
    isCustomProvider: isCustom,
    authMode: readAgentAuthMode(name),
    hasOwnTokenFile: resolveOauthTokenFileSetting(readFileOr(join(agentDir(name), 'agent-config.json'), '{}')).state !== 'unset',
    secretPresent,
  })
}

// Loud, owner-facing alert routed via notifyChannel (direct Bot API POST from
// the dashboard process) -- NOT an inter-agent relay, which would itself need a
// healthy channel agent to deliver. No-op unless the token is absent AND >1
// RUNNING same-provider channel sub-agent would share ~/.claude (and never on
// macOS -- see shouldAlertSharedConfigCollision).
function maybeAlertSharedConfigCollision(name: string): void {
  const count = countSameProviderChannelContenders(name)
  if (!shouldAlertSharedConfigCollision(false, count) || sharedConfigCollisionAlerted) return
  sharedConfigCollisionAlerted = true
  logger.error(
    { name, sameProviderContenders: count },
    'isolated-config: fleet OAuth token missing with multiple RUNNING same-provider channel sub-agents -- shared ~/.claude plugin-slot collision, bots may go deaf',
  )
  void notifyChannel(
    `⚠️ Flotta-figyelmeztetés: hiányzik a fleet OAuth token (store/.claude-oauth-token), és ${count} AZONOS csatorna-providerű sub-agent fut egyszerre. Izoláció nélkül mind a közös ~/.claude-ot használja, így a plugin-slot ütközhet, és egy bot elnémulhat. Javítás: futtasd a \`claude setup-token\`-t, mentsd a store/.claude-oauth-token fájlba, majd indítsd újra az ágenseket.`,
  ).catch(() => { /* notifyChannel logs internally */ })
}

// Per-agent isolated CLAUDE_CONFIG_DIR provisioning (2026-06-26 fleet outage).
//
// Claude Code records a plugin's PROJECT-scoped install in a single shared file
// -- ~/.claude/plugins/installed_plugins.json -- keyed by ONE projectPath per
// plugin id. Every sub-agent ran out of the SAME ~/.claude, so each agent launch
// (claude --channels plugin:telegram@...) rewrote that single slot to its OWN
// project, evicting whichever agent registered before it. Net effect: only ONE
// agent's channel plugin could be registered (one bun getUpdates poller / one
// bot.pid) fleet-wide; every other agent saw "No MCP servers configured", spawned
// no poller, and went deaf. Sequentialising restarts did NOT help (the slot is
// shared state, not a startup race); the only structural fix is to stop the
// agents sharing one plugin-install file.
//
// This gives each channel sub-agent its own CLAUDE_CONFIG_DIR: symlink every
// top-level ~/.claude entry so project transcripts and plugin marketplaces stay
// shared, EXCEPT settings.json and plugins/ which become per-agent (so each
// agent's project-scoped install lives in its own installed_plugins.json and can
// never evict another's).
//
// AUTH (2026-06-28, addressing Szotasz's #459 review): we DELIBERATELY do NOT
// symlink or copy .credentials.json. On Linux/Windows Claude Code refreshes the
// OAuth token atomically (temp file + rename), which would replace a symlink with
// a standalone file -- the isolated agent's token then diverges from the shared
// one, and because OAuth refresh tokens are single-use, concurrent refreshes from
// multiple isolated dirs race and break the shared login (confirmed: claude-code
// issues #27933, #24317, #43392). Instead the launcher passes a long-lived
// CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`, ~1y, no refresh) via env.
// With that env var present Claude Code authenticates from it and writes NO
// .credentials.json into the config dir -- so there is nothing to diverge and no
// refresh race. .credentials.json is therefore in the skip set below.
//
// Idempotent and best-effort: returns the dir on success, or null so the caller
// falls back to the shared ~/.claude (degraded, but never a launch failure).
// `projects` holds each session's transcript AND the auto-memory store, and the
// memory store is keyed by PROJECT ROOT, not by cwd. Symlinking it to the shared
// ~/.claude/projects therefore gives every agent on this install ONE memory store --
// the main agent's. Measured on the Acrobot install 2026-08-18: the only memory/
// directory under the shared tree was the main agent's (30 files), an agent's note
// landed in the MAIN agent's MEMORY.md at 16:31, and a second agent watched a memory
// written by the main agent appear in its own index minutes later. The link is live
// and bidirectional, not just shared history.
//
// Skipping it here is what makes a per-agent split possible at all: the provisioner
// runs on EVERY spawn and, finding a real directory where it expects a symlink,
// deletes it (rmSync below) and re-links. A split done on disk therefore survived
// seconds -- until the next agent start undid it. Fixing this in the filesystem is
// not possible; the code that owns the path has to leave it alone.
//
// Consequence for a fresh agent: no `projects` entry is provisioned, and Claude Code
// creates its own inside the isolated config dir. That is the intended end state.
//
// `.claude.json` is skipped for the same reason (ISOCLAUDEJSONKEEP1223): it is the
// agent's OWN state file (oauthAccount of an own-credential login, numStartups,
// projects trust flags), seeded below from a COPY of ~/.claude.json when absent. Left
// out of this set, every spawn deleted the real file and symlinked the 8-key
// ~/.claude/.claude.json in its place; measured 2026-12-23 on a main agent logged in
// with its own account: 68 keys -> 19, oauthAccount gone, at a dashboard restart.
const ISOLATED_CONFIG_SKIP = new Set(['settings.json', 'plugins', '.credentials.json', 'projects', '.claude.json'])

// The isolated dir must carry no Anthropic credential, but on Linux Claude Code
// also keeps remote MCP servers' OAuth tokens in that same .credentials.json.
// Only these keys survive a spawn (MCPOAUTHWIPE1119).
const ISOLATED_CREDENTIALS_KEEP_KEYS = ['mcpOAuth', 'mcpOAuthClientConfig'] as const
const ISOLATED_CREDENTIALS_MAX_BYTES = 1024 * 1024

// Drop everything but the MCP OAuth keys from an isolated .credentials.json.
// A symlink is unlinked, never followed (its target may be the shared
// ~/.claude/.credentials.json). Anything unreadable, or holding no MCP key, is
// removed as before. A failed rewrite removes the file too: a credential that
// should have been dropped must never survive.
function scrubIsolatedCredentialsFile(path: string, name: string): void {
  // rmSync removes a symlink itself, never its target.
  const remove = (): void => { try { rmSync(path, { force: true }) } catch { /* absent */ } }
  // Opened ONCE without following a link, every check made on that descriptor,
  // so the file cannot be swapped for a link between the check and the read.
  let fd: number
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
    remove() // ELOOP (a symlink) or unopenable
    return
  }
  let raw: string | null = null
  try {
    const st = fstatSync(fd)
    // A clean file is now kept across spawns (before, every spawn deleted it), and it holds refresh tokens:
    // narrow a wider mode here, on the descriptor, which cannot follow a link swapped in at the path.
    if (st.isFile() && (st.mode & 0o077)) fchmodSync(fd, 0o600)
    if (st.isFile() && st.size <= ISOLATED_CREDENTIALS_MAX_BYTES) {
      const buf = Buffer.alloc(ISOLATED_CREDENTIALS_MAX_BYTES + 1)
      let n = 0
      for (;;) {
        const got = readSync(fd, buf, n, buf.length - n, null)
        if (got === 0) break
        n += got
        if (n > ISOLATED_CREDENTIALS_MAX_BYTES) break
      }
      if (n <= ISOLATED_CREDENTIALS_MAX_BYTES) raw = buf.subarray(0, n).toString('utf-8')
    }
  } catch { raw = null } finally { closeSync(fd) }
  if (raw === null) { remove(); return }
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { remove(); return }
  if (!isPlainObject(parsed)) { remove(); return }
  const kept: Record<string, unknown> = {}
  for (const key of ISOLATED_CREDENTIALS_KEEP_KEYS) {
    if (Object.prototype.hasOwnProperty.call(parsed, key) && isPlainObject(parsed[key])) kept[key] = parsed[key]
  }
  const keptKeys = Object.keys(kept)
  if (keptKeys.length === 0) { remove(); return }
  if (Object.keys(parsed).length === keptKeys.length) return // already clean: no rewrite, mtime kept
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  try {
    // Created 0600 (the umask can only narrow it); no chmod after the rename,
    // since chmod would follow a link swapped in at `path`.
    writeFileSync(tmp, JSON.stringify(kept), { mode: 0o600, flag: 'wx' })
    renameSync(tmp, path)
  } catch {
    try { unlinkSync(tmp) } catch { /* never created */ }
    remove()
    logger.warn({ name }, 'isolated-config: could not rewrite .credentials.json, removed it')
    return
  }
  logger.info({ name, kept: keptKeys }, 'isolated-config: dropped the Anthropic credential from .credentials.json, kept MCP OAuth tokens')
}

export function ensureIsolatedChannelConfigDir(
  name: string,
  // null = channel-less agent: provision the isolated dir with EVERY channel
  // plugin disabled (scopeChannelPlugins(null)) instead of enabling one.
  providerType: ChannelProviderType | null,
  // AGENTEXTRACH1006: co-listen plugins that must stay enabled next to the
  // primary one (the same re-enable the main agent's extras get).
  extraPluginIds: string[] = [],
): string | null {
  return provisionIsolatedConfigDir(join(agentDir(name), '.claude-config'), agentDir(name), providerType, name, extraPluginIds)
}

// The main channels agent (started by scripts/channels.sh, cwd = PROJECT_ROOT)
// normally keeps the shared ~/.claude by design. That means it authenticates
// from whatever on-process credential refreshes that shared root -- the
// ROTATING macOS Keychain OAuth session, or (Linux) the shared
// ~/.claude/.credentials.json, which self-refreshes on its own ~8h cycle --
// either way, a periodic-401 risk: the refresh can hit a transient error and
// never retry. At the 2026-07-23 marveen-channels silent outage (PLAN.md GAP 1)
// a stale file was seen to win over a live CLAUDE_CODE_OAUTH_TOKEN env var
// (claude-credentials-guard.ts). Measured since, the env token wins next to an
// expired file (2.1.294, 2.1.354; AUTHRULEREASON1223) and next to a login
// answered by a fake Keychain command (2.1.356, `claude -p`;
// AUTHEXPIREDSTART1223). The isolated sub-agents, which authenticate from the
// long-lived fleet setup-token via an isolated CLAUDE_CONFIG_DIR carrying no
// .credentials.json at all, never hit this. This gives the main agent the SAME
// isolated CLAUDE_CONFIG_DIR as the sub-agents so it too authenticates from
// CLAUDE_CODE_OAUTH_TOKEN and never touches a rotating on-disk credential.
//
// Deliberately narrow and OPT-IN (default OFF), so nothing changes for existing
// installs unless the operator turns it on:
//   - any platform -- the provisioning itself (provisionIsolatedConfigDir) is
//     100% filesystem-based and already proven identical on every platform via
//     the sub-agent path; there is no macOS-specific step here. This does NOT
//     touch shouldAlertSharedConfigCollision's darwin early-return (a different,
//     genuinely macOS-specific failure mode: plugin-slot collision).
//   - gated on the MAIN_AGENT_ISOLATED_CONFIG setting via the settings-store, so
//     BOTH the dashboard toggle (config-overrides.json) AND a hand-set .env key
//     take effect (resolution: override > .env > default '0'). channels.sh no
//     longer parses the flag itself -- it always calls the helper and this
//     function is the single gate.
//   - gated on the fleet OAuth token (no token -> no isolation, since the
//     isolated dir carries no .credentials.json -- identical gate to the
//     sub-agent path in startAgentProcess);
//   - returns null (caller keeps the shared root) whenever not applicable.
export function ensureMainAgentIsolatedConfigDir(
  provider?: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  let enabled = false
  try { enabled = String(getEffectiveSettingValue('MAIN_AGENT_ISOLATED_CONFIG')) === '1' } catch { enabled = false }
  if (!enabled) return null
  if (!hasFleetOauthToken()) return null
  return provisionMainIsolatedConfigDir(provider)
}

// The generic isolated CLAUDE_CONFIG_DIR of the main agent: the plain isolated
// setup and every token-mode plan share it. The path only -- nothing is
// provisioned here (provisionMainIsolatedConfigDir does that), so a read-only
// caller can ask where the main agent's transcripts live (8c338dc4: the
// rotation's continue check).
export function mainAgentSharedConfigDir(): string {
  return join(PROJECT_ROOT, '.channels-config')
}

// Shared provisioning call for the generic isolated dir, factored out so the
// fleet-token-gated path (above) and the token-mode-rotation path (below)
// cannot drift on what they actually provision.
function provisionMainIsolatedConfigDir(provider?: string): string | null {
  return provisionIsolatedConfigDir(
    mainAgentSharedConfigDir(),
    PROJECT_ROOT,
    getProviderType(provider),
    MAIN_AGENT_ID,
    readExtraChannelPluginIds(),
  )
}

// Same generic isolated dir as ensureMainAgentIsolatedConfigDir, but for a
// TOKEN-MODE rotated claude-plans entry (ClaudePlan.tokenSecretId): gated
// only on MAIN_AGENT_ISOLATED_CONFIG=1, NOT on hasFleetOauthToken(). A
// token-mode plan supplies its OWN token at launch (see
// resolveMainAgentRotatedTokenSecretId) instead of the flotta's, so requiring
// a flotta token to even provision the shared dir would be the wrong gate --
// an install with rotation configured but no flotta token registered should
// still be able to run token-mode plans.
export function ensureMainAgentIsolatedConfigDirForRotatedToken(provider?: string): string | null {
  let enabled = false
  try { enabled = String(getEffectiveSettingValue('MAIN_AGENT_ISOLATED_CONFIG')) === '1' } catch { enabled = false }
  if (!enabled) return null
  return provisionMainIsolatedConfigDir(provider)
}

// READ-ONLY sibling of the two resolvers above: which config dir will the main
// agent actually use, without provisioning anything. `null` means the shared
// ~/.claude root, i.e. the same file the operator's own interactive sessions
// read -- and a caller that must not touch the operator's shell has to treat
// that as "no place of my own to write" rather than falling back to it.
//
// Same gates as ensureMainAgentIsolatedConfigDir (explicit dir wins; otherwise
// the setting AND the fleet token AND the dir actually existing), deliberately
// without its side effects, so a boot-time migration can ask the question
// before the launcher has run.
export function mainAgentConfigDirIfSeparate(): string | null {
  const explicit = resolveMainAgentConfigDir()
  if (explicit) return explicit
  let enabled = false
  try { enabled = String(getEffectiveSettingValue('MAIN_AGENT_ISOLATED_CONFIG')) === '1' } catch { return null }
  if (!enabled) return null
  if (!hasFleetOauthToken()) return null
  const dir = join(PROJECT_ROOT, '.channels-config')
  return existsSync(dir) ? dir : null
}

// CHANNEL_PLUGINS_EXTRA -- the co-listen plugins channels.sh appends to
// --channels so ONE main session can serve several providers at once (e.g.
// Telegram primary + Discord). Same .env key channels.sh parses, read here so
// the isolated-config provisioner and the launcher cannot disagree.
//
// 2026-08-16 (Discord co-listen, ~2h silent outage): the provisioner rewrites
// the isolated settings.json on EVERY channels.sh start and forced
// scopeChannelPlugins(PRIMARY) -- which sets every OTHER channel plugin to
// false. Claude Code then refuses to load the co-listen plugin no matter what
// --channels says, so the Discord bot came up deaf: messages to it reached
// nothing and the owner got no reply. Two manual fixes (hand-edited registry,
// then `claude plugin install`) both looked correct and were both erased
// seconds later by the next restart. Keeping the extras enabled here is the
// only place that survives, because this function is what does the erasing.
//
// GROMZOMAINAGENT1106: through the same gromzo filter as every main launcher (main-gromzo-launch.ts), so the
// isolated main config does not enable a gromzo plugin the launch left out (no agent.sock, or a bad slug):
// enabled there, it would still start as an MCP server, without MXD_AGENT, and exit.
export function readExtraChannelPluginIds(): string[] {
  try {
    const env = readEnvFile(['CHANNEL_PLUGINS_EXTRA', 'MAIN_AGENT_ID', 'CHANNEL_PROVIDER'])
    return mainIsolatedExtraPluginIds(env['CHANNEL_PROVIDER'] || CHANNEL_PROVIDER, env['MAIN_AGENT_ID'] ?? '', env['CHANNEL_PLUGINS_EXTRA'] ?? '')
  } catch {
    return []
  }
}

/** GROMZOEXTRASREADY1109 (Samu 73946): the ids the isolated MAIN config enables beside its primary, pure for the tests.
 *  Every id passes filterMainGromzoIds (the gromzo id only with a usable agent.sock and a valid slug), as before. On a
 *  CHANNEL_PROVIDER=gromzo install the gromzo id ALSO needs the main agent primary-ready (mainGromzoPrimaryReady, the
 *  same rule as channels.sh and the respawn builder): measured on the QA VPS 11-09, while the install was gromzo
 *  PENDING this config still enabled the plugin, the pending claude started it without MXD_AGENT (CONNECTION_CLOSED),
 *  and the next, ready session came up without its Gromzo channel until the dashboard's soft /mcp reconnect ~9 min
 *  later, racing channels.sh's 600 s never-started guard. On every other provider gromzo is an extra, as before. */
export function mainIsolatedExtraPluginIds(
  provider: string,
  mainAgentId: string,
  rawExtras: string,
  opts: { sockPath?: string; primaryReady?: (id: string) => boolean } = {},
): string[] {
  const raw = rawExtras.split(/\s+/).map(s => s.trim()).filter(Boolean)
  const ids = opts.sockPath === undefined ? filterMainGromzoIds(mainAgentId, raw) : filterMainGromzoIds(mainAgentId, raw, opts.sockPath)
  if (provider !== 'gromzo') return ids
  const ready = opts.primaryReady ?? ((id: string) => mainGromzoPrimaryReady(id))
  return ids.filter((id) => id !== MAIN_GROMZO_PLUGIN_ID || ready(mainAgentId))
}

/**
 * Which shared-root regression this main-agent launch is, if any.
 *
 * THE SHAPE THIS ANSWERS, AND WHY IT IS A FUNCTION AND NOT AN `if`. The same two
 * triggers already live in scripts/channels.sh (the LOUD REGRESSION GUARD, two
 * blocks): that path shouts when the main agent comes up on the shared
 * ~/.claude. Every OTHER way the main session starts -- the nightly respawn, the
 * stage-3 recovery resume, the hard restart -- bypasses channels.sh entirely and
 * was therefore silent, which is what kanban card `guard-respawn-vak` is about.
 * The 2026-08-04 outage ran from 03:00 to 07:58 unnoticed for exactly that
 * reason: the one path that runs at night with nobody watching is the one path
 * that could not speak.
 *
 * Deliberately PURE and state-injected: the caller reads the three facts, this
 * decides. That keeps it testable without a filesystem, and -- more to the point
 * -- keeps the DECISION in one place while the EMISSION stays at the call site,
 * so a test of the decision can never be mistaken for proof that anyone acts on
 * it.
 *
 * `null` means "nothing to warn about", which covers TWO different situations:
 * isolation is on and working, OR this is a plain default install that never
 * ran isolated and holds no fleet token. The second is the common case and must
 * stay silent, or the guard becomes noise on every stock install.
 */
export type MainSharedConfigTrigger =
  /** A fleet setup-token exists but the resolution came back empty: the setting
   *  is missing, not declined. Shape of issue #835; the isolation-lost trigger
   *  is structurally blind to it because there is no .channels-config dir yet.
   *
   *  NARROWED (issue #1805): only when this launch does NOT export the token.
   *  Both launch paths export CLAUDE_CODE_OAUTH_TOKEN whenever the token file
   *  is non-empty (scripts/channels.sh at the top; the shared-root branch of
   *  buildMainSessionRespawnCmd), and Claude Code's documented precedence puts
   *  that env token (rank 5) above the /login session (rank 7):
   *  https://code.claude.com/docs/en/authentication#authentication-precedence.
   *  Measured 2026-10-09 on 2.1.294, isolated temp CLAUDE_CONFIG_DIR: an EXPIRED
   *  .credentials.json next to a valid env token -> rc 0, the file untouched;
   *  the same file without the token -> "OAuth session expired". So an exported
   *  token is what authenticates and there is nothing to expire or 401. The
   *  old notice claimed the opposite and asked for a restart that costs the
   *  running conversation: 23 such false notices were measured on one healthy
   *  host (#1805). */
  | 'fleet-token-unused'
  /** This install HAS run isolated (its .channels-config is still on disk), yet
   *  this launch resolved to the shared root -- so the setting was LOST, e.g.
   *  store/config-overrides.json deleted with no .env key behind it. */
  | 'isolation-lost'
  | null

export function mainSharedConfigTrigger(state: {
  /** The resolved isolated CLAUDE_CONFIG_DIR, or null for the shared root. */
  isolatedConfigDir: string | null
  /** store/.claude-oauth-token present and non-empty. */
  fleetToken: boolean
  /** PROJECT_ROOT/.channels-config exists on disk. */
  isolatedDirExists: boolean
  /** This launch exports the fleet token as CLAUDE_CODE_OAUTH_TOKEN. REQUIRED on
   *  purpose (issue #1805, the reporter's point): a defaulted fact is how a
   *  caller picks a verdict it never measured, and this trigger's history is a
   *  verdict asserted without its evidence. */
  fleetTokenExported: boolean
}): MainSharedConfigTrigger {
  // Running isolated -- the whole point of the guard is already satisfied.
  if (state.isolatedConfigDir) return null
  // Order matters, and it mirrors channels.sh: the dir on disk is the stronger
  // evidence (isolation demonstrably worked here once), so it wins when both
  // could apply. Swapping these would report a LOST setting as a fresh install
  // and send the operator to the wrong fix.
  if (state.isolatedDirExists) return 'isolation-lost'
  // An exported fleet token outranks the /login session (see the type's note), so
  // a shared root that exports it authenticates from the token and is healthy.
  // Only a launch that holds the token but does NOT export it is left exposed.
  if (state.fleetToken && !state.fleetTokenExported) return 'fleet-token-unused'
  return null
}

/** Reads the four facts mainSharedConfigTrigger decides on. Separate from the
 *  decision so the decision needs no filesystem, and separate from the emitter
 *  so the emitter can be swapped in a test. */
export function readMainSharedConfigState(isolatedConfigDir: string | null): {
  isolatedConfigDir: string | null
  fleetToken: boolean
  isolatedDirExists: boolean
  fleetTokenExported: boolean
} {
  const fleetToken = hasFleetOauthToken()
  return {
    isolatedConfigDir,
    fleetToken,
    isolatedDirExists: existsSync(join(PROJECT_ROOT, '.channels-config')),
    // Both main launch paths export the token exactly when the file is non-empty:
    // scripts/channels.sh (from .env, else store/.claude-oauth-token) and the
    // shared-root branch of buildMainSessionRespawnCmd (opts.config.fleetToken).
    // Pinned by main-shared-config-guard.test.ts, so a launcher that stops
    // exporting it turns this fact false in a test before it does on a host.
    fleetTokenExported: fleetToken,
  }
}

// An EXPLICIT config dir for the main channels agent (MAIN_AGENT_CONFIG_DIR),
// for the operator who already keeps a separate Claude login for the main bot --
// e.g. a personal subscription for the bot and a different one for the fleet.
// The isolated-config path above cannot serve that case: it provisions a dir with
// NO .credentials.json and authenticates from the fleet setup-token, so the main
// agent necessarily shares the fleet's identity, and it is a hard no-op without
// that token. Pointing CLAUDE_CONFIG_DIR at an existing, separately logged-in dir
// is the only way to keep the two identities apart.
//
// Fails closed: unset -> null (shared ~/.claude, unchanged default); set but
// missing on disk -> null + a warn, because silently falling back to the shared
// root with the WRONG identity is how a bot ends up authenticated as the fleet.
// Takes precedence over MAIN_AGENT_ISOLATED_CONFIG: an explicit dir is a
// deliberate choice, and the two cannot both own CLAUDE_CONFIG_DIR.
// `quiet`: the same answer without the warn, for a caller that is polled (main-login.ts).
export function resolveMainAgentConfigDir(quiet = false): string | null {
  let raw = ''
  try { raw = String(getEffectiveSettingValue('MAIN_AGENT_CONFIG_DIR') ?? '').trim() } catch { return null }
  if (!raw) return null
  // SECSZIVEK1007: a value from .env or the systemd environment never met the
  // settings write check; the read applies the same path rules.
  const dir = expandAndValidateConfigDir(raw, homedir())
  if (!dir) {
    if (!quiet) logger.warn('main-agent config dir: MAIN_AGENT_CONFIG_DIR is not a valid config dir path, keeping the shared ~/.claude')
    return null
  }
  if (!existsSync(dir)) {
    if (!quiet) logger.warn({ dir }, 'main-agent config dir: MAIN_AGENT_CONFIG_DIR does not exist, keeping the shared ~/.claude')
    return null
  }
  return dir
}

// True when an explicit MAIN_AGENT_CONFIG_DIR shows no login of its own, so
// treating it as "the operator logged in here" would start the bot as "Not
// logged in". REPORTED 2026-10-23 (Linux, v1.44): MAIN_AGENT_CONFIG_DIR pointed
// at the install user's own ~/.claude, which held no .credentials.json; the
// launcher unset the fleet token for the explicit dir and the main agent sat
// at "Not logged in" for about 10 hours. On Linux and Windows a /login writes
// <dir>/.credentials.json. Other auth set up in the dir counts as its own login
// too, so such a dir keeps its explicit handling: a non-empty primaryApiKey in
// <dir>/.claude.json, a non-empty apiKeyHelper in <dir>/settings.json, or a
// non-empty key / provider switch in that settings.json's env block. On macOS the
// login lives in the Keychain, so a file check proves nothing there and this
// always answers false (no change).
export function explicitConfigDirLacksOwnLogin(dir: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'darwin') return false
  if (existsSync(join(dir, '.credentials.json'))) return false
  const read = (file: string): Record<string, unknown> => {
    try {
      const v: unknown = JSON.parse(readFileSync(join(dir, file), 'utf8'))
      return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
    } catch { return {} }
  }
  const set = (v: unknown): boolean => typeof v === 'string' && v.trim() !== ''
  const settings = read('settings.json')
  const env = settings.env && typeof settings.env === 'object' ? settings.env as Record<string, unknown> : {}
  const ownAuth = set(read('.claude.json').primaryApiKey) || set(settings.apiKeyHelper)
    || ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX']
      .some((k) => set(env[k]))
  return !ownAuth
}

// The main agent's CLAUDE_CONFIG_DIR when the rotation side-car
// (store/claude-plans-state.json, PR2c) has recorded an active plan for it.
//
// Unlike the isolated credential-less dir above, a plan's configDir carries
// its OWN real login -- the operator ran `claude setup-token` into it
// directly (design 6.5/4, same as the per-agent resolveAgentConfigDir path).
// So this behaves like an EXPLICIT dir, not an isolated one: the caller
// (main-agent-isolated-config.mjs) must NOT inject the fleet token here,
// exactly as it would not for resolveMainAgentConfigDir()'s result.
//
// Gated the same way rotation itself is gated (design 6.2): only applies
// when MAIN_AGENT_ISOLATED_CONFIG=1 AND 2+ plans are registered. Below
// either threshold this returns null even if a stale activePlanByAgent entry
// exists on disk, so turning rotation off (or dropping back to one plan)
// cannot strand the main agent on a dir nobody is maintaining anymore.
// Shared by both resolveMainAgentRotatedConfigDir and
// resolveMainAgentRotatedTokenSecretId, so the two can never gate differently.
function resolveActiveMainPlan(): ReturnType<typeof getClaudePlan> {
  let isolationEnabled = false
  try { isolationEnabled = String(getEffectiveSettingValue('MAIN_AGENT_ISOLATED_CONFIG')) === '1' } catch { return null }
  if (!isolationEnabled) return null

  if (readClaudePlans().length < 2) return null

  const activeId = readClaudePlansState().activePlanByAgent[MAIN_AGENT_ID]
  if (!activeId) return null

  return getClaudePlan(activeId)
}

export function resolveMainAgentRotatedConfigDir(): string | null {
  return resolveActiveMainPlan()?.configDir ?? null
}

// The main agent's token-mode rotation counterpart: the vault secret id
// holding the active plan's raw CLAUDE_CODE_OAUTH_TOKEN, when the active plan
// is token-mode (ClaudePlan.tokenSecretId set) rather than configDir-mode.
// Every token-mode plan shares the SAME generic isolated CLAUDE_CONFIG_DIR
// (ensureMainAgentIsolatedConfigDir) -- this resolver answers ONLY "which
// token", never "which dir". See ClaudePlan.tokenSecretId for why token-mode
// exists at all (2026-09-12 incident: a configDir-mode plan registered but
// never actually logged into, on a remote host, wedged the main session on an
// interactive OAuth-code prompt no headless session can complete).
export function resolveMainAgentRotatedTokenSecretId(): string | null {
  return resolveActiveMainPlan()?.tokenSecretId ?? null
}

// Shared provisioning core for BOTH the sub-agents (ensureIsolatedChannelConfigDir)
// and the main agent (ensureMainAgentIsolatedConfigDir) -- one code path so the
// two can never diverge. `cfg` is the isolated CLAUDE_CONFIG_DIR to create; `cwd`
// is the agent's project dir stamped into its own installed_plugins.json; `name`
// is used for logs only.
// Write JSON through a temp file + rename, so a Claude Code process reading
// the file concurrently sees either the old content or the new one, never a
// half-written one. The temp name carries the pid so two provisions racing on
// the same dir cannot truncate each other's staging file.
//
// The mode is carried over deliberately. A plain writeFileSync writes THROUGH
// the existing inode and keeps its permissions; tmp + rename replaces the file
// with a NEW inode, which would silently take the umask default and relax an
// 0600 config to 0644. That matters here: some isolated .claude.json files are
// 0600, and their mcpServers entries carry env blocks with credentials -- and
// this reconcile is exactly the path that starts rewriting the file regularly.
// Fall back to 0600 (not the umask) when the target does not exist yet, since
// the content class is the same either way.
function writeJsonAtomic(path: string, value: unknown, opts: { groupShared?: boolean; configDir?: string } = {}): void {
  const text = JSON.stringify(value, null, 2) + '\n'
  // A per-user agent's config is written by the ROUTER but read by the AGENT, and
  // they are different OS users. An atomic write hands the new file to whoever ran
  // it, so a plain 0600 silently locks the agent out of its own config -- Claude
  // Code then cannot read it, writes a brand-new profile, and the freshly stamped
  // consent flags are gone. Measured 2026-08-19 on korall: three restarts, three
  // fresh 8-key profiles, and the login picker every time with a valid token in
  // the environment. Group-shared writes keep both sides able to read and write.
  if (opts.groupShared) return writePerUserAgentFile(path, text, opts.configDir)
  let mode = 0o600
  try { mode = statSync(path).mode & 0o777 } catch { /* new file -> see above */ }
  const tmp = `${path}.tmp-${process.pid}`
  // Always a file made here and now (AGENTCFGLINK1224).
  rmSync(tmp, { force: true })
  writeFileSync(tmp, text, { mode, flag: 'wx' })
  renameSync(tmp, path)
}

// STAMPMODE1224: the launch stamps' write. 0600 everywhere, except in a per-user agent's OWN isolated config dir
// (`perUserOwnDir`), where the agent has to read the file: the shared ~/.claude.json and an operator's dir stay closed.
function writeStampedClaudeJson(path: string, data: unknown, perUserOwnDir: boolean): void {
  const text = JSON.stringify(data, null, 2) + '\n'
  if (perUserOwnDir) writePerUserAgentFile(path, text)
  else atomicWriteFileSync(path, text, { mode: 0o600 })
}

function readStampedClaudeJson(path: string, perUser: boolean, perUserOwnDir: boolean): string {
  return perUserOwnDir ? readClaudeJsonForAgent(path) : readAgentConfigFile(path, perUser)
}

/** Whether the launch runs a per-user agent on its OWN isolated dir; a configured dir is the operator's (STAMPMODE1224). */
export function isPerUserOwnConfigDir(name: string, claudeConfigDir: string | null): boolean {
  return claudeConfigDir === agentIsolatedConfigDir(name) && readAgentRunAsUser(name) != null
}

// STAMPMODE1224: a refused write into a per-user agent's config dir keeps the file it has now, and the launch goes on; a
// same-user agent's failed write is handled where it was.
function keepOnRefusal(perUser: boolean, name: string, path: string, write: () => void): void {
  try {
    write()
  } catch (err) {
    if (!perUser) throw err
    logger.warn({ err, name, path }, 'isolated-config: could not write a per-user agent\'s file, the old one stays (STAMPMODE1224)')
  }
}

// AGENTCFGLINK1224: in a per-user agent's (runAsUser) config dir the router works on that agent's own regular files only,
// never through a link. A same-user agent keeps the behaviour it had.
export function dropAgentConfigLinks(cfg: string, name: string): void {
  const own = ['settings.json', '.claude.json', INHERITED_MCP_FILE, 'plugins', 'plugins/known_marketplaces.json', 'plugins/installed_plugins.json']
  // A parent comes before what is in it.
  for (const path of [cfg, ...own.map((entry) => join(cfg, entry))]) {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) continue
    rmSync(path, { force: true })
    logger.warn({ name, path }, 'isolated-config: dropped an unexpected link in a per-user agent\'s config dir (AGENTCFGLINK1224)')
  }
}

// MCPWRITEGATE1104 D4: which servers of an isolated .claude.json the dashboard copied from the shared config. Kept in
// a file of its own next to .claude.json (Claude Code owns and rewrites .claude.json; an extra key there is not ours to
// rely on). A missing or unreadable file is an empty set: nothing is then provably inherited.
export const INHERITED_MCP_FILE = '.marveen-mcp-inherited.json'
// Seeded into every agent before the provenance file existed, with a "/" root: removable without a record.
const LEGACY_INHERITED_MCP_NAMES = new Set(['Filesystem'])

function readInheritedMcpNames(cfgDir: string, perUser: boolean): Set<string> {
  try {
    const parsed = JSON.parse(readAgentConfigFile(join(cfgDir, INHERITED_MCP_FILE), perUser)) as { servers?: unknown }
    return new Set(Array.isArray(parsed.servers) ? parsed.servers.filter((x): x is string => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}

function writeInheritedMcpNames(cfgDir: string, names: Set<string>, perUser: boolean): void {
  try {
    writeJsonAtomic(join(cfgDir, INHERITED_MCP_FILE), { servers: [...names].sort() }, { groupShared: perUser })
  } catch (err) {
    logger.warn({ err, cfgDir }, 'isolated-config: could not write the inherited-MCP record')
  }
}

// PLUGINCODEWRITE1104 (Samu 68214): a config-dir link is right only when it points at its own target. Any other
// symlink (one a sub-agent redirected at /tmp/evil, by a tool call or a script) is replaced at the next spawn, so a
// retargeted cache/marketplaces/agents/skills/hooks link does not survive a respawn. Not a text gate: it also covers
// what the db-write-gate's command-text reading cannot see.
export function linkPointsAt(link: string, target: string): boolean {
  try { return resolve(dirname(link), readlinkSync(link)) === resolve(target) } catch { return false }
}

// Fill mcpServers gaps in an ALREADY provisioned isolated .claude.json from the
// shared ~/.claude.json.
//
// Why this exists (issue #834): the isolated .claude.json is seeded from a full
// copy of the shared one ONLY on first provision. Every later spawn just makes
// sure hasCompletedOnboarding stays set, so the server list is frozen at its
// first-seed snapshot -- an MCP server added to ~/.claude.json afterwards
// reaches brand-new agents but never an existing one, silently: the agent just
// lacks the tool, with no error anywhere. Rolling one out to a running fleet
// then needs a manual per-agent backfill, and that only fixes the current set.
//
// ADDITIVE ONLY, deliberately. This is a gap-fill, not a two-way sync:
//   - a server missing from the isolated file is copied in,
//   - an entry that already exists is NEVER overwritten -- Claude Code owns its
//     evolved state, and a per-agent scoping decision must survive,
//   - a server removed from the shared config is left in place (one exception since MCPWRITEGATE1104 D4: a server
//     provably copied from the shared config, see readInheritedMcpNames below),
//   - a non-object mcpServers on either side means we do not touch it at all,
//     because we cannot merge what we do not understand.
//
// AND NEVER ACROSS A SCOPE COLLISION (2026-09-05, measured 12-hour outage).
// Claude Code resolves `local` scope (.claude.json) BEFORE `project` scope
// (<cwd>/.mcp.json). Copying a shared entry whose name the agent already defines
// in its own .mcp.json therefore does not fill a gap -- it SHADOWS the agent's
// definition with the router's, credentials included. The failure is silent and
// total: our shared `cortex` entry carried a token that is valid for the router
// and unknown to the server, so every agent session that started after the
// write-back answered the handshake with 401 and registered ZERO cortex tools,
// while its own .mcp.json looked perfectly correct and the backend was healthy.
// A restart never helped -- startup is what writes the shadow back. Two agents
// lost the toolset for ~12 hours; the two whose sessions predated the write-back
// kept working, which is what made it read as flaky client-side registration
// instead of a config collision.
// A name the agent already owns at project scope is NOT a gap. Skip it.
// Returns true if the caller should persist `cur`.
function reconcileMcpServers(
  cur: Record<string, unknown>,
  sharedDot: string,
  name: string,
  cwd: string,
  cfgDir: string | null = null,
  perUser = false,
): boolean {
  if (!existsSync(sharedDot)) return false
  let shared: Record<string, unknown>
  try { shared = JSON.parse(readFileSync(sharedDot, 'utf-8')) as Record<string, unknown> }
  catch { return false } // unparseable shared config -> leave the isolated one alone
  if (!isPlainObject(shared.mcpServers)) return false
  // An existing but non-object mcpServers is not ours to repair.
  if ('mcpServers' in cur && !isPlainObject(cur.mcpServers)) {
    logger.warn({ name }, 'isolated-config: mcpServers is not an object, skipping reconcile')
    return false
  }
  const own = isPlainObject(cur.mcpServers) ? cur.mcpServers : {}
  const projectScoped = projectScopedServerNames(cwd)
  // MCPOROKLES923: a sub-agent gap-fills ONLY servers on the inheritable list
  // (mcp-inheritance.ts). Additive as before: nothing the agent already has is
  // removed. The main agent is exempt -- its config mirrors the operator's own.
  const allowed = name === MAIN_AGENT_ID ? null : readInheritableMcpServerNames()
  const added: string[] = []
  const shadowed: string[] = []
  const notInherited: string[] = []
  for (const [key, def] of Object.entries(shared.mcpServers)) {
    if (key in own) continue
    // Both reasons are judged independently and BOTH are logged: an unlisted
    // server the agent also owns at project scope is a list refusal AND a
    // collision. Recording only the first reason hid the collision trace the
    // 2026-09-05 rule exists to leave.
    const unlisted = allowed !== null && !allowed.has(key)
    const collides = projectScoped.has(key)
    if (unlisted) notInherited.push(key)
    if (collides) shadowed.push(key)
    if (unlisted || collides) continue
    own[key] = def
    added.push(key)
  }
  logNotInherited(name, 'gap-fill', notInherited)
  // MCPWRITEGATE1104 D4 (Samu 68033): the one exception to "additive only". A server this reconcile or the seed
  // provably copied FROM the shared config (the provenance file next to .claude.json) is taken back out once the
  // shared config no longer has it. An entry with no such record is the
  // agent's own (e.g. a voice server it was given by hand) and is never removed, with one named exception: the
  // filesystem server, which the pre-provenance seeds copied into every agent with a "/" root.
  const removed: string[] = []
  if (name !== MAIN_AGENT_ID && cfgDir) {
    const inherited = readInheritedMcpNames(cfgDir, perUser)
    const before = inherited.size
    // A server taken out of a per-user agent's file (per-user-claude-json.ts) and then given to it by hand is its own.
    if (perUser) for (const key of inherited) if (!(key in own)) inherited.delete(key)
    for (const key of Object.keys(own)) {
      const provable = inherited.has(key) || LEGACY_INHERITED_MCP_NAMES.has(key)
      // gone from the shared config only: a narrowed inheritable list leaves existing agents alone (MCPOROKLES923)
      const stillShared = key in (shared.mcpServers as Record<string, unknown>)
      if (provable && !stillShared) {
        delete own[key]
        inherited.delete(key)
        removed.push(key)
      }
    }
    for (const key of added) inherited.add(key)
    if (removed.length > 0 || inherited.size !== before || added.length > 0) writeInheritedMcpNames(cfgDir, inherited, perUser)
    if (removed.length > 0) {
      logger.info({ name, removed }, 'isolated-config: removed inherited MCP servers that left the shared config')
    }
  }
  if (removed.length > 0) cur.mcpServers = own
  // Log the skips even when nothing was added: a silent skip is how this class
  // of bug stays invisible, and the name alone tells the next reader where the
  // agent's real definition lives.
  if (shadowed.length > 0) {
    logger.info(
      { name, shadowed },
      'isolated-config: skipped shared MCP servers the agent already defines in its own .mcp.json',
    )
  }
  if (added.length === 0) return removed.length > 0
  cur.mcpServers = own
  logger.info({ name, added }, 'isolated-config: added missing MCP servers from the shared config')
  return true
}

// Drop from a to-be-written config every mcpServers entry whose name the agent
// already owns at project scope. Used on the FIRST-SEED path, where the whole
// shared config is copied: without this the very first launch of a new agent
// starts out shadowed, which is the same outage as the gap-fill one, just
// earlier. Mutates `cfg` in place.
// `alreadyRemoved` are names an earlier filter (the inheritable list) took out of
// `cfg` first; any of them the agent owns at project scope is still a collision
// and is logged as one, so the trace does not depend on which rule ran first.
function stripProjectScopedCollisions(
  cfg: Record<string, unknown>,
  cwd: string,
  name: string,
  alreadyRemoved: readonly string[] = [],
): void {
  const projectScoped = projectScopedServerNames(cwd)
  if (projectScoped.size === 0) return
  const dropped: string[] = alreadyRemoved.filter((key) => projectScoped.has(key))
  if (isPlainObject(cfg.mcpServers)) {
    for (const key of Object.keys(cfg.mcpServers)) {
      if (projectScoped.has(key)) { delete (cfg.mcpServers as Record<string, unknown>)[key]; dropped.push(key) }
    }
  }
  if (dropped.length > 0) {
    logger.info(
      { name, dropped },
      'isolated-config: seed dropped shared MCP servers the agent defines in its own .mcp.json',
    )
  }
}

// Server names the agent already gets from its own project-scope <cwd>/.mcp.json.
// A missing or unreadable file is not an error here: it just means the agent has
// no project-scope servers, so nothing can collide.
function projectScopedServerNames(cwd: string): Set<string> {
  try {
    const parsed = JSON.parse(readFileSync(join(cwd, '.mcp.json'), 'utf-8')) as Record<string, unknown>
    if (!isPlainObject(parsed.mcpServers)) return new Set()
    return new Set(Object.keys(parsed.mcpServers))
  } catch {
    return new Set()
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

// Env names that decide WHICH account or endpoint Claude Code talks to. The
// isolated provisioning copies the shared ~/.claude/settings.json `env` into
// every isolated settings.json, and that copy stays on purpose: some installs
// route the fleet through it deliberately (an API key or a compatible
// endpoint). What must not happen is that it does so SILENTLY: one of these
// names in the shared file moves every isolated agent off its own setup-token
// onto that key or endpoint (billing, quota), and nothing on the agent says so.
export const SHARED_ENV_AUTH_KEYS: readonly string[] = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN',
]

/** The auth-path names an `env` block carries, in SHARED_ENV_AUTH_KEYS order.
 *  Names only: the values are never read into the result. Own properties only,
 *  so a prototype name can never count as present. */
export function authKeysInEnv(env: unknown): string[] {
  if (!isPlainObject(env)) return []
  return SHARED_ENV_AUTH_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(env, k))
}

function readSharedSettingsEnv(): unknown {
  try {
    return (JSON.parse(readFileSync(join(homedir(), '.claude', 'settings.json'), 'utf-8')) as { env?: unknown }).env
  } catch {
    return undefined
  }
}

/**
 * Dashboard side of the start-time warning: the auth-path names the shared env
 * copies into this agent's isolated config dir, or [] when the agent does not
 * run on one. Read from the files, not from a start-time record, so the
 * warning survives a dashboard restart and clears itself once the shared file
 * no longer carries the name. An agent on a configured config dir or plan is
 * not provisioned from the shared file, so it never gets the warning.
 */
export function sharedEnvAuthKeysCopiedTo(name: string): string[] {
  let cfg: string | null
  if (name === MAIN_AGENT_ID) {
    if (resolveMainAgentConfigDir()) return []
    cfg = mainAgentConfigDirIfSeparate()
  } else {
    // A token-plan agent (SUBPLANTOKEN1110) runs in its own isolated dir, provisioned from the shared file like
    // the fleet-token agents, so it keeps the warning; a configured dir or a configDir plan does not.
    const resolved = resolveAgentConfigDir(name)
    if (resolved.configDir && !resolved.tokenSecretId) return []
    cfg = join(agentDir(name), '.claude-config')
  }
  if (!cfg) return []
  const shared = authKeysInEnv(readSharedSettingsEnv())
  if (!shared.length) return []
  let own: unknown
  try {
    own = (JSON.parse(readAgentConfigFile(join(cfg, 'settings.json'), readAgentRunAsUser(name) != null)) as { env?: unknown }).env
  } catch {
    return []
  }
  const present = new Set(authKeysInEnv(own))
  return shared.filter((k) => present.has(k))
}

// HOOKSTRIPOWNDIR1206: the keys the #1305 hook strip and the ENVRELAXGATE1104 follow-up drop from an isolated
// settings.json (provisionIsolatedConfigDir below deletes the same two).
const OWN_CONFIG_DIR_STRIPPED_KEYS = ['hooks', 'disableAllHooks'] as const

// HOOKSTRIPOWNDIR1206: an agent whose agent-config.json (or plan) sets claudeConfigDir to its OWN isolated dir
// (agents/<name>/.claude-config) never reaches provisionIsolatedConfigDir: the launcher treats every configured dir
// as operator-owned and skips the auto-isolation. So the hook strip never ran on it, and a settings.json written
// before #1305 kept the old user-global hooks next to the project-scope ones: every gate fired twice (measured
// 2026-12-06 on dipike, a custom-provider agent configured this way: 7 hooks double-registered). Only that dir is
// touched: any other configured dir is an operator login dir whose hooks are the operator's own. Returns true
// when the file was rewritten.
export function stripHookKeysFromOwnConfigDir(name: string, configDir: string): boolean {
  const own = agentIsolatedConfigDir(name)
  const perUser = readAgentRunAsUser(name) != null
  // A configured dir skips provisioning, so the own dir's links are dropped here, before the real paths are compared
  // (AGENTCFGLINKB1224).
  if (perUser) dropAgentConfigLinks(own, name)
  let same = false
  try { same = realpathSync(configDir) === realpathSync(own) } catch { same = false }
  if (!same) return false
  const path = join(own, 'settings.json')
  let parsed: unknown
  try { parsed = JSON.parse(readAgentConfigFile(path, perUser)) } catch { return false }
  if (!isPlainObject(parsed)) return false
  const dropped = OWN_CONFIG_DIR_STRIPPED_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(parsed, k))
  if (dropped.length === 0) return false
  for (const k of dropped) delete parsed[k]
  try {
    writeJsonAtomic(path, parsed, { groupShared: perUser })
  } catch (err) {
    logger.warn({ err, name, path }, 'configured-config-dir: could not rewrite the own settings.json without its hook keys')
    return false
  }
  // Key names only: a settings.json may hold secrets.
  logger.info({ name, path, keys: dropped }, 'configured-config-dir: dropped hook keys from the agent\'s own config dir (HOOKSTRIPOWNDIR1206)')
  return true
}

function provisionIsolatedConfigDir(
  cfg: string,
  cwd: string,
  providerType: ChannelProviderType | null,
  name: string,
  extraPluginIds: string[] = [],
): string | null {
  try {
    const realClaude = join(homedir(), '.claude')
    if (!existsSync(realClaude)) return null
    const perUserAgent = readAgentRunAsUser(name) != null
    if (perUserAgent) dropAgentConfigLinks(cfg, name)
    const ownPerUserDir = isPerUserOwnConfigDir(name, cfg)
    const cfgShared = ownPerUserDir && readyPerUserDir(name, cfg)
    if (!ownPerUserDir) mkdirSync(cfg, { recursive: true })

    // 1. Symlink every top-level ~/.claude entry except the ones we own or that
    //    must stay out of the isolated dir (.credentials.json -- see header). A
    //    stale non-symlink (e.g. a prior copy, or a .credentials.json left by an
    //    earlier build) is removed so it can never shadow the env-var auth.
    // A per-user agent cannot follow a symlink into the router's private home:
    // `~/.claude/.claude.json` is 0600 and owned by the router's user, so the
    // agent reads nothing, Claude Code writes a brand-new profile, and every
    // consent flag the provisioner just stamped is gone -- which is exactly how
    // an otherwise correctly authenticated agent lands on the login picker
    // (measured on korall, 2026-08-19). It needs a REAL file of its own here.
    // Defensively drop the Anthropic credential from a .credentials.json that
    // an older build may have symlinked/copied here, so the env-var token is
    // the only auth source. Claude Code also keeps remote MCP servers' OAuth
    // tokens (mcpOAuth) in this file, so only those keys survive: deleting
    // the whole file logged an agent out of its OAuth MCP servers on every
    // spawn (MCPOAUTHWIPE1119).
    // An own_team agent is the exception: its .credentials.json IS its own
    // /login credential, written here by `claude auth login`, and deleting it
    // on every spawn logs the agent out (OWNTEAMCREDWIPE1008).
    // This runs whether or not the shared dir holds a .credentials.json: the
    // Linux credentials-guard renames that file, and a macOS host never has one
    // (ISOCREDSCRUB1119).
    if (readAgentAuthMode(name) !== 'own_team') {
      const stale = join(cfg, '.credentials.json')
      // A per-user agent runs as another OS user: a rewrite by the router
      // would hand the file to the router's user at 0600 and lock the agent
      // out of it (see writeJsonAtomic), so it keeps the whole-file removal.
      if (perUserAgent) {
        try { rmSync(stale, { force: true }) } catch { /* absent */ }
      } else {
        scrubIsolatedCredentialsFile(stale, name)
      }
    }
    for (const entry of readdirSync(realClaude)) {
      if (ISOLATED_CONFIG_SKIP.has(entry) || (perUserAgent && entry === '.claude.json')) continue
      const link = join(cfg, entry)
      let needsLink = true
      try {
        if (lstatSync(link).isSymbolicLink() && linkPointsAt(link, join(realClaude, entry))) needsLink = false
        else rmSync(link, { recursive: true, force: true })
      } catch { /* absent -> create */ }
      if (needsLink) {
        try { symlinkSync(join(realClaude, entry), link) }
        catch (err) { logger.warn({ err, entry, name }, 'isolated-config: symlink failed') }
      }
    }

    // 2. Own settings.json: copy the shared one (keeps hooks etc.) but force
    //    enabledPlugins to this agent's own provider only (all other channel
    //    plugins false), matching the spawn-time scope decision.
    const sharedSettings = join(realClaude, 'settings.json')
    let settings: Record<string, unknown> = {}
    if (existsSync(sharedSettings)) {
      try { settings = JSON.parse(readFileSync(sharedSettings, 'utf-8')) as Record<string, unknown> }
      catch { settings = {} }
    }
    // #1305: hooks never ride the clone. Fleet hooks live in the PROJECT scope
    // (tracked <root>/.claude/settings.json for the main agent, agents/<n>/
    // .claude/ for sub-agents), which Claude Code loads by cwd regardless of
    // CLAUDE_CONFIG_DIR. Copying the shared file's hooks here is what made the
    // isolated dirs carry a second, derived copy of the user-global entries --
    // it double-fired every gate (measured 2026-09-04: two identical
    // PROVENANCE-KAPU blocks per prompt) and made the global file look load-
    // bearing when it was not.
    delete settings.hooks
    // ENVRELAXGATE1104 follow-up (Dani 67912, Samu 67923): disableAllHooks never rides the clone either. In an agent's
    // config dir it switches off every gate hook the project scope registers, so a value written into the shared
    // ~/.claude/settings.json would turn the whole fleet's gates off on their next start. The agent scaffold already
    // drops it from the project-scope settings (#2497); this is the user-scope copy.
    delete settings.disableAllHooks
    // The shared env reaches this agent as is (the shared file wins for every
    // name it defines), so an auth-path name in it changes which account or
    // endpoint this agent runs on. Said out loud on every start, names only:
    // a settings.json may hold secrets, so values never land in the log.
    const copiedAuthKeys = authKeysInEnv(settings.env)
    if (copiedAuthKeys.length) {
      logger.warn({ name, path: sharedSettings, keys: copiedAuthKeys },
        'isolated-config: the shared settings env carries auth keys into this agent; it may run on that key or endpoint instead of its own token')
    }
    const scopedPlugins = scopeChannelPlugins(
      providerType,
      settings.enabledPlugins as Record<string, boolean> | undefined,
    )
    // Re-enable the co-listen extras scopeChannelPlugins just turned off. The
    // scope call exists to stop a SUB-agent fighting the main agent over the
    // same poller slot; the main agent's own declared extras are the opposite
    // case -- they are its channels, and forcing them false is what silently
    // kills the second bot on every restart.
    for (const pid of extraPluginIds) scopedPlugins[pid] = true
    // AGENTEXTRAPLUGINS1218: the agent's own non-channel plugins (agent-config.json extraPlugins). The own
    // enabledPlugins below is never inherited, so this list is the only way an agent-only plugin stays on across
    // restarts. Channel ids are refused by the reader, so this cannot undo the channel scope above.
    const ownExtraPlugins = readAgentExtraPlugins(name)
    if (ownExtraPlugins) {
      for (const pid of ownExtraPlugins) scopedPlugins[pid] = true
      logger.info({ name, plugins: ownExtraPlugins }, 'isolated-config: enabled the agent\'s extraPlugins')
    }
    settings.enabledPlugins = scopedPlugins
    // Keys the isolated file already carries that the shared file never
    // mentions must SURVIVE this rewrite. The rewrite runs on every main-agent
    // start, so a straight copy silently drops agent-only configuration. That
    // is how `statusLine` went missing three times (2026-07-28, 07-30, 08-03):
    // it is configured for the main agent alone, the shared file never names
    // it, and the symptom is invisible -- the agent starts fine, it just stops
    // reporting context usage, so nothing alerts.
    //
    // Shared wins on conflict: for every key the shared file DOES define it
    // stays the source of truth (that is the point of the copy). Target-only
    // keys are purely additive, so this cannot resurrect a key the shared file
    // deliberately changed.
    //
    // Scope: this is the shared provisioning core, so the change applies to
    // EVERY isolated config dir -- the main agent's and each sub-agent's alike
    // (ensureIsolatedChannelConfigDir and ensureMainAgentIsolatedConfigDir both
    // land here). There is no pre-existing merge anywhere to be consistent
    // with: before this commit every one of them was a pure copy.
    //
    // enabledPlugins is explicitly never inherited -- it is decided by the
    // scope call above and must not survive from the dir's own older copy.
    //
    // `env` IS inherited, deliberately (ISOCFGENV1125): it is user-level, so it
    // reaches the session's hooks too (PATH, NODE_OPTIONS, CLAUDE_CODE_PLUGIN_DIRS),
    // but no agent can write this file (db-write-gate: agents/*/.claude-config/
    // settings.json), so what survives here is the owner's own setting. The code
    // a CLAUDE_CODE_PLUGIN_DIRS entry names is guarded separately: the gate
    // reads these files and denies a sub-agent's write into every folder named.
    const ownSettingsPath = join(cfg, 'settings.json')
    if (existsSync(ownSettingsPath)) {
      try {
        const own = JSON.parse(readAgentConfigFile(ownSettingsPath, perUserAgent)) as unknown
        // A JSON array or `null` parses fine but is not a settings object;
        // spreading one would invent numeric keys instead of failing.
        if (isPlainObject(own)) {
          const inherited: string[] = []
          for (const [key, value] of Object.entries(own)) {
            // 'hooks' is excluded here too: the shared copy just dropped it
            // (#1305), so without this exclusion an isolated dir that already
            // carries the old derived hooks would inherit them right back as a
            // "target-only" key on every re-provision. 'skillOverrides' likewise: agent-config.json is its only own
            // source (merged below), so a cleared field must not come back from the last provisioned copy.
            if (key !== 'enabledPlugins' && key !== 'hooks' && key !== 'disableAllHooks' && key !== 'skillOverrides' && !(key in settings)) {
              settings[key] = value
              inherited.push(key)
            }
          }
          // Additive merges must not be silent: the whole point of this block
          // is that a key nobody can see is a key nobody can debug. Key NAMES
          // only -- a settings.json may hold secrets, so values never land in
          // the log.
          if (inherited.length) {
            logger.info({ name, path: ownSettingsPath, keys: inherited }, 'isolated-config: kept target-only settings keys')
          }
        }
      } catch (err) {
        // Deliberately loud: rewriting an unparseable own-settings file from
        // the shared one is exactly the silent-loss shape this block fixes.
        logger.warn({ err, name, path: ownSettingsPath }, 'isolated-config: unparseable own settings.json, rewriting from shared')
      }
    }
    // The agent's own skillOverrides (agent-config.json, PUT /api/agents/:name) are merged by skill name over the
    // shared ones, the agent's value winning. The key-level rule above would let the shared object replace them whole.
    const ownSkillOverrides = readAgentSkillOverrides(name)
    if (ownSkillOverrides) {
      const shared = isPlainObject(settings.skillOverrides) ? settings.skillOverrides : {}
      settings.skillOverrides = { ...shared, ...ownSkillOverrides }
    }
    // #1837: the shared copy can carry the operator's permissions.defaultMode
    // (bypassPermissions is a common operator setting), which would make a
    // strict profile's allow-list inert. Pinned AFTER the own-settings merge so
    // nothing above can bring the bypass back. The main agent has no profile.
    if (name !== MAIN_AGENT_ID) {
      let permissionMode: string | undefined
      try { permissionMode = loadProfileTemplate(resolveAgentSecurityProfile(name))?.permissionMode } catch { permissionMode = undefined }
      if (enforceStrictPermissionMode(settings, permissionMode)) {
        logger.info({ name }, 'isolated-config: strict profile, permissions.defaultMode pinned to dontAsk (#1837)')
      }
    }
    // AGENT_EFFORT_LEVEL: after the merge, so neither a stale own entry nor the shared env can override the level.
    const effort = agentEffortLevel(name)
    if (effort) setEffortEnv(settings, effort)
    // Atomic: the file's CONTENT now depends on reading its own previous
    // content back. A torn write would fail the parse on the next start, the
    // code would fall back to the shared file, and that is precisely the
    // key-loss this commit fixes.
    keepOnRefusal(perUserAgent, name, ownSettingsPath, () => writeJsonAtomic(ownSettingsPath, settings, { groupShared: perUserAgent }))

    // 3. Own plugins/ dir: symlink the heavy shared parts, own the install state.
    const pluginsDir = join(cfg, 'plugins')
    // After the config dir: its new rights are what this one is measured by.
    if (cfgShared) readyPerUserDir(name, pluginsDir)
    else mkdirSync(pluginsDir, { recursive: true })
    const sharedPlugins = join(realClaude, 'plugins')
    for (const sub of ['cache', 'marketplaces', 'data']) {
      const link = join(pluginsDir, sub)
      const target = join(sharedPlugins, sub)
      if (!existsSync(target)) continue
      let needsLink = true
      try {
        if (lstatSync(link).isSymbolicLink() && linkPointsAt(link, target)) needsLink = false
        else rmSync(link, { recursive: true, force: true })
      } catch { /* absent -> create */ }
      if (needsLink) {
        try { symlinkSync(target, link) }
        catch (err) { logger.warn({ err, sub, name }, 'isolated-config: plugin symlink failed') }
      }
    }
    const sharedKnown = join(sharedPlugins, 'known_marketplaces.json')
    if (existsSync(sharedKnown)) {
      const known = readFileSync(sharedKnown, 'utf-8')
      const ownKnown = join(pluginsDir, 'known_marketplaces.json')
      if (perUserAgent) keepOnRefusal(true, name, ownKnown, () => writePerUserAgentFile(ownKnown, known, cfg))
      else writeFileSync(ownKnown, known)
    }
    // Seed installed_plugins.json with every project-scoped install re-pointed at
    // THIS agent's cwd, so the channel plugin is registered for this project from
    // first launch (Claude Code keeps maintaining it thereafter).
    //
    // PLUGINREGCLOBBER1107: this runs on EVERY launch, so it must MERGE, not
    // overwrite. The agent's own registry is the one Claude Code maintains; a
    // plain copy of the shared file threw away every entry the shared file
    // lacked. Measured 2026-11-07: the shared registry was `{"plugins":{}}`, so
    // each channels.sh start wiped the telegram entry, Claude Code re-installed
    // the plugin DURING startup (installedAt == session start, every time), and
    // a plugin installed that late is never spawned for the session: no bun
    // child, no bot.pid, the watchdog's "plugin disappeared" grace, and a
    // service-manager restart (the recurring FAILED) unless /reload-plugins ran.
    // Rule: an id the agent's own registry already lists is kept (only its
    // project-scoped entries are re-pointed at this cwd, which repairs a stale
    // path after the install root moved or a config dir came back from a
    // backup); ids it lacks, or lists as an empty array, are added from the
    // shared file, re-pointed at this cwd. A torn or non-object own file is
    // reseeded from the shared file.
    // Consequence: a plugin REMOVED from the shared registry stays in every
    // agent's own registry, and one removed only from an agent's own registry
    // comes back at the next launch while the shared one still lists it.
    // Taking a plugin off the fleet is therefore a per-agent step, shared file
    // first (docs/agent-fleet.md, "Pluginok izolált config-mappában").
    // scripts/lib/channel-plugin-refresh.sh does not do it: it only runs
    // `claude plugin update` where a registry already lists the id.
    const sharedInstalled = join(sharedPlugins, 'installed_plugins.json')
    const ownInstalled = join(pluginsDir, 'installed_plugins.json')
    if (existsSync(sharedInstalled)) {
      try {
        type Reg = { plugins?: Record<string, Array<{ scope?: string; projectPath?: string }>>; [k: string]: unknown }
        const shared = JSON.parse(readFileSync(sharedInstalled, 'utf-8')) as Reg
        let own: Reg | null = null
        if (existsSync(ownInstalled)) {
          try {
            const parsed = JSON.parse(readAgentConfigFile(ownInstalled, perUserAgent)) as Reg
            if (isPlainObject(parsed)) own = parsed
          } catch { own = null /* torn/garbage: reseed from shared */ }
        }
        const merged: Reg = own ?? { ...shared, plugins: {} }
        if (!isPlainObject(merged.plugins)) merged.plugins = {}
        let changed = own === null || (cfgShared && !agentCanUseFile(ownInstalled, cfg))
        for (const entries of Object.values(merged.plugins!)) {
          if (!Array.isArray(entries)) continue
          entries.forEach((e, i) => {
            if (e && e.scope === 'project' && e.projectPath !== cwd) {
              entries[i] = { ...e, projectPath: cwd }
              changed = true
            }
          })
        }
        for (const [id, entries] of Object.entries(shared.plugins ?? {})) {
          const have = merged.plugins![id]
          if (Array.isArray(have) && have.length > 0) continue
          merged.plugins![id] = (Array.isArray(entries) ? entries : []).map(e =>
            e && e.scope === 'project' ? { ...e, projectPath: cwd } : e)
          changed = true
        }
        if (changed) writeJsonAtomic(ownInstalled, merged, { groupShared: perUserAgent, configDir: cfg })
      } catch (err) {
        logger.warn({ err, name }, 'isolated-config: failed to seed installed_plugins.json')
      }
    }

    // 4. Seed onboarding/consent state so the FIRST interactive launch of this
    //    fresh CLAUDE_CONFIG_DIR does not drop into Claude Code's first-run
    //    dialogs. A brand-new config dir triggers a CHAIN of interactive prompts
    //    -- "Select login method" (gated on hasCompletedOnboarding) and the
    //    per-project "allow external imports" trust dialog (gated on
    //    projects[cwd].hasTrustDialogAccepted) -- each of which blocks the
    //    channels TUI before it ever authenticates from CLAUDE_CODE_OAUTH_TOKEN
    //    (the env token works headlessly but the interactive pickers bypass it).
    //    Rather than enumerate every flag (the set grows across Claude Code
    //    versions; confirmed on 2.1.195, 2026-06-29 fleet rollout), seed the
    //    isolated .claude.json from a COPY of the already-consented shared
    //    ~/.claude.json on first provision, so every consent flag is inherited.
    //    Only seed when absent -- once Claude Code owns the file we leave its
    //    evolved state alone, just guaranteeing hasCompletedOnboarding stays set.
    try {
      // Does this agent run as its own OS user? Then everything the router writes
      // into its config dir has to stay readable AND writable for that user.
      const perUser = readAgentRunAsUser(name) != null
      const dotClaude = join(cfg, '.claude.json')
      const sharedDot = join(homedir(), '.claude.json')
      // ISOCLAUDEJSONKEEP1223: an install provisioned before .claude.json joined
      // ISOLATED_CONFIG_SKIP still holds the old symlink to ~/.claude/.claude.json,
      // and every Claude Code write would keep landing in that shared file. Turn it
      // into a real file with the content it points at now (nothing is lost), so
      // the branch below works on the agent's own copy from here on. A per-user
      // agent starts with a fresh file instead (AGENTCFGLINK1224).
      if (lstatSync(dotClaude, { throwIfNoEntry: false })?.isSymbolicLink()) {
        let linked: unknown = null
        if (!perUser) try { linked = JSON.parse(readFileSync(dotClaude, 'utf-8')) } catch { /* dangling or unparseable */ }
        rmSync(dotClaude, { force: true })
        if (isPlainObject(linked)) writeJsonAtomic(dotClaude, linked, { groupShared: perUser })
        logger.info({ name, kept: isPlainObject(linked) }, 'isolated-config: .claude.json symlink replaced by a real file')
      }
      if (!existsSync(dotClaude)) {
        let seed: Record<string, unknown> = { hasCompletedOnboarding: true }
        let notInheritedOnSeed: string[] = []
        if (existsSync(sharedDot)) {
          try { seed = JSON.parse(readFileSync(sharedDot, 'utf-8')) as Record<string, unknown> } catch { /* keep minimal */ }
        }
        seed.hasCompletedOnboarding = true
        // MCPOROKLES923: the seed copies the shared config for its consent flags,
        // NOT for its connectors: a sub-agent's seed keeps only the servers on the
        // inheritable list. The main agent is exempt (its config mirrors the
        // operator's own ~/.claude.json).
        if (name !== MAIN_AGENT_ID && isPlainObject(seed.mcpServers)) {
          const { kept, dropped } = filterInheritableMcpServers(seed.mcpServers, readInheritableMcpServerNames())
          seed.mcpServers = kept
          notInheritedOnSeed = dropped
          logNotInherited(name, 'seed', dropped)
        }
        if (perUser) dropOwnersParts(seed, dotClaude)
        // The seed is a FULL copy of the shared config, so it carries the same
        // scope-collision risk as the gap-fill below: a shared entry whose name
        // the agent owns in its own .mcp.json would arrive at local scope and
        // shadow it, credentials included. Strip those before writing.
        stripProjectScopedCollisions(seed, cwd, name, notInheritedOnSeed)
        // The seed copies the SHARED config, which carries the trust of the operator's own project dirs, not
        // necessarily of THIS agent's cwd.
        applyProjectTrustConsent(seed, cwd)
        writeJsonAtomic(dotClaude, seed, { groupShared: perUser })
        // MCPWRITEGATE1104 D4: every server the seed kept came from the shared config; record that, so a later
        // reconcile can take it back out when it leaves the shared config (and only then, and only these).
        if (name !== MAIN_AGENT_ID && isPlainObject(seed.mcpServers)) {
          writeInheritedMcpNames(cfg, new Set(Object.keys(seed.mcpServers)), perUser)
        }
      } else {
        try {
          const cur = JSON.parse(readStampedClaudeJson(dotClaude, perUser, perUser)) as Record<string, unknown>
          let dirty = cfgShared && !agentCanUseFile(dotClaude)
          if (cur.hasCompletedOnboarding !== true) {
            cur.hasCompletedOnboarding = true
            dirty = true
          }
          // TRUSTPROVISION929: on EVERY provision, not only at seed time (see applyProjectTrustConsent).
          if (applyProjectTrustConsent(cur, cwd)) dirty = true
          if (reconcileMcpServers(cur, sharedDot, name, cwd, cfg, perUser)) dirty = true
          if (dirty) keepOnRefusal(perUser, name, dotClaude, () => writeJsonAtomic(dotClaude, cur, { groupShared: perUser }))
        } catch { /* unparseable -> leave for Claude Code to recreate */ }
      }
    } catch (err) {
      logger.warn({ err, name }, 'isolated-config: failed to seed onboarding state')
    }

    return cfg
  } catch (err) {
    logger.warn({ err, name }, 'isolated-config: provisioning failed, falling back to shared ~/.claude')
    return null
  }
}

// Guarantee hasCompletedOnboarding in the SHARED ~/.claude.json.
//
// 2026-07-15 bootcamp field incident (root-caused live on the reference VPS):
// the key vanished from ~/.claude.json within ~1h of install despite
// install-linux.sh seeding it, so EVERY fresh (re)spawn of an agent on the
// shared config root parked on Claude Code's first-run "Select login method"
// picker -- looking exactly like a mass /login ejection -- while the on-disk
// credential was valid the whole time (the picker is gated ONLY on this flag;
// even a valid CLAUDE_CODE_OAUTH_TOKEN env does not bypass it, see the
// provisionIsolatedConfigDir comment above). Isolated config dirs already get
// this guarantee at provision time; this closes the same gap for the shared
// root. Called before every main-session respawn and sub-agent launch.
//
// The write is ATOMIC (tmp + rename): a non-atomic rewrite racing a live
// Claude Code process is the leading suspect for how the key got clobbered in
// the first place. An unparseable file is left alone -- Claude Code owns its
// recovery, and overwriting would destroy MCP/project state.
export function ensureSharedClaudeOnboarded(dotClaudePath: string = join(homedir(), '.claude.json')): boolean {
  try {
    if (!existsSync(dotClaudePath)) {
      atomicWriteFileSync(dotClaudePath, JSON.stringify({ hasCompletedOnboarding: true }, null, 2) + '\n', { mode: 0o600 })
      logger.info({ dotClaudePath }, 'shared-config: created ~/.claude.json with hasCompletedOnboarding')
      return true
    }
    const cur = JSON.parse(readFileSync(dotClaudePath, 'utf-8')) as Record<string, unknown>
    if (cur.hasCompletedOnboarding === true) return false
    cur.hasCompletedOnboarding = true
    atomicWriteFileSync(dotClaudePath, JSON.stringify(cur, null, 2) + '\n', { mode: 0o600 })
    logger.warn({ dotClaudePath }, 'shared-config: re-seeded missing hasCompletedOnboarding (prevents the first-run "Select login method" picker)')
    return true
  } catch (err) {
    logger.warn({ err, dotClaudePath }, 'shared-config: could not guarantee hasCompletedOnboarding (unparseable or unwritable ~/.claude.json)')
    return false
  }
}

// #1904: the git toplevel that contains `dir`, or null when there is none
// (not a repo, git missing, timeout, any error): the caller then stamps what it
// stamped before. Runs git directly (no shell), bounded, with the inherited
// GIT_DIR / GIT_WORK_TREE dropped so a hook-time env cannot point it at another
// repo. `run` is the seam for tests.
export function gitToplevelFor(
  dir: string,
  run: (dir: string) => string = (d) => {
    const env = { ...process.env }
    delete env.GIT_DIR
    delete env.GIT_WORK_TREE
    return execFileSync('git', ['-C', d, 'rev-parse', '--show-toplevel'], {
      timeout: 3000, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], env,
    })
  },
): string | null {
  try {
    const out = run(dir).trim()
    return out ? out : null
  } catch {
    return null
  }
}

// #1904 (review of #1911): the key to stamp beside an agent dir, or null. It is
// the install root, resolved, and only when the install root IS a git toplevel
// (a git-checkout install). A tarball install, even one under a home that is a
// git repo, gets null: git would answer with the home, which is not ours. git
// prints the toplevel resolved (symlinks followed, measured), so it is compared
// with realpath(PROJECT_ROOT); a GIT_WORK_TREE or GIT_DIR that leaked through
// answers another path and simply does not match. Looked up ONCE per process
// and root: the lookup is a synchronous git call, and per agent start it held
// the dashboard's event loop for tens of ms, up to the 3 s timeout on a hung git.
const installRootTrustCache = new Map<string, string | null>()
export function installRootTrustKey(
  root: string = PROJECT_ROOT,
  lookup: (dir: string) => string | null = gitToplevelFor,
): string | null {
  const cached = installRootTrustCache.get(root)
  if (cached !== undefined) return cached
  let key: string | null = null
  try {
    const real = realpathSync(root)
    key = lookup(root) === real ? real : null
  } catch {
    key = null
  }
  installRootTrustCache.set(root, key)
  return key
}

// The in-memory core of stampProjectTrustForDir below, shared with the provisioner, which already holds the parsed
// config (no second read-modify-write of the same file).
//
// TRUSTPROVISION929: the provisioner inherited projects[cwd].hasTrustDialogAccepted only through the first seed. Its
// existing-file branch maintained hasCompletedOnboarding and the MCP servers, never the folder trust. A sub-agent's
// launch stamps the trust itself (stampProjectTrustForDir); the MAIN agent comes up via channels.sh and does not pass
// there, so once the flag was gone from its isolated .claude.json, only an answered dialog could bring it back.
//
// Mutates `data` in place and does no write. Returns true when something changed, for the caller's dirty flag.
export function applyProjectTrustConsent(
  data: Record<string, unknown>,
  projectDir: string,
  toplevel: string | null = null,
): boolean {
  const dirs = new Set<string>([projectDir])
  try { dirs.add(realpathSync(projectDir)) } catch { /* dir may not resolve yet */ }
  if (toplevel) dirs.add(toplevel)
  const projects: Record<string, unknown> =
    (data.projects && typeof data.projects === 'object' && !Array.isArray(data.projects))
      ? data.projects as Record<string, unknown>
      : {}
  let changed = false
  for (const dir of dirs) {
    const base = (projects[dir] && typeof projects[dir] === 'object')
      ? projects[dir] as Record<string, unknown>
      : {}
    if (base.hasTrustDialogAccepted === true && base.hasCompletedProjectOnboarding === true) continue
    projects[dir] = {
      ...base,
      hasTrustDialogAccepted: true,
      hasCompletedProjectOnboarding: true,
      projectOnboardingSeenCount: Math.max(1, Number(base.projectOnboardingSeenCount) || 0),
    }
    changed = true
  }
  if (changed) data.projects = projects
  return changed
}

// Pre-accept the PER-PROJECT first-run consent for an agent's working dir in
// the config root the session will boot from. Claude Code keys the "Do you
// trust the files in this folder?" dialog on projects[<cwd>].hasTrustDialogAccepted
// in <config root>/.claude.json -- a GLOBAL hasCompletedOnboarding does not
// cover it. The main session gets this via the channels.sh startup guard and
// the generation workers stamp it themselves (agent-worker.ts), but a normal
// sub-agent launch never did: on the ORIGIN fleet every agents/<name> dir was
// trusted interactively long ago, so the gap only bites on a FRESH install,
// where every newly created agent parks on the trust dialog forever and its
// scheduled tasks pile up as pending retries (Oligo2000 VPS, 2026-07-22).
//
// Stamps both the given dir and its realpath (macOS /var vs /private/var,
// symlinked homes) since Claude Code keys trust by the resolved path. Write is
// atomic and only performed on actual change, so a live Claude Code process
// racing us never sees a torn file and an already-stamped launch is a no-op.
//
// #1904: on a git-checkout install it also stamps the INSTALL ROOT. Claude Code
// decides whether to honour a project's .claude/settings.json permissions.allow
// by the trust of the git root, not of the cwd: with only agents/<name> stamped
// it prints "Ignoring N permissions.allow entries ... this workspace has not
// been trusted", so a strict-profile (dontAsk) agent lost its whole allow-list
// and could only read. Only the install root is ever added (installRootTrustKey),
// never the git root of the agent dir itself: that can lie outside the install
// (a tarball install under a dotfiles-repo home, an agents/<name> symlinked into
// another repository), and stamping it would accept a foreign directory's
// settings hooks and .mcp.json without the trust question (review of #1911).
export function stampProjectTrustForDir(
  dotClaudePath: string,
  projectDir: string,
  toplevel: string | null = installRootTrustKey(),
  perUser = false,
  perUserOwnDir = false,
): boolean {
  try {
    let data: Record<string, unknown> = {}
    if (existsSync(dotClaudePath)) {
      data = JSON.parse(readStampedClaudeJson(dotClaudePath, perUser, perUserOwnDir)) as Record<string, unknown>
    }
    let changed = false
    if (data.hasCompletedOnboarding !== true) {
      data.hasCompletedOnboarding = true
      changed = true
    }
    if (applyProjectTrustConsent(data, projectDir, toplevel)) changed = true
    if (!changed) return false
    writeStampedClaudeJson(dotClaudePath, data, perUserOwnDir)
    logger.info({ dotClaudePath, projectDir, toplevel }, 'project-trust: stamped folder-trust consent for agent dir')
    return true
  } catch (err) {
    // Unparseable/unwritable file: leave it to Claude Code (same policy as
    // ensureSharedClaudeOnboarded). The scheduler's first-run gate + the
    // channel-monitor's dialog answering remain the runtime backstop.
    logger.warn({ err, dotClaudePath, projectDir }, 'project-trust: could not stamp trust flags (agent may park on the folder-trust dialog)')
    return false
  }
}

// Pre-answer Claude Code's "allow external imports" dialog for the install dir
// with the verdict its default "No" writes (card 9b419139). The ROOT CLAUDE.md
// (PROJECT_ROOT) is an ancestor of every agents/<name> dir, so each sub-agent
// loads it, and an @import in it that points outside agents/<name> is an
// EXTERNAL include for that agent. Claude Code keys the two flags on the
// project path the import belongs to (the install dir, the git root the agent
// dir sits in), NOT on the agent cwd -- measured 2026-09-28 on the fleet's
// .claude.json files. With WarningShown unset the first session after such an
// import parks on the dialog, and a message typed into the pane meanwhile is
// lost (measured 2026-09-28). A running session rewrites its
// .claude.json from memory and would clobber an on-disk edit, so this runs at
// SPAWN, like stampProjectTrustForDir.
//
// Claude Code reads the entry under the REALPATH of the git root it starts in:
// launched from a symlinked dir (and from a subdir of it), `claude mcp add
// --scope local` wrote projects[<realpath of the git root>], never the
// symlink spelling (measured 2026-10-18, Claude Code 2.1.302, Linux). So the
// stamp goes on the realpath key only; the given path is one spelling of it.
// An explicit earlier choice under EITHER spelling (an operator's "Yes", or the
// dialog's own answer) is kept: nothing is stamped and the file is not
// rewritten. On macOS the tmp dir itself is a symlink (/var -> /private/var).
// The caller passes an isolated per-agent config root only: the shared
// ~/.claude.json is also the main agent's, and the main agent (channels.sh,
// cwd = PROJECT_ROOT) needs its import.
export function stampExternalIncludesDeclined(dotClaudePath: string, projectDir: string): boolean {
  try {
    let data: Record<string, unknown> = {}
    if (existsSync(dotClaudePath)) {
      data = JSON.parse(readFileSync(dotClaudePath, 'utf-8')) as Record<string, unknown>
    }
    let readKey = projectDir
    try { readKey = realpathSync(projectDir) } catch { /* dir may not resolve yet: the given path */ }
    const projects: Record<string, unknown> =
      (data.projects && typeof data.projects === 'object' && !Array.isArray(data.projects))
        ? data.projects as Record<string, unknown>
        : {}
    const entry = (key: string): Record<string, unknown> =>
      (projects[key] && typeof projects[key] === 'object') ? projects[key] as Record<string, unknown> : {}
    if (entry(projectDir).hasClaudeMdExternalIncludesWarningShown === true) return false
    if (entry(readKey).hasClaudeMdExternalIncludesWarningShown === true) return false
    projects[readKey] = {
      ...entry(readKey),
      hasClaudeMdExternalIncludesWarningShown: true,
      hasClaudeMdExternalIncludesApproved: false,
    }
    data.projects = projects
    atomicWriteFileSync(dotClaudePath, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
    logger.info({ dotClaudePath, projectDir, key: readKey }, 'external-includes: stamped the declined verdict for the install dir')
    return true
  } catch (err) {
    // Same policy as stampProjectTrustForDir: leave an unparseable/unwritable
    // file to Claude Code; the dialog then shows once and "No" persists.
    logger.warn({ err, dotClaudePath, projectDir }, 'external-includes: could not stamp (a fresh session may park on the allow-external-imports dialog)')
    return false
  }
}

// Pre-approve a custom ANTHROPIC_API_KEY in a config root's .claude.json so
// Claude Code's "Detected a custom API key" TUI prompt never renders in
// --channels (non-interactive) mode.
//
// Root cause: when a custom provider uses authHeader=x-api-key, agent-process
// exports ANTHROPIC_API_KEY. The Claude Code TUI treats ANTHROPIC_API_KEY as
// an approval-required key (it shows "Detected a custom API key in your
// environment / Do you want to use this API key?"). In --channels mode this
// dialog cannot be answered interactively, so the agent parks on "Not logged
// in". The ANTHROPIC_AUTH_TOKEN (Bearer) path has no such gate.
//
// Fix: mirror the CLI's own approval storage. The CLI stores the key as
//   customApiKeyResponses.approved: [key.trim().slice(-20)]
// (empirically verified from the 2.1.222 binary: `function Jne(e){return
//  e.trim().slice(-20)}`). Pre-seeding this entry before spawn makes the CLI
// treat the key as already approved. Idempotent; atomic 0600 write.
export function stampCustomApiKeyApproval(dotClaudePath: string, apiKey: string, perUser = false, perUserOwnDir = false): boolean {
  const suffix = apiKey.trim().slice(-20)
  if (!suffix) return false
  try {
    // JSONCLOBBER926B: a corrupt .claude.json is refused, not reset to a
    // one-key object. It carries the agent's onboarding and project-trust
    // flags and its local-scope MCP servers (credentials included), and the
    // old "start fresh" silently destroyed all of them. The refusal lands in
    // the catch below: no stamp, a warn naming the file, and the file intact.
    const data = readJsonObjectForWrite(dotClaudePath, (path) => readStampedClaudeJson(path, perUser, perUserOwnDir))
    const existing = (data.customApiKeyResponses && typeof data.customApiKeyResponses === 'object' && !Array.isArray(data.customApiKeyResponses))
      ? data.customApiKeyResponses as Record<string, unknown>
      : {}
    const approved = Array.isArray(existing.approved) ? existing.approved as string[] : []
    if (approved.includes(suffix)) return false
    data.customApiKeyResponses = { ...existing, approved: [...approved, suffix] }
    writeStampedClaudeJson(dotClaudePath, data, perUserOwnDir)
    logger.info({ dotClaudePath }, 'custom-api-key: pre-stamped customApiKeyResponses.approved (prevents interactive approval prompt in --channels TUI)')
    return true
  } catch (err) {
    logger.warn({ err, dotClaudePath }, 'custom-api-key: could not stamp approval (agent may park on API key prompt if running non-interactively)')
    return false
  }
}

// Build the shell env-export prefix for an agent's custom provider, ready to
// prepend to a tmux launch command. Returns null when the agent has no custom
// provider configured. Throws when the provider definition is missing or the
// vault key is absent (mirrors the abort logic in startAgentProcess).
//
// The returned envPrefix ends with "&&" so it can be concatenated directly
// before "cd <dir> && claude ...". The customApiKeyForApproval field carries
// the raw key when authHeader=x-api-key, so the caller can pre-stamp
// .claude.json via stampCustomApiKeyApproval (prevents the interactive
// "Detected a custom API key" modal in non-channels TUI sessions).
export interface CustomProviderLaunchEnv {
  envPrefix: string
  customApiKeyForApproval: string | null
  model: string
}

export function buildCustomProviderLaunchEnv(agentName: string): CustomProviderLaunchEnv | null {
  const customProviderId = readAgentCustomProvider(agentName)
  if (!customProviderId) return null

  const customProviderDef = loadCustomProvider(customProviderId)
  if (!customProviderDef) {
    throw new Error(`Custom provider "${customProviderId}" not found. Add it in Settings > Providers.`)
  }

  const model = readAgentModel(agentName)
  let headerExport: string
  let customApiKeyForApproval: string | null = null

  if (customProviderDef.authHeader === 'none') {
    headerExport = `export ANTHROPIC_AUTH_TOKEN=ollama && `
  } else {
    const key = getSecret(customProviderDef.vaultKey ?? '') ?? ''
    if (!key) {
      throw new Error(`Custom provider vault key "${customProviderDef.vaultKey}" not found. Add it in the Vault tab.`)
    }
    // A BAZIS ALATTUNK MEGVALTOZOTT (LATENSKULCSARGV920, #1478): a kulcs nem a launch-parancsban
    // utazik, hanem 0600-as fajlbol olvassa a BEINDITOTT shell. A szerzo logikaja valtozatlan.
    //
    // A `customApiKeyForApproval` viszont SZANDEKOSAN a nyers kulcs marad: azt a hivo NEM a
    // parancsba teszi, hanem a `.claude.json`-be stampeli (a CLI az utolso 20 karaktert tarolja),
    // tehat az nem argv-kitettseg. Ket kulonbozo ut, ket kulonbozo szabaly.
    const keyRef = launchSecretRef(`${agentName}.${customProviderDef.vaultKey}`, key)
    if (customProviderDef.authHeader === 'x-api-key') {
      headerExport = `export ANTHROPIC_API_KEY=${keyRef} && `
      customApiKeyForApproval = key
    } else {
      headerExport = `export ANTHROPIC_AUTH_TOKEN=${keyRef} && `
    }
  }

  const envPrefix = `export ANTHROPIC_BASE_URL="${customProviderDef.baseUrl}" && ${headerExport}export ANTHROPIC_MODEL=${shSingleQuote(model)} && ${customProviderContextExport(readAgentCustomProviderContextTokens(agentName))}`
  return { envPrefix, customApiKeyForApproval, model }
}

// Pre-stamp the Fable overage-consent acknowledgment in a config root's
// .claude.json so the "Fable 5 now uses usage credits" dialog never renders.
//
// Root cause chain (2026-07-23, card b71fc541): a config root without
// fableOverageConsentV2[<orgUuid>] parks the first Fable 5 turn on a TUI
// dialog whose DEFAULT option is "Switch to Sonnet 5 and continue". The
// fleet's own blind Enters (identity /rename, sendPromptToSession retry-Enter)
// accept that default, silently switching the session to Sonnet while
// agent-config still says claude-fable-5 -- the long-unexplained
// model/activeModel drift. Fleet policy (owner decision 2026-07-23): the
// fleet stays on Fable 5, so the consent is pre-acknowledged the same way
// onboarding/trust flags already are (see stampProjectTrustForDir above).
//
// Claude Code keys the consent on oauthAccount.organizationUuid (or
// "acct:<accountUuid>" for org-less accounts) in the SAME .claude.json. A
// file without an oauthAccount (brand-new config root that has never
// authenticated) is left alone -- there is nothing to key the consent on;
// the runtime dialog-answer backstop (dismissModelConsentDialogIfPresent)
// covers that first session and this stamp catches up on the next launch.
// Write is atomic and change-only, mirroring ensureSharedClaudeOnboarded.
export function stampFableOverageConsent(dotClaudePath: string, perUser = false, perUserOwnDir = false): boolean {
  try {
    if (!existsSync(dotClaudePath)) return false
    const data = JSON.parse(readStampedClaudeJson(dotClaudePath, perUser, perUserOwnDir)) as Record<string, unknown>
    const oauth = (data.oauthAccount && typeof data.oauthAccount === 'object' && !Array.isArray(data.oauthAccount))
      ? data.oauthAccount as Record<string, unknown>
      : null
    const orgUuid = typeof oauth?.organizationUuid === 'string' && oauth.organizationUuid ? oauth.organizationUuid : null
    const acctUuid = typeof oauth?.accountUuid === 'string' && oauth.accountUuid ? oauth.accountUuid : null
    const key = orgUuid ?? (acctUuid ? `acct:${acctUuid}` : null)
    if (!key) return false
    const consent = (data.fableOverageConsentV2 && typeof data.fableOverageConsentV2 === 'object' && !Array.isArray(data.fableOverageConsentV2))
      ? data.fableOverageConsentV2 as Record<string, unknown>
      : {}
    if (consent[key] === true) return false
    data.fableOverageConsentV2 = { ...consent, [key]: true }
    writeStampedClaudeJson(dotClaudePath, data, perUserOwnDir)
    logger.info({ dotClaudePath }, 'fable-consent: pre-stamped fableOverageConsentV2 (prevents the usage-credit model-switch dialog)')
    return true
  } catch (err) {
    logger.warn({ err, dotClaudePath }, 'fable-consent: could not stamp consent (runtime dialog-answer backstop remains)')
    return false
  }
}

// FABLEFALL1: the per-agent stamp above only runs on the startAgentProcess
// spawn path. The MAIN channels session (spawned by channels.sh / launchd)
// and the interactive workers' shared roots never pass through it, so those
// roots never self-heal -- and the main session is exactly the long-running
// process the menu-recovery keystrokes hit (silent Fable->Sonnet drift,
// measured on 2026-07-28: 5 events, 514 post-fallback Sonnet turns here, 12
// events at a customer). Called at dashboard boot and before every hard
// restart of the channels session. Worker dir resolution mirrors
// agent-worker.ts (env override + fixed default); change-only writes.
export function stampFableOverageConsentSharedRoots(): void {
  const mainDir = ensureMainAgentIsolatedConfigDir()
  const candidates = [
    mainDir ? join(mainDir, '.claude.json') : null,
    join(homedir(), '.claude.json'),
    join(process.env.MARVEEN_WORKER_DIR || join(homedir(), '.marveen-worker'), '.claude-config', '.claude.json'),
    join(process.env.MARVEEN_WORKER_DIR_FAST || join(homedir(), '.marveen-worker-fast'), '.claude-config', '.claude.json'),
  ]
  for (const p of candidates) {
    if (p && existsSync(p)) stampFableOverageConsent(p)
  }
}

export function resolveAgentProvider(name: string): ChannelProviderType {
  return pickAgentProvider(readAgentChannelProvider(name), CHANNEL_PROVIDER)
}

export function agentSessionName(name: string): string {
  return `agent-${name}`
}

/**
 * POSIX single-quote a value for safe interpolation into a shell command STRING (card b7fa5281).
 *
 * The agent launch is a shell string tmux runs (`new-session -d -s <s> <cmd>`), and the model id --
 * which the operator controls via the dashboard -- was interpolated as `'${model}'`. Single-quoting
 * made a `:` safe but not a `'`: `x'; curl ... | sh; echo '` closed the quote and injected a command.
 * Wrapping in single quotes with each embedded `'` rewritten as `'\''` makes ANY value a single inert
 * shell word. This is defence #2 at the sink; the model-id allowlist (model-id.ts) is defence #1.
 */
export function shSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * hu: A modell-azonosító alapján eldönti, melyik providerhez tartozik, és felépíti a shell
 * export-láncot, ami a Claude Code CLI-t az adott provider Anthropic-kompatibilis végpontjára
 * téríti. Tiszta függvény (nincs I/O).
 * <br />
 * en: Resolves which provider a model id belongs to and builds the shell export chain that
 * redirects the Claude Code CLI to that provider's Anthropic-compatible endpoint. Pure function.
 *
 * A HIVO NEM A TITKOT ADJA AT, HANEM EGY SHELL-HIVATKOZAST RA (LATENSKULCSARGV920).
 *
 * Korabban a parameter a kulcs ERTEKET adta vissza, es az ide interpolalodott: `export
 * ANTHROPIC_AUTH_TOKEN="<ertek>"`. Ez a sztring a tmux `new-session` argumentuma, tehat a kulcs a
 * folyamatlistaban olvashato volt, amig a pane wrapper-shellje elt. A flotta OAuth-tokenje mar
 * korabban is `$(cat fajl)` alakban ment; a szolgaltatoi kulcsok voltak az egyetlen kivetelek.
 *
 * A JAVITAS SZERKEZETI, NEM CSAK SZOVEGES: ez a fuggveny MEG SEM KAPJA a titkot, tehat nem is tudja
 * kiszivarogtatni. Ami itt athalad, az egy mar shell-be irhato hivatkozas (`"$(cat '/ut/...')"`),
 * amit a hivo a `launchSecretRef`-fel allit elo. Egy jovobeli ag, ami megint az erteket akarna
 * beirni, eloszor a PARAMETER TIPUSAT kellene visszaallitsa -- az pedig latszik a review-ban.
 */
export type ProviderKind = 'claude' | 'deepseek' | 'minimax' | 'openrouter' | 'ollama' | 'custom'

/**
 * SPLASHCTX1206: the context window Claude Code is told for a custom provider's model, from the agent's
 * customProviderContextTokens. Claude Code assumes 1M tokens for a model id it does not know, so a server with a smaller
 * window fails before compaction. Digits only, so the value is safe in the command string; '' when none is set.
 * The context guard reads the same field (context-guard-runner.ts customProviderWindow): the two are a pair.
 */
export function customProviderContextExport(tokens: number | null | undefined): string {
  return typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens > 0 && /^\d+$/.test(String(tokens))
    ? `export CLAUDE_CODE_MAX_CONTEXT_TOKENS=${tokens} && `
    : ''
}

export function resolveProviderEnv(
  model: string,
  /** A titok SHELL-HIVATKOZASA (pl. `"$(cat '/ut')"`), NEM az erteke. Lasd `launchSecretRef`. */
  secretShellRef: (id: string) => string | null,
  customProviderDef?: CustomProviderDef | null,
  /** The agent's customProviderContextTokens; only the custom-provider branch uses it. */
  customContextTokens?: number | null,
): { provider: ProviderKind; exportsStr: string } {
  // Generic custom-provider env: built from the provider definition stored in
  // store/custom-providers.json. Only Anthropic-Messages-compatible endpoints
  // are supported (/v1/messages); pure OpenAI endpoints require a proxy. Early
  // return, ahead of every string-pattern discriminator below, so a custom
  // provider's model id (which can look like anything) never accidentally
  // matches the claude-/deepseek-/ollama branches.
  if (customProviderDef) {
    let headerExport: string
    if (customProviderDef.authHeader === 'none') {
      headerExport = `export ANTHROPIC_AUTH_TOKEN=ollama && `
    } else {
      // A BAZIS ALATTUNK MEGVALTOZOTT (LATENSKULCSARGV920, #1478): ez a parameter mar nem a kulcs
      // ERTEKET adja vissza, hanem egy shell-HIVATKOZAST ra (`"$(cat '/ut')"`), amit a hivo a
      // `launchSecretRef`-fel allit elo. A szerzo szandeka valtozatlan -- hianyzo vault-kulcsnal az
      // inditas MEGALL, nem esik vissza csendben a rossz backendre --, csak a titok mar nem a
      // launch-parancsban utazik. A `null` itt pontosan azt jelenti, amit nala az ures ertek.
      const keyRef = secretShellRef(customProviderDef.vaultKey ?? '')
      if (!keyRef) {
        throw new Error(`Custom provider vault key "${customProviderDef.vaultKey}" not found. Add it in the Vault tab.`)
      }
      headerExport = customProviderDef.authHeader === 'x-api-key'
        ? `export ANTHROPIC_API_KEY=${keyRef} && `
        : `export ANTHROPIC_AUTH_TOKEN=${keyRef} && `
    }
    return {
      provider: 'custom',
      exportsStr: `export ANTHROPIC_BASE_URL="${customProviderDef.baseUrl}" && ${headerExport}export ANTHROPIC_MODEL=${shSingleQuote(model)} && ${customProviderContextExport(customContextTokens)}`,
    }
  }
  const isClaude = model.startsWith('claude-')
  const isDeepseek = model.startsWith('deepseek-')
  const isMinimax = model.startsWith('minimax-')
  // OpenRouter model ids are `provider/model` (contain '/'); Ollama tags use
  // ':' and no '/'. This discriminator keeps OpenRouter ids off the Ollama path.
  const isOpenRouter = !isClaude && !isDeepseek && !isMinimax && model.includes('/')
  const isOllama = !isClaude && !isDeepseek && !isMinimax && !isOpenRouter

  if (isDeepseek) {
    const keyRef = secretShellRef('DEEPSEEK_API_KEY') ?? '""'
    return {
      provider: 'deepseek',
      exportsStr: `export ANTHROPIC_AUTH_TOKEN=${keyRef} && export ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic && export ANTHROPIC_MODEL=${shSingleQuote(model)} && `,
    }
  }
  if (isMinimax) {
    const keyRef = secretShellRef('MINIMAX_API_KEY') ?? '""'
    // MiniMax's own /anthropic compat layer misreports a 200K context window in
    // its model metadata instead of M3's real 1M (MiniMax-AI/MiniMax-M2.7#46,
    // confirmed live 2026-08-19: two independently running fleet agents on
    // minimax-m3 converged on a measured ~200-203k ceiling). Claude Code trusts
    // that metadata and auto-compacts at ~167k as a result. This env var is the
    // vendor-documented workaround -- it tells the CLI the real number instead
    // of the compat layer's wrong one.
    return {
      provider: 'minimax',
      exportsStr: `export ANTHROPIC_AUTH_TOKEN=${keyRef} && export ANTHROPIC_BASE_URL=https://api.minimax.io/anthropic && export ANTHROPIC_MODEL=${shSingleQuote(model)} && export CLAUDE_CODE_MAX_CONTEXT_TOKENS=1000000 && `,
    }
  }
  if (isOpenRouter) {
    // Anthropic-compatible endpoint at https://openrouter.ai/api (the SDK appends /v1/messages).
    const keyRef = secretShellRef('openrouter-fleet-key') ?? '""'
    return {
      provider: 'openrouter',
      // A 1M OpenRouter model needs the CLI told the real window (it caps unknown
      // ids at 200k); context-guard.ts reads the same predicate, the two are a pair.
      exportsStr: `export ANTHROPIC_AUTH_TOKEN=${keyRef} && export ANTHROPIC_BASE_URL=https://openrouter.ai/api && export ANTHROPIC_MODEL=${shSingleQuote(model)} && ${isOpenRouterOneMillionModel(model) ? 'export CLAUDE_CODE_MAX_CONTEXT_TOKENS=1000000 && ' : ''}`,
    }
  }
  if (isOllama) {
    return {
      provider: 'ollama',
      // AGENT_LOCAL_BASE_URL, not OLLAMA_URL: this endpoint only has to speak
      // the Anthropic /v1/messages shape, while OLLAMA_URL's other callers need
      // the native ollama API. Empty AGENT_LOCAL_BASE_URL falls back to
      // OLLAMA_URL, so nothing changes for an install whose local agent really
      // is ollama.
      exportsStr: `export ANTHROPIC_AUTH_TOKEN=ollama && export ANTHROPIC_BASE_URL=${AGENT_LOCAL_BASE_URL} && export ANTHROPIC_MODEL=${shSingleQuote(model)} && `,
    }
  }
  return { provider: 'claude', exportsStr: '' }
}

// All tmux operations route through these two wrappers so the local-vs-remote
// (ssh) decision and the quoting live in ONE place (ssh-tmux.ts). host=null is
// byte-identical to the prior direct local tmux call. Remote calls get a larger
// default timeout because an ssh round-trip (handshake + remote exec) is slower
// than a local fork; ServerAlive/ConnectTimeout in SSH_OPTS bound a dead host.
// Where a tmux call has to land: a remote host, a local user other than the
// router's own, or (the default everywhere today) plain local. Callers may pass
// the bare host string they already hold; only the agent-aware call sites build
// the full target.
export type TmuxTarget = { host: string | null; runAsUser?: string | null }

function asTarget(t: string | null | TmuxTarget): TmuxTarget {
  return typeof t === 'string' || t === null ? { host: t } : t
}

// The tmux target for one agent: remote host if configured, otherwise the OS
// user it runs as (null = the router's own user).
export function agentTmuxTarget(name: string): TmuxTarget {
  return { host: readAgentRemoteHost(name), runAsUser: readAgentRunAsUser(name) }
}

// Fallback identity resolution for the many callers that only ever knew a host.
//
// The router reaches an agent from a dozen places (message delivery, context
// guard, inbox nudge, worker, channel monitor) and most of them hold nothing but
// the SESSION NAME. Threading an agent identity through every one of those call
// chains at once would be a large, risky change; this closes the gap without it:
// when a local call names a session that belongs to an agent with its own OS
// user, run it as that user.
//
// Deliberate limits: the session name comes from tmux's own `-t` / `-s` flag (not
// from parsing free text), the answer comes from the agent's CONFIG (not from the
// name itself), and it only ever applies when the caller passed no host and no
// explicit user. An unknown session resolves to null and behaves exactly as before.
let sessionUserCache: { at: number; map: Map<string, string> } | null = null

function sessionRunAsUserMap(): Map<string, string> {
  const now = Date.now()
  if (sessionUserCache && now - sessionUserCache.at < 5000) return sessionUserCache.map
  const map = new Map<string, string>()
  try {
    for (const n of listAgentNames()) {
      const u = readAgentRunAsUser(n)
      if (u) map.set(agentSessionName(n), u)
    }
  } catch { /* a config read failure must never break a tmux call */ }
  sessionUserCache = { at: now, map }
  return map
}

export function runAsUserForTmuxArgs(tmuxArgs: string[], map: Map<string, string>): string | null {
  for (let i = 0; i < tmuxArgs.length - 1; i++) {
    if (tmuxArgs[i] !== '-t' && tmuxArgs[i] !== '-s') continue
    // `-t agent-x:0.1` addresses a window/pane inside the same session, and
    // since TMUXEXACT1771 every target is in the exact form `=agent-x:` -- the
    // session name is what the map is keyed on, so both are stripped.
    const session = sessionOfTmuxTarget(tmuxArgs[i + 1])
    const user = map.get(session)
    if (user) return user
  }
  return null
}

function resolveTarget(target: string | null | TmuxTarget, tmuxArgs: string[]): TmuxTarget {
  const t = asTarget(target)
  if (t.host || t.runAsUser) return t
  return { host: null, runAsUser: runAsUserForTmuxArgs(tmuxArgs, sessionRunAsUserMap()) }
}

// The ONE place that turns tmux args into a runnable {file, args}: it resolves
// the target (remote host, or the agent's own OS user) and hands back the exact
// invocation runTmux would use. Exported because not every tmux call in the
// router is synchronous -- the dashboard terminal (routes/agent-terminal.ts)
// needs the same resolution from an async execFile.
//
// Why it exists (measured 2026-08-26 22:15 and again 2026-08-27 22:0x, two live
// cases): agent-terminal.ts called the raw tmux binary, so for an agent running
// under its own OS user BOTH the live pane stream and the /keys write failed --
// the pane rendered empty and send-keys answered 500. The operator could not
// answer a permission prompt from the dashboard while two agents sat blocked for
// ten minutes. A second copy of the local-vs-remote-vs-runAsUser decision is the
// bug; this export is the fix.
export function tmuxInvocationFor(tmuxArgs: string[], target: string | null | TmuxTarget = null): TmuxInvocation {
  const { host, runAsUser } = resolveTarget(target, tmuxArgs)
  // Ensure the private ControlMaster socket dir exists before ANY remote ssh
  // call (idempotent, ~free). Without this a watcher-first remote call after a
  // marveen restart would lose connection multiplexing and re-handshake each tick.
  if (host) ensureControlDir()
  return buildTmuxInvocation(host, tmuxBin(), tmuxArgs, 'tmux', runAsUser ?? null)
}

// True when this tmux call has to be routed through another OS user or host --
// i.e. when a raw `tmux` binary call would silently fail. Used by callers that
// keep their own child-process plumbing but must not skip the resolution.
export function tmuxNeedsIndirection(tmuxArgs: string[], target: string | null | TmuxTarget = null): boolean {
  const { host, runAsUser } = resolveTarget(target, tmuxArgs)
  return host != null || runAsUser != null
}

function runTmux(target: string | null | TmuxTarget, tmuxArgs: string[], opts: { timeout?: number } = {}): void {
  const { host } = resolveTarget(target, tmuxArgs)
  const inv = tmuxInvocationFor(tmuxArgs, target)
  // stdio: capture the child's stderr into the thrown error instead of letting
  // execFileSync's default inherit it to the parent stderr. A restarting agent
  // makes tmux emit `can't find session: agent-X` / `no server running`; without
  // this those leaked as ~450 bare (non-pino) lines into store/dashboard.log.
  // Callers that care read err.stderr via logger.warn({ err }).
  if (!spawnBrokerActive()) {
  execFileSync(inv.file, inv.args, { timeout: opts.timeout ?? (host ? 8000 : 3000), stdio: ['ignore', 'ignore', 'pipe'] })
  } else {
    brokerExecFileSync(inv.file, inv.args, { timeout: opts.timeout ?? (host ? 8000 : 3000), stdio: ['ignore', 'ignore', 'pipe'] }, { readOnly: isReadOnlyTmuxChain(tmuxArgs) })
  }
}

let tmuxBatch: Map<string, { out?: string; err?: unknown }> | null = null
let batchListSessionsFailed = false

/** Whether the batched list-sessions read failed for the shared LOCAL tmux server. */
export function tmuxBatchListSessionsFailed(): boolean {
  return batchListSessionsFailed
}

/**
 * Run `fn` with a per-call memo for READ-ONLY tmux queries: inside it, identical `list-sessions`
 * invocations run once, and paneCurrentCommand() answers every session of one tmux server from a
 * single `list-panes -a`. `fn` must be synchronous. Nested calls reuse the outer batch.
 */
export function withTmuxBatch<T>(fn: () => T): T {
  if (tmuxBatch !== null) return assertSync(fn())
  tmuxBatch = new Map()
  batchListSessionsFailed = false
  try {
    return assertSync(fn())
  } finally {
    tmuxBatch = null
  }
}

function assertSync<T>(r: T): T {
  if (r !== null && (typeof r === 'object' || typeof r === 'function') && typeof (r as any).then === 'function') {
    // The refused promise is dropped here; a later rejection must not become an unhandled one.
    ;(r as any).then(undefined, () => {})
    throw new TypeError('withTmuxBatch: fn must be synchronous')
  }
  return r
}

export function prefetchPaneCaptures(sessions: string[]): void {
  try {
    if (tmuxBatch === null) return
    const captureArgs = (session: string): string[] => ['capture-pane', '-t', exactTmuxTarget(session), '-e', '-p']
    const eligible = [...new Set(sessions)].filter(session => !tmuxNeedsIndirection(captureArgs(session), null))
    if (eligible.length < 2) return

    const nonce = randomBytes(16).toString('hex')
    const markers = eligible.map((_, i) => `__marveen_capture_${nonce}_${i}__`)
    const args: string[] = []
    eligible.forEach((session, i) => {
      if (i > 0) args.push(';')
      args.push('display-message', '-p', markers[i], ';', ...captureArgs(session))
    })
    const inv = tmuxInvocationFor(args)
    let out: string
    let failed = false
    let positionalFailure = false
    let error: unknown
    try {
      if (!spawnBrokerActive()) {
      out = execFileSync(inv.file, inv.args, {
        timeout: 3000 + 200 * eligible.length,
        encoding: 'utf-8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
      })
      } else {
        out = brokerExecFileSync(inv.file, inv.args, {
          timeout: 3000 + 200 * eligible.length,
          encoding: 'utf-8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
        }, { readOnly: isReadOnlyTmuxChain(args) })
      }
    } catch (err) {
      failed = true
      error = err
      const failure = err as { status?: unknown; signal?: unknown; code?: unknown } | null
      // Timeouts can exit with status 1 too; only a clean exit is positional.
      positionalFailure = failure?.status === 1 && failure.signal == null && failure.code == null
      const stdout = (err as { stdout?: unknown } | null)?.stdout
      out = typeof stdout === 'string' ? stdout : Buffer.isBuffer(stdout) ? stdout.toString('utf-8') : ''
    }

    // Reject collisions before trusting any frame or failed-session position.
    const matches = [...out.matchAll(new RegExp(`(?<=^|\\n)__marveen_capture_${nonce}_[0-9]+__\\n`, 'g'))]
    if (!out.startsWith(markers[0] + '\n') || matches.length > eligible.length ||
        matches.some((match, i) => match[0] !== markers[i] + '\n') ||
        out.split(nonce).length - 1 !== matches.length) return
    if (!failed && matches.length !== eligible.length) return

    if (failed && (!positionalFailure || !out.endsWith(markers[matches.length - 1] + '\n'))) return

    for (let i = 0; i < matches.length; i++) {
      const single = tmuxInvocationFor(captureArgs(eligible[i]))
      const key = JSON.stringify([single.file, single.args])
      if (positionalFailure && i === matches.length - 1) {
        tmuxBatch.set(key, { err: error })
      } else {
        const start = matches[i].index! + matches[i][0].length
        tmuxBatch.set(key, { out: out.slice(start, matches[i + 1]?.index ?? out.length) })
      }
    }
    // tmux stops at a failed capture; later commands have not run yet.
    if (positionalFailure) prefetchPaneCaptures(eligible.slice(matches.length))
  } catch (err) {
    logger.debug({ err }, 'Pane capture prefetch failed')
  }
}

function captureTmux(target: string | null | TmuxTarget, tmuxArgs: string[], opts: { timeout?: number } = {}): string {
  const { host, runAsUser } = resolveTarget(target, tmuxArgs)
  const inv = tmuxInvocationFor(tmuxArgs, target)
  if (tmuxBatch !== null && tmuxArgs[0] === 'capture-pane') {
    const key = JSON.stringify([inv.file, inv.args])
    const hit = tmuxBatch.get(key)
    if (hit) {
      // Consume once so another reader always gets a fresh frame.
      tmuxBatch.delete(key)
      if ('err' in hit) throw hit.err
      return hit.out as string
    }
  }
  if (tmuxBatch !== null && tmuxArgs[0] === 'list-sessions') {
    const key = JSON.stringify([inv.file, inv.args])
    const hit = tmuxBatch.get(key)
    if (hit) {
      if ('err' in hit) throw hit.err
      return hit.out as string
    }
    try {
      if (!spawnBrokerActive()) {
      const out = execFileSync(inv.file, inv.args, { timeout: opts.timeout ?? (host ? 8000 : 3000), encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] })
      tmuxBatch.set(key, { out })
      return out
      } else {
        const out = brokerExecFileSync(inv.file, inv.args, { timeout: opts.timeout ?? (host ? 8000 : 3000), encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }, { readOnly: isReadOnlyTmuxChain(tmuxArgs) })
        tmuxBatch.set(key, { out })
        return out
      }
    } catch (err) {
      tmuxBatch.set(key, { err })
      if (host == null && runAsUser == null) batchListSessionsFailed = true
      throw err
    }
  }
  // stdout piped (we return it); stderr piped too so tmux's `can't find session`
  // noise lands in err.stderr on failure rather than the parent stderr / dashboard.log.
  if (!spawnBrokerActive()) {
  return execFileSync(inv.file, inv.args, { timeout: opts.timeout ?? (host ? 8000 : 3000), encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] })
  } else {
    return brokerExecFileSync(inv.file, inv.args, { timeout: opts.timeout ?? (host ? 8000 : 3000), encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }, { readOnly: isReadOnlyTmuxChain(tmuxArgs) })
  }
}

// Extra time after the execFile timeout before the fallback timer gives up on the child.
const CAPTURE_ASYNC_GRACE_MS = 1000

// Async capture avoids blocking the dashboard event loop (card e7ca41a3).
// SIGKILL on timeout plus a fallback timer: a child that ignores SIGTERM or never exits cannot hold the call open.
function captureTmuxAsync(target: string | null | TmuxTarget, tmuxArgs: string[], opts: { timeout?: number } = {}): Promise<string> {
  const { host } = resolveTarget(target, tmuxArgs)
  const inv = tmuxInvocationFor(tmuxArgs, target)
  const timeout = opts.timeout ?? (host ? 8000 : 3000)
  if (!spawnBrokerActive()) {
  return new Promise<string>((resolve, reject) => {
    let settled = false
    let fallback: ReturnType<typeof setTimeout> | undefined
    const child = execFile(inv.file, inv.args, { timeout, killSignal: 'SIGKILL', encoding: 'utf-8' }, (err, stdout, stderr) => {
      if (settled) return
      settled = true
      if (fallback) clearTimeout(fallback)
      // A child we killed counts as a timeout even if it exited 0 before the signal landed; the sync twin throws ETIMEDOUT there.
      if (err || child?.killed) {
        reject(Object.assign(err ?? Object.assign(new Error('tmux timed out'), { code: 'ETIMEDOUT' }), { stdout, stderr }))
        return
      }
      resolve(stdout)
    })
    fallback = setTimeout(() => {
      if (settled) return
      settled = true
      child?.kill?.('SIGKILL')
      reject(Object.assign(new Error('tmux timed out'), { code: 'ETIMEDOUT', stdout: '', stderr: '' }))
    }, timeout + CAPTURE_ASYNC_GRACE_MS)
    fallback.unref?.()
    // The sync twin runs with stdin 'ignore'; close ours so an ssh-routed call never waits on it.
    child?.stdin?.end()
  })
  } else {
    return brokerExecFile(inv.file, inv.args, { timeout, killSignal: 'SIGKILL', encoding: 'utf-8' }, { readOnly: isReadOnlyTmuxChain(tmuxArgs) })
      .then(({ stdout }) => stdout)
      .catch(err => {
        if (err.timedOut) err.code = 'ETIMEDOUT'
        throw Object.assign(err, { stdout: err.stdout ?? '', stderr: err.stderr ?? '' })
      })
  }
}

// Tri-state run state. For a remote agent a failed list-sessions query is
// 'unreachable' (the session is almost certainly still alive on the laptop --
// an SSH drop must never read as 'stopped', which would trigger a wrong
// auto-restart or a duplicate start). See classifyRunState.
export function agentRunState(name: string): AgentRunState {
  const target = agentTmuxTarget(name)
  const host = target.host
  try {
    const out = captureTmux(target, ['list-sessions', '-F', '#{session_name}'])
    return classifyRunState(out, agentSessionName(name), host != null)
  } catch (err) {
    // tmux list-sessions exits non-zero ("no server running") when there are
    // zero sessions -- on a REACHABLE remote that means 'stopped', not
    // 'unreachable'. Only a true ssh transport failure (exit 255 / killed)
    // is unreachable. The exit status carries that distinction.
    const status = (err && typeof err === 'object' && 'status' in err)
      ? (err as { status?: number | null }).status
      : undefined
    return classifyRunStateFromExit(status, host != null)
  }
}

// CODEXGROMZOCH1213: the bridge lives in the dashboard process, so a dashboard restart drops it while the Codex agent
// keeps running. At boot every running Codex agent with Gromzo on (either profile, CODEXOPEN1214) gets its bridge
// back; mxd kept the messages that came meanwhile in its queue.
export function resumeGromzoCodexBridges(): void {
  for (const name of listAgentNames()) {
    try {
      const engine = readAgentEngineConfig(name)
      if (engine.engine === 'codex' && readAgentGromzo(name) && isAgentRunning(name)) {
        startGromzoCodexBridge(name)
      }
    } catch (err) {
      logger.warn({ err, name }, 'gromzo codex bridge: resume skipped for this agent')
    }
  }
}

// The twin of resumeGromzoCodexBridges: a dashboard restart drops the Telegram bridge of a running Codex agent.
export function resumeTelegramCodexBridges(): void {
  for (const name of listAgentNames()) {
    try {
      if (codexTelegramChannel(name) && isAgentRunning(name)) startTelegramCodexBridge(name)
    } catch (err) {
      logger.warn({ err, name }, 'telegram codex bridge: resume skipped for this agent')
    }
  }
}

export function isAgentRunning(name: string): boolean {
  return agentRunState(name) === 'running'
}

// Host-aware "does this tmux session exist" check, shared by the message router
// and schedule runner. For a remote agent the list-sessions query runs on the
// laptop over ssh; an ssh failure returns false (the loop retries next tick),
// matching the local "session not found" semantics.
export function sessionExistsOnHost(host: string | null, session: string): boolean {
  try {
    // `list-sessions` carries no -t/-s, so the args-based fallback cannot see
    // whose session this is -- and a per-user agent's session lives on ITS OWN
    // tmux server, invisible from the router's. Without this lookup the readiness
    // check answers "no such session" for a perfectly healthy agent and every
    // message to it stays queued forever (measured on korall, 2026-08-19: the
    // session was up, the pane idle, and two messages sat pending).
    const target: TmuxTarget = host
      ? { host }
      : { host: null, runAsUser: sessionRunAsUserMap().get(session) ?? null }
    return sessionInList(captureTmux(target, ['list-sessions', '-F', '#{session_name}']), session)
  } catch {
    return false
  }
}

export function getAgentRunningSince(name: string, session: string = agentSessionName(name)): number | null {
  try {
    const target = agentTmuxTarget(name)
    // Never `display-message -t <session> '#{session_created}'` here. On tmux
    // 3.2a (the Ubuntu 22.04 package) a time-key format (session_created,
    // session_activity, window_activity, ...) expanded for a -t target that does
    // not exist dereferences a NULL session and the tmux SERVER segfaults --
    // every agent session on the host dies with it (fixed in tmux 3.3). The
    // session can vanish between the caller's running-check and this read (the
    // roster's run state is cached), and that race took a whole fleet down
    // twice. `list-sessions` takes no target, so read it and match the name here.
    const out = captureTmux(target, ['list-sessions', '-F', '#{session_created} #{session_name}'])
    for (const line of out.split('\n')) {
      const sp = line.indexOf(' ')
      if (sp <= 0 || line.slice(sp + 1) !== session) continue
      const ts = parseInt(line.slice(0, sp), 10)
      return Number.isFinite(ts) ? ts : null
    }
    return null
  } catch {
    return null
  }
}


/** GROMZONOPROVIDER1108 (Dani 73584, 73593): decided on the RESOLVED provider, never on what the agent wrote. A
 *  sub-agent never takes a provider whose capabilities say sub-agents get none (subAgentDefault === 'none': gromzo,
 *  the MAIN agent's Gromzo channel, which a sub-agent must never carry or speak through). An own value the resolver
 *  does not accept ('gromzo', 'whatsapp', any string the agent wrote into its own config) falls back to the install's
 *  provider and lands here as that provider, so it cannot open the door. Pure, so it is unit-tested. */
export function subAgentMayUseProvider(resolved: ChannelProviderType): boolean {
  return providerCapabilities(resolved).subAgentDefault !== 'none'
}

export function agentHasChannel(name: string): boolean {
  const agentProvider = resolveAgentProvider(name)
  if (!subAgentMayUseProvider(agentProvider)) return false
  const dir = agentDir(name)
  const agentChannelDir = channelStateDir(agentProvider, dir)
  const token = readChannelToken(agentProvider, join(agentChannelDir, '.env'))
  if (token) return true
  if (agentProvider === 'telegram') return !!parseTelegramToken(name)
  return false
}

// The mcp-list-channel warning's reader (ensureMcpListChannelSection): the primary channel, or a configured co-listen
// one (AGENTEXTRACH1006). An extra counts by configuration alone, so a doubtful case keeps the warning.
export function agentMayCarryChannel(name: string): boolean {
  return agentHasChannel(name) || readAgentExtraChannels(name).length > 0
}

// Remote agent launch (ssh). Starts a DETACHED tmux session on the laptop so
// the claude process is a child of the laptop's tmux server -- NOT of sshd --
// and therefore survives any ssh disconnect; an outage only pauses the orchestrator's
// ability to message/observe it. Launch-only + channel-less: the laptop's own
// ~/.claude login and the remote workdir's CLAUDE.md drive behaviour, so none of
// the local channel/token/vault/settings scaffolding applies. Has its own
// tri-state start guard: it refuses on 'unreachable' so a brief outage never
// spawns a duplicate session.
function startRemoteAgentProcess(
  name: string,
  host: string,
  workdir: string,
  opts: { fresh?: boolean },
  endSearchMark: () => void,
): { ok: boolean; error?: string } {
  const state = agentRunState(name)
  if (state === 'running') return { ok: false, error: 'Agent is already running' }
  if (state === 'unreachable') {
    return { ok: false, error: `Remote host '${host}' unreachable -- refusing to start (cannot confirm state)` }
  }

  ensureControlDir()
  cleanStaleSshSockets(host)

  const session = agentSessionName(name)

  // Pre-flight: claude must be on PATH on the laptop, else the session starts
  // and instantly dies with a silent "command not found".
  try {
    const probe = buildRemoteClaudeProbe(host, 'which claude')
    execFileSync(probe.file, probe.args, { timeout: 8000, stdio: 'ignore' })
  } catch {
    return { ok: false, error: `claude not found on PATH on '${host}' (or host unreachable)` }
  }

  // --continue only when the remote session dir already exists. workdir is an
  // absolute path (validated), so the `/`->`-` encoding matches Claude Code's
  // own leading-'-' scheme. A probe failure defaults to a fresh launch (safe).
  let hasPriorSession = false
  if (!opts.fresh && !readContinueOptOut(readFileOr(join(agentDir(name), 'agent-config.json'), '{}'))) {
    try {
      const probe = buildSshExec(host, buildContinueProbeCommand(workdir))
      execFileSync(probe.file, probe.args, { timeout: 8000, stdio: 'ignore' })
      hasPriorSession = true
    } catch {
      hasPriorSession = false
    }
  } else if (!opts.fresh) {
    logger.info({ name, host }, 'remote agent opted out of --continue (agent-config.json "continue": false), launching fresh')
  }

  settleLatestModelForStart(name, () => remoteClaudeCliVersion(host))
  const model = readAgentModel(name)
  const cmd = buildRemoteLaunchCommand({ workdir, model, continue: hasPriorSession })

  try {
    endSearchMark()
    runTmux(host, ['new-session', '-d', '-s', session, cmd], { timeout: 10000 })
    logger.info({ name, session, host, workdir }, 'Remote agent tmux session started')
    void notifyLatestModelSwitch(name)
    // Fire-and-forget: scheduleIdentitySetup only schedules delayed timers and
    // resolves immediately; startRemoteAgentProcess stays synchronous (out of scope).
    void scheduleIdentitySetup(session, readAgentDisplayName(name), host)
    // Messages the router gave up on while this session was down (it was absent
    // for the whole retry window) go back in the queue here too: the router
    // abandons remote agents' messages the same way, through the host.
    // The sender and the main agent get a [ÚJRAKÉZBESÍTVE] notice for each revived row.
    requeueAbandonedAndNotify(name, host)
    return { ok: true }
  } catch (err) {
    logger.error({ err, name, host }, 'Failed to start remote agent tmux session')
    return { ok: false, error: 'Failed to start remote tmux session' }
  }
}

/** What a caller can tell the start about itself. */
export interface StartOpts {
  fresh?: boolean
  /** The caller delivers its OWN first prompt to the new session (the context
   *  guard's resume), so the recovery brief stays out: two prompts for one
   *  restart was measured in 10 cases. */
  ownsResume?: boolean
}

/**
 * Does a start that just happened deserve a recovery brief?
 *
 * Every successful start does, fresh or --continue, unless its caller owns the
 * first prompt. The first version briefed fresh starts only; the measurement
 * that followed (7 days, 41 restarts through the reconcile auto-start and the
 * API restart, both non-fresh) found the agent idle after 32 of them, because a
 * --continue session still remembers the conversation but nobody hands it a
 * new turn. The brief itself keeps its own rule -- no facts, no message -- so
 * an agent that was genuinely idle still hears nothing.
 *
 * Two exceptions: a start that failed (briefing a session that never came up
 * would type into whatever is on that tmux target next), and a caller that owns
 * the first prompt itself (opts.ownsResume): the context guard (its resume),
 * the scheduler's auto-start (the scheduled prompt), and every restart that
 * owes a [RESTART-WAKE] (restartAgentProcess sets it: the API --continue
 * restart by default, the plan switches, the model fallback).
 *
 * The decision lives here, at the one place every door passes through (card
 * 3a64403b found four of them; the reconcile and API doors made it six),
 * rather than at each caller.
 */
export function shouldBriefAfterStart(
  opts: StartOpts,
  result: { ok: boolean },
): boolean {
  return result.ok && opts.ownsResume !== true
}

// OWNER_DRIVE_FOLDER as the settings store has it now, or '' (also when the read fails).
function ownerDriveFolderSetting(): string {
  try {
    return String(getEffectiveSettingValue('OWNER_DRIVE_FOLDER') || '')
  } catch {
    return ''
  }
}

/**
 * The start-time rewrite of a sub-agent's CLAUDE.md: the token sync, then every generated section in its
 * fixed order, and the project-root replacer. startAgentProcess runs it on every start; it stands alone so
 * that another caller (the agent package installer, MIOAGENTINSTALL1114) can run the very same sequence
 * against an agent directory. The order is pinned by agent-start-claudemd-writers.test.ts: a new writer
 * goes in here AND in that list.
 */
export function rewriteAgentClaudeMdOnStart(name: string, profile: ProfileTemplate): void {
  // AGENT_TOKENS (agent-tokens.ts): on -> provision the agent's own dashboard
  // token (0600, idempotent) and point its CLAUDE.md at it; off -> point it
  // back at the shared token. BEFORE the generated sections are re-rendered,
  // so the hand-kept body and the generated blocks converge on one path.
  // Best-effort: a failure leaves the agent on the shared token (the old
  // behaviour), never without one.
  try {
    syncAgentTokenOnStart(name)
  } catch (err) {
    logger.warn({ err, name }, 'per-agent dashboard token sync failed (agent keeps the shared token)')
  }
  // MIOAGENTINSTALL1114 (plan 4.3, N12): a package agent's fleet base rules block, rendered with its own name and
  // the token path the sync above settled. Only where the block's markers stand, or on an agent with a package
  // manifest; a hand-made agent's CLAUDE.md is not touched. The Drive folder is read here, as at creation.
  const driveFolder = ownerDriveFolderSetting()
  ensureFleetBaseRulesSection(name, driveFolder)
  // Before the sections it may stand for: their writers read its list.
  ensureSharedRulesSection(name)
  ensureFleetRosterSection(name)
  ensureProjectRootInClaudeMd(name)
  ensureAutonomySection(name)
  ensureSkillsPathTrapSection(name)
  ensureSkillSectionCurrent(name)
  // SCAFFOLDTZBLOCK1206: the time section, replaced only as a marked block or where it is a shipped text unedited.
  ensureTimeHandlingSection(name)
  ensureSystemDirectiveAuthSection(name)
  ensureAgentIdHeaderSection(name)
  // OPT-IN, DEFAULT OFF (PR #1357 review). The THIN CHIEF handoff is this
  // fleet's reporting standard -- how a specialist hands a result to its
  // coordinator -- not a property of the software. Injecting it into every
  // downstream install's agent CLAUDE.md would be shipping our process as if
  // it were a feature. No shipped profile sets the flag, so a fresh install
  // gets nothing; the fleet that wrote it opts in on its own profiles.
  // Turning the flag off does not remove a section an agent already carries:
  // ensureThinChiefHandoffSection only appends, and nothing here deletes.
  if (profileWantsThinChiefHandoff(profile)) ensureThinChiefHandoffSection(name)
  ensureMemorySearchLabelSection(name)
  // MEMFACTCHANGE1118: when a fact changes, the old memory is fixed in the same round.
  ensureMemoryFactChangeSection(name)
  ensureFleetAuthSection(name)
  ensureEvidenceSection(name)
  ensureMcpListChannelSection(name, agentMayCarryChannel)
  ensureMessageCloseSection(name)
  // #2232: a strict (dontAsk) agent's recipes for the creation-time text, through the helper.
  ensureStrictApiSection(name)
  // VOICETOKENLEAK1101 PR-A2: every other agent on the helper gets the same recipes, overriding its body curl.
  ensureApiHelperSection(name)
  ensureBackgroundCheckpointSection(name)
  // ENVATLEAK1114: the backslash the delivery layer puts before an at-sign, explained to the reader.
  ensurePaneAtEscapeSection(name)
  // Again, now that the section writers have run: the block's last line names what they left out.
  ensureSharedRulesSection(name, 'after-writers')
  // SOULNOLOAD1114: the agent's SOUL.md text, copied in with its at-signs neutralized (never an import).
  ensureSoulSection(name)
}

// PREFIXCACHE1213: opt-in per agent (a marker file in its dir) for the CLI's --exclude-dynamic-system-prompt-sections, which moves
// cwd/env/memory paths/git status out of the system prompt so a fresh session can read the prompt prefix from cache. A trial
// switch: remove the file to go back. shortcut: the dashboard start path and the sub-agent respawn in scripts/watchdog.sh carry
// it; these do not (add the flag there if the trial is kept): the remote launch (ssh-tmux.ts), the worker launch
// (agent-worker.ts) and every main-session respawn (channel-monitor.ts, stuck-modal-guard.sh, channels.sh (two places) and
// channel-watchdog.sh).
export function excludeDynamicPromptFlag(name: string): string {
  return existsSync(join(agentDir(name), '.exclude-dynamic-prompt')) ? '--exclude-dynamic-system-prompt-sections ' : ''
}

// CODEMODEFLAG1119: the launch piece for the per-agent Code Mode switch. Empty when off: the variable is then only
// unset (unsetTokens in startAgentProcess), so an agent without codeMode launches exactly as before apart from that.
export function codeModeLaunchEnv(enabled: boolean): string {
  // n1 (Dani): off is an explicit 0, not only an unset: 0 wins over an env block in a shared settings.json.
  return `export CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=${enabled ? '1' : '0'} && `
}

// CODEMODEFLAG1119 (Q2): whether this launch really runs in Code Mode. Only with the switch on AND the agent on its
// OWN isolated config dir, whose .claude.json then carries the two caveat keys (re-ensured here, idempotent: the PUT
// wrote them, and a never-launched agent's file only exists after provisioning). Anything else launches WITHOUT Code
// Mode and says why: the first Code Mode session would otherwise stop on "Yes, turn on Code Mode" in an unattended
// pane, and the keys are never written into a shared or operator-configured .claude.json.
export function resolveCodeModeLaunch(name: string, claudeConfigDir: string | null): boolean {
  if (!readAgentCodeMode(name)) return false
  if (!claudeConfigDir || claudeConfigDir !== agentIsolatedConfigDir(name)) {
    logger.warn({ name, claudeConfigDir }, 'Code Mode is on for this agent, but it does not run on its own isolated config dir; launching WITHOUT Code Mode')
    return false
  }
  try {
    const r = setCodeModeCaveats(join(claudeConfigDir, '.claude.json'), true, { groupShared: readAgentRunAsUser(name) != null })
    if (r === 'written' || r === 'unchanged') return true
    logger.warn({ name, result: r }, 'Code Mode: the caveat keys could not be ensured in the isolated .claude.json; launching WITHOUT Code Mode')
  } catch (err) {
    logger.warn({ err, name }, 'Code Mode: the isolated .claude.json is unreadable; launching WITHOUT Code Mode')
  }
  return false
}

// Null when `path` is (now) a real directory; otherwise the reason it is not.
// Creates a missing directory non-recursively (its parent was checked first).
function ensureRealRelayDir(path: string): string | null {
  const unreachable = (err: unknown) => `relay spool path is unreachable (${(err as NodeJS.ErrnoException)?.code ?? (err instanceof Error ? err.message : String(err))}): ${path}`
  let st
  try {
    st = lstatSync(path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return unreachable(err)
    try {
      try {
        mkdirSync(path, { mode: 0o700 })
      } catch (mkErr) {
        if ((mkErr as NodeJS.ErrnoException).code !== 'EEXIST') throw mkErr
      }
      st = lstatSync(path)
    } catch (err2) {
      return unreachable(err2)
    }
  }
  if (st.isSymbolicLink()) return `relay spool path is a symlink: ${path}`
  if (!st.isDirectory()) return `relay spool path is not a directory: ${path}`
  return null
}

// codexSandbox=relay (CARD 2436459e): the dashboard relay daemon runs OUTSIDE
// the Codex workspace-write sandbox and is the only holder of the agent's
// dashboard token. Codex starts the MCP shim outside the command sandbox
// (measured on Codex 0.163.0, Linux); it holds no secret and uses the spool under
// store/, which the relay profile hides from the sandbox. The daemon starts
// after launcher validation and before tmux, so readiness failure leaves no session.
async function startDashboardRelayDaemon(name: string): Promise<{ ok: true } | { ok: false; error: string }> {
  await stopDashboardRelay(name)
  const relayDir = codexRelayDir(name)
  mkdirSync(join(PROJECT_ROOT, 'store'), { recursive: true, mode: 0o700 })
  // Verify the whole spool chain (parent first) before any chmod, rm or open.
  const auditDir = join(PROJECT_ROOT, 'store', 'codex-relay-audit')
  for (const path of [join(PROJECT_ROOT, 'store', 'codex-relay'), relayDir, join(relayDir, 'requests'), join(relayDir, 'responses'), auditDir]) {
    const reason = ensureRealRelayDir(path)
    if (reason) return { ok: false, error: reason }
  }
  for (const path of [relayDir, join(relayDir, 'requests'), join(relayDir, 'responses')]) chmodSync(path, 0o700)
  // A marker left behind by a SIGKILLed daemon would make a daemon that never
  // comes up look ready, so any stale one goes before the spawn; the fresh
  // daemon re-creates it naming its own pid, and readiness is that pid.
  rmSync(join(relayDir, 'relay.ready'), { force: true })
  const dashboardUrl = process.env.MARVEEN_DASHBOARD_URL || 'http://localhost:3420'
  const logFd = openSync(join(relayDir, 'relay.log'), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
  // The per-request audit trail lives under store/, OUTSIDE the sandbox-writable
  // workspace, alongside the relay's protected spool, log and pid file.
  const relayChild = spawn(process.execPath, [
    join(PROJECT_ROOT, 'scripts', 'codex-relay', 'relay.mjs'),
    '--agent', name,
    '--relay-dir', relayDir,
    '--token-file', dashboardTokenPathFor(name),
    '--dashboard-url', dashboardUrl,
    '--audit-log', join(auditDir, `${name}.log`),
  ], { detached: true, stdio: ['ignore', logFd, logFd] })
  rmSync(join(relayDir, 'relay.pid'), { force: true })
  writeFileSync(join(relayDir, 'relay.pid'), String(relayChild.pid), { flag: 'wx', mode: 0o600 })
  relayChild.unref()
  const readyMarker = join(relayDir, 'relay.ready')
  // Ready only when the marker names THE pid we spawned: a marker written by
  // anyone else is not proof this daemon came up.
  const daemonReady = () => {
    try {
      return readFileSync(readyMarker, 'utf-8').trim() === String(relayChild.pid)
    } catch {
      return false // absent or unreadable yet: keep polling until the deadline
    }
  }
  const deadline = Date.now() + 3000
  while (!daemonReady() && Date.now() < deadline) await delay(100)
  if (!daemonReady()) {
    relayChild.kill('SIGKILL')
    rmSync(join(relayDir, 'relay.pid'), { force: true })
    closeSync(logFd)
    return { ok: false, error: 'relay daemon did not become ready' }
  }
  closeSync(logFd)
  return { ok: true }
}

// CODEXSEARCHTAINT1224: the start that ends an agent's web search mark. Called once the agent is known not to run, before
// anything of the new session: the relay is stopped, and what the last session left unsent in its spool is dropped, or
// the new relay would send it as new. The returned step writes the mark's end; each start calls it right before its tmux
// new-session. Any failure leaves the mark open: the agent starts, and its messages stay untrusted.
async function settleSearchMark(name: string): Promise<() => void> {
  const keepOpen = (err: unknown) => logger.warn({ err, name }, 'web search mark not closed: the agent\'s messages stay untrusted')
  try {
    if (!searchMarkToClose(name)) return () => {}
    await stopDashboardRelay(name)
    dropUnsentRelayRequests(name)
  } catch (err) {
    keepOpen(err)
    return () => {}
  }
  return () => {
    try {
      // Another start may have made the session while this one waited for its relay: that session may still search.
      if (agentRunState(name) !== 'stopped') throw new Error('the agent is already running')
      closeSearchMark(name, lastAgentMessageId())
    } catch (err) { keepOpen(err) }
  }
}

function dropUnsentRelayRequests(name: string): void {
  const relayDir = codexRelayDir(name)
  const requests = join(relayDir, 'requests')
  for (const path of [dirname(relayDir), relayDir, requests]) {
    const st = lstatSync(path, { throwIfNoEntry: false })
    if (!st) return // no spool, nothing unsent
    if (!st.isDirectory()) throw new Error(`relay spool path is not a plain directory: ${path}`)
  }
  for (const entry of readdirSync(requests, { withFileTypes: true })) {
    if (!entry.isDirectory()) unlinkSync(join(requests, entry.name)) // the relay never sends a directory
  }
}

// Counterpart of startDashboardRelayDaemon for stopAgentProcess: the daemon was
// spawned detached, outside the tmux session, so it survives kill-session and
// must be stopped on its own pid. SIGTERM makes relay.mjs unlink relay.ready
// and exit 0; escalate to SIGKILL only if it is still alive after 2s.
// True when ps still proves the pid is THIS agent's relay daemon: interpreter,
// then exactly this script, this agent, this relay dir, then --token-file.
function isRelayDaemonCommand(command: string, name: string, relayDir: string): boolean {
  const text = command.trim()
  const script = join(PROJECT_ROOT, 'scripts', 'codex-relay', 'relay.mjs')
  const expected = ` ${script} --agent ${name} --relay-dir ${relayDir} --token-file`
  // argv[0] is the interpreter: this process's own execPath (which may contain spaces) or one whitespace-free token.
  let rest: string
  if (text.startsWith(`${process.execPath} `)) rest = text.slice(process.execPath.length)
  else {
    const m = /^\S+( .*)$/s.exec(text)
    if (!m) return false
    rest = m[1]
  }
  return rest === expected || rest.startsWith(`${expected} `)
}

export async function stopDashboardRelay(name: string, opts: { readCmdline?: (pid: number) => string } = {}): Promise<void> {
  const relayDir = codexRelayDir(name)
  const pidPath = join(relayDir, 'relay.pid')
  if (!existsSync(pidPath)) return
  // A stale pid file may name a pid the kernel has reused. Require a positive
  // integer and verify this agent's daemon command before sending any signal.
  const discardPidFile = (reason: string, pid?: number) => {
    logger.warn({ relayDir, pid, reason }, 'stopDashboardRelay: refusing relay.pid, removing the file without signalling')
    rmSync(pidPath, { force: true })
  }
  // ps works on Linux and macOS. Injectable so tests can replay pid reuse
  // or a vanished process between the pre-signal and SIGKILL-time checks.
  const readCmdline = opts.readCmdline ?? ((pid: number) => execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf-8' }))
  const rawPid = readFileSync(pidPath, 'utf-8').trim()
  if (!/^[0-9]+$/.test(rawPid)) {
    discardPidFile(`relay.pid content is not a bare non-negative integer: ${JSON.stringify(rawPid)}`)
    return
  }
  const pid = Number.parseInt(rawPid, 10)
  if (pid <= 0) {
    discardPidFile('relay.pid content is not a positive pid', pid)
    return
  }
  let cmdline: string
  try {
    cmdline = readCmdline(pid)
  } catch (err) {
    discardPidFile(`cannot read ps command for pid ${pid} (${err instanceof Error ? err.message : String(err)})`, pid)
    return
  }
  if (!isRelayDaemonCommand(cmdline, name, relayDir)) {
    discardPidFile(`pid ${pid} is not this agent's relay daemon (cmdline is not <interpreter> ${join(PROJECT_ROOT, 'scripts', 'codex-relay', 'relay.mjs')} --agent ${name} --relay-dir ${relayDir} --token-file ...)`, pid)
    return
  }
  try {
    try { process.kill(pid, 'SIGTERM') } catch { /* ESRCH: already gone */ }
    const deadline = Date.now() + 2000
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0)
      } catch {
        break // ESRCH: the daemon is gone.
      }
      await delay(100)
    }
    if (Date.now() >= deadline) {
      // R2-1 review (fix 8): the identity check above ran before SIGTERM, and
      // the daemon may have exited during the poll window with the kernel
      // reusing the pid meanwhile -- an unconditional SIGKILL here could hit
      // an unrelated process, so the cmdline is re-verified first.
      let cmdlineAtDeadline: string | undefined
      try {
        cmdlineAtDeadline = readCmdline(pid)
      } catch {
        /* ps command unreadable: the process is gone, nothing to signal */
      }
      if (cmdlineAtDeadline !== undefined) {
        if (!isRelayDaemonCommand(cmdlineAtDeadline, name, relayDir)) {
          logger.warn({ relayDir, pid }, 'stopDashboardRelay: pid no longer this agent\'s relay daemon at SIGKILL time (pid reuse?); skipping SIGKILL')
        } else {
          try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
        }
      }
    }
  } finally {
    rmSync(pidPath, { force: true })
  }
}

// AGENTTOKENS1104: the token step of a start (agent-tokens.ts prepareAgentToken): an error text when the agent must not
// start, else the launch piece of a listed agent, on the path the step has checked (null: not listed). Called only once
// the agent is known not to be running: it may remove the token file of a delisted agent.
function agentTokenStep(name: string): { refusal: string | null; ownEnv: string | null } {
  const t = prepareAgentToken(name)
  if (t.kind !== 'refused') return { refusal: null, ownEnv: t.kind === 'own' ? `export MARVEEN_TOKEN_FILE=${shSingleQuote(t.path)} && ` : null }
  logger.error({ name, reason: t.reason }, 'agent token: agent NOT started (AGENT_TOKENS_FOR, no fallback to the shared token)')
  return { refusal: `agent token: ${t.reason}`, ownEnv: null }
}

export async function startAgentProcess(name: string, opts: StartOpts = {}): Promise<{ ok: boolean; pid?: number; error?: string }> {
  const dir = agentDir(name)
  if (!existsSync(dir)) return { ok: false, error: 'Agent not found' }
  // MIOAGENTINSTALL1114 (plan 7.4): an unfinished package install, missing package files, or a broken shell.
  const packageRefusal = packageStartRefusal(name, dir)
  if (packageRefusal !== null) {
    logger.warn({ name, refusal: packageRefusal }, 'agent start refused by the package guard')
    return { ok: false, error: packageRefusal }
  }
  // PRI3HARDEN1118 point 2 (Samu 81355): PACKAGE.md + LOCAL.md scanned in report mode on every start, as the EPERM
  // fallback does; nothing is blocked here.
  reportPackageLayersAtStart(name, dir)

  // Dispatch before Claude authentication, plans, rotation or model resolution.
  try {
    const engineConfig = readAgentEngineConfig(name)
    // CODEXCONFHATAR1212: a boundary value the owner has not confirmed stops the start, on both engines.
    if (engineConfig.pending?.length) {
      logger.warn({ name, pending: engineConfig.pending }, 'agent start refused: engine boundary waits for the owner')
      return { ok: false, error: engineBoundaryPendingError(engineConfig.pending) }
    }
    if (engineConfig.engine === 'codex') {
      validateAgentEngineConfig(name, engineValidationInput(name, engineConfig))
      // A Codex agent may own exactly one channel: its own Telegram bot (bridge in the dashboard).
      if (name === MAIN_AGENT_ID || readAgentExtraChannels(name).length || (agentHasChannel(name) && !codexTelegramChannel(name))) {
        return { ok: false, error: 'Codex agents cannot own channel bindings' }
      }
      if (isAgentRunning(name)) return { ok: false, error: 'Agent is already running' }
      if (engineConfig.codexWebSearch && !codexWebSearchOnThisSystem()) {
        logger.warn({ name }, 'codex agent start refused: web search is on, and this system is not macOS')
        return { ok: false, error: `${CODEX_WEB_SEARCH_MACOS_ONLY} Turn web search off in this agent's settings, then start it again.` }
      }
      assertPlainRelayAgentFiles(dir, { profile: engineConfig.codexSandbox, webSearch: engineConfig.codexWebSearch })
      // CODEXUI1213: no start without a login in the agent's Codex home (only the file's presence is checked).
      if (!codexHomeLoggedIn(engineConfig.codexConfigDir!)) {
        logger.warn({ name }, 'codex agent start refused: no Codex login in its home')
        return { ok: false, error: codexLoginMissingError(engineConfig.codexConfigDir!) }
      }
      const codexToken = agentTokenStep(name)
      if (codexToken.refusal) return { ok: false, error: codexToken.refusal }
      // MCPJSON0600-1121: the Codex branch returns before the Claude-path narrowing below, and scaffoldAgentDir reads
      // this file's servers into the Codex home -- so a pre-fix 0644/0664 .mcp.json is narrowed here too, first.
      if (tightenMcpJsonMode(join(dir, '.mcp.json'))) {
        logger.info({ name }, '.mcp.json narrowed to 0600')
      }
      scaffoldAgentDir(name)
      // codexIdentity=overrides: the third launcher argument is the agent's own
      // overrides file, so its identity rides on argv instead of the shared
      // seat's config.toml (see renderCodexOverrides). Default stays two args.
      const launcherArgs = engineConfig.codexIdentity === 'overrides'
        ? [join(PROJECT_ROOT, 'scripts/codex-agent.sh'), engineConfig.codexConfigDir!, dir, codexLaunchFilePath(name)]
        : [join(PROJECT_ROOT, 'scripts/codex-agent.sh'), engineConfig.codexConfigDir!, dir]
      // Under the fleet-wide AGENT_TOKENS the Codex command stays what it was; AGENT_TOKENS_FOR names the token file here too.
      const codexTokenEnv = codexToken.ownEnv ?? (agentTokenMode(name) === 'fleet' ? '' : helperTokenEnv(name, shSingleQuote))
      const command = `${CHANNEL_TOKEN_UNSET} && ${codexTokenEnv}${execFileSync('bash', launcherArgs, {
        encoding: 'utf-8', timeout: 10000,
        // CODEXUI1213: the model and the effort from the store record; empty = not set, so an inherited value never applies.
        // CODEXINSTALL1214: the binary the launcher checks and passes on: the owner's MARVEEN_CODEX_BIN, else the
        // dashboard's own install (.codex-cli), else codex on PATH.
        env: { ...process.env, MARVEEN_CODEX_BIN: engineConfig.codexBinary ?? codexBinForLaunch(), MARVEEN_CODEX_SANDBOX: engineConfig.codexSandbox,
          MARVEEN_CODEX_MODEL: engineConfig.codexModel ?? '', MARVEEN_CODEX_EFFORT: engineConfig.codexEffort ?? '',
          MARVEEN_CODEX_WEB_SEARCH: engineConfig.codexWebSearch ? '1' : '' },
      }).trim()}`
      // Compose first: the launcher only prints and validates the binary/profile.
      // Then start the relay daemon and spool before tmux; readiness failure
      // refuses the start without leaving an agent session behind.
      // CODEXOPEN1214: a full-access agent with Gromzo runs the relay shim too (its Gromzo reply path), so it gets the
      // daemon as well.
      const gromzo = readAgentGromzo(name)
      // CODEXTGREPLY1216: an agent whose channel is its own Telegram bot answers through the shim, so it gets the daemon too.
      const telegram = codexTelegramChannel(name)
      const relayDaemon = engineConfig.codexSandbox === 'relay' || gromzo || telegram
      const endSearchMark = await settleSearchMark(name)
      if (relayDaemon) {
        const relay = await startDashboardRelayDaemon(name)
        if (!relay.ok) return { ok: false, error: relay.error }
      }
      const session = agentSessionName(name)
      try {
        endSearchMark()
        runTmux(agentTmuxTarget(name), ['new-session', '-d', '-s', session, command], { timeout: 10000 })
      } catch (err) {
        if (relayDaemon) {
          try {
            await stopDashboardRelay(name)
          } catch (stopErr) {
            logger.warn({ err: stopErr, name }, 'failed to stop the relay daemon after tmux new-session failed')
          }
        }
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
      // CODEXGROMZOCH1213: Gromzo for a Codex agent is the dashboard's own mxd connection (gromzo-codex-bridge.ts),
      // in either profile (CODEXOPEN1214).
      if (gromzo) startGromzoCodexBridge(name)
      if (codexTelegramChannel(name)) startTelegramCodexBridge(name)
      requeueAbandonedAndNotify(name)
      return { ok: true }
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }

  // Remote agents are handled entirely by the ssh path above (with its own
  // start guard), before any local already-running check / scaffolding.
  const remote = readAgentRemoteConfig(name)

  // Per-agent setup-token file (agent-config.json "oauthTokenFile", 2fb86ef2).
  // Decided before ANY launch step, remote agents included: a present but
  // unusable field refuses the start, loudly, and never falls back to the fleet
  // token (see agent-oauth-token-file.ts). Absent field -> 'unset' -> every
  // branch below runs exactly as before.
  const ownOauth = decideOwnOauthToken({
    rawConfigJson: readFileOr(join(dir, 'agent-config.json'), '{}'),
    isMainAgent: name === MAIN_AGENT_ID,
    isRemote: !!(remote.host && remote.workdir),
    // The launcher's own discriminators (see isCustom / isClaude below): a set
    // customProvider wins over every model pattern, and for the rest the
    // resolved model must start with claude-.
    isCustomProvider: readAgentCustomProvider(name) !== null,
    isClaudeModel: resolveOpenRouterModel(readAgentModel(name)).startsWith('claude-'),
    authMode: readAgentAuthMode(name),
    hasExplicitConfigDir: readAgentClaudeConfigDir(name) !== null,
    hasClaudePlan: !!readAgentClaudePlan(name),
    fleetTokenPath: FLEET_OAUTH_TOKEN_PATH,
    uid: typeof process.getuid === 'function' ? process.getuid() : null,
  })
  if (ownOauth.kind === 'refused') {
    logger.error(
      { name, path: ownOauth.path, reason: ownOauth.reason, detail: ownOauth.detail },
      'oauthTokenFile: agent NOT started (fail-closed, no fallback to the fleet token)',
    )
    return { ok: false, error: `oauthTokenFile: ${ownOauth.reason}${ownOauth.detail ? ` (${ownOauth.detail})` : ''}` }
  }
  const ownTokenFile = ownOauth.kind === 'ok' ? ownOauth.path : null

  // BASHSANDBOX1022: an agent on the owner's BASH_SANDBOX_AGENTS list runs its Bash in Claude Code's
  // sandbox, configured by a --settings file this start writes (see bash-sandbox.ts). Fail closed: a
  // listed agent that cannot get its file, or runs on a remote host the file cannot follow, is not
  // started -- starting it unsandboxed would turn the switch into a label.
  let bashSandboxFlag = ''
  try {
    const sandboxFile = syncBashSandboxSettings(name)
    if (sandboxFile) {
      if (remote.host && remote.workdir) {
        logger.error({ name }, 'bash-sandbox: agent NOT started (listed in BASH_SANDBOX_AGENTS, but remote agents cannot be sandboxed)')
        return { ok: false, error: 'bash-sandbox: a remote agent cannot be sandboxed; take it off BASH_SANDBOX_AGENTS' }
      }
      bashSandboxFlag = ` --settings ${shSingleQuote(sandboxFile)}`
      logger.info({ name, path: sandboxFile }, 'bash-sandbox: agent starts with its Bash sandbox settings')
    }
  } catch (err) {
    logger.error({ err, name }, 'bash-sandbox: agent NOT started (fail-closed, its sandbox settings could not be written)')
    return { ok: false, error: `bash-sandbox: ${err instanceof Error ? err.message : String(err)}` }
  }

  if (remote.host && remote.workdir) {
    // The token file is on this machine, so a listed agent on another host could only run on the shared token.
    if (agentTokenMode(name) === 'listed') {
      logger.error({ name }, 'agent token: agent NOT started (listed in AGENT_TOKENS_FOR, but it runs on a remote host)')
      return { ok: false, error: 'agent token: a remote agent cannot have its own token; take it off AGENT_TOKENS_FOR' }
    }
    return startRemoteAgentProcess(name, remote.host, remote.workdir, opts, await settleSearchMark(name))
  }

  // AGENTISO1123 (PR-A): an explicitly configured security profile that is missing or unreadable refuses the start
  // (fail-closed) instead of falling back to the permissive `default`. Decided before any scaffolding is written;
  // the resolved profile is reused below, so the settings are written from the very profile this check read.
  const startProfile = decideStartProfile(resolveAgentSecurityProfile(name), readAgentSecurityProfile(name) !== 'default')
  if (!startProfile.ok) {
    logger.error({ name, error: startProfile.error }, 'security profile: agent NOT started (fail-closed, no fallback to default)')
    return { ok: false, error: startProfile.error }
  }

  // Opt-in per-agent auto-memory isolation (local agents only; a remote
  // workdir cannot be provisioned from here). Default OFF: without the
  // memoryIsolation flag this is a no-op and the shared-memory behavior of
  // existing installs is byte-identical.
  if (readAgentMemoryIsolation(name)) startMemoryIsolation(name, dir)

  // Linux shared-credentials race guard (opt-in, default OFF; no-op on macOS
  // and without the flag). Runs before launch so a valid setup-token retires
  // the rotating ~/.claude/.credentials.json; idempotent, so calling it per
  // start also self-heals if Claude Code recreates the file on a refresh.
  renameSharedCredentialsIfSafe(claudeBin())

  // Shared-root agents park on the first-run "Select login method" picker when
  // ~/.claude.json lost hasCompletedOnboarding (2026-07-15 bootcamp incident);
  // idempotent re-seed before every launch.
  ensureSharedClaudeOnboarded()


  if (isAgentRunning(name)) return { ok: false, error: 'Agent is already running' }
  // The way back (MEMSHARED1104): only here, past the running check, so the stub never goes from under a live session.
  if (!readAgentMemoryIsolation(name)) endMemoryIsolation(name, dir)
  const tokenStep = agentTokenStep(name)
  if (tokenStep.refusal) return { ok: false, error: tokenStep.refusal }
  const endSearchMark = await settleSearchMark(name)

  const agentProvider = resolveAgentProvider(name)
  const provider = getProvider(agentProvider)
  const agentChannelDir = channelStateDir(agentProvider, dir)
  // GROMZONOPROVIDER1108 (Dani 73593): the launch path has its own guard, the same one agentHasChannel asks first, so a
  // sub-agent never launches with a provider sub-agents may not use (gromzo), whatever a token reader would return.
  const providerAllowed = subAgentMayUseProvider(agentProvider)
  const token = providerAllowed ? readChannelToken(agentProvider, join(agentChannelDir, '.env')) : null
  // Backward compat: try legacy Telegram token if provider-aware lookup misses
  let hasChannel = !!token
  if (!token && agentProvider === 'telegram') {
    const legacyToken = parseTelegramToken(name)
    hasChannel = !!legacyToken
    // Channel-less agents (inter-agent only, no direct Telegram/Slack) are allowed to start
  }

  // AGENTEXTRACH1006: co-listen providers next to the primary one. Only an
  // extra whose OWN state dir holds a token takes part; a configured but
  // tokenless one is skipped loudly rather than loading a plugin that could
  // fall back to another bot's token.
  // GROMZOAGENTS1028: the Gromzo channel rides the same launch fields (plugin
  // id, --channels arg, env exports), never `providers`: it has no token or
  // state dir for the reaper, the state fence or the token probes to act on.
  const extraLaunch = buildExtraChannelLaunch(readAgentExtraChannels(name), agentProvider, dir, undefined,
    readAgentGromzo(name)
      ? { slug: name, sockUsable: mxdAgentSockUsable(), tokenFile: gromzoTokenFile(name) }
      : undefined)
  // GROMZOGATECONF1030 (c): the agent's own agent-config.json is no gate source any more (the agent can write it).
  if (agentConfigCarriesSenderRoleGate(name)) {
    logger.warn({ name }, 'senderRoleGate in agent-config.json is ignored: the gate is read from store/agent-sender-role-gates.json only')
  }
  if (extraLaunch.skipped.length > 0) {
    logger.warn({ name, skipped: extraLaunch.skipped }, 'extraChannels: provider configured but no token in its state dir -- not loaded')
  }
  // GROMZOMXDINSTALL1102 Q5: the staged gromzo-local marketplace registered in the shared
  // ~/.claude/plugins BEFORE this agent's isolated config is seeded from it (gromzo-marketplace.ts).
  if (extraLaunch.gromzo === 'on') {
    const reg = ensureGromzoMarketplace({
      pluginsDir: join(homedir(), '.claude', 'plugins'),
      pluginRoot: join(homedir(), 'marveen-local-plugins', 'gromzo'),
      projectRoot: PROJECT_ROOT,
    })
    if (reg === 'registered') logger.info({ name }, 'gromzo: the gromzo-local marketplace registered')
    else if (reg !== 'present') logger.warn({ name, reg }, 'gromzo: the gromzo-local marketplace is not registered')
  }
  if (extraLaunch.gromzo === 'skipped-no-socket' || extraLaunch.gromzo === 'skipped-bad-name') {
    logger.warn({ name, gromzo: extraLaunch.gromzo }, 'gromzo: configured but not loaded (no usable mxd agent.sock, or a name mxd refuses)')
  }
  const hasExtraChannels = extraLaunch.providers.length > 0 || extraLaunch.gromzo === 'on'
  const hasAnyChannel = hasChannel || hasExtraChannels

  // Teams name-sync (companion to make-teams-manifest.sh): keep
  // TEAMS_BOT_DISPLAY_NAME in the agent's teams .env equal to the agent's
  // displayName, so the generated Teams manifest names the bot after the agent
  // (not the generic fallback). Idempotent; writes only on drift, non-fatal.
  if (agentProvider === 'teams' && hasChannel) {
    try {
      syncTeamsDisplayName(join(agentChannelDir, '.env'), readAgentDisplayName(name))
    } catch { /* best-effort name-sync; never block launch */ }
  }

  const session = agentSessionName(name)

  try {
    try {
      runTmux(agentTmuxTarget(name), ['kill-session', '-t', exactTmuxTarget(session)])
      await delay(3000)
    } catch { /* ok */ }

    // Reap any orphan poller (bun/node) left over from a previous run BEFORE
    // we spawn the new tmux session. The plugin process is a grandchild of
    // the tmux server, so a tmux kill-session does not always tear it down -
    // it can be orphaned and keep polling getUpdates with the agent's bot
    // token, racing the freshly-spawned poller and producing 409 Conflict on
    // a roughly hourly cadence. See channel-poller-reap.ts.
    try {
      const agentProvider = resolveAgentProvider(name)
      const dir = agentDir(name)
      reapChannelOrphans(agentProvider, dir, { tmuxPath: tmuxBin() })
      for (const p of extraLaunch.providers) reapChannelOrphans(p, dir, { tmuxPath: tmuxBin() })
    } catch (err) {
      logger.warn({ err, name }, 'pre-launch channel-poller reap failed (continuing)')
    }

    // Also reap DETACHED channel claudes (the parent-process leak): a prior
    // --continue session that survived kill-session keeps a poller 409-racing
    // this agent's bot token, which the health monitor reads as "down" and
    // restarts -- a self-feeding thrash loop (zara, 2026-06-03). We just killed
    // this agent's tmux session above, so its leftover claude is now detached;
    // pane attribution spares every live sibling and the main session.
    try {
      reapDetachedChannelClaudes({ tmuxPath: tmuxBin() })
    } catch (err) {
      logger.warn({ err, name }, 'pre-launch detached-claude reap failed (continuing)')
    }
    // MXDAGENTSOCKID1106 (b): the gromzo plugins of the claudes killed above (and of this agent's old session)
    // outlive them; a leftover keeps this agent's agent.sock binding and pops its messages.
    try {
      reapGromzoOrphans({ tmuxPath: tmuxBin() })
    } catch (err) {
      logger.warn({ err, name }, 'pre-launch gromzo-orphan reap failed (continuing)')
    }

    // Custom provider check runs FIRST and BEFORE resolveOpenRouterModel, so
    // an explicit customProvider field in agent-config.json takes priority over
    // all string-pattern discriminators. This prevents model ids like `mistral:7b`
    // from accidentally matching the Ollama branch when the operator intends a
    // custom Anthropic-compatible endpoint.
    // DEFAULTCLIGUARD927: an agent that resolved no model of its own launches
    // the install default, guarded against a CLI that cannot run it.
    settleLatestModelForStart(name)
    const resolvedModel = resolveAgentModelDetailed(name)
    const rawModel = resolvedModel.source === 'default' ? await launchableInstallDefault(`agent:${name}`) : resolvedModel.model
    const customProviderId = readAgentCustomProvider(name)
    // isCustom is true whenever an id is set -- even if the definition is missing.
    // The guard below catches the missing-definition case and aborts before any
    // string-pattern discriminator runs, so a deleted provider never silently
    // falls through to the Ollama branch.
    const isCustom = customProviderId !== null
    const customProviderDef = customProviderId ? loadCustomProvider(customProviderId) : null

    if (isCustom && !customProviderDef) {
      // Provider id is set in agent-config but not found in custom-providers.json
      // (deleted via DELETE /api/custom-providers/:id or corrupt store).
      // Abort launch with a clear error rather than silently falling through to Ollama.
      logger.error({ name, customProviderId }, 'Custom provider not found in store -- agent launch aborted. Add it in Settings > Providers.')
      throw new Error(`Custom provider "${customProviderId}" not found. Add it in Settings > Providers.`)
    }

    // `openrouter-auto:<tier>` resolves to the tier's current recommended model
    // (weekly-refreshed); a concrete OpenRouter id (contains '/') passes through.
    // Skip this resolution entirely for custom providers -- their model ids go
    // verbatim to the custom endpoint and have no openrouter-auto semantics.
    const model = isCustom ? rawModel : resolveOpenRouterModel(rawModel)
    const authMode = readAgentAuthMode(name)
    const isClaude = !isCustom && model.startsWith('claude-')
    // 2fb86ef2 backstop: the decision above already refused a custom-provider or
    // non-Claude agent with its own token. Re-checked on the launcher's own
    // isClaude, so a drift between the two predicates refuses instead of
    // launching with a setup-token that no export site will use.
    if (ownTokenFile && !isClaude) {
      logger.error(
        { name, path: ownTokenFile, customProviderId, model },
        'oauthTokenFile: agent is not a Claude OAuth agent -- NOT started (a setup-token cannot take effect here)',
      )
      return { ok: false, error: 'oauthTokenFile: not a Claude OAuth agent' }
    }
    // When authHeader=x-api-key, the CLI's ANTHROPIC_API_KEY approval prompt
    // cannot be answered in --channels mode. Pre-seed the approval into
    // .claude.json (see stampCustomApiKeyApproval) after claudeConfigDir is
    // resolved below. Store the key here so the stamp call has it; Bearer/none
    // providers leave this null (they have no such gate).
    const customApiKeyForApproval: string | null =
      isCustom && customProviderDef?.authHeader === 'x-api-key'
        ? getSecret(customProviderDef.vaultKey ?? '') ?? null
        : null
    // ANTHROPIC_MODEL is REQUIRED for non-Claude models: the interactive TUI
    // validates the `--model` flag against known Anthropic models and silently
    // falls back to the built-in default (claude-opus-...) for an unrecognized
    // value like `qwen3.6:27b` or `deepseek-v4-pro` -- which then errors against
    // the custom ANTHROPIC_BASE_URL ("model does not exist"). The env var is
    // authoritative and bypasses that validation. (`--print` honors --model, but
    // the agents run the TUI.) Single-quoted so a `:` in the tag is shell-safe.
    // Provider discriminator + env-export chain live in resolveProviderEnv (pure,
    // unit-tested in agent-provider-env.test.ts) so a new provider is one branch there.
    // A titok FAJLBA megy, es a launch-parancsba csak a HIVATKOZAS kerul (LATENSKULCSARGV920).
    // A hiba-ag a SZERZOE (a hianyzo vault-kulcs megallitja az inditast, nem esik vissza csendben
    // a rossz backendre); a titok-atadas alakja a MIENK. A ketto nem zarja ki egymast.
    let providerEnv: string
    try {
      providerEnv = resolveProviderEnv(model, (id) => {
        const ertek = (getSecret(id) ?? '').trim()
        return ertek ? launchSecretRef(`${name}.${id}`, ertek) : null
      }, customProviderDef, isCustom ? readAgentCustomProviderContextTokens(name) : null).exportsStr
    } catch (err) {
      // Custom-provider vault key missing (deleted from the vault after the
      // provider was configured). Abort launch with a clear error rather than
      // silently falling through to the wrong backend.
      logger.error({ name, customProviderId, err }, 'Custom provider vault key missing -- agent launch aborted. Add it in the Vault tab.')
      throw err
    }
    // When authMode is 'api', the agent uses its own ANTHROPIC_API_KEY from
    // the vault instead of the host's OAuth. The vault entry ID follows the
    // convention `agent-{name}-api-key`. We inject it as an env var so Claude
    // Code picks it up without needing OAuth credentials at all.
    let apiKeyEnv = ''
    // APIKEYSCOPE1107: the key an authMode=api agent runs on, stamped below once its config dir is known.
    let apiKeyForApproval = ''
    const keyMode = currentAuthKeyMode(join(PROJECT_ROOT, '.env'), FLEET_OAUTH_TOKEN_PATH)
    if (isClaude && authMode === 'api') {
      // Its own vault key, else the host key from .env, EXPLICITLY: it no longer arrives through the tmux global env
      // on a subscription install (APIKEYSCOPE1107). Under the same launch-secret name, so clearLaunchSecrets cleans
      // it. Neither -> the launch is refused: it would come up "Not logged in" or on a credential nobody chose.
      const agentApiKey = getSecret(`agent-${name}-api-key`) || hostApiKey(join(PROJECT_ROOT, '.env'))
      if (!agentApiKey) {
        logger.error({ name }, 'authMode=api: no key (no vault agent-<name>-api-key and no ANTHROPIC_API_KEY in .env) -- agent NOT started')
        return { ok: false, error: 'authMode=api: no API key (vault agent-<name>-api-key or .env ANTHROPIC_API_KEY)' }
      }
      apiKeyForApproval = agentApiKey.trim()
      if (agentApiKey) {
        // Ugyanaz a szabaly, mint a provider-againal: a kulcs FAJLBOL olvasva kerul be, hogy a
        // launch-parancs (es vele a `ps` sora) ne hordozza az erteket (LATENSKULCSARGV920).
        apiKeyEnv = `export ANTHROPIC_API_KEY=${launchSecretRef(`agent-${name}-api-key`, agentApiKey)} && `
      }
    }
    // Apply security profile: write allow/deny list into settings.json, and
    // skip the dangerously-skip-permissions flag for strict profiles so
    // Claude Code enforces the list rather than bypassing it.
    // Role-derived applier-pool: an explicit non-default profile wins, else a
    // `leader` (tech-lead) -> 'applier' (Supabase retained), everyone else ->
    // 'default' (deny-by-default). Keeps a fresh install's tech-lead an applier
    // without hardcoding agent names.
    const profile = startProfile.profile
    writeAgentSettingsFromProfile(name, profile)
    rewriteAgentClaudeMdOnStart(name, profile)
    // A sub-agent must load ONLY its own channel plugin. The user-scope
    // enabledPlugins would otherwise make EVERY sub-agent spawn a telegram
    // (and slack/discord) poller that falls back to the main agent's bot
    // token and fights it over the same getUpdates slot (409 Conflict /
    // orphan-poller churn / recurring MCP disconnects). Scope the agent's
    // settings.json so exactly its configured provider stays enabled and the
    // other channel plugins are forced off; a channel-less agent disables all
    // three. Applies to channel-HAVING sub-agents too (e.g. a slack agent must
    // not also run a telegram poller). Re-applied on EVERY spawn because
    // writeAgentSettingsFromProfile() above regenerates settings.json from the
    // profile template -- so this survives respawns, unlike a one-off manual
    // per-agent override (which a respawn silently wiped). The main agent runs
    // via channels.sh, not this path, so it remains the sole telegram poller.
    //
    // CATASTROPHE GUARD: never scope the MAIN agent's plugins here. marveen is
    // not in agents/ (so listAgentNames never spawns it through this path) and
    // its channel comes up via channels.sh -- but if a future caller ever passed
    // MAIN_AGENT_ID in, scopeChannelPlugins(null) would DISABLE the owner's
    // telegram channel (Szabi's primary line). Refuse outright.
    //
    // Telegram agents use a per-agent .mcp.json to spawn their own bun process
    // instead of the shared --channels flag path. The --channels path goes
    // through the plugin's .in_use/<pid> lock: if one process already holds the
    // lock, every other agent that starts with --channels gets "already in use"
    // and ends up with No MCP servers configured -- no bun, no bot.pid, deaf to
    // inbound Telegram. The mcp.json path bypasses the lock: Claude Code spawns a
    // fresh bun stdio server per agent, each with its own TELEGRAM_STATE_DIR. The
    // stdio tee wrapper restores inbound delivery by persisting notifications to a
    // local inbox that the UserPromptSubmit drain hook pulls into context.
    //
    // OPT-IN / DEFAULT OFF (SUBAGENT_INBOX_TEE). This mcp.json+tee swap is a
    // delivery-path change: it writes inbound message content to a local inbox
    // file for the drain hook to pull. With the flag off, telegram sub-agents
    // keep the upstream `--channels` path unchanged and nothing is written to
    // disk. Only opt in together with the channel-inbox-drain hook + (optionally)
    // SUBAGENT_TELEGRAM_WAKE_ENABLED.
    let useMcpJsonForChannel = false
    if (SUBAGENT_INBOX_TEE && hasChannel && agentProvider === 'telegram' && name !== MAIN_AGENT_ID) {
      try {
        const pluginCacheDir = join(homedir(), '.claude', 'plugins', 'cache', 'claude-plugins-official', 'telegram')
        const versions = existsSync(pluginCacheDir)
          ? readdirSync(pluginCacheDir).filter(v => /^\d+\.\d+\.\d+$/.test(v)).sort().reverse()
          : []
        const pluginVersion = versions[0] ?? '0.0.6'
        const pluginDir = join(pluginCacheDir, pluginVersion)
        const bunBin = join(homedir(), '.bun', 'bin', 'bun')
        // The agent working-dir .mcp.json (NOT .claude/mcp.json) is what Claude Code
        // loads as project-scope MCP config. An empty .mcp.json already present would
        // override .claude/mcp.json, so write to the same file Claude Code reads.
        const mcpJsonPath = join(agentDir(name), '.mcp.json')
        // JSONCLOBBER926B (same risk as the worksource block below): a rewrite from
        // scratch here would destroy any OTHER MCP server the agent has configured in
        // this file (e.g. gmail/google-calendar for a secretary-role agent) on every
        // single respawn -- not a hypothetical, measured live on garagizike 2026-11-21:
        // a restart wiped 4 Google MCP servers down to just the telegram entry. Read
        // the existing file first and keep every entry that is not this one; an
        // existing but corrupt .mcp.json is refused (readJsonObjectForWrite throws),
        // same as the worksource block, so the agent starts without the tee wiring
        // rather than silently destroying an unreadable file.
        let mcpConfig: { mcpServers: Record<string, unknown> } = { mcpServers: {} }
        const existingMcpConfig = readJsonObjectForWrite(mcpJsonPath)
        if (isPlainObject(existingMcpConfig.mcpServers)) mcpConfig = { mcpServers: existingMcpConfig.mcpServers }
        mcpConfig.mcpServers['plugin:telegram:telegram'] = buildTelegramMcpServerConfig(bunBin, pluginDir, agentChannelDir)
        writeMcpJsonFile(mcpJsonPath, JSON.stringify(mcpConfig, null, 2))
        useMcpJsonForChannel = true
        logger.info({ name, pluginVersion, pluginDir }, 'Wrote per-agent mcp.json for telegram plugin')
      } catch (err) {
        logger.warn({ err, name }, 'Could not write mcp.json for telegram agent; falling back to --channels flag')
      }
    }

    // ---- worksource channel (opt-in per agent, default OFF) ----
    //
    // Registers the queue reader as a project-scope stdio MCP server and asks
    // Claude Code to treat it as a CHANNEL, so a queued item arrives as a real
    // turn instead of being typed into the pane.
    //
    // NOT gated on `hasChannel`, deliberately. `hasChannel` means "this agent
    // has a chat-provider bot token", and it arms the plugin watchdog, the /mcp
    // unlock driver and `--continue` suppression. A worksource agent runs no bot
    // poller, so borrowing that flag would make the watchdog hunt for a poller
    // that does not exist, read it as "plugin down", and restart the agent on a
    // loop. The two channel kinds stay orthogonal; an agent may have either,
    // both, or neither.
    //
    // Merged into the SAME .mcp.json the telegram tee writes above, never
    // overwriting it: an agent can legitimately have both a chat channel and a
    // work queue, and clobbering the file would silence the bot.
    //
    // Why the `--dangerously-load-development-channels` flag: Claude Code keeps
    // an allowlist of approved channel plugins and SILENTLY DISCARDS channel
    // notifications from anything else -- the server looks healthy in /mcp and
    // nothing ever arrives. worksource is a local plugin, not a marketplace one,
    // so it is off that list by construction. The flag is scoped to exactly the
    // agents that opted in, and those agents load only the .mcp.json this code
    // writes; it is not applied fleet-wide. (An `allowedChannelPlugins` entry in
    // managed settings is the non-dev route, but it is keyed by plugin +
    // marketplace, which a local plugin has no id in.)
    // Opt-in agent-state-observer mod (MODSTERMEK1005, default OFF): see
    // state-observer.ts. The version is measured only for an agent that has it
    // on, so every other launch is untouched.
    let stateObserverEnv = ''
    if (readAgentStateObserver(name)) {
      const observer = decideStateObserver({
        enabled: true,
        isMainAgent: name === MAIN_AGENT_ID,
        installedCli: (await measureClaudeCliVersion()).version,
        remote: false, // a remote agent took startRemoteAgentProcess above
        runAs: !!agentTmuxTarget(name).runAsUser,
      })
      stateObserverEnv = stateObserverLaunchEnv(observer.load, name, shSingleQuote)
      logger.info({ name, load: observer.load, reason: observer.reason }, 'agent-state-observer launch decision')
    }

    // Opt-in connectors.hu token (default OFF): exported from a launch-secret FILE, never as a literal.
    const connectorsHuEnv = connectorsHuTokenLaunchEnv(
      readAgentConnectorsHuToken(name),
      name === MAIN_AGENT_ID,
      getSecret,
      (value) => launchSecretRef(`${name}.CONNECTORS_HU_TOKEN`, value),
      (msg) => logger.warn({ name }, msg),
      !!agentTmuxTarget(name).runAsUser, // a remote agent took startRemoteAgentProcess above
    )

    let worksourceFlags = ''
    if (readAgentWorksourceChannel(name) && name !== MAIN_AGENT_ID) {
      try {
        const serverPath = join(PROJECT_ROOT, 'plugins', 'worksource', 'server.mjs')
        if (!existsSync(serverPath)) throw new Error(`worksource server not found at ${serverPath}`)
        const mcpJsonPath = join(agentDir(name), '.mcp.json')
        let mcpConfig: { mcpServers: Record<string, unknown> } = { mcpServers: {} }
        // JSONCLOBBER926B: absent -> start from empty; an existing but corrupt
        // .mcp.json is refused (it may hold the agent's other MCP servers), and
        // the refusal lands in this block's catch: the agent starts without the
        // worksource channel, as for any other wiring failure, and the file stays.
        const existing = readJsonObjectForWrite(mcpJsonPath)
        if (isPlainObject(existing.mcpServers)) mcpConfig = { mcpServers: existing.mcpServers }
        mcpConfig.mcpServers.worksource = {
          command: process.execPath,
          args: [serverPath],
          // Passed as MCP server env rather than shell exports: the values are
          // agent-derived paths and this keeps them out of the launch command
          // string entirely, so there is nothing to quote and nothing to escape.
          env: { WORKSOURCE_AGENT_ID: name, WORKSOURCE_DIR: worksourceRootFor(name) },
        }
        writeMcpJsonFile(mcpJsonPath, JSON.stringify(mcpConfig, null, 2))
        // The dev-channels flag takes a TAGGED LIST (`server:<name>` for a manually
        // configured MCP server, `plugin:<name>@<marketplace>` for a plugin one).
        // Measured by the reviewer on the PR head: without the value the CLI exits
        // with `option '--dangerously-load-development-channels <servers...>'
        // argument missing`, i.e. a worksourceChannel agent could not start AT ALL
        // -- not "the plugin is skipped", the process died. (2026-09-03, PR #1099.)
        //
        // AND IT MUST BE THE ONLY FLAG NAMING worksource: passing `--channels
        // server:worksource` ALONGSIDE it silently un-does it. The CLI appends
        // the dev list to the plain list and then resolves the entry with a
        // `find`, so the FIRST match wins -- the plain entry, which carries no
        // dev mark -- and a manually configured (non-plugin) server without that
        // mark is refused by the allowlist gate. Measured on a live agent
        // 2026-09-21 (cli 2.1.110), printed on its own startup screen:
        //   server:worksource · server: entries need --dangerously-load-development-channels
        // The channel was never registered, every delivery was dropped by the
        // client, and the server still logged `delivered` for each one.
        worksourceFlags = ' --dangerously-load-development-channels server:worksource'
        logger.info({ name, serverPath }, 'worksource channel wired for agent')
      } catch (err) {
        // Fail OPEN, on purpose: a worksource agent that comes up without its
        // queue channel still gets its work, because the router leaves the items
        // in pending/ and the reader delivers them on the next successful start.
        // Refusing to launch would trade a delayed message for a dead agent.
        logger.warn({ err, name }, 'Could not wire worksource channel; agent starts without it')
      }
    } else if (name !== MAIN_AGENT_ID) {
      // Opting OUT has to un-write what opting in wrote. .mcp.json is loaded by
      // the CLI on its own, with no flag involved, so an entry left behind keeps
      // spawning a worksource server on every launch -- one with no channel
      // registered and nothing feeding its queue. Harmless to the agent, but it
      // is a process that looks like a working wire, and during the 2026-09-21
      // debugging it cost time twice: a dangling server was mistaken for the one
      // under test. Half-states should not survive a toggle.
      const mcpJsonPath = join(agentDir(name), '.mcp.json')
      try {
        const existing = JSON.parse(readFileSync(mcpJsonPath, 'utf-8')) as { mcpServers?: Record<string, unknown> }
        if (existing?.mcpServers?.worksource) {
          delete existing.mcpServers.worksource
          writeMcpJsonFile(mcpJsonPath, JSON.stringify(existing, null, 2))
          logger.info({ name }, 'worksource channel unwired for agent (opted out)')
        }
      } catch { /* absent or unreadable -> nothing to unwire */ }
    }
    // MCPJSON0600-1121: a .mcp.json from before this fix (0644) is narrowed to 0600 at the next spawn.
    if (name !== MAIN_AGENT_ID && tightenMcpJsonMode(join(agentDir(name), '.mcp.json'))) {
      logger.info({ name }, '.mcp.json narrowed to 0600')
    }

    if (name !== MAIN_AGENT_ID) {
      const settingsPath = join(agentDir(name), '.claude', 'settings.json')
      try {
        const s = JSON.parse(readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>
        // When mcp.json is used for the telegram plugin, force enabledPlugins.telegram
        // to false so Claude Code does not ALSO load the plugin via the marketplace
        // enabledPlugins path -- that would spawn a second bun process and produce
        // 409 Conflict / poller races. When --channels is still used (non-telegram
        // providers or mcp.json write failure), keep the original token-gated logic.
        const scopeProvider = useMcpJsonForChannel
          ? null
          : ownChannelProviderForScope(!!token, agentProvider)
        s.enabledPlugins = scopeChannelPlugins(
          scopeProvider,
          s.enabledPlugins as Record<string, boolean> | undefined,
        )
        // AGENTEXTRACH1006: the co-listen plugins stay on after the
        // primary-only scope above turned them off.
        s.enabledPlugins = enableExtraPlugins(s.enabledPlugins as Record<string, boolean>, extraLaunch.pluginIds)
        writeFileSync(settingsPath, JSON.stringify(s, null, 2))
      } catch (err) {
        logger.warn({ err, name }, 'Could not scope channel plugins for sub-agent')
      }
    }
    const skipFlag = profile.permissionMode === 'strict' ? '' : '--dangerously-skip-permissions '
    // Optional per-agent CLAUDE_CONFIG_DIR (alternate Claude Code config dir,
    // e.g. for routing this agent to a separate Anthropic login). When the
    // agent-config field is missing or blank, claudeConfigDir is null and we
    // emit no export, preserving the default Claude Code behavior.
    // An explicit per-agent config dir wins. Otherwise, a channel sub-agent gets
    // an auto-provisioned isolated config dir so its plugin install cannot collide
    // with the rest of the fleet in the shared ~/.claude (see
    // ensureIsolatedChannelConfigDir). The main agent comes up via channels.sh and
    // keeps the shared root. Isolation is GATED on the fleet OAuth token: the
    // isolated dir carries no .credentials.json, so without CLAUDE_CODE_OAUTH_TOKEN
    // the sub-agent would launch logged-out -- so when the token is absent we skip
    // isolation and keep the shared ~/.claude (the pre-isolation, still-stable
    // behaviour) rather than break auth.
    // Named plan wins over the raw per-agent claudeConfigDir; both are opt-in,
    // so with neither set this is exactly the prior behaviour. The plan's
    // configDir is already launcher-validated (claude-plans.ts reuses
    // expandAndValidateConfigDir). NOTE: this covers regular agents only; the
    // main agent still launches via channels.sh (separate, gated follow-up).
    const planResolution = resolveAgentConfigDir(name)
    if (planResolution.planUnresolved) {
      // The agent has a claudePlan set but it no longer resolves (registry
      // entry removed/renamed). Do NOT silently boot on the host login --
      // surface it. The channelsAllowed enforcement guardrail is a separate
      // gated follow-up; this is just the visibility floor.
      logger.warn(
        { name, plan: readAgentClaudePlan(name) },
        'claude-plan: configured plan id does not resolve in store/claude-plans.json; falling back to raw config-dir / default login',
      )
    }
    let claudeConfigDir = planResolution.configDir
    // Operator-configured, before any auto-isolation below (BYOSUBUNSET1018).
    const configuredConfigDir = claudeConfigDir !== null
    // HOOKSTRIPOWNDIR1206: a configured dir that is the agent's own isolated dir skips provisioning, so it gets the
    // hook strip here (a no-op for any other dir and for a file without the keys).
    if (claudeConfigDir !== null && name !== MAIN_AGENT_ID) stripHookKeysFromOwnConfigDir(name, claudeConfigDir)
    let oauthTokenEnv = ''
    // SUBPLANTOKEN1110: a token-mode plan. Decided and checked BEFORE the
    // launch: the agent either runs on the plan's own token in its isolated
    // dir, or is not started at all -- never on the fleet token in silence.
    let planToken: { secretId: string; statusPath: string } | null = null
    if (planResolution.tokenSecretId) {
      let secretPresent = false
      try { secretPresent = !!(getSecret(planResolution.tokenSecretId) ?? '').trim() } catch { secretPresent = false }
      const decision = planTokenLaunchDecision({
        tokenSecretId: planResolution.tokenSecretId,
        isMainAgent: name === MAIN_AGENT_ID,
        isClaudeModel: isClaude,
        isCustomProvider: isCustom,
        authMode,
        hasOwnTokenFile: ownTokenFile !== null,
        secretPresent,
      })
      const planId = readAgentClaudePlan(name) ?? undefined
      if (decision.kind === 'refuse') {
        return refusePlanTokenLaunch(name, planResolution.tokenSecretId, planId, decision.reason)
      }
      if (decision.kind === 'plan-token') {
        const isolated = ensureIsolatedChannelConfigDir(name, hasChannel ? agentProvider : null, extraLaunch.pluginIds)
        if (!isolated) {
          return refusePlanTokenLaunch(name, decision.secretId, planId, 'plan-token-isolated-config-dir-not-provisioned')
        }
        claudeConfigDir = isolated
        const statusPath = planTokenStatusPath(name)
        writePlanTokenStatus(name, { state: 'pending', secretId: decision.secretId, at: Date.now(), ...(planId ? { planId } : {}) })
        oauthTokenEnv = planTokenExport({
          secretId: decision.secretId,
          nodeBin: process.execPath,
          scriptPath: RESOLVE_PLAN_TOKEN_SCRIPT,
          fleetTokenPath: FLEET_OAUTH_TOKEN_PATH,
          failuresLogPath: join(STORE_DIR, 'channels-failures.log'),
          statusPath,
        })
        planToken = { secretId: decision.secretId, statusPath }
        logger.info({ name, plan: planId, secretId: decision.secretId }, 'claude-plan: sub-agent launches on its plan token (isolated config dir, no fleet fallback)')
      }
    } else if (name !== MAIN_AGENT_ID) {
      clearPlanTokenStatus(name)
    }
    // authMode 'own_team' (OWNTEAMVAK914): the operator explicitly opted this
    // agent OUT of the fleet credential -- it authenticates from its OWN
    // /login credential (dashboard auth-flow -> /login in the agent's tmux).
    // The fleet token must therefore never be exported for it: Claude Code
    // falls back to CLAUDE_CODE_OAUTH_TOKEN whenever the on-disk/Keychain
    // credential is absent or expired, which would silently put the agent
    // back on the shared identity -- exactly what own_team excludes.
    const isOwnTeam = isClaude && authMode === 'own_team'
    // Only Claude-OAuth agents need the fleet token. BYO/custom-endpoint agents
    // (Ollama, DeepSeek, OpenRouter, generic custom) authenticate via their own
    // ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN. Exporting CLAUDE_CODE_OAUTH_TOKEN
    // for those agents causes the Claude CLI to send it to the third-party
    // endpoint instead of the provider credential -> 401 (channel-agent + custom
    // provider bug, 2026-08-05). own_team agents are excluded too, for the
    // reason above.
    const needsFleetOauth = isClaude && authMode !== 'api' && !isOwnTeam
    // Shared-home agents (no isolated config dir) authenticate from the rotating
    // ~/.claude/.credentials.json by default. If the operator has a long-lived
    // fleet setup-token, export it so EVERY locally launched agent uses the
    // stable token instead -- this is what makes the Linux credentials-guard
    // rename safe (a shared sub-agent with no env token would otherwise be
    // locked out once credentials.json is moved aside). No-op without a token.
    if (ownTokenFile) {
      // 2fb86ef2: the agent's own setup-token file, INSTEAD of the fleet file.
      oauthTokenEnv = ownOauthTokenExport(ownTokenFile)
    } else if (!claudeConfigDir && hasFleetOauthToken() && needsFleetOauth) {
      oauthTokenEnv = `export CLAUDE_CODE_OAUTH_TOKEN="$(cat '${FLEET_OAUTH_TOKEN_PATH}')" && `
    }
    // Isolation must also cover CHANNEL-LESS Claude-OAuth agents, not just
    // channel ones. A shared-root agent authenticates from the ROTATING shared
    // credential (macOS Keychain entry / .credentials.json) -- so when that
    // credential rotated or expired, the agent was seen to park on a 401 even
    // though the fleet token exported right next to it was fine (dani/geri
    // recurring outage, 2026-07-25; what later measurements say: the
    // ensureMainAgentIsolatedConfigDir header). Only agents that never touch Anthropic OAuth stay on the
    // shared root: local/BYO-endpoint models (Ollama/DeepSeek/OpenRouter) and
    // per-agent API-key (authMode 'api') agents.
    if (!claudeConfigDir && (hasAnyChannel || needsFleetOauth || isOwnTeam) && name !== MAIN_AGENT_ID) {
      if (isOwnTeam) {
        // own_team isolates WITHOUT the fleet token: the isolated dir is where
        // the agent's own /login credential lives (macOS Keychain scopes the
        // entry per CLAUDE_CONFIG_DIR -- service name carries a sha256 prefix
        // of the dir -- and on Linux the provisioner deliberately never
        // touches .credentials.json, see ISOLATED_CONFIG_SKIP), so the
        // isolation gate must NOT be hasFleetOauthToken() here.
        const isolated = ensureIsolatedChannelConfigDir(name, hasChannel ? agentProvider : null, extraLaunch.pluginIds)
        if (isolated) {
          claudeConfigDir = isolated
          // Linux keeps the credential as a file, so its absence is reliably
          // detectable; on macOS it lives in the Keychain (service-name
          // convention is Claude Code internal, probing it each spawn would
          // false-alarm across versions), so first-run there surfaces as the
          // login screen plus this info line.
          if (process.platform !== 'darwin' && !existsSync(join(isolated, '.credentials.json'))) {
            logger.warn({ name }, 'own_team auth: no .credentials.json in the isolated config dir yet -- run the dashboard auth flow (/login) or the agent parks on the login screen')
          } else {
            logger.info({ name }, 'own_team auth: fleet token not exported; agent authenticates from its own login credential in the isolated config dir')
          }
        } else {
          // Falling back to the shared ~/.claude would put the agent on the
          // OWNER's rotating credential -- the opposite of own_team. Loud.
          logger.warn({ name }, 'own_team auth: isolated config dir provisioning failed; agent falls back to the shared ~/.claude and will use the HOST credential, not its own Team login')
          if (hasAnyChannel) maybeAlertSharedConfigCollision(name)
        }
      } else if (ownTokenFile) {
        // 2fb86ef2: isolated exactly like the fleet branch below; only the token
        // source differs, so the fleet token's presence is irrelevant here.
        const isolated = ensureIsolatedChannelConfigDir(name, hasChannel ? agentProvider : null, extraLaunch.pluginIds)
        if (isolated) {
          claudeConfigDir = isolated
          oauthTokenEnv = ownOauthTokenExport(ownTokenFile)
        }
      } else if (hasFleetOauthToken()) {
        // Token present -> isolation works; any earlier degradation is resolved,
        // so re-arm the one-shot alert for a future token loss.
        resetSharedConfigCollisionAlert()
        // A channel-less agent provisions with a null provider so its isolated
        // settings.json disables EVERY channel plugin -- it has no bot token,
        // so a loaded plugin could only fight the fleet over poller slots.
        const isolated = ensureIsolatedChannelConfigDir(name, hasChannel ? agentProvider : null, extraLaunch.pluginIds)
        if (isolated) {
          claudeConfigDir = isolated
          // Read the token at launch via $(cat) so the literal secret never
          // appears in the JS-built command string or in `ps`. The file is 0600
          // and the value lands only in this process's own environment.
          // BYO/custom-endpoint agents: no OAuth export, only config-dir isolation.
          if (needsFleetOauth) {
            oauthTokenEnv = `export CLAUDE_CODE_OAUTH_TOKEN="$(cat '${FLEET_OAUTH_TOKEN_PATH}')" && `
          }
        }
      } else {
        logger.warn({ name }, 'isolated-config: no fleet OAuth token (store/.claude-oauth-token); keeping shared ~/.claude. Run `claude setup-token` and store it to enable per-agent isolation.')
        // H1: the WARN above is silent. With >1 channel sub-agent sharing
        // ~/.claude this is an active plugin-slot collision -> raise a loud
        // alert. Channel-less agents cannot contend for a plugin slot, so they
        // only get the WARN.
        if (hasAnyChannel) maybeAlertSharedConfigCollision(name)
      }
    }
    // 2fb86ef2: a Claude agent with its own token must run isolated. The shared
    // ~/.claude holds the host's login, settings and plugins too. An exported
    // token won over the host's login there (measured on 2.1.356 with `claude -p`
    // and a fake Keychain command, AUTHEXPIREDSTART1223). The real Keychain and
    // the interactive mode next to a Keychain login were not measured, so the
    // launch still refuses.
    // APIKEYSCOPE1107: an authMode=api agent that would run on the shared ~/.claude of a subscription install gets its
    // own config dir: its key's approval stamp must never land in the shared ~/.claude.json (the main agent and the
    // operator's own CLI read it and would switch to billing the key). Its project dir (memory, transcripts) is
    // copied over once, modes kept; the dir must be past onboarding. Any step failing refuses the launch, loudly:
    // a half-provisioned dir is not a success (Samu 72235).
    if (isClaude && authMode === 'api' && !claudeConfigDir && keyMode !== 'keyonly' && name !== MAIN_AGENT_ID) {
      const isolated = ensureIsolatedChannelConfigDir(name, hasChannel ? agentProvider : null, extraLaunch.pluginIds)
      const copied = isolated
        ? copyProjectsOnce(join(homedir(), '.claude', 'projects'), join(isolated, 'projects'), encodeClaudeProjectDir(dir))
        : false
      if (!isolated || !copied || !isolatedDirReady(isolated)) {
        logger.error({ name, isolated, copied }, 'authMode=api: isolated config dir could not be provisioned (dir, project copy or onboarding state) -- agent NOT started; the shared ~/.claude.json must not carry its key approval')
        return { ok: false, error: 'authMode=api: isolated config dir could not be provisioned' }
      }
      claudeConfigDir = isolated
    }
    if (ownTokenFile && isClaude && !claudeConfigDir) {
      logger.error(
        { name, path: ownTokenFile },
        'oauthTokenFile: isolated config dir could not be provisioned -- agent NOT started (an agent with its own token does not run in the shared ~/.claude)',
      )
      return { ok: false, error: 'oauthTokenFile: isolated config dir could not be provisioned' }
    }
    // 2fb86ef2: the claim is derived from the launch env itself, not from the
    // decision. One verdict drives both the refusal and the log: an 'ok'
    // decision that did not reach oauthTokenEnv would run the agent on the
    // fleet token (or none) while the log said otherwise, so it refuses.
    const ownLaunch = ownOauthLaunchVerdict(ownOauth, oauthTokenEnv)
    if (ownLaunch.kind === 'refuse') {
      logger.error(
        { name, path: ownLaunch.path },
        'oauthTokenFile: own token decided but NOT in the launch env -- agent NOT started (no fallback to the fleet token)',
      )
      return { ok: false, error: 'oauthTokenFile: own token did not reach the launch env' }
    }
    // SUBPLANTOKEN1110: the claim is checked against the launch env itself, like the own-token one above.
    if (planToken && !oauthTokenEnv.includes(`--strict --status ${shSingleQuote(planToken.statusPath)}`)) {
      return refusePlanTokenLaunch(name, planToken.secretId, readAgentClaudePlan(name) ?? undefined, 'plan-token-not-in-launch-env')
    }
    // HOSTINGERSUBAGENTAUTH1122: a Claude agent with no way to sign in on a router install is refused, loudly, instead
    // of starting on the login screen of a shared ~/.claude that holds no login.
    if (subAgentClaudeAuthMissing({
      routerInstall: routerAvailable(PROJECT_ROOT),
      isMainAgent: name === MAIN_AGENT_ID,
      needsClaudeLogin: isClaude && authMode !== 'api' && authMode !== 'own_team',
      tokenExported: oauthTokenEnv !== '',
      // The same condition the host-key branch below uses to export ANTHROPIC_API_KEY (keep the two in step).
      hostKeyLaunch: keyMode === 'keyonly' && needsFleetOauth && !configuredConfigDir && !ownTokenFile && !planToken
        && hostApiKey(join(PROJECT_ROOT, '.env')).trim() !== '',
      configuredConfigDir,
      sharedLoginPresent: sharedClaudeLoginPresent(),
    })) {
      logger.error({ name, model }, 'no-claude-auth: router install without a Claude login -- agent NOT started; switch it to the Hostinger AI Router or add a Claude login')
      return { ok: false, error: 'no-claude-auth: this install has no Claude subscription login. Switch the agent to the Hostinger AI Router (agent settings, Model), add a Claude login, or give the agent its own auth.' }
    }
    if (ownLaunch.kind === 'own') {
      logger.info(
        { name, path: ownLaunch.path, fingerprint: ownLaunch.fingerprint },
        'oauthTokenFile: own setup-token exported instead of the fleet token',
      )
    }
    // Per-project trust pre-seed in the config root this session will ACTUALLY
    // use (isolated CLAUDE_CONFIG_DIR when set, shared ~/.claude.json
    // otherwise). Without it a fresh install's first launch of each agent
    // parks on the "Do you trust the files in this folder?" dialog -- see
    // stampProjectTrustForDir.
    // A per-user agent can write its config dir: these steps work on its own regular file only (AGENTCFGLINKB1224).
    const perUserConfig = claudeConfigDir !== null && readAgentRunAsUser(name) != null
    const perUserOwnDir = isPerUserOwnConfigDir(name, claudeConfigDir)
    const ownDirStat = perUserOwnDir ? lstatSync(claudeConfigDir!, { throwIfNoEntry: false }) : undefined
    if (ownDirStat && (ownDirStat.mode & 0o070) === 0o070) {
      logger.info({ name, gid: ownDirStat.gid },
        'per-user agent: every member of its config dir\'s group can read and change its config files (STAMPMODE1224)')
    }
    stampProjectTrustForDir(
      claudeConfigDir ? join(claudeConfigDir, '.claude.json') : join(homedir(), '.claude.json'),
      dir,
      undefined,
      perUserConfig,
      perUserOwnDir,
    )
    // Isolated config root only: pre-answer the "allow external imports"
    // dialog for the install dir (the root CLAUDE.md's @import is external for
    // agents/<name>) with the default "No" -- see stampExternalIncludesDeclined.
    if (claudeConfigDir) {
      stampExternalIncludesDeclined(join(claudeConfigDir, '.claude.json'), PROJECT_ROOT)
    }
    // Same target file: pre-acknowledge the Fable usage-credit consent so the
    // model-switch dialog (default: Sonnet) never renders -- see
    // stampFableOverageConsent for the drift root-cause chain.
    stampFableOverageConsent(
      claudeConfigDir ? join(claudeConfigDir, '.claude.json') : join(homedir(), '.claude.json'),
      perUserConfig,
      perUserOwnDir,
    )
    // Pre-approve ANTHROPIC_API_KEY for x-api-key custom providers so the
    // "Detected a custom API key" TUI prompt never blocks a --channels agent.
    if (customApiKeyForApproval) {
      stampCustomApiKeyApproval(
        claudeConfigDir ? join(claudeConfigDir, '.claude.json') : join(homedir(), '.claude.json'),
        customApiKeyForApproval,
        perUserConfig,
        perUserOwnDir,
      )
    }
    // APIKEYSCOPE1107: the API key's approval stamp, so the "Detected a custom API key" prompt (default No) never
    // stops the pane: an authMode=api agent's key, or on a key-only install the host key for a fleet agent. Into the
    // agent's own .claude.json; the shared ~/.claude.json only on a key-only install (stampAllowed). Anything else is
    // a refused launch, never a silent stamp in the shared file.
    // A key-only fleet agent that keeps the key (no own login: see inheritedAuthUnset) gets the host key EXPLICITLY,
    // the very value stamped, not whatever the tmux global env carried since channels.sh last started (a rotated key
    // would otherwise meet a stamp for the new one and stop at the prompt). By reference, never in argv.
    let stampKey = apiKeyForApproval
    // SUBPLANTOKEN1110 follow-up (Dani 75495 (1)): a token-plan launch is excluded by name, not only through its
    // configured dir -- the host key outranks the OAuth token, so it must never ride along with the plan's token.
    if (!stampKey && keyMode === 'keyonly' && needsFleetOauth && !configuredConfigDir && !ownTokenFile && !planToken) {
      const hostKey = hostApiKey(join(PROJECT_ROOT, '.env')).trim()
      if (hostKey) {
        apiKeyEnv = `export ANTHROPIC_API_KEY=${launchSecretRef(`agent-${name}-api-key`, hostKey)} && `
        stampKey = hostKey
      }
    }
    if (stampKey) {
      const target = claudeConfigDir ? join(claudeConfigDir, '.claude.json') : join(homedir(), '.claude.json')
      if (!stampAllowed(target, keyMode)) {
        logger.error({ name, keyMode }, 'API key approval would land in the shared ~/.claude.json on a subscription install -- agent NOT started')
        return { ok: false, error: 'API key approval refused for the shared ~/.claude.json' }
      }
      stampCustomApiKeyApproval(target, stampKey, perUserConfig, perUserOwnDir)
    }
    const claudeConfigEnv = claudeConfigDir ? `export CLAUDE_CONFIG_DIR="${claudeConfigDir}" && ` : ''
    // VOICETOKENLEAK1101 PR-A0: scripts/marveen-api.sh reads the agent's OWN token when it has one (AGENT_TOKENS).
    const helperTokenEnvPiece = tokenStep.ownEnv ?? helperTokenEnv(name, shSingleQuote)
    const agentEgressEnv = agentVendorHostsEnv(name, shSingleQuote)
    // `--continue` requires an existing session; on a brand-new agent the
    // Claude Code projects directory does not yet exist and `claude` exits
    // immediately with an obscure "No deferred tool marker found" error
    // that is silent inside tmux. Detect first launch by probing for the
    // encoded project dir and skip `--continue` only then. The encoding is
    // Claude Code's own, measured (src/claude-project-dir.ts): every character
    // outside [a-zA-Z0-9-] becomes '-', not just '/'. A slash-only copy here
    // named a directory that never exists on a path with an underscore or a
    // space, so every launch on such an install looked like a first launch
    // and never continued its session.
    const projectsRoot = claudeConfigDir
      ? join(claudeConfigDir, 'projects')
      : join(homedir(), '.claude', 'projects')
    const encodedProject = encodeClaudeProjectDir(dir)
    // #3086 M1: a session file, not just the folder (an imported file memory creates the folder before any run).
    const hasPriorSession = projectDirHasSession(join(projectsRoot, encodedProject))
    // A config dir other than the last launch's holds another, possibly much older conversation: start fresh.
    // No record yet (first launch with this code) keeps today's decision.
    const launchedProjectsRoot = readAgentProjectsRootLaunched(name)
    const configDirSwitched = configDirSwitchedSince(launchedProjectsRoot, projectsRoot)
    const resumeCandidate = hasPriorSession ? latestSession(join(projectsRoot, encodedProject)) : null
    // opts.fresh forces a brand-new conversation (auto-restart 'fresh' mode):
    // omit --continue so the heavy accumulated context is dropped. Without it
    // we resume the prior session (the 'continue' mode / normal restart).
    //
    // CC 2.1.193 REGRESSION: a `--continue` resume did NOT re-initialise the
    // `--channels` plugin MCP server -- the agent came up deaf on its channel.
    // So channel-having agents were ALWAYS launched fresh. MEASURED ABSENT on
    // Claude Code 2.1.280 (CONTRESUME922, 2026-09-23: real Telegram message
    // from a resumed session, context kept). The narrowing lives in
    // channel-continue-policy.ts and is CONDITIONAL: telegram provider, the
    // fleet-token auth path, no ephemeral launch-secret in the launch (a
    // resume of such a command starts without its key), measured CLI >= the
    // floor; and after a resumed launch the plugin is VERIFIED (bun poller +
    // bot.pid) with a fresh fallback, see below. Channel-less agents keep
    // --continue as before.
    const usesLaunchSecret = providerEnv !== '' || apiKeyEnv !== ''
    // CODEMODEFLAG1119 (Q1): a switch since the last launch makes this start fresh (see CODE_MODE_SWITCH_REASON).
    const codeModeOn = resolveCodeModeLaunch(name, claudeConfigDir)
    const codeModeSwitched = codeModeOn !== readAgentCodeModeLaunched(name)
    const installedCli = hasAnyChannel ? (await measureClaudeCliVersion()).version : null
    const continueDecision = decideContinueFlag({
      hasPriorSession, fresh: !!opts.fresh, hasChannel, isMainAgent: name === MAIN_AGENT_ID,
      provider: agentProvider, usesLaunchSecret, fleetTokenLaunch: oauthTokenEnv !== '',
      useMcpJsonForChannel, installedCli, extraProviders: extraLaunch.providers,
      continueOptOut: readContinueOptOut(readFileOr(join(dir, 'agent-config.json'), '{}')),
      codeModeSwitched,
      configDirSwitched,
    })
    const transcriptLog = resumeCandidate
      ? { id: resumeCandidate.id, lastWriteAt: new Date(resumeCandidate.mtimeMs).toISOString(), ageMinutes: Math.round((Date.now() - resumeCandidate.mtimeMs) / 60000) }
      : null
    if (hasAnyChannel && hasPriorSession && !opts.fresh) {
      logger.info({ name, useContinue: continueDecision.useContinue, reason: continueDecision.reason, installedCli, configDirSwitched, transcript: transcriptLog }, 'channel agent resume decision')
    }
    // The channel log above covers channel agents; a channel-less agent that opted out says so here.
    if (!hasAnyChannel && (continueDecision.reason === CONTINUE_OPT_OUT_REASON || continueDecision.reason === CODE_MODE_SWITCH_REASON || continueDecision.reason === CONFIG_DIR_SWITCH_REASON)) {
      logger.info({ name, reason: continueDecision.reason, configDirSwitched, transcript: transcriptLog }, 'agent resume decision')
    }
    const continueFlag = continueDecision.useContinue ? '--continue ' : ''
    const stateEnvVar = agentProvider === 'slack' ? 'SLACK_STATE_DIR' : agentProvider === 'discord' ? 'DISCORD_STATE_DIR' : agentProvider === 'googlechat' ? 'GOOGLECHAT_STATE_DIR' : agentProvider === 'teams' ? 'TEAMS_STATE_DIR' : 'TELEGRAM_STATE_DIR'
    // CHANSTATEUNSET930: the channel STATE DIRS are stripped too, not only the
    // bot tokens. The tmux server carries the main agent's TELEGRAM_STATE_DIR in
    // its own env (channels.sh exports it before `tmux start-server`), so every
    // new pane inherited it -- including channel-less agents, whose claude and
    // every MCP server under it then looked, to channel-poller-reap's env scan,
    // exactly like the main agent's orphaned pollers. Measured 2026-09-30 12:06
    // and 14:21: each main-channel reap SIGTERMed the MCP servers of every
    // channel-less agent, whose tools then reported 'failed to connect' until
    // the agent was restarted. A channel agent
    // re-exports its OWN dir right after this, via channelSetup below.
    const unsetTokens = CHANNEL_TOKEN_UNSET
    // CODEMODEFLAG1119: every launch sets the Code Mode variable explicitly, 1 or 0, so neither an inherited value nor
    // a settings.json env block decides it.
    const codeModeEnv = codeModeLaunchEnv(codeModeOn)
    // BYO/custom-endpoint agents must have CLAUDE_CODE_OAUTH_TOKEN removed from
    // their environment, not just omitted from the launch export. The parent tmux
    // server carries the fleet OAuth token in its own env, and
    // every new pane inherits it. Two credentials on one launch is ambiguous and a
    // custom endpoint got the fleet token -> 401 (2026-08-05). (The precedence is the
    // docs' one: ANTHROPIC_API_KEY outranks CLAUDE_CODE_OAUTH_TOKEN, measured
    // 2026-11-07 on CLI 2.1.319, APIKEYSCOPE1107; the old "the CLI prefers the token"
    // here was wrong.) So exactly one credential goes in.
    // An active `unset` at launch strips the inherited value before exec.
    // Fleet Claude-OAuth agents keep the token intact. An agent with its own
    // credential (own_team, a configured config dir, its own token file) also
    // drops an inherited ANTHROPIC_API_KEY, which outranks every OAuth path
    // (BYOSUBUNSET1018, inherited-auth-unset.ts).
    // A plan token is an own token like oauthTokenFile: the inherited OAuth token AND API key are unset before its export.
    const byoUnsetEnv = inheritedAuthUnset({ needsFleetOauth, isOwnTeam, configuredConfigDir, ownTokenFile: ownTokenFile !== null || planToken !== null, keyMode })
    // Slack plugin is third-party; its "not on approved allowlist" check is
    // bypassed via `allowedChannelPlugins` in /Library/Application Support/ClaudeCode/managed-settings.json.
    const auditLogEnv = agentProvider === 'slack' ? ` && export SLACK_AUDIT_LOG="${agentChannelDir}/audit.jsonl"` : ''
    const channelSetup = (hasChannel
      ? `export ${stateEnvVar}="${agentChannelDir}"${auditLogEnv} && `
      : '') + extraLaunch.envExports
    // SLACKDMVESZT1006: every provider this launch does NOT use points at the
    // agent's own (token-less) state dir, so a plugin loaded for any other
    // reason can never fall back to the main agent's token. The extras export
    // their own real dir (envExports above), so they are excluded from the fence.
    const stateFence = buildChannelStateFence([...(hasChannel ? [agentProvider] : []), ...extraLaunch.providers], dir)
    // When the per-agent mcp.json+tee path is active (SUBAGENT_INBOX_TEE), the
    // plugin is already loaded as a plain MCP server, so ALSO passing --channels
    // would register the plugin a SECOND way -- a duplicate poller racing the tee
    // process over the same getUpdates slot. Suppress --channels in that case and
    // rely solely on mcp.json (enabledPlugins is already forced false above for
    // the same reason). Every other agent (non-telegram, main, or flag off) keeps
    // the --channels launch path unchanged.
    // AGENTEXTRACH1006: the extras ride the SAME --channels list (a plugin that
    // is loaded but not listed delivers nothing). With the telegram mcp.json
    // path the primary is absent from the list and only the extras remain.
    const primaryChannel = hasChannel && !useMcpJsonForChannel ? `plugin:${provider.pluginId}` : ''
    const channelList = (primaryChannel + extraLaunch.channelArgs).trim()
    const channelFlag = channelList ? `--channels ${channelList}` : ''
    // Channel-plugin MCP-registration guard (2026-06-23): the telegram/slack/etc.
    // channel plugin registers as a stdio MCP server loaded via --channels. Claude
    // Code connects stdio MCP servers in batches of MCP_SERVER_CONNECTION_BATCH_SIZE
    // (default 3); when an agent ALSO runs a slow local .mcp.json stdio server
    // (e.g. google-workspace/workspace-mcp, which spends seconds on OAuth + Google
    // API init) plus many claude.ai connectors, the channel plugin gets starved
    // out of the startup batch / hits MCP_TIMEOUT and never registers -- no /mcp
    // entry, no bun poller, dead bot (observed: balazsmarveenja with workspace-mcp
    // had NO telegram; removing workspace-mcp restored it). Raise the stdio batch
    // size and per-server timeout, and force non-blocking startup, so a slow local
    // MCP can never crowd the channel plugin out of registration. Only set for
    // channel-having agents (channel-less agents have no plugin to protect).
    const mcpEnv = hasAnyChannel
      ? 'export MCP_SERVER_CONNECTION_BATCH_SIZE=10 && export MCP_CONNECTION_NONBLOCKING=1 && export MCP_TIMEOUT=60000 && '
      : ''
    // Disable Claude Code's history-based prompt suggestions -- the DIM (ANSI
    // SGR-2 faint) ghost-text of a previous prompt that Claude shows in an empty
    // input box. The stuck-input recovery scrapes the pane with `capture-pane -p`
    // (no colour), so it cannot tell a dim ghost suggestion apart from REAL
    // parked input and re-submits the suggestion as a command. That is the root
    // of the 2026-06-26 phantom-injection incident: a stale "Sztornózd" ghost was
    // re-submitted and cancelled a live invoice; an earlier ghost emailed a family
    // member. Killing the suggestion at the source removes the ghost the recovery
    // misreads. Env var verified present in claude.exe (CLAUDE_CODE_ENABLE_*).
    // Same class, second source: the optional session-feedback survey
    // ("How is Claude doing this session?  1: Bad  2: Fine  3: Good  0: Dismiss")
    // waits on a keypress, and in an unattended agent nobody ever presses one --
    // the session then takes no further turn at all. Measured 2026-09-11: FOUR
    // agents stood frozen on it at the same time, one of them for 23 HOURS, while
    // every external indicator stayed green -- running=true, messages
    // status='delivered' (which only means the text was written INTO THE PANE, not
    // that it was processed), pending=0, no error, scheduler silent. Three
    // restarts did not clear it; one keypress did. Env var verified present in the
    // shipped binary's CLAUDE_CODE_DISABLE_* table (2.1.205).
    const promptSuggestionEnv =
      // CHANSPARE925: no Agent view -- its Left key backgrounds the session into the
      // Claude Code daemon, which keeps a second --channels copy alive (bot poller hijack).
      'export CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY=1 CLAUDE_CODE_DISABLE_AGENT_VIEW=1 && ' +
      // ROOTRESPAWN1001: IS_SANDBOX=1 on a root host, evaluated in the pane (see root-sandbox-env.ts).
      `${ROOT_SANDBOX_ENV} && `
    // Disable Claude Code's in-place auto-updater for every spawned agent. A
    // running agent whose updater fires does an in-place global reinstall into the
    // shared package prefix; a half-completed update can leave a broken stub and
    // drop the bin symlink, corrupting the one install every agent resolves
    // through. Agents launch from a deliberately pinned install, so the updater
    // must never move it out from under a live process.
    const autoUpdaterEnv = 'export DISABLE_AUTOUPDATER=1 && '
    // shSingleQuote(model) (card b7fa5281): the model is POSIX single-quote ESCAPED, which both keeps
    // values like `claude-opus-4-8[1m]` (1M-context suffix) from being glob-expanded AND makes a `'`
    // in the value inert rather than a quote-break -> command injection. Same escape at the three
    // ANTHROPIC_MODEL env sites above.
    // A per-user agent shares its directory with the router (group `fleet`), and
    // the router still provisions into it on every start -- so files the agent
    // creates must stay group-writable. Without this the default 022 umask writes
    // 0600 files that the router can no longer stamp; measured 2026-08-19, that is
    // exactly how korall lost its `hasCompletedOnboarding` flag on every restart
    // and parked on the login picker with a perfectly good token in its env.
    const umaskPrefix = agentTmuxTarget(name).runAsUser ? 'umask 002 && ' : ''
    // buildLaunchCmd(launchCwd): only the launch CWD varies between the normal start and the
    // EPERM /tmp fallback below; every env export is an absolute path and stays pointed at the
    // real agent dir.
    //
    // A `${byoUnsetEnv}` a SZERZO tagja (BYO/custom agensnel az orokolt OAuth-tokent le kell
    // venni, kulonben a CLI azt preferalja a sajat kulcs helyett). A bazis azota fuggvennye tette
    // ezt a sort az EPERM-fallback miatt; a tag ugyanabba a poziciba kerult vissza.
    // FLEETVENV923: the fleet venv's bin/ goes FIRST so its python3 beats the
    // Homebrew one that carries no packages.
    const venvPathPrefix = fleetVenvPathPrefix()
    // PANELIVEEXEC1203: without `exec`, the wrapper shell stays the pane's foreground
    // process, so pane-liveness.ts's classifyPaneLiveness() reads the shell name and
    // misreports every healthy agent as dead-shell. `exec` replaces the shell with
    // claude in the same process slot, so the reading reflects the real process no
    // matter which shell tmux invoked it with.
    const buildLaunchCmd = (launchCwd: string) => `${umaskPrefix}export PATH="${venvPathPrefix}/opt/homebrew/bin:$HOME/.bun/bin:/usr/local/bin:/usr/bin:/bin:$PATH" && ${unsetTokens} && ${stateFence}${autoUpdaterEnv}${byoUnsetEnv}${promptSuggestionEnv}${mcpEnv}${channelSetup}${apiKeyEnv}${claudeConfigEnv}${helperTokenEnvPiece}${agentEgressEnv}${oauthTokenEnv}${providerEnv}${stateObserverEnv}${connectorsHuEnv}${codeModeEnv}cd "${launchCwd}" && exec ${claudeBin()} ${continueFlag}${skipFlag}${excludeDynamicPromptFlag(name)}--model ${shSingleQuote(model)}${disallowedToolsFlag()} ${channelFlag}${worksourceFlags}${bashSandboxFlag}`.trimEnd()
    // The agent's own target: for a per-user agent this is what makes the whole
    // session (and every process inside it) belong to that uid. Passing null here
    // silently started it as the router's user -- measured 2026-08-19: the start
    // reported ok, no session existed under the agent's user, and the first
    // capture-pane failed against the router's empty tmux server.
    const startTarget = agentTmuxTarget(name)
    endSearchMark()
    runTmux(startTarget, ['new-session', '-d', '-s', session, buildLaunchCmd(dir)], { timeout: 10000 })
    // CODEMODEFLAG1119 (Q1): recorded only once the session started (runTmux throws otherwise), so a failed start
    // never records a mode no session runs in; a failed write only costs one more fresh start.
    if (codeModeSwitched) {
      try { writeAgentCodeModeLaunched(name, codeModeOn) } catch (err) { logger.warn({ err, name }, 'Code Mode: could not record the launched mode') }
    }
    // CODEMODEFOLLOW1119: the same mode for scripts/watchdog.sh's relaunch, on every start (see code-mode-caveats.ts).
    try { syncCodeModeMarker(name, codeModeOn) } catch (err) { logger.error({ err, name }, 'Code Mode: could not update the watchdog marker') }
    // The projects root this session resumes from, recorded only once the session started; a failed write only
    // costs one more fresh start.
    if (configDirSwitched || launchedProjectsRoot === null) {
      try { writeAgentProjectsRootLaunched(name, resolvedProjectsRoot(projectsRoot)) } catch (err) { logger.warn({ err, name }, 'could not record the launched projects root') }
    }

    logger.info({ name, session, channelDir: agentChannelDir, runAsUser: startTarget.runAsUser ?? null }, 'Agent tmux session started')
    // APRO920 (c)(2): the --model value actually passed, with the config-chain
    // element that supplied it (agent-config.json / model-choices / default) --
    // D001 measured 227 claude-sonnet-4-6 token_usage rows under agent='marveen'
    // with no task_title, spread across 21 sessions, which looked like a CLI
    // fallback-model pattern rather than a configured source; this line lets a
    // later audit tell the two apart without re-deriving the resolution by hand.
    logger.info({ name, model, source: resolveAgentModelDetailed(name).source }, 'Agent launch model resolved')
    void notifyLatestModelSwitch(name)

    // Condition 3 of the resume narrowing: a resumed channel agent must bring
    // its plugin up (bun poller under the claude pid + bot.pid) within the
    // window, or it is relaunched FRESH. Measured: the plugin appears within
    // seconds on a healthy resume; a deaf resume never shows it. Async so the
    // start call returns as before; the fallback goes through the normal
    // start path (kill + reap + fresh), which never uses --continue.
    // AGENTEXTRACH1006: an agent with co-listen channels resumes too, and the
    // SAME verification decides: every plugin -- primary and extras -- must
    // come back, or the agent is relaunched fresh. The extras are probed in the
    // resumed claude's own process tree only (extra-channel-liveness.ts).
    if (continueFlag && hasAnyChannel && name !== MAIN_AGENT_ID) {
      void verifyContinueLaunch({
        probe: () => {
          const pid = getClaudePidForSession(session)
          if (!pid) return 'unknown'
          return combineLiveness([
            hasChannel ? probeChannelPluginLiveness(pid, agentProvider, name) : 'alive',
            probeExtraPluginsInTree(pid, extraLaunch.providers),
          ])
        },
      }).then(async (v) => {
        if (v.outcome === 'alive') {
          logger.info({ name, session, polls: v.polls, elapsedMs: v.elapsedMs }, 'resumed channel agent: plugin alive, context kept')
          return
        }
        logger.warn({ name, session, polls: v.polls, elapsedMs: v.elapsedMs }, 'resumed channel agent: plugin NOT alive within the window; relaunching FRESH')
        try { runTmux(agentTmuxTarget(name), ['kill-session', '-t', exactTmuxTarget(session)], { timeout: 5000 }) } catch { /* already gone */ }
        try {
          const r = await startAgentProcess(name, { fresh: true })
          logger.info({ name, ok: r.ok, error: r.error ?? null }, 'resumed channel agent: fresh fallback launched')
        } catch (err) {
          logger.error({ err, name }, 'resumed channel agent: fresh fallback failed')
        }
      }).catch((err) => logger.error({ err, name }, 'resume verification crashed'))
    }

    // EPERM /tmp-fallback (2026-06-30, mirrors scripts/channels.sh:233+): on
    // Claude Code 2.1.183+ launching `--channels` in a TRUSTED project directory
    // throws EPERM before any dialog -- the plugin never loads, no bun poller,
    // the sub-bot is deaf. The MAIN channels session has this fallback in
    // channels.sh; sub-agents did NOT, so after a reboot/restart hephaestus and
    // hermes came up with their telegram plugin silently absent. Watch the pane and, on EPERM,
    // relaunch ONCE from a /tmp dir (untrusted -> a trust dialog fires instead of
    // EPERM) with the agent CLAUDE.md symlinked so personality survives; the
    // channel state dir + CLAUDE_CONFIG_DIR are absolute so the bot still
    // attaches. Non-blocking setTimeout poller (the dashboard is single-threaded
    // -- a synchronous sleep loop would freeze the whole event loop). Only for
    // channel-having sub-agents; MAIN comes up via channels.sh, not this path.
    if (hasAnyChannel && name !== MAIN_AGENT_ID) {
      const epermDeadline = Date.now() + 14_000
      let epermRestarted = false
      const checkEperm = () => {
        if (Date.now() > epermDeadline) return
        let pane = ''
        try { pane = capturePane(session) ?? '' } catch { /* transient capture miss */ }
        if (!epermRestarted && /EPERM|[Oo]peration not permitted/.test(pane)) {
          epermRestarted = true
          try { runTmux(null, ['kill-session', '-t', exactTmuxTarget(session)], { timeout: 5000 }) } catch { /* already gone */ }
          try {
            const fallbackCwd = mkdtempSync(join(tmpdir(), `marveen-agent-${name}-`))
            // MIOAGENTINSTALL1114 (plan 4.4, Samu 77251 B): a package agent's shell is EXPANDED into a real file
            // (its imports would not load from /tmp, M24); any other agent gets the link as before. 'refused': the
            // package files are missing or the shell is broken; no context-less start, the owner gets a notice.
            if (prepareFallbackClaudeMd(name, dir, fallbackCwd) === 'refused') return
            runTmux(null, ['new-session', '-d', '-s', session, buildLaunchCmd(fallbackCwd)], { timeout: 10000 })
            logger.warn({ name, session, fallbackCwd }, 'Agent --channels EPERM in trusted dir; relaunched from /tmp fallback')
          } catch (err) {
            logger.error({ err, name, session }, 'EPERM /tmp fallback relaunch failed')
          }
          setTimeout(checkEperm, 1000)
          return
        }
        // Dialogs ONLY on the fresh /tmp path we ourselves just created (untrusted,
        // first-run) -- mirror channels.sh. The `epermRestarted` guard is the whole
        // point: without it this block runs on EVERY tick of EVERY channel-having
        // sub-agent start, not just the fallback, and one of these branches answers
        // the Bypass Permissions prompt with a keystroke. Auto-accepting that on a
        // directory we just minted for a relaunch is a startup detail; auto-accepting
        // it on every normal start is a security setting, and not one this function
        // gets to make. Reported upstream on #1460 by reading the control flow: the
        // EPERM branch returns early, so the non-EPERM path fell through to here.
        if (epermRestarted) {
          if (/Do you trust the files in this folder\?/.test(pane)) {
            try { runTmux(null, ['send-keys', '-t', exactTmuxTarget(session), '1', 'Enter'], { timeout: 4000 }) } catch { /* ignore */ }
          } else if (/Bypass Permissions mode/.test(pane) && /Yes, I accept/.test(pane)) {
            try { runTmux(null, ['send-keys', '-t', exactTmuxTarget(session), '2', 'Enter'], { timeout: 4000 }) } catch { /* ignore */ }
          } else if (/Welcome to Claude Code/.test(pane)) {
            try { runTmux(null, ['send-keys', '-t', exactTmuxTarget(session), 'Enter'], { timeout: 4000 }) } catch { /* ignore */ }
          }
        }
        // 2.1.296 renamed the banner to "Listening for messages from <x>".
        if (/Listening for (?:channel )?messages from/.test(pane)) return
        setTimeout(checkEperm, 1000)
      }
      setTimeout(checkEperm, 1500)
    }

    // After a restart with --continue, a session that's been idle for >24h
    // shows the "Resume from summary" modal before the prompt input is ready
    // (113.6k tokens at 2d age in observed cases). Until the operator either
    // sends a new prompt or dismisses the modal, every scheduled task and
    // every inter-agent message stalls because isSessionReadyForPrompt sees
    // a non-idle pane state. The pre-flight dismiss baked into
    // sendPromptToSession only fires on outgoing traffic -- so on a fresh
    // restart with no inbound, the modal can sit indefinitely.
    //
    // Fire a delayed dismiss after Claude Code has had time to render the
    // modal. 8 seconds is a comfortable margin in observed restarts (modal
    // typically appears within 4-6s). Survey-rating modals from prior
    // sessions can also be present, so dismiss both. Errors are swallowed
    // -- the outbound pre-flight remains the safety net if this misses.
    // Fire-and-forget: scheduleIdentitySetup only schedules delayed timers;
    // startAgentProcess stays synchronous (out of scope, per the conversion rules).
    void scheduleIdentitySetup(session, readAgentDisplayName(name))

    // Colleague auto-unlock (2026-06-22): mirror the main session's
    // post-respawn unlock probe for channel-having sub-agents. After a restart
    // the bun channel poller sometimes never attaches during the cold-start
    // window (observed fleet-wide after a managed restart: the TUI comes up but
    // bot.pid stays empty, so the agent goes deaf to inbound). The main session
    // self-heals because channel-monitor schedules schedulePluginUnlockAfterRespawn;
    // sub-agents had no such probe and stayed stuck until a manual /mcp kick.
    // Schedule the same probe here. It is gated on bun-absence (a healthy poller
    // is left untouched) and on an idle pane, so it never disturbs a colleague
    // mid-turn. Channel-less agents (hasChannel false) get no probe; MAIN never
    // takes this path (it comes up via channels.sh) but guard defensively.
    if (hasChannel && name !== MAIN_AGENT_ID) {
      schedulePluginUnlockAfterRespawn(session, provider.type)
    }

    // A fresh session has no memory of what the agent was doing, and a
    // --continue one gets no new turn on its own. Every door passes here (the
    // channel monitor's watchdog and reconcile starts, auto-restart, the
    // dashboard's start / restart / config-change restarts, the reauth healer,
    // the heartbeat boot start), so the brief is scheduled once, at the door,
    // instead of at each caller (card 3a64403b); callers that bring their own
    // first prompt opt out with ownsResume (see shouldBriefAfterStart).
    if (shouldBriefAfterStart(opts, { ok: true })) {
      // The gate and the send are a pair: the brief goes in only while the pane
      // is idle, and the send ABORTS if it turned busy in between, so it is never
      // typed into a running turn (resume-delivery.ts).
      scheduleRecoveryBrief(name, session, {
        isReady: (target) => isSessionReadyForPrompt(target),
        send: (target, text) =>
          sendPromptToSession(target, text, null, { lockMode: 'deliver', onBusyTimeout: 'abort' }),
      })
    }

    // Messages the router gave up on while this session was down (it was absent
    // for the whole retry window) go back in the queue. The requeue runs at both
    // success returns: this local one and startRemoteAgentProcess's. They are
    // delivered with their real age.
    // The sender and the main agent get a [ÚJRAKÉZBESÍTVE] notice for each revived row.
    requeueAbandonedAndNotify(name)

    return { ok: true }
  } catch (err) {
    logger.error({ err, name }, 'Failed to start agent tmux session')
    return { ok: false, error: 'Failed to start tmux session' }
  }
}

export async function stopAgentProcess(name: string): Promise<{ ok: boolean; error?: string }> {
  // A brief still waiting for the old incarnation's pane must not fire into a later one.
  cancelRecoveryBrief(name)
  const session = agentSessionName(name)
  if (!isAgentRunning(name)) return { ok: false, error: 'Agent is not running' }

  const target = agentTmuxTarget(name)
  const host = target.host

  // TELEGRAMCODEX: the bridge stops first, so no Telegram message is polled for a pane that is going away (an update
  // not polled stays at Telegram for the next start), and a failing tmux kill below cannot leave it running.
  try {
    await stopTelegramCodexBridge(name)
  } catch (err) {
    logger.warn({ err, name }, 'telegram codex bridge stop failed')
  }

  try {
    runTmux(target, ['kill-session', '-t', exactTmuxTarget(session)], { timeout: 5000 })
    // A LAUNCH-TITKOK NEM ELIK TUL A LEALLITAST. Enelkul egy rotalt kulcs REGI erteke a lemezen
    // maradna a kovetkezo inditasig, egy leallitott agense pedig hataridotlenul.
    clearLaunchSecrets(name)
    await delay(2000)
    // Reap any orphaned plugin grandchild that tmux did not tear down. This is
    // a LOCAL pkill against this host's process table, so it only makes sense
    // for local agents; a remote agent is channel-less and its processes live
    // on the laptop, so skip it.
    if (!host) {
      try {
        const agentProvider = resolveAgentProvider(name)
        const dir = agentDir(name)
        reapChannelOrphans(agentProvider, dir, { tmuxPath: tmuxBin() })
        // AGENTEXTRACH1006: the co-listen pollers are orphaned the same way.
        for (const p of readAgentExtraChannels(name)) {
          if (p !== agentProvider) reapChannelOrphans(p, dir, { tmuxPath: tmuxBin() })
        }
      } catch (err) {
        logger.warn({ err, name }, 'post-stop channel-poller reap failed')
      }
      // MXDAGENTSOCKID1106 (b): a gromzo plugin the kill-session left behind.
      try {
        reapGromzoOrphans({ tmuxPath: tmuxBin() })
      } catch (err) {
        logger.warn({ err, name }, 'post-stop gromzo-orphan reap failed')
      }
    }
    // codexSandbox=relay: the daemon is not a child of the tmux session, so it
    // needs its own shutdown (no-op unless its relayDir/relay.pid exists).
    try {
      await stopDashboardRelay(name)
    } catch (err) {
      logger.warn({ err, name }, 'relay daemon stop failed')
    }
    stopGromzoCodexBridge(name)
    logger.info({ name, session, host }, 'Agent tmux session stopped')
    return { ok: true }
  } catch (err) {
    logger.error({ err, name, session, host }, 'Failed to stop agent tmux session')
    return { ok: false, error: 'Failed to stop tmux session' }
  }
}

export function getAgentProcessInfo(name: string): { running: boolean; session?: string } {
  const running = isAgentRunning(name)
  if (!running) return { running: false }
  return {
    running: true,
    session: agentSessionName(name),
  }
}

export async function restartAgentProcess(
  name: string,
  opts: StartOpts & { wake?: RestartWakeRequest } = {},
): Promise<{ ok: boolean; pid?: number; error?: string }> {
  // Hold the restart slot across BOTH halves. stopAgentProcess waits ~2s for
  // tmux to tear the session down, and for that window isAgentRunning() already
  // says false -- every liveness-driven supervisor (channel-monitor reconcile,
  // schedule-runner auto-start, reauth-healer) would otherwise start the agent
  // with ITS options and win the race. See restart-lock.ts for the measured
  // levente case: the context-guard's fresh rescue was overtaken twice by a
  // --continue reconcile start, which resumed the very 100%-context session the
  // rescue existed to drop.
  if (!beginRestart(name)) {
    return { ok: false, error: 'A restart is already in flight for this agent' }
  }
  try {
    // RESTARTWAKE927: a fresh restart brings its own directive (the context
    // guard's resume prompt); a wake still owed by an earlier --continue
    // restart must not land in that session as a second instruction.
    if (opts.fresh) cancelRestartWake(name)
    if (isAgentRunning(name)) {
      const stopResult = await stopAgentProcess(name)
      if (!stopResult.ok) return { ok: false, error: stopResult.error || 'Failed to stop running agent before restart' }
    }
    // One restart, one first prompt: a --continue restart that owes a
    // [RESTART-WAKE] already gets its turn restarted by the wake, so the start's
    // own recovery brief is skipped (ownsResume) -- otherwise both land ~25 s
    // after the restart, two instructions for one interruption. Without a wake
    // (the auto-restart, reconcile, watchdog doors) the brief stays the one
    // prompt. Accepted trade-off: if the wake is then not delivered (busy pane,
    // held send lock, tmux error), no brief follows either. A busy pane was
    // woken by someone else already; the other cases are logged by
    // restart-wake.ts, and the wake asks the agent to check its kanban, which
    // carries the same in-progress facts the brief would have listed.
    const willWake = !opts.fresh && !!opts.wake
    const started = await startAgentProcess(name, willWake ? { ...opts, ownsResume: true } : opts)
    // Losing the start race must NEVER read as success: the session that is up
    // is somebody else's, launched with somebody else's options, and a caller
    // that treats this as done (the context guard does) goes on to inject a
    // resume prompt into a session it did not create. Loud, and !ok.
    if (!started.ok && /already running/i.test(started.error ?? '')) {
      logger.error(
        { name, opts, error: started.error },
        'Restart lost the start race -- another supervisor started this agent inside the stop window',
      )
    }
    // RESTARTWAKE927: only a caller that asked for it, only a --continue
    // restart, only one that really started this session (see restart-wake.ts).
    if (started.ok && willWake && opts.wake) scheduleRestartWake(name, agentSessionName(name), opts.wake.reason)
    return started
  } finally {
    endRestart(name)
  }
}

// Claude Code occasionally pops a "How is Claude doing this session? (optional)"
// rating modal above the prompt input. The footer line still reads
// "bypass permissions on (shift+tab to cycle)" so detectPaneState() classifies
// the pane as idle, but the modal swallows the next keystroke and pinches off
// every scheduled prompt + agent message until a human dismisses it. We strip
// it pre-flight by sending "0" (Dismiss) when the marker is visible, so any
// caller writing a prompt has a clear input field.
const SURVEY_MODAL_RX = /How is Claude doing this session/

async function dismissSurveyModalIfPresent(session: string, host: string | null = null): Promise<void> {
  try {
    const pane = captureTmux(host, ['capture-pane', '-t', exactTmuxTarget(session), '-p'])
    if (!SURVEY_MODAL_RX.test(pane)) return
    runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), '0'], { timeout: 5000 })
    // Modal close is one frame; settle window so the next send-keys lands in
    // the prompt input, not the now-stale modal handler.
    await delay(300)
    logger.info({ session }, 'Dismissed Claude Code session-rating modal before sending prompt')
  } catch (err) {
    logger.warn({ err, session }, 'Failed to probe/dismiss session-rating modal')
  }
}

// When a session approaches its context limit Claude Code shows a "Resume from
// summary" modal with three numbered options and footer "Enter to confirm".
// detectPaneState() reads that footer as 'unknown' (not the usual "bypass
// permissions" string), so isSessionReadyForPrompt() refuses to deliver and
// every scheduled task / inter-agent message piles up behind it. Pre-flight
// pick option 1 (Resume from summary, recommended) and Enter to confirm.
const RESUME_SUMMARY_MODAL_RX = /Resume from summary/

export async function dismissResumeSummaryModalIfPresent(session: string, host: string | null = null): Promise<void> {
  try {
    const pane = captureTmux(host, ['capture-pane', '-t', exactTmuxTarget(session), '-p'])
    if (!RESUME_SUMMARY_MODAL_RX.test(pane)) return
    runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), '1'], { timeout: 5000 })
    await delay(100)
    runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), 'Enter'], { timeout: 5000 })
    // /compact starts immediately and can run for minutes; we only need to
    // unblock the modal so detectPaneState can transition off 'unknown'.
    await delay(300)
    logger.info({ session }, 'Dismissed Claude Code resume-from-summary modal before sending prompt')
  } catch (err) {
    logger.warn({ err, session }, 'Failed to probe/dismiss resume-from-summary modal')
  }
}

// Claude Code drafts feedback reports on its own and parks them in a bordered
// modal above the prompt input ("Bug report drafted: …" + "1 to review · 2 to
// send · 0 to dismiss"). It swallows the next keystroke exactly like the
// session-rating modal, but it is NASTIER to detect: it leaves the normal idle
// footer on screen, so detectPaneState() reports the pane idle, deliveries are
// marked delivered, and the messages pile up in the input box unsent. Measured
// live on agent-samu 2026-08-31: 10 minutes not-ready, 5 queued messages, and
// a peer's report parked unsubmitted in the prompt.
//
// Dismissal: the card is closed with one "0" into an empty prompt (see
// feedbackDraftDismissPlan for why Down does not close it and why a digit goes
// only into an empty input). Claude Code then offers "Turn off Claude-drafted
// feedback? 0 to turn off · Esc to keep". A "0" there would silently disable feedback drafting for that agent,
// so the follow-up is answered with Esc (keep) -- and
// only when its own detector fires, never blind: a bare Esc into a prompt box
// that holds a parked delivery is not a keystroke worth firing on spec.
// The not-ready-path companion to the pre-flight dismissal above, and the
// reason it exists: every prompt injector asks isSessionReadyForPrompt FIRST
// and gives up before any send is attempted, so a dismissal that lives only in
// the send path never runs for the case it was written for (measured twice on
// 2026-08-31 -- see the detector's note in pane-state.ts). Four injectors share
// that shape: message-router, schedule-runner, inbox-nudge-watcher and
// telegram-inbox-wake. They call this on their refusal branch instead of each
// re-implementing the probe, so the fifth injector added later has one obvious
// thing to call rather than three lines to remember.
//
// Returns true only if the modal was actually there AND the pane became ready
// after clearing it -- a false keeps the caller on its existing skip path, so
// nothing about the busy case changes.
//
// PANEWRITERS910: the dismissal keystrokes run under the per-pane send lane,
// fail-closed (same contract as sendPromptToSession's pre-emit dismissals and
// scheduleIdentitySetup's modal span). All four refusal-branch callers run on
// their own timers, so without the lane this could press '0'/Escape into a
// pane mid-delivery. A busy lane returns false: the holder is a delivery,
// which runs its own pre-emit dismissals, so skipping loses nothing.
export async function clearFeedbackModalAndRecheck(session: string, host: string | null = null): Promise<boolean> {
  try {
    const pane = await capturePaneAsync(session, host)
    if (pane == null || !detectsFeedbackDraftModal(pane)) return false
    const releaseLane = tryAcquireSessionSendLane(session, host)
    if (!releaseLane) {
      logger.info({ session }, 'feedback-draft modal dismissal skipped -- a delivery holds this pane send lane (fail-closed)')
      return false
    }
    try {
      logger.warn({ session }, 'pane held by a Claude Code feedback-draft modal on the not-ready path, dismissing')
      await dismissFeedbackDraftModalIfPresent(session, host)
    } finally {
      releaseLane()
    }
    return await isSessionReadyForPrompt(session, host)
  } catch (err) {
    logger.warn({ err, session }, 'Failed to clear the feedback-draft modal on the not-ready path')
    return false
  }
}

// Between C-u and "0": in one tmux call the digit would reach the TUI before it
// re-rendered the cleared input, and land after the leftover.
const FEEDBACK_KEY_GAP_MS = 200

// A hold sends no keystroke, so nothing on our side ever ends it: measured
// 2026-11-02, the main session's card stayed up 3.5 hours and every scheduled
// round in that window was skipped, with only an info line per attempt. After
// this long the owner gets the manual fix, once per episode. Same idea as the
// MAIN_PARKED_* ladder, but timed rather than counted: the dismisser runs on
// every injector's refusal branch, so its call rate is not a clock.
export const FEEDBACK_HOLD_OWNER_AFTER_MS = 10 * 60_000
const feedbackHolds = new Map<string, { since: number; notified: boolean }>()

// Pure, exported for tests.
export function decideFeedbackHoldEscalation(sinceMs: number, nowMs: number, notified: boolean): boolean {
  return !notified && nowMs - sinceMs >= FEEDBACK_HOLD_OWNER_AFTER_MS
}

function noteFeedbackHold(session: string, host: string | null, reason: string, nowMs: number): void {
  const key = `${host ?? 'local'}:${session}`
  const rec = feedbackHolds.get(key) ?? { since: nowMs, notified: false }
  feedbackHolds.set(key, rec)
  if (!decideFeedbackHoldEscalation(rec.since, nowMs, rec.notified)) return
  rec.notified = true
  const minutes = Math.round((nowMs - rec.since) / 60000)
  logger.warn({ session, host, reason, minutes }, 'Feedback-draft modal held past the escalation window -- owner notified with the manual fix')
  notifyChannel(
    `🚨 A(z) ${session} pane-jén ~${minutes} perce áll a Claude Code visszajelzés-vázlat kártyája (${reason}), ` +
    `és amíg ott van, az ütemező és az üzenet-kézbesítés nem jut be. A dashboard nem nyúl hozzá, mert nem biztonságos. ` +
    `KÉZI FELOLDÁS: tmux attach -t ${session}; ha a promptban csak egy 0 áll, előbb Ctrl-U; ` +
    `ha a prompt üres, 0 (bezárja a kártyát), ` +
    `a "Turn off Claude-drafted feedback?" kérdésre Esc; kilépés: Ctrl-B d.`,
  ).catch(() => { /* notify is best-effort */ })
}

function clearFeedbackHold(session: string, host: string | null): void {
  feedbackHolds.delete(`${host ?? 'local'}:${session}`)
}

// After a "0" the card fires on a 400 ms debounce, so the opt-out question is
// polled for rather than read once. And the card's Escape handler
// ignores a press inside its settle window (shipped CLI), so the Escape waits
// a little after the question is seen.
const FEEDBACK_OPTOUT_POLL_MS = 200
const FEEDBACK_OPTOUT_WAIT_MS = 3000
const FEEDBACK_OPTOUT_ESC_SETTLE_MS = 800

async function answerFeedbackOptOutAfterDigit(session: string, host: string | null): Promise<void> {
  for (let waited = 0; waited < FEEDBACK_OPTOUT_WAIT_MS; waited += FEEDBACK_OPTOUT_POLL_MS) {
    await delay(FEEDBACK_OPTOUT_POLL_MS)
    const pane = captureTmux(host, ['capture-pane', '-t', exactTmuxTarget(session), '-p'])
    if (detectsFeedbackOptOutPrompt(pane)) {
      await delay(FEEDBACK_OPTOUT_ESC_SETTLE_MS)
      runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), 'Escape'], { timeout: 5000 })
      await delay(300)
      return
    }
  }
}

// Slack past the card's input-ignore window, for the tmux keystroke and the render.
const FEEDBACK_CARD_WAIT_SLACK_MS = 100

export async function dismissFeedbackDraftModalIfPresent(session: string, host: string | null = null): Promise<void> {
  try {
    let pane = captureTmux(host, ['capture-pane', '-t', exactTmuxTarget(session), '-p'])
    if (!detectsFeedbackDraftModal(pane)) { clearFeedbackHold(session, host); return }
    // The card's age is measured from this call's first capture, never from an
    // earlier pass: a remembered sighting could belong to a card that has since
    // closed, and would let a digit into the next card's ignore window. Our
    // sighting is never earlier than the card, so the wait can only err long.
    const seenAt = Date.now()
    // The input box is read from the ghost-stripped view: a dim autosuggest in an
    // empty box must not read as typed text. Detection stays on the plain capture.
    const planFor = (p: string) => feedbackDraftDismissPlan(
      p, captureParkedInputView(session, host), session === MAIN_CHANNELS_SESSION, Date.now() - seenAt,
    )
    let plan = planFor(pane)
    if (plan.act === 'wait') {
      // One more capture once the card is old enough, instead of a digit now.
      await delay(plan.ms + FEEDBACK_CARD_WAIT_SLACK_MS)
      pane = captureTmux(host, ['capture-pane', '-t', exactTmuxTarget(session), '-p'])
      plan = planFor(pane)
      if (plan.act === 'wait') return
    }
    if (plan.act === 'none') { clearFeedbackHold(session, host); return }
    if (plan.act === 'hold') {
      logger.info({ session, reason: plan.reason }, 'Feedback-draft modal left up: no keystroke is safe on this prompt')
      // With the footer in view the text reads as a parked line, and the
      // parked-input janitor on the same refusal branch owns it (on the main
      // session the MAIN_PARKED owner alert): a second page here would double it.
      if (detectPaneState(pane) === 'typing') clearFeedbackHold(session, host)
      else noteFeedbackHold(session, host, plan.reason, Date.now())
      return
    }
    clearFeedbackHold(session, host)
    for (const [i, key] of plan.keys.entries()) {
      if (i > 0) await delay(FEEDBACK_KEY_GAP_MS)
      runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), key], { timeout: 5000 })
    }
    await answerFeedbackOptOutAfterDigit(session, host)
    logger.info({ session, keys: plan.keys }, 'Dismissed Claude Code feedback-draft modal before sending prompt (feedback drafting left ON)')
  } catch (err) {
    logger.warn({ err, session }, 'Failed to probe/dismiss feedback-draft modal')
  }
}

// Runtime backstop for the model overage-consent dialog ("Fable 5 now uses
// usage credits" -- see detectsModelConsentDialog in pane-state.ts for the
// full anatomy and the drift root cause). The stampFableOverageConsent
// pre-seed normally prevents the dialog entirely; this handler covers the
// windows the seed cannot reach (a config root that had no oauthAccount yet,
// a future consent-key version bump). Unlike the generic dismissals above it
// must NOT send a bare Enter: the dialog's default option SWITCHES the model
// to Sonnet. It actively selects option 1 ("Continue with <configured
// model>") -- number first, then confirm, mirroring answerFirstRunGates. The
// keystrokes only ever fire when the specific dialog is visibly on screen
// (pure detector, quoted-text-proof), so this adds no blind-injection surface.
export async function dismissModelConsentDialogIfPresent(session: string, host: string | null = null): Promise<void> {
  try {
    const pane = captureTmux(host, ['capture-pane', '-t', exactTmuxTarget(session), '-p'])
    if (!detectsModelConsentDialog(pane)) return
    runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), '1'], { timeout: 5000 })
    await delay(150)
    runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), 'Enter'], { timeout: 5000 })
    await delay(300)
    logger.info({ session }, 'Answered model usage-credit consent dialog: kept the configured model (option 1, never the switch default)')
  } catch (err) {
    logger.warn({ err, session }, 'Failed to probe/answer model usage-credit consent dialog')
  }
}

// Walk a session out of the Claude Code FIRST-RUN dialog chain (folder-trust,
// bypass-permissions acceptance, MCP server approval, the development-channels
// warning, theme picker, welcome screen), answering each
// dialog exactly the way scripts/channels.sh's startup guard does for the main
// session: trust -> "1" Enter (Yes, proceed), bypass -> "2" Enter (Yes, I
// accept), theme/welcome -> Enter (accept default / continue). The login
// picker is NEVER answered -- nobody can authenticate on the operator's
// behalf -- so it is returned for the caller to alert on.
//
// Escape is deliberately NOT used anywhere here: on the trust/bypass dialogs
// Escape selects "No, exit" and quits the TUI, which is exactly the
// respawn-loop failure the channel-monitor's generic menu recovery would cause
// on these panes (hence the detectsFirstRunGate carve-out at its call site).
//
// Bounded walk: the chain is at most a handful of dialogs; each answered
// dialog gets a settle delay before the re-capture. Returns 'cleared' when at
// least one dialog was answered and none remains, 'login' when the login
// picker is (or becomes) the blocker, 'unchanged' when no gate was present.
const FIRST_RUN_ANSWER_MAX_STEPS = 6

function agentNameForSession(session: string): string | null {
  return session.startsWith('agent-') && session.length > 'agent-'.length ? session.slice('agent-'.length) : null
}
const FIRST_RUN_ANSWER_SETTLE_MS = 1500

export async function answerFirstRunGates(
  session: string,
  host: string | null = null,
): Promise<'cleared' | 'login' | 'unchanged' | 'blocked'> {
  let acted = false
  for (let i = 0; i < FIRST_RUN_ANSWER_MAX_STEPS; i++) {
    const pane = capturePane(session, host)
    const gate: FirstRunGateKind | null = pane != null ? detectsFirstRunGate(pane) : null
    if (gate == null) return acted ? 'cleared' : 'unchanged'
    if (gate === 'login') return 'login'
    try {
      if (gate === 'trust') {
        // TRUSTGATE901: never by number, never by default. 2.1.252 dropped the
        // "1."/"2." prefixes AND put "No, exit" first as the highlighted
        // option, so the old `1` + Enter typed nothing and then CONFIRMED the
        // exit. The keys come from the pane instead.
        // `pane` is non-null here (gate came from it), but the narrowing does
        // not survive the intervening checks -- and a null capture is itself a
        // reason to park rather than guess.
        const keys = pane != null ? firstRunAcceptKeys(pane) : null
        if (keys == null) {
          // Unrecognised layout. Enter confirms whatever is highlighted and
          // Escape is "No, exit" by the dialog's own footer, so there is no
          // safe key to send: park and let the caller alert a human.
          logger.warn({ session, gate },
            'first-run trust dialog: no unambiguous "yes" option found -- parking, NO keystrokes sent')
          return 'blocked'
        }
        for (const k of keys) {
          runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), k], { timeout: 5000 })
          await delay(150)
        }
      } else if (gate === 'bypass-permissions') {
        // Same rule, same reason as 'trust' above: the accept row sits behind a
        // first, highlighted "No, exit", so answering by number is one dropped
        // prefix away from confirming the refusal.
        const keys = pane != null ? firstRunAcceptKeys(pane) : null
        if (keys == null) {
          logger.warn({ session, gate },
            'first-run bypass dialog: no unambiguous accept option found -- parking, NO keystrokes sent')
          return 'blocked'
        }
        for (const k of keys) {
          runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), k], { timeout: 5000 })
          await delay(150)
        }
      } else if (gate === 'mcp-trust') {
        // MCP server-approval dialog. Cursor-relative, never by number, and
        // never option 2 ("all future MCP servers") -- see mcpTrustAcceptKeys.
        const keys = pane != null ? mcpTrustAcceptKeys(pane) : null
        if (keys == null) {
          // No unambiguous "use THIS server" row. Enter would confirm whatever
          // is highlighted (option 3 is "Continue without using this MCP
          // server", i.e. a silently channel-less agent), so park instead.
          logger.warn({ session, gate },
            'MCP approval dialog: no unambiguous "use this server" option found -- parking, NO keystrokes sent')
          return 'blocked'
        }
        for (const k of keys) {
          runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), k], { timeout: 5000 })
          await delay(150)
        }
      } else if (gate === 'external-imports') {
        // EXTIMPORT1211: accept ONLY when every file the dialog lists is one the
        // owner approved for this agent. Anything else parks with no keystroke: Escape and the
        // highlighted default both mean "No, disable external imports", which
        // leaves the agent running without its rulebook -- the silent failure
        // this branch exists to stop.
        const name = agentNameForSession(session)
        const approved = name ? readAgentApprovedExternalImports(name) : []
        const rows = pane != null ? externalImportRowsInPane(pane) : null
        if (!externalImportsApproved(rows, approved)) {
          logger.warn({ session, gate, approved, rows },
            'external CLAUDE.md import dialog: its list is missing or not fully approved for this agent (agent-config.json approvedExternalImports) -- parking, NO keystrokes sent')
          return 'blocked'
        }
        const keys = pane != null ? externalImportsAcceptKeys(pane) : null
        if (keys == null) {
          logger.warn({ session, gate },
            'external CLAUDE.md import dialog: no unambiguous "Yes, allow external imports" option found -- parking, NO keystrokes sent')
          return 'blocked'
        }
        for (const k of keys) {
          runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), k], { timeout: 5000 })
          await delay(150)
        }
      } else if (gate === 'dev-channels') {
        // The development-channels warning every worksourceChannel launch
        // parks on. Enter ONLY when the highlighted
        // row is "I am using this for local development" -- both other exits
        // from this panel ("Exit", Escape) quit the TUI, and a cursor anywhere
        // else means a layout we do not model. See devChannelsAcceptKeys.
        const keys = pane != null ? devChannelsAcceptKeys(pane) : null
        if (keys == null) {
          logger.warn({ session, gate },
            'development-channels dialog: the highlighted option is not "I am using this for local development" -- parking, NO keystrokes sent')
          return 'blocked'
        }
        for (const k of keys) {
          runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), k], { timeout: 5000 })
          await delay(150)
        }
      } else {
        // theme / welcome: Enter accepts the highlighted default and moves on.
        runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), 'Enter'], { timeout: 5000 })
      }
    } catch (err) {
      logger.warn({ err, session, gate }, 'first-run gate: answer keystroke failed')
      return acted ? 'cleared' : 'unchanged'
    }
    acted = true
    logger.info({ session, gate, step: i }, 'first-run gate: answered dialog')
    await delay(FIRST_RUN_ANSWER_SETTLE_MS)
  }
  return acted ? 'cleared' : 'unchanged'
}

// Post-(re)start identity setup. Every freshly spawned Claude Code session is
// given `/rename <name>` so it is identifiable. NOT `/name`: no such Claude
// Code command exists (the CLI answers "Unknown command: /name. Did you mean
// /rename?"), and the failed line then sits PARKED in the input box until the
// turn ends -- which makes the router read the session as busy. (`/remote-control` was dropped: the
// operator no longer uses Remote Control, and the agent's inference-only OAuth
// token can't satisfy it anyway.) Pure helper for the exact slash commands so
// they are unit-tested; scheduleIdentitySetup wires them to tmux after a wait.
//
// ENVATLEAK1114: this command is typed WITHOUT the pane mapping (it is not a
// prompt, and a display name legitimately contains spaces: "Lean Publisher"),
// so a display name with an at-sign would put an attachable at-sign token into
// the pane -- Claude Code expands one after whitespace into a file attachment.
// Such a name is never typed: no command comes back, the session keeps its
// default title, and the caller logs why.
export function identitySlashCommands(displayName: string): string[] {
  if (displayName.includes('@')) return []
  return [`/rename ${displayName}`]
}

// Delays mirror the observed Claude Code first-render timing: the first-run /
// resume modals appear within ~4-6s, so dismiss at 8s; the prompt input is
// reliably ready ~5s after that.
const MODAL_DISMISS_DELAY_MS = 8000
const IDENTITY_SEND_DELAY_MS = 5000

// Post-spawn startup-gate watch. Every start door --
// startAgentProcess (the dashboard button, the context guard's fresh restart
// via restartAgentProcess, auto-restart, reconcile) and the remote start --
// reaches the new session through scheduleIdentitySetup, so this is where a
// startup dialog is answered for all of them at once.
//
// Measured on a live install: until this existed, NOTHING answered the
// development-channels warning a worksourceChannel launch parks on. What got
// every earlier start past it was an accident: the `/rename <name>` below,
// typed ~13s after spawn, ends in Enter, and that Enter confirmed whatever the
// dialog had highlighted. 28 of the 29 sub-agent starts in one day's
// store/dashboard.log were followed by "Set session /rename"; the one that
// was not -- a context-guard restart whose dashboard process was restarted
// by its service manager 5.7s later, taking the timer with it -- sat on the
// dialog for ~10 minutes until a human pressed Enter.
//
// So the dialog is answered deliberately, through the same helper the channel
// monitor uses (answerFirstRunGates), and the /rename refuses to type into a
// pane that shows a dialog at all.
//
// A bounded poll, not a single probe: the dialog chain can render after the
// MODAL_DISMISS_DELAY_MS mark on a loaded host, and a one-shot check that
// arrives a second early would find nothing and leave the dialog to the
// monitor's slower sweep. The watch ends as soon as the pane is a real Claude
// Code surface (idle/busy/typing/error), i.e. no dialog is in front of it.
export const STARTUP_GATE_WATCH_MS = 30_000
const STARTUP_GATE_POLL_MS = 1000

export type StartupGateOutcome = 'ready' | 'cleared' | 'login' | 'blocked' | 'timeout'

export async function settleStartupGates(
  session: string,
  host: string | null = null,
  watchMs: number = STARTUP_GATE_WATCH_MS,
): Promise<StartupGateOutcome> {
  const deadline = Date.now() + watchMs
  let answered = false
  for (;;) {
    const pane = capturePane(session, host)
    if (pane != null) {
      if (detectsFirstRunGate(pane) != null) {
        // Keystrokes into the pane go through the per-pane send lane
        // (PANEWRITERS910), fail-closed: a busy lane just means we look again
        // on the next poll.
        const releaseLane = tryAcquireSessionSendLane(session, host)
        if (releaseLane) {
          let res: Awaited<ReturnType<typeof answerFirstRunGates>>
          try {
            res = await answerFirstRunGates(session, host)
          } finally {
            releaseLane()
          }
          if (res === 'login' || res === 'blocked') return res
          if (res === 'cleared') answered = true
        }
      } else if (detectPaneState(pane) !== 'unknown') {
        return answered ? 'cleared' : 'ready'
      }
    }
    if (Date.now() >= deadline) return 'timeout'
    await delay(STARTUP_GATE_POLL_MS)
  }
}

// The identity /rename is text followed by Enter. Typed into a dialog, the
// text is dropped and the Enter CONFIRMS the highlighted option -- which is
// how it used to answer the development-channels warning by accident (see
// above). Never into a first-run gate, a blocking menu or a held peer
// message: detectsBlockingMenu leaves the held-peer dialog out (so the menu
// pass never Escapes it), and on that dialog the Enter would confirm the
// highlighted "Deliver this message to Claude" on the user's behalf.
export function paneRefusesIdentityCommand(pane: string | null): boolean {
  if (pane == null) return true
  return detectsFirstRunGate(pane) != null || detectsBlockingMenu(pane) || detectsHeldPeerMessage(pane)
}

// How many times the identity send retries when the pane's send lane is held
// by a live delivery, and how long it waits between tries. Unlike the modal
// dismissals (skip-on-busy is harmless -- a modal that is really up keeps the
// pane non-idle and the next writer's own gate handles it), a SKIPPED /rename
// leaves the session unnamed for its whole life, so this one waits its turn.
// 5 x 3s spans a typical chunked delivery without holding the lane itself.
const IDENTITY_LANE_RETRY_MS = 3000
const IDENTITY_LANE_MAX_ATTEMPTS = 5

// Schedule the identity setup for a freshly (re)spawned session: once it has
// had time to render, dismiss any first-run/resume modals, then send `/rename`.
// Shared by startAgentProcess and the channel-monitor recovery respawns
// (resumeMarveenSession / respawnMarveenSessionFresh), which previously left the
// main session without its identity after auto-recovery. Fire-and-forget; all
// errors are swallowed/logged so a missed setup never tears down the caller.
//
// IDENTLANE910: both pane-touching spans run INSIDE the per-pane send lane.
// This writer was the one DELIVLOCK805 (#885) and PANEWRITERS805 (#895) missed:
// it typed `/rename <name>` with a bare `runTmux(['send-keys', ...])` on a
// fire-and-forget timer, outside the lane. Measured 2026-09-10 09:40:01: an
// update.sh restart fired identity setup while the scheduler was chunk-pasting
// a task prompt into the SAME pane, and `/rename Marveen_is` spliced into the
// MIDDLE of that prompt -- between two words of a python expression on line 100
// of the task's SKILL.md. The prompt file on disk was clean, so the splice
// happened in transit. Reading agent saw an unprovenanced self-rename command
// embedded in its own instructions; it did not execute it, but a writer that
// can inject arbitrary text into another writer's framed message is exactly the
// defect class #885 closed for deliveries.
export async function scheduleIdentitySetup(session: string, displayName: string, host: string | null = null): Promise<void> {
  setTimeout(() => {
    void (async () => {
      // Startup dialogs first: nothing below may reach the
      // pane while a dialog is in front of the prompt.
      try {
        const gates = await settleStartupGates(session, host)
        if (gates === 'cleared') {
          logger.info({ session }, 'Post-spawn: answered the startup dialog(s), prompt is up')
        } else if (gates === 'timeout') {
          logger.warn({ session, watchMs: STARTUP_GATE_WATCH_MS },
            'Post-spawn: no Claude Code prompt within the startup watch; continuing (the /rename still refuses to type into a dialog)')
        } else if (gates !== 'ready') {
          logger.warn({ session, outcome: gates },
            'Post-spawn: session is still behind a startup dialog -- NOT answered here (no safe key); the channel monitor sweep re-checks it')
        }
      } catch (err) {
        logger.warn({ err, session }, 'Post-spawn startup-dialog watch failed')
      }
      // Modal dismissals: fail-closed acquire, same as sendPromptToSession's
      // pre-emit dismissals. Skipping on a busy lane is safe here -- a delivery
      // holding the lane runs its OWN dismissals before emitting.
      const releaseDismissLane = tryAcquireSessionSendLane(session, host)
      if (releaseDismissLane) {
        try {
          await dismissSurveyModalIfPresent(session, host)
          await dismissResumeSummaryModalIfPresent(session, host)
          await dismissModelConsentDialogIfPresent(session, host)
          await dismissFeedbackDraftModalIfPresent(session, host)
        } catch (err) {
          logger.warn({ err, session }, 'Post-restart modal dismiss failed')
        } finally {
          releaseDismissLane()
        }
      } else {
        logger.info({ session }, 'Identity setup: modal dismissals skipped -- a delivery holds this pane send lane')
      }
      setTimeout(() => {
        void (async () => {
          // The /rename itself: retry-until-free rather than skip. The lane is
          // re-acquired here (not held across the 5s render wait) so we never
          // block a delivery while merely waiting.
          for (let attempt = 1; attempt <= IDENTITY_LANE_MAX_ATTEMPTS; attempt++) {
            const releaseIdentityLane = tryAcquireSessionSendLane(session, host)
            if (!releaseIdentityLane) {
              logger.info(
                { session, displayName, attempt, max: IDENTITY_LANE_MAX_ATTEMPTS },
                'Identity /rename deferred -- a delivery holds this pane send lane; retrying',
              )
              await delay(IDENTITY_LANE_RETRY_MS)
              continue
            }
            // Looked at INSIDE the lane, right before typing, so no other
            // writer's keystrokes can change the pane between the look and
            // the keys.
            if (paneRefusesIdentityCommand(capturePane(session, host))) {
              releaseIdentityLane()
              logger.info(
                { session, displayName, attempt, max: IDENTITY_LANE_MAX_ATTEMPTS },
                'Identity /rename deferred -- a dialog is in front of the prompt; never typing text+Enter into it',
              )
              await delay(IDENTITY_LANE_RETRY_MS)
              continue
            }
            try {
              if (identitySlashCommands(displayName).length === 0) {
                logger.warn({ session }, 'Identity /rename skipped -- the display name contains an at-sign, which the pane would expand into a file attachment (ENVATLEAK1114)')
              }
              for (const cmd of identitySlashCommands(displayName)) {
                // RENAMEPARK1014: record the command before typing it. When the
                // TUI swallows this Enter the line parks, and without a record
                // the stuck-input watcher cannot tell our `/rename` from a human
                // draft, so it holds (GH #717). Measured: agent-leanpublisher sat
                // ~15.5h behind a parked `/rename Lean Publisher` (2026-10-14).
                // With the record the parked scrape matches and the watcher
                // submits it with a single Enter (reinject-recorded / enter).
                recordInjectedPrompt(session, cmd)
                runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), cmd, 'Enter'], { timeout: 5000 })
                await delay(1000)
              }
              logger.info({ session, displayName, attempt }, 'Set session /rename')
            } catch (err) {
              logger.warn({ err, session, displayName }, 'Failed to set session /rename')
            } finally {
              releaseIdentityLane()
            }
            return
          }
          // Gave up: the display name stays default. Cosmetic, and strictly
          // better than splicing `/rename` into someone else's message. Logged
          // loudly because a skip nobody logs is not a skip.
          logger.warn(
            { session, displayName, max: IDENTITY_LANE_MAX_ATTEMPTS },
            'Identity /rename abandoned -- pane send lane stayed busy or a dialog stayed up; session keeps its default name',
          )
        })()
      }, IDENTITY_SEND_DELAY_MS)
    })()
  }, MODAL_DISMISS_DELAY_MS)
}

// How many follow-up actions (retry-Enter OR clear-and-resend)
// sendPromptToSession() is willing to fire when the post-send capture says
// the prompt is still parked in the input box. The verbatim path lands on the
// first or second extra Enter; the placeholder clear-and-resend path needs a
// little more headroom because a resend can itself occasionally park (the
// observed convergence was placeholder -> resend -> verbatim/placeholder ->
// resend -> submitted, i.e. up to ~3 cycles). Four bounds the loop well past
// the empirical worst case (which converged within 5 in a 12/12 proof) while
// still giving a logged give-up so a pathologically stuck pane does not spin
// indefinitely.
const SUBMIT_RETRY_MAX_ATTEMPTS = 4
// Wait between sending an Enter and re-capturing the pane. Long enough
// for tmux to flush the keystroke into the Claude Code TUI and for
// the TUI to either transition to busy (turn started) or stay idle
// with the parked text (still stuck). Empirically 300ms is past the
// frame-render gap detectPaneState already guards against.
const SUBMIT_RETRY_POLL_MS = 300
// Upper bound of the pre-Enter settle wait (waitForPaneSettle).
const PANE_SETTLE_MAX_MS = 5000

// Pre-flight wait-until-idle gate (root-cause fix for the busy-stuck class).
// Before streaming chunks we poll the pane and wait for it to return to the
// 'idle' state. Sending while the target is mid-turn (footer `esc to
// interrupt`) is the condition the stuck-input incidents correlated with: the
// typed text + trailing Enter can be parked in the input box (verbatim or as a
// `[Pasted text #N]` stub) and only "land" much later, so a delegated prompt
// sits unsubmitted until a human presses Enter. Waiting for idle removes that
// condition for EVERY caller of sendPromptToSession (router, scheduler,
// channel-monitor, /login, worker) rather than relying on each caller to gate
// itself -- and it closes the check->send TOCTOU gap where a caller's own
// readiness check passed but the agent started a turn before the bytes landed.
//
// Budget: poll every PANE_IDLE_POLL_MS up to PANE_IDLE_WAIT_TIMEOUT_MS total.
// The timeout is generous on purpose -- it must NOT truncate a legitimately
// long turn into a premature "give up and send anyway". 12s comfortably spans
// the inter-turn gaps and short tool-calls we observe between a turn's visible
// completion and the input box settling, while still bounding the wait so a
// genuinely long-running turn does not block the 5s router / 60s scheduler tick
// indefinitely. On timeout we proceed best-effort: the existing post-send
// retry loop (decideSubmitFollowup) remains the backstop, and a hard-busy
// session that never idles must still receive its prompt eventually.
const PANE_IDLE_WAIT_TIMEOUT_MS = 12_000
const PANE_IDLE_POLL_MS = 300

// Block until the session's pane looks idle, or the budget elapses. Returns
// true if idle was observed, false on timeout-still-busy (caller proceeds
// best-effort). Reuses the shared paneLooksIdle predicate -- the SAME rule the
// readiness check and the auto-restart idle-guard use -- so the busy regex is
// never re-inlined here. A capture failure is treated as "not yet idle" and we
// keep polling within the budget (a transient tmux hiccup should not be read as
// idle and let us blast a prompt into a busy pane).
export async function waitForPaneIdle(
  session: string,
  host: string | null = null,
  timeoutMs: number = PANE_IDLE_WAIT_TIMEOUT_MS,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const pane = capturePane(session, host)
    // #3490: a Codex 0.172 empty composer shows a dim placeholder the plain read
    // takes for typed text; the helper re-reads that one case dim-stripped.
    if (pane != null && paneStateConsideringCodexGhost(pane, () => captureParkedInputView(session, host)) === 'idle') return true
    if (Date.now() >= deadline) return false
    await delay(PANE_IDLE_POLL_MS)
  }
}

// Pre-flight buffer clear, used when shouldClearTruncatedPreamble flags a stale
// preamble. This used to send a single Ctrl-U, which is a no-op whenever the
// cursor sits at offset 0 of the buffer -- the normal state for text that
// arrived via send-keys (see parkedClearSequence). A failed pre-flight clear is
// worse than none: the prompt about to be typed is APPENDED to the stale text
// instead of replacing it, which is how a box accumulates tick after tick until
// nothing can be submitted at all. Keys are sent by name (no `-l` literal flag)
// so tmux interprets them as control sequences.
// How many times the clear is attempted before we accept that the box will not
// empty. Each pass re-reads the row count, so a partially-cleared multi-row
// buffer gets a correctly-sized second sequence.
const CLEAR_INPUT_MAX_ATTEMPTS = 3

export async function clearInputBuffer(session: string, host: string | null = null): Promise<boolean> {
  for (let attempt = 1; attempt <= CLEAR_INPUT_MAX_ATTEMPTS; attempt++) {
    try {
      const pane = capturePane(session, host)
      for (const key of parkedClearSequence(pane != null ? parkedInputRowCount(pane) : 0)) {
        runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), key], { timeout: 5000 })
      }
      // Settle briefly so the next send-keys lands in the freshly cleared
      // buffer rather than racing the clear.
      await delay(100)
    } catch (err) {
      logger.warn({ err, session, attempt }, 'Failed to clear pane input buffer before send')
      return false
    }
    // VERIFY (2026-09-04 incident): the clear used to be fire-and-forget. On
    // 09-03 the clear-scheduled path fired, left a truncated fragment of the
    // parked tick behind, and that leftover no longer matched any delivery
    // wrapper -- so every later restart decision read machineOrigin=false and
    // deferred. The session sat wedged 25.4h. An unverified clear is the actual
    // root cause; the restart hard cap only bounds the damage.
    const after = capturePane(session, host)
    if (after == null || stuckInputSignature(after) == null) return true
    logger.warn(
      { session, attempt, max: CLEAR_INPUT_MAX_ATTEMPTS },
      'Input buffer still not empty after clear -- retrying',
    )
  }
  logger.error(
    { session },
    'Input buffer could not be emptied -- a leftover fragment stays parked (escalation will have to restart the pane)',
  )
  return false
}

// How many Ctrl-C presses the placeholder-discard will attempt before giving
// up. Empirically a single Ctrl-C discards a `[Pasted text #N]` stub (and
// expanded verbatim text) and returns to the empty prompt; the extra presses
// cover a frame race where the first one was eaten mid-render.
const PLACEHOLDER_DISCARD_MAX = 3
// Settle window after a Ctrl-C so the next capture reflects the cleared box.
const PLACEHOLDER_DISCARD_SETTLE_MS = 450
// How long a press waits for the input box to be redrawn before the clear stops pressing. Measured 2026-11-24
// 03:30 on a loaded host: the box still showed the stub 450 ms after each press, so presses 2 and 3 went on a
// box the TUI had already emptied, and the session quit. A frame identical to the pressed one proves nothing.
const PLACEHOLDER_REDRAW_WAIT_MS = 3000

// Card 71263d15 (a2): the pane's process as tmux reports it ("<pane_pid> <pane_current_command>"),
// or null when the pane cannot be read (a pane whose process exited is gone: no remain-on-exit).
function paneProcessOf(session: string, host: string | null): string | null {
  try {
    return captureTmux(host, ['display-message', '-p', '-t', exactTmuxTarget(session), '#{pane_pid} #{pane_current_command}'], { timeout: 5000 }).trim() || null
  } catch {
    return null
  }
}

// The last lines of a capture for a failure log line: the input box and what sat above it,
// capped so one log entry stays small.
const PANE_TAIL_LOG_LINES = 14
const PANE_TAIL_LOG_CHARS = 1500
function paneTail(pane: string | null): string | null {
  if (pane == null) return null
  return pane.split('\n').slice(-PANE_TAIL_LOG_LINES).join('\n').slice(-PANE_TAIL_LOG_CHARS)
}

// Discard a `[Pasted text #N]` placeholder (or the verbatim text it expands
// into) from the input box with Ctrl-C, then confirm the box no longer holds
// the placeholder. Ctrl-U is deliberately NOT used: it is proven NOT to clear
// a paste placeholder, and on a multi-row verbatim buffer it only clears the
// row the cursor sits on. Ctrl-C is the only key that reliably empties the box.
//
// SAFETY: Ctrl-C on an EMPTY Claude Code box quits the TUI, and on a BUSY pane
// it interrupts the live turn. A key is therefore pressed only on a placeholder
// CONFIRMED in the input box (pastePlaceholderLocation 'box'), re-checked before
// each press, and the presses stop the instant the placeholder is gone.
// Card 71263d15 (a3): a stub that only the 8-line fallback tail finds (the box
// separators are not on screen) is not confirmed, and an unreadable pane is not
// either; both used to get the Ctrl-C anyway. Measured on the router log
// (2026-09-23 -> 2026-10-11): every pane that died after a clear had taken all
// three presses alive. Outcomes: 'cleared'; 'failed' (pressed, or unreadable,
// and the placeholder is not proven gone: the caller re-sends as before);
// 'refused' (nothing pressed, the stub is not in the box: the caller stops).
// (a2): each press logs where the stub was, and the pane process is logged
// before the first press and after the last one; when it changed or vanished,
// the last screen the clear saw goes with it.
type PlaceholderDiscard = { outcome: 'cleared' | 'failed' | 'refused'; lastPane: string | null }

async function discardPlaceholderBuffer(session: string, host: string | null = null): Promise<PlaceholderDiscard> {
  const before = paneProcessOf(session, host)
  let lastPane: string | null = null
  let presses = 0
  try {
    let pane = capturePane(session, host)
    for (let i = 0; i < PLACEHOLDER_DISCARD_MAX; i++) {
      if (pane == null) {
        logger.warn({ session, presses }, 'discardPlaceholderBuffer: pane capture failed; stopping (presses so far in the field)')
        return { outcome: 'failed', lastPane }
      }
      lastPane = pane
      const where = pastePlaceholderLocation(pane)
      // Stop pressing once the stub is gone -- a further Ctrl-C on an empty box
      // would quit the TUI.
      if (where == null) return { outcome: 'cleared', lastPane }
      if (where === 'tail') {
        logger.warn({ session, presses, where }, 'discardPlaceholderBuffer: placeholder only in the fallback tail, not in the input box; stopping (presses so far in the field)')
        // After a press the box was already touched, so the payload must go again ('failed').
        return { outcome: presses === 0 ? 'refused' : 'failed', lastPane }
      }
      logger.info({ session, press: presses + 1, where, paneProcess: before }, 'discardPlaceholderBuffer: Ctrl-C on a placeholder in the input box')
      try {
        runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), 'C-c'], { timeout: 5000 })
      } catch (err) {
        logger.warn({ err, session }, 'discardPlaceholderBuffer: Ctrl-C send failed')
        return { outcome: 'failed', lastPane }
      }
      presses++
      // Another press only on a box redrawn SINCE this press that still holds the stub (checked at the loop top).
      const pressedBox = inputBoxText(pane)
      const deadline = Date.now() + PLACEHOLDER_REDRAW_WAIT_MS
      do {
        await delay(PLACEHOLDER_DISCARD_SETTLE_MS)
        pane = capturePane(session, host)
      } while (pane != null && inputBoxText(pane) === pressedBox && Date.now() < deadline)
      if (pane != null && inputBoxText(pane) === pressedBox) {
        lastPane = pane
        logger.warn({ session, presses, waitedMs: PLACEHOLDER_REDRAW_WAIT_MS }, 'discardPlaceholderBuffer: input box not redrawn since the press; no further Ctrl-C')
        return { outcome: 'failed', lastPane }
      }
    }
    if (pane != null) lastPane = pane
    return { outcome: pane != null && pastePlaceholderLocation(pane) == null ? 'cleared' : 'failed', lastPane }
  } finally {
    if (presses > 0) {
      const after = paneProcessOf(session, host)
      if (after === before) {
        logger.info({ session, presses, paneProcessBefore: before, paneProcessAfter: after }, 'discardPlaceholderBuffer: pane process after Ctrl-C')
      } else {
        logger.warn({ session, presses, paneProcessBefore: before, paneProcessAfter: after, lastScreen: paneTail(lastPane) }, 'discardPlaceholderBuffer: pane process after Ctrl-C')
      }
    }
  }
}

// Cap on how many extra characters a single chunk boundary may absorb while
// dodging the two tmux CLI-argument quirks below. Keeps a long run of dashes
// or semicolons from inflating one chunk past the paste-detector threshold.
export const TMUX_CHUNK_MAX_SLIDE = 8

// Compute one `send-keys -l` chunk (and the index it ends at) for streaming
// `oneLine` into a pane starting at `start`. Exported so the two tmux
// CLI-argument quirks it dodges can be exercised directly in tests, without
// driving a real tmux session:
//
//   - tmux send-keys doesn't support `--` option-terminator, so a chunk that
//     STARTS with '-' parses as a flag ("command send-keys: unknown flag -s"
//     on Hungarian suffixes like -szal/-vel/-ban). Slide the boundary up to
//     `maxSlide` chars past any '-' that would land at the start of the next
//     chunk. If the cap is reached and the chunk still starts with '-',
//     prepend a space instead.
//   - a chunk that ENDS with an unescaped ';' has that trailing ';' silently
//     dropped: tmux's own command-line parser treats a semicolon as the end
//     of the current command when it is the last character of the final
//     argv element, even under -l literal mode, even though this is one
//     argv element passed via execFileSync (no shell involved). Measured
//     2026-09-27 (BORITEKVESZ927): every "spliced" kanban-audit/nap-zaro
//     delivery lost exactly the one chunk-boundary ';', while ';' characters
//     that land inside a chunk (not at its end) were always intact. Slide
//     the boundary forward the same way, folding the next real character in
//     instead of leaving ';' as the chunk's last byte. If the cap is reached
//     (or there is no more text to fold in), append a trailing space so the
//     chunk no longer ends in a bare ';'.
export function computeTmuxChunk(
  oneLine: string,
  start: number,
  chunkSize: number,
  maxSlide: number = TMUX_CHUNK_MAX_SLIDE,
): { chunk: string; end: number } {
  let end = Math.min(start + chunkSize, oneLine.length)
  let slide = 0
  // Both dodges in ONE loop: don't let the NEXT chunk start with '-', and
  // don't let THIS chunk end with ';'. Folding a character in for one rule can
  // re-trigger the other: with two sequential loops, ';x-' at the boundary
  // slid past the ';' and stopped right before the '-', so the next chunk got
  // a ' ' prepended -- a space typed into the middle of the text.
  while (
    end < oneLine.length && slide < maxSlide &&
    (oneLine[end] === '-' || oneLine[end - 1] === ';')
  ) {
    end++; slide++
  }
  let chunk = oneLine.slice(start, end)
  if (chunk.startsWith('-')) chunk = ' ' + chunk
  if (chunk.endsWith(';')) chunk = chunk + ' '
  return { chunk, end }
}

// The literal chunks sendPromptToSession types for an already mapped line, in order. Kept as a pure function so a
// test can assert on the stream the pane RECEIVES (the chunks joined), which differs from `oneLine` wherever
// computeTmuxChunk inserts a space (ENVATLEAK1114: the mapping ran before the chunking, and nothing looked at
// the chunked stream).
export const PANE_CHUNK = 80
export function paneTypedChunks(oneLine: string, chunkSize: number = PANE_CHUNK): string[] {
  const chunks: string[] = []
  let i = 0
  while (i < oneLine.length) {
    const { chunk, end } = computeTmuxChunk(oneLine, i, chunkSize, TMUX_CHUNK_MAX_SLIDE)
    chunks.push(chunk)
    i = end
  }
  return chunks
}

// Send text to a tmux session as if typed at the prompt.
// Uses execFileSync so callers can pass raw text -- tmux send-keys -l treats
// the argument as literal characters, bypassing shell quoting entirely.
//
// Pre-flight: if the live input box already shows a stale preamble from
// a previous wrapped message that never fully landed (shouldClearTrun-
// catedPreamble), Ctrl-U the buffer first so a fresh prompt is not
// concatenated onto the stale trust-marker. Skipping this guard would
// let an UNTRUSTED payload sit behind a stale TEAM MEMBER NOTICE
// preamble and read as if it came from a trusted peer.
//
// Post-flight: bracketed-paste detection and frame-level races in the
// Claude Code TUI occasionally swallow the trailing Enter, leaving the
// fully written prompt parked in the input box (either as a [Pasted
// text #N] placeholder or as verbatim text under an idle footer). We
// re-sample the pane after the initial Enter and, if shouldRetrySubmit
// still reports stuck, send up to SUBMIT_RETRY_MAX_ATTEMPTS extra
// Enters. The retry budget bounds the loop so a pathologically stuck
// pane gives up rather than spinning.
export interface SendPromptOpts {
  waitForIdle?: boolean
  onBusyTimeout?: 'send' | 'abort'
  idleTimeoutMs?: number
  lockMode?: SendLockMode
  onBusySend?: () => void
  onEmitStart?: () => void
}
/**
 * Card 71263d15 (C): returns a reason to press no (further) key, or null to go ahead. Asked
 * before the first keystroke (a refusal there is 'aborted-guard': nothing typed) and again
 * before every submitting Enter (#2143: 'aborted-guard-typed', the text is in the pane but
 * not submitted), plus before each follow-up key of the retry loop.
 */
export type SendEmitGuard = (pane: string | null) => string | null

// Two signatures so only a caller that passes an emitGuard has to handle 'aborted-guard'. The
// plain one is LAST on purpose: Parameters<>/ReturnType<> (system-directive.ts) read the last one.
export function sendPromptToSession(
  session: string, text: string, host: string | null, opts: SendPromptOpts & { emitGuard: SendEmitGuard },
): Promise<'sent' | 'aborted-busy' | 'skipped-locked' | 'aborted-guard' | 'aborted-guard-typed'>
export function sendPromptToSession(
  session: string, text: string, host?: string | null, opts?: SendPromptOpts,
): Promise<'sent' | 'aborted-busy' | 'skipped-locked'>
export async function sendPromptToSession(
  session: string,
  text: string,
  host: string | null = null,
  opts: { waitForIdle?: boolean; onBusyTimeout?: 'send' | 'abort'; idleTimeoutMs?: number; lockMode?: SendLockMode; onBusySend?: () => void; onEmitStart?: () => void } & { emitGuard?: SendEmitGuard } = {},
): Promise<'sent' | 'aborted-busy' | 'skipped-locked' | 'aborted-guard' | 'aborted-guard-typed'> {
  const lockMode: SendLockMode = opts.lockMode ?? 'deliver'
  // PANEWRITERS805: the three modal dismissals are probe+act keystroke writers
  // that ran BEFORE the lane lock -- so they could press Escape/Enter into a
  // pane mid-delivery (an Enter on the model-consent dialog confirms its
  // DEFAULT, the FABLEFALL1 model switch). They must stay BEFORE the idle gate
  // (a modal keeps the pane non-idle, so dismiss-after-wait would always time
  // out), so they get their own fail-closed acquire instead of moving into the
  // emit span. Skipping on a busy lane is safe: if a modal is really up, the
  // idle gate below times out and the emit still queues behind the holder.
  // 'held' callers already own the lane -- acquiring again would deadlock.
  if (lockMode === 'held') {
    await dismissSurveyModalIfPresent(session, host)
    await dismissResumeSummaryModalIfPresent(session, host)
    await dismissModelConsentDialogIfPresent(session, host)
    await dismissFeedbackDraftModalIfPresent(session, host)
  } else {
    const releaseDismissLane = tryAcquireSessionSendLane(session, host)
    if (releaseDismissLane) {
      try {
        await dismissSurveyModalIfPresent(session, host)
        await dismissResumeSummaryModalIfPresent(session, host)
        await dismissModelConsentDialogIfPresent(session, host)
        await dismissFeedbackDraftModalIfPresent(session, host)
      } finally {
        releaseDismissLane()
      }
    } else {
      logger.info({ session }, 'sendPromptToSession: modal dismissals skipped -- a delivery holds this pane send lane (fail-closed); emit will queue behind it')
    }
  }

  // Pre-flight wait-until-idle (root-cause gate). Placed here -- inside
  // sendPromptToSession, AFTER the modal dismissals (a modal keeps the pane
  // non-idle, so we must clear it first or the wait would always time out) and
  // BEFORE the truncated-preamble check + chunk-send -- so EVERY caller is
  // protected by default and the live input box we inspect/clear below reflects
  // a settled, idle pane. On timeout we fall through and send anyway: a session
  // that never idles must still receive its prompt, and the post-send retry
  // loop is the backstop. host is threaded so a remote agent's pane is polled
  // over ssh.
  //
  // opts.waitForIdle defaults to true (the gate is ON for every caller). The
  // forceSend scheduled-task path opts OUT (waitForIdle:false): forceSend is
  // documented to skip the busy-state check so a task does NOT pile up retries
  // against a session that stays busy for hours (the overnight 275-retry loop).
  // Eating the 12s idle wait here would defeat that contract -- the whole point
  // of forceSend is to inject regardless and let Claude Code queue it.
  // opts.onBusyTimeout selects what a timed-out idle wait means. The default
  // 'send' keeps the historical contract (a session that never idles must
  // still receive its prompt eventually -- router/scheduler messages MUST
  // deliver). 'abort' is for OPTIONAL prompts (the inbox-nudge watcher): a
  // nudge typed into a busy pane would park in the input box, and a parked
  // multi-row line on the MAIN channels session has no automatic recovery --
  // better to send nothing and let the caller retry on its own cadence.
  // opts.idleTimeoutMs lets such callers use a short budget instead of the
  // default 12s (they already confirmed idleness moments ago).
  const waitForIdle = opts.waitForIdle !== false
  if (waitForIdle && !(await waitForPaneIdle(session, host, opts.idleTimeoutMs))) {
    if (opts.onBusyTimeout === 'abort') {
      logger.info({ session }, 'sendPromptToSession: pane busy past idle budget; aborting per caller policy (no keystrokes sent)')
      return 'aborted-busy'
    }
    logger.warn({ session }, 'sendPromptToSession: pane still busy after wait-until-idle budget; sending best-effort')
    // AUDITBORITEKVESZ918: a best-effort send into a BUSY pane is the one
    // delivery mode that can arrive spliced. Measured 2026-09-18 16:00 on the
    // main session: three tasks fired inside 18s (drain :08, memoria :13,
    // kanban-audit :26), the third one's idle wait timed out after the 12s
    // budget, and the prompt reached the agent with its HEAD CUT OFF -- no
    // <scheduled-task> envelope, body starting mid-line. task_runs still said
    // 'fired', so a corrupted delivery was indistinguishable from a clean run.
    // This callback lets the caller record THAT instead of a false green. It
    // does not change delivery: the send still proceeds (a session that never
    // idles must still get its prompt), only the bookkeeping learns the
    // difference. Never throws into the send path.
    try {
      opts.onBusySend?.()
    } catch (err) {
      logger.warn({ err, session }, 'sendPromptToSession: onBusySend callback threw; ignored (delivery continues)')
    }
    // CORRECTED 2026-09-23 (PROMPTCSONK923): the 09-18 incident above was NOT
    // a truncation -- that session's transcript holds the full 44448-char
    // kanban-audit prompt, envelope and all; "head cut off" was read off the
    // pane, where an input box taller than the pane shows only its tail. A
    // busy-pane send queued whole in a live repro. Real damage comes from a
    // foreign keystroke mid-stream, busy or not; the scheduler judges each
    // delivery from the transcript (delivery-integrity.ts). onBusySend records
    // a send condition, not an integrity verdict.
  }

  // DELIVLOCK805: everything from here to `return 'sent'` EMITS keystrokes into
  // the pane (preamble-clear, chunk stream, submit-retry loop). Two writers
  // interleaving this span splice foreign text into one framed message, so it
  // is the per-session critical section. Held under a per-pane in-process mutex
  // (session-send-lock): normal delivery is fail-open (a stuck holder must not
  // silence the fleet); a `recover` caller skips instead of racing a live send.
  // #2143: the caller's emitGuard. Run before the first keystroke (guardedEmit, on a fresh
  // capture), before every submitting Enter (sendChunks, fresh capture) and before every
  // follow-up key (the retry loop, on the capture it just took); null = go ahead.
  // The capture is taken only when a guard is set, so an unguarded send makes no extra tmux call.
  const emitGuardRefusal = (pane?: string | null): string | null => {
    if (!opts.emitGuard) return null
    try {
      return opts.emitGuard(pane === undefined ? capturePane(session, host) : pane)
    } catch (err) {
      return `emit guard threw: ${String(err).slice(0, 120)}`
    }
  }
  const emitToPane = async (): Promise<'sent' | 'aborted-guard-typed'> => {
  // PROMPTCSONK923: tell the caller the moment the first keystroke of THIS
  // prompt is about to be emitted (we hold the lane from here). The scheduler
  // judges delivery from transcript prompts recorded after this instant.
  try {
    opts.onEmitStart?.()
  } catch (err) {
    logger.warn({ err, session }, 'sendPromptToSession: onEmitStart callback threw; ignored (delivery continues)')
  }
  // Pre-flight buffer-clear when a stale preamble is detected. Reading
  // the pane is best-effort: a capture failure here means we cannot
  // prove the buffer is clean, but proceeding without the clear is no
  // worse than the pre-fix status quo.
  try {
    const preCapture = captureTmux(host, ['capture-pane', '-t', exactTmuxTarget(session), '-p'])
    if (shouldClearTruncatedPreamble(preCapture)) {
      logger.info({ session }, 'Cleared stale preamble from input buffer before sending prompt')
      await clearInputBuffer(session, host)
    }
  } catch (err) {
    logger.warn({ err, session }, 'Pre-send capture-pane failed; skipping truncated-preamble check')
  }

  // The mapping lives in pane-text.ts: the provenance gate re-applies it to
  // the queue row, so the two must never drift (DIREKTIVASORTORES920). It is
  // one line AND free of expandable at-signs (ENVATLEAK1114): Claude Code would
  // otherwise attach the file an at-sign token names, with no tool call.
  const oneLine = paneTyped(text)
  // STUCKINPUT827: remember the EXACT byte stream we are about to type. If the
  // submitting Enter does not land, the stuck-input watcher re-injects THIS
  // instead of guessing from a lossy screen scrape. Recorded before the send so
  // a delivery that parks mid-stream is recoverable too.
  recordInjectedPrompt(session, oneLine)
  const CHUNK = PANE_CHUNK
  // #2144: what is left of PRE_ENTER_WAIT_BUDGET_MS, the ONE budget for every echo and settle
  // wait of this call (the first send and every clear-and-resend). Only waited time counts, so it
  // starts after the first send's typing and does not depend on the prompt's length. Before, each
  // resend of a frozen pane waited the full bounds again, and one holder kept the send lane past
  // DEFAULT_DELIVER_WAIT_BUDGET_MS. Typing time is NOT bounded here (it predates #2135).
  let waitBudgetLeftMs = PRE_ENTER_WAIT_BUDGET_MS
  const budgetedWait = async <T>(capMs: number, wait: (maxMs: number) => Promise<T>): Promise<T> => {
    const started = Date.now()
    try {
      return await wait(Math.min(capMs, waitBudgetLeftMs))
    } finally {
      waitBudgetLeftMs = Math.max(0, waitBudgetLeftMs - (Date.now() - started))
    }
  }
  // Stream oneLine into the pane as CHUNK-sized literal send-keys writes,
  // followed by a submitting Enter. Extracted as a closure so the
  // clear-and-resend recovery path below can replay the EXACT same byte
  // stream after a Ctrl-C, rather than duplicating the boundary logic
  // (see computeTmuxChunk for the two chunk-boundary dodges it applies).
  const sendChunks = async (): Promise<'sent' | 'aborted-guard-typed'> => {
    const chunks = paneTypedChunks(oneLine, CHUNK)
    for (let c = 0; c < chunks.length; c++) {
      runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), '-l', chunks[c]], { timeout: 5000 })
      if (c < chunks.length - 1) await delay(30)
    }
    // The settle wait below cannot tell a TUI that finished drawing from one
    // that stopped READING its input (both give identical captures), so first
    // wait until the end of the prompt is actually on screen. Bounded; on
    // timeout the Enter goes out as before, and the log says so. Both waits
    // draw on the call's wait budget; the first send gets its full bounds.
    if (oneLine.length > CHUNK && !(await budgetedWait(TYPED_ECHO_MAX_MS, (maxMs) => waitForTypedEcho(() => capturePane(session, host), oneLine, { maxMs })))) {
      logger.warn({ session, chars: oneLine.length, waitBudgetLeftMs }, 'sendPromptToSession: the end of the typed prompt never appeared in the pane; sending Enter anyway (TUI not reading input?)')
    }
    // A multi-chunk prompt gets its Enter only once the TUI has stopped
    // redrawing. Sent straight after the last chunk, the Enter races the
    // TUI still ingesting the burst and is dropped: measured 2026-09-15
    // (SCHEDLOST915) on Claude Code 2.1.110, 80x24 pane, 6735-char scheduled
    // prompt -- immediate Enter submitted 3/6 rounds, settle-then-Enter 6/6.
    // The parked copy was invisible to the retry loop below (the box was
    // taller than the pane, see overfullParkedInputTail), so nothing
    // re-pressed it. Single-chunk prompts keep the immediate Enter.
    if (oneLine.length > CHUNK) await budgetedWait(PANE_SETTLE_MAX_MS, (maxMs) => waitForPaneSettle(() => capturePane(session, host), { maxMs }))
    // #2143: the guard's last look before the submitting Enter. The echo and settle waits above
    // can take tens of seconds, and a pane that turned into a permission prompt meanwhile would
    // take this Enter as its answer. On refusal press nothing more (no Enter, no Escape): the
    // typed text stays unsubmitted, the caller keeps its row, and the outcome says keys went in.
    // Only the router passes a guard, and it types the row again later, so the record is dropped:
    // that disables the stuck-input watcher's 'reinject-recorded' path (channel-monitor.ts,
    // recordedMatch) for this leftover. Its other parked-input paths are not affected.
    const refusal = emitGuardRefusal()
    if (refusal) {
      forgetInjectedPrompt(session, oneLine)
      logger.warn({ session, reason: refusal }, 'sendPromptToSession: emit guard refused the pane before the submitting Enter; typed text left unsubmitted, no further keys')
      return 'aborted-guard-typed'
    }
    runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), 'Enter'], { timeout: 5000 })
    return 'sent'
  }
  if ((await sendChunks()) === 'aborted-guard-typed') return 'aborted-guard-typed'

  // Post-send retry loop. The payload hint is the first chunk of oneLine
  // (truncated to a safe length) so the verbatim-stuck path has something
  // recognisable to substring-match against without leaking the whole
  // prompt body into log lines should the give-up branch fire.
  //
  // Two stuck modes, two recoveries (see decideSubmitFollowup):
  //   - VERBATIM text parked under an idle footer -> a plain Enter submits it
  //     ('retry-enter').
  //   - A `[Pasted text #N]` placeholder -> a plain Enter does NOT submit it
  //     (proven: Enter only expands the stub to still-parked verbatim text,
  //     and once the text spans multiple visual rows a plain Enter inserts a
  //     newline rather than submitting). The placeholder forms when several
  //     chunks coalesce into one >~700-char PTY read under tmux-server
  //     contention, tripping the TUI's bracketed-paste detector. The only
  //     reliable fix is to Ctrl-C the buffer empty and re-send the chunks
  //     ('clear-and-resend'). The same Ctrl-C path also clears an expanded
  //     multi-row verbatim buffer that a plain Enter cannot submit, so a
  //     resend that itself parks is re-cleared and retried until it lands.
  const payloadHead = oneLine.slice(0, 96)
  const payloadTail = oneLine.slice(-TYPED_ECHO_TAIL_CHARS)
  for (let attempt = 0; ; attempt++) {
    await delay(SUBMIT_RETRY_POLL_MS)
    const pane = capturePane(session, host)
    // Card 71263d15 (C): a guarded send presses no follow-up key into a pane that has
    // turned into a prompt since the text went in (a retry Enter would answer it).
    const reason = emitGuardRefusal(pane)
    if (reason) {
      logger.warn({ session, attempt, reason }, 'sendPromptToSession: emit guard refused the pane after the send; no follow-up keys')
      break
    }
    // #2144: once the wait budget is spent, the attempts count as used up, so a still-parked
    // prompt ends exactly as at the retry limit: decideSubmitFollowup's 'give-up' below.
    const budgetSpent = waitBudgetLeftMs <= 0
    // SCROLLEDBOX1223: a scrolled box shows only the end of a long prompt.
    const payloadHint = typedTailEchoed(pane, oneLine) ? payloadTail : payloadHead
    const action = decideSubmitFollowup(pane, payloadHint, attempt, budgetSpent ? attempt : SUBMIT_RETRY_MAX_ATTEMPTS)
    if (action === 'done') break
    if (action === 'give-up') {
      if (budgetSpent && attempt < SUBMIT_RETRY_MAX_ATTEMPTS) logger.warn({ session, attempt, waitBudgetMs: PRE_ENTER_WAIT_BUDGET_MS }, 'sendPromptToSession: pre-Enter wait budget spent; no further follow-ups')
      logger.warn({ session, attempt }, 'sendPromptToSession: prompt still parked after retries')
      break
    }
    if (action === 'clear-and-resend') {
      // A placeholder is detected in the pane. discardPlaceholderBuffer presses
      // Ctrl-C only when it is confirmed in the input box; then the chunk
      // stream is replayed. The loop re-samples on the next iteration and will
      // keep recovering (or give up at the budget) if the resend itself parks.
      logger.info({ session, attempt }, 'sendPromptToSession: paste placeholder detected; clearing and re-sending')
      const discard = await discardPlaceholderBuffer(session, host)
      if (discard.outcome === 'refused') {
        // Card 71263d15 (a3): nothing was pressed, so nothing is re-sent either: typing the
        // payload again into a box nobody confirmed would duplicate it. Stop like 'give-up'.
        logger.warn({ session, attempt }, 'sendPromptToSession: paste placeholder seen outside the input box; not cleared, not re-sent')
        break
      }
      if (discard.outcome === 'failed') {
        logger.warn({ session, attempt }, 'sendPromptToSession: failed to clear paste placeholder before resend')
      }
      let resent: 'sent' | 'aborted-guard-typed'
      try {
        resent = await sendChunks()
      } catch (err) {
        // Card 71263d15 (a1): the pane can be gone by now ("can't find pane" in all three
        // measured replay failures, 2026-10-06..10-08). Returning 'sent' made the router log
        // the row delivered and lose it; the throw takes the caller's existing error branch
        // instead (the router keeps the row pending, retries, and fails it loudly at the limit).
        logger.warn({ err, session, attempt, lastScreen: paneTail(discard.lastPane) }, 'Clear-and-resend chunk replay failed')
        throw err
      }
      // #2143: the box was cleared and the resend was typed but not submitted.
      if (resent === 'aborted-guard-typed') return 'aborted-guard-typed'
      continue
    }
    // action === 'retry-enter'
    try {
      runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), 'Enter'], { timeout: 5000 })
    } catch (err) {
      logger.warn({ err, session, attempt }, 'Retry-Enter send failed')
      break
    }
  }
    return 'sent'
  }

  const guardedEmit = async (): Promise<'sent' | 'aborted-guard' | 'aborted-guard-typed'> => {
    // Card 71263d15 (C): the caller's last look at the pane, taken INSIDE the lane right
    // before the first keystroke. The router's STOP path passes one: a STOP skips the idle
    // wait, so between its pane check and this point a running turn can open a permission
    // prompt, and text + Enter typed into that prompt answers it (measured live on Claude
    // Code 2.1.294: the pending command ran and the text was lost). A non-null answer sends
    // NOTHING -- no text, no Escape (an Escape would deny the pending call) -- and returns
    // 'aborted-guard' so the caller keeps its row.
    const reason = emitGuardRefusal()
    if (reason) {
      logger.warn({ session, reason }, 'sendPromptToSession: emit guard refused the pane; no keystrokes sent')
      return 'aborted-guard'
    }
    return emitToPane()
  }

  // 'held': the caller already owns this pane's lane (e.g. the stuck-input
  // recovery clears + re-injects as ONE recover-mode critical section). Re-
  // acquiring the same lane here would deadlock against ourselves, so emit
  // directly.
  if (lockMode === 'held') {
    return guardedEmit()
  }

  const lockResult = await withSessionSendLock(session, host, lockMode, guardedEmit)
  if (lockResult.ran && (lockResult.value === 'aborted-guard' || lockResult.value === 'aborted-guard-typed')) return lockResult.value
  if (!lockResult.ran) {
    // recover mode + lane busy: a delivery is mid-flight into this pane. Do NOT
    // race it (we would clear or submit the wrong buffer). Skip this round and
    // say so out loud -- a skip nobody logs is not a skip.
    logger.info({ session }, 'sendPromptToSession: pane delivery in progress; recover-mode send skipped this round')
    return 'skipped-locked'
  }
  if (lockResult.failedOpen) {
    // Fail-open: the wait budget elapsed against a stuck holder and we wrote
    // without the lock. Delivery still happened; log loudly so a wedged holder
    // is visible rather than silently degrading into re-interleaving.
    logger.warn({ session }, 'sendPromptToSession: delivery lock wait budget elapsed; sent WITHOUT the per-pane lock (fail-open) -- a holder may be wedged')
  }
  return 'sent'
}

// How long to wait between the two capture samples when the first one
// looks idle. The Claude Code UI renders the "idle footer without `esc
// to interrupt`" line for ~1 frame after a turn submits before the
// spinner lands; a quarter-second settle window is well past that.
const PANE_READY_CONFIRM_DELAY_MS = 250

// Send a bare Enter to a session. Used by the stuck-input watcher to
// re-submit a prompt whose trailing Enter was swallowed on the channel-
// notification path (where the plugin, not sendPromptToSession, delivered
// the text, so the post-send retry budget never ran). Best-effort: a
// tmux failure is logged and swallowed so the watcher loop keeps going.
export function sendEnterToSession(session: string, host: string | null = null): boolean {
  try {
    runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), 'Enter'], { timeout: 5000 })
    return true
  } catch (err) {
    logger.warn({ err, session }, 'sendEnterToSession: failed to send recovery Enter')
    return false
  }
}

// Capture a pane snapshot with an execSync timeout. Null on any error so
// the caller can treat "capture failed" as "not ready".
// Resolve once two consecutive captures `pollMs` apart are identical (true), or
// after `maxMs` of continuous change (false; the caller proceeds anyway, as it
// did before this wait existed). A null capture never counts as settled.
// Capture, sleep and clock are injectable so the loop is unit-tested without
// tmux or real time.
export async function waitForPaneSettle(
  capture: () => string | null,
  opts: { pollMs?: number; maxMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<boolean> {
  const pollMs = opts.pollMs ?? 250
  const maxMs = opts.maxMs ?? PANE_SETTLE_MAX_MS
  const sleep = opts.sleep ?? delay
  const now = opts.now ?? Date.now
  const deadline = now() + maxMs
  let prev = capture()
  while (now() < deadline) {
    await sleep(pollMs)
    const cur = capture()
    if (cur != null && cur === prev) return true
    prev = cur
  }
  return false
}

// Upper bound for waitForTypedEcho. The measured stalls (a sub-agent whose
// TUI stopped reading input mid-prompt) lasted 18.5 s and 24.9 s; past this
// the Enter goes out as it did before.
export const TYPED_ECHO_MAX_MS = 30_000
// #2144: the budget for ALL echo and settle waits of one sendPromptToSession call, the first
// send and every clear-and-resend together. The first send's full bounds fit in it.
export const PRE_ENTER_WAIT_BUDGET_MS = TYPED_ECHO_MAX_MS + PANE_SETTLE_MAX_MS

// Resolve true as soon as typedTailEchoed() sees the end of `typed` in a
// capture, false after `maxMs` without it. Capture, sleep and clock are
// injectable, like waitForPaneSettle, so the loop is tested without tmux.
export async function waitForTypedEcho(
  capture: () => string | null,
  typed: string,
  opts: { pollMs?: number; maxMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<boolean> {
  const pollMs = opts.pollMs ?? 250
  const maxMs = opts.maxMs ?? TYPED_ECHO_MAX_MS
  const sleep = opts.sleep ?? delay
  const now = opts.now ?? Date.now
  const deadline = now() + maxMs
  for (;;) {
    if (typedTailEchoed(capture(), typed)) return true
    if (now() >= deadline) return false
    await sleep(pollMs)
  }
}

export function capturePane(session: string, host: string | null = null): string | null {
  try {
    // Capture WITH colour, strip a trailing /rename session-title banner, then
    // remove all remaining ANSI. For a pane without a banner this is byte-for-byte
    // the old `capture-pane -p` output; when a pathological rename-banner is pinned
    // to the bottom it is removed so the live footer/spinner classifies normally
    // (a banner otherwise pins detectPaneState 'unknown', blocking scheduler +
    // inter-agent delivery). See stripSessionTitleBanner.
    return stripAllAnsi(stripSessionTitleBanner(captureTmux(host, ['capture-pane', '-t', exactTmuxTarget(session), '-e', '-p'])))
  } catch {
    return null
  }
}

/** Same contract as capturePane, without blocking the event loop; the sync twin stays for synchronous callers (withTmuxBatch accepts only synchronous functions). */
export async function capturePaneAsync(session: string, host: string | null = null): Promise<string | null> {
  try {
    return stripAllAnsi(stripSessionTitleBanner(await captureTmuxAsync(host, ['capture-pane', '-t', exactTmuxTarget(session), '-e', '-p'])))
  } catch {
    return null
  }
}

/**
 * REMOTESAWTURN1022: newest transcript write of a remote agent, as a local-clock
 * epoch ms, read over the existing ssh path. The local clock is taken before the
 * ssh call (see parseRemoteTranscriptMtime for why that keeps the estimate
 * conservative). One bounded call; any failure (host unreachable, timeout, no
 * transcript, garbage output) returns null and never throws, so the caller treats it
 * as "no evidence", never as a turn.
 */
export function readRemoteTranscriptMtime(
  host: string,
  workdir: string,
  deps: {
    exec?: (file: string, args: string[], timeoutMs: number) => string
    now?: () => number
  } = {},
): number | null {
  const now = deps.now ?? Date.now
  const exec = deps.exec ?? ((file: string, args: string[], timeoutMs: number): string =>
    execFileSync(file, args, { timeout: timeoutMs, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }))
  try {
    const localBeforeMs = now()
    const inv = buildSshExec(host, buildRemoteTranscriptMtimeCommand(workdir))
    return parseRemoteTranscriptMtime(exec(inv.file, inv.args, 3000), localBeforeMs)
  } catch {
    return null
  }
}

/**
 * Foreground command of a session's first pane (`claude.exe` on a healthy agent,
 * the shell name once the CLI has exited). Feeds classifyPaneLiveness so the
 * dashboard can tell a dead session from an idle one -- `tmux list-sessions`
 * cannot, it lists the leftover shell exactly like a live agent.
 *
 * Returns null on any failure: an unreadable pane must degrade to "unknown",
 * never to a false death sentence.
 */
export function paneCurrentCommand(session: string, host: string | null = null): string | null {
  // Only a target that exactTmuxTarget turns into `=<session>:` is batched (a bare session name, or
  // that exact form): a target that names a window or pane asks about that window, which the
  // session-wide list cannot answer the same way. `=<session>` without the colon is a window target
  // too -- tmux resolves it to a window of that name in the current session if one exists.
  const bare = session.replace(/^=/, '').replace(/:$/, '')
  if (host === null && tmuxBatch !== null && !bare.includes(':') && exactTmuxTarget(session) === `=${bare}:`) {
    const probeArgs = ['list-panes', '-t', exactTmuxTarget(session), '-F', '#{pane_current_command}']
    const { runAsUser } = resolveTarget(null, probeArgs)
    const target: TmuxTarget = { host: null, runAsUser: runAsUser ?? null }
    const allArgs = ['list-panes', '-a', '-F', '#{session_name}\t#{window_active}\t#{pane_current_command}']
    const inv = tmuxInvocationFor(allArgs, target)
    const key = 'panes:' + JSON.stringify([inv.file, inv.args])
    let entry = tmuxBatch.get(key)
    if (!entry) {
      try {
        entry = { out: captureTmux(target, allArgs) }
      } catch (e) {
        entry = { err: e }
      }
      tmuxBatch.set(key, entry)
    }
    if ('err' in entry) return null
    for (const line of (entry.out ?? '').split('\n')) {
      const [name, active, ...rest] = line.split('\t')
      const command = rest.join('\t').trim()
      if (name === bare && active === '1' && command.length > 0) return command
    }
    return null
  }
  try {
    const out = captureTmux(host, ['list-panes', '-t', exactTmuxTarget(session), '-F', '#{pane_current_command}'])
    const first = out.split('\n').map(line => line.trim()).find(line => line.length > 0)
    return first ?? null
  } catch {
    return null
  }
}

// capturePane plus the last `historyLines` of scrollback. For readers that need
// something the dialog has pushed off the screen -- a permission card's header
// sits above its diff (permission-prompt-alert.ts). NOT for state detection:
// the detectors are written for the visible pane, and scrollback would feed
// them footers and spinners that are no longer live.
export function capturePaneWithHistory(session: string, historyLines = 500, host: string | null = null): string | null {
  try {
    return stripAllAnsi(stripSessionTitleBanner(captureTmux(host, ['capture-pane', '-t', exactTmuxTarget(session), '-e', '-p', '-S', `-${historyLines}`])))
  } catch {
    return null
  }
}

// Capture a pane for STUCK-INPUT detection, with the editor's dim "ghost
// suggestion" autocomplete removed. Captures WITH colour (`-e`) and strips the
// SGR-2 (dim) ghost + all ANSI, so a hint shown in an empty input box is never
// mistaken for a genuinely parked input. Every auto-submitting recovery path
// (channel-monitor recoverStuckInputForSession, stuck-input-watcher
// bareEnterRecovery) MUST read the pane through THIS, not plain capturePane --
// otherwise the dim ghost reads as real text and gets re-typed + Enter-
// submitted (phantom prompt-injection, 2026-06-26). Returns null on capture
// failure (treated as "nothing parked"), matching capturePane's contract.
export function captureParkedInputView(session: string, host: string | null = null): string | null {
  try {
    return stripGhostSuggestion(captureTmux(host, ['capture-pane', '-t', exactTmuxTarget(session), '-e', '-p']))
  } catch {
    return null
  }
}

/** Same contract as captureParkedInputView, without blocking the event loop; the sync twin stays for synchronous callers (withTmuxBatch accepts only synchronous functions). */
export async function captureParkedInputViewAsync(session: string, host: string | null = null): Promise<string | null> {
  try {
    return stripGhostSuggestion(await captureTmuxAsync(host, ['capture-pane', '-t', exactTmuxTarget(session), '-e', '-p']))
  } catch {
    return null
  }
}

// Check if a Claude Code tmux session is ready to accept a new prompt.
//
// The detection has two layers, both needed to close the frame-level
// false-positive that let PR1+PR2's smoke test fire a prompt into a pane
// that was actually mid-thinking:
//
//   1. detectPaneState() looks for a set of turn-scoped busy signals
//      (spinner glyph labels paired with the runtime tail, token-count
//      pattern, and the footer's `esc to interrupt` marker) so even the
//      single frame where the footer lacks `· esc to interrupt` is
//      classified busy by the spinner that is already rendered above
//      the input box.
//
//   2. Double-sample confirmation: if the first capture looks idle, we
//      sleep 250ms and re-capture. Only agreement from both samples
//      returns true. Cost on the ready path: ~250ms sleep plus a second
//      tmux capture-pane round-trip (typically tens of ms). Busy pass
//      through layer 1 and return immediately without the delay.
//
// A saturated pane ("100% context used") is refused up front: it can present
// as perfectly idle, so without this a new prompt would be dispatched into a
// session that cannot act on it. We only log/audit the refusal here; recovery
// is the context-guard runner's saturation net (fresh restart -- see
// src/web/context-guard-runner.ts), so this predicate stays a pure,
// dependency-free readiness check. NOTE the refusal is part of a deadlock by
// design: Claude Code's auto-compact only runs when a new turn starts, and
// this refusal is exactly what prevents a new turn -- so a saturated session
// never self-heals and MUST be restarted from outside. The refusal therefore
// applies ONLY while the banner is CREDIBLE -- see the override block below.

// --- Saturation-banner override (context-guard -> dispatch) ----------------
// The refusal above is safe only because the context-guard's saturation net
// restarts the pane we will not prompt, so the two have to agree about what
// "saturated" means. The guard's sweep is the only place that holds BOTH the
// banner and the calibrated transcript measurement; when the measurement
// contradicts an OVERRIDABLE (percentage-shaped) banner it stands the net down
// and calls in here, because from that moment on refusing would silence a
// working agent that nothing is going to restart. Which banners may be
// overruled, and why an error-shaped one never may, is argued once -- on
// saturationBannerCredible() in context-guard.ts.
//
// Deliberately in-process and TTL-bounded: the guard refreshes the entry on
// every sweep, so if the guard stops (webOnly mode, guard disabled, crash,
// dashboard restart) or the session genuinely fills up, the entry lapses within
// ~3 sweeps and this gate returns to refusing. Fail-closed: an empty map (fresh
// dashboard) is exactly today's behaviour.
const saturationOverrideUntil = new Map<string, number>()

/** Called by the context-guard runner when the measurement contradicts the
 *  banner. */
export function noteSaturationBannerUntrusted(session: string, untilMs: number): void {
  saturationOverrideUntil.set(session, untilMs)
}

/** Called by the same runner on every sweep that LOOKED at the pane and found
 *  the banner absent or credible. */
export function clearSaturationBannerOverride(session: string): void {
  saturationOverrideUntil.delete(session)
}

/** May we believe this session's pane saturation banner? Exported so the
 *  fail-closed expiry is testable. */
export function saturationBannerTrusted(session: string): boolean {
  const until = saturationOverrideUntil.get(session)
  if (until === undefined) return true
  if (Date.now() >= until) {
    saturationOverrideUntil.delete(session)
    return true
  }
  return false
}

/** Does this capture refuse dispatch? The one question every injector asks.
 *
 *  The override above is keyed by SESSION, so it cannot know WHICH banner is on
 *  screen -- which is exactly why the hard-error class is settled HERE, on the
 *  capture itself, AHEAD of it. The reachable sequence this closes: a mis-tagged
 *  agent's percentage banner is found not credible and an override entry is
 *  written; the SAME agent later wedges for real and the CLI paints "Context
 *  limit reached"; without this arm the still-valid entry would hold the gate
 *  open and we would inject into a pane that cannot act -- one sweep at best,
 *  the whole TTL at worst. Only a percentage claim is ever overridable; see
 *  saturationBannerCredible() in context-guard.ts. */
export function saturationRefusesDispatch(capture: string, session: string): boolean {
  if (!paneShowsContextSaturation(capture)) return false
  if (paneShowsContextSaturationHardError(capture)) return true
  return saturationBannerTrusted(session)
}

export async function isSessionReadyForPrompt(
  session: string,
  host: string | null = null,
  // A caller that polls the same session every few seconds (the reconcile's
  // readiness gap) asks for 'debug' so a saturated session does not write a
  // warn line per poll. Every other caller keeps 'warn'.
  opts: { saturationLog?: 'warn' | 'debug' } = {},
): Promise<boolean> {
  const saturationLog = opts.saturationLog ?? 'warn'
  // Dim-ghost tolerant idle read: CC >=2.1.202 paints a dim placeholder into
  // the empty input box, which a plain capture reads as parked text. Only when
  // the plain view says 'typing' do we pay for the second (-e, dim-stripped)
  // capture to decide whether anything REAL is parked (see
  // idleConsideringDimGhost / captureParkedInputView).
  const idleOrGhost = async (plain: string): Promise<boolean> =>
    idleConsideringDimGhost(plain, detectPaneState(plain) === 'typing' ? await captureParkedInputViewAsync(session, host) : null)
  const first = await capturePaneAsync(session, host)
  if (first == null) return false
  if (saturationRefusesDispatch(first, session)) {
    logger[saturationLog]({ session }, 'dispatch: refusing prompt — session shows context saturation (100% context)')
    return false
  }
  if (!(await idleOrGhost(first))) return false

  await delay(PANE_READY_CONFIRM_DELAY_MS)

  const second = await capturePaneAsync(session, host)
  if (second == null) return false
  if (saturationRefusesDispatch(second, session)) {
    logger[saturationLog]({ session }, 'dispatch: refusing prompt — session shows context saturation (100% context)')
    return false
  }
  return idleOrGhost(second)
}

// How long to wait between the two parked-input captures when deciding whether
// the input box is STUCK (stale) vs being actively typed. Identical parked text
// across this gap means nobody is typing -> it is a stranded artifact.
const PARKED_STABLE_CONFIRM_MS = 2000
// Settle after a batch of clearing keystrokes so the next capture reflects the
// emptied box.
const PARKED_CLEAR_SETTLE_MS = 300
// How often to re-capture while working through parkedClearSequence(): often
// enough that a box which empties early stops right away, rarely enough that the
// settle delay is not paid per keystroke.
const PARKED_CLEAR_RECHECK_EVERY = 8
// A parked input that resists clearing must NOT be retried on every router tick:
// each attempt awaits ~PARKED_STABLE_CONFIRM_MS on the settle
// delay, so a permanently-stuck box would otherwise starve the loop, stall the HTTP server
// (health probes read 000) and drive the watchdog into a dashboard restart loop.
// Retry the SAME stuck text at most once per this window, per session.
const UNWEDGE_COOLDOWN_MS = 30_000
// Escalate to the operator (NOTIFY only -- a Telegram message, never a
// keystroke) once per stuck episode after this many consecutive confirmed-stuck
// detections (~one per UNWEDGE_COOLDOWN_MS). The main agent escalates sooner
// because its box is NEVER auto-cleared (the parked line may be a real reply),
// so escalation is the only recovery; a sub-agent escalates only after the
// auto-clear has genuinely failed several times.
const SUBAGENT_PARKED_ESCALATE_AFTER = 6  // ~3min for a sub-agent whose auto-clear keeps failing
// MAINBOXPARK816: two-stage escalation for the (never-cleared) main box. Each
// fails increment costs one UNWEDGE_COOLDOWN_MS round, so 6 = ~3 min visible to
// the heartbeat, 12 = ~6 min -> the owner's phone as the FINAL stage (double
// the first threshold, per the spec).
export const MAIN_PARKED_HEARTBEAT_AFTER = 6
export const MAIN_PARKED_OWNER_AFTER = 12
// One more stage past the owner notification (~6 min at UNWEDGE_COOLDOWN_MS),
// so the operator has had a full stage with the manual fix in hand before the
// box is rescued and cleared for them. GH #890.
export const MAIN_PARKED_RESCUE_AFTER = 24

// Where a rescued parked line is written before the box is cleared.
export const PARKED_RESCUE_DIR = join(STORE_DIR, 'parked-input')

// The rescued text is whatever the owner had typed. It is not a secret by
// design, but it is private by accident, and the rest of store/ already treats
// per-install state that way: .dashboard-token, claudeclaw.db and
// .claude-oauth-token are all 0600 (measured). Matching that is not about
// today's threat model -- we run as one OS user and we know it -- it is that a
// file sitting at 0644 next to three at 0600 later reads as a deliberate
// exception, and nobody remembers that it was not.
const RESCUE_FILE_MODE = 0o600
const RESCUE_DIR_MODE = 0o700

// How many rescues to keep. Every rescue is a new file and nothing removed them,
// so the directory only grew. This is a rare event, so a scheduled sweep would
// be machinery for a handful of files a year; pruning at write time costs one
// readdir on an event that already does disk I/O, and cannot drift out of sync
// with the writer because it IS the writer.
const RESCUE_KEEP_FILES = 50
const RESCUE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

/**
 * Drop rescues that are older than RESCUE_MAX_AGE_MS, and any beyond the newest
 * RESCUE_KEEP_FILES. Best effort by design: a failure to prune must never stop
 * a rescue from being written, because the rescue is what protects the text.
 */
function pruneRescueDir(nowMs: number): void {
  try {
    const entries = readdirSync(PARKED_RESCUE_DIR)
      .filter((f) => f.endsWith('.txt'))
      .map((f) => {
        const full = join(PARKED_RESCUE_DIR, f)
        return { full, mtimeMs: statSync(full).mtimeMs }
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
    for (const [i, e] of entries.entries()) {
      if (i >= RESCUE_KEEP_FILES || nowMs - e.mtimeMs > RESCUE_MAX_AGE_MS) {
        rmSync(e.full, { force: true })
      }
    }
  } catch { /* pruning is best effort: never block a rescue */ }
}

/**
 * Write the parked text to disk and READ IT BACK before reporting success.
 *
 * The read-back is the whole point, not diligence theatre. Clearing an input box
 * destroys the only copy of whatever was in it; a save whose success nobody
 * checked is indistinguishable from no save at all, and it would turn this
 * function into a delete with extra steps. Returns the path only when the file
 * exists and its content matches what we meant to store; on any failure the
 * caller must leave the box alone.
 *
 * The saved text is a SCRAPE of the VISIBLE box, and that limit is written into
 * the file itself: an overfull box drops its head rows in the TUI, so the rescue
 * can be a tail fragment. Better a labelled fragment on disk than a silent
 * total loss, but the label has to travel with it or the next reader will treat
 * a fragment as the whole message.
 */
export function rescueParkedInput(
  session: string,
  text: string,
  nowMs: number = Date.now(),
): string | null {
  try {
    mkdirSync(PARKED_RESCUE_DIR, { recursive: true, mode: RESCUE_DIR_MODE })
    // mkdirSync's mode only applies when it CREATES the directory. An install
    // that already ran the first version of this rescue has the directory at
    // the default 0755, and would silently keep it. Tighten it explicitly.
    try { chmodSync(PARKED_RESCUE_DIR, RESCUE_DIR_MODE) } catch { /* best effort */ }
    const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, '-')
    const safeSession = session.replace(/[^A-Za-z0-9._-]/g, '_')
    const path = join(PARKED_RESCUE_DIR, `${safeSession}-${stamp}.txt`)
    const body =
      `# Parked input rescued before the box was cleared\n` +
      `# session: ${session}\n` +
      `# saved:   ${new Date(nowMs).toISOString()}\n` +
      `# NOTE: this is a scrape of the VISIBLE input box. An overfull box drops\n` +
      `#       its head rows in the TUI, so this may be the tail of a longer line.\n` +
      `\n${text}\n`
    writeFileSync(path, body, { encoding: 'utf-8', mode: RESCUE_FILE_MODE })
    // Read back: the file has to exist AND hold what we wrote. A partial write,
    // a full disk or a read-only store all land here rather than in a clear.
    const readBack = readFileSync(path, 'utf-8')
    if (!readBack.includes(text)) {
      logger.error({ session, path }, 'parked-input rescue: read-back did not match, refusing to clear the box')
      return null
    }
    // Only after the rescue is safely on disk: a prune that threw would
    // otherwise take the rescue down with it.
    pruneRescueDir(nowMs)
    return path
  } catch (err) {
    logger.error({ session, err }, 'parked-input rescue: save failed, refusing to clear the box')
    return null
  }
}

// Pure decision, exported for tests: which escalation stage applies. 'owner'
// fires once per episode (ownerNotified latches via the record's escalated
// flag); afterwards the state stays 'heartbeat'-visible until the box clears.
export function decideMainParkedEscalation(
  fails: number,
  ownerNotified: boolean,
): 'none' | 'heartbeat' | 'owner' | 'rescue-and-clear' {
  // GH #890: past the owner-notify stage the box has held the SAME text for
  // roughly MAIN_PARKED_RESCUE_AFTER cooldown rounds, and every scheduled task
  // in the meantime has been deferred -- the reporter's symptom, and measured
  // again on 2026-09-09 as 22 skipped tasks in one hour. Leaving it parked is
  // not neutral: it is a silent, open-ended stall of the whole scheduler.
  //
  // Clearing it is only acceptable because the text is rescued to disk and the
  // save is read back FIRST (rescueParkedInput). That is what separates this
  // from the move rejected in GH #717: submitting an operator's half-typed line
  // is irreversible, clearing a line whose verified copy sits in store/ is not.
  //
  // The threshold sits AFTER the owner notification on purpose. The operator has
  // already been told, with the manual fix, and has had a full stage to act. A
  // human composing a message for two minutes is never in this branch.
  if (fails >= MAIN_PARKED_RESCUE_AFTER) return 'rescue-and-clear'
  if (fails >= MAIN_PARKED_OWNER_AFTER && !ownerNotified) return 'owner'
  if (fails >= MAIN_PARKED_HEARTBEAT_AFTER) return 'heartbeat'
  return 'none'
}

// The MAIN_PARKED owner page. With the feedback-draft card on the same frame the
// parked line may be the dismisser's own "0" that the card ignored: the
// feedback-hold page carries that hint, but a box that reads 'typing' is handed
// here instead, so the hint has to travel on this page. Pure, exported for tests.
export function mainParkedOwnerAlert(
  session: string,
  minutes: number,
  parked: string,
  redirected: boolean,
  feedbackCardUp: boolean,
): string {
  const preview = parked.slice(0, 80).replace(/[<>&]/g, ' ')
  return (
    `🚨 A fő ágens (${session}) input-mezőjében ~${minutes} perce áll egy parkolt sor, ` +
    `és emiatt a csatorna nem dolgoz fel bejövő üzenetet. KÉZI FELOLDÁS (pár másodperc): ` +
    `tmux attach -t ${session}, majd Ctrl-C és utána Ctrl-U (a sor törlése), végül kilépés: Ctrl-B d.` +
    (feedbackCardUp
      ? ` A pane-en a Claude Code visszajelzés-vázlat kártyája is áll: ha a parkolt sor csak egy 0, ` +
        `lehet, hogy a kártya bezárásának maradéka. Ctrl-U után a prompt üres, ` +
        `és a kártyát a következő kör bezárja (kézzel: 0, a "Turn off Claude-drafted feedback?" kérdésre Esc).`
      : '') +
    // No conversation content in an alert that goes to a non-owner chat.
    (redirected ? '' : ` A parkolt sor eleje: "${preview}"`)
  )
}

// MAINBOXPARK816 stage-1 surface: the heartbeat round (same process) reads this
// and puts the fact into its prompt -- deliberately NOT the inter-agent queue,
// because a message queued to the main agent would strand behind the very
// parked text it reports. Returns null when there is no FRESH parked episode
// (last attempt older than two cooldown windows = the box cleared or the
// router stopped observing it).
export function getMainParkedState(nowMs: number = Date.now()):
  | { preview: string; fails: number; approxMinutes: number }
  | null {
  const rec = unwedgeAttempts.get('local:' + MAIN_CHANNELS_SESSION)
  if (!rec || rec.fails < MAIN_PARKED_HEARTBEAT_AFTER) return null
  if (nowMs - rec.last > 2 * UNWEDGE_COOLDOWN_MS + PARKED_STABLE_CONFIRM_MS) return null
  return {
    preview: rec.sig.slice(0, 80),
    fails: rec.fails,
    approxMinutes: Math.round((rec.fails * UNWEDGE_COOLDOWN_MS) / 60000),
  }
}
// Per-session record of the last un-wedge attempt: when, on what text, how many
// consecutive attempts failed to empty the box, and whether we already notified
// the operator for this exact stuck text (one-shot; resets when sig/clears).
const unwedgeAttempts = new Map<string, { last: number; sig: string; fails: number; escalated: boolean }>()

// Un-wedge a session whose input box holds STALE parked text: a non-submitted
// line (e.g. a weak local model that typed its heartbeat reply into the box
// instead of ending the turn). Parked text makes isSessionReadyForPrompt()
// false forever, so every inbound message strands as pending and the channel
// goes silent with no recovery. Acts ONLY when the pane is 'typing' (idle WITH
// parked text -- never 'busy'/processing) AND the text is unchanged across a
// short settle, so input a human or agent is actively typing is never clobbered.
// Returns true if it cleared something (caller should retry delivery next tick).
//
// PANEWRITERS910: the settle-confirm and the clearing keystrokes run under the
// per-pane send lane, fail-closed. The callers (message-router janitor and the
// schedule-runner's two janitor sites) tick on independent timers, so without
// the lane the Ctrl-U/C-k sequence could fire into a pane holding a delivery's
// half-typed message -- a chunked send pausing past the 2s stability window
// reads exactly like a stale parked line (same defect class as IDENTLANE910).
// A busy lane returns false: if a delivery owns the pane, the "parked" text is
// in-transit, not stale. lockMode 'held' is for the ONE caller already inside
// the lane (schedule-runner's reinject path, which runs in its delivery's
// withSessionSendLock span) -- acquiring again there would self-deadlock into
// a false skip.
export async function clearStaleParkedInput(
  session: string,
  host: string | null = null,
  opts: { lockMode?: 'acquire' | 'held' } = {},
): Promise<boolean> {
  const a = await capturePaneAsync(session, host)
  if (a == null || detectPaneState(a) !== 'typing') return false
  // DIM-GUARD (2026-06-30, Szabi insight): extract the parked TEXT from the
  // dim-stripped (-e) view. Ghost/phantom frames -- stale captures, placeholder
  // hints, a persona fragment left by a send-keys delivery (the "Koszi a halakat."
  // false-positive) -- render DIM (SGR-2 faint) and are stripped by
  // captureParkedInputView, so they read as NO parked text and are never treated
  // as a wedge (no clear, no escalate). Only a REAL typed line (normal intensity)
  // survives the strip. Falls back to the plain capture only if the -e capture
  // fails (rare), preserving prior behaviour in that edge case.
  const parked = parkedInputText((await captureParkedInputViewAsync(session, host)) ?? a)
  if (!parked) return false

  // Cooldown guard FIRST, before any blocking sleep: if the same parked text was
  // attempted within the cooldown window, bail in microseconds. This is what
  // keeps a stubborn box from starving the event loop on every router tick --
  // the root cause of the dashboard crash-loop (constant ~2s blocking sleeps ->
  // HTTP 000 -> watchdog restart -> re-wedge on the same persisted input).
  const key = (host ?? 'local') + ':' + session
  const nowMs = Date.now()
  const prev = unwedgeAttempts.get(key)
  if (prev && prev.sig === parked && nowMs - prev.last < UNWEDGE_COOLDOWN_MS) return false

  if ((opts.lockMode ?? 'acquire') === 'held') {
    return clearStaleParkedInputInLane(session, host, a, parked, key, nowMs, prev)
  }
  const releaseLane = tryAcquireSessionSendLane(session, host)
  if (!releaseLane) {
    logger.info({ session }, 'stale-parked-input janitor skipped -- a delivery holds this pane send lane (the box likely holds in-transit text, not a wedge)')
    return false
  }
  try {
    return await clearStaleParkedInputInLane(session, host, a, parked, key, nowMs, prev)
  } finally {
    releaseLane()
  }
}

// The lane-holding tail of clearStaleParkedInput: stability confirm, main-agent
// escalation bookkeeping, and the clearing keystrokes. Split out so the lane
// release lives in ONE finally regardless of which of the many exits runs.
async function clearStaleParkedInputInLane(
  session: string,
  host: string | null,
  a: string,
  parked: string,
  key: string,
  nowMs: number,
  prev: { last: number; sig: string; fails: number; escalated: boolean } | undefined,
): Promise<boolean> {
  await delay(PARKED_STABLE_CONFIRM_MS)
  const b = await capturePaneAsync(session, host)
  // Changed (someone is typing) or already cleared -> leave it alone, and do not
  // record an attempt (this was never a stuck box). Compare on the SAME dim-
  // stripped view as the initial extraction so a dim ghost can't flip the result.
  if (b == null || detectPaneState(b) !== 'typing' || parkedInputText((await captureParkedInputViewAsync(session, host)) ?? b) !== parked) return false

  // The main agent's input box is NEVER auto-cleared (a parked line could be a
  // real reply -- the 2026-06-30 "Balogh" near-miss). That stays absolute.
  //
  // MAINBOXPARK816 (2026-08-16): the total MUTE is gone, because its premise
  // aged out. The 2026-06-30 mute existed for dim ghost-frame noise -- but the
  // dim-guard above now strips ghosts BEFORE this branch, so a line that gets
  // here is normal-intensity, 2s-stable, REAL text. And a parked main box is
  // exactly the state that silences the channel UNSUPERVISED: every sub-agent
  // gets an auto-heal for this, only the main agent got silence. Two-stage
  // escalation, never a keystroke:
  //   stage 1 (fails >= MAIN_PARKED_HEARTBEAT_AFTER, ~3 min): WARN log + the
  //     state is exposed via getMainParkedState() so the heartbeat round's
  //     prompt carries it (same process; NOT the inter-agent queue -- an alert
  //     queued to the main agent would strand BEHIND the very text it reports).
  //   stage 2 (fails >= MAIN_PARKED_OWNER_AFTER, ~6 min, one-shot/episode):
  //     notifyChannel direct to the owner (pure HTTP, does not touch the box)
  //     with the CONCRETE manual fix -- a message actionable in seconds, not
  //     "something is wrong".
  if (session === MAIN_CHANNELS_SESSION) {
    const fails = (prev && prev.sig === parked ? prev.fails : 0) + 1
    let escalated = !!(prev && prev.sig === parked && prev.escalated)
    const stage = decideMainParkedEscalation(fails, escalated)
    if (stage === 'owner') {
      notifyChannel(
        mainParkedOwnerAlert(session, Math.round((fails * UNWEDGE_COOLDOWN_MS) / 60000), parked, alertIsRedirected(), detectsFeedbackDraftModal(b)),
      ).catch(() => { /* notify is best-effort */ })
      escalated = true
      logger.warn({ session, parked: parked.slice(0, 60), fails }, 'message-router: main-agent parked input -- owner notified with manual fix (box untouched)')
    } else if (stage === 'heartbeat') {
      logger.warn({ session, parked: parked.slice(0, 60), fails }, 'message-router: main-agent parked input -- persisting; visible to the heartbeat round (box untouched)')
    } else if (stage !== 'rescue-and-clear') {
      logger.debug({ session, parked: parked.slice(0, 60), fails }, 'message-router: main-agent parked input -- left untouched')
    }

    // GH #890: the box has held the same text past the owner-notify stage and
    // is stalling every scheduled task behind it. Rescue the line to disk, and
    // clear ONLY if that save read back intact. If the save fails we keep the
    // old behaviour exactly -- untouched box, escalation record, no keystroke.
    if (stage === 'rescue-and-clear') {
      const rescuedPath = rescueParkedInput(session, parked, nowMs)
      if (rescuedPath == null) {
        logger.warn(
          { session, parked: parked.slice(0, 60), fails },
          'message-router: main-agent parked input -- rescue save failed, box left untouched (a clear without a verified copy is a delete)',
        )
        unwedgeAttempts.set(key, { last: nowMs, sig: parked, fails, escalated })
        return false
      }
      notifyChannel(
        `🧹 A fő ágens (${session}) input-mezőjében ~${Math.round((fails * UNWEDGE_COOLDOWN_MS) / 60000)} perce állt egy parkolt sor, ` +
        `és emiatt minden ütemezett feladat várakozott. A sort KIMENTETTÜK, és a mezőt kitisztítottuk, ` +
        `hogy a csatorna újra dolgozzon. A szöveg itt van: ${rescuedPath}`,
      ).catch(() => { /* notify is best-effort */ })
      logger.warn(
        { session, parked: parked.slice(0, 60), fails, rescuedPath },
        'message-router: main-agent parked input rescued to disk, clearing the box',
      )
      // Fall through to the shared clear sequence below.
    } else {
      unwedgeAttempts.set(key, { last: nowMs, sig: parked, fails, escalated })
      return false
    }
  }

  // Forward deletion, budgeted by the visible row count -- see the rationale and
  // the 2026-08-01 measurement above parkedClearSequence(). The cursor sits at
  // offset 0 of the buffer, so the previous Ctrl-U rounds were no-ops and the
  // single C-a + C-k escalation could only ever strip ONE line off a multi-line
  // box. Re-check every few keystrokes so a box that empties early stops
  // immediately instead of spending the whole budget.
  const sequence = parkedClearSequence(parkedInputRowCount(a))
  for (let i = 0; i < sequence.length; i++) {
    runTmux(host, ['send-keys', '-t', exactTmuxTarget(session), sequence[i]], { timeout: 5000 })
    if (i % PARKED_CLEAR_RECHECK_EVERY === PARKED_CLEAR_RECHECK_EVERY - 1) {
      await delay(PARKED_CLEAR_SETTLE_MS)
      const after = await capturePaneAsync(session, host)
      if (after == null || detectPaneState(after) !== 'typing') break
    }
  }
  await delay(PARKED_CLEAR_SETTLE_MS)

  // Verify the box is ACTUALLY empty before claiming success: only then is the
  // pending message safe to deliver next tick. Otherwise record the failure so
  // the cooldown guard above backs us off instead of hammering every tick.
  const final = await capturePaneAsync(session, host)
  const stillStuck = final != null && detectPaneState(final) === 'typing' && parkedInputText(final) === parked
  if (stillStuck) {
    const fails = (prev && prev.sig === parked ? prev.fails : 0) + 1
    let escalated = !!(prev && prev.sig === parked && prev.escalated)
    // A sub-agent box that resists the Ctrl-U clear this many times is genuinely
    // wedged (not the usual junk heartbeat line the auto-clear handles) -- surface
    // it to the operator ONCE so it cannot stall silently like the 1h main-agent
    // incident did behind a lone WARN.
    if (!escalated && fails >= SUBAGENT_PARKED_ESCALATE_AFTER) {
      const preview = parked.slice(0, 80).replace(/[<>&]/g, ' ')
      notifyChannel(
        `⚠️ Egy sub-agent (${session}) input-mezőjébe beragadt egy parkolt sor, ` +
        `az auto-tisztítás ${fails}x sikertelen, lehet, hogy kézi beavatkozás kell.` +
        (alertIsRedirected() ? '' : ` Részlet: "${preview}"`),
      ).catch(() => { /* notify is best-effort */ })
      escalated = true
      logger.warn({ session, parked: parked.slice(0, 60), fails }, 'message-router: sub-agent parked input resisted clearing -- escalated to operator')
    }
    unwedgeAttempts.set(key, { last: nowMs, sig: parked, fails, escalated })
    logger.warn({ session, parked: parked.slice(0, 60), fails }, 'message-router: parked input resisted clearing, backing off')
    return false
  }
  unwedgeAttempts.set(key, { last: nowMs, sig: parked, fails: 0, escalated: false })
  logger.warn({ session, parked: parked.slice(0, 60) }, 'message-router: cleared stale parked input (channel un-wedge)')
  return true
}

