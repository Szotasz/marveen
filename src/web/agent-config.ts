import { validateAgentEngine, refuseAgentWritableCodexBinary, resolveAgentEngine, codexLaunchValues, resolveCodexBinary, resolveCodexWebSearch, resolveCodexConfigDir, resolveCodexIdentity, resolveCodexSandbox, type AgentEngineConfig, type CodexSandboxProfile } from './agent-engine.js'
import { readFileSync, existsSync, readdirSync, statSync, lstatSync, realpathSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { PROJECT_ROOT, MAIN_AGENT_ID, DEFAULT_AGENT_MODEL } from '../config.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { readEnvFile } from '../env.js'
import { getEffectiveSettingValue } from '../settings-store.js'
import { parseExtraChannels, wantsGromzo } from './agent-extra-channels.js'
import { channelStateDir, readChannelToken, type ChannelProviderType } from '../channel-provider.js'
import { logger } from '../logger.js'
import { EXTERNAL_IMPORTS_SHORTENED } from '../pane-state.js'
import { LAUNCHER_CHANNEL_PLUGIN_IDS } from './plugin-ids.js'
import { safeJoin } from './sanitize.js'
import { hasPackageManifestFile, isHiddenByInstallMarker, startsWithPackageShell } from './agent-package/marker.js'
import { isValidModelId, InvalidModelIdError } from '../model-id.js'
import { cachedClaudeCliVersion } from './claude-cli-version.js'
import { latestModelChoice, newestForChoice, readLatestModelRecord, settleLatestModel, type LatestModelChoice, type LatestModelRecord } from './latest-model.js'
import {
  resolveAgentModelFromConfig,
  validateModelProfileMap,
  type AgentModelConfig,
  type ModelProfileMapState,
  type ModelResolution,
} from '../model-profiles.js'
import { expandAndValidateConfigDir, hasParentTraversal } from '../config-dir-path.js'
import { readSenderRoleGates, senderRoleGatesPath, storedGateConfig, UNREADABLE_GATES_POLICY } from './sender-role-gate-store.js'
import {
  ENGINE_BOUNDARY_KEYS, boundaryConfigInput, engineBoundaryPath, hasCodexTrace, readEngineBoundaryStore,
  recordFromEngineConfig, recordFromUnconfirmedConfig, withoutBoundaryKeys, type BoundaryRecord, type PendingField,
} from './agent-engine-boundary.js'
import {
  isValidPitchSemitones, isValidSpeed,
  VOICE_PITCH_DEFAULT, VOICE_PITCH_MIN, VOICE_PITCH_MAX,
  VOICE_SPEED_DEFAULT, VOICE_SPEED_MIN, VOICE_SPEED_MAX,
} from './voice-style.js'

export const AGENTS_BASE_DIR = join(PROJECT_ROOT, 'agents')

// Install-wide default (DEFAULT_AGENT_MODEL: config-overrides.json > .env >
// distribution default). Re-exported under the historical name so the many
// call sites -- and the 'inherit' alias below -- keep working unchanged.
export const DEFAULT_MODEL = DEFAULT_AGENT_MODEL

// Map short model names to full Claude model IDs (backwards compat with old configs)
export const MODEL_ALIASES: Record<string, string> = {
  'opus': 'claude-opus-5[1m]',
  'sonnet': 'claude-sonnet-5',
  'sonnet-5-6': 'claude-sonnet-5-6',
  'sonnet56': 'claude-sonnet-5-6',
  'sonnet-5-5': 'claude-sonnet-5-5',
  'sonnet55': 'claude-sonnet-5-5',
  'sonnet-5': 'claude-sonnet-5',
  'sonnet5': 'claude-sonnet-5',
  'opus-5-6': 'claude-opus-5-6[1m]',
  'opus56': 'claude-opus-5-6[1m]',
  'opus-5': 'claude-opus-5',
  'opus5': 'claude-opus-5',
  'haiku': 'claude-haiku-4-5',
  'haiku-5-5': 'claude-haiku-5-5',
  'haiku55': 'claude-haiku-5-5',
  'fable': 'claude-fable-5',
  'fable-5': 'claude-fable-5',
  'fable5': 'claude-fable-5',
  'fable-5-2': 'claude-fable-5-2',
  'fable52': 'claude-fable-5-2',
  'inherit': DEFAULT_MODEL,
}

export function agentDir(name: string): string {
  // safeJoin rejects path-traversal components. The first line of defense is
  // still sanitizeAgentName() at the create-endpoint, but going through
  // safeJoin turns every non-whitelisted `name` (e.g. a buggy internal caller
  // that forgot to sanitize) into an explicit throw instead of silently
  // writing outside AGENTS_BASE_DIR.
  return safeJoin(AGENTS_BASE_DIR, name)
}

export function agentConfigRoot(name: string): string {
  if (name === MAIN_AGENT_ID) return PROJECT_ROOT
  return agentDir(name)
}

export function readFileOr(path: string, fallback: string): string {
  try { return readFileSync(path, 'utf-8') } catch { return fallback }
}

// JSONCLOBBER926 (card 035e46d0): the read half of every read-modify-write on a
// JSON config file (agent-config.json, .mcp.json, settings.json, task-config).
// Until now each site did `try { JSON.parse(readFileOr(path, '{}')) } catch {}`
// and then WROTE the result back: a file that existed but was unreadable or
// not valid JSON (a half-written save, a stray character, a permissions slip)
// was silently replaced by a one-key object, and every other setting in it was
// gone with no log line -- the same silent-swallow class as the Ollama case.
// A MISSING file is the normal "first write" and yields {}. An EXISTING file
// that cannot be read or parsed as a JSON object is a fault: warn with the
// path and refuse (throw), so the caller's request fails visibly (the route
// layer answers 500 with the message) instead of destroying the file. Same
// rule hook-registration-guard already applies to settings.json ("never
// destroy a user's settings on a parse error").
// A JSON.parse error message is NOT safe to log: on Node 22 V8 quotes ~10
// characters of the input around the bad byte ("Unexpected token 's',
// ..."API_KEY":sk-FAKE-12"... is not valid JSON"), and the files this helper
// guards (.mcp.json, settings.json) are exactly the ones that carry API keys.
// Keep only the position, never the excerpt (review on #1600).
export function redactJsonParseMessage(message: string): string {
  const pos = /at position \d+(?: \(line \d+ column \d+\))?/.exec(message)
  return pos ? `SyntaxError ${pos[0]}` : 'SyntaxError (excerpt omitted)'
}

/** The servers in the text of a .mcp.json. A text that does not parse is refused by the file's name, never quoted. */
export function parseMcpServers(text: string, path: string): Record<string, unknown> {
  try {
    return JSON.parse(text).mcpServers ?? {}
  } catch {
    throw new Error(`${path} is not a valid JSON object`)
  }
}

export function readJsonObjectForWrite(path: string, read = (file: string) => readFileSync(file, 'utf-8')): Record<string, unknown> {
  if (!existsSync(path)) return {}
  let raw: string
  try {
    raw = read(path)
  } catch (err) {
    logger.warn({ path, err: (err as Error)?.message }, 'JSON config exists but cannot be read -- refusing to overwrite it')
    throw new Error(`${path} exists but cannot be read; refusing to overwrite it`)
  }
  if (!raw.trim()) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    logger.warn({ path, err: redactJsonParseMessage(String((err as Error)?.message ?? err)) }, 'JSON config is not valid JSON -- refusing to overwrite it (fix or remove the file)')
    throw new Error(`${path} is not valid JSON; refusing to overwrite it`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    logger.warn({ path }, 'JSON config is not an object -- refusing to overwrite it')
    throw new Error(`${path} is not a JSON object; refusing to overwrite it`)
  }
  return parsed as Record<string, unknown>
}

export function extractDescriptionFromClaudeMd(content: string): string {
  // Try to grab first meaningful paragraph after any heading
  const lines = content.split('\n').filter((l) => l.trim() && !l.startsWith('#'))
  return lines[0]?.trim().slice(0, 200) || ''
}

export function findAvatarForAgent(name: string): string | null {
  const dir = agentDir(name)
  for (const ext of ['.png', '.jpg', '.jpeg', '.webp']) {
    const p = join(dir, `avatar${ext}`)
    if (existsSync(p)) return p
  }
  return null
}

export function resolveModelId(raw: string): string {
  return MODEL_ALIASES[raw] || raw
}

// ---- model-profile map (deployment-local, card c755f4b2 Block B) -------------
//
// store/ is gitignored, so the concrete profile -> model mapping never leaves
// the machine. config-examples/model-profile-map.example.json documents the
// shape. A missing map is FINE: every agent that names a concrete `model`
// keeps working untouched, which is every agent today.
const MODEL_PROFILE_MAP_PATH = join(PROJECT_ROOT, 'store', 'model-profile-map.json')

let cachedProfileMap: { state: ModelProfileMapState; mtimeMs: number } | null = null

export function readModelProfileMap(): ModelProfileMapState | null {
  try {
    if (!existsSync(MODEL_PROFILE_MAP_PATH)) return null
    const mtimeMs = statSync(MODEL_PROFILE_MAP_PATH).mtimeMs
    if (cachedProfileMap && cachedProfileMap.mtimeMs === mtimeMs) return cachedProfileMap.state
    let state: ModelProfileMapState
    try {
      state = validateModelProfileMap(JSON.parse(readFileSync(MODEL_PROFILE_MAP_PATH, 'utf-8')))
    } catch {
      state = { ok: false, error: 'profile_map_unparseable' }
    }
    cachedProfileMap = { state, mtimeMs }
    return state
  } catch {
    return { ok: false, error: 'profile_map_read_error' }
  }
}

export function invalidateModelProfileMapCache(): void {
  cachedProfileMap = null
}

// Full resolution result, for callers that need to show or log WHY an agent is
// on a given model (the /api/agents payload, the profile canary).
export function resolveAgentModelDetailed(name: string): ModelResolution {
  const configPath = join(agentDir(name), 'agent-config.json')
  let config: AgentModelConfig
  try {
    config = JSON.parse(readFileOr(configPath, '{}')) as AgentModelConfig
  } catch {
    return { model: DEFAULT_MODEL, source: 'default' }
  }
  const latest = latestModelOf(config)
  if (latest) return { model: latest.model, source: 'explicit_model' }
  return resolveAgentModelFromConfig(config, readModelProfileMap(), DEFAULT_MODEL, resolveModelId)
}

// MODELLATEST1223: "always the newest Sonnet / Opus" (latest-model.ts). The model of the last start, the fallback's while
// one is active; before the first start, the newest one the installed CLI can launch.
export interface AgentLatestModel { choice: LatestModelChoice; model: string; fallback: boolean }

function latestModelOf(config: AgentModelConfig): AgentLatestModel | null {
  const choice = config && latestModelChoice(config)
  if (!choice) return null
  const rec = readLatestModelRecord(config)
  return { choice, model: rec?.fallback?.model ?? rec?.model ?? newestForChoice(choice, cachedClaudeCliVersion()), fallback: !!rec?.fallback }
}

export function agentLatestModel(name: string): AgentLatestModel | null {
  try { return latestModelOf(JSON.parse(readFileOr(join(agentDir(name), 'agent-config.json'), '{}'))) } catch { return null }
}

export function readAgentLatestRecord(name: string): LatestModelRecord | null {
  try { return readLatestModelRecord(JSON.parse(readFileOr(join(agentDir(name), 'agent-config.json'), '{}'))) } catch { return null }
}

/** Rewrites the record of an agent on a "latest" choice; false (and no write) for any other agent or an unchanged record. */
function updateLatestRecord(name: string, next: (choice: LatestModelChoice, rec: LatestModelRecord | null) => LatestModelRecord | null): boolean {
  const configPath = join(agentDir(name), 'agent-config.json')
  if (!agentLatestModel(name)) return false
  const config = readJsonObjectForWrite(configPath)
  const choice = latestModelChoice(config)
  if (!choice) return false
  const record = next(choice, readLatestModelRecord(config))
  if (!record || JSON.stringify(record) === JSON.stringify(config.latestModel)) return false
  config.latestModel = record
  atomicWriteFileSync(configPath, JSON.stringify(config, null, 2))
  return true
}

/** The start's step, the only one that moves the model. The CLI is measured only for an agent on a "latest" choice. */
export function settleAgentLatestModel(name: string, opts: { cliVersion: () => string | null; now: number; revertAfterMs: number; plan?: () => string | null; spent?: (plan: string) => boolean }): void {
  updateLatestRecord(name, (choice, rec) => settleLatestModel(choice, rec, { ...opts, cliVersion: opts.cliVersion() }))
}

/** The usage-limit fallback of such an agent, kept beside its choice (null ends it). False: not on a "latest" choice. */
export function setAgentLatestFallback(name: string, fallback: LatestModelRecord['fallback'] | null): boolean {
  const latest = agentLatestModel(name)
  if (!latest) return false
  if (fallback && !isValidModelId(fallback.model)) throw new InvalidModelIdError(fallback.model)
  updateLatestRecord(name, (choice, rec) => {
    const { fallback: _ended, ...base } = rec ?? { choice, model: latest.model }
    return fallback ? { ...base, fallback } : base
  })
  return true
}

/** The owner was told about the switch to `model`; a newer switch recorded meanwhile stays. */
export function clearAgentLatestSwitch(name: string, model: string): void {
  updateLatestRecord(name, (_choice, rec) => {
    if (!rec || rec.model !== model) return null
    const { switchedFrom: _told, ...rest } = rec
    return rest
  })
}

// Unchanged contract: the concrete model id this agent runs on. For every
// config that names a `model` -- which is all of them today -- this returns
// byte-identically what it returned before Block B existed.
export function readAgentModel(name: string): string {
  return resolveAgentModelDetailed(name).model
}

// Card c755f4b2 Block B. Passing null REMOVES the key rather than writing a
// null: an absent field and an explicit null must not become two ways of
// saying the same thing in a config a human also edits by hand.
export function writeAgentModelProfile(name: string, profile: string | null): void {
  const configPath = join(agentDir(name), 'agent-config.json')
  let config: Record<string, unknown> = {}
  config = readJsonObjectForWrite(configPath)
  if (profile === null) delete config.modelProfile
  else config.modelProfile = profile
  atomicWriteFileSync(configPath, JSON.stringify(config, null, 2))
}

export function writeAgentModel(name: string, model: string): void {
  if (!isValidModelId(model)) throw new InvalidModelIdError(model)
  const configPath = join(agentDir(name), 'agent-config.json')
  let config: Record<string, unknown> = {}
  config = readJsonObjectForWrite(configPath)
  config.model = model
  delete config.latestModel // the last start's record belongs to the previous choice (MODELLATEST1223)
  atomicWriteFileSync(configPath, JSON.stringify(config, null, 2))
}

export function readAgentDisplayName(name: string): string {
  const configPath = join(agentDir(name), 'agent-config.json')
  try {
    const config = JSON.parse(readFileOr(configPath, '{}'))
    const raw = typeof config.displayName === 'string' ? config.displayName.trim() : ''
    if (raw) return raw
  } catch { /* fall through */ }
  // Fall back to a title-cased version of the sanitized name.
  return name.charAt(0).toUpperCase() + name.slice(1)
}

/** The agent's own non-secret env map as stored (agent-env.ts), unvalidated: the launch validates it again. */
export function readAgentEnv(name: string): unknown {
  try {
    const config = JSON.parse(readFileOr(join(agentDir(name), 'agent-config.json'), '{}'))
    return config && typeof config === 'object' ? config.env : undefined
  } catch {
    return undefined
  }
}

/** Writes an env map checked by checkAgentEnv; an empty map removes the key. */
export function writeAgentEnv(name: string, env: Record<string, string>): void {
  const configPath = join(agentDir(name), 'agent-config.json')
  const config = readJsonObjectForWrite(configPath)
  if (Object.keys(env).length === 0) delete config.env
  else config.env = env
  atomicWriteFileSync(configPath, JSON.stringify(config, null, 2))
}

/** An empty name removes the key, so readAgentDisplayName falls back to the title-cased id again (AGENTRENAME1125). */
export function writeAgentDisplayName(name: string, displayName: string): void {
  const configPath = join(agentDir(name), 'agent-config.json')
  let config: Record<string, unknown> = {}
  config = readJsonObjectForWrite(configPath)
  if (displayName === '') delete config.displayName
  else config.displayName = displayName
  atomicWriteFileSync(configPath, JSON.stringify(config, null, 2))
}

// A short, owner-written role line ("P+R", "JIRA ügyintéző") shown under the
// agent's name in the team graph. The CLAUDE.md description is a full sentence
// and does not fit a graph node; the role label (leader/member) says where the
// agent sits, not what it does.
export const AGENT_TAGLINE_MAX = 60

export function readAgentTagline(name: string): string {
  const configPath = join(agentDir(name), 'agent-config.json')
  try {
    const config = JSON.parse(readFileOr(configPath, '{}'))
    if (typeof config.tagline === 'string') return config.tagline.trim().slice(0, AGENT_TAGLINE_MAX)
  } catch { /* fall through */ }
  return ''
}

export function writeAgentTagline(name: string, tagline: string): void {
  const configPath = join(agentDir(name), 'agent-config.json')
  const config = readJsonObjectForWrite(configPath)
  const clean = tagline.trim().slice(0, AGENT_TAGLINE_MAX)
  if (clean) config.tagline = clean
  else delete config.tagline
  atomicWriteFileSync(configPath, JSON.stringify(config, null, 2))
}

export function readAgentSecurityProfile(name: string): string {
  const configPath = join(agentDir(name), 'agent-config.json')
  try {
    const config = JSON.parse(readFileOr(configPath, '{}'))
    if (typeof config.securityProfile === 'string' && config.securityProfile.trim()) {
      return config.securityProfile.trim()
    }
  } catch { /* fall through */ }
  return 'default'
}

// expandAndValidateConfigDir and its rules live in ../config-dir-path.ts
// (dependency-free, shared with the settings registry); re-exported here for
// the existing callers.
export { expandAndValidateConfigDir } from '../config-dir-path.js'

// Pure-logic resolver for the optional per-agent claudeConfigDir field.
// Takes the raw agent-config.json text (or `{}` when no file exists) plus an
// explicit home-dir, and returns the absolute path to use as
// CLAUDE_CONFIG_DIR, or null when the field is missing/blank/non-string or
// the JSON is unparseable. Tilde forms are expanded against the supplied
// homeDir. Kept dependency-free so it can be unit-tested without the fs.
export function resolveClaudeConfigDir(
  rawConfigJson: string,
  homeDir: string,
): string | null {
  let config: unknown
  try { config = JSON.parse(rawConfigJson) } catch { return null }
  if (!config || typeof config !== 'object') return null
  const value = (config as Record<string, unknown>).claudeConfigDir
  if (typeof value !== 'string') return null
  return expandAndValidateConfigDir(value, homeDir)
}

// Optional per-agent override for the Claude Code config directory. When set,
// the launcher injects CLAUDE_CONFIG_DIR into the tmux command, letting that
// agent use a different login (credentials, plugins, sessions) than the host
// default. When null, no env var is injected and Claude Code uses its built-in
// default location (`~/.claude/` on macOS/Linux).
export function readAgentClaudeConfigDir(name: string): string | null {
  const configPath = join(agentDir(name), 'agent-config.json')
  return resolveClaudeConfigDir(readFileOr(configPath, '{}'), homedir())
}

// --- Remote agent config (remoteHost + remoteWorkdir) ---
//
// When BOTH a valid host and a valid absolute workdir are present, the agent's
// tmux session runs on a remote machine over ssh instead of locally. Validation
// mirrors resolveClaudeConfigDir's whitelist-not-blacklist philosophy: the host
// is passed as a raw ssh-destination argv element (never shell-interpolated), so
// the charset is defense-in-depth, but the workdir IS inlined into the remote
// launch command (shQuoted), so it is validated strictly too.

// ssh alias or user@host. NO ':' -- `ssh host:port` is not valid syntax; the
// port belongs in the ~/.ssh/config `Port` directive. No leading '-': the host is
// an ssh argv element with no `--` before it, so `-Jx` or `-oX` would be read as
// an ssh option, not a destination.
const REMOTE_HOST_ALLOWED = /^[A-Za-z0-9_.@][A-Za-z0-9_.@-]*$/
// Absolute path only. Tilde is rejected: a `~/proj` workdir would encode to
// `~-proj` for the --continue probe but Claude Code stores the tilde-EXPANDED
// path as `-home-user-proj`, so the probe would never match and --continue would
// be silently dropped. Requiring an absolute path makes the encoding
// deterministic.
const REMOTE_WORKDIR_ALLOWED = /^\/[A-Za-z0-9_./@+-]*$/

export interface RemoteAgentConfig {
  host: string | null
  workdir: string | null
}

// Pure resolver: takes the raw agent-config.json text and returns the remote
// {host, workdir}. An agent is "remote" only when BOTH validate; a
// half-configured agent (host set but workdir invalid, or vice-versa) is
// treated as local (both null) so it never launches into an undefined dir.
export function resolveRemoteConfig(rawConfigJson: string): RemoteAgentConfig {
  const NONE: RemoteAgentConfig = { host: null, workdir: null }
  let config: unknown
  try { config = JSON.parse(rawConfigJson) } catch { return NONE }
  if (!config || typeof config !== 'object') return NONE
  const rawHost = (config as Record<string, unknown>).remoteHost
  const rawWorkdir = (config as Record<string, unknown>).remoteWorkdir
  if (typeof rawHost !== 'string' || typeof rawWorkdir !== 'string') return NONE
  const host = rawHost.trim()
  const workdir = rawWorkdir.trim()
  if (!host || !workdir) return NONE
  if (!REMOTE_HOST_ALLOWED.test(host)) return NONE
  if (!REMOTE_WORKDIR_ALLOWED.test(workdir)) return NONE
  if (hasParentTraversal(workdir)) return NONE
  return { host, workdir }
}

export function readAgentRemoteConfig(name: string): RemoteAgentConfig {
  const configPath = join(agentDir(name), 'agent-config.json')
  return resolveRemoteConfig(readFileOr(configPath, '{}'))
}

// Convenience for the many callers that only need the host to decide whether a
// session is remote. Returns null for local agents.
export function readAgentRemoteHost(name: string): string | null {
  return readAgentRemoteConfig(name).host
}

// A POSIX-ish account name. Deliberately narrow: this value is passed to
// `sudo -u`, so anything outside [a-z0-9_-] (and a leading letter/underscore)
// is rejected rather than escaped. 32 chars is the useradd limit.
const RUN_AS_USER_ALLOWED = /^[a-z_][a-z0-9_-]{0,31}$/

// Pure resolver: which OS user this agent's tmux server belongs to, or null when
// the agent shares the router's own user (today's default for every agent).
//
// Why this exists: tmux refuses a cross-user connection even when the socket
// permissions allow it (measured 2026-08-19: "access not allowed"), so reaching
// an agent that runs under its own uid means running tmux AS that user. The
// value is only ever used with `sudo -n -u <user> tmux ...`, backed by a
// per-agent sudoers rule that grants that one binary and nothing else.
export function resolveRunAsUser(rawConfigJson: string): string | null {
  let config: unknown
  try { config = JSON.parse(rawConfigJson) } catch { return null }
  if (!config || typeof config !== 'object') return null
  const raw = (config as Record<string, unknown>).runAsUser
  if (typeof raw !== 'string') return null
  const user = raw.trim()
  if (!user || !RUN_AS_USER_ALLOWED.test(user)) return null
  return user
}

// EXTIMPORT1211: the absolute paths of the external CLAUDE.md imports the
// owner approved for this agent (agent-config.json "approvedExternalImports").
// Only these let answerFirstRunGates accept Claude Code's "Allow external
// CLAUDE.md file imports?" dialog on the agent's behalf; with no list (the
// default) the dialog parks and the owner is alerted, as before. Only absolute,
// whitespace-free paths count; anything else in the list is ignored.
//
// The list is compared with the files the dialog itself names, row by row (see
// externalImportsApproved), so every import counts, whatever form it was written
// in, and one unapproved file parks the dialog. Write each path the way the
// dialog shows it: absolute, resolved. A path too long for the pane is shown
// shortened ("…") and never matches, so such an import always waits for a human;
// an entry with that sign is ignored here too.
//
// The answer is stored for the whole project, so imports added later load
// without a question: the list limits the answer to the dialog, not what the
// agent may import.
export function readAgentApprovedExternalImports(name: string): string[] {
  const configPath = join(agentDir(name), 'agent-config.json')
  try {
    const raw = (JSON.parse(readFileOr(configPath, '{}')) as Record<string, unknown>).approvedExternalImports
    if (!Array.isArray(raw)) return []
    return raw
      .filter((p): p is string => typeof p === 'string' && /^\/\S+$/.test(p.trim()) && !p.includes(EXTERNAL_IMPORTS_SHORTENED))
      .map(p => p.trim())
  } catch {
    return []
  }
}

export function readAgentRunAsUser(name: string): string | null {
  const configPath = join(agentDir(name), 'agent-config.json')
  return resolveRunAsUser(readFileOr(configPath, '{}'))
}

// Validate-and-persist the remote config. Empty strings clear the fields
// (revert the agent to local). Returns the resolved config on success, or an
// error string when a non-empty value fails validation.
export function writeAgentRemoteConfig(
  name: string,
  host: string,
  workdir: string,
): { ok: true; remote: RemoteAgentConfig } | { ok: false; error: string } {
  const h = host.trim()
  const w = workdir.trim()
  const configPath = join(agentDir(name), 'agent-config.json')
  let config: Record<string, unknown> = {}
  config = readJsonObjectForWrite(configPath)

  // Clearing: both empty -> remove the fields, agent becomes local.
  if (!h && !w) {
    delete config.remoteHost
    delete config.remoteWorkdir
    atomicWriteFileSync(configPath, JSON.stringify(config, null, 2))
    return { ok: true, remote: { host: null, workdir: null } }
  }

  // Setting: both required and both must validate together.
  if (!h || !w) {
    return { ok: false, error: 'Both remoteHost and remoteWorkdir are required (or both empty to clear).' }
  }
  const probe = resolveRemoteConfig(JSON.stringify({ remoteHost: h, remoteWorkdir: w }))
  if (!probe.host || !probe.workdir) {
    return {
      ok: false,
      error: 'Invalid remoteHost (alias or user@host, no port/metachars) or remoteWorkdir (must be an absolute path without `..`).',
    }
  }
  config.remoteHost = probe.host
  config.remoteWorkdir = probe.workdir
  atomicWriteFileSync(configPath, JSON.stringify(config, null, 2))
  return { ok: true, remote: probe }
}

export function readAgentChannelProvider(name: string): string | null {
  const configPath = join(agentDir(name), 'agent-config.json')
  try {
    const config = JSON.parse(readFileOr(configPath, '{}'))
    if (typeof config.channelProvider === 'string' && config.channelProvider.trim()) {
      return config.channelProvider.trim()
    }
  } catch { /* fall through */ }
  return null
}

export function writeAgentChannelProvider(name: string, provider: string): void {
  const configPath = join(agentDir(name), 'agent-config.json')
  let config: Record<string, unknown> = {}
  config = readJsonObjectForWrite(configPath)
  config.channelProvider = provider
  atomicWriteFileSync(configPath, JSON.stringify(config, null, 2))
}

// Per-agent CO-LISTEN channels (AGENTEXTRACH1006): providers an agent serves IN
// ADDITION to its channelProvider, e.g. a Telegram agent that also answers on
// Slack. The sub-agent counterpart of the main agent's CHANNEL_PLUGINS_EXTRA.
// Absent field -> [] -> the launch is byte-identical to before. Unknown values
// and the primary provider itself are dropped (see parseExtraChannels).
export function readAgentExtraChannels(name: string): ChannelProviderType[] {
  const configPath = join(agentDir(name), 'agent-config.json')
  try {
    const config = JSON.parse(readFileOr(configPath, '{}')) as Record<string, unknown>
    const primary = typeof config.channelProvider === 'string' ? config.channelProvider.trim() || null : null
    return parseExtraChannels(config.extraChannels, primary)
  } catch {
    return []
  }
}

// GROMZOAGENTS1028: whether the agent also listens on Gromzo (agent-config `gromzo: true`).
export function readAgentGromzo(name: string): boolean {
  const configPath = join(agentDir(name), 'agent-config.json')
  try {
    return wantsGromzo((JSON.parse(readFileOr(configPath, '{}')) as Record<string, unknown>).gromzo)
  } catch {
    return false
  }
}

// GROMZOAGENTPICK1101: the dashboard's switch writes the same flag readAgentGromzo reads.
export function writeAgentGromzo(name: string, on: boolean): void {
  const configPath = join(agentDir(name), 'agent-config.json')
  const config = readJsonObjectForWrite(configPath)
  if (on) config.gromzo = true
  else delete config.gromzo
  atomicWriteFileSync(configPath, JSON.stringify(config, null, 2))
}

export function writeAgentExtraChannels(name: string, extras: readonly string[]): void {
  const configPath = join(agentDir(name), 'agent-config.json')
  const config = readJsonObjectForWrite(configPath)
  const primary = typeof config.channelProvider === 'string' ? config.channelProvider.trim() || null : null
  const clean = parseExtraChannels(extras, primary)
  if (clean.length > 0) config.extraChannels = clean
  else delete config.extraChannels
  atomicWriteFileSync(configPath, JSON.stringify(config, null, 2))
}

export type AuthMode = 'shared' | 'own_team' | 'api'

const VALID_AUTH_MODES = new Set<AuthMode>(['shared', 'own_team', 'api'])

export function readAgentAuthMode(name: string): AuthMode {
  const configPath = join(agentDir(name), 'agent-config.json')
  try {
    const config = JSON.parse(readFileOr(configPath, '{}'))
    if (typeof config.authMode === 'string' && VALID_AUTH_MODES.has(config.authMode as AuthMode)) {
      return config.authMode as AuthMode
    }
  } catch { /* fall through */ }
  return 'shared'
}

// Opt-in per-agent auto-memory isolation (default OFF). When true, the
// launcher plants a stub git root in the agent dir so Claude Code's
// file-based auto-memory resolves to the agent's own project key instead of
// the shared install-root key. See src/web/memory-boundary.ts for the full
// mechanism and trade-offs. Absent/false = current shared behavior, unchanged.
export function readAgentMemoryIsolation(name: string): boolean {
  const configPath = join(agentDir(name), 'agent-config.json')
  try {
    const config = JSON.parse(readFileOr(configPath, '{}'))
    return config.memoryIsolation === true
  } catch { /* fall through */ }
  return false
}

// Persist the opt-in memoryIsolation flag. `false` removes the key so the
// config file stays minimal and the default-OFF semantics remain explicit.
export function writeAgentMemoryIsolation(name: string, enabled: boolean): void {
  const configPath = join(agentDir(name), 'agent-config.json')
  let config: Record<string, unknown> = {}
  config = readJsonObjectForWrite(configPath)
  if (enabled) config.memoryIsolation = true
  else delete config.memoryIsolation
  atomicWriteFileSync(configPath, JSON.stringify(config, null, 2))
}

// CODEMODEFLAG1119: opt-in per-agent Claude Code "Code Mode" (default OFF). When true, the launcher exports
// CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1 for this sub-agent; otherwise the variable is unset at launch, so an
// inherited value can never switch it on. Absent/false = off.
export function readAgentCodeMode(name: string): boolean {
  const configPath = join(agentDir(name), 'agent-config.json')
  try {
    const config = JSON.parse(readFileOr(configPath, '{}'))
    return config.codeMode === true
  } catch { /* fall through */ }
  return false
}

// Persist the opt-in codeMode flag. `false` removes the key, as for memoryIsolation.
export function writeAgentCodeMode(name: string, enabled: boolean): void {
  const configPath = join(agentDir(name), 'agent-config.json')
  const config = readJsonObjectForWrite(configPath)
  if (enabled) config.codeMode = true
  else delete config.codeMode
  atomicWriteFileSync(configPath, JSON.stringify(config, null, 2))
}

// Per-agent Claude Code skillOverrides (skill name -> listing mode). Merged by skill name over the shared
// ~/.claude/settings.json skillOverrides when the isolated config dir is provisioned, the agent's value winning.
// "on" is the default (an absent name), so only the three narrowing values are accepted.
export const SKILL_OVERRIDE_VALUES = ['name-only', 'user-invocable-only', 'off'] as const

/** null when valid, else the reason. An empty object is valid (it clears the field). */
export function skillOverridesError(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'skillOverrides must be an object of skill name -> mode'
  for (const [k, v] of Object.entries(value)) {
    if (!k.trim()) return 'skillOverrides: empty skill name'
    if (!(SKILL_OVERRIDE_VALUES as readonly unknown[]).includes(v)) return `skillOverrides.${k}: must be one of ${SKILL_OVERRIDE_VALUES.join(', ')}`
  }
  return null
}

export function readAgentSkillOverrides(name: string): Record<string, string> | null {
  try {
    const value = JSON.parse(readFileOr(join(agentDir(name), 'agent-config.json'), '{}')).skillOverrides
    if (skillOverridesError(value) === null && Object.keys(value).length) return value as Record<string, string>
  } catch { /* fall through */ }
  return null
}

// Per-agent extra Claude Code plugins (AGENTEXTRAPLUGINS1218): plugin ids ("<plugin>@<marketplace>") that are
// switched on in this agent's isolated settings.json on every provision, on top of what the shared
// ~/.claude/settings.json enables. Without it an agent-only `claude plugin install` lost its enabledPlugins entry
// at the next start, because the provision copies enabledPlugins from the shared file and never inherits the
// agent's own. A channel plugin is refused: those stay decided by the channel scope, extraChannels and the Gromzo
// setting. The check is by plugin NAME, not only by exact id: the same channel plugin from another marketplace
// ("telegram@<other>") runs the same code, and an enabled channel plugin starts its own poller (heartbeat.ts,
// 2026-06-02: a second Telegram poller on the same bot token took the main channel down).
export const PLUGIN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9._-]*$/
const LAUNCHER_CHANNEL_PLUGIN_NAMES: ReadonlySet<string> = new Set(LAUNCHER_CHANNEL_PLUGIN_IDS.map(id => id.split('@')[0]))

