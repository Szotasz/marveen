import { readPlanTokenStatus, type PlanTokenLaunchStatus } from '../plan-token-launch.js'
import { validateAgentEngine, refuseAgentWritableCodexBinary, preflightCodexHome, syncCodexInstructions, omitDefaultCodexIdentity, codexHomeFor, removeCodexLaunchFile, type AgentEngine } from '../agent-engine.js'
import { parseMcpServers, readAgentEngineConfig, readAgentEngineConfigSafe, readAgentGromzo, validateAgentEngineConfig } from '../agent-config.js'
import { codexChannelSetupRefusal, codexChannelSkipsPluginEnable } from '../codex-channel-setup.js'
import { stopTelegramCodexBridge } from '../telegram-codex-bridge.js'
import { boundaryConfigInput, engineBoundaryReview, readEngineBoundaryStore, recordFromEngineConfig, withoutBoundaryKeys, writeEngineBoundaryRecord } from '../agent-engine-boundary.js'
import { isSingleLineEnvValue } from '../../env.js'
import { existsSync, readFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync, copyFileSync } from 'node:fs'
import { join, extname, dirname, basename } from 'node:path'
import { homedir, platform, tmpdir } from 'node:os'
import type { ServerResponse } from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { logger } from '../../logger.js'
import { beginRestart, endRestart } from '../restart-lock.js'
import { restartOptsFromBody, scheduleMainRestartWake, wantsMainRestartWake } from '../restart-wake.js'
import { isModelProfileId, MODEL_PROFILE_IDS } from '../../model-profiles.js'
import { MAIN_AGENT_ID, currentBotName, PROJECT_ROOT } from '../../config.js'
import { listPendingChannelRequests, updateChannelRequestStatus, getDb, reserveInboxForAgent, acknowledgeInboxForAgent, markMessageFailed, countNewerMessagesFromSameSender,
  getAgentToolActivity, getAgentMessageActivity, getAgentCurrentCards, requeueDeliveredOpenForAgent } from '../../db.js'
import { nicknameFor } from '../team-nicknames.js'
import { deriveAgentStatus, AGENT_STATUS_THRESHOLDS } from '../agent-status.js'
import type { AgentStatusSignals, AgentStatusRow } from '../agent-status.js'
import { classifyAgentMessage, wrapAgentMessageForDelivery } from '../agent-message-wrap.js'
import { ensureFederationClaudeMdSection } from '../federation/onboarding.js'
import { atomicWriteFileSync, writeMcpJsonFile } from '../atomic-write.js'
import { agentIsolatedConfigDir, setCodeModeCaveats, syncCodeModeMarker } from '../code-mode-caveats.js'

import { cachedClaudeCliVersion, measureClaudeCliVersion } from '../claude-cli-version.js'
import { hasLaunchTrace, hasPackageManifestFile, startsWithPackageShell } from '../agent-package/marker.js'
import { OWNER_DISPLAY_NAME_MAX_INPUT, ownerDisplayName, packageDescription, packageSummaryField } from '../agent-package/install.js'
import { readUpdatingTrace } from '../agent-package/update.js'

import { claudeSupportForCli } from '../../claude-cli-support.js'
import { CLAUDE_PICKER_MODELS, humanModelLabel, type NewerModel } from '../claude-models.js'
import { newestForChoice, type LatestModelChoice } from '../latest-model.js'
import { agentNewerModel } from '../agent-newer-model.js'
import { CHANNEL_PLUGIN_IDS } from '../plugin-ids.js'
import { getSecret, setSecret, deleteSecret, listSecrets } from '../vault.js'
import { codexLoginStatus, startCodexDeviceLogin, cancelCodexDeviceLogin, codexApiKeyLogin, codexLogout } from '../codex-login.js'
import { CODEX_WEB_SEARCH_MACOS_ONLY, CODEX_WEB_SEARCH_MIN, codexBinForLaunch, codexWebSearchOnThisSystem, codexWebSearchSupport } from '../codex-cli.js'
import { codexModelList, installCodexHome } from '../codex-models.js'
import { loadOpenRouterCatalog, fetchAllOpenRouterModels, loadCuratedManual, addCuratedManual, removeCuratedManual } from '../openrouter-models.js'
import { listCustomProviders, loadCustomProvider } from '../custom-providers.js'
import {
  agentDir,
  agentConfigRoot,
  readFileOr,
  extractDescriptionFromClaudeMd,
  findAvatarForAgent,
  AGENTS_BASE_DIR,
  agentLatestModel,
  resolveAgentModelDetailed,
  readModelProfileMap,
  writeAgentModelProfile,
  writeAgentModel,
  readAgentDisplayName,
  writeAgentDisplayName,
  readAgentEnv,
  writeAgentEnv,
  readAgentTagline,
  writeAgentTagline,
  readAgentSecurityProfile,
  writeAgentSecurityProfile,
  listAgentNames,
  isKnownAgent,
  readAgentChannelProvider,
  writeAgentChannelProvider,
  readAgentExtraChannels,
  writeAgentExtraChannels,
  readAgentAuthMode,
  writeAgentAuthMode,
  readAgentClaudePlan,
  writeAgentClaudePlan,
  readAgentMemoryIsolation,
  writeAgentMemoryIsolation,
  readAgentCodeMode,
  writeAgentCodeMode,
  writeAgentSkillOverrides,
  skillOverridesError,
  readAgentClaudeConfigDir,
  readAgentRemoteConfig,
  readAgentRunAsUser,
  readAgentRemoteHost,
  writeAgentRemoteConfig,
  readAgentVoiceConfig,
  writeAgentVoiceConfig,
  KNOWN_VOICE_MODELS,
  readAgentCustomProvider,
  writeAgentCustomProvider,
  type AuthMode,
  readJsonObjectForWrite,
} from '../agent-config.js'
import { readClaudePlans } from '../claude-plans.js'
import {
  readAgentTeam,
  writeAgentTeam,
  sanitizeTeamConfig,
  cleanupTeamReferences,
  reportsToCreatesCycle,
  type TeamConfig,
} from '../agent-team.js'
import {
  readAgentTelegramConfig,
  readAgentDiscordConfig,
  readAgentSlackConfig,
  readAgentGooglechatConfig,
  readAgentTeamsConfig,
  readMarveenTelegramConfig,
  sendAvatarChangeMessage,
  sendWelcomeMessage,
  validateTelegramToken,
  parseTelegramToken,
} from '../telegram.js'
import {
  createInvite,
  listInvites,
  revokeInvite,
  agentChannelDir,
} from '../channel-invites.js'
import { hardRestartMarveenChannels } from '../channel-monitor.js'
import { readFleetAgentModel } from '../fleet-agent-model.js'
import { channelsRestartCommand, isMainChannelsAgent, MAIN_CHANNELS_SESSION, withoutMainAgent } from '../main-agent.js'
import { gateManualRestart, MANUAL_RESTART_FORCE_HINT, wantsForceRestart } from '../manual-restart-gate.js'
import {
  getProvider,
  channelStateDir,
  readChannelToken,
  readChannelEnv,
  teamsSecretExpiry,
  TEAMS_SECRET_EXPIRY_KEY,
  checkTelegramTokenBusy,
  generateSlackAppManifest,
  getSlackAppSetupInstructions,
  type ChannelProviderType,
} from '../../channel-provider.js'
import {
  scaffoldAgentDir,
  writeAgentSettingsFromProfile,
  ensureFleetRosterSection,
  inheritedMcpConfigForNewAgent,
} from '../agent-scaffold.js'

import {
  type StartOpts,
  isAgentRunning,
  agentRunState,
  startAgentProcess,
  stopAgentProcess,
  restartAgentProcess,
  getAgentRunningSince,
  getAgentProcessInfo,
  agentSessionName,
  sendPromptToSession,
  capturePane,
  captureParkedInputView,
  withTmuxBatch,
  prefetchPaneCaptures,
  paneCurrentCommand,
  delay,
  resolveAgentProvider,
  sharedEnvAuthKeysCopiedTo,
  resolveMainAgentConfigDir,
  resolveMainAgentRotatedConfigDir,
  resolveMainAgentRotatedTokenSecretId,
  explicitConfigDirLacksOwnLogin,
  FLEET_OAUTH_TOKEN_PATH,
  readSubAgentAuthAdvice,
  dropAgentConfigLinks,
} from '../agent-process.js'
import { checkMainAuthSwitch, MAIN_AUTH_SWITCH_FIELDS } from '../main-auth-switch.js'
import {
  applyMainRouter, clearMainRouter, EXPERIMENTAL_CONTEXT_CAP, HOSTINGER_ROUTER_DEFAULT_MODEL, HOSTINGER_ROUTER_MODELS,
  routerActive, routerAvailable, routerContextTokens, routerKeyStored, routerModel, routerModelList, routerModelSelectable,
} from '../hostinger-router.js'
import { readMainAuthLaunched } from '../main-auth.js'
import { hostApiKey } from '../auth-key-mode.js'
import { liveProbeAuth } from '../claude-credentials-guard.js'
import { addDesiredAgent, getDesiredAgents, removeDesiredAgent } from '../agent-desired-state.js'
import { RemoteStatusCache } from '../remote-status-cache.js'
import type { AgentRunState } from '../ssh-tmux.js'
import { readActiveModelFromProjectDir, readContextTokensFromProjectDir } from '../active-model.js'
import { detectPermissionMode, detectBackgroundAgents } from '../../pane-state.js'
import { activityState, type ActivityState } from '../pane-liveness.js'
import { checkAgentPutFields, checkConfigPutFields, AGENT_PUT_WRITABLE_FIELDS, agentPutOwnerFields } from '../agent-put-fields.js'
import { checkAgentEnv } from '../agent-env.js'
import { detectReauthNeeded } from '../reauth-detect.js'
import { readAutoRestartConfig, writeAutoRestartConfig } from '../auto-restart-store.js'
import { readContextGuardConfig, mergeContextGuardConfig, previewContextGuardMerge, seedContextGuardForNewAgent } from '../context-guard-store.js'
import { endHandoffRequestOnFreshRestart, getContextGuardStatus } from '../context-guard-runner.js'
import type { AutoRestartConfig } from '../../auto-restart.js'
import type { ContextGuardConfig } from '../../context-guard.js'
// Derived from the DEFAULT config objects, not hand-listed: a field added to
// the interface is added to its default too, so the accepted-key set cannot
// drift away from what normalize*Config() actually reads.
import { DEFAULT_AUTO_RESTART, LEGACY_AUTO_RESTART_FIELDS } from '../../auto-restart.js'
import { DEFAULT_CONTEXT_GUARD, contextGuardTokenRefusals } from '../../context-guard.js'
import { setStoreWriteActor } from '../../store-watcher.js'
import { attemptChannelMcpReconnect } from '../channel-mcp-reconnect.js'
import { getChannelHealth } from '../channel-health-monitor.js'
import {
  loadProfileTemplate,
  resolveProfileTemplate,
  resolveProfilePlaceholders,
} from '../profiles.js'
import { newAgentId, safeJoin, sanitizeAgentName } from '../sanitize.js'
import { AGENT_NAME_RE } from '../../config-registry.js'
import { refuseIfCliCannotLaunch, createAgentFromSpec } from '../agent-create.js'
import { parseMultipart } from '../multipart.js'
import { readBody, readBodyOrRefuse, json, jsonMaybeGzip, serveFile } from '../http-helpers.js'
import { serveContainedFile } from '../safe-file.js'
import { serializeSkillsDir } from '../skills-dir-queue.js'
import {
  exportAgentBundle,
  PackageAgentExportError,
  importAgentBundle,
  exportAllAgentsBundle,
  importAllAgentsBundle,
  peekBundleKind,
  bundleFilename,
  fleetBundleFilename,
} from '../agent-bundle.js'
import type { RouteContext } from './types.js'
import { suggestForAgent, type AgentSignals } from '../model-suggest.js'
import { agentOwnText } from '../agent-own-text.js'
import {
  contextAvgPerCallMap,
  kanbanLoadMap,
  KANBAN_LOAD_SQL,
  deliveredRunsPerDayMap,
  DELIVERED_RUNS_SQL,
  DELIVERED_RUNS_WINDOW_DAYS,
  type KanbanLoadRow,
  type DeliveredRunsRow,
} from '../model-suggest-signals.js'
import { getTokenSummary } from '../token-usage.js'
import { readAgentTranscript, isTranscriptAllowed } from '../agent-transcript.js'
import { configDirFor } from '../main-transcript-root.js'
import { managedSettingsPath } from '../org-managed-settings.js'
import { pushSavedAvatar } from './gromzo.js'
import { kindAllowed, FORBIDDEN_KIND, localKeyAlone, mayActAsOwner, mayActAsOwnerOrFirstRun, refuseOwner, OWNER_SESSION_REQUIRED } from './auth.js'
import { agentOwnTelegramBot } from '../codex-telegram-channel.js'
import { isValidModelId, InvalidModelIdError } from '../../model-id.js'
import { mayActInternally, setAsideDeleted } from '../internal-approvals.js'

const execFileAsync = promisify(execFile)

// The refusal text says what the opt-in removes, so whoever asks for it with the token learns why it is the owner's.
export const CODEX_FULL_ACCESS_OWNER_ONLY = "codexSandbox 'full-access' needs the dashboard login (an owner session). " +
  'It removes the Codex sandbox (the agent can write anywhere the dashboard user can, and has the network), never asks for approval, ' +
  "and passes every inherited MCP server through. Leave codexSandbox out to get the default 'relay' profile."

/** CODEXWEBSEARCH1224: answers 409 when the Codex this agent would start is too old for web search (create and PUT). */
async function refuseOldCodexForWebSearch(res: ServerResponse, codexBinary: string | undefined): Promise<boolean> {
  const { ok, version } = await codexWebSearchSupport(codexBinary ?? codexBinForLaunch())
  if (!ok) json(res, { error: `Web search needs Codex ${CODEX_WEB_SEARCH_MIN} or newer; this agent would start ${version ?? 'an unknown version'}`, code: 'codex_too_old', needed: CODEX_WEB_SEARCH_MIN, version }, 409)
  return !ok
}

// The Slack smoke test runs for up to 60 s: run it off the event loop, and as an
// argv, so the agent name is a plain argument, never part of a shell command
// line. stdin is closed at once, as execSync did.
async function runSlackSmokeTestNow(scriptPath: string, name: string): Promise<{ ok: boolean; output: string }> {
  try {
    const pending = execFileAsync('bash', [scriptPath, name], {
      timeout: 60000,
      encoding: 'utf-8',
      env: { ...process.env, SLACK_SMOKE_TEST_ALLOWED: 'true' },
    })
    pending.child.stdin?.end()
    const { stdout, stderr } = await pending
    // execSync let the script's stderr through to the dashboard's own; keep that
    // for a passing run (a failing run already returns it in `output`).
    if (stderr) process.stderr.write(stderr)
    return { ok: true, output: stdout }
  } catch (err: unknown) {
    const execErr = err as { stdout?: string; stderr?: string }
    return { ok: false, output: (execErr.stdout || '') + (execErr.stderr || '') }
  }
}

// One smoke test at a time, as while the call was synchronous: the script
// passes on ANY new gate.inbound.deliver entry that lands in the agent's
// audit.jsonl after it started, so a run overlapping another could pass on
// the other run's delivery.
let slackSmokeQueue: Promise<unknown> = Promise.resolve()

export function runSlackSmokeTest(scriptPath: string, name: string): Promise<{ ok: boolean; output: string }> {
  const run = slackSmokeQueue.then(() => runSlackSmokeTestNow(scriptPath, name))
  slackSmokeQueue = run.catch(() => {})
  return run
}

// Which credential kinds may read a transcript. NAMED principals only: a
// logged-in human, or a key enrolled to that human's own device. Deliberately
// excludes the shared dashboard 'token' (the fleet credential every sub-agent
// reads) and 'federation' (a peer must never reach a transcript). Kept as a
// named constant next to the route so the decision is greppable, not buried
// in a boolean.
const TRANSCRIPT_CALLER_KINDS = ['session', 'device'] as const

const VALID_PROVIDERS = new Set<ChannelProviderType>(['telegram', 'slack', 'discord', 'googlechat', 'teams'])

export { PERSONALITY_PENDING_SENTINEL } from '../agent-create.js'

// Short-TTL caches so the synchronous, frequently-polled status endpoints
// (`/api/agents` on load, `/api/agents/activity` every 3s) don't issue a fresh
// blocking ssh call per remote agent per request. Only remote agents are cached;
// local agents fetch fresh (sub-ms tmux). See remote-status-cache.ts.
const remoteRunStateCache = new RemoteStatusCache<AgentRunState>(5000)
const remotePaneCache = new RemoteStatusCache<string | null>(3000)

// One computed /api/agents/activity answer shared by every open dashboard tab.
const ACTIVITY_CACHE_TTL_MS = 2000
let activityCache: { at: number; entries: unknown[] } | null = null
export function resetAgentsActivityCacheForTests(): void { activityCache = null }

// Resolve an agent's run state, cached for remote agents to avoid blocking on
// ssh. `isRemote` is passed by the caller (it already read the remote config).
function agentRunStateCached(name: string, isRemote: boolean): AgentRunState {
  if (!isRemote) return agentRunState(name)
  return remoteRunStateCache.getOrRefresh(name, Date.now(), () => agentRunState(name), 'unreachable')
}

// Discord channel ids are snowflakes — base-10 numeric ids, 17 to 20 digits
// long in practice (current Discord scheme is 64-bit, with the leading bit
// always 0). Rejects empty, whitespace-only, non-numeric, or wrong-length
// values before any state write so a typo in the dashboard cannot bounce the
// live Marveen session through hardRestartMarveenChannels().
// #1878 item 6: a channel save on the main agent restarts the channels session,
// and that restart can fail. The failure reason used to be dropped (restarted
// false, nothing else), so the onboarding step showed a neutral "saved" and only
// said "still starting" two minutes later. The identity and auth steps already
// return restartError; the channel save now does the same.
export function mainChannelsRestartOutcome(r: { ok: boolean; error?: string }): { restarted: boolean; restartError?: string } {
  if (r.ok) return { restarted: true }
  return { restarted: false, restartError: r.error || 'restart failed' }
}

export function validateDiscordChannelId(cid: string | undefined): { ok: boolean; error?: string } {
  const trimmed = cid?.trim()
  if (!trimmed || !/^[0-9]{17,20}$/.test(trimmed)) {
    return { ok: false, error: 'Discord channelId is required and must be a numeric snowflake (17-20 digits).' }
  }
  return { ok: true }
}

function parseChannelProvider(raw: string): ChannelProviderType | null {
  if (VALID_PROVIDERS.has(raw as ChannelProviderType)) return raw as ChannelProviderType
  return null
}

// Match both new /channels/:provider/ and legacy /telegram/ URL patterns.
// Returns [agentName, provider] or null. Legacy routes always resolve to 'telegram'.
function matchChannelRoute(path: string, suffix: string): [string, ChannelProviderType] | null {
  const newPattern = new RegExp(`^/api/agents/([^/]+)/channels/(telegram|slack|discord|googlechat|teams)${suffix}$`)
  const newMatch = path.match(newPattern)
  if (newMatch) {
    const provider = parseChannelProvider(newMatch[2])
    if (provider) return [decodeURIComponent(newMatch[1]), provider]
  }
  const legacyPattern = new RegExp(`^/api/agents/([^/]+)/telegram${suffix}$`)
  const legacyMatch = path.match(legacyPattern)
  if (legacyMatch) return [decodeURIComponent(legacyMatch[1]), 'telegram']
  return null
}

const MANAGED_SETTINGS_PATH = managedSettingsPath()
const SLACK_ALLOWLIST_ENTRY = { plugin: 'slack-channel', marketplace: 'marveen-marketplace' }

export function isManagedSettingsReady(): boolean {
  if (!existsSync(MANAGED_SETTINGS_PATH)) return false
  try {
    const data = JSON.parse(readFileSync(MANAGED_SETTINGS_PATH, 'utf-8')) as {
      channelsEnabled?: boolean
      allowedChannelPlugins?: Array<{ plugin: string; marketplace: string }>
    }
    if (!data.channelsEnabled) return false
    const plugins = data.allowedChannelPlugins ?? []
    return plugins.some(
      p => p.plugin === SLACK_ALLOWLIST_ENTRY.plugin && p.marketplace === SLACK_ALLOWLIST_ENTRY.marketplace
    )
  } catch {
    return false
  }
}