/** null when valid, else the reason. An empty array is valid (it clears the field). */
export function extraPluginsError(value: unknown): string | null {
  if (!Array.isArray(value)) return 'extraPlugins must be an array of "<plugin>@<marketplace>" ids'
  for (const id of value) {
    if (typeof id !== 'string' || !PLUGIN_ID_RE.test(id)) return `extraPlugins: ${JSON.stringify(id)} is not a "<plugin>@<marketplace>" id`
    if (LAUNCHER_CHANNEL_PLUGIN_NAMES.has(id.split('@')[0])) return `extraPlugins: ${id} is a channel plugin, set it through the channel config`
  }
  return null
}

// An invalid field is ignored as a whole (no plugin from it is enabled) and said out loud, so a typo cannot pass
// for "the plugin is on".
export function readAgentExtraPlugins(name: string): string[] | null {
  let value: unknown
  try {
    value = JSON.parse(readFileOr(join(agentDir(name), 'agent-config.json'), '{}')).extraPlugins
  } catch { return null }
  if (value === undefined || value === null) return null
  const error = extraPluginsError(value)
  if (error) {
    logger.warn({ name, error }, 'agent-config: extraPlugins ignored')
    return null
  }
  const ids = [...new Set(value as string[])]
  return ids.length ? ids : null
}