export function getManagedSettingsSudoCommand(): string {
  const mergeScript = [
    'import json, sys',
    'new_data = json.loads(sys.stdin.read())',
    'try:\n  with open(' + JSON.stringify(MANAGED_SETTINGS_PATH) + ') as f: data = json.load(f)',
    'except:\n  data = {}',
    'data["channelsEnabled"] = True',
    'existing = data.get("allowedChannelPlugins", [])',
    'for e in new_data["allowedChannelPlugins"]:\n  if not any(p.get("plugin")==e["plugin"] and p.get("marketplace")==e["marketplace"] for p in existing):\n    existing.append(e)',
    'data["allowedChannelPlugins"] = existing',
    'print(json.dumps(data, indent=2))',
  ].join('\n')
  const payload = JSON.stringify({
    allowedChannelPlugins: [
      SLACK_ALLOWLIST_ENTRY,
      { plugin: 'telegram', marketplace: 'claude-plugins-official' },
    ],
  })
  if (platform() === 'win32') {
    const dir = dirname(MANAGED_SETTINGS_PATH)
    return `New-Item -ItemType Directory -Force -Path '${dir}' | Out-Null; '${payload}' | python -c '${mergeScript}' | Set-Content -LiteralPath '${MANAGED_SETTINGS_PATH}' -Encoding utf8`
  }
  const escapedScript = mergeScript.replace(/'/g, "'\\''")
  return `echo '${payload}' | sudo python3 -c '${escapedScript}' | sudo tee "${MANAGED_SETTINGS_PATH}" > /dev/null`
}

export function setAgentEnabledPlugins(name: string, provider: ChannelProviderType): void {
  const settingsDir = join(agentDir(name), '.claude')
  const settingsPath = join(settingsDir, 'settings.json')
  mkdirSync(settingsDir, { recursive: true })
  // JSONCLOBBER926: an existing but unreadable settings.json is refused, not
  // overwritten -- see readJsonObjectForWrite.
  const existing: Record<string, unknown> = readJsonObjectForWrite(settingsPath)
  const plugins = (existing.enabledPlugins ?? {}) as Record<string, boolean>
  for (const [p, pluginKey] of Object.entries(CHANNEL_PLUGIN_IDS)) {
    plugins[pluginKey] = p === provider
  }
  existing.enabledPlugins = plugins
  atomicWriteFileSync(settingsPath, JSON.stringify(existing, null, 2))
}

export function resetAgentEnabledPlugins(name: string): void {
  const settingsPath = join(agentDir(name), '.claude', 'settings.json')
  if (!existsSync(settingsPath)) return
  try {
    const existing = JSON.parse(readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>
    delete existing.enabledPlugins
    atomicWriteFileSync(settingsPath, JSON.stringify(existing, null, 2))
  } catch { /* settings corrupt, nothing to reset */ }
}

function resolveAccessPath(name: string, provider: ChannelProviderType): string {
  const dir = name === MAIN_AGENT_ID
    ? channelStateDir(provider)
    : channelStateDir(provider, agentDir(name))
  return join(dir, 'access.json')
}

// ACCESSREADFAIL1030: the read half of every dashboard write to a channel
// access.json (pairing approve, allowlist remove, Slack channel-request
// approve). A MISSING file is a fresh start ({}), as before. A file that
// EXISTS but cannot be read (EACCES/EPERM/...) or is not a JSON object is
// refused: the route answers 500, writes nothing and renames nothing.
// readFileOr's '{}' fallback used to turn an unreadable file into an empty
// allowlist that the route then wrote back, wiping allowFrom, policy and
// groups. readJsonObjectForWrite logs the path and the error, never the
// file's contents. Returns null once the error response has been sent.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function readChannelAccessForWrite(res: ServerResponse, accessPath: string): Record<string, any> | null {
  try {
    return readJsonObjectForWrite(accessPath)
  } catch (err) {
    json(res, {
      error: 'access.json exists but cannot be read or is not valid JSON; nothing was changed',
      detail: err instanceof Error ? err.message : String(err),
    }, 500)
    return null
  }
}

// OWNERGATE2-1104: whether a channel has NO approved sender yet, i.e. its next pairing approve is the first one (the
// owner's own pairing on a fresh install). True only when access.json is missing or has an empty allowFrom and no
// groups, AND its approved/ dir (one marker per approved sender, written by the approve route) is missing or empty.
// An access.json that exists but cannot be read counts as HAVING a sender (fail closed: the strict gate applies).
function channelHasNoApprovedSender(chDir: string): boolean {
  let access: Record<string, unknown>
  try {
    access = readJsonObjectForWrite(join(chDir, 'access.json'))
  } catch {
    return false
  }
  if (Array.isArray(access.allowFrom) && access.allowFrom.length > 0) return false
  if (access.allowFrom !== undefined && !Array.isArray(access.allowFrom)) return false
  if (access.groups && typeof access.groups === 'object' && Object.keys(access.groups as object).length > 0) return false
  const approvedDir = join(chDir, 'approved')
  try {
    if (readdirSync(approvedDir).length > 0) return false
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return false
  }
  return true
}

// OWNERGATE4-1104 (review, Samu 69637): whether a channel is still unconfigured, i.e. its next setup is the first
// one (onboarding step 2 on a fresh install). True only when the channel dir's .env holds no setting (missing, or
// only blank and # comment lines) AND the channel has no approved sender (channelHasNoApprovedSender). Any KEY=value
// line counts as configured, not only the provider's token key: setup writes nothing else there, and a narrower
// reading could only reopen the path. Fail closed: a .env that exists but cannot be read, and an access.json that
// cannot be read or is not a JSON object, count as configured, so the strict gate applies.
function channelIsUnconfigured(chDir: string): boolean {
  let env = ''
  try {
    env = readFileSync(join(chDir, '.env'), 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return false
  }
  if (env.split('\n').some((line) => { const t = line.trim(); return t.length > 0 && !t.startsWith('#') })) return false
  return channelHasNoApprovedSender(chDir)
}

function extractBotId(token: string): string | null {
  const colon = token.indexOf(':')
  if (colon < 1) return null
  const id = token.slice(0, colon)
  return /^\d+$/.test(id) ? id : null
}

function findBotTokenDuplicate(
  provider: ChannelProviderType,
  token: string,
  excludeAgent: string,
): string | null {
  const botId = extractBotId(token)
  if (!botId) return null

  const candidates: Array<{ name: string; envPath: string }> = []

  // Main agent's channel .env
  if (excludeAgent !== MAIN_AGENT_ID) {
    const mainEnv = join(channelStateDir(provider), '.env')
    candidates.push({ name: MAIN_AGENT_ID, envPath: mainEnv })
  }

  // All sub-agents
  for (const agentName of listAgentNames()) {
    if (agentName === excludeAgent) continue
    const envPath = join(channelStateDir(provider, agentDir(agentName)), '.env')
    candidates.push({ name: agentName, envPath })
  }

  for (const { name, envPath } of candidates) {
    const existing = readChannelToken(provider, envPath)
    if (!existing) continue
    const existingBotId = extractBotId(existing)
    if (existingBotId === botId) return name
  }

  return null
}

export interface AgentSummary {
  name: string
  displayName: string
  /** Short owner-written role line shown in the team graph; '' when unset. */
  tagline: string
  description: string
  /** The concrete model id this agent resolves to. Unchanged meaning: for a
   *  config that names a `model`, this is exactly what it always was. */
  model: string
  /** Card c755f4b2 Block B: how `model` was arrived at. Metadata only -- it
   *  reports the existing resolution, it does not change it. */
  modelProfile: string | null
  modelSource: 'explicit_model' | 'model_profile' | 'default'
  /** MIOAGENTINSTALL1114 (plan 4.2): the installed agent package, from its readable record; null for any other agent. */
  package: { slug: string; version: string } | null
  /** Plan 8.4 (D11): the trace of an interrupted package update, or null. */
  interruptedUpdate: { from: string; to: string; startedAt: string } | null
  modelProfileError: string | null
  activeModel: string | null
  runningSince: number | null
  authMode: AuthMode
  securityProfile: string
  /** Named Claude subscription plan id (see claude-plans.ts), or null when the
   *  agent uses the raw claudeConfigDir / default resolution. */
  engine: AgentEngine
  codexConfigDir: string | null
  /** Whether this server takes the web search switch of a closed Codex agent (codexWebSearchOnThisSystem). */
  codexWebSearchAvailable: boolean
  claudePlan: string | null
  /** The agent's own non-secret env as stored (agent-env.ts). */
  env: Record<string, unknown>
  /** SUBPLANTOKEN1110: the last launch outcome of a token-mode plan (store/plan-token-launch/<name>.json:
   *  plan-token | failed | refused | pending | fleet-fallback, with the vault reference id and a reason --
   *  never the token), or null when the agent is not on a token plan. */
  planTokenLaunch: PlanTokenLaunchStatus | null
  team: TeamConfig
  hasTelegram: boolean
  telegramBotUsername?: string
  hasDiscord: boolean
  hasSlack: boolean
  hasGooglechat: boolean
  hasTeams: boolean
  /** The agent's own channel provider from agent-config.json, null when unset. */
  channelProvider: string | null
  status: 'configured' | 'draft'
  running: boolean
  /** Tri-state: 'running' | 'stopped' | 'unreachable' (remote ssh failure). */
  runState: AgentRunState
  /** Remote ssh destination + workdir, or null for a local agent. */
  remoteHost: string | null
  remoteWorkdir: string | null
  /** The OS user the agent runs as (agent-config.json runAsUser, validated by
   *  readAgentRunAsUser -- the same value the spawn uses), null when not
   *  configured. Not a secret: tools acting for the agent read it here instead
   *  of parsing agent-config.json themselves (#2358). */
  runAsUser: string | null
  session?: string
  hasAvatar: boolean
  /** Character nickname from store/team-nicknames.json; undefined when unset. */
  nickname?: string
  autoRestart: AutoRestartConfig
  /** Per-agent context-guard config, carried here for the same reason as
   *  autoRestart: the settings pane renders both from one detail fetch. */
  contextGuard: ContextGuardConfig
  /** Live context size in tokens (input+cache_read+cache_creation of the last
   *  turn), or null when not running / no transcript yet. */
  contextTokens: number | null
  /** True when the running session's pane shows a login/401 auth failure --
   *  drives the dashboard "reauth needed" badge + one-click /login button. */
  needsReauth: boolean
  reauthReason?: string
  /** Auth-path env names (never values) the shared ~/.claude/settings.json
   *  copies into this agent's isolated config dir -- drives the dashboard
   *  warning. Empty when there is nothing to warn about. */
  sharedEnvAuthKeys: string[]
  /** The custom provider id the agent is set to when that provider no longer exists (the agent will not start),
   *  else null -- drives the warning on the agent card. */
  missingCustomProvider: string | null
  /** A model saved as the picker value ("custom:<id>") with no customProvider beside it: no model a provider knows,
   *  and the provider is on no record (the new-agent wizard saved it so before it sent the two apart), else null. */
  brokenCustomModel: string | null
  /** MODELUPGRADEHINT1216: a newer Claude model of the same family, when this sub-agent pins an older one
   *  (never for the main agent, an inherited model, a model profile or a custom provider), else null.
   *  Drives the "↑" badge on the card and the row under the model picker; nothing switches by itself. */
  newerModel: NewerModel | null
  /** MODELLATEST1223: the agent is set to "always the newest ...": the choice, the readable name of `model`, and
   *  whether `model` is the usage-limit fallback for now. Null for a model of its own, Codex and a custom provider. */
  latestModel: { choice: LatestModelChoice; label: string; fallback: boolean } | null
}

function latestModelField(name: string): AgentSummary['latestModel'] {
  const latest = agentLatestModel(name)
  if (!latest || readAgentCustomProvider(name) || readAgentEngineConfigSafe(name).engine === 'codex') return null
  return { choice: latest.choice, label: humanModelLabel(latest.model), fallback: latest.fallback }
}

interface AgentDetail extends AgentSummary {
  memoryIsolation: boolean
  codeMode: boolean
  customProvider: string | null
  claudeMd: string
  soulMd: string
  mcpJson: string
  skills: { name: string; hasSkillMd: boolean }[]
  hasAvatar: boolean
  /** Character nickname from store/team-nicknames.json; undefined when unset. */
  nickname?: string
  hasApiKey: boolean
}

// Where a READER finds the transcript of a given agent.
//
// GH #816: the main agent's row resolved this the same way as a sub-agent's,
// through agentDir(name) -> <root>/agents/<main>. The main agent does not run
// there; it runs in PROJECT_ROOT, under the channels session, so the reader was
// pointed at a different working directory than the one being written.
//
// Measured on the live install, 2026-09-09, same moment, same process:
//   agents/<main>  -> projects/-Users-marvin-ClaudeClaw-agents-marveen  (exists) -> null
//   PROJECT_ROOT   -> projects/-Users-marvin-ClaudeClaw                 (exists) -> claude-opus-5
// The old directory is not missing, which is why this never surfaced as an
// error: it is a real directory holding another session's history, and it
// simply has no current model to report.
//
// The consequence is the trust problem in the report: activeModel stayed null,
// the row fell back to the configured value with modelSource "default", and a
// fallback shown as a plain value reads as a statement. The reporter's owner
// took it for a silent downgrade of their assistant.
//
// The config root matters too. With main-agent isolation the session writes
// under <root>/.channels-config; on this install that path is a symlink to
// ~/.claude/projects, but an install without the symlink would read an empty
// shared root and go back to reporting null. Probing for the directory (rather
// than re-deriving the launcher's isolation decision) is the same approach
// resolveAgentConfigDirForRead uses, and for the same reason: duplicating the
// launcher's logic is how the two paths drift.
export function resolveTranscriptLocation(name: string): { workingDir: string; configDir: string | undefined } {
  if (!isMainChannelsAgent(name)) {
    // configDirFor, not resolveAgentConfigDir: the latter only knows an explicit
    // claudeConfigDir field and answers null for an auto-provisioned
    // agents/<name>/.claude-config, so the listing read the host default root and
    // showed contextTokens null while the guard (configDirFor) saw the live
    // transcript (measured 2026-10-26 on a sub-agent of the owner's install).
    return { workingDir: agentDir(name), configDir: configDirFor(name) }
  }
  const isolated = join(PROJECT_ROOT, '.channels-config')
  return {
    workingDir: PROJECT_ROOT,
    configDir: existsSync(join(isolated, 'projects')) ? isolated : undefined,
  }
}

function getAgentSummary(name: string): AgentSummary {
  const dir = agentDir(name)
  const configRoot = agentConfigRoot(name)
  const claudeMd = readFileOr(join(configRoot, 'CLAUDE.md'), '')
  const soulMd = readFileOr(join(dir, 'SOUL.md'), '')
  const tg = readAgentTelegramConfig(name)
  const dc = readAgentDiscordConfig(name)
  const sc = readAgentSlackConfig(name)
  const gc = readAgentGooglechatConfig(name)
  const tc = readAgentTeamsConfig(name)
  const hasClaudeMd = claudeMd.trim().length > 0
  const hasSoulMd = soulMd.trim().length > 0
  // Card c755f4b2 Block B: resolve once and report both the answer and how it
  // was reached, so "configured" and "resolved" are never conflated in the API.
  let agentModelConfig: { model?: unknown; modelProfile?: unknown } = {}
  try { agentModelConfig = JSON.parse(readFileOr(join(dir, 'agent-config.json'), '{}')) } catch { /* defaults */ }
  const modelResolution = resolveAgentModelDetailed(name)

  // Resolve run state through the cache (remote agents) so listing the fleet
  // never blocks on a sleeping laptop's ssh timeout. `running` is derived from
  // it; `unreachable` reads as not-running but is surfaced distinctly so the UI
  // does not show a still-alive remote agent as "stopped".
  //
  // MSGWARN908: the MAIN agent lives in `${MAIN_AGENT_ID}-channels` (launchd /
  // channels.sh), not `agent-<name>` -- agentRunState() on its id always said
  // 'stopped', so this roster reported a running Marveen as down, and on
  // 2026-09-08 that false state was relayed to the owner as a system-down
  // report. Probe the channels session instead (same source the activity
  // endpoint already uses).
  const isMain = isMainChannelsAgent(name)
  const remote = readAgentRemoteConfig(name)
  const mainSessionName = isMain ? MAIN_CHANNELS_SESSION : agentSessionName(name)
  const runState: AgentRunState = isMain
    ? (capturePane(MAIN_CHANNELS_SESSION) !== null ? 'running' : 'stopped')
    : agentRunStateCached(name, remote.host != null)
  const running = runState === 'running'
  const session = running ? mainSessionName : undefined
  const runningSince = running ? getAgentRunningSince(name, mainSessionName) : null

  // Reauth badge: only meaningful for a running session (a stopped agent has
  // no pane to inspect). One capture-pane per running agent on the list poll.
  const reauth = running ? detectReauthNeeded(capturePane(mainSessionName)) : { needsReauth: false }

  // The main agent runs in PROJECT_ROOT, not in agents/<name>; see
  // resolveTranscriptLocation.
  const transcript = resolveTranscriptLocation(name)

  return {
    name,
    displayName: readAgentDisplayName(name),
    tagline: readAgentTagline(name),
    // MIOAGENTINSTALL1114 (plan 4.2, M13): a package agent's CLAUDE.md starts with the import lines, so its
    // description comes from the package record (an unreadable record keeps the old path).
    description: packageDescription(dir) ?? extractDescriptionFromClaudeMd(claudeMd),
    package: packageSummaryField(dir),
    // MIOAGENTB4-1122 (plan 8.4, D11): an interrupted package update shows, instead of looking like an available one.
    interruptedUpdate: readUpdatingTrace(name),
    model: modelResolution.model,
    modelProfile: typeof agentModelConfig.modelProfile === 'string' ? agentModelConfig.modelProfile : null,
    modelSource: modelResolution.source,
    modelProfileError: modelResolution.error ?? null,
    activeModel: running ? readActiveModelFromProjectDir(transcript.workingDir, runningSince ?? undefined, transcript.configDir) : null,
    runningSince,
    authMode: readAgentAuthMode(name),
    securityProfile: readAgentSecurityProfile(name),
    ...readAgentEngineConfigSafe(name),
    codexWebSearchAvailable: codexWebSearchOnThisSystem(),
    claudePlan: readAgentClaudePlan(name),
    // The agent's own non-secret env as stored (agent-env.ts); the launch exports only the entries that pass the check.
    env: (() => { const e = readAgentEnv(name); return e && typeof e === 'object' && !Array.isArray(e) ? e as Record<string, unknown> : {} })(),
    planTokenLaunch: name === MAIN_AGENT_ID ? null : readPlanTokenStatus(name),
    team: readAgentTeam(name),
    hasTelegram: tg.hasTelegram,
    // INVITELINKLIST1201: a sub-agent's config carries no username; the looked-up one, shown as "@name" like the main's.
    telegramBotUsername: tg.botUsername ?? (tg.hasTelegram && name !== MAIN_AGENT_ID
      ? (() => { const b = peekTelegramBotName(name); return b ? `@${b.replace(/^@+/, '')}` : undefined })()
      : undefined),
    hasDiscord: dc.hasDiscord,
    hasSlack: sc.hasSlack,
    hasGooglechat: gc.hasGooglechat,
    hasTeams: tc.hasTeams,
    channelProvider: readAgentChannelProvider(name),
    status: hasClaudeMd && hasSoulMd ? 'configured' : 'draft',
    running,
    runState,
    remoteHost: remote.host,
    remoteWorkdir: remote.workdir,
    runAsUser: readAgentRunAsUser(name),
    session,
    hasAvatar: findAvatarForAgent(name) !== null,
    nickname: nicknameFor(name),
    autoRestart: readAutoRestartConfig(name),
    contextGuard: readContextGuardConfig(name),
    // GATECTX910: same location the activeModel read above uses. The previous
    // `dir` + configured-config-dir pair was blind to the MAIN agent (which
    // runs in PROJECT_ROOT with the .channels-config probe): its listing row
    // showed contextTokens null while a live transcript sat right there.
    contextTokens: running ? readContextTokensFromProjectDir(transcript.workingDir, transcript.configDir) : null,
    needsReauth: reauth.needsReauth,
    reauthReason: reauth.reason,
    sharedEnvAuthKeys: sharedEnvAuthKeysCopiedTo(name),
    missingCustomProvider: (() => { const id = readAgentCustomProvider(name); return id && !loadCustomProvider(id) ? id : null })(),
    brokenCustomModel: typeof agentModelConfig.model === 'string' && agentModelConfig.model.startsWith('custom:') && !readAgentCustomProvider(name) ? agentModelConfig.model : null,
    newerModel: agentNewerModel(name),
    latestModel: latestModelField(name),
  }
}

function getAgentDetail(name: string): AgentDetail {
  const dir = agentDir(name)
  const configRoot = agentConfigRoot(name)
  const summary = getAgentSummary(name)
  const claudeMd = readFileOr(join(configRoot, 'CLAUDE.md'), '')
  const soulMd = readFileOr(join(dir, 'SOUL.md'), '')
  const mcpJson = readFileOr(join(dir, '.mcp.json'), '{}')

  const skillsDir = join(dir, '.claude', 'skills')
  let skills: { name: string; hasSkillMd: boolean }[] = []
  if (existsSync(skillsDir)) {
    skills = readdirSync(skillsDir)
      .filter((f) => {
        try { return statSync(join(skillsDir, f)).isDirectory() } catch { return false }
      })
      .map((f) => ({
        name: f,
        hasSkillMd: existsSync(join(skillsDir, f, 'SKILL.md')),
      }))
  }

  return {
    ...summary,
    memoryIsolation: readAgentMemoryIsolation(name),
    codeMode: readAgentCodeMode(name),
    customProvider: readAgentCustomProvider(name),
    claudeMd,
    soulMd,
    mcpJson,
    skills,
    hasAvatar: findAvatarForAgent(name) !== null,
    nickname: nicknameFor(name),
    hasApiKey: getSecret(`agent-${name}-api-key`) !== null,
    // MAINAUTHSWITCH1107: what the main pane's last launch ran on (configured, effective, conflict); no value in it
    ...(isMainChannelsAgent(name) ? { mainAuthLaunched: readMainAuthLaunched() } : {}),
    // HOSTINGERROUTER1122: the router choice, for the main agent card (offered only on a Hostinger install); no key value
    ...(isMainChannelsAgent(name) ? {
      router: {
        available: routerAvailable(PROJECT_ROOT),
        active: routerActive(name),
        model: routerModel(name),
        models: [...HOSTINGER_ROUTER_MODELS],
        defaultModel: HOSTINGER_ROUTER_DEFAULT_MODEL,
        keyStored: routerKeyStored(),
      },
    } : {}),
  }
}

export function listAgentSummaries(): AgentSummary[] {
  return withTmuxBatch(() => listAgentNames().map(getAgentSummary))
}

// Max inter-agent messages a single main-agent inbox drain returns. The rest
// stay pending (FIFO) for the next turn's drain -- bounds the context a single
// turn absorbs, mirroring the router's MAX_MESSAGES_PER_TICK.
const INBOX_DRAIN_CAP = 10

// Pane -> coarse activity label. Shared by /api/agents/activity and
// /api/agents/status so the two surfaces can never drift into disagreeing
// about whether the same agent is working.
//
// A session that still exists is not an agent that still answers: when the CLI
// exits, tmux leaves a bare shell in the pane and the old label read that as a
// perfectly healthy 'idle'. The decision itself lives in activityState, which
// pairs the pane text with the pane's foreground command so that corpse is
// named 'dead'.
//
// paneCommand is read for LOCAL sessions only. A remote agent would need a
// second ssh round-trip per poll; omitting it keeps the previous behaviour
// (paneCommand null => never 'dead') rather than paying that on every tick.
//
// session (#3490) is given for a LOCAL agent only: it lets a Codex composer that
// reads 'typing' be re-read dim-stripped, at most one extra capture for such a
// pane. A remote agent would pay that re-read over ssh on every poll.
function paneActivityLabel(running: boolean, pane: string | null, paneCommand: string | null = null, session: string | null = null): ActivityState {
  return activityState({ running, pane, paneCommand, readDimStripped: session ? () => captureParkedInputView(session) : undefined })
}

// PICKERCLIKAPU923: the CLI launch gate of the model writers. It lives in agent-create.ts since the create
// checks moved there (they call it); re-exported so its importers keep this address.
export { refuseIfCliCannotLaunch }


/** AGENTCREATEPR2B-1119: the team block write of PUT /api/agents/:name/team, callable without a request (the route keeps
 *  the owner gate; the agent-create consumer calls it after the owner's approval). Every field is optional and falls
 *  back to the current value; unknown names and the agent itself are dropped with warnings; a reportsTo that would make
 *  a reporting cycle keeps the current one (cycleRejected). The tagline is written only when given. */
export function applyAgentTeam(name: string, data: any): { ok: true; team: TeamConfig; tagline: string; warnings: ReturnType<typeof sanitizeTeamConfig>['warnings']; cycleRejected: boolean } {
  const current = readAgentTeam(name)
  const proposed: TeamConfig = {
    role: data.role === 'leader' ? 'leader' : (data.role === 'member' ? 'member' : current.role),
    reportsTo: typeof data.reportsTo === 'string'
      ? (data.reportsTo.trim() || null)
      : (data.reportsTo === null ? null : current.reportsTo),
    delegatesTo: Array.isArray(data.delegatesTo)
      ? data.delegatesTo.filter((x: unknown) => typeof x === 'string')
      : current.delegatesTo,
    autoDelegation: typeof data.autoDelegation === 'boolean' ? data.autoDelegation : current.autoDelegation,
    trustFrom: Array.isArray(data.trustFrom)
      ? data.trustFrom.filter((x: unknown) => typeof x === 'string')
      : (current.trustFrom ?? []),
  }
  // Reject a reportsTo that would create a reporting cycle (e.g. dragging a
  // manager under its own report in the Team graph). Keep the current parent
  // and flag it so the UI can explain why the drop was ignored.
  let cycleRejected = false
  if (
    proposed.reportsTo &&
    proposed.reportsTo !== current.reportsTo &&
    reportsToCreatesCycle(name, proposed.reportsTo, readAgentTeam, MAIN_AGENT_ID)
  ) {
    proposed.reportsTo = current.reportsTo
    cycleRejected = true
  }
  const { team: next, warnings } = sanitizeTeamConfig(name, proposed)
  writeAgentTeam(name, next)
  // The tagline lives beside the team block (a top-level config key, like
  // displayName); only touched when the request carries it.
  if (typeof data.tagline === 'string') writeAgentTagline(name, data.tagline)
  return { ok: true, team: next, tagline: readAgentTagline(name), warnings, cycleRejected }
}

/** POST /api/agents/:name/start's start, lifted out (HOSTINGERAUTOSTART1208): the approved create starts its new agent
 *  through it, so there is one start path. Never the main agent. A start that ran (or found the agent running) records the operator's
 *  intent, so the monitor keeps the agent up across shared tmux-server restarts and reboots (agent-desired-state.ts). */
export async function startAgentAndKeepUp(name: string, opts: StartOpts = {}): Promise<{ ok: boolean; pid?: number; error?: string }> {
  // The main agent's lifecycle is service-managed. The route refuses it before this call; the guard is here too, so no
  // caller of the shared start can start it.
  if (isMainChannelsAgent(name)) return { ok: false, error: 'Main agent lifecycle is service-managed' }
  const result = await startAgentProcess(name, opts)
  if (result.ok || result.error === 'Agent is already running') addDesiredAgent(name)
  return result
}

// INVITELINKLIST1201: the bot @username an invite link needs. The config readers carry no username for a sub-agent
// (readAgentTelegramConfig never sets it), so it is asked from Telegram with the channel token. The invite LIST used
// only the config reader, so a sub-agent's invites came back without a link: the owner saw "no username" and no copy
// button, and on a plain-http dashboard (a Tailscale address is no secure context, the clipboard API is missing) the
// one copy of the link, the clipboard write after creating it, silently failed. Create and list now share this.
// The same name fills the "@bot" placeholder of the agent's channel tab (telegramBotUsername in the agent summary),
// which for a sub-agent was always empty for the same reason. A found name is kept per agent and token for the life
// of the process (only a hash of the token is kept, a new token is a new key); a failed lookup is not kept.
const botNameCache = new Map<string, string>()
// The agent summary is polled; on a miss it starts one background lookup, and after a failed one waits this long.
const BOT_NAME_WARM_RETRY_MS = 5 * 60 * 1000
const botNameWarm = new Map<string, number>()
// One getMe per agent + token at a time: the list, the summary and a create share the lookup that is already running.
const botNameInflight = new Map<string, Promise<string | undefined>>()
// How long the invite LIST waits for an uncached name. The getMe fetch has no timeout of its own, so on a host where
// api.telegram.org is slow or blocked an unbounded wait would hold every opening of the list until the fetch fails.
// Past this the list answers without a link; the lookup runs on and fills the cache for the next opening.
export const INVITE_LIST_BOT_NAME_WAIT_MS = 1500

export function clearInviteBotNameCache(): void {
  botNameCache.clear()
  botNameWarm.clear()
  botNameInflight.clear()
}

function telegramBotNameKey(name: string, token: string): string {
  return `${name}:${createHash('sha256').update(token, 'utf8').digest('hex').slice(0, 16)}`
}

function readTelegramChannelToken(name: string): string | null {
  const stateDir = name === MAIN_AGENT_ID ? channelStateDir('telegram') : channelStateDir('telegram', agentDir(name))
  return readChannelToken('telegram', join(stateDir, '.env'))
}

/** Remembers the name getMe gave for a token just saved (setupAgentChannel), so the tab shows it at once. */
export function primeTelegramBotName(name: string, token: string, botName: string | undefined): void {
  if (botName) botNameCache.set(telegramBotNameKey(name, token), botName)
}

// The getMe lookup itself, shared while it runs. A found name is cached; a failure is not (the next call asks again).
// The log line carries no error text: a fetch error could carry the request URL, and the token is in that URL.
function lookupTelegramBotName(name: string, key: string, token: string): Promise<string | undefined> {
  const running = botNameInflight.get(key)
  if (running) return running
  const p = (async (): Promise<string | undefined> => {
    try {
      const r = await getProvider('telegram').validateToken(token)
      if (r.ok && r.botName) {
        botNameCache.set(key, r.botName)
        return r.botName
      }
    } catch (err) {
      logger.warn({ agent: name, errName: err instanceof Error ? err.name : typeof err }, 'invite: the bot username lookup failed')
    }
    return undefined
  })()
  botNameInflight.set(key, p)
  void p.finally(() => { if (botNameInflight.get(key) === p) botNameInflight.delete(key) })
  return p
}

/** The bot name for an invite link. With `waitMs`, an uncached lookup is awaited at most that long: past it the answer
 *  is undefined, and the lookup goes on in the background (it fills the cache when Telegram answers). */
export async function resolveTelegramBotName(name: string, opts: { waitMs?: number } = {}): Promise<string | undefined> {
  const configured = name === MAIN_AGENT_ID
    ? readMarveenTelegramConfig().botUsername
    : readAgentTelegramConfig(name).botUsername
  if (configured) return configured
  const token = readTelegramChannelToken(name)
  if (!token) return undefined
  const key = telegramBotNameKey(name, token)
  const hit = botNameCache.get(key)
  if (hit) return hit
  const pending = lookupTelegramBotName(name, key, token)
  if (opts.waitMs === undefined) return pending
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), opts.waitMs)
    timer.unref?.()
  })
  try {
    return await Promise.race([pending, late])
  } finally {
    clearTimeout(timer)
  }
}