// An empty object or null removes the key.
export function writeAgentSkillOverrides(name: string, overrides: Record<string, string> | null): void {
  const configPath = join(agentDir(name), 'agent-config.json')
  const config = readJsonObjectForWrite(configPath)
  if (overrides && Object.keys(overrides).length) config.skillOverrides = overrides
  else delete config.skillOverrides
  atomicWriteFileSync(configPath, JSON.stringify(config, null, 2))
}

// CODEMODEFLAG1119 (Q1): the mode the agent was last LAUNCHED in, recorded by startAgentProcess. A Code Mode session
// resumed without Code Mode refuses to start, and a session started without it resumes without it even with the
// variable set; so when the switch differs from this record the next start is fresh. Missing = launched without.
export function readAgentCodeModeLaunched(name: string): boolean {
  try {
    return JSON.parse(readFileOr(join(agentDir(name), 'agent-config.json'), '{}')).codeModeLaunched === true
  } catch { return false }
}

// `false` removes the key, so an agent that never ran in Code Mode keeps its agent-config.json as it was.
export function writeAgentCodeModeLaunched(name: string, launched: boolean): void {
  const configPath = join(agentDir(name), 'agent-config.json')
  const config = readJsonObjectForWrite(configPath)
  if (launched) config.codeModeLaunched = true
  else delete config.codeModeLaunched
  atomicWriteFileSync(configPath, JSON.stringify(config, null, 2))
}

// The projects root (<claude config dir>/projects) the agent was last LAUNCHED with, recorded by startAgentProcess.
// `--continue` resumes the newest conversation of the current root's folder, which after a config dir switch can be
// much older than the agent's real last run in the other dir; so when the root differs from this record the next
// start is fresh. Missing = no record yet (the decision stays as it was).
export function readAgentProjectsRootLaunched(name: string): string | null {
  try {
    const v = JSON.parse(readFileOr(join(agentDir(name), 'agent-config.json'), '{}')).projectsRootLaunched
    return typeof v === 'string' && v !== '' ? v : null
  } catch { return null }
}

export function writeAgentProjectsRootLaunched(name: string, projectsRoot: string): void {
  const configPath = join(agentDir(name), 'agent-config.json')
  const config = readJsonObjectForWrite(configPath)
  config.projectsRootLaunched = projectsRoot
  atomicWriteFileSync(configPath, JSON.stringify(config, null, 2))
}

// Opt-in per-agent agent-state-observer mod (default OFF, MODSTERMEK1005).
// When true the launcher loads plugins/agent-state-observer for this agent's
// session (see state-observer.ts for the version gate and what it writes).
export function readAgentStateObserver(name: string): boolean {
  const configPath = join(agentDir(name), 'agent-config.json')
  try {
    const config = JSON.parse(readFileOr(configPath, '{}'))
    return config.stateObserver === true
  } catch { /* fall through */ }
  return false
}