/** For the polled agent summary: the known name at once, no network; on a miss one background lookup. */
export function peekTelegramBotName(name: string): string | undefined {
  const token = readTelegramChannelToken(name)
  if (!token) return undefined
  const key = telegramBotNameKey(name, token)
  const hit = botNameCache.get(key)
  if (hit) return hit
  const last = botNameWarm.get(key)
  if (last === undefined || Date.now() - last >= BOT_NAME_WARM_RETRY_MS) {
    botNameWarm.set(key, Date.now())
    void resolveTelegramBotName(name).catch(() => undefined)
  }
  return undefined
}

/** AGENTCREATEPR2B-1119: the invite issue of POST .../channels/:provider/invites after its owner gate, lifted out
 *  unchanged (the agent-create consumer issues the invite of an approved spec through it). The token is in the
 *  returned body; the caller decides who sees it. */
export async function issueAgentChannelInvite(name: string, provider: ChannelProviderType): Promise<{ status: number; body: Record<string, unknown> }> {
  let botName: string | undefined
  if (provider === 'telegram') {
    botName = await resolveTelegramBotName(name)
  }
  const accessPath = resolveAccessPath(name, provider)
  try {
    return { status: 200, body: createInvite(accessPath, botName, provider) as unknown as Record<string, unknown> }
  } catch (err) {
    logger.error({ err }, 'Failed to create invite')
    // The detail names a refused unreadable/invalid access.json or
    // invites.json (ACCESSREADFAIL1030) -- path only, never contents.
    return { status: 500, body: { error: 'Failed to create invite', detail: err instanceof Error ? err.message : String(err) } }
  }
}

// AGENTCREATEPR2-1119: the channel setup after its owner gate, lifted out of the route unchanged so that the approved
// agent_create consumer sets a channel up through the SAME code (agent-channel-setup-characterization.test.ts pins it).
export async function setupAgentChannel(name: string, provider: ChannelProviderType, data: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const isMain = name === MAIN_AGENT_ID
  // A Codex agent: only its own Telegram bot, with an explicit allowFrom (no pairing), never as an extra channel.
  // Here rather than in the route so every caller (the setup route, the agent-create approval) gets the same rule.
  const engine = readAgentEngineConfigSafe(name).engine
  const codexRefusal = codexChannelSetupRefusal({ engine, provider, extra: data.extra === true, allowFrom: data.allowFrom })
  if (codexRefusal !== null) return { status: 400, body: { error: codexRefusal } }

  // Google Chat is creds-based (service-account key + Pub/Sub), not a bot
  // token. Handle it on its own path: write the channel .env + identity
  // access.json, enable the plugin, and restart.
  if (provider === 'googlechat') {
    const { saKeyPath, projectId, subscription, owner, allowDomain } =
      data as { saKeyPath?: string; projectId?: string; subscription?: string; owner?: string; allowDomain?: string }
    if (!saKeyPath?.trim() || !projectId?.trim() || !subscription?.trim() || !owner?.trim()) {
      return { status: 400, body: { error: 'Google Chat: saKeyPath, projectId, subscription és owner kötelező' } }
    }
    // Each goes into the channel .env as one KEY=value line (ENVTEAMSNAME1028).
    if (![saKeyPath, projectId, subscription].every((v) => isSingleLineEnvValue(v.trim()))) {
      return { status: 400, body: { error: 'Google Chat: a mezők nem tartalmazhatnak sortörést' } }
    }
    const gcDir = isMain ? channelStateDir(provider) : channelStateDir(provider, agentDir(name))
    mkdirSync(gcDir, { recursive: true })
    const gcEnv =
      `GOOGLE_APPLICATION_CREDENTIALS=${saKeyPath.trim()}\n` +
      `GOOGLECHAT_PROJECT_ID=${projectId.trim()}\n` +
      `GOOGLECHAT_SUBSCRIPTION=${subscription.trim()}\n`
    atomicWriteFileSync(join(gcDir, '.env'), gcEnv, { mode: 0o600 })
    atomicWriteFileSync(join(gcDir, 'access.json'), JSON.stringify({
      policy: allowDomain?.trim() ? 'domain' : 'allowlist',
      owner: owner.trim(),
      allowFrom: [],
      allowDomains: allowDomain?.trim() ? [allowDomain.trim()] : [],
      roles: {},
      spaces: {},
      flatReplies: true,
    }, null, 2))
    let gcRestarted = false
    let gcWasRunning = false
    let gcRestartError: string | undefined
    if (isMain) {
      const gcOutcome = mainChannelsRestartOutcome(await hardRestartMarveenChannels())
      gcRestarted = gcOutcome.restarted
      gcRestartError = gcOutcome.restartError
      if (gcRestartError) logger.error({ error: gcRestartError }, 'Channel save (googlechat): channels restart FAILED')
      gcWasRunning = true
    } else {
      writeAgentChannelProvider(name, provider)
      setAgentEnabledPlugins(name, provider)
      gcWasRunning = isAgentRunning(name)
      // This is a stop -> (2s) -> start unit, so it holds the shared restart
      // slot like every other one: a context-guard rescue landing in the 2s
      // gap would start with ITS options (fresh:true) while this path
      // reported restarted:true. When a managed restart is already in
      // flight, skip loudly -- the config was written BEFORE the stop, so
      // the in-flight restart's own start picks it up (PR1014KONFIG821).
      if (gcWasRunning && !beginRestart(name)) {
        logger.info({ name }, 'Channel-config restart skipped -- a managed restart is already in flight; it will start with the new config')
      } else if (gcWasRunning) {
        try {
          const stopRes = await stopAgentProcess(name)
          if (stopRes.ok) {
            await delay(2000)
            // 'Agent is already running' here means the 60s reconcile sweep
            // raced us in the stop..start gap and started the agent with the
            // NEW config (written above, before the stop) -- the end state is
            // exactly what a restart promises, only the starter differs
            // (PR1014KONFIG821).
            const gcStartRes = await startAgentProcess(name)
            gcRestarted = gcStartRes.ok || gcStartRes.error === 'Agent is already running'
          }
        } finally {
          endRestart(name)
        }
      }
    }
    return { status: 200, body: { ok: true, botName: 'Google Chat', restarted: gcRestarted, wasRunning: gcWasRunning, ...(gcRestartError ? { restartError: gcRestartError, restartCommand: channelsRestartCommand() } : {}) } }
  }

  const { botToken, appToken, channelId, extra, allowFrom } = data as { botToken: string; appToken?: string; channelId?: string; extra?: unknown; allowFrom?: unknown }
  if (!botToken?.trim()) { return { status: 400, body: { error: 'botToken is required' } } }
  // Each token goes into the channel .env as one KEY=value line (ENVTEAMSNAME1028); refused before any network check.
  if (![botToken, appToken ?? '', channelId ?? ''].every((v) => typeof v === 'string' && isSingleLineEnvValue(v.trim()))) {
    return { status: 400, body: { error: 'A token nem tartalmazhat sortörést' } }
  }

  // AGENTEXTRACH1006: `extra: true` connects this provider NEXT TO the
  // agent's primary channel instead of replacing it. The primary's
  // channelProvider and enabledPlugins stay untouched; the provider is
  // appended to agent-config extraChannels and the launcher co-listens.
  const asExtra = extra === true
  if (asExtra) {
    if (isMain) { return { status: 400, body: { error: 'The main agent co-listens through CHANNEL_PLUGINS_EXTRA in .env, not through extraChannels' } } }
    if (resolveAgentProvider(name) === provider) { return { status: 400, body: { error: `${provider} is already this agent's primary channel` } } }
  }
  // Optional explicit allowlist (AGENTEXTRACH1006): a non-empty list of user
  // ids writes dmPolicy 'allowlist' instead of 'pairing', so an operator
  // wiring a known owner does not have to pair by hand. Anything that is not
  // a plain id is refused rather than written into an access policy.
  let accessAllowFrom: string[] | null = null
  if (allowFrom !== undefined) {
    if (!Array.isArray(allowFrom) || allowFrom.length === 0 || !allowFrom.every(v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v))) {
      return { status: 400, body: { error: 'allowFrom must be a non-empty array of user ids' } }
    }
    accessAllowFrom = [...new Set(allowFrom as string[])]
  }

  // Discord-specific channelId guard: the dashboard ships the channel where
  // the bot will post by default; without it the plugin spins up but cannot
  // resolve a default channel, and on the main Marveen agent the missing
  // value would still trigger hardRestartMarveenChannels and bounce the
  // live session for no useful reason. Reject before any state write.
  if (provider === 'discord') {
    const cidCheck = validateDiscordChannelId(channelId)
    if (!cidCheck.ok) { return { status: 400, body: { error: cidCheck.error } } }
  }

  const channelProvider = getProvider(provider)
  const validation = await channelProvider.validateToken(botToken.trim())
  if (!validation.ok) { return { status: 400, body: { error: validation.error || 'Invalid token' } } }

  const dupeOwner = findBotTokenDuplicate(provider, botToken.trim(), name)
  if (dupeOwner) {
    return { status: 409, body: { error: `This bot token is already used by agent "${dupeOwner}". Each agent needs its own bot token to avoid getUpdates conflicts.` } }
  }
  // INVITELINKLIST1201: the name getMe just gave is kept for the invite link and the channel tab.
  if (provider === 'telegram') primeTelegramBotName(name, botToken.trim(), validation.botName)

  // MCPTOKEN807: a token reused from a PREVIOUS install (webhook bound, or a
  // poller still running elsewhere) passes getMe and the local dupe check,
  // then kills the plugin at runtime with an opaque -32000. Probe at save
  // time and answer with the remedy. Skipped when re-saving the token this
  // agent already runs with -- its OWN live poller would read as busy.
  // INSTTGPOLLWARN1119: whether another install polls this bot cannot be checked from here; a new Telegram token's
  // save says so (pollerNote), and is not blocked by it.
  let pollerNote = false
  if (provider === 'telegram') {
    const preEnvPath = join(isMain ? channelStateDir(provider) : channelStateDir(provider, agentDir(name)), '.env')
    const currentToken = readChannelToken(provider, preEnvPath)
    if (botToken.trim() !== currentToken) {
      const busyCheck = await checkTelegramTokenBusy(botToken.trim())
      if (busyCheck.busy) { return { status: 409, body: { error: busyCheck.error } } }
      pollerNote = true
    }
  }

  if (provider === 'slack' && !isManagedSettingsReady()) {
    const displayName = readAgentDisplayName(name) || name
    return { status: 409, body: {
      error: 'managed-settings-missing',
      sudoCommand: getManagedSettingsSudoCommand(),
      slackAppManifest: generateSlackAppManifest(displayName),
      slackAppInstructions: getSlackAppSetupInstructions(),
    } }
  }

  // Main agent's channel state lives under ~/.claude/channels/<provider>,
  // sub-agents under agents/<name>/.claude/channels/<provider>.
  const stateDir = isMain ? channelStateDir(provider) : channelStateDir(provider, agentDir(name))
  mkdirSync(stateDir, { recursive: true })
  const tokenKey = provider === 'slack' ? 'SLACK_BOT_TOKEN'
    : provider === 'discord' ? 'DISCORD_BOT_TOKEN'
    : 'TELEGRAM_BOT_TOKEN'
  let envContent = `${tokenKey}=${botToken.trim()}\n`
  if (provider === 'slack' && appToken?.trim()) {
    envContent += `SLACK_APP_TOKEN=${appToken.trim()}\n`
  }
  if (provider === 'discord' && channelId?.trim()) {
    envContent += `DISCORD_CHANNEL_ID=${channelId.trim()}\n`
  }
  atomicWriteFileSync(join(stateDir, '.env'), envContent, { mode: 0o600 })
  atomicWriteFileSync(join(stateDir, 'access.json'), JSON.stringify({
    dmPolicy: accessAllowFrom ? 'allowlist' : 'pairing',
    allowFrom: accessAllowFrom ?? [],
    groups: {},
    pending: {},
  }, null, 2))

  // Main agent doesn't have an agent-config.json or enabled-plugins entry
  // (the channels session reuses the system claude install), so skip the
  // sub-agent-specific bookkeeping. Restart goes through the dedicated
  // marveen-channels helper instead of the agent process lifecycle.
  let restarted = false
  let wasRunning = false
  let restartError: string | undefined
  if (isMain) {
    const outcome = mainChannelsRestartOutcome(await hardRestartMarveenChannels())
    restarted = outcome.restarted
    restartError = outcome.restartError
    if (restartError) logger.error({ error: restartError }, 'Channel save: channels restart FAILED')
    wasRunning = true
  } else {
    if (asExtra) {
      writeAgentExtraChannels(name, [...readAgentExtraChannels(name), provider])
    } else {
      writeAgentChannelProvider(name, provider)
      // A Codex agent has no Claude channel plugin to enable; the dashboard's bridge serves its bot.
      if (!codexChannelSkipsPluginEnable(engine)) setAgentEnabledPlugins(name, provider)
    }
    if (provider === 'telegram') sendWelcomeMessage(name, botToken.trim()).catch(() => {})
    wasRunning = isAgentRunning(name)
    // Same restart-slot discipline as the GC branch above: this too is a
    // stop -> (2s) -> start unit; skip loudly when a managed restart is in
    // flight (the pre-stop config write means that restart's start already
    // yields the new provider config).
    if (wasRunning && !beginRestart(name)) {
      logger.info({ name }, 'Channel-config restart skipped -- a managed restart is already in flight; it will start with the new config')
    } else if (wasRunning) {
      try {
        const stopRes = await stopAgentProcess(name)
        if (stopRes.ok) {
          await delay(2000)
          const startRes = await startAgentProcess(name)
          // Same reconcile-race as the GC branch above: an 'already running'
          // start after our own stop means the agent IS up with the new
          // provider config (PR1014KONFIG821).
          restarted = startRes.ok || startRes.error === 'Agent is already running'
        }
      } finally {
        endRestart(name)
      }
    }
  }

  return { status: 200, body: { ok: true, botName: validation.botName, restarted, wasRunning, ...(restartError ? { restartError, restartCommand: channelsRestartCommand() } : {}), ...(asExtra ? { extra: true } : {}), ...(pollerNote ? { pollerNote: true } : {}) } }
}