// Opt-in per-agent export of the connectors.hu vault token (default OFF).
// When true the launcher exports CONNECTORS_HU_TOKEN into this agent's session
// (see connectors-hu-token-env.ts). Anything but a literal `true` is off.
export function readAgentConnectorsHuToken(name: string): boolean {
  const configPath = join(agentDir(name), 'agent-config.json')
  try {
    const config = JSON.parse(readFileOr(configPath, '{}'))
    return config.connectorsHuToken === true
  } catch { /* fall through */ }
  return false
}

// ---- per-agent sender-role gate (hook wiring) --------------------------------
//
// The gate itself is scripts/hooks/sender-role-gate.py, a PreToolUse hook that
// denies the configured risky tools whenever the current turn carries a chat
// envelope from a sender who is not an owner. These decide whether
// the launcher WIRES that hook for the agent: the key must be present and not
// be the explicit "off" shape (riskyTools missing or empty, and no allowTools). A malformed
// value (string, null, array, non-array riskyTools) deliberately returns
// TRUE -- the hook gets wired and fails closed on its side -- while an
// unparseable file returns false, matching how the rest of the launcher
// already treats a broken agent-config.json.

// PURE: takes the parsed agent-config.json value, no I/O.
export function senderRoleGateEnabled(config: unknown): boolean {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return false
  const cfg = config as Record<string, unknown>
  if (!Object.hasOwn(cfg, 'senderRoleGate')) return false
  const gate = cfg.senderRoleGate
  if (!gate || typeof gate !== 'object' || Array.isArray(gate)) return true
  // allowTools present (any value) is a decision for the gate: wired, and the hook judges its shape.
  if (Object.hasOwn(gate, 'allowTools')) return true
  const risky = (gate as Record<string, unknown>).riskyTools
  if (risky === undefined) return false
  if (Array.isArray(risky) && risky.length === 0) return false
  return true
}

// The hook's --policy argument: base64url (no padding) of the senderRoleGate value, or null when the gate
// is off. The launcher copies the table into the generated settings.json at the agent's start, so an edit
// the agent makes to its own agent-config.json during the session does not change the running gate.
// base64url keeps the argument inside the hook-argument charset ([A-Za-z0-9_-]).
export function senderRoleGatePolicyArg(config: unknown): string | null {
  if (!senderRoleGateEnabled(config)) return null
  const value = (config as Record<string, unknown>).senderRoleGate
  return Buffer.from(JSON.stringify(value), 'utf-8').toString('base64url')
}

/**
 * The gate's --policy for an agent, from the store only (GROMZOGATECONF1030 (c), Samu 59516): the agent's own
 * agent-config.json is no source any more (the agent can write it). An unreadable store fails closed: the gate is
 * wired with a policy the hook reads as malformed (every tool denied in a non-owner's turn).
 */
export function readAgentSenderRoleGatePolicy(name: string, gatesPath: string = senderRoleGatesPath()): string | null {
  const store = readSenderRoleGates(gatesPath)
  return store.ok ? senderRoleGatePolicyArg(storedGateConfig(store, name)) : UNREADABLE_GATES_POLICY
}

/** Whether the agent's own agent-config.json still carries a senderRoleGate, which is ignored now (the launcher logs it). */
export function agentConfigCarriesSenderRoleGate(name: string): boolean {
  try {
    const cfg: unknown = JSON.parse(readFileOr(join(agentDir(name), 'agent-config.json'), '{}'))
    return !!cfg && typeof cfg === 'object' && !Array.isArray(cfg) && Object.hasOwn(cfg, 'senderRoleGate')
  } catch {
    return false
  }
}

// Opt-in per-agent worksource channel (default OFF). When true the router hands
// inter-agent messages to this agent by writing a file into its worksource
// queue instead of typing them into its tmux pane, and the launcher loads the
// worksource channel plugin for it.
//
// DELIBERATELY ITS OWN FLAG, not folded into `channelProvider` or `hasChannel`.
// `hasChannel` is derived from the presence of a chat-provider TOKEN FILE
// (agent-process.ts), and it gates the plugin watchdog, the /mcp unlock driver
// and `--continue` suppression. An agent whose only channel is worksource has
// no bot poller for the watchdog to find, so reusing `hasChannel` would make it
// read "plugin down" forever and enter its restart ladder -- a restart loop
// caused purely by wiring. Keeping this orthogonal is what lets a worksource
// agent stay invisible to every chat-channel monitor.
export function readAgentWorksourceChannel(name: string): boolean {
  const configPath = join(agentDir(name), 'agent-config.json')
  try {
    const config = JSON.parse(readFileOr(configPath, '{}'))
    return config.worksourceChannel === true
  } catch { /* fall through */ }
  return false
}

// Opt-in PULL delivery: the agent runs on its OWN machine and fetches its
// messages over the HTTP API with a scoped token, so this install never sees a
// tmux session for it. That is not a worksource agent: worksource writes items
// into a local queue DIRECTORY and proves itself with a live pane, neither of
// which exists here. The distinction matters because every tmux-shaped gate in
// the router ("session absent", "session busy", "session stuck") is a statement
// about a KEYBOARD this install does not own, and the abandon gate is the
// destructive one: it flips the row to `failed`, which REMOVES it from the
// `status=pending` inbox the agent polls. Measured 2026-09-20 on this install:
// messages 293, 294, 300, 307 and 308 to a remote pull agent were all failed
// this way after the 60-minute window, and the recipient could not see them at
// all -- the owner had to nudge him over a chat channel each time. For a pull
// agent the row simply stays pending until HE closes it.
export function readAgentPullDelivery(name: string): boolean {
  const configPath = join(agentDir(name), 'agent-config.json')
  try {
    const config = JSON.parse(readFileOr(configPath, '{}'))
    return config.pullDelivery === true
  } catch { /* fall through */ }
  return false
}

// Persist the opt-in pullDelivery flag. `false` removes the key so the config
// file stays minimal and the default-OFF semantics remain explicit.
export function writeAgentPullDelivery(name: string, enabled: boolean): void {
  const configPath = join(agentDir(name), 'agent-config.json')
  let config: Record<string, unknown> = {}
  config = readJsonObjectForWrite(configPath)
  if (enabled) config.pullDelivery = true
  else delete config.pullDelivery
  atomicWriteFileSync(configPath, JSON.stringify(config, null, 2))
}

// Persist the opt-in worksourceChannel flag. `false` removes the key so the
// config file stays minimal and the default-OFF semantics remain explicit.
export function writeAgentWorksourceChannel(name: string, enabled: boolean): void {
  const configPath = join(agentDir(name), 'agent-config.json')
  let config: Record<string, unknown> = {}
  config = readJsonObjectForWrite(configPath)
  if (enabled) config.worksourceChannel = true
  else delete config.worksourceChannel
  atomicWriteFileSync(configPath, JSON.stringify(config, null, 2))
}

export function writeAgentAuthMode(name: string, mode: AuthMode): void {
  if (!VALID_AUTH_MODES.has(mode)) return
  const configPath = join(agentDir(name), 'agent-config.json')
  let config: Record<string, unknown> = {}
  config = readJsonObjectForWrite(configPath)
  config.authMode = mode
  atomicWriteFileSync(configPath, JSON.stringify(config, null, 2))
}

export function writeAgentSecurityProfile(name: string, profileId: string): void {
  const configPath = join(agentDir(name), 'agent-config.json')
  let config: Record<string, unknown> = {}
  config = readJsonObjectForWrite(configPath)
  config.securityProfile = profileId
  atomicWriteFileSync(configPath, JSON.stringify(config, null, 2))
}

// Optional per-agent named Claude subscription plan. Stores a registry id
// (see claude-plans.ts) that resolves to a CLAUDE_CONFIG_DIR at launch. This
// is the operator-facing, dashboard-selectable indirection over the raw
// `claudeConfigDir` field: a plan bundles {configDir, planType, channelsAllowed}
// under a stable id so many agents can share one login without repeating the
// path. When unset (null), launch falls back to the raw claudeConfigDir and
// then to Claude Code's default -- fully backwards-compatible.
export function readAgentClaudePlan(name: string): string | null {
  const configPath = join(agentDir(name), 'agent-config.json')
  try {
    const config = JSON.parse(readFileOr(configPath, '{}'))
    const value = config.claudePlan
    if (typeof value === 'string' && value.trim()) return value.trim()
  } catch { /* fall through */ }
  return null
}

// QUOTAROTGROUP1223: the config file exists but cannot be read as an object, so readAgentClaudePlan() answers "no plan"
// for an agent that may well run on one.
export function agentConfigUnreadable(name: string): boolean {
  try { readJsonObjectForWrite(join(agentDir(name), 'agent-config.json')); return false } catch { return true }
}

// Set (non-empty string) or clear (empty/whitespace) the per-agent plan id.
// Clearing removes the key so the agent reverts to the raw-configDir/default
// resolution path.
export function writeAgentClaudePlan(name: string, planId: string): void {
  const configPath = join(agentDir(name), 'agent-config.json')
  let config: Record<string, unknown> = {}
  config = readJsonObjectForWrite(configPath)
  const trimmed = planId.trim()
  if (trimmed) config.claudePlan = trimmed
  else delete config.claudePlan
  atomicWriteFileSync(configPath, JSON.stringify(config, null, 2))
}

// Sentinel filename. A subdirectory under agents/ that contains this empty
// file is treated as a TECHNICAL worker, not a first-class agent: it stays
// out of listAgentNames() (so it never appears on the dashboard, in the
// schedule runner, in inter-agent message routing, etc.), but is still a
// real directory on disk for whatever workflow needs it. Used today by
// agents/heartbeat-worker/, the sentinel cwd for the SDK-spawned hourly
// heartbeat sub-agent (Szabi 2026-06-02: "ez a technikai agent meg se
// jelenjen a dashboardon").
export const HIDDEN_AGENT_SENTINEL = '.hidden-from-dashboard'

// ROSTERALIAS1026: statSync() FOLLOWS symlinks, so agents/alias -> agents/alpha
// put ONE directory on the roster under TWO names -- the dashboard list,
// supervision, the boot hook-seeding loop and the fleet export all saw a
// phantom agent 'alias' that was really 'alpha'. A symlink whose target is
// inside agents/ itself is an alias, not an agent, and is dropped; a link to a
// directory OUTSIDE agents/ (an agent moved to another disk and linked back)
// stays allowed.
const warnedRosterAliases = new Set<string>()

/**
 * EVERY agent directory, hidden technical workers included.
 *
 * This answers "what does the fleet have to KEEP ALIVE"; listAgentNames()
 * answers "what should the operator SEE". They were the same call for a long
 * time, and that is precisely how the hourly heartbeat went silent on
 * 2026-08-04: agents/heartbeat carries HIDDEN_AGENT_SENTINEL, so the
 * context-guard sweep -- the ONLY mechanism that rescues a 100%-context
 * session -- never visited it. The schedule runner correctly refuses to inject
 * into a saturated pane and defers to the retry queue, but that deferral
 * assumes somebody eventually rescues the session. Nobody did, so the retry sat
 * unbounded and two hourly ticks plus a support-inbox tick died quietly.
 *
 * Hiding an agent from the dashboard is a VISIBILITY decision. It must never
 * decide whether that agent gets kept alive. Lifecycle sweeps use this
 * function; anything that renders a list to the operator uses listAgentNames().
 */
export function listAllAgentNames(): string[] {
  if (!existsSync(AGENTS_BASE_DIR)) return []
  // The main agent has no agents/<id> directory: it runs in the channels
  // session. A directory of that name (old drafts left in agents/marveen) is
  // not a sub-agent, and listing it gave the team graph a second, stopped
  // 'marveen' node that replaced the main one (MAINGHOST1024).
  let baseReal: string
  try { baseReal = realpathSync(AGENTS_BASE_DIR) } catch { baseReal = resolve(AGENTS_BASE_DIR) }
  return readdirSync(AGENTS_BASE_DIR).filter((f) => {
    if (f === MAIN_AGENT_ID) return false
    // MIOAGENTINSTALL1114 (plan 4.2, 7.2): a folder under a VALID package install marker is an unfinished install,
    // not an agent. This one choke point keeps it out of the roster, delivery, export and the scheduler. A marker
    // that does not count is logged and ignored: the agent stays listed.
    if (isHiddenByInstallMarker(f)) return false
    const path = join(AGENTS_BASE_DIR, f)
    try {
      const st = lstatSync(path)
      // Real directory, not through a link: listed exactly as before.
      if (!st.isSymbolicLink()) return st.isDirectory()
      const target = realpathSync(path)
      // A symlink into agents/ itself (another roster directory, or something
      // inside one) is the same agent under a second name, not a new agent.
      if (target === baseReal || target.startsWith(baseReal + sep)) {
        // This runs on every timer tick of many passes: warn once per entry.
        if (!warnedRosterAliases.has(f)) {
          warnedRosterAliases.add(f)
          logger.warn({ entry: f, target }, 'agents/ entry is a symlink into agents/ itself -- not listed as an agent (ROSTERALIAS1026)')
        }
        return false
      }
      // Target outside agents/ (e.g. an agent directory moved to another disk
      // and linked back): keep only if it really is a directory.
      return statSync(path).isDirectory()
    } catch {
      return false
    }
  })
}

export function listAgentNames(): string[] {
  // Hide technical workers explicitly opted out via the sentinel file. Cheap
  // fs stat -- one extra existsSync per agent dir per tick; the agent list is
  // small (~6 today).
  return listAllAgentNames().filter((f) => {
    try { return !existsSync(join(AGENTS_BASE_DIR, f, HIDDEN_AGENT_SENTINEL)) } catch { return false }
  })
}

// ---- per-agent voice config -----------------------------------------------

export type VoiceResponseMode = 'text' | 'voice' | 'auto'

export interface AgentVoiceConfig {
  responseMode: VoiceResponseMode
  voiceModel: string
  // Router-side STT for inbound voice notes when responseMode is 'text'.
  // Undefined = follow the install-wide VOICE_TRANSCRIBE_INBOUND default (off
  // unless configured). Irrelevant for 'voice'/'auto', which always transcribe.
  transcribeInbound?: boolean
  // Pitch shift in semitones (-6..+6) and tempo factor (0.8..1.25) applied to
  // the Piper output at the ogg/opus conversion. Reads always fill them in
  // (defaults 0 and 1.0); only non-default values are stored on disk.
  pitchSemitones?: number
  speed?: number
  // Languages an inbound voice note may be in (ISO 639-1 codes, preferred
  // first). Undefined = the toolkit default ('hu'). One code pins recognition;
  // several make Whisper pick the most probable of THESE codes only.
  sttLanguages?: string[]
}

// Canonical set of bundled voice model identifiers (basename without .onnx).
// Extend here when new models are added to the installer.
export const KNOWN_VOICE_MODELS = new Set<string>([
  'hu_HU-imre-medium',
  'hu_HU-anna-medium',
])

const VALID_RESPONSE_MODES = new Set<VoiceResponseMode>(['text', 'voice', 'auto'])

const STT_LANGUAGE_RE = /^[a-z]{2,3}$/
const MAX_STT_LANGUAGES = 5

// A valid sttLanguages value: a non-empty array of distinct lowercase 2-3
// letter codes, at most MAX_STT_LANGUAGES. Anything else returns null.
export function normalizeSttLanguages(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_STT_LANGUAGES) return null
  const out: string[] = []
  for (const v of value) {
    if (typeof v !== 'string' || !STT_LANGUAGE_RE.test(v) || out.includes(v)) return null
    out.push(v)
  }
  return out
}

export const DEFAULT_VOICE_CONFIG: AgentVoiceConfig = {
  responseMode: 'text',
  voiceModel: 'hu_HU-imre-medium',
  pitchSemitones: VOICE_PITCH_DEFAULT,
  speed: VOICE_SPEED_DEFAULT,
}

export function readAgentVoiceConfig(name: string): AgentVoiceConfig {
  const configPath = join(agentConfigRoot(name), 'agent-config.json')
  try {
    const config = JSON.parse(readFileOr(configPath, '{}'))
    const vc = (config.voice ?? {}) as Partial<AgentVoiceConfig>
    return {
      responseMode: VALID_RESPONSE_MODES.has(vc.responseMode as VoiceResponseMode)
        ? (vc.responseMode as VoiceResponseMode)
        : DEFAULT_VOICE_CONFIG.responseMode,
      voiceModel: KNOWN_VOICE_MODELS.has(vc.voiceModel ?? '')
        ? (vc.voiceModel as string)
        : DEFAULT_VOICE_CONFIG.voiceModel,
      // Only a real boolean counts; anything else (a string "true", a number)
      // is treated as unset rather than guessed at.
      ...(typeof vc.transcribeInbound === 'boolean' ? { transcribeInbound: vc.transcribeInbound } : {}),
      // Out-of-range or non-numeric values fall back to neutral (no styling).
      pitchSemitones: isValidPitchSemitones(vc.pitchSemitones) ? vc.pitchSemitones : VOICE_PITCH_DEFAULT,
      speed: isValidSpeed(vc.speed) ? vc.speed : VOICE_SPEED_DEFAULT,
      // An invalid list is treated as unset (toolkit default), never guessed at.
      ...(normalizeSttLanguages(vc.sttLanguages) ? { sttLanguages: normalizeSttLanguages(vc.sttLanguages)! } : {}),
    }
  } catch {
    return { ...DEFAULT_VOICE_CONFIG }
  }
}