export async function tryHandleAgents(ctx: RouteContext, webDir: string): Promise<boolean> {
  const { req, res, path, method, url } = ctx

  // CODEXCONFHATAR1212: the owner's review of the engine boundary store: the agents whose boundary waits for
  // confirmation, and the values the one-time move carried over from the agents' old files. Names and values only.
  if (path === '/api/engine-boundary/review' && method === 'GET') {
    if (!mayActInternally(ctx.auth, req, 'engine_boundary_review', 'engine boundary review read')) {
      refuseOwner(res, 'The engine boundary review needs the dashboard login (an owner session).')
      return true
    }
    const store = readEngineBoundaryStore()
    if (!store.ok) { json(res, { error: 'The engine boundary store is unreadable' }, 500); return true }
    json(res, engineBoundaryReview(store))
    return true
  }

  // CODEXMODELPICK1214: the Codex models and efforts the agent forms offer as drop-downs. GET /api/codex/models, with
  // ?agent=<name> from the editor: that agent's own Codex home first, else the dashboard's own (CODEX_HOME or ~/.codex).
  // No path comes from the request; only the listed models' slug, name and efforts, the source kind and fetched_at
  // leave the server (codex-models.ts). Owner-only: the install home is the owner's signed-in Codex folder.
  if (path === '/api/codex/models' && method === 'GET') {
    if (!mayActInternally(ctx.auth, req, 'codex_models', 'Codex model list read')) {
      refuseOwner(res, 'The Codex model list needs the dashboard login (an owner session).')
      return true
    }
    let agentHome: string | null = null
    const agent = url.searchParams.get('agent')
    if (agent !== null && agent !== '') {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(agent) || isMainChannelsAgent(agent) || !existsSync(agentDir(agent))) {
        json(res, { error: 'Agent not found' }, 404)
        return true
      }
      const engineConfig = readAgentEngineConfigSafe(agent)
      if (engineConfig.engine === 'codex' && engineConfig.codexConfigDir) agentHome = engineConfig.codexConfigDir
    }
    json(res, codexModelList(agentHome, installCodexHome()))
    return true
  }

  // Lists every model the dashboard is willing to serve up to an agent.
  // Claude IDs are static. DeepSeek is gated behind a vault secret because
  // the agent-process launcher reads the key from there at start time --
  // surfacing the option in the UI without the key would let the operator
  // pick a model that 401s on first prompt.
  //
  // NOTE: loadAvailableModels() in web/app.js consumes only `deepseek` and
  // `openrouter` from this payload -- the Claude options are static <option>
  // elements in web/index.html (wizard + edit panel). The `claude` array is
  // therefore an API-only listing today; keep it in sync with those options so
  // a client that does read it (or a future refactor that drops the static
  // markup) does not silently offer a stale set.
  if (path === '/api/models/available' && method === 'GET') {
    const hasDeepseek = getSecret('DEEPSEEK_API_KEY') !== null
    // Direct MiniMax API (bypasses the OpenRouter markup) -- same gating pattern.
    const hasMinimax = getSecret('MINIMAX_API_KEY') !== null
    // OpenRouter is gated behind the vault key, same as DeepSeek: surfacing the
    // options without the key would let the operator pick a model that 401s.
    const hasOpenRouter = getSecret('openrouter-fleet-key') !== null
    const orCatalog = loadOpenRouterCatalog()
    // PICKERCLIKAPU923: the INSTALLED CLI decides which Claude ids are
    // launchable (2.1.110, the customer pin, answers 400 unrecognized_model on
    // claude-fable-5-1 and claude-opus-5-5). Fail-OPEN when unmeasured: the
    // client keeps every option and shows an "unmeasured" label instead.
    const cli = await measureClaudeCliVersion()
    const claudeSupport = claudeSupportForCli(cli.version)
    json(res, {
      cli: { version: cli.version, measuredAt: cli.measuredAt, error: cli.error, source: cli.source },
      claudeSupport,
      claude: CLAUDE_PICKER_MODELS.map(({ id, label, minCli }) => (minCli ? { id, label, minCli } : { id, label })),
      deepseek: hasDeepseek
        ? [
            { id: 'deepseek-v4-pro', label: 'DeepSeek-V4-Pro (1M kontextus, erősebb)' },
            { id: 'deepseek-v4-flash', label: 'DeepSeek-V4-Flash (1M kontextus, gyorsabb/olcsóbb)' },
          ]
        : [],
      deepseekConfigured: hasDeepseek,
      // Direct MiniMax API -- native Anthropic-compatible endpoint (no OpenRouter markup).
      // Model id verified live against the real endpoint before this list is trusted;
      // see agent-provider-env.test.ts + the marveen kanban card 964a9567.
      minimax: hasMinimax ? [{ id: 'minimax-m3', label: 'MiniMax M3 (közvetlen API)' }] : [],
      minimaxConfigured: hasMinimax,
      // OpenRouter tiers for the model picker. `auto` per tier feeds the "Auto"
      // mode (stored as `openrouter-auto:<tierKey>`, resolved weekly-fresh at
      // launch); `manual` (2 ids) feeds the "Manual" mode.
      openrouter: hasOpenRouter
        ? {
            updated: orCatalog.updated,
            tiers: orCatalog.tiers.map(t => ({
              key: t.key,
              label: t.label,
              autoId: `openrouter-auto:${t.key}`,
              auto: t.auto,
              manual: t.manual,
            })),
          }
        : null,
      // User-curated manual models (ticked in the main agent's browse popup).
      // Feeds the "OpenRouter - kézi" optgroup in every agent's model dropdown.
      openrouterManual: hasOpenRouter ? loadCuratedManual() : [],
      openrouterConfigured: hasOpenRouter,
      // Custom Anthropic-compatible providers defined in store/custom-providers.json.
      customProviders: listCustomProviders(),
      // HOSTINGERSUBAGENTAUTH1122: the create form's warning and router preselection.
      subAgentAuth: readSubAgentAuthAdvice(),
    })
    return true
  }

  // Curated manual-model list read/toggle. Curation is main-agent-only in the UI
  // (the browse popup is hidden for sub-agents), but the API just gates on the
  // vault key; the ticked set is shared across all agents' dropdowns.
  if (path === '/api/openrouter/manual' && method === 'GET') {
    if (getSecret('openrouter-fleet-key') === null) {
      json(res, { error: 'OpenRouter not configured' }, 403)
      return true
    }
    json(res, { models: loadCuratedManual() })
    return true
  }
  if (path === '/api/openrouter/manual' && method === 'POST') {
    // OWNERGATE3-1104: rewrites the curated manual OpenRouter model list, which every agent's model dropdown offers
    // (and so which paid models the fleet can be switched to); owner-only, before the body is read.
    if (!mayActInternally(ctx.auth, req, 'openrouter_list', 'curated OpenRouter model list changed')) {
      refuseOwner(res, 'Changing the curated OpenRouter model list needs the dashboard login (an owner session).')
      return true
    }
    if (getSecret('openrouter-fleet-key') === null) {
      json(res, { error: 'OpenRouter not configured' }, 403)
      return true
    }
    const body = await readBody(req)
    const { id, name, checked } = JSON.parse(body.toString()) as { id?: string; name?: string; checked?: boolean }
    if (!id || typeof id !== 'string') { json(res, { error: 'id is required' }, 400); return true }
    const models = checked ? addCuratedManual(id, name || id) : removeCuratedManual(id)
    json(res, { ok: true, models })
    return true
  }

  // Full OpenRouter model list for the manual "browse all" picker popup.
  // Gated behind the vault key like the tier group. The upstream /models list
  // is public; the module caches it for 6h.
  if (path === '/api/openrouter/models' && method === 'GET') {
    if (getSecret('openrouter-fleet-key') === null) {
      json(res, { error: 'OpenRouter not configured' }, 403)
      return true
    }
    try {
      const models = await fetchAllOpenRouterModels(Date.now())
      json(res, { models })
    } catch (err) {
      logger.warn({ err }, 'openrouter models list fetch failed')
      json(res, { error: 'Could not fetch OpenRouter models' }, 502)
    }
    return true
  }

  if (path === '/api/agents' && method === 'GET') {
    jsonMaybeGzip(req, res, listAgentSummaries())
    return true
  }

  // Live activity panel: per-agent "what is it doing right now". Read-only,
  // polled by the dashboard every 3s; uses the same pane-state detector as the
  // scheduler (detectPaneState) and returns the last few output lines as a tail.
  // Includes the main agent's channels session so the operator sees the whole
  // fleet, not just sub-agents. Restored after #226 dropped this route while the
  // frontend kept calling /api/agents/activity (which then 404'd the panel).
  if (path === '/api/agents/activity' && method === 'GET') {
    const tailOf = (pane: string | null): string[] =>
      pane === null
        ? []
        : pane
            .split('\n')
            .map(l => l.replace(/\s+$/, ''))
            .filter(l => l.trim().length > 0)
            .slice(-8)

    // The permission mode the agent is sitting in. Every mode counts as idle
    // for delivery, so `state` alone cannot distinguish "working normally" from
    // "will stop at its first tool call waiting for an approval nobody is
    // watching for" -- an agent spent hours in the second case on 2026-07-27
    // while the dashboard showed it as perfectly idle.
    const modeOf = (running: boolean, pane: string | null): string | null =>
      running && pane !== null ? detectPermissionMode(pane) : null

    // Background (sub-)agents listed under the footer. `state` stays the main
    // thread's own state; the dashboard shows "sub-agents working" only when the
    // main thread is idle and this says some are running. null = no block in the
    // recognised shape, so nothing is claimed.
    const bgAgentsOf = (running: boolean, pane: string | null): { total: number; running: number; queued: number } | null =>
      running && pane !== null ? detectBackgroundAgents(pane) : null

    const now = Date.now()
    if (activityCache && now - activityCache.at >= 0 && now - activityCache.at < ACTIVITY_CACHE_TTL_MS) {
      jsonMaybeGzip(req, res, activityCache.entries)
      return true
    }

    const entries: Array<{ name: string; isMain: boolean; running: boolean; state: string; mode: string | null; bgAgents: { total: number; running: number; queued: number } | null; tail: string[] }> = []

    withTmuxBatch(() => {
      const agents = withoutMainAgent(listAgentNames()).map(name => {
        const host = readAgentRemoteHost(name)
        return { name, host, runState: agentRunStateCached(name, host != null) }
      })
      prefetchPaneCaptures([MAIN_CHANNELS_SESSION, ...agents
        .filter(({ host, runState }) => host == null && runState === 'running')
        .map(({ name }) => agentSessionName(name))])
      // Main agent runs in the --channels session, not agent-<name>.
      {
        const mainPane = capturePane(MAIN_CHANNELS_SESSION)
        const running = mainPane !== null
        const mainPaneCommand = running ? paneCurrentCommand(MAIN_CHANNELS_SESSION) : null
        entries.push({
          name: MAIN_AGENT_ID,
          isMain: true,
          running,
          state: paneActivityLabel(running, mainPane, mainPaneCommand),
          mode: modeOf(running, mainPane),
          bgAgents: bgAgentsOf(running, mainPane),
          tail: tailOf(mainPane),
        })
      }

      for (const { name, host, runState } of agents) {
        // Remote agents: resolve run state + pane through the short-TTL caches so
        // this 3s-polled endpoint never blocks the event loop on an ssh timeout.
        const running = runState === 'running'
        let pane: string | null = null
        if (running) {
          pane = host
            ? remotePaneCache.getOrRefresh(name, Date.now(), () => capturePane(agentSessionName(name), host), null)
            : capturePane(agentSessionName(name))
        }
        const paneCommand = running && !host ? paneCurrentCommand(agentSessionName(name)) : null
        const state = runState === 'unreachable' ? 'unreachable' : paneActivityLabel(running, pane, paneCommand, host ? null : agentSessionName(name))
        entries.push({ name, isMain: false, running, state, mode: modeOf(running, pane), bgAgents: bgAgentsOf(running, pane), tail: tailOf(pane) })
      }
    })

    // Stamped after the compute: under load one compute can take most of the TTL itself.
    activityCache = { at: Date.now(), entries }
    jsonMaybeGzip(req, res, entries)
    return true
  }

  // Per-agent status: what each agent is on, since when, and how long since it
  // last did anything. Sits BESIDE /api/agents/activity (which stays unchanged);
  // that one answers "is it working", this one answers "on what, and since when".
  //
  // All I/O is here; the derivation is the pure deriveAgentStatus so the rules
  // stay unit-testable. Deliberately no completion percentage -- see agent-status.ts.
  if (path === '/api/agents/status' && method === 'GET') {
    const nowSec = Math.floor(Date.now() / 1000)
    const cards = getAgentCurrentCards()
    const messages = getAgentMessageActivity()
    // Count tool calls from the moment the current work started, so the number
    // answers "how much has it done on THIS", not "how busy was it today".
    const workStart: Record<string, number | null> = {}
    for (const [agent, card] of Object.entries(cards)) workStart[agent] = card.enteredStatusAt
    for (const [agent, m] of Object.entries(messages)) {
      if (workStart[agent] == null) workStart[agent] = m.lastInboundAt
    }
    const tools = getAgentToolActivity(AGENT_STATUS_THRESHOLDS.TOOL_DATA_WINDOW_SEC, workStart)

    const signalsFor = (name: string, isMain: boolean, running: boolean, pane: string | null, runState: string, paneCommand: string | null = null, session: string | null = null): AgentStatusSignals => {
      const paneLabel = runState === 'unreachable' ? 'unreachable' : paneActivityLabel(running, pane, paneCommand, session)
      const tool = tools[name]
      const msg = messages[name]
      return {
        agent: name,
        isMain,
        running,
        paneState: paneLabel,
        // Passed through uninterpreted -- no state is derived from it. See the
        // permissionMode note in agent-status.ts for why.
        permissionMode: running && pane !== null ? detectPermissionMode(pane) : null,
        toolDataAvailable: tool !== undefined,
        toolCallsSinceStart: tool?.sinceWork ?? 0,
        lastToolCallAt: tool?.lastAt ?? null,
        lastInboundAt: msg?.lastInboundAt ?? null,
        lastOutboundAt: msg?.lastOutboundAt ?? null,
        lastInboundSubject: msg?.lastInboundSubject ?? null,
        currentCard: cards[name] ?? null,
        nowSec,
      }
    }

    const rows: AgentStatusRow[] = []
    withTmuxBatch(() => {
      const agents = withoutMainAgent(listAgentNames()).map(name => {
        const host = readAgentRemoteHost(name)
        return { name, host, runState: agentRunStateCached(name, host != null) }
      })
      prefetchPaneCaptures([MAIN_CHANNELS_SESSION, ...agents
        .filter(({ host, runState }) => host == null && runState === 'running')
        .map(({ name }) => agentSessionName(name))])
      {
        const mainPane = capturePane(MAIN_CHANNELS_SESSION)
        const running = mainPane !== null
        const mainPaneCommand = running ? paneCurrentCommand(MAIN_CHANNELS_SESSION) : null
        rows.push(deriveAgentStatus(signalsFor(MAIN_AGENT_ID, true, running, mainPane, running ? 'running' : 'stopped', mainPaneCommand)))
      }
      for (const { name, host, runState } of agents) {
        const running = runState === 'running'
        let pane: string | null = null
        if (running) {
          pane = host
            ? remotePaneCache.getOrRefresh(name, Date.now(), () => capturePane(agentSessionName(name), host), null)
            : capturePane(agentSessionName(name))
        }
        const paneCommand = running && !host ? paneCurrentCommand(agentSessionName(name)) : null
        rows.push(deriveAgentStatus(signalsFor(name, false, running, pane, runState, paneCommand, host ? null : agentSessionName(name))))
      }
    })

    jsonMaybeGzip(req, res, rows)
    return true
  }

  if (path === '/api/agents/model-suggest' && method === 'POST') {
    // Collect runtime signals once, then classify per agent.
    // I/O is centralised here; the classifier (model-suggest.ts) stays pure.

    // Token usage: per-agent average CONTEXT carried per call over the last 30
    // days -- input + cache-read + cache-creation, not totalInput alone.
    //
    // totalInput is SUM(input_tokens): the uncached remainder only. On a
    // long-lived session nearly the whole context arrives as cache reads, so
    // that remainder is a rounding error, and the classifier read it as a tiny
    // context. MEASURED 2026-09-17 on the live install: 2.9 tokens/call over 30
    // days (17,325 calls) against a true 354,271 -- and the main agent was
    // therefore advised to DOWNGRADE to Sonnet, the opposite of what its own
    // threshold means. Same defect family as the transcript-root blind spots
    // (SCHEDLOST914, TOKENVAK915, GATEVAK917): a measurement that reads a real
    // number from the wrong place and so never looks broken.
    //
    // getTokenSummary().totalInput itself stays as it is: the token-usage
    // dashboard shows the four columns separately and wants the raw one.
    const thirtyDaysAgo = Math.floor(Date.now() / 1000) - 30 * 24 * 3600
    const tokenSummaries = getTokenSummary(thirtyDaysAgo)
    const tokenMap = contextAvgPerCallMap(tokenSummaries)

    // Kanban: OPEN and urgent/high card counts per assignee.
    //
    // status <> 'done' is the point: archived_at IS NULL alone counts finished
    // cards as open, because a done card is only archived by the 7-day sweep
    // (and a level-1 autonomy setting can stop even that). MEASURED 2026-09-17
    // on the live install: the main agent showed "14 aktív kártya, ebből 6
    // sürgős/magas" while it actually had 8 open and 2 urgent/high -- 6 of the
    // 14 were done, and 4 of the 6 urgent ones were done. kanbanUrgentCount >= 2
    // is an Opus signal, so the inflated count feeds the suggestion directly;
    // that day it happened not to flip the verdict, which is luck, not
    // correctness. Same family as the token signal fixed in the same commit
    // range: a real number measured over the wrong set.
    const db = getDb()
    const kanbanRows = db.prepare(KANBAN_LOAD_SQL).all() as KanbanLoadRow[]
    const kanbanMap = kanbanLoadMap(kanbanRows)

    // Scheduled-round frequency: rounds that ACTUALLY REACHED THE MODEL, per
    // day, averaged over a window. The cron sum this replaces counted intent,
    // and a precheck-style task that skips without invoking the model inflated
    // it by more than an order of magnitude -- see DELIVERED_RUNS_SQL for the
    // measurement. The classifier reads this as "how busy is the agent", so an
    // inflated value argues for a smaller model on the strength of free rounds.
    const deliveredSince = Date.now() - DELIVERED_RUNS_WINDOW_DAYS * 24 * 60 * 60 * 1000
    const schedFreqMap = (() => {
      try {
        const rows = db.prepare(DELIVERED_RUNS_SQL).all(deliveredSince) as DeliveredRunsRow[]
        return deliveredRunsPerDayMap(rows)
      } catch {
        // task_runs may be empty or mid-migration; no signal beats a wrong one
        return new Map<string, number>()
      }
    })()

    // MCP server count: read the agent's own .mcp.json. agentConfigRoot, not
    // agentDir: the MAIN agent runs in PROJECT_ROOT, not agents/<name>, so the
    // bare agentDir read returned a structural 0 for it (measured 2026-10-05:
    // panel said "0 MCP szerver -- minimalis integracio" while three servers
    // were loaded and two declared in the project .mcp.json). Same blind spot
    // GATECTX910 fixed for contextTokens a few lines below; this field was
    // simply left out of that fix. 0 MCP servers is a Haiku signal, so the
    // false zero argued for a downgrade.
    function mcpServerCount(agentName: string): number {
      const mcpPath = join(agentConfigRoot(agentName), '.mcp.json')
      if (!existsSync(mcpPath)) return 0
      try {
        const cfg = JSON.parse(readFileSync(mcpPath, 'utf-8')) as { mcpServers?: Record<string, unknown> }
        return Object.keys(cfg.mcpServers ?? {}).length
      } catch { return 0 }
    }

    const cliSupport = claudeSupportForCli(cachedClaudeCliVersion())
    const names = withoutMainAgent(listAgentNames())
    const results = [MAIN_AGENT_ID, ...names].map(name => {
      const dir = agentDir(name)
      // MODELSUGGESTOWNTEXT1219: not the shared rules; they alone hold two Opus keywords, so every agent read as Opus.
      const claudeMd = agentOwnText(readFileOr(join(dir, 'CLAUDE.md'), ''))
      const personaPath = join(PROJECT_ROOT, 'personas', `${name}.md`)
      const personaMd = existsSync(personaPath) ? readFileSync(personaPath, 'utf-8') : ''
      const personaText = [claudeMd, personaMd].filter(Boolean).join('\n')
      // MODELLATEST1223: an agent that follows the newest model is judged by the one its next start brings, so the
      // analysis never proposes a change that happens by itself.
      // Not for the main agent (as in model-fallback-runner.ts): its launch does not follow a stored "latest" choice,
      // and readFleetAgentModel reads what that launch reads.
      const latest = name === MAIN_AGENT_ID ? null : agentLatestModel(name)
      const currentModel = latest ? newestForChoice(latest.choice, cachedClaudeCliVersion()) : readFleetAgentModel(name)
      // GATECTX910: read the transcript where the session actually writes it.
      // The bare `dir` read had two blind spots: an agent with an isolated
      // config root (CLAUDE_CONFIG_DIR) read as a false 0, and the MAIN agent
      // -- which runs in PROJECT_ROOT, not agents/<name> -- always read as 0
      // (measured live 2026-09-10: contextTokens null on the listing's own
      // main row for the same reason). resolveTranscriptLocation answers both,
      // and is what the activeModel read above already uses.
      const transcript = resolveTranscriptLocation(name)
      const contextTokens = readContextTokensFromProjectDir(transcript.workingDir, transcript.configDir) ?? 0

      const kanban = kanbanMap.get(name)
      const signals: AgentSignals = {
        contextAvgPerCall: tokenMap.has(name) ? tokenMap.get(name) : undefined,
        kanbanOpenCount: kanban?.open,
        kanbanUrgentCount: kanban?.urgent,
        scheduledFreqPerDay: schedFreqMap.has(name) ? schedFreqMap.get(name) : undefined,
        mcpServerCount: mcpServerCount(name),
      }

      return suggestForAgent(name, currentModel, personaText, contextTokens, signals, cliSupport)
    })
    json(res, { results })
    return true
  }

  if (path === '/api/agents' && method === 'POST') {
    // OWNERGATE2-1104: creates a whole agent (its dir, settings.json from a security profile, CLAUDE.md) and
    // announces it to the fleet. Gated before the CLI probe and the scaffold; the first-run setup keeps the token
    // (OWNERGATE4-1104, FIRST_RUN_PATHS 'agent-create').
    if (!mayActAsOwnerOrFirstRun(ctx.auth, req, 'agent-create')) {
      json(res, { ...OWNER_SESSION_REQUIRED, error: 'Creating an agent needs the dashboard login (an owner session).' }, 403)
      return true
    }
    const data = JSON.parse((await readBody(req)).toString())
    // CODEXUI1213: the form never sends a Codex home path; without one, the server gives the agent its own
    // (codexHomeFor, by the sanitized id createAgentFromSpec uses). An API caller's codexConfigDir still applies.
    if (data && data.engine === 'codex' && data.codexConfigDir === undefined) {
      const id = newAgentId(typeof data.name === 'string' ? data.name.trim() : '')
      if (id) data.codexConfigDir = codexHomeFor(id)
    }
    // CODEXOPEN1214 (owner decision 12-14): a new Codex agent is open by default. A create that names no codexSandbox
    // gets 'full-access' with the owner's session, and 'relay' without it (the first-run token), so the owner-only rule
    // below is unchanged. The record written is explicit, so an existing agent keeps its stored profile.
    if (data && data.engine === 'codex' && (data.codexSandbox === undefined || data.codexSandbox === null)) {
      data.codexSandbox = mayActAsOwner(ctx.auth, req) ? 'full-access' : 'relay'
    }
    // The per-agent Codex executable is the owner's alone, like a PUT of it: the first-run token may not name one.
    if (data?.codexBinary !== undefined && !mayActAsOwner(ctx.auth, req)) {
      json(res, { ...OWNER_SESSION_REQUIRED, error: 'codexBinary needs the dashboard login (an owner session).', fields: ['codexBinary'] }, 403)
      return true
    }
    if (data?.codexWebSearch !== undefined && !mayActAsOwner(ctx.auth, req)) {
      json(res, { ...OWNER_SESSION_REQUIRED, error: 'codexWebSearch needs the dashboard login (an owner session).', fields: ['codexWebSearch'] }, 403)
      return true
    }
    let engineConfig
    try {
      engineConfig = validateAgentEngine(data)
      // CODEXBINWS1216: the same rule as validateAgentEngineConfig, for the agent this create makes (by the
      // sanitized id createAgentFromSpec uses), before anything is written.
      if (engineConfig.codexBinary !== undefined) {
        const id = newAgentId(typeof data.name === 'string' ? data.name.trim() : '')
        refuseAgentWritableCodexBinary(engineConfig.codexBinary, [id ? agentDir(id) : null, engineConfig.codexConfigDir])
      }
    }
    catch (err) { json(res, { error: (err as Error).message }, 400); return true }
    if (engineConfig.codexWebSearch && !codexWebSearchOnThisSystem()) {
      json(res, { error: CODEX_WEB_SEARCH_MACOS_ONLY, code: 'web_search_macos_only' }, 409)
      return true
    }
    // 'full-access' is the owner's alone: the first-run token that may create an agent above may not create one
    // without a sandbox, whether it asks for it or not.
    if (engineConfig.engine === 'codex' && engineConfig.codexSandbox === 'full-access' && !mayActAsOwner(ctx.auth, req)) {
      json(res, { ...OWNER_SESSION_REQUIRED, error: CODEX_FULL_ACCESS_OWNER_ONLY, fields: ['codexSandbox'] }, 403)
      return true
    }
    // CODEXSEARCHTAINT1224: the PUT's version check, before anything of the new agent is read or written.
    if (engineConfig.codexWebSearch && await refuseOldCodexForWebSearch(res, engineConfig.codexBinary)) return true
    // The engine travels as its own argument, so only this owner route can create a codex agent: the approved
    // agent_create path (agent-create-approval.ts) passes none and always creates a claude agent.
    const result = await createAgentFromSpec(data, { engineConfig, explicit: data.engine !== undefined || data.codexConfigDir !== undefined })
    json(res, result.body, result.status)
    return true
  }

  const avatarUploadMatch = path.match(/^\/api\/agents\/([^/]+)\/avatar$/)
  if (avatarUploadMatch && method === 'POST') {
    const name = decodeURIComponent(avatarUploadMatch[1])
    // A name agentDir()'s safeJoin would throw on (traversal) is a plain 404, not a 500 + error log.
    if (!AGENT_NAME_RE.test(name) || !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }

    const body = await readBody(req)
    const contentType = req.headers['content-type'] || ''

    for (const ext of ['.png', '.jpg', '.jpeg', '.webp']) {
      const p = join(agentDir(name), `avatar${ext}`)
      if (existsSync(p)) unlinkSync(p)
    }

    if (contentType.includes('application/json')) {
      const { galleryAvatar } = JSON.parse(body.toString()) as { galleryAvatar: string }
      if (!galleryAvatar) { json(res, { error: 'No avatar specified' }, 400); return true }
      if (galleryAvatar.includes('..') || galleryAvatar.includes('/') || galleryAvatar.includes('\\')) {
        json(res, { error: 'Invalid avatar name' }, 400); return true
      }
      const srcPath = join(webDir, 'avatars', galleryAvatar)
      if (!existsSync(srcPath)) { json(res, { error: 'Avatar not found' }, 404); return true }
      const ext = extname(galleryAvatar) || '.png'
      const destPath = join(agentDir(name), `avatar${ext}`)
      copyFileSync(srcPath, destPath)
      sendAvatarChangeMessage(name, destPath).catch(() => {})
      const gromzo = pushSavedAvatar(name, ctx.auth, req, () => readFileSync(srcPath))
      json(res, gromzo ? { ok: true, gromzo } : { ok: true })
      return true
    } else {
      const { file } = parseMultipart(body, contentType)
      if (!file) { json(res, { error: 'No file uploaded' }, 400); return true }
      const ext = extname(file.name) || '.png'
      const destPath = join(agentDir(name), `avatar${ext}`)
      writeFileSync(destPath, file.data)
      sendAvatarChangeMessage(name, destPath).catch(() => {})
      const gromzo = pushSavedAvatar(name, ctx.auth, req, () => file.data)
      json(res, gromzo ? { ok: true, gromzo } : { ok: true })
      return true
    }
  }

  if (avatarUploadMatch && method === 'GET') {
    const name = decodeURIComponent(avatarUploadMatch[1])
    // A traversal name gets the plain 404 below, not a thrown 500 from agentDir().
    const avatarPath = AGENT_NAME_RE.test(name) ? findAvatarForAgent(name) : null
    // 1h client cache: see /api/marveen/avatar for the staleness trade-off.
    // AVATARSROUTE1203: behind the login, and the agent writes its own folder: only a real image file under agents/ goes
    // out (the base is the agents directory, so a symlinked agents/<name> is refused too)
    if (avatarPath) { serveContainedFile(req, res, AGENTS_BASE_DIR, avatarPath, 'image', { cacheSeconds: 3600 }); return true }
    res.writeHead(404); res.end()
    return true
  }

  // GET /api/agents/:name/channels/slack/manifest
  const manifestMatch = path.match(/^\/api\/agents\/([^/]+)\/channels\/slack\/manifest$/)
  if (manifestMatch && method === 'GET') {
    const name = decodeURIComponent(manifestMatch[1])
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const displayName = readAgentDisplayName(name) || name
    json(res, {
      manifest: generateSlackAppManifest(displayName),
      instructions: getSlackAppSetupInstructions(),
    })
    return true
  }

  // POST /api/agents/:name/channels/slack/smoke-test
  const smokeTestMatch = path.match(/^\/api\/agents\/([^/]+)\/channels\/slack\/smoke-test$/)
  if (smokeTestMatch && method === 'POST') {
    const name = decodeURIComponent(smokeTestMatch[1])
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const provider = readAgentChannelProvider(name) as ChannelProviderType
    if (provider !== 'slack') { json(res, { error: 'Nem Slack provider' }, 400); return true }
    const scriptPath = join(agentDir(name), '..', '..', 'scripts', 'smoke-test-slack-channel.sh')
    if (!existsSync(scriptPath)) { json(res, { error: 'Smoke-test script nem található' }, 404); return true }
    const agentEnvPath = join(channelStateDir('slack', agentDir(name)), '.env')
    let envContent = ''
    try { envContent = readFileSync(agentEnvPath, 'utf-8') } catch { /* no .env */ }
    if (!/SLACK_SMOKE_TEST_ALLOWED=true/.test(envContent)) {
      json(res, { error: 'SLACK_SMOKE_TEST_ALLOWED=true nincs beállítva az agent .env-jében' }, 403)
      return true
    }
    json(res, await runSlackSmokeTest(scriptPath, name))
    return true
  }

  // POST /api/agents/:name/channel/reconnect
  const reconnectMatch = path.match(/^\/api\/agents\/([^/]+)\/channel\/reconnect$/)
  if (reconnectMatch && method === 'POST') {
    const name = decodeURIComponent(reconnectMatch[1])
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) {
      json(res, { error: 'Agent not found' }, 404); return true
    }
    if (name !== MAIN_AGENT_ID && !isAgentRunning(name)) {
      json(res, { error: 'Agent is not running' }, 400); return true
    }
    const result = attemptChannelMcpReconnect(name)
    json(res, result)
    return true
  }

  // GET /api/agents/:name/channel/health
  const healthMatch = path.match(/^\/api\/agents\/([^/]+)\/channel\/health$/)
  if (healthMatch && method === 'GET') {
    const name = decodeURIComponent(healthMatch[1])
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) {
      json(res, { error: 'Agent not found' }, 404); return true
    }
    json(res, getChannelHealth(name))
    return true
  }

  // POST /api/agents/:name/channels/:provider/test (legacy: /telegram/test)
  const testMatch = matchChannelRoute(path, '/test')
  if (testMatch && method === 'POST') {
    const [name, provider] = testMatch
    // SLACKMAINTEST1007: the main agent lives at the install root, not under
    // agents/<name>/, and its channel tokens (primary and co-listen alike) are
    // in the MAIN channel state dir, as the setup route below and the
    // schedule-runner's resolveBoundChannel read them. Reading agents/<main>/
    // here answered 404 "not configured", so the dashboard's Teszt button and
    // its scope warning (SLACKSCOPEJELZ1007) never worked for the main agent.
    const isMain = name === MAIN_AGENT_ID
    if (!isMain && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const stateDir = isMain ? channelStateDir(provider) : channelStateDir(provider, agentDir(name))
    const envPath = join(stateDir, '.env')
    const token = readChannelToken(provider, envPath) || (!isMain && provider === 'telegram' ? parseTelegramToken(name) : null)
    if (!token) { json(res, { error: `${provider} not configured for this agent` }, 404); return true }
    const channelProvider = getProvider(provider)
    const channelEnv = readChannelEnv(envPath, [...channelProvider.envKeys, TEAMS_SECRET_EXPIRY_KEY])
    const result = channelProvider.validateCredentials
      ? await channelProvider.validateCredentials(channelEnv)
      : await channelProvider.validateToken(token)
    const secretExpiry = provider === 'teams' ? teamsSecretExpiry(channelEnv[TEAMS_SECRET_EXPIRY_KEY]) : undefined
    if (secretExpiry?.state === 'invalid') {
      logger.warn({ agent: name, value: secretExpiry.value }, 'Teams secret expiry date is not YYYY-MM-DD; ignored')
    }
    if (result.ok) {
      json(res, {
        ok: true,
        botName: result.botName,
        ...(result.missingScopes ? { scopes: result.scopes, missingScopes: result.missingScopes } : {}),
        ...(secretExpiry ? { secretExpiry } : {}),
      })
      return true
    }
    json(res, { error: result.error, ...(secretExpiry ? { secretExpiry } : {}) }, 400)
    return true
  }

  // POST /api/agents/:name/channels/:provider (legacy: /telegram) -- setup
  const setupMatch = matchChannelRoute(path, '')
  if (setupMatch && method === 'POST') {
    const [name, provider] = setupMatch
    // A Codex agent may own only its own Telegram bot: any other provider is refused here, before the owner gate, as
    // before; the Telegram rules (allowFrom, no extra) run in setupAgentChannel (codex-channel-setup.ts).
    if (readAgentEngineConfigSafe(name).engine === 'codex' && provider !== 'telegram') {
      json(res, { error: 'Codex agents cannot own channel bindings' }, 400); return true
    }
    const isMain = name === MAIN_AGENT_ID
    // Marveen lives at PROJECT_ROOT, not under agents/marveen/ -- skip the
    // dir check for the main agent and route writes to ~/.claude/channels/.
    if (!isMain && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    // OWNERGATE2-1104: writes the channel .env (bot token) and access.json (allowFrom, owner), i.e. who may talk to
    // the agent; the main agent's channel too. The first-run setup keeps the token (customer install;
    // OWNERGATE4-1104, FIRST_RUN_PATHS 'channel-setup').
    // OWNERGATE4-1104 (review, Samu 69637): only while THIS agent's THIS channel is still unconfigured (no setting in
    // its .env, no approved sender; the same dir the write below uses, the main agent's via channelStateDir(provider)).
    // Once set up, a second setup is the owner gate: the bare shared token cannot overwrite the bot or the access list.
    const setupChDir = isMain ? channelStateDir(provider) : channelStateDir(provider, agentDir(name))
    const firstSetup = channelIsUnconfigured(setupChDir)
    if (!(firstSetup ? mayActAsOwnerOrFirstRun(ctx.auth, req, 'channel-setup') : mayActAsOwner(ctx.auth, req))) {
      refuseOwner(res, 'Setting up an agent\'s channel needs the dashboard login (an owner session).')
      return true
    }

    const data = JSON.parse((await readBody(req)).toString()) as Record<string, unknown>
    const result = await setupAgentChannel(name, provider, data)
    json(res, result.body, result.status)
    return true
  }

  // DELETE /api/agents/:name/channels/:provider (legacy: /telegram) -- remove
  if (setupMatch && method === 'DELETE') {
    const [name, provider] = setupMatch
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    // OWNERGATE2-1104: deletes the channel .env and access.json and clears the agent's channel provider, cutting the
    // owner off from the agent; owner-only.
    const byOwner = mayActAsOwner(ctx.auth, req)
    if (!byOwner && !mayActInternally(ctx.auth, req, 'agent_channel_remove', `${provider} channel of ${name} removed`)) {
      refuseOwner(res, 'Removing an agent\'s channel needs the dashboard login (an owner session).')
      return true
    }
    // TELEGRAMCODEX: a Codex agent's Telegram bridge polls with this channel's token. Stop it (its loop joined)
    // before the token goes, so no poll runs on a removed channel; a no-op when no bridge runs.
    if (provider === 'telegram') await stopTelegramCodexBridge(name)
    const stateDir = channelStateDir(provider, agentDir(name))
    const envFile = join(stateDir, '.env')
    const accessFile = join(stateDir, 'access.json')
    // the button-free path keeps the token and the access list
    const remove = byOwner ? unlinkSync : (file: string) => setAsideDeleted(file, `channel-${name}-${provider}`)
    if (existsSync(envFile)) remove(envFile)
    if (existsSync(accessFile)) remove(accessFile)
    // AGENTEXTRACH1006: removing a co-listen provider must not take the
    // primary channel with it -- only the extras list changes.
    const extras = readAgentExtraChannels(name)
    if (extras.includes(provider as ChannelProviderType)) {
      writeAgentExtraChannels(name, extras.filter(p => p !== provider))
      json(res, { ok: true, extra: true })
      return true
    }
    writeAgentChannelProvider(name, '')
    resetAgentEnabledPlugins(name)
    json(res, { ok: true })
    return true
  }

  const secGetMatch = path.match(/^\/api\/agents\/([^/]+)\/security$/)
  if (secGetMatch && method === 'GET') {
    const name = decodeURIComponent(secGetMatch[1])
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const profileId = readAgentSecurityProfile(name)
    // Resolved, not loaded: this is read on every dashboard view, and the WARN
    // belongs to the spawn that applies the profile, not to a page load.
    const resolution = resolveProfileTemplate(profileId)
    const profile = resolution.profile
    const placeholders = { HOME: homedir(), AGENT_DIR: agentDir(name) }
    json(res, {
      profile: profileId,
      // What the agent actually runs under, and why it differs.
      effectiveProfile: resolution.effective,
      fallbackReason: resolution.fallbackReason,
      label: profile.label,
      description: profile.description,
      permissionMode: profile.permissionMode,
      allow: profile.filesystem.allow.map(p => resolveProfilePlaceholders(p, placeholders)),
      deny: profile.filesystem.deny.map(p => resolveProfilePlaceholders(p, placeholders)),
    })
    return true
  }

  if (secGetMatch && method === 'PUT') {
    const name = decodeURIComponent(secGetMatch[1])
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    // APIAGENTWRITE1104: the profile rewrites the agent's settings.json (its permission mode and filesystem
    // allow/deny), so it needs the owner, not the shared access token.
    if (!mayActAsOwner(ctx.auth, req)) {
      refuseOwner(res, 'Changing an agent\'s security profile needs the dashboard login (an owner session).')
      return true
    }
    const body = await readBody(req)
    const data = JSON.parse(body.toString()) as { profile?: string }
    const requested = (data.profile || '').trim()
    if (!requested) { json(res, { error: 'profile is required' }, 400); return true }
    const profile = loadProfileTemplate(requested)
    if (profile.id !== requested) { json(res, { error: `Unknown profile: ${requested}` }, 400); return true }
    writeAgentSecurityProfile(name, requested)
    writeAgentSettingsFromProfile(name, profile)
    json(res, { ok: true, requiresRestart: isAgentRunning(name) })
    return true
  }

  // GET /api/agents/:name/transcript -- read-only tail of the agent's live
  // session log, so an operator can see whether it is working or stuck.
  //
  // TWO gates, and they answer DIFFERENT questions. This split came out of the
  // review (Szotasz, 2026-09-03): the first shape had only the allowlist, and
  // the PR's own security claim ("a decision about WHO MAY READ WHOSE
  // material") was therefore only half true. The allowlist decides WHOSE log
  // is readable. It says nothing about WHO is reading -- and `/api/*` auth is
  // a single SHARED Bearer token that every sub-agent in the fleet reads out
  // of store/.dashboard-token, by its own standing instructions, every day.
  // So without a caller-side gate, "enabling" one agent would have exposed
  // that agent's log to every holder of the fleet token.
  //
  // 1. CALLER: named principals only -- 'session' (a logged-in human) and
  //    'device' (a key enrolled to the invoking user's own device, i.e. the
  //    owner checking from his phone, which is the stated use case). The
  //    shared 'token' is refused: it is the fleet credential, not a person.
  //    'federation' is refused too -- a peer must never reach a transcript --
  //    and it could not get here anyway, the federation token is scoped to
  //    two wire endpoints. Fail-closed: anything not listed, including a
  //    missing auth, is a 403.
  // 2. TARGET: the explicit allowlist below.
  //
  // Why the caller gate is the load-bearing one: the response is NOT truncated
  // (whole events by design), plus `since` paging, so a caller who gets in can
  // walk the entire log. Adding a name to store/transcript-allowlist.json is a
  // decision about whose material becomes readable, and it is not routine
  // config -- but it is only meaningful once the reader is a person.
  //
  // An agent that is not on the list gets 403, not an empty list: an empty
  // result would let a caller enumerate which agents exist.
  const transcriptMatch = path.match(/^\/api\/agents\/([^/]+)\/transcript$/)
  if (transcriptMatch && method === 'GET') {
    const name = decodeURIComponent(transcriptMatch[1])
    // Caller gate BEFORE the 404: a shared-token holder must not be able to
    // probe which agents exist by reading the not-found/forbidden difference.
    if (!kindAllowed(ctx.auth, TRANSCRIPT_CALLER_KINDS) || localKeyAlone(ctx.auth, req)) {
      json(res, FORBIDDEN_KIND, 403)
      return true
    }
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    if (!isTranscriptAllowed(name)) {
      json(res, { error: 'Transcript access is not enabled for this agent' }, 403)
      return true
    }
    // Read where the session WRITES (TRANSCRIPTLOC1006). The working dir is
    // the row's (GH #816: the main agent runs in PROJECT_ROOT). The config
    // root is configDirFor(), the reader root the watchdogs share: it follows
    // a sub-agent's auto-provisioned agents/<name>/.claude-config and the main
    // agent's isolated or MAIN_AGENT_CONFIG_DIR root. resolveAgentConfigDir()
    // answers only what was CONFIGURED, so on an install where those roots
    // diverge it read an old session's log as if it were the live one.
    const bytesRaw = Number(url.searchParams.get('bytes'))
    const sinceRaw = url.searchParams.get('since')
    json(res, readAgentTranscript(name, {
      workingDir: resolveTranscriptLocation(name).workingDir,
      configDir: configDirFor(name),
      tailBytes: Number.isFinite(bytesRaw) && bytesRaw > 0 ? bytesRaw : undefined,
      since: sinceRaw ?? undefined,
    }))
    return true
  }

  // PUT /api/agents/:name/auto-restart -- set the per-agent auto-restart config.
  // Accepts the main orchestrator id too (auto-restart applies to it as well).
  // The body is MERGED over the stored config -- an omitted key keeps its
  // value, and a valid dailyTime or intervalHours sent alone clears the other
  // half of the schedule (see writeAutoRestartConfig) -- and the result is
  // normalized server-side, so a partial/garbled VALUE is coerced to a safe
  // config rather than rejected. An unknown KEY is a different story:
  // normalization never looks at it, so it would vanish behind a 200 -- those
  // are rejected loudly (see checkConfigPutFields).
  const autoRestartMatch = path.match(/^\/api\/agents\/([^/]+)\/auto-restart$/)
  if (autoRestartMatch && method === 'PUT') {
    const name = decodeURIComponent(autoRestartMatch[1])
    // OWNERGATE3-1104: writes store/auto-restart.json, which decides when the runner restarts this agent (the main
    // agent included), and in 'fresh' mode drops its conversation; owner-only, before the body is read. No machine
    // caller: the runner reads the store in-process, and no script or skill PUTs here.
    if (!mayActInternally(ctx.auth, req, 'agent_auto_restart', `auto-restart schedule of ${name} changed`)) {
      refuseOwner(res, 'Changing an agent\'s auto-restart schedule needs the dashboard login (an owner session).')
      return true
    }
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const body = await readBody(req)
    let data: unknown
    try { data = JSON.parse(body.toString()) } catch { json(res, { error: 'invalid JSON' }, 400); return true }
    // Legacy keys are accepted (and dropped by normalization), never stored --
    // see LEGACY_AUTO_RESTART_FIELDS for why rejecting them would break a save
    // from a dashboard page that is already open.
    const arFields = checkConfigPutFields(data, [...Object.keys(DEFAULT_AUTO_RESTART), ...LEGACY_AUTO_RESTART_FIELDS])
    if (!arFields.ok) {
      json(res, { error: arFields.message, rejected: arFields.rejected, known: Object.keys(DEFAULT_AUTO_RESTART) }, 400)
      return true
    }
    setStoreWriteActor('dashboard')
    const saved = writeAutoRestartConfig(name, data)
    json(res, { ok: true, autoRestart: saved })
    return true
  }

  // GET/PUT /api/agents/:name/context-guard -- per-agent context-guard config
  // (kanban #81). Default-off (opt-in): a GET for an agent with no store entry
  // returns the disabled defaults. PUT MERGES the body over the stored config
  // (an omitted key keeps its value -- see mergeContextGuardConfig), normalizes
  // the result, and like auto-restart rejects unknown keys instead of
  // swallowing them. Unlike auto-restart, it no longer replaces the whole row.
  const contextGuardMatch = path.match(/^\/api\/agents\/([^/]+)\/context-guard$/)
  if (contextGuardMatch && (method === 'GET' || method === 'PUT')) {
    const name = decodeURIComponent(contextGuardMatch[1])
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    if (method === 'GET') {
      json(res, { ok: true, contextGuard: readContextGuardConfig(name) })
      return true
    }
    const body = await readBody(req)
    let data: unknown
    try { data = JSON.parse(body.toString()) } catch { json(res, { error: 'invalid JSON' }, 400); return true }
    const cgFields = checkConfigPutFields(data, Object.keys(DEFAULT_CONTEXT_GUARD))
    if (!cgFields.ok) {
      json(res, { error: cgFields.message, rejected: cgFields.rejected, known: Object.keys(DEFAULT_CONTEXT_GUARD) }, 400)
      return true
    }
    // OWNERGATE3-1104 (review, Samu 69602): a direction gate. The shared token may only STRENGTHEN a guard (the main
    // agent arms other agents' guards with it, skill agent-cold-restart-guard-arming); any weakening (a switch off, a
    // threshold or a wait raised, see contextGuardWeakenings) needs the owner, on any agent, before anything is written.
    // Review (Dani 69657): strengthening is bounded too, see contextGuardTokenRefusals: with the token a switch may
    // only turn on and any other field may only go back to its shipped default (and never weaken).
    const { current: cgBefore, merged: cgAfter } = previewContextGuardMerge(name, data)
    const tokenRefused = contextGuardTokenRefusals(cgBefore, cgAfter)
    if (tokenRefused.length > 0 && !mayActInternally(ctx.auth, req, 'agent_context_guard', `context guard of ${name} changed (${tokenRefused.join(', ')})`)) {
      refuseOwner(res, `Changing ${tokenRefused.join(', ')} of an agent's context guard this way needs the dashboard login (an owner session); the access token can only turn the guard's switches on and restore the shipped defaults.`, { fields: tokenRefused })
      return true
    }
    setStoreWriteActor('dashboard')
    const saved = mergeContextGuardConfig(name, data)
    json(res, { ok: true, contextGuard: saved })
    return true
  }

  // GET /api/context-guard -- live guard status (phase + measured context pct)
  // for every agent, main included.
  if (path === '/api/context-guard' && method === 'GET') {
    json(res, { ok: true, agents: getContextGuardStatus() })
    return true
  }

  // PUT /api/agents/:name/remote -- set or clear the remote host + workdir that
  // makes this agent's tmux session run on another machine over ssh. Empty
  // strings clear the fields (revert to local). The main agent is always local.
  const remoteCfgMatch = path.match(/^\/api\/agents\/([^/]+)\/remote$/)
  if (remoteCfgMatch && method === 'PUT') {
    const name = decodeURIComponent(remoteCfgMatch[1])
    if (name === MAIN_AGENT_ID) { json(res, { error: 'Main agent is always local' }, 400); return true }
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    // APIAGENTWRITE1104: host and workdir decide on which machine, over ssh, the agent's session runs.
    if (!mayActAsOwner(ctx.auth, req)) {
      refuseOwner(res, 'Changing where an agent runs (remote host, workdir) needs the dashboard login (an owner session).')
      return true
    }
    const body = await readBody(req)
    let data: { host?: string; workdir?: string }
    try { data = JSON.parse(body.toString() || '{}') } catch { json(res, { error: 'invalid JSON' }, 400); return true }
    if (String(data.host ?? '').trim() !== '' && readAgentEngineConfigSafe(name).engine === 'codex') {
      json(res, { error: 'Codex pilot agents must run locally as the dashboard user' }, 400)
      return true
    }
    const result = writeAgentRemoteConfig(name, data.host ?? '', data.workdir ?? '')
    if (!result.ok) { json(res, { error: result.error }, 400); return true }
    // Config changed -> drop any cached status so the next poll reflects it.
    remoteRunStateCache.invalidate(name)
    remotePaneCache.invalidate(name)
    json(res, { ok: true, remoteHost: result.remote.host, remoteWorkdir: result.remote.workdir })
    return true
  }

  if (path === '/api/team/graph' && method === 'GET') {
    const nodes: Array<{
      id: string
      label: string
      role: 'main' | 'leader' | 'member'
      tagline?: string
      reportsTo: string | null
      delegatesTo: string[]
      running?: boolean
      securityProfile?: string
    }> = []
    nodes.push({
      id: MAIN_AGENT_ID,
      label: currentBotName(),
      role: 'main',
      reportsTo: null,
      delegatesTo: [],
      running: true,
    })
    for (const agentName of listAgentNames()) {
      const team = readAgentTeam(agentName)
      nodes.push({
        id: agentName,
        label: readAgentDisplayName(agentName),
        role: team.role,
        tagline: readAgentTagline(agentName),
        reportsTo: team.reportsTo,
        delegatesTo: team.delegatesTo,
        running: isAgentRunning(agentName),
        securityProfile: readAgentSecurityProfile(agentName),
      })
    }
    const knownIds = new Set(nodes.map(n => n.id))
    const edges: Array<{ from: string; to: string }> = []
    for (const n of nodes) {
      const reports = n.reportsTo && knownIds.has(n.reportsTo)
        ? n.reportsTo
        : (n.id === MAIN_AGENT_ID ? null : MAIN_AGENT_ID)
      if (reports) edges.push({ from: reports, to: n.id })
    }
    jsonMaybeGzip(req, res, { nodes, edges, mainAgentId: MAIN_AGENT_ID })
    return true
  }

  const teamMatch = path.match(/^\/api\/agents\/([^/]+)\/team$/)
  if (teamMatch && method === 'GET') {
    const name = decodeURIComponent(teamMatch[1])
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    json(res, { ...readAgentTeam(name), tagline: readAgentTagline(name) })
    return true
  }

  if (teamMatch && method === 'PUT') {
    const name = decodeURIComponent(teamMatch[1])
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    // OWNERGATE2-1104: writes the team block (trustFrom, reportsTo, delegatesTo), which decides whose messages the
    // agent treats as a trusted peer; a sub-agent must not grant itself that trust.
    if (!mayActAsOwner(ctx.auth, req)) {
      refuseOwner(res, 'Changing an agent\'s team and trust settings needs the dashboard login (an owner session).')
      return true
    }
    const body = await readBody(req)
    json(res, applyAgentTeam(name, JSON.parse(body.toString())))
    return true
  }

  // GET /api/agents/:name/channels/:provider/pending (legacy: /telegram/pending)
  const pendingMatch = matchChannelRoute(path, '/pending')
  if (pendingMatch && method === 'GET') {
    const [name, provider] = pendingMatch
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) {
      json(res, { error: 'Agent not found' }, 404)
      return true
    }
    const accessPath = resolveAccessPath(name, provider)
    const accessContent = readFileOr(accessPath, '{}')
    try {
      const access = JSON.parse(accessContent)
      const pending = access.pending || {}
      const entries = Object.entries(pending).map(([code, entry]: [string, any]) => ({
        code,
        senderId: entry.senderId,
        chatId: entry.chatId,
        createdAt: entry.createdAt,
        expiresAt: entry.expiresAt,
      }))
      json(res, entries)
    } catch {
      json(res, [])
    }
    return true
  }

  // POST /api/agents/:name/channels/:provider/approve (legacy: /telegram/approve)
  const approveMatch = matchChannelRoute(path, '/approve')
  if (approveMatch && method === 'POST') {
    const [name, provider] = approveMatch
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) {
      json(res, { error: 'Agent not found' }, 404)
      return true
    }
    const chDir = name === MAIN_AGENT_ID
      ? channelStateDir(provider)
      : channelStateDir(provider, agentDir(name))
    // OWNERGATE2-1104: adds the pairing sender to access.json allowFrom, i.e. grants someone the right to message
    // the agent; owner-only. The FIRST pairing of a channel (no approved sender yet: channelHasNoApprovedSender)
    // keeps the first-run setup (OWNERGATE4-1104, FIRST_RUN_PATHS 'first-pairing'), so a fresh customer install can
    // pair its owner before any dashboard login exists (onboarding step 3). Once the channel has an approved sender,
    // every further approve is the owner gate: the bare shared token cannot add a second sender.
    const firstPairing = channelHasNoApprovedSender(chDir)
    if (!(firstPairing ? mayActAsOwnerOrFirstRun(ctx.auth, req, 'first-pairing') : mayActAsOwner(ctx.auth, req))) {
      refuseOwner(res, 'Approving a channel pairing needs the dashboard login (an owner session).')
      return true
    }

    const body = await readBody(req)
    const { code } = JSON.parse(body.toString()) as { code: string }
    if (!code?.trim()) { json(res, { error: 'Code is required' }, 400); return true }

    const accessPath = join(chDir, 'access.json')
    const access = readChannelAccessForWrite(res, accessPath)
    if (!access) return true

    try {
      const pending = access.pending || {}
      const entry = pending[code.trim()]

      if (!entry) { json(res, { error: 'Invalid or expired code' }, 404); return true }

      if (!access.allowFrom) access.allowFrom = []
      if (!access.allowFrom.includes(entry.senderId)) {
        access.allowFrom.push(entry.senderId)
      }

      delete access.pending[code.trim()]

      access.dmPolicy = 'allowlist'

      atomicWriteFileSync(accessPath, JSON.stringify(access, null, 2))

      const approvedDir = join(chDir, 'approved')
      mkdirSync(approvedDir, { recursive: true })
      // Marker contents = chatId, per the plugin's /telegram:access pair
      // contract (the channel server polls approved/ to send the "Paired!"
      // confirmation; current server keys off the filename, the chatId
      // contents keep us aligned with the documented format).
      writeFileSync(join(approvedDir, entry.senderId), String(entry.chatId ?? ''))

      logger.info({ name, provider, senderId: entry.senderId, code }, 'Channel pairing approved')
      json(res, { ok: true, senderId: entry.senderId })
    } catch (err) {
      logger.error({ err }, 'Failed to approve pairing')
      json(res, { error: 'Failed to approve pairing' }, 500)
    }
    return true
  }

  // GET /api/agents/:name/channels/:provider/allowed (legacy: /telegram/allowed)
  const allowedListMatch = matchChannelRoute(path, '/allowed')
  if (allowedListMatch && method === 'GET') {
    const [name, provider] = allowedListMatch
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) {
      json(res, { error: 'Agent not found' }, 404)
      return true
    }
    const accessPath = resolveAccessPath(name, provider)
    const accessContent = readFileOr(accessPath, '{}')
    try {
      const access = JSON.parse(accessContent)
      const users: string[] = Array.isArray(access.allowFrom) ? access.allowFrom : []
      const groups = Object.entries(access.groups || {}).map(([id, policy]) => ({ id, policy }))
      json(res, { users, groups })
    } catch {
      json(res, { users: [], groups: [] })
    }
    return true
  }

  // POST /api/agents/:name/channels/:provider/invites (legacy: /telegram/invites)
  const inviteCreateMatch = matchChannelRoute(path, '/invites')
  if (inviteCreateMatch && method === 'POST') {
    const [name, provider] = inviteCreateMatch
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) {
      json(res, { error: 'Agent not found' }, 404)
      return true
    }
    // OWNERGATE2-1104: writes a new invite into invites.json and returns its token; whoever redeems it is approved
    // into allowFrom automatically, so minting one is granting access.
    if (!mayActAsOwner(ctx.auth, req)) {
      refuseOwner(res, 'Creating a channel invite needs the dashboard login (an owner session).')
      return true
    }
    const r = await issueAgentChannelInvite(name, provider)
    json(res, r.body, r.status)
    return true
  }

  // GET /api/agents/:name/channels/:provider/invites (legacy: /telegram/invites)
  if (inviteCreateMatch && method === 'GET') {
    const [name, provider] = inviteCreateMatch
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) {
      json(res, { error: 'Agent not found' }, 404)
      return true
    }
    // OWNERGATE2-1104: returns the live invite tokens (and prunes invites.json); a listed token auto-approves whoever
    // redeems it, so reading them is as strong as minting one.
    if (!mayActAsOwner(ctx.auth, req)) {
      refuseOwner(res, 'Listing channel invites needs the dashboard login (an owner session).')
      return true
    }
    const accessPath = resolveAccessPath(name, provider)
    let botName: string | undefined
    if (provider === 'telegram') {
      // INVITELINKLIST1201: bounded, so a slow or blocked api.telegram.org cannot hold the list (after the owner gate).
      botName = await resolveTelegramBotName(name, { waitMs: INVITE_LIST_BOT_NAME_WAIT_MS })
    }
    const cleanBotName = botName?.replace(/^@/, '')
    const items = listInvites(accessPath).map((inv) => ({
      ...inv,
      deepLink: provider === 'telegram' && cleanBotName
        ? `https://t.me/${cleanBotName}?start=invite-${inv.token}`
        : undefined,
    }))
    json(res, items)
    return true
  }

  // DELETE /api/agents/:name/channels/:provider/invites/:token (legacy: /telegram/invites/:token)
  const inviteRevokeNewMatch = path.match(/^\/api\/agents\/([^/]+)\/channels\/(telegram|slack|discord)\/invites\/(.+)$/)
  const inviteRevokeLegacyMatch = path.match(/^\/api\/agents\/([^/]+)\/telegram\/invites\/(.+)$/)
  const inviteRevokeMatch = inviteRevokeNewMatch
    ? { name: decodeURIComponent(inviteRevokeNewMatch[1]), provider: inviteRevokeNewMatch[2] as ChannelProviderType, token: decodeURIComponent(inviteRevokeNewMatch[3]) }
    : inviteRevokeLegacyMatch
      ? { name: decodeURIComponent(inviteRevokeLegacyMatch[1]), provider: 'telegram' as ChannelProviderType, token: decodeURIComponent(inviteRevokeLegacyMatch[2]) }
      : null
  if (inviteRevokeMatch && method === 'DELETE') {
    const { name, provider, token } = inviteRevokeMatch
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) {
      json(res, { error: 'Agent not found' }, 404)
      return true
    }
    // OWNERGATE2-1104: rewrites invites.json; every channel-access write is owner-only (tech lead decision), the
    // revoke included, so a sub-agent cannot cancel the owner's invites either.
    if (!mayActInternally(ctx.auth, req, 'channel_invite_revoke', `${provider} invite of ${name} revoked`)) {
      refuseOwner(res, 'Revoking a channel invite needs the dashboard login (an owner session).')
      return true
    }
    const accessPath = resolveAccessPath(name, provider)
    const ok = revokeInvite(accessPath, token)
    if (!ok) { json(res, { error: 'Invite not found' }, 404); return true }
    json(res, { ok: true })
    return true
  }

  // DELETE /api/agents/:name/channels/:provider/allowed/:type/:id (legacy: /telegram/allowed/:type/:id)
  const allowedRemoveNewMatch = path.match(/^\/api\/agents\/([^/]+)\/channels\/(telegram|slack|discord)\/allowed\/(user|group)\/(.+)$/)
  const allowedRemoveLegacyMatch = path.match(/^\/api\/agents\/([^/]+)\/telegram\/allowed\/(user|group)\/(.+)$/)
  const allowedRemoveMatch = allowedRemoveNewMatch
    ? { name: decodeURIComponent(allowedRemoveNewMatch[1]), provider: allowedRemoveNewMatch[2] as ChannelProviderType, kind: allowedRemoveNewMatch[3], id: decodeURIComponent(allowedRemoveNewMatch[4]) }
    : allowedRemoveLegacyMatch
      ? { name: decodeURIComponent(allowedRemoveLegacyMatch[1]), provider: 'telegram' as ChannelProviderType, kind: allowedRemoveLegacyMatch[2], id: decodeURIComponent(allowedRemoveLegacyMatch[3]) }
      : null
  if (allowedRemoveMatch && method === 'DELETE') {
    const { name, provider, kind, id } = allowedRemoveMatch
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) {
      json(res, { error: 'Agent not found' }, 404)
      return true
    }
    // OWNERGATE2-1104: rewrites access.json (allowFrom or groups) and removes the approved/ marker; removing the
    // owner's own entry cuts them off, so it is owner-only (new and legacy route alike).
    if (!mayActInternally(ctx.auth, req, 'channel_allowed_remove', `${provider} allowed ${kind} ${id} of ${name} removed`)) {
      refuseOwner(res, 'Removing an allowed user or group needs the dashboard login (an owner session).')
      return true
    }
    const chDir = name === MAIN_AGENT_ID
      ? channelStateDir(provider)
      : channelStateDir(provider, agentDir(name))
    const accessPath = join(chDir, 'access.json')
    const access = readChannelAccessForWrite(res, accessPath)
    if (!access) return true
    try {
      if (kind === 'user') {
        access.allowFrom = (access.allowFrom || []).filter((s: string) => s !== id)
        // safeJoin blocks a traversal id (e.g. "..%2F..%2Ftmp%2Fvictim") from
        // escaping the approved/ dir into an arbitrary unlinkSync target.
        try {
          const approvedFile = safeJoin(join(chDir, 'approved'), id)
          if (existsSync(approvedFile)) unlinkSync(approvedFile)
        } catch { /* ignore missing file or rejected traversal */ }
      } else {
        if (access.groups) delete access.groups[id]
      }
      atomicWriteFileSync(accessPath, JSON.stringify(access, null, 2))
      logger.info({ name, provider, kind, id }, 'Channel allowlist entry removed')
      json(res, { ok: true })
    } catch (err) {
      logger.error({ err }, 'Failed to remove allowlist entry')
      json(res, { error: 'Failed to remove allowlist entry' }, 500)
    }
    return true
  }

  // --- Channel Requests (Slack channel opt-in workflow) ---

  const chReqListMatch = path.match(/^\/api\/agents\/([^/]+)\/channel-requests$/)
  if (chReqListMatch && method === 'GET') {
    const name = decodeURIComponent(chReqListMatch[1])
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    json(res, listPendingChannelRequests(name))
    return true
  }

  const chReqApproveMatch = path.match(/^\/api\/agents\/([^/]+)\/channel-requests\/(\d+)\/approve$/)
  if (chReqApproveMatch && method === 'POST') {
    const name = decodeURIComponent(chReqApproveMatch[1])
    const reqId = Number(chReqApproveMatch[2])
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    // OWNERGATE2-1104: adds the Slack channel to access.json (with allowFromAll everyone in it may talk to the
    // agent) and marks the request approved; owner-only.
    if (!mayActAsOwner(ctx.auth, req)) {
      refuseOwner(res, 'Approving a channel request needs the dashboard login (an owner session).')
      return true
    }

    const body = await readBody(req)
    let opts: { requireMention?: boolean; allowFromAll?: boolean } = {}
    try { opts = JSON.parse(body.toString() || '{}') } catch { json(res, { error: 'Invalid JSON body' }, 400); return true }

    const pending = listPendingChannelRequests(name)
    const request = pending.find(r => r.id === reqId)
    if (!request) { json(res, { error: 'Request not found' }, 404); return true }

    const provider = readAgentChannelProvider(name) as ChannelProviderType
    if (provider !== 'slack') { json(res, { error: 'Only Slack agents support channel requests' }, 400); return true }

    const accessPath = resolveAccessPath(name, provider)
    // A missing file starts from the default policy, as before. An existing
    // file that cannot be read or parsed is refused (ACCESSREADFAIL1030): it
    // used to be renamed to .corrupt-* and replaced by a fresh one, which
    // dropped the live allowFrom/groups -- for a read error too, not only for
    // a corrupt file.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let access: any = { dmPolicy: 'allowlist', allowFrom: [], groups: {} }
    if (existsSync(accessPath)) {
      access = readChannelAccessForWrite(res, accessPath)
      if (!access) return true
    }
    try {
      if (!access.channels) access.channels = {}

      const channelConfig: Record<string, unknown> = { requireMention: opts.requireMention !== false }
      if (!opts.allowFromAll && request.user_id) {
        channelConfig.allowFrom = [request.user_id]
      }
      access.channels[request.channel_id] = channelConfig

      atomicWriteFileSync(accessPath, JSON.stringify(access, null, 2))
      updateChannelRequestStatus(reqId, 'approved')
      logger.info({ name, channelId: request.channel_id, channelName: request.channel_name }, 'Channel request approved')
      json(res, { ok: true })
    } catch (err) {
      logger.error({ err }, 'Failed to approve channel request')
      json(res, { error: 'Failed to approve request' }, 500)
    }
    return true
  }

  const chReqDenyMatch = path.match(/^\/api\/agents\/([^/]+)\/channel-requests\/(\d+)\/deny$/)
  if (chReqDenyMatch && method === 'POST') {
    const name = decodeURIComponent(chReqDenyMatch[1])
    const reqId = Number(chReqDenyMatch[2])
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    // OWNERGATE2-1104: resolves the Slack channel request in the DB (denied); every channel-access write is
    // owner-only (tech lead decision), so a sub-agent cannot decide the owner's pending requests.
    if (!mayActInternally(ctx.auth, req, 'channel_request_deny', `channel request ${reqId} of ${name} denied`)) {
      refuseOwner(res, 'Denying a channel request needs the dashboard login (an owner session).')
      return true
    }
    if (updateChannelRequestStatus(reqId, 'denied')) {
      json(res, { ok: true })
    } else {
      json(res, { error: 'Request not found or already resolved' }, 404)
    }
    return true
  }

  // CODEXLOGIN1213 (CODEXCHGATE1213 D): the Codex login of a Codex agent, in its own Codex home.
  //   GET    /api/agents/:name/codex-login            -> { loggedIn, device }   (never a key, never auth.json content)
  //   POST   /api/agents/:name/codex-login/device     -> starts device auth, { url, code } for the owner's browser
  //   DELETE /api/agents/:name/codex-login/device     -> stops a waiting device login
  //   POST   /api/agents/:name/codex-login/api-key    -> { apiKey }: the typed key goes to codex's stdin, never stored
  //   DELETE /api/agents/:name/codex-login            -> `codex logout` in the home (CODEXLOGOUT1213); a stopped agent only
  // Owner-only, before any lookup: the device code and the API key are sign-in material, and the login binds the agent
  // to an account of the caller's choosing.
  const CODEX_API_KEY_MAX = 1024
  const codexLoginMatch = path.match(/^\/api\/agents\/([^/]+)\/codex-login(?:\/(device|api-key))?$/)
  if (codexLoginMatch) {
    const name = decodeURIComponent(codexLoginMatch[1])
    const sub = codexLoginMatch[2] ?? ''
    const allowed = (sub === '' && (method === 'GET' || method === 'DELETE')) || (sub === 'device' && (method === 'POST' || method === 'DELETE')) || (sub === 'api-key' && method === 'POST')
    if (!allowed) { json(res, { error: 'Method not allowed' }, 405); return true }
    if (!mayActAsOwner(ctx.auth, req)) {
      refuseOwner(res, 'The Codex login of an agent needs the dashboard login (an owner session).')
      return true
    }
    if (isMainChannelsAgent(name) || !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const engineConfig = readAgentEngineConfigSafe(name)
    if (engineConfig.engine !== 'codex' || !engineConfig.codexConfigDir) {
      json(res, { error: 'This agent does not run on Codex.' }, 400)
      return true
    }
    // A shared seat (codexIdentity=overrides) is one home for several agents: a login there would sign them all in.
    if (engineConfig.codexIdentity === 'overrides') {
      json(res, { error: 'This agent uses a shared Codex home; its login is not changed from here.' }, 400)
      return true
    }
    const home = engineConfig.codexConfigDir
    try {
      if (sub === '' && method === 'DELETE') {
        // CODEXLOGOUT1213: a running Codex may keep its sign-in in memory, so "signed out" would not be true until it
        // stops; the sign-out waits for a stopped agent.
        if (isAgentRunning(name)) { json(res, { error: 'Stop the agent first: a running agent may keep its Codex login until it stops.' }, 409); return true }
        const r = await codexLogout(home)
        json(res, r.ok ? { ok: true, loggedIn: false } : { ok: false, error: r.error }, r.ok ? 200 : 502)
        return true
      }
      // CODEXLOGOUT1213 (Samu 97176): running tells the page BEFORE the click that the sign-out needs a stopped agent
      if (sub === '') { json(res, { ...codexLoginStatus(home), running: isAgentRunning(name) }); return true }
      if (sub === 'device' && method === 'DELETE') { json(res, { ok: true, cancelled: cancelCodexDeviceLogin(home) }); return true }
      if (sub === 'device') {
        const device = await startCodexDeviceLogin(home)
        json(res, { ok: device.status === 'pending', device }, device.status === 'pending' ? 200 : 502)
        return true
      }
      const raw = await readBodyOrRefuse(req, res)
      if (raw === null) return true
      let data: unknown
      try { data = JSON.parse(raw.toString() || '{}') } catch { json(res, { error: 'invalid JSON' }, 400); return true }
      const fields = checkConfigPutFields(data, ['apiKey'])
      if (!fields.ok) { json(res, { error: fields.message, rejected: fields.rejected, known: ['apiKey'] }, 400); return true }
      // the key typed on the owner's page (Marveen 96823: as a Claude Code agent's key); no answer or log line names it
      const given = (data as { apiKey?: unknown }).apiKey
      const apiKey = typeof given === 'string' ? given.trim() : ''
      if (!apiKey) { json(res, { error: 'apiKey is required: the Codex API key.' }, 400); return true }
      if (apiKey.length > CODEX_API_KEY_MAX) { json(res, { error: `The API key is longer than ${CODEX_API_KEY_MAX} characters.` }, 400); return true }
      const r = await codexApiKeyLogin(home, apiKey)
      json(res, r.ok ? { ok: true, loggedIn: true } : { ok: false, error: r.error }, r.ok ? 200 : 502)
    } catch (err) {
      logger.error({ name, err: (err as Error).message }, 'codex login failed')
      json(res, { error: (err as Error).message }, 500)
    }
    return true
  }

  // POST /api/agents/:name/auth/init -- trigger /login in the agent's tmux,
  // wait a few seconds for the auth URL to appear, then scrape it back.
  const authInitMatch = path.match(/^\/api\/agents\/([^/]+)\/auth\/init$/)
  if (authInitMatch && method === 'POST') {
    const name = decodeURIComponent(authInitMatch[1])
    // OWNERGATE3-1104: types /login into the agent's tmux pane and returns the login URL scraped from it, i.e. lets
    // the caller bind the agent to a Claude account of their choosing; owner-only, before any lookup or tmux call.
    if (!mayActAsOwner(ctx.auth, req)) {
      refuseOwner(res, 'Starting an agent\'s Claude login needs the dashboard login (an owner session).')
      return true
    }
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    if (!isAgentRunning(name)) { json(res, { error: 'Agent is not running' }, 400); return true }
    const session = agentSessionName(name)
    const host = readAgentRemoteHost(name)
    try {
      await sendPromptToSession(session, '/login', host)
      // Wait for Claude Code to render the auth URL (typically 3-6s)
      let authUrl: string | null = null
      for (let i = 0; i < 12; i++) {
        await delay(1000)
        const pane = capturePane(session, host)
        if (!pane) continue
        const urlMatch = pane.match(/https:\/\/console\.anthropic\.com\/[^\s"']+/)
          || pane.match(/https:\/\/auth\.anthropic\.com\/[^\s"']+/)
          || pane.match(/https:\/\/claude\.ai\/[^\s"']+login[^\s"']*/)
        if (urlMatch) {
          authUrl = urlMatch[0]
          break
        }
      }
      if (authUrl) {
        json(res, { ok: true, authUrl })
      } else {
        json(res, { ok: false, error: 'Auth URL nem jelent meg 12 másodpercen belül. Próbáld újra, vagy nézd a tmux session-t.' })
      }
    } catch (err) {
      logger.error({ err, name }, 'Auth init failed')
      json(res, { error: 'Auth flow indítása sikertelen' }, 500)
    }
    return true
  }

  const startMatch = path.match(/^\/api\/agents\/([^/]+)\/start$/)
  if (startMatch && method === 'POST') {
    const name = decodeURIComponent(startMatch[1])
    if (isMainChannelsAgent(name)) {
      json(res, { error: 'Main agent lifecycle is service-managed; use /api/marveen/restart for recovery' }, 400)
      return true
    }
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    // Optional { "fresh": true } body -> no `--continue`. Required for channel
    // agents on Claude Code 2.1.193, where a `--continue` resume does not load
    // the --channels plugin MCP server (agent comes up deaf).
    let startFresh = false
    // A body that did not arrive in full is refused, not read as "no options".
    const startBody = await readBodyOrRefuse(req, res)
    if (!startBody) return true
    try { startFresh = JSON.parse(startBody.toString() || '{}').fresh === true } catch {}
    const result = await startAgentAndKeepUp(name, { fresh: startFresh })
    if (result.ok) { json(res, { ok: true }); return true }
    json(res, { error: result.error }, 400)
    return true
  }

  const stopMatch = path.match(/^\/api\/agents\/([^/]+)\/stop$/)
  if (stopMatch && method === 'POST') {
    const name = decodeURIComponent(stopMatch[1])
    if (isMainChannelsAgent(name)) {
      json(res, { error: 'Main agent lifecycle is service-managed; use /api/marveen/restart for recovery' }, 400)
      return true
    }
    // Explicit stop clears intent so the monitor will not resurrect it -- and
    // it must happen BEFORE the stop yields. stopAgentProcess() now awaits ~2s
    // while the session settles; in that window the agent is already dead but
    // would still be listed as desired, so reconcileDesiredAgents() (every 60s,
    // looking for exactly "desired but not running") can restart it. The stop
    // then returns ok while the agent is back up and no longer desired -- a
    // live session nothing will ever reap, after the operator was told it
    // stopped. Unconditional, as before: a failed stop still clears intent.
    removeDesiredAgent(name)
    const result = await stopAgentProcess(name)
    if (result.ok) { json(res, { ok: true }); return true }
    json(res, { error: result.error }, 400)
    return true
  }

  // Main-agent inbox PULL (drain-inbox): a RESERVE / ACK receipt boundary. The
  // main agent's pending inter-agent messages are RESERVED (leased for
  // INBOX_DELIVERY_LEASE_SECONDS, status unchanged) and returned already
  // WRAPPED (single-source security framing via agent-message-wrap), for the
  // UserPromptSubmit hook to print into the agent's context. Only after the
  // hook has printed them does it ACK the receipt, and only the ACK moves the
  // rows to delivered and counts the signed delivery. A hook that times out or
  // dies before the ACK leaves the rows pending: they come back on the next
  // reserve once the lease expires. Delivery is therefore AT-LEAST-ONCE -- if
  // an ACK is lost the same message id may be printed again.
  // The router skips main-agent tmux delivery, so this is the SOLE delivery
  // path for the main agent -- which is why it is restricted to the main agent
  // (serving a sub-agent here would double-deliver alongside the router's
  // still-active tmux push). Auth is the global /api bearer gate. One quick
  // reserve+wrap per turn (NOT a hot loop -> not the #498 self-HTTP
  // event-loop hazard). No query parameters; the body is never logged.
  const drainMatch = path.match(/^\/api\/agents\/([^/]+)\/drain-inbox$/)
  if (drainMatch && (method === 'POST' || method === 'GET')) {
    const name = decodeURIComponent(drainMatch[1])
    if (url.search !== '') {
      json(res, { error: 'drain-inbox takes no query parameters' }, 400)
      return true
    }
    if (name !== MAIN_AGENT_ID) {
      json(res, { error: 'drain-inbox is main-agent only (sub-agents use the router push path)' }, 400)
      return true
    }
    if (method === 'GET') {
      // Protocol probe only: reads no body and touches no rows.
      json(res, { protocol: 2 })
      return true
    }
    const raw = await readBodyOrRefuse(req, res, { maxBytes: 1024 })
    if (raw === null) return true
    let body: unknown
    try {
      body = JSON.parse(raw.toString('utf8'))
    } catch {
      json(res, { error: 'invalid drain-inbox request' }, 400)
      return true
    }
    // Exactly two shapes, no extra keys: everything else is refused BEFORE any
    // message state is touched.
    const isReserve = (b: Record<string, unknown>) => Object.keys(b).length === 2 && b.protocol === 2 && b.action === 'reserve'
    const isAck = (b: Record<string, unknown>) => Object.keys(b).length === 3 && b.protocol === 2 && b.action === 'ack'
      && typeof b.receipt === 'string' && /^[0-9a-f]{64}$/.test(b.receipt)
    if (typeof body !== 'object' || body === null || Array.isArray(body)
      || !(isReserve(body as Record<string, unknown>) || isAck(body as Record<string, unknown>))) {
      json(res, { error: 'invalid drain-inbox request' }, 400)
      return true
    }
    if ((body as Record<string, unknown>).action === 'ack') {
      const acknowledged = acknowledgeInboxForAgent(name, (body as { receipt: string }).receipt)
      json(res, { protocol: 2, acknowledged })
      return true
    }
    const { messages, receipt } = reserveInboxForAgent(name, INBOX_DRAIN_CAP)
    const blocks: string[] = []
    for (const msg of messages) {
      const cls = classifyAgentMessage(msg)
      if (!cls) {
        // A silent skip here is invisible message loss (never shown to the
        // agent, no log, no retry). Surface it like the router does: the row
        // is failed outright, and leaves the receipt.
        logger.warn({ id: msg.id, rawFrom: msg.from_agent }, 'drain-inbox: message rejected, from_agent cannot be framed safely')
        if (!markMessageFailed(msg.id, 'Invalid or empty from_agent')) {
          logger.warn({ id: msg.id }, 'markMessageFailed affected 0 rows (deleted concurrently?)')
        }
        continue
      }
      // Freshness/supersession signal (mirror the router path): flag a reserved
      // message that is old and/or superseded by newer messages from the same
      // sender, so a main-agent inbox drain after a busy gap cannot silently act
      // on stale instructions.
      const freshness = {
        ageMs: Date.now() - msg.created_at * 1000,
        newerFromSameSender: countNewerMessagesFromSameSender(msg.from_agent, msg.to_agent, msg.id),
        redelivered: msg.redelivered_at != null,
      }
      const { prefix, wrapped } = wrapAgentMessageForDelivery(cls.category, cls.safeFrom, msg.from_agent, msg.content, msg.id, msg.origin_note, freshness)
      blocks.push(prefix + wrapped)
    }
    // The rows are still pending: the signed delivery is counted by the ACK
    // (acknowledgeInboxForAgent), never here.
    json(res, { protocol: 2, count: blocks.length, text: blocks.join('\n\n'), receipt: blocks.length > 0 ? receipt : null })
    return true
  }

  // REPLAYNOENVELOPE1114: after scripts/watchdog.sh restarted a sub-agent's session, it asks HERE for the rows the
  // old session was handed and did not close. The caller names the agent and nothing else: no row id, no
  // filter, no content. The server chooses the rows (requeueDeliveredOpenForAgent: delivered, open, inside
  // the window, never from `system`, each at most once) and puts them back to pending; the router's normal tick
  // delivers them through the usual envelope, which says it is a redelivery. Nothing is delivered from here.
  // Refused with 400: any query string, and any request body at all (not even `{}` or whitespace), so a selector can
  // never ride in. The main agent is refused too: its delivery path is the inbox drain, and the watchdog's replay
  // never ran for it. Auth is the global /api bearer gate (the watchdog uses the fleet token, as before).
  const redeliverMatch = path.match(/^\/api\/agents\/([^/]+)\/redeliver-open$/)
  if (redeliverMatch && method === 'POST') {
    if (url.search !== '' || (req.url ?? '').includes('?')) {
      json(res, { error: 'redeliver-open takes no query string: the server chooses the rows' }, 400)
      return true
    }
    const redeliverBody = await readBodyOrRefuse(req, res)
    if (!redeliverBody) return true
    if (redeliverBody.length > 0) {
      json(res, { error: 'redeliver-open takes no request body: the server chooses the rows' }, 400)
      return true
    }
    let name: string
    try { name = decodeURIComponent(redeliverMatch[1]) } catch { json(res, { error: 'Agent not found' }, 404); return true }
    if (isMainChannelsAgent(name)) {
      json(res, { error: 'redeliver-open is for sub-agents (the main agent drains its own inbox)' }, 400)
      return true
    }
    if (!isKnownAgent(name)) { json(res, { error: 'Agent not found' }, 404); return true }
    const ids = requeueDeliveredOpenForAgent(name)
    logger.info({ agent: name, ids }, 'redeliver-open: delivered, open rows put back to pending for the router')
    json(res, { ok: true, requeued: ids.length, ids })
    return true
  }

  const restartMatch = path.match(/^\/api\/agents\/([^/]+)\/restart$/)
  if (restartMatch && method === 'POST') {
    const name = decodeURIComponent(restartMatch[1])
    // The main agent runs in the systemd/launchd-managed `<id>-channels` session,
    // not the `agent-<name>` template. Restart it through the channels helper --
    // the agent-process path would spawn a rogue duplicate session and fire
    // `/remote-control` (needs a full-scope login token the agent lacks). Mirror
    // the precedent in the channels-config handler above. Sub-agents unchanged.
    if (isMainChannelsAgent(name)) {
      // A kezi restart nem vagja el a futo turnt. Beragadt fo-agensnel csak explicit {"force": true} atlepi a kaput.
      const mainRestartBody = await readBody(req)
      const force = wantsForceRestart(mainRestartBody)
      if (force) logger.warn({ route: '/api/agents/:name/restart' }, 'manual main restart forced past the pane gate')
      if (!force) {
        const gate = await gateManualRestart(MAIN_CHANNELS_SESSION)
        if (!gate.allow) { json(res, { error: 'restart-blocked', reason: gate.reason, hint: MANUAL_RESTART_FORCE_HINT }, 409); return true }
      }
      const r = await hardRestartMarveenChannels()
      if (r.ok) {
        // MAINRESTARTWAKE1115: same wake as POST /api/marveen/restart -- the same restart must not
        // wake or stay silent depending on which of the two URLs asked for it. See restart-wake.ts.
        if (wantsMainRestartWake(mainRestartBody)) scheduleMainRestartWake(MAIN_AGENT_ID, MAIN_CHANNELS_SESSION, join(PROJECT_ROOT, 'HANDOFF.md'))
        json(res, { ok: true })
        return true
      }
      json(res, { error: r.error || 'Restart failed' }, 500)
      return true
    }
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    // RESTARTSTOPPED1005: a restart must not resurrect an agent that was stopped
    // on purpose. restartAgentProcess() starts a non-running agent outright, so
    // any caller that walks the whole agent list (a token-swap or maintenance
    // script) used to bring back every agent an operator had stopped -- measured
    // 2026-10-05: a fleet-wide token swap restarted a deliberately paused agent,
    // and the explicit /stop that took it off the desired run-state counted for
    // nothing. A running agent restarts as before; a stopped one that is still
    // desired (it should be up) is started, as the reconciler would; a stopped one
    // that is NOT desired is refused, and /start is the one door that runs it.
    //
    // A remote agent whose host does not answer reads as not-running too, and
    // "stopped on purpose" would be the wrong diagnosis there -- nobody knows
    // whether it runs. That case gets its own answer (503, host-unreachable)
    // and nothing is attempted: a restart over a dead ssh link cannot succeed.
    const runState = agentRunState(name)
    if (runState === 'unreachable') {
      json(res, { error: 'Agent runs on a remote host that is not reachable right now, so its run state is unknown; nothing was restarted', code: 'host-unreachable' }, 503)
      return true
    }
    if (runState !== 'running' && !getDesiredAgents().has(name)) {
      json(res, { error: 'Agent is not running and was stopped on purpose (not in the desired run-state); use /start to run it', code: 'stopped-not-desired' }, 409)
      return true
    }
    // Optional { "fresh": true } body -> no `--continue` (see /start note).
    // RESTARTWAKE927: a --continue restart wakes the agent once it is up; a
    // caller that wakes the agent itself can send { "wake": false } (no caller
    // in this repository does today). See restart-wake.ts.
    // A body that did not arrive in full is refused, not read as "no options".
    const restartRaw = await readBodyOrRefuse(req, res)
    if (!restartRaw) return true
    const restartBody = restartRaw.toString()
    const result = await restartAgentProcess(name, restartOptsFromBody(restartBody))
    if (result.ok && restartOptsFromBody(restartBody).fresh) endHandoffRequestOnFreshRestart(name)
    if (result.ok) { json(res, { ok: true }); return true }
    json(res, { error: result.error }, 400)
    return true
  }

  const statusMatch = path.match(/^\/api\/agents\/([^/]+)\/status$/)
  if (statusMatch && method === 'GET') {
    const name = decodeURIComponent(statusMatch[1])
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    json(res, getAgentProcessInfo(name))
    return true
  }

  // --- Per-agent export/import bundle (move an agent to another machine) ---
  //
  // GET  /api/agents/:name/export?secrets=1   -> downloads a .tar.gz bundle
  // POST /api/agents/import                   -> uploads a bundle (multipart)
  //
  // The bundle is the portable subset of agents/<name>/ (identity + behaviour),
  // with channel tokens included only when ?secrets=1 is set explicitly. See
  // src/web/agent-bundle.ts. The main agent lives at PROJECT_ROOT (not under
  // agents/) so it is not exportable this way -- use scripts/backup.sh for a
  // whole-host move.
  // GET /api/agents/export-all?secrets=1 -> a single .tar.gz of EVERY sub-agent
  // (the main agent lives at PROJECT_ROOT and is excluded). Must be matched
  // before the generic /api/agents/:name GET further down, or "export-all"
  // would be read as an agent name.
  if (path === '/api/agents/export-all' && method === 'GET') {
    const includeSecrets = /[?&]secrets=(1|true)\b/.test(req.url || '')
    const work = mkdtempSync(join(tmpdir(), 'marveen-fleet-dl-'))
    const outPath = join(work, fleetBundleFilename())
    try {
      // The tar reads every agent's skills: it waits on the skills directory queue, like the fleet export.
      const data = await serializeSkillsDir(() => {
        // Listed on the queue: the bundle holds the agents the operations queued before it left.
        const names = listAgentNames().filter((n) => n !== MAIN_AGENT_ID)
        if (names.length === 0) return null
        const m = exportAllAgentsBundle(outPath, names, {
          includeSecrets,
          exportedBy: MAIN_AGENT_ID,
          exportedAt: new Date().toISOString(),
        })
        return { bytes: readFileSync(outPath), skipped: m?.skippedPackageAgents ?? [] }
      })
      if (!data) { json(res, { error: 'No agents to export' }, 404); return true }
      res.writeHead(200, {
        // MIOAGENTINSTALL1114 (plan 4.2): package agents are left out; the bundle manifest and this header name them.
        ...(data.skipped.length > 0 ? { 'X-Skipped-Package-Agents': data.skipped.join(',') } : {}),
        'Content-Type': 'application/gzip',
        'Content-Disposition': `attachment; filename="${fleetBundleFilename()}"`,
        'Content-Length': String(data.bytes.length),
        'Cache-Control': 'private, no-store',
      })
      res.end(data.bytes)
    } catch (err) {
      logger.error({ err }, 'Fleet export failed')
      json(res, { error: 'Export failed', detail: err instanceof Error ? err.message : String(err) }, 500)
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
    return true
  }

  const exportMatch = path.match(/^\/api\/agents\/([^/]+)\/export$/)
  if (exportMatch && method === 'GET') {
    const name = decodeURIComponent(exportMatch[1])
    if (name === MAIN_AGENT_ID) {
      json(res, { error: 'The main agent cannot be exported as a bundle; use scripts/backup.sh for a whole-host move.' }, 400)
      return true
    }
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const includeSecrets = /[?&]secrets=(1|true)\b/.test(req.url || '')
    const work = mkdtempSync(join(tmpdir(), 'marveen-agent-dl-'))
    const outPath = join(work, bundleFilename(name))
    try {
      // The tar reads the agent's skills: it waits on the skills directory queue.
      const data = await serializeSkillsDir(() => {
        // Checked again on the queue: a delete queued before this export may have removed the agent.
        if (!existsSync(agentDir(name))) return null
        const m = exportAgentBundle(name, outPath, {
          includeSecrets,
          exportedBy: MAIN_AGENT_ID,
          exportedAt: new Date().toISOString(),
        })
        return { bytes: readFileSync(outPath), fileMemory: m?.fileMemory ?? 'none' }
      })
      if (!data) { json(res, { error: 'Agent not found' }, 404); return true }
      res.writeHead(200, {
        // ISSUE3056 (#3086): one line on the agent's Claude Code file memory (included | shared | over_cap | none |
        // not_requested), so the dashboard can say whether it travelled.
        'X-Marveen-File-Memory': data.fileMemory,
        'Content-Type': 'application/gzip',
        'Content-Disposition': `attachment; filename="${bundleFilename(name)}"`,
        'Content-Length': String(data.bytes.length),
        'Cache-Control': 'private, no-store',
      })
      res.end(data.bytes)
    } catch (err) {
      // MIOAGENTINSTALL1114 (plan 4.2): a package agent is not exported; the answer says what to do instead.
      if (err instanceof PackageAgentExportError) { json(res, { error: 'package_agent_not_exportable', message: err.message }, 409); return true }
      logger.error({ err, name }, 'Agent export failed')
      json(res, { error: 'Export failed', detail: err instanceof Error ? err.message : String(err) }, 500)
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
    return true
  }

  if (path === '/api/agents/import' && method === 'POST') {
    // APIAGENTWRITE1104 / OWNERGATE2-1104: an import writes a whole agent directory (CLAUDE.md, .mcp.json,
    // settings.json, skills): with overwrite it replaces an existing agent, without it it creates one, the same
    // change POST /api/agents and PUT /api/agents/:name gate. Owner-only in every case, before the upload is read.
    if (!mayActAsOwner(ctx.auth, req)) {
      refuseOwner(res, 'Importing an agent needs the dashboard login (an owner session).')
      return true
    }
    const body = await readBody(req)
    const contentType = req.headers['content-type'] || ''
    let bundle: Buffer | undefined
    let overrideName = ''
    let overwrite = false
    if (contentType.includes('multipart/form-data')) {
      const { file, fields } = parseMultipart(body, contentType)
      if (file) bundle = file.data
      overrideName = (fields.name || '').trim()
      overwrite = fields.overwrite === '1' || fields.overwrite === 'true'
    } else {
      // Raw .tar.gz body; name/overwrite from query string.
      bundle = body
      const url = req.url || ''
      const nameMatch = url.match(/[?&]name=([^&]+)/)
      if (nameMatch) overrideName = decodeURIComponent(nameMatch[1]).trim()
      overwrite = /[?&]overwrite=(1|true)\b/.test(url)
    }
    if (!bundle || bundle.length === 0) { json(res, { error: 'No bundle uploaded' }, 400); return true }
    const upload: Buffer = bundle
    try {
      // One endpoint accepts either format: peek the manifest, then dispatch to
      // the single-agent or whole-fleet importer.
      // The importers write agent directories, skills included: they wait on the skills directory queue.
      if (peekBundleKind(upload) === 'fleet') {
        const result = await serializeSkillsDir(() => importAllAgentsBundle(upload, { overwrite }))
        // An imported agent is a NEW agent on this machine: the bundle carries
        // the agent directory, never store/context-guard.json. Same rule as
        // creation (fleet policy, 2026-09-08) and idempotent, so re-importing over an
        // agent an operator has already configured leaves that row alone.
        for (const a of result.imported) seedContextGuardForNewAgent(a.name)
        logger.info(
          { imported: result.imported.map((a) => a.name), skipped: result.skipped, secrets: result.includesSecrets },
          'Fleet imported from bundle',
        )
        // Any collision (even with some fresh agents already imported) returns
        // 409 so the UI can offer to overwrite the rest; re-POSTing with
        // overwrite=1 is idempotent for the already-imported ones.
        const hasCollision = result.skipped.some((s) => s.reason === 'already exists')
        json(res, {
          ok: true,
          kind: 'fleet',
          imported: result.imported,
          skipped: result.skipped,
          includedSecrets: result.includesSecrets,
        }, hasCollision ? 409 : 200)
        return true
      }

      const result = await serializeSkillsDir(() => importAgentBundle(upload, { overrideName: overrideName || undefined, overwrite }))
      seedContextGuardForNewAgent(result.name)
      logger.info({ name: result.name, overwritten: result.overwritten, secrets: result.manifest.includesSecrets }, 'Agent imported from bundle')
      json(res, {
        ok: true,
        kind: 'agent',
        name: result.name,
        overwritten: result.overwritten,
        includedSecrets: result.manifest.includesSecrets,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      // A name collision without overwrite is a 409 the UI can offer to resolve;
      // everything else (malformed bundle, bad name) is a 400.
      const status = /already exists/.test(msg) ? 409 : 400
      json(res, { error: msg }, status)
    }
    return true
  }

  // HOSTINGERROUTER1122 (Marveen 83042, Samu 83048): the router's own model list for the main agent card, fetched
  // server side with the stored key (never returned) and cached; the three measured Claude models when it cannot be.
  // Owner only: every fetch counts against the key's daily limit.
  if (path === '/api/hostinger-router/models' && method === 'GET') {
    if (!mayActInternally(ctx.auth, req, 'hostinger_models', 'Hostinger model list read')) { refuseOwner(res, 'The Hostinger AI Router model list needs the dashboard login (an owner session).'); return true }
    if (!routerAvailable(PROJECT_ROOT)) { json(res, { error: 'The Hostinger AI Router is offered only on a Hostinger install.', code: 'router-unavailable' }, 409); return true }
    const list = await routerModelList()
    json(res, {
      source: list.source,
      defaultModel: HOSTINGER_ROUTER_DEFAULT_MODEL,
      experimentalContextCap: EXPERIMENTAL_CONTEXT_CAP,
      models: list.models.filter(routerModelSelectable).map((m) => ({ id: m.id, claude: m.claude, measured: m.measured, experimental: m.experimental, contextTokens: routerContextTokens(m) })),
    })
    return true
  }

  const agentMatch = path.match(/^\/api\/agents\/([^/]+)$/)
  if (agentMatch && method === 'GET') {
    const name = decodeURIComponent(agentMatch[1])
    if (!isKnownAgent(name)) { json(res, { error: 'Agent not found' }, 404); return true }
    json(res, getAgentDetail(name))
    return true
  }

  if (agentMatch && method === 'PUT') {
    const name = decodeURIComponent(agentMatch[1])
    if (!isKnownAgent(name)) { json(res, { error: 'Agent not found' }, 404); return true }
    if (isMainChannelsAgent(name)) {
      // MAINAUTHSWITCH1107 (APIKULCSINDITAS1004 D): read-only except the authentication switch (authMode + apiKey),
      // for the owner. main-auth-switch.ts decides; this does the I/O. The restart is the caller's next call (the
      // existing /restart with its gate), so a busy pane is never cut by a save.
      let mdata: unknown
      try { mdata = JSON.parse((await readBody(req)).toString()) } catch { json(res, { error: 'Main agent PUT: invalid JSON body' }, 400); return true }
      const onlySwitchFields = mdata !== null && typeof mdata === 'object' && !Array.isArray(mdata)
        && Object.keys(mdata as Record<string, unknown>).every((k) => (MAIN_AUTH_SWITCH_FIELDS as readonly string[]).includes(k))
      if (!onlySwitchFields) {
        json(res, { error: 'Main agent configuration is read-only through the dashboard API, except authMode, apiKey and model' }, 400)
        return true
      }
      if (!mayActAsOwner(ctx.auth, req)) {
        refuseOwner(res, "Changing the main agent's authentication needs the dashboard login (an owner session): it decides which account its prompts are billed to.")
        return true
      }
      let vaultKey: string | null
      try { vaultKey = getSecret(`agent-${name}-api-key`) } catch {
        json(res, { error: 'The vault cannot be read right now, so the stored key is unknown; nothing was changed', code: 'vault-unreadable' }, 503)
        return true
      }
      // HOSTINGERROUTER1122: a router save checks the model against the router's own (cached) list
      const routerList = (mdata as Record<string, unknown>).authMode === 'router' && routerAvailable(PROJECT_ROOT) ? await routerModelList() : null
      const explicit = resolveMainAgentConfigDir()
      const fleetTokenUsable = (() => { try { return statSync(FLEET_OAUTH_TOKEN_PATH).size > 0 } catch { return false } })()
      const verdict = checkMainAuthSwitch(mdata, {
        // the same rule as main-agent-isolated-config.mjs: an explicit dir with no login of its own runs isolated
        explicitConfigDir: explicit !== null && !(explicitConfigDirLacksOwnLogin(explicit) && fleetTokenUsable),
        rotatedConfigDir: explicit === null && resolveMainAgentRotatedConfigDir() !== null,
        rotatedTokenPlan: explicit === null && resolveMainAgentRotatedTokenSecretId() !== null,
        // HOSTINGERROUTER1122: the router is switched by this switch, so only ANOTHER custom provider conflicts.
        customProvider: !!readAgentCustomProvider(name) && !routerActive(name),
        keyAvailable: !!vaultKey || hostApiKey(join(PROJECT_ROOT, '.env')).trim() !== '',
        routerAvailable: routerAvailable(PROJECT_ROOT),
        routerKeyAvailable: routerKeyStored(),
        routerModels: routerList ? routerList.models.filter(routerModelSelectable).map((m) => m.id) : [],
      })
      if (!verdict.ok) { json(res, { error: verdict.error, code: verdict.code }, verdict.status); return true }
      // HOSTINGERROUTER1122: no live probe for the router key (every router call is billed in the owner's credits,
      // about 20k tokens of Claude Code prompt per message); it is stored unverified, the next launch tells.
      if (verdict.mode === 'router') {
        try {
          mkdirSync(agentDir(name), { recursive: true })
          const chosen = verdict.model ?? HOSTINGER_ROUTER_DEFAULT_MODEL
          const option = routerList?.models.find((m) => m.id === chosen)
          applyMainRouter(name, verdict.newKey, chosen, option ? routerContextTokens(option) : null)
          // authMode back to shared: an "api" left next to a custom provider is a launch conflict (main-auth.ts)
          writeAgentAuthMode(name, 'shared')
          deleteSecret(`agent-${name}-api-key`)
        } catch (err) {
          logger.error({ err: err instanceof Error ? err.message : String(err) }, 'main auth switch: could not save the router')
          json(res, { error: 'Could not save the main agent authentication', code: 'write-failed' }, 500)
          return true
        }
        logger.warn({ mode: 'router', model: verdict.model, newKey: !!verdict.newKey }, 'main auth switch: Hostinger AI Router saved by the owner; takes effect at the next main launch')
        json(res, { ok: true, authMode: 'router', model: verdict.model, verified: null, restartRequired: true })
        return true
      }
      // A new key is checked with one tiny live call before anything is stored (as the onboarding does): only a
      // key the API REJECTS is refused; an inconclusive probe (no binary, network) stores it, marked unverified.
      let probe: 'ok' | 'auth-rejected' | 'inconclusive' | null = null
      if (verdict.newKey) {
        probe = await liveProbeAuth({ ANTHROPIC_API_KEY: verdict.newKey })
        if (probe === 'auth-rejected') {
          json(res, { error: 'The API key was rejected by the API (a test call failed); nothing was changed', code: 'key-rejected' }, 400)
          return true
        }
      }
      try {
        mkdirSync(agentDir(name), { recursive: true })
        if (verdict.newKey) setSecret(`agent-${name}-api-key`, `API key for the main agent (${name})`, verdict.newKey)
        // HOSTINGERROUTER1122: leaving the router for the subscription or an API key takes the router off the main agent.
        clearMainRouter(name)
        writeAgentAuthMode(name, verdict.mode)
        // as for sub-agents (below): leaving api takes the key out of the vault
        if (verdict.mode !== 'api') deleteSecret(`agent-${name}-api-key`)
      } catch (err) {
        logger.error({ err: err instanceof Error ? err.message : String(err) }, 'main auth switch: could not save')
        json(res, { error: 'Could not save the main agent authentication', code: 'write-failed' }, 500)
        return true
      }
      logger.warn({ mode: verdict.mode, newKey: !!verdict.newKey, probe }, 'main auth switch: saved by the owner; takes effect at the next main launch')
      json(res, { ok: true, authMode: verdict.mode, verified: probe === null ? null : probe === 'ok', restartRequired: true })
      return true
    }
    const body = await readBody(req)
    const configRoot = agentConfigRoot(name)
    const data = JSON.parse(body.toString()) as {
      engine?: AgentEngine; codexConfigDir?: string; codexSandbox?: unknown; codexIdentity?: unknown
      codexModel?: unknown; codexEffort?: unknown; codexBinary?: unknown; codexWebSearch?: unknown
      claudeMd?: string; soulMd?: string; mcpJson?: string; model?: string
      authMode?: AuthMode; apiKey?: string; claudePlan?: string; memoryIsolation?: boolean; codeMode?: boolean
      skillOverrides?: Record<string, string> | null
      modelProfile?: string | null
      customProvider?: string | null
      displayName?: unknown
      env?: unknown
    }

    // Unknown fields are rejected rather than silently dropped -- see
    // agent-put-fields.ts for why, and for the securityProfile redirect.
    const fieldCheck = checkAgentPutFields(name, data)
    if (!fieldCheck.ok) {
      json(res, { error: fieldCheck.message, rejected: fieldCheck.rejected, writable: AGENT_PUT_WRITABLE_FIELDS }, 400)
      return true
    }

    // APIAGENTWRITE1104: the owner gate runs BEFORE the first write. The fields below are written one after the
    // other, so a gate further down would leave the earlier ones on disk; here a refused body writes nothing, the
    // token-writable model included.
    const ownerFields = agentPutOwnerFields(data as Record<string, unknown>)
    if (ownerFields.length > 0 && !mayActAsOwner(ctx.auth, req)) {
      refuseOwner(res, `Changing ${ownerFields.join(', ')} of an agent needs the dashboard login (an owner session); the shared access token can change only model and modelProfile.`, { fields: ownerFields })
      return true
    }
    // As in the POST, and before the first write: an agent set to a provider that does not exist would not start.
    // Clearing it (null or '') stays allowed, and a body without the field is not checked.
    if (typeof data.customProvider === 'string' && data.customProvider.trim() && !loadCustomProvider(data.customProvider.trim())) {
      json(res, { error: `Unknown custom provider: ${data.customProvider.trim()}` }, 400)
      return true
    }
    // Checked before the first write too. null clears the field; the main agent keeps the shared listing.
    if (data.skillOverrides !== undefined && data.skillOverrides !== null) {
      const err = isMainChannelsAgent(name) ? 'skillOverrides is not applicable to the main agent' : skillOverridesError(data.skillOverrides)
      if (err) { json(res, { error: err }, 400); return true }
    }
    // AGENTRENAME1125: the display name, cleaned the way the package install dialog cleans the owner's
    // (ownerDisplayName): one line, no S11 code point, at most 60 code points, no manifest-rule break. Only what people
    // read changes; the agent id, its folder and every route stay the slug. An empty name clears it (the title-cased id
    // shows again). Checked here, before the first write.
    let displayNameNext: string | undefined
    if (data.displayName !== undefined) {
      const raw = data.displayName
      const cleaned = typeof raw === 'string' && Array.from(raw).length <= OWNER_DISPLAY_NAME_MAX_INPUT ? ownerDisplayName(raw) : null
      if (cleaned === null) { json(res, { error: 'invalid_display_name' }, 400); return true }
      displayNameNext = cleaned ?? ''
    }
    // The agent's own non-secret env (agent-env.ts): checked whole, before the first write; one refused entry refuses
    // the save. It reaches only a local Claude launch, so a non-empty map is refused where nothing would apply it: a
    // Codex agent and a remote agent. (The main agent never gets here: its PUT branch above is read-only for this.)
    let envNext: Record<string, string> | undefined
    if (data.env !== undefined) {
      const check = checkAgentEnv(data.env)
      if (!check.ok) { json(res, { error: check.error, rejected: check.rejected }, 400); return true }
      if (Object.keys(check.env).length > 0) {
        const engineNext = data.engine ?? readAgentEngineConfigSafe(name).engine
        const where = engineNext === 'codex' ? 'a Codex agent' : readAgentRemoteHost(name) ? 'a remote agent' : null
        if (where) { json(res, { error: `env is not applied to ${where}: only a local Claude sub-agent's launch exports it` }, 400); return true }
      }
      envNext = check.env
    }

    // MIOAGENTINSTALL1114 (plan 4.2, 7.5; Dani B1, B2): a package agent's CLAUDE.md must keep starting with the
    // shell prefix, or its next start is refused (the guard's third condition, same test: the manifest file exists
    // and is not empty). The check runs on the very bytes the save writes (UTF-8, no BOM added, no line-end change),
    // and before the first write of this request.
    const claudeMdBytes = typeof data.claudeMd === 'string' ? Buffer.from(data.claudeMd, 'utf8') : null
    const packageAgent = name !== MAIN_AGENT_ID && hasPackageManifestFile(agentDir(name))
    if (claudeMdBytes !== null && packageAgent && !startsWithPackageShell(claudeMdBytes)) {
      json(res, {
        error: 'package_shell_required',
        message: 'This agent comes from a package: its CLAUDE.md must start with the two import lines (PACKAGE.md, an empty line, LOCAL.md), with nothing before them. Put them back at the very top, then save again.',
      }, 409)
      return true
    }
    // CODEXWEBSEARCH1224: with an older Codex the next start would refuse; say it now and store nothing. Turning the
    // switch off never asks. The wait stands before the reads below: from them to the write nothing may be awaited, or
    // the save would put back what others changed meanwhile. The path is run here, so it passes the save's own check first.
    if (data.codexWebSearch === true) {
      let bin: string | undefined
      try {
        bin = validateAgentEngineConfig(name, { ...boundaryConfigInput(recordFromEngineConfig(readAgentEngineConfig(name), 'api')), ...data }).codexBinary
      } catch (err) { json(res, { error: (err as Error).message }, 400); return true }
      if (!codexWebSearchOnThisSystem()) {
        json(res, { error: CODEX_WEB_SEARCH_MACOS_ONLY, code: 'web_search_macos_only' }, 409)
        return true
      }
      if (await refuseOldCodexForWebSearch(res, bin)) return true
      if (!isKnownAgent(name)) { json(res, { error: 'Agent not found' }, 404); return true }
    }
    const enginePath = join(configRoot, 'agent-config.json')
    const currentEngineConfig = readJsonObjectForWrite(enginePath)
    // CODEXCONFHATAR1212: the current boundary is the store's (readAgentEngineConfig), never the file's own value.
    let currentBoundary
    try { currentBoundary = readAgentEngineConfig(name) } catch (err) { json(res, { error: (err as Error).message }, 400); return true }
    const engineUpdate = data.engine !== undefined || data.codexConfigDir !== undefined ||
      data.codexSandbox !== undefined || data.codexIdentity !== undefined || data.codexWebSearch !== undefined
    const storedBoundary = boundaryConfigInput(recordFromEngineConfig(currentBoundary, 'api'))
    // CODEXWEBSEARCH1224: the switch belongs to the closed Codex mode. Leaving that mode turns it off; coming back does
    // not turn it on again.
    if ((data.codexSandbox ?? storedBoundary.codexSandbox) !== 'relay' || (data.engine ?? storedBoundary.engine) !== 'codex') delete storedBoundary.codexWebSearch
    let nextEngineConfig
    try {
      nextEngineConfig = validateAgentEngineConfig(name, {
        ...withoutBoundaryKeys(currentEngineConfig),
        ...storedBoundary,
        ...data,
      })
    } catch (err) { json(res, { error: (err as Error).message }, 400); return true }
    if (engineUpdate) {
      if (isAgentRunning(name)) { json(res, { error: 'Stop the agent before changing its engine configuration' }, 409); return true }
      if (nextEngineConfig.engine === 'codex') {
        try {
          const mcpJson = join(agentDir(name), '.mcp.json')
          const inherited = existsSync(mcpJson) ? undefined : inheritedMcpConfigForNewAgent(name, { log: false }).mcpServers
          const servers = existsSync(mcpJson) ? parseMcpServers(readFileSync(mcpJson, 'utf-8'), mcpJson)
            : inherited && typeof inherited === 'object' && !Array.isArray(inherited) ? inherited as Record<string, unknown> : {}
          // CODEXTGREPLY1216: the stored engine may still be claude here; the call is inside nextEngineConfig.engine === 'codex'.
          preflightCodexHome(nextEngineConfig.codexConfigDir!, agentDir(name), servers, nextEngineConfig.codexIdentity, { profile: nextEngineConfig.codexSandbox, agentName: name, webSearch: nextEngineConfig.codexWebSearch, codexBinary: nextEngineConfig.codexBinary, gromzo: readAgentGromzo(name), telegram: agentOwnTelegramBot(name) })
        } catch (err) { json(res, { error: (err as Error).message }, 400); return true }
      }
      // The store first: it is what the start reads. A pending field is cleared only by this PUT setting that very
      // field (the owner's explicit confirmation); a PUT of another engine field leaves it pending.
      const stillPending = (currentBoundary.pending ?? []).filter(field => data[field] === undefined)
      // The record keeps its origin unless this PUT sets one of the values a move or an import carried (engine, home,
      // identity): confirming only the sandbox leaves those values the move's, and the review list keeps showing them.
      const before = readEngineBoundaryStore()
      const previous = before.ok && Object.hasOwn(before.agents, name) ? before.agents[name].origin : undefined
      const ownerSet = data.engine !== undefined || data.codexConfigDir !== undefined || data.codexIdentity !== undefined
      writeEngineBoundaryRecord(name, recordFromEngineConfig(nextEngineConfig, ownerSet ? 'api' : previous ?? 'api', stillPending))
      atomicWriteFileSync(enginePath, JSON.stringify(omitDefaultCodexIdentity({ ...currentEngineConfig, ...nextEngineConfig }), null, 2))
      // Only the overrides identity has a launch file. The switch is saved by now, so a failure here is only logged.
      if (nextEngineConfig.engine !== 'codex' || nextEngineConfig.codexIdentity !== 'overrides') {
        try { removeCodexLaunchFile(name) } catch (err) { logger.error({ err, name }, 'Codex launch file not removed after the engine switch') }
      }
      if (nextEngineConfig.engine === 'codex') scaffoldAgentDir(name)
    } else if (data.codexModel !== undefined || data.codexEffort !== undefined || data.codexBinary !== undefined) {
      if (data.codexBinary !== undefined && isAgentRunning(name)) { json(res, { error: 'Stop the agent before changing its codexBinary' }, 409); return true }
      // CODEXUI1213: the model and the effort are launch-only. They change no home, sandbox or identity, so no stop and
      // no preflight: the store record takes them and the next start uses them. Pending and origin stay as they were.
      const before = readEngineBoundaryStore()
      const previous = before.ok && Object.hasOwn(before.agents, name) ? before.agents[name].origin : undefined
      writeEngineBoundaryRecord(name, recordFromEngineConfig(nextEngineConfig, previous ?? 'api', currentBoundary.pending ?? []))
    }

    if (data.memoryIsolation !== undefined) {
      // The main agent's cwd IS the install repo root, which is already a git
      // root: a memory boundary there is meaningless, and exposing the knob
      // for it would invite the classic main-agent footgun. Sub-agents only.
      if (isMainChannelsAgent(name)) {
        json(res, { error: 'memoryIsolation is not applicable to the main agent' }, 400)
        return true
      }
      writeAgentMemoryIsolation(name, data.memoryIsolation === true)
    }
    // Takes effect at the agent's next start (provisionIsolatedConfigDir merges it into its settings.json).
    if (data.skillOverrides !== undefined) writeAgentSkillOverrides(name, data.skillOverrides)
    if (data.codeMode !== undefined) {
      // CODEMODEFLAG1119: sub-agents only. The switch is read by startAgentProcess's launch command, and the main
      // agent never starts through it (its lifecycle is service-managed: channels.sh and the channel-monitor respawn).
      if (isMainChannelsAgent(name)) {
        json(res, { error: 'codeMode is not applicable to the main agent' }, 400)
        return true
      }
      // Q2 (Samu 81017): the owner's switch IS the acceptance of Code Mode's two confirmation windows. The keys go
      // into the agent's own isolated .claude.json while the switch is on and come out again when it goes off; no
      // file yet (never launched) is fine, the launch stamps it. An unreadable file refuses the switch, unchanged.
      // CODEMODEFOLLOW1119: off removes the watchdog marker first, or a watchdog relaunch before the next start would
      // turn Code Mode on in a config dir whose caveat keys just came out. On leaves it to the next start.
      if (data.codeMode !== true) {
        try {
          syncCodeModeMarker(name, false)
        } catch (err) {
          logger.warn({ err, name }, 'codeMode: the watchdog marker could not be removed')
          json(res, { error: 'codeMode: the watchdog marker could not be removed' }, 500)
          return true
        }
      }
      try {
        const ownConfigDir = agentIsolatedConfigDir(name)
        const perUser = readAgentRunAsUser(name) != null
        if (perUser) dropAgentConfigLinks(ownConfigDir, name)
        setCodeModeCaveats(join(ownConfigDir, '.claude.json'), data.codeMode === true, { groupShared: perUser })
      } catch (err) {
        logger.warn({ err, name }, 'codeMode: the isolated .claude.json could not be updated')
        json(res, { error: 'codeMode: the agent\'s isolated .claude.json could not be updated' }, 500)
        return true
      }
      writeAgentCodeMode(name, data.codeMode === true)
    }
    if (data.claudeMd !== undefined) {
      atomicWriteFileSync(join(configRoot, 'CLAUDE.md'), claudeMdBytes ?? data.claudeMd)
      // MIOAGENTINSTALL1114 (plan 7.2, Dani A3): a saved shell without the fleet-roster block would look like an
      // unfinished install; the roster writer puts the block back at once. The text is the owner's, so the save is
      // not refused when that fails: it is logged loudly instead.
      if (packageAgent) {
        ensureFleetRosterSection(name)
        if (!hasLaunchTrace(readFileOr(join(configRoot, 'CLAUDE.md'), ''))) {
          logger.error({ name }, 'package agent CLAUDE.md saved, but the fleet-roster block could not be written back')
        }
      }
      if (nextEngineConfig.engine === 'codex') syncCodexInstructions(configRoot, { profile: nextEngineConfig.codexSandbox })
      // A stale dashboard-editor buffer can carry a pre-federation snapshot
      // (or a block from a since-disabled state): reconcile the managed
      // federation section right after the write, not just at boot -- the
      // service runs for weeks between restarts. No-op for sub-agents.
      if (name === MAIN_AGENT_ID) ensureFederationClaudeMdSection()
    }
    if (data.soulMd !== undefined) atomicWriteFileSync(join(agentDir(name), 'SOUL.md'), data.soulMd)
    if (data.mcpJson !== undefined) writeMcpJsonFile(join(agentDir(name), '.mcp.json'), data.mcpJson)
    if (data.model !== undefined) {
      // PICKERCLIKAPU923: same gate as the picker and the POST, fresh probe.
      const cliGate = await refuseIfCliCannotLaunch(String(data.model))
      if (cliGate) { json(res, cliGate, 422); return true }
      // When a custom provider is being set (either in this same request or
      // already persisted), validate the model id to prevent apostrophe/shell
      // metacharacter breakout from the single-quoted `'${model}'` in the
      // agent launch command. Same allowlist as everywhere else (MODEL_ID_RE,
      // model-id.ts) -- a narrower ad-hoc regex here used to 400 the `[1m]`
      // 1M-context suffix for custom-provider agents even though it is the
      // install's own default model shape.
      const incomingProvider = data.customProvider !== undefined ? (data.customProvider || null) : readAgentCustomProvider(name)
      if (incomingProvider) {
        if (!isValidModelId(data.model)) {
          json(res, { error: new InvalidModelIdError(data.model).message }, 400)
          return true
        }
      }
      writeAgentModel(name, data.model)
    }
    // Card c755f4b2 Block B: optional generic capability tier. An unknown id
    // is a 400, never a persisted value -- storing one would leave the UI
    // showing a profile while resolution silently fell back to the install
    // default, i.e. a model change nobody asked for. Empty string clears it.
    if (data.modelProfile !== undefined) {
      if (data.modelProfile === '' || data.modelProfile === null) {
        writeAgentModelProfile(name, null)
      } else if (isModelProfileId(data.modelProfile)) {
        const mapState = readModelProfileMap()
        if (!mapState) {
          json(res, { error: 'No model-profile map is provisioned on this deployment; a modelProfile cannot be honoured yet.' }, 400)
          return true
        }
        if (!mapState.ok) {
          json(res, { error: `Model-profile map is unusable: ${mapState.error}` }, 400)
          return true
        }
        writeAgentModelProfile(name, data.modelProfile)
      } else {
        json(res, { error: `modelProfile must be one of ${MODEL_PROFILE_IDS.join('|')}` }, 400)
        return true
      }
    }
    if (data.customProvider !== undefined) {
      writeAgentCustomProvider(name, data.customProvider || null)
    }
    if (displayNameNext !== undefined) writeAgentDisplayName(name, displayNameNext)
    if (envNext !== undefined) writeAgentEnv(name, envNext)
    if (data.authMode !== undefined) {
      writeAgentAuthMode(name, data.authMode)
      if (data.authMode === 'api' && typeof data.apiKey === 'string' && data.apiKey.trim()) {
        setSecret(`agent-${name}-api-key`, `API key for agent ${name}`, data.apiKey.trim())
      }
      if (data.authMode !== 'api') {
        deleteSecret(`agent-${name}-api-key`)
      }
    }
    // Named Claude plan id. Empty string clears it (-> raw claudeConfigDir /
    // default). A non-empty id MUST exist in the registry, otherwise the
    // dashboard would show the agent as plan-assigned while launch silently
    // falls back to a different login (state/launch drift). Reject unknown ids
    // rather than persist them.
    if (data.claudePlan !== undefined) {
      // The main agent's Claude login comes up via channels.sh (hardcoded
      // CLAUDE_CONFIG_DIR), not this per-agent path, so a plan set here would be
      // a silent no-op at launch. Reject loudly rather than mislead the UI.
      if (name === MAIN_AGENT_ID) {
        json(res, { error: 'main agent plan is managed via channels.sh, not settable here' }, 400)
        return true
      }
      const planId = data.claudePlan.trim()
      if (planId && !readClaudePlans().some(p => p.id === planId)) {
        json(res, { error: `Ismeretlen Claude plan id: ${planId}` }, 400)
        return true
      }
      writeAgentClaudePlan(name, planId)
    }
    // The name as stored (cleaned), so the dashboard shows what was saved, not what was typed.
    json(res, displayNameNext !== undefined ? { ok: true, displayName: readAgentDisplayName(name) } : { ok: true })
    return true
  }

  if (agentMatch && method === 'DELETE') {
    const name = decodeURIComponent(agentMatch[1])
    // A directory named after the main agent is not a sub-agent: deleting it
    // here would remove whatever it holds and strip the main agent from every
    // team's reportsTo/delegatesTo (MAINGHOST1024).
    if (isMainChannelsAgent(name)) { json(res, { error: 'The main agent cannot be deleted' }, 400); return true }
    const dir = agentDir(name)
    if (!existsSync(dir)) { json(res, { error: 'Agent not found' }, 404); return true }
    // OWNERGATE2-1104: stops the agent and removes its whole directory, irreversibly; owner-only, before the desired
    // run-state, the stop or the removal is touched.
    const byOwner = mayActAsOwner(ctx.auth, req)
    // 'x%2F..' decodes to the agents/ folder itself: the button-free path takes one plain folder name only.
    const plainName = name === basename(name) && name !== '.' && name !== '..'
    if (!byOwner && (!plainName || !mayActInternally(ctx.auth, req, 'agent_delete', `agent ${name} deleted`))) {
      refuseOwner(res, 'Deleting an agent needs the dashboard login (an owner session).')
      return true
    }
    // Clear the desired run-state FIRST, before anything yields. Deleting an
    // agent is at least as strong a statement of intent as stopping one, so it
    // must clear the state the same way /stop does: without this the name
    // outlives its directory in agents-desired.json, the reconciler keeps
    // trying to start something that no longer exists (a permanent error-level
    // line for a machine behaving correctly), and -- the sharper hazard --
    // re-creating an agent with the same name later starts it immediately,
    // unasked.
    //
    // The ordering is load-bearing, not cosmetic. stopAgentProcess() now awaits
    // (it used to block the event loop with execSync('sleep 2')), so the ~2s it
    // spends settling is a window in which other work runs. The agent is
    // already dead in that window but would still be listed as desired, and
    // channel-monitor's reconcileDesiredAgents() sweep -- which fires every 60s
    // looking for exactly "desired but not running" -- would start it back up.
    // The rmSync below would then delete the directory out from under a live
    // session, producing precisely the orphan-ghost this handler exists to
    // prevent. Clearing intent up front makes the agent invisible to the
    // reconciler for the whole teardown.
    removeDesiredAgent(name)
    // Stop the running tmux session BEFORE removing the dir. Otherwise the
    // orphaned session survives the delete, rewrites a minimal .claude-config
    // under agents/<name>/, and the agent "returns" as an empty draft (persona
    // gone) that still reports running=true, with the model reset to the default.
    // stopAgentProcess() reads config from the dir (remote host, channel
    // provider) for its orphan reap, so it must run while the dir still exists.
    if (isAgentRunning(name)) await stopAgentProcess(name)
    // An assign may be copying a skill into this directory: the removal waits on the skills directory queue.
    await serializeSkillsDir(async () => {
      // Started again while the removal waited (by hand: the reconciler no longer wants it): stop it first,
      // for the same reason as above.
      if (isAgentRunning(name)) await stopAgentProcess(name)
      if (byOwner) rmSync(dir, { recursive: true, force: true })
      else if (existsSync(dir)) setAsideDeleted(dir, `agent-${name}`)
    })
    // CODEXCONFHATAR1212: a later agent of the same name must not inherit this one's boundary record.
    try { writeEngineBoundaryRecord(name, null) } catch (err) { logger.error({ err, name }, 'engine boundary record not removed with the agent') }
    try { removeCodexLaunchFile(name) } catch (err) { logger.error({ err, name }, 'Codex launch file not removed with the agent') }
    cleanupTeamReferences(name)
    json(res, { ok: true })
    return true
  }

  // GET /api/agents/:name/voice-config
  const voiceConfigMatch = path.match(/^\/api\/agents\/([^/]+)\/voice-config$/)
  if (voiceConfigMatch && method === 'GET') {
    const name = decodeURIComponent(voiceConfigMatch[1])
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    json(res, { ...readAgentVoiceConfig(name), availableVoices: Array.from(KNOWN_VOICE_MODELS) })
    return true
  }

  // PUT /api/agents/:name/voice-config
  // Body: { responseMode?: 'text'|'voice'|'auto', voiceModel?: string, transcribeInbound?: boolean,
  //         pitchSemitones?: number (-6..+6), speed?: number (0.8..1.25), sttLanguages?: string[] }
  if (voiceConfigMatch && method === 'PUT') {
    const name = decodeURIComponent(voiceConfigMatch[1])
    // OWNERGATE3-1104: writes the agent's voice config (reply as text or voice, which voice model, whether inbound
    // voice is transcribed), i.e. how the agent talks to the owner's channel; owner-only, before the body is read.
    if (!mayActInternally(ctx.auth, req, 'agent_voice', `voice settings of ${name} changed`)) {
      refuseOwner(res, 'Changing an agent\'s voice settings needs the dashboard login (an owner session).')
      return true
    }
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const body = await readBody(req)
    let data: { responseMode?: string; voiceModel?: string; transcribeInbound?: unknown; pitchSemitones?: unknown; speed?: unknown; sttLanguages?: unknown }
    try { data = JSON.parse(body.toString()) } catch { json(res, { error: 'invalid JSON' }, 400); return true }
    try {
      writeAgentVoiceConfig(name, {
        responseMode: data.responseMode as 'text' | 'voice' | 'auto' | undefined,
        voiceModel: data.voiceModel,
        transcribeInbound: data.transcribeInbound as boolean | undefined,
        // Type and range are validated in writeAgentVoiceConfig (a string "2" is refused, not coerced).
        pitchSemitones: data.pitchSemitones as number | undefined,
        speed: data.speed as number | undefined,
        sttLanguages: data.sttLanguages as string[] | undefined,
      })
    } catch (err: unknown) {
      json(res, { error: err instanceof Error ? err.message : 'invalid config' }, 400)
      return true
    }
    json(res, { ok: true, ...readAgentVoiceConfig(name) })
    return true
  }

  return false
}