export function writeAgentVoiceConfig(name: string, patch: Partial<AgentVoiceConfig>): void {
  if (patch.responseMode !== undefined && !VALID_RESPONSE_MODES.has(patch.responseMode)) {
    throw new Error(`Invalid responseMode: ${patch.responseMode}`)
  }
  if (patch.voiceModel !== undefined && !KNOWN_VOICE_MODELS.has(patch.voiceModel)) {
    throw new Error(`Unknown voiceModel: ${patch.voiceModel}`)
  }
  if (patch.transcribeInbound !== undefined && typeof patch.transcribeInbound !== 'boolean') {
    throw new Error(`Invalid transcribeInbound: ${String(patch.transcribeInbound)}`)
  }
  if (patch.pitchSemitones !== undefined && !isValidPitchSemitones(patch.pitchSemitones)) {
    throw new Error(`Invalid pitchSemitones: ${String(patch.pitchSemitones)} (expected a number ${VOICE_PITCH_MIN}..${VOICE_PITCH_MAX})`)
  }
  if (patch.speed !== undefined && !isValidSpeed(patch.speed)) {
    throw new Error(`Invalid speed: ${String(patch.speed)} (expected a number ${VOICE_SPEED_MIN}..${VOICE_SPEED_MAX})`)
  }
  if (patch.sttLanguages !== undefined && normalizeSttLanguages(patch.sttLanguages) === null) {
    throw new Error(`Invalid sttLanguages: ${JSON.stringify(patch.sttLanguages)}`)
  }
  const configPath = join(agentConfigRoot(name), 'agent-config.json')
  let config: Record<string, unknown> = {}
  config = readJsonObjectForWrite(configPath)
  const current = readAgentVoiceConfig(name)
  const transcribeInbound = patch.transcribeInbound ?? current.transcribeInbound
  const pitchSemitones = patch.pitchSemitones ?? current.pitchSemitones ?? VOICE_PITCH_DEFAULT
  const speed = patch.speed ?? current.speed ?? VOICE_SPEED_DEFAULT
  const sttLanguages = patch.sttLanguages ?? current.sttLanguages
  config.voice = {
    responseMode: patch.responseMode ?? current.responseMode,
    voiceModel: patch.voiceModel ?? current.voiceModel,
    ...(transcribeInbound !== undefined ? { transcribeInbound } : {}),
    // Neutral values are not persisted, so setting them back to the default clears them.
    ...(pitchSemitones !== VOICE_PITCH_DEFAULT ? { pitchSemitones } : {}),
    ...(speed !== VOICE_SPEED_DEFAULT ? { speed } : {}),
    ...(sttLanguages !== undefined ? { sttLanguages } : {}),
  }
  atomicWriteFileSync(configPath, JSON.stringify(config, null, 2))
}

// ---- agent lookup ----------------------------------------------------------

// Does this identifier refer to a registered agent? MAIN_AGENT_ID always
// counts (it lives outside agents/ but is a first-class peer). Sub-agents
// need a directory on disk. One fs stat per call -- the router calls this
// twice per pending message on its 5s tick, roughly 10-20 stats per tick
// in practice, no memoisation needed.
export function isKnownAgent(name: string): boolean {
  if (!name) return false
  if (name === MAIN_AGENT_ID) return true
  // MIOAGENTINSTALL1114 (plan 4.2): an unfinished package install is not an agent (see listAllAgentNames).
  if (isHiddenByInstallMarker(name)) return false
  try {
    const dir = agentDir(name)
    return existsSync(dir) && statSync(dir).isDirectory()
  } catch {
    return false
  }
}

// Parse YAML frontmatter capabilities from a persona file.
// Expected format (first block in the file):
//   ---
//   capabilities: [tag1, tag2, tag3]
//   ---
// Returns [] if the file has no frontmatter or no capabilities key.
function parsePersonaCapabilities(name: string): string[] {
  const personaPath = join(PROJECT_ROOT, 'personas', `${name}.md`)
  try {
    const content = readFileSync(personaPath, 'utf-8')
    const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)
    if (!fmMatch) return []
    const lineMatch = fmMatch[1].match(/^capabilities:\s*\[([^\]]*)\]/m)
    if (!lineMatch) return []
    return lineMatch[1].split(',').map(s => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
  } catch {
    return []
  }
}

// Capability resolution order (first match wins):
//   1. agent-config.json "capabilities" field (runtime override via PUT API)
//   2. personas/<name>.md YAML frontmatter "capabilities:" line (auto-derived)
export function readAgentCapabilities(name: string): string[] {
  const configPath = join(agentDir(name), 'agent-config.json')
  try {
    const config = JSON.parse(readFileOr(configPath, '{}'))
    if (Array.isArray(config.capabilities)) return config.capabilities
  } catch { /* fall through to persona */ }
  return parsePersonaCapabilities(name)
}

// ---- per-agent tool-name deny --------------------------------------------
//
// ORSIKTXRATA914 / 2026-09-14 (Iris measured, Dani confirmed): a whole-tool-name
// deny in the agent's .claude/settings.json (e.g. "Artifact") does not only
// block the tool, it REMOVES the tool schema from the prompt -- on Orsi that
// was 56% of a 64.7k-token base load. But writeAgentSettingsFromProfile()
// replaces permissions.deny WHOLESALE from the security profile on every
// spawn, so a hand-edited deny silently reverts at the next respawn (Orsi
// respawns 2-3x a day). Same class as PROFILREGRESS908: settings.json is a
// DERIVED file here, not a durable one.
//
// The durable per-agent home is agent-config.json "toolDeny" -- the same
// place "capabilities" lives -- which the scaffold merges into the deny list
// on every spawn. Putting the names into the shared profile template instead
// would hit every agent on that profile (and every customer install): a
// per-agent experiment belongs in per-agent config.
//
// Only bare tool names are accepted (Claude Code rule shape "ToolName" or
// "mcp__server__tool"), never a "Tool(pattern)" rule: this field can only
// ever WIDEN the deny list, and a name-shaped whitelist keeps a mistyped or
// injected value from becoming a pattern rule with surprising reach.
// MCP server and tool names may carry a hyphen (marveen-dashboard,
// claude-artifacts, a mailbox server named gmail-work): the qualified shape
// allows it inside both segments (each starts with a letter or digit), and still nothing that makes a pattern
// (no parenthesis, star, colon, slash or space). Before TOOLDENYHYPHEN1215 a
// hyphenated name was dropped without a trace, so its deny silently did not
// apply.
const TOOL_DENY_BARE_RE = /^[A-Za-z][A-Za-z0-9_]*$/
const TOOL_DENY_MCP_RE = /^mcp__[A-Za-z0-9][A-Za-z0-9_-]*__[A-Za-z0-9][A-Za-z0-9_-]*$/
const TOOL_DENY_MAX_NAME_LENGTH = 128
export const TOOL_DENY_MAX_PER_AGENT = 64

function isToolDenyName(t: string): boolean {
  if (t.length > TOOL_DENY_MAX_NAME_LENGTH) return false
  return TOOL_DENY_BARE_RE.test(t) || TOOL_DENY_MCP_RE.test(t)
}

// `dropped` (optional) collects every entry that is NOT denied: not a string,
// not a tool name, or past the cap. A duplicate is not dropped: it is denied once.
export function sanitizeToolDenyList(raw: unknown, dropped?: unknown[]): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const v of raw) {
    const t = typeof v === 'string' ? v.trim() : null
    if (t === null || !isToolDenyName(t)) {
      dropped?.push(v)
      continue
    }
    if (out.includes(t)) continue
    if (out.length >= TOOL_DENY_MAX_PER_AGENT) {
      dropped?.push(v)
      continue
    }
    out.push(t)
  }
  return out
}

export function readAgentToolDeny(name: string): string[] {
  const configPath = join(agentDir(name), 'agent-config.json')
  let raw: unknown
  try {
    raw = JSON.parse(readFileOr(configPath, '{}')).toolDeny
  } catch {
    return []
  }
  const dropped: unknown[] = []
  const list = sanitizeToolDenyList(raw, dropped)
  if (dropped.length > 0) {
    // The warning is a report only: a logger that throws must not cost the names that ARE denied.
    try {
      logger.warn(
        {
          agent: name,
          count: dropped.length,
          // A secret pasted here by mistake must not reach the log: 8 characters and the length identify the entry.
          dropped: dropped.slice(0, 8).map(v => (typeof v === 'string'
            ? `${v.slice(0, 8)}${v.length > 8 ? '...' : ''} (${v.length} chars)` : `<${typeof v}>`)),
        },
        'agent-config.json toolDeny: entries that are not a tool name were dropped and are NOT denied (TOOLDENYHYPHEN1215)',
      )
    } catch { /* see above */ }
  }
  return list
}

// ---- per-agent sudo opt-out ------------------------------------------------
//
// The fleet deny floor (FLEET_BASELINE_DENY) denies sudo to every sub-agent,
// and it is rebuilt on every spawn, so a sudo grant written straight into
// settings.json is gone at the next respawn. An agent whose job IS host
// administration needs a durable way out.
//
// The grant LOOSENS a deny, so its source must not be writable by the agent it
// frees. That rules out two obvious homes:
//   - agents/<name>/agent-config.json: inside the agent's own cwd, so its own
//     Write/Edit tools reach it (toolDeny lives there safely only because it can
//     only TIGHTEN). An "allowSudo" field there is deliberately not read.
//   - a SETTINGS_REGISTRY key: POST /api/settings writes it with the fleet's one
//     shared Bearer token, which every sub-agent holds.
// So it is the install's .env, key SUDO_AGENTS, read directly and NOT in the
// registry (the settings route answers an unknown key with 404). It lists agent
// names, separated by commas or whitespace; an entry that is not a valid agent
// name is ignored, and an absent or empty key grants nothing.
//
// What this does NOT claim: .env sits outside every sub-agent's cwd, but on a
// single-user host a permissive agent's Bash can still write it. Closing that
// takes a per-agent OS user, not a deny rule.
const SUDO_AGENT_NAME_RE = /^[a-z0-9-]{1,50}$/

export function parseSudoAgents(raw: unknown): string[] {
  if (typeof raw !== 'string') return []
  const out: string[] = []
  for (const part of raw.split(/[\s,]+/)) {
    if (SUDO_AGENT_NAME_RE.test(part) && !out.includes(part)) out.push(part)
  }
  return out
}

export function agentMaySudo(name: string): boolean {
  if (name === MAIN_AGENT_ID) return false
  try {
    return parseSudoAgents(readEnvFile(['SUDO_AGENTS']).SUDO_AGENTS).includes(name)
  } catch {
    return false
  }
}

// .env ROOT_CLAUDEMD_EXCLUDE_AGENTS: sub-agents that stop loading the install root's CLAUDE.md (the main agent's
// persona, an ancestor of agents/<name>). Dropping it drops fleet rules too, so it comes from the same place and with
// the same parsing as SUDO_AGENTS above, never from the agent's own agent-config.json. The main agent never qualifies.
// A '*' entry means every sub-agent, including ones created later (it is not a valid agent name, so no clash).
// The Settings page value (owner-only to add, see the registry's loosens) adds to the .env line. The .env line is read
// raw on purpose: the registry key is overrides-only, but dropping the released .env path would break installs using it.
// The registry marks the key envStillApplies, so the Settings page and the boot log do not call that line ignored.
export function agentExcludesRootClaudeMd(name: string): boolean {
  if (name === MAIN_AGENT_ID) return false
  try {
    const raw = [
      String(getEffectiveSettingValue('ROOT_CLAUDEMD_EXCLUDE_AGENTS')),
      readEnvFile(['ROOT_CLAUDEMD_EXCLUDE_AGENTS']).ROOT_CLAUDEMD_EXCLUDE_AGENTS ?? '',
    ].join(',')
    if (typeof raw === 'string' && raw.split(/[\s,]+/).includes('*')) return true
    return parseSudoAgents(raw).includes(name)
  } catch {
    return false
  }
}

export function writeAgentCapabilities(name: string, capabilities: string[]): void {
  const configPath = join(agentDir(name), 'agent-config.json')
  let config: Record<string, unknown> = {}
  config = readJsonObjectForWrite(configPath)
  config.capabilities = capabilities
  atomicWriteFileSync(configPath, JSON.stringify(config, null, 2))
}

// ---- per-agent custom provider ---------------------------------------------

export function readAgentCustomProvider(name: string): string | null {
  const configPath = join(agentDir(name), 'agent-config.json')
  try {
    const config = JSON.parse(readFileOr(configPath, '{}'))
    const value = config.customProvider
    if (typeof value === 'string' && value.trim()) return value.trim()
  } catch { /* fall through */ }
  return null
}

/**
 * HOSTINGERROUTER1122: the context window Claude Code is told for the custom provider's model
 * (CLAUDE_CODE_MAX_CONTEXT_TOKENS), set only for a model Claude Code does not know. A positive integer, or null.
 */
export function readAgentCustomProviderContextTokens(name: string): number | null {
  const configPath = join(agentDir(name), 'agent-config.json')
  try {
    const value = JSON.parse(readFileOr(configPath, '{}')).customProviderContextTokens
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value
  } catch { /* fall through */ }
  return null
}

export function writeAgentCustomProvider(name: string, id: string | null): void {
  const configPath = join(agentDir(name), 'agent-config.json')
  let config: Record<string, unknown> = {}
  config = readJsonObjectForWrite(configPath)
  if (id && id.trim()) config.customProvider = id.trim()
  else delete config.customProvider
  atomicWriteFileSync(configPath, JSON.stringify(config, null, 2))
}

export function validateAgentEngineConfig(name: string, config: Record<string, unknown>): AgentEngineConfig {
  const resolved = validateAgentEngine(config)
  if (resolved.engine === 'codex') {
    const providers: ChannelProviderType[] = ['slack', 'discord', 'googlechat', 'teams', 'gromzo']
    const hasChannel = name === MAIN_AGENT_ID || providers.some(provider =>
      readChannelToken(provider, join(channelStateDir(provider, agentDir(name)), '.env')) !== null)
    const validated = validateAgentEngine(config, hasChannel)
    // The Codex CLI does not expand @ imports in AGENTS.md, so the package layer would silently not load.
    const dir = agentDir(name)
    // CODEXBINWS1216: PUT, start and scaffold all pass here.
    refuseAgentWritableCodexBinary(validated.codexBinary, [dir, validated.codexConfigDir])
    let hasPackageShell = false
    try { hasPackageShell = startsWithPackageShell(readFileSync(join(dir, 'CLAUDE.md'))) } catch { /* Unreadable means no shell. */ }
    if (hasPackageManifestFile(dir) || hasPackageShell) {
      throw new Error('Codex agents cannot be package agents: the Codex CLI does not expand the PACKAGE.md and LOCAL.md import lines of CLAUDE.md')
    }
    return validated
  }
  return resolved
}

function readAgentConfigObject(name: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileOr(join(agentConfigRoot(name), 'agent-config.json'), '{}'))
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch { /* Malformed JSON has the same defaults as an absent config. */ }
  return {}
}

function resolveBoundaryRecord(name: string, record: BoundaryRecord): AgentEngineConfig {
  // Same resolve path as the engine itself, so an invalid stored value is a fault (readAgentEngineConfigSafe demotes
  // the agent to claude, and the start refuses) instead of a silent default. The message names the agent.
  try {
    const engine = resolveAgentEngine(record.engine)
    const codexConfigDir = resolveCodexConfigDir(record.codexConfigDir)
    const codexIdentity = resolveCodexIdentity(record.codexIdentity, engine)
    const codexSandbox = resolveCodexSandbox(record.codexSandbox, engine)
    const launch = codexLaunchValues(record as unknown as Record<string, unknown>, engine)
    const codexBinary = resolveCodexBinary(record.codexBinary, engine)
    const codexWebSearch = resolveCodexWebSearch(record.codexWebSearch, engine, codexSandbox)
    const resolved: AgentEngineConfig = {
      engine,
      codexConfigDir,
      codexIdentity,
      codexSandbox,
      ...launch,
      ...(codexBinary !== undefined ? { codexBinary } : {}),
      ...(codexWebSearch ? { codexWebSearch } : {}),
    }
    if (Array.isArray(record.pending) && record.pending.length) {
      resolved.pending = record.pending.filter((f): f is PendingField => f === 'engine' || f === 'codexSandbox')
      if (!resolved.pending.length) resolved.pending = ['engine']
    }
    return resolved
  } catch (err) {
    throw new Error(`agent ${name}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

const boundaryDivergenceWarnings = new Set<string>()

// CODEXCONFHATAR1212: the boundary fields come ONLY from the store (agent-engine-boundary.ts), never from the agent's
// own agent-config.json. A file value that differs is ignored, with one log line per agent and value.
export function readAgentEngineConfig(name: string): AgentEngineConfig {
  const store = readEngineBoundaryStore()
  if (!store.ok) throw new Error(`agent ${name}: the engine boundary store ${engineBoundaryPath()} is unreadable`)
  const file = readAgentConfigObject(name)
  const record = Object.hasOwn(store.agents, name) ? store.agents[name] : undefined
  if (!record) {
    // No owner-written record: only a plain claude agent starts. Anything else the file says (another engine, a
    // claude engine beside a Codex trace) is the agent folder's own word, so it waits for the owner.
    const derived = recordFromUnconfirmedConfig(file, { codexTrace: hasCodexTrace(name, agentConfigRoot(name)), origin: 'migration' })
    const plain: AgentEngineConfig = { engine: 'claude', codexConfigDir: null, codexIdentity: 'seat', codexSandbox: 'full-access' }
    if (derived.engine === 'claude' && !derived.pending) return plain
    // The engine waits as claude, and no Codex value of the file comes over (Dani B1): the owner's one-click
    // confirmation starts a plain claude agent, and an owner PUT that sets codex builds on the defaults, never the file's.
    return { ...plain, pending: ['engine'] }
  }
  const resolved = resolveBoundaryRecord(name, record)
  const stored = boundaryConfigInput(record)
  for (const key of ENGINE_BOUNDARY_KEYS) {
    if (!Object.hasOwn(file, key) || file[key] === null) continue
    if (key === 'codexIdentity' && file[key] === 'seat' && stored[key] === undefined) continue
    if (JSON.stringify(file[key]) === JSON.stringify(stored[key])) continue
    const warnKey = JSON.stringify([name, key, file[key]])
    if (boundaryDivergenceWarnings.has(warnKey)) continue
    boundaryDivergenceWarnings.add(warnKey)
    logger.warn({ name, field: key }, 'agent-config.json differs from the engine boundary store; the store value is used')
  }
  return resolved
}

/** What validateAgentEngineConfig checks at start: the store's boundary values over the file's other fields (the
 *  file may still refuse a Codex launch, e.g. a channel binding, but never choose a boundary value). */
export function engineValidationInput(name: string, engineConfig: AgentEngineConfig): Record<string, unknown> {
  return {
    ...withoutBoundaryKeys(readJsonObjectForWrite(join(agentConfigRoot(name), 'agent-config.json'))),
    ...boundaryConfigInput(recordFromEngineConfig(engineConfig, 'api')),
  }
}

const invalidEngineWarnings = new Set<string>()

export function readAgentEngineConfigSafe(name: string): AgentEngineConfig {
  try {
    return readAgentEngineConfig(name)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const key = JSON.stringify([name, message])
    if (!invalidEngineWarnings.has(key)) {
      invalidEngineWarnings.add(key)
      logger.warn({ name, err: message }, 'agent-config.json engine is invalid; supervising the agent as claude')
    }
    return { engine: 'claude', codexConfigDir: null, codexIdentity: 'seat', codexSandbox: 'full-access' }
  }
}

/** Whether the server reads this agent's CLAUDE.md only as a plain file: a codexSandbox=relay agent, and one whose
 *  engine the owner's store does not tell (unreadable, or waiting for the owner). Never the main agent. */
export function readsPlainFilesOnly(name: string): boolean {
  if (name === MAIN_AGENT_ID) return false
  try {
    const config = readAgentEngineConfig(name)
    return config.codexSandbox === 'relay' || !!config.pending?.length
  } catch {
    return true
  }
}
