// Fleet export / import.
//
// Builds a single portable JSON snapshot of fleet content (agents, skills,
// scheduled tasks, DB tables, dashboard settings, optional vault) so it can
// be loaded into a freshly-installed, clean-git dashboard on another machine.
//
// Source code, build artefacts, OAuth tokens, and machine-specific paths are
// NOT included -- those come from a normal `npm ci && npm run build` install.

import { engineBoundaryPath, exportBoundaryConfig, importBoundary, importedRecord, readEngineBoundaryStore, withoutBoundaryKeys, writeEngineBoundaryRecord, type BoundaryRecord } from './agent-engine-boundary.js'
import { codexLaunchFilePath, removeCodexLaunchFile } from './agent-engine.js'
import {
  existsSync, readFileSync, readdirSync, statSync,
} from 'node:fs'
import { join, extname } from 'node:path'
import { homedir, hostname } from 'node:os'
import {
  randomBytes, createCipheriv, createDecipheriv, scryptSync,
} from 'node:crypto'
import { PROJECT_ROOT, STORE_DIR, MAIN_AGENT_ID, BOT_NAME, BRAND_NAME, OWNER_NAME, CHANNEL_PROVIDER, RESERVED_AGENT_IDS } from '../config.js'
import { channelStateDir, readChannelToken, type ChannelProviderType } from '../channel-provider.js'
import { MCP_JSON_MODE } from './atomic-write.js'
import { FileUndo, type UndoResult } from './file-undo.js'
import { ENV_FILE_PATH, updateEnvFile } from '../env.js'
import { AGENTS_BASE_DIR, agentDir, listAgentNames, readJsonObjectForWrite } from './agent-config.js'
import { isPackageAgentDir } from './agent-package/marker.js'
import { safeJoin, sanitizeAgentName } from './sanitize.js'
import { importedLabelColor } from '../css-color.js'
import { hasControlOrBidiChar, stripControlOrBidiChars, validateKanbanWaitReason, firstDisallowedBoardTextChar, stripDisallowedBoardTextChars } from '../board-text.js'
import { SCHEDULED_TASKS_DIR, type ScheduledTaskWritten } from './scheduled-tasks-io.js'
import { registerScheduledTask } from './schedule-registry.js'
import { getBindings } from './vault-bindings.js'
import { resolveMasterKeyForExport } from './vault.js'
import { getDb, backfillEmbeddings, ownerlessNote } from '../db.js'
import { KanbanRoleError, addUnlistedAgents, withRoleRefusal } from '../kanban-roles.js'
import { logger } from '../logger.js'
import { isValidModelId } from '../model-id.js'

// ---------------------------------------------------------------------------
// Schema version -- bump when the JSON shape changes incompatibly.
// ---------------------------------------------------------------------------
export const FLEET_SCHEMA_VERSION = 1

// ---------------------------------------------------------------------------
// UserFacingError -- user-fixable condition; route maps to 400 (not 500).
// ---------------------------------------------------------------------------
export class UserFacingError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UserFacingError'
  }
}

// ---------------------------------------------------------------------------
// Name validation (used to guard all import-side path joins -- B1)
// ---------------------------------------------------------------------------
const SAFE_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/

function assertSafeName(value: unknown, field: string): string {
  if (typeof value !== 'string' || !SAFE_NAME_RE.test(value)) {
    throw new Error(`Érvénytelen ${field} érték: "${String(value).slice(0, 60)}" -- csak [a-z0-9_-] megengedett.`)
  }
  return value
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface FleetJson {
  schemaVersion: 1
  exportedAt: string
  sourceHost: string
  mainAgent?: MainAgentExport
  agents: AgentExport[]
  skills: SkillExport[]
  scheduledTasks: ScheduledTaskExport[]
  memories: MemoryRow[]      // ALL agent_ids (main + sub-agents)
  dailyLogs: DailyLogRow[]   // ALL agent_ids
  kanban: KanbanExport
  ideaBox: IdeaBoxExport
  // Team notes (the Notes page). Optional: an export made before the page
  // existed has none, and imports as zero notes.
  teamNotes?: Record<string, unknown>[]
  dashboardSettings: DashboardSettingsExport
  vault?: VaultExport
}

// Identity set transferred with the fleet so the target becomes an exact copy of the source.
export interface FleetIdentity {
  MAIN_AGENT_ID: string
  BOT_NAME: string
  BRAND_NAME: string
  OWNER_NAME: string
  CHANNEL_PROVIDER: string
}

// FLEETIMPORTENVKEY1021: the keys an import may take over, exactly the ones
// exportMainAgent() writes. The import is reachable with the fleet's one shared
// token, and .env also holds keys that decide what an agent may do (SUDO_AGENTS),
// so the takeover is never generic over whatever the file brings.
export const FLEET_IDENTITY_KEYS: readonly (keyof FleetIdentity)[] =
  ['MAIN_AGENT_ID', 'BOT_NAME', 'BRAND_NAME', 'OWNER_NAME', 'CHANNEL_PROVIDER']

// updateEnvFile writes KEY=value unquoted, one per line: a control character
// in a value would start a line of its own. Such a value is left out, not cleaned.
const IDENTITY_VALUE_BAD_RE = /[\u0000-\u001f\u007f]/

// The identity an import takes over, and the keys it leaves out (named in a
// warning). An export from before the identity field carries agentId only.
export function importedIdentity(main: Partial<MainAgentExport> | undefined): { identity: Record<string, string>; ignored: string[] } {
  const identity: Record<string, string> = {}
  const ignored: string[] = []
  const take = (key: string, val: unknown) => {
    if (typeof val !== 'string' || val.length === 0) return
    if (IDENTITY_VALUE_BAD_RE.test(val)) ignored.push(key)
    else identity[key] = val
  }
  const src = main?.identity
  if (src && typeof src === 'object') {
    for (const [key, val] of Object.entries(src)) {
      if ((FLEET_IDENTITY_KEYS as readonly string[]).includes(key)) take(key, val)
      else ignored.push(key)
    }
  } else {
    take('MAIN_AGENT_ID', main?.agentId)
  }
  return { identity, ignored }
}

function identityIgnoredWarning(ignored: string[]): string {
  return `Fő-agent identitás: kimaradt kulcs(ok): ${ignored.map(k => k.slice(0, 60)).join(', ')}. ` +
    `Csak ${FLEET_IDENTITY_KEYS.join(', ')} vehető át, vezérlőkarakter nélküli értékkel.`
}

const CHANNEL_PROVIDER_IDS: readonly ChannelProviderType[] = ['telegram', 'slack', 'discord', 'googlechat', 'teams']

// FLEETIMPORTFOLLOW1021: what the import would take over, checked against the
// TARGET, shared by the dry run and the apply so the two never disagree.
//   - MAIN_AGENT_ID keys tmux sessions, service units and DB rows: it must have
//     the installer's slug shape (sanitizeAgentName leaves it unchanged),
//     must not be a reserved id (RESERVED_AGENT_IDS) and must not be the name
//     of a sub-agent, on the target or in this import.
//     Otherwise nothing is taken over.
//   - CHANNEL_PROVIDER switches the main agent's channel, and the import carries
//     no bot token (re-pair model): a provider the target holds no token for
//     would leave the main agent down, so only that key is left out. The
//     target's own provider stays takeable (nothing changes).
export function planIdentityTakeover(fleet: Pick<FleetJson, 'mainAgent' | 'agents'>):
    { identity: Record<string, string>; sourceAgentId?: string; warnings: string[] } {
  const { identity, ignored } = importedIdentity(fleet.mainAgent)
  const warnings = ignored.length > 0 ? [identityIgnoredWarning(ignored)] : []
  // An identity without MAIN_AGENT_ID still names the source by agentId (same check);
  // one whose MAIN_AGENT_ID was left out takes over nothing.
  const sourceAgentId = ignored.includes('MAIN_AGENT_ID') ? undefined
    : identity.MAIN_AGENT_ID ?? importedIdentity({ agentId: fleet.mainAgent?.agentId }).identity.MAIN_AGENT_ID
  if (!sourceAgentId) return { identity: {}, warnings }
  const refuse = (why: string) => ({
    identity: {},
    warnings: [...warnings, `Fő-agent identitás NEM vehető át: a MAIN_AGENT_ID "${sourceAgentId.slice(0, 60)}" ${why}.`],
  })
  if (sourceAgentId !== sanitizeAgentName(sourceAgentId)) {
    return refuse('nem slug alakú (kisbetű, számjegy, egyszeres kötőjel, legfeljebb 50 karakter, ahogy a telepítő képzi)')
  }
  if (RESERVED_AGENT_IDS.includes(sourceAgentId)) {
    return refuse('a rendszer fenntartott azonosítója (az üzenetkezelő saját feladója vagy az ügynök-API rögzített útszakasza)')
  }
  // The target's own MAIN_AGENT_ID is never a sub-agent there: the main agent lives in
  // PROJECT_ROOT, and the agent API refuses that name. A directory with it is a stray
  // (agents/marveen drafts on a host), and re-importing the id the target already runs
  // under changes nothing, so it does not count. A sub-agent the import brings still does.
  const onTarget = listAgentNames().filter(n => n !== MAIN_AGENT_ID)
  const subAgents = new Set([...onTarget, ...(fleet.agents ?? []).map(a => String(a.name))])
  if (subAgents.has(sourceAgentId)) return refuse('egy al-ügynök neve ezen a gépen vagy ebben az importban')
  const provider = identity.CHANNEL_PROVIDER
  if (provider !== undefined && provider !== CHANNEL_PROVIDER) {
    const known = (CHANNEL_PROVIDER_IDS as readonly string[]).includes(provider)
    if (!known || readChannelToken(provider as ChannelProviderType, join(channelStateDir(provider as ChannelProviderType), '.env')) == null) {
      delete identity.CHANNEL_PROVIDER
      warnings.push(`Fő-agent identitás: a CHANNEL_PROVIDER "${provider.slice(0, 60)}" kimaradt, mert ` +
        (known ? 'ezen a gépen nincs hozzá token. Előbb állítsd be a csatornát, utána válts.' : 'ismeretlen csatorna.') +
        ` Marad: ${CHANNEL_PROVIDER}.`)
    }
  }
  return { identity, sourceAgentId, warnings }
}

// Main agent lives at PROJECT_ROOT (not under agents/), so it needs its own export section.
export interface MainAgentExport {
  agentId: string  // source MAIN_AGENT_ID -- kept for backward-compat; identity supersedes this
  identity?: FleetIdentity  // full identity set; absent in exports from older versions
  claudeMd: string
  soulMd: string
  config: Record<string, unknown>
  mcp: Record<string, unknown>
  settings: Record<string, unknown>
  channelsAccess: Record<string, unknown>  // provider -> access.json (pairing config, NOT bot token)
}

export interface AgentExport {
  name: string
  config: Record<string, unknown>
  claudeMd: string
  soulMd: string
  mcp: Record<string, unknown>
  settings: Record<string, unknown>
  channelsAccess: Record<string, unknown>
  avatar: string | null  // base64
  avatarExt: string      // 'png' or 'jpg'
  agentSkills: SkillExport[]
}

export interface SkillExport {
  name: string
  skillMd: string
}

export interface ScheduledTaskExport {
  dirName: string
  skillMd: string
  config: Record<string, unknown>
}

export interface KanbanExport {
  cards: Record<string, unknown>[]
  comments: Record<string, unknown>[]
  cardEvents: Record<string, unknown>[]
  labels: Record<string, unknown>[]
  cardLabels: Record<string, unknown>[]
}

export interface IdeaBoxExport {
  ideas: Record<string, unknown>[]
  comments: Record<string, unknown>[]
  statusLog: Record<string, unknown>[]
}

export interface DashboardSettingsExport {
  autonomy: Record<string, unknown>
  autoRestart: Record<string, unknown>
  agentsDesired: Record<string, unknown>
  norbertPersonal: Record<string, unknown>
}

export interface MemoryRow {
  agent_id: string
  content: string
  sector: string
  salience: number
  created_at: number
  accessed_at: number
  category: string
  auto_generated: number
  keywords: string | null
}

export interface DailyLogRow {
  agent_id: string
  date: string
  content: string
  created_at: number
}

export interface VaultExport {
  vaultKey: string  // raw base64 content of .vault-key (safe: whole JSON is encrypted when password given)
  entries: Record<string, unknown>[]
  bindings: Record<string, unknown>[]
  // NOTE: channel .env (bot tokens) deliberately NOT exported -- re-pair model:
  // a Telegram bot accepts only one active poller; exporting+auto-activating tokens
  // would cause 409 errors and silent messages on the source. Target must re-pair manually.
}

export interface DiffReport {
  dryRun: true
  wouldCreate: {
    mainAgent: boolean
    agents: string[]
    globalSkills: number
    scheduledTasks: number
    memories: number
    kanbanCards: number
    kanbanComments: number
    labels: number
    dailyLogs: number
    ideaBox: number
    teamNotes: number
  }
  wouldOverwrite: {
    agents: string[]  // existing sub-agent names that would be overwritten
    mainAgent: boolean
  }
  // IMPORTDROPPED1217: the comments and events the apply will leave out (planDroppedKanbanRows)
  wouldDrop: DroppedKanbanRows
  warnings: string[]
  errors: string[]
}

export interface ImportResult {
  ok: true
  imported: {
    mainAgent: boolean
    agents: string[]
    globalSkills: number
    scheduledTasks: number
    memories: number
    kanbanCards: number
    labels: number
    dailyLogs: number
    ideaBox: number
    teamNotes: number
  }
  // IMPORTDROPPED1217: the comments and events this apply left out, counted where it skipped them
  dropped: DroppedKanbanRows
  warnings?: string[]
}

// ---------------------------------------------------------------------------
// Crypto helpers -- M7: versioned packed blob, scrypt N=2^17
// ---------------------------------------------------------------------------

const KDF_VERSION = 1
const KDF_N_LOG2 = 17   // N = 2^17 = 131072 (appropriate for user-chosen password on portable file)
const KDF_R = 8
const KDF_P = 1
const KDF_KEYLEN = 32
const KDF_SALT_LEN = 32
const GCM_IV_LEN = 12   // GCM standard is 12 bytes
const GCM_TAG_LEN = 16

// Packed format: [version:1][N_log2:1][r:1][p:1][salt:32][iv:12][tag:16][ciphertext:...]
function encryptWithPassword(plaintext: string, password: string): string {
  const salt = randomBytes(KDF_SALT_LEN)
  const key = scryptSync(password, salt, KDF_KEYLEN, { N: 2 ** KDF_N_LOG2, r: KDF_R, p: KDF_P, maxmem: 256 * 1024 * 1024 })
  const iv = randomBytes(GCM_IV_LEN)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const enc = Buffer.concat([cipher.update(plaintext, 'utf-8'), cipher.final()])
  const tag = cipher.getAuthTag()
  const header = Buffer.from([KDF_VERSION, KDF_N_LOG2, KDF_R, KDF_P])
  return Buffer.concat([header, salt, iv, tag, enc]).toString('base64')
}

// Exported for unit testing (crypto round-trip verification)
export function _encryptForTest(plaintext: string, password: string): string {
  return encryptWithPassword(plaintext, password)
}
export function _decryptForTest(packed: string, password: string): string {
  return decryptWithPassword(packed, password)
}

function decryptWithPassword(packed: string, password: string): string {
  const buf = Buffer.from(packed, 'base64')
  const MIN_PACKED_LEN = 4 + KDF_SALT_LEN + GCM_IV_LEN + GCM_TAG_LEN
  if (buf.length < MIN_PACKED_LEN) {
    throw new Error(`Érvénytelen titkosított blob: várt legalább ${MIN_PACKED_LEN} byte, kapott ${buf.length}.`)
  }
  // version byte (offset 0) reserved for future format changes; currently always 1
  const nLog2 = buf[1]
  const r = buf[2]
  const p = buf[3]
  const off = 4
  const salt = buf.subarray(off, off + KDF_SALT_LEN)
  const iv = buf.subarray(off + KDF_SALT_LEN, off + KDF_SALT_LEN + GCM_IV_LEN)
  const tag = buf.subarray(off + KDF_SALT_LEN + GCM_IV_LEN, off + KDF_SALT_LEN + GCM_IV_LEN + GCM_TAG_LEN)
  const ciphertext = buf.subarray(off + KDF_SALT_LEN + GCM_IV_LEN + GCM_TAG_LEN)
  const key = scryptSync(password, salt, KDF_KEYLEN, { N: 2 ** nLog2, r, p, maxmem: 256 * 1024 * 1024 })
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  // Buffer.concat avoids multi-byte UTF-8 split corruption at chunk boundary
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf-8')
}

export const MIN_VAULT_PASSWORD_LEN = 8

// ---------------------------------------------------------------------------
// Path normalization (H4: applied to the entire serialized FleetJson)
// ---------------------------------------------------------------------------

// Collision-resistant sentinels: namespaced so memory/skill content can't accidentally contain them
const PROJECT_ROOT_PLACEHOLDER = '{{FLEET:PROJECT_ROOT}}'
const HOME_PLACEHOLDER = '{{FLEET:HOME}}'

function normalizePaths(text: string): string {
  // Replace PROJECT_ROOT before HOME: on typical installs HOME is a prefix of PROJECT_ROOT.
  return text
    .replaceAll(PROJECT_ROOT, PROJECT_ROOT_PLACEHOLDER)
    .replaceAll(homedir(), HOME_PLACEHOLDER)
}

function denormalizePaths(text: string): string {
  return text
    .replaceAll(PROJECT_ROOT_PLACEHOLDER, PROJECT_ROOT)
    .replaceAll(HOME_PLACEHOLDER, homedir())
}

// ---------------------------------------------------------------------------
// .mcp.json placeholder handling (B2: scan env AND headers, entropy hard-fail)
// ---------------------------------------------------------------------------

// Patterns that suggest a value is NOT a secret (safe to export plaintext).
const NON_SECRET_VALUE_RE = [
  /^(true|false)$/i,
  /^https?:\/\//,
  /^\d+$/,
  /^\//,
  /^\$\{/,
  /^vault:/,
  /^\{\{VAULT:/,
  // Note: no /\s/ exemption -- "Bearer sk-live-..." contains whitespace but IS a secret
]

function looksLikeSecret(value: string): boolean {
  if (value.length < 16) return false
  for (const re of NON_SECRET_VALUE_RE) {
    if (re.test(value)) return false
  }
  return true
}

// Auth scheme prefixes to strip before entropy check on header values
const HEADER_AUTH_SCHEME_RE = /^(?:Bearer|Basic|Token|Digest)\s+/i
// Header keys that always carry secrets (unless already vault-bound)
const ALWAYS_SECRET_HEADER_KEY_RE = /^(authorization|x-api-key|x-auth-token|.*-token|.*-key)$/i
// Well-known non-secret header keys: content/transport metadata, never credentials
const NON_SECRET_HEADER_KEY_RE = /^(content-type|accept|accept-encoding|accept-language|content-length|user-agent|connection|host|origin|referer|cache-control|if-modified-since|if-none-match|pragma|transfer-encoding|upgrade)$/i
// Non-secret patterns for header values -- note: no URL exemption (https://user:cred@host IS a secret)
const NON_SECRET_HEADER_VALUE_RE = [
  /^(true|false)$/i,
  /^\d+$/,
  /^\//,
  /^\$\{/,
  /^vault:/,
  /^\{\{VAULT:/,
]

function looksLikeHeaderSecret(key: string, value: string): boolean {
  if (NON_SECRET_HEADER_KEY_RE.test(key)) return false
  if (ALWAYS_SECRET_HEADER_KEY_RE.test(key)) return true
  // Strip auth scheme prefix ("Bearer ", "Basic "…) then check the credential part
  const stripped = value.replace(HEADER_AUTH_SCHEME_RE, '')
  if (stripped.length < 16) return false
  for (const re of NON_SECRET_HEADER_VALUE_RE) {
    if (re.test(stripped)) return false
  }
  return true
}

// Build lookup: mcpFilePath -> serverName -> envVar -> vaultSecretId
function buildBindingLookup(): Map<string, Map<string, Map<string, string>>> {
  const lookup = new Map<string, Map<string, Map<string, string>>>()
  for (const binding of getBindings()) {
    for (const target of binding.targets) {
      if (!lookup.has(target.mcpFilePath)) lookup.set(target.mcpFilePath, new Map())
      const byServer = lookup.get(target.mcpFilePath)!
      if (!byServer.has(target.serverName)) byServer.set(target.serverName, new Map())
      byServer.get(target.serverName)!.set(binding.envVar, binding.vaultSecretId)
    }
  }
  return lookup
}

// Scan env AND headers for secrets; convert known vault refs to {{VAULT:id}};
// hard-fail on unbound high-entropy literals (B2).
function placeholderMcp(
  mcpObj: Record<string, unknown>,
  mcpFilePath: string,
  lookup: Map<string, Map<string, Map<string, string>>>,
): Record<string, unknown> {
  const result = JSON.parse(JSON.stringify(mcpObj)) as Record<string, unknown>
  const byServer = lookup.get(mcpFilePath)
  const servers = result.mcpServers as Record<string, Record<string, unknown>> | undefined
  if (!servers) return result

  for (const [serverName, cfg] of Object.entries(servers)) {
    if (!cfg || typeof cfg !== 'object') continue
    const c = cfg as Record<string, unknown>
    const byEnv = byServer?.get(serverName)

    const blockingFields: string[] = []
    for (const field of ['env', 'headers'] as const) {
      const dict = c[field] as Record<string, string> | undefined
      if (!dict) continue
      for (const [key, val] of Object.entries(dict)) {
        if (typeof val !== 'string') continue
        if (val.startsWith('vault:')) {
          dict[key] = `{{VAULT:${val.slice(6)}}}`
        } else if (byEnv?.has(key)) {
          dict[key] = `{{VAULT:${byEnv.get(key)!}}}`
        } else {
          const isSecret = field === 'headers' ? looksLikeHeaderSecret(key, val) : looksLikeSecret(val)
          if (isSecret) {
            blockingFields.push(`mező="${field}", kulcs="${key}"`)
          }
        }
      }
    }

    // H1: also scan args (string[]) and url/command (string) for embedded secrets
    const args = c.args
    if (Array.isArray(args)) {
      for (let i = 0; i < args.length; i++) {
        const arg = args[i]
        if (typeof arg === 'string' && looksLikeSecret(arg)) {
          blockingFields.push(`mező="args[${i}]"`)
        }
      }
    }
    for (const fld of ['url', 'command'] as const) {
      const val = c[fld]
      if (typeof val === 'string' && looksLikeSecret(val)) {
        blockingFields.push(`mező="${fld}"`)
      }
    }

    if (blockingFields.length > 0) {
      throw new UserFacingError(
        `Titkosítatlan secret az .mcp.json-ban: szerver="${serverName}": ${blockingFields.join('; ')}. ` +
        `Kösd be a vault-ba a dashboard Vault oldalán, majd próbáld újra az exportot.`
      )
    }
  }
  return result
}

// Reverse: {{VAULT:<id>}} -> vault:<id> (vault-env-wrapper.sh resolves at runtime)
function deplaceholderMcp(mcpObj: Record<string, unknown>): Record<string, unknown> {
  const result = JSON.parse(JSON.stringify(mcpObj)) as Record<string, unknown>
  const servers = result.mcpServers as Record<string, Record<string, unknown>> | undefined
  if (!servers) return result
  for (const [, cfg] of Object.entries(servers)) {
    if (!cfg || typeof cfg !== 'object') continue
    const c = cfg as Record<string, unknown>
    for (const field of ['env', 'headers'] as const) {
      const dict = c[field] as Record<string, string> | undefined
      if (!dict) continue
      for (const [k, v] of Object.entries(dict)) {
        if (typeof v === 'string' && v.startsWith('{{VAULT:') && v.endsWith('}}')) {
          dict[k] = `vault:${v.slice(8, -2)}`
        }
      }
    }
  }
  return result
}

// ---------------------------------------------------------------------------
// File helpers
// ---------------------------------------------------------------------------

function safeReadJson(path: string): Record<string, unknown> {
  try { return JSON.parse(readFileSync(path, 'utf-8')) } catch { return {} }
}

function safeReadText(path: string): string {
  try { return readFileSync(path, 'utf-8') } catch { return '' }
}

function safeReadBase64(path: string): string | null {
  try { return readFileSync(path).toString('base64') } catch { return null }
}

function listSkillsInDir(dir: string): SkillExport[] {
  if (!existsSync(dir)) return []
  const skills: SkillExport[] = []
  for (const entry of readdirSync(dir)) {
    const skillMdPath = join(dir, entry, 'SKILL.md')
    if (existsSync(skillMdPath)) {
      skills.push({ name: entry, skillMd: safeReadText(skillMdPath) })
    }
  }
  return skills
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

function exportChannelsAccess(channelsDir: string): Record<string, unknown> {
  const channelsAccess: Record<string, unknown> = {}
  if (existsSync(channelsDir)) {
    for (const provider of readdirSync(channelsDir)) {
      const accessPath = join(channelsDir, provider, 'access.json')
      if (existsSync(accessPath)) {
        channelsAccess[provider] = safeReadJson(accessPath)
      }
    }
  }
  return channelsAccess
}

// Per-provider main-agent access.json via the #915 resolver. Only providers
// whose resolved dir actually holds an access.json appear, mirroring
// exportChannelsAccess's behaviour.
function exportMainChannelAccessResolved(): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const providers: ChannelProviderType[] = ['telegram', 'slack', 'discord', 'googlechat', 'teams']
  for (const provider of providers) {
    const accessPath = join(channelStateDir(provider), 'access.json')
    if (existsSync(accessPath)) out[provider] = safeReadJson(accessPath)
  }
  return out
}

// Main agent lives at PROJECT_ROOT -- exported separately since it's not under agents/.
function exportMainAgent(
  bindingLookup: Map<string, Map<string, Map<string, string>>>,
  withSecrets: boolean,
): MainAgentExport {
  const claudeDir = join(PROJECT_ROOT, '.claude')
  const mcpPath = join(PROJECT_ROOT, '.mcp.json')
  const settingsPath = join(claudeDir, 'settings.json')

  const rawMcp = safeReadJson(mcpPath)
  // withSecrets: whole JSON will be encrypted -- skip placeholder/hard-fail
  const mcp = withSecrets ? rawMcp : placeholderMcp(rawMcp, mcpPath, bindingLookup)

  const settingsRaw = safeReadText(settingsPath)
  const settings = settingsRaw ? JSON.parse(settingsRaw) as Record<string, unknown> : {}

  // M4: in plaintext export, hard-fail if settings.env contains secrets
  if (!withSecrets && typeof settings.env === 'object' && settings.env !== null) {
    for (const [key, val] of Object.entries(settings.env as Record<string, unknown>)) {
      if (typeof val === 'string' && looksLikeSecret(val)) {
        throw new UserFacingError(
          `Titkosítatlan secret a settings.json env blokkjában: kulcs="${key}". ` +
          `Adj meg vault jelszót az exporthoz, vagy távolítsd el a titkot a settings.json-ból.`
        )
      }
    }
  }

  // Main agent channel access lives at <state dir>/access.json per provider.
  // channelStateDir (#915) resolves env override, then the legacy shared
  // ~/.claude path while unmigrated, then the install-scoped dir -- merge the
  // legacy base first so a migrated provider's install-scoped copy wins.
  const channelsAccess = {
    ...exportChannelsAccess(join(homedir(), '.claude', 'channels')),
    ...exportMainChannelAccessResolved(),
  }

  return {
    agentId: MAIN_AGENT_ID,
    identity: {
      MAIN_AGENT_ID,
      BOT_NAME,
      BRAND_NAME,
      OWNER_NAME,
      CHANNEL_PROVIDER,
    },
    claudeMd: safeReadText(join(PROJECT_ROOT, 'CLAUDE.md')),
    soulMd: safeReadText(join(PROJECT_ROOT, 'SOUL.md')),
    config: withoutBoundaryKeys(safeReadJson(join(PROJECT_ROOT, 'agent-config.json'))),
    mcp,
    settings,
    channelsAccess,
  }
}

function exportAgent(
  name: string,
  bindingLookup: Map<string, Map<string, Map<string, string>>>,
  withSecrets: boolean,
): AgentExport {
  const dir = join(AGENTS_BASE_DIR, name)
  const claudeDir = join(dir, '.claude')
  const mcpPath = join(dir, '.mcp.json')
  const settingsPath = join(claudeDir, 'settings.json')

  const rawMcp = safeReadJson(mcpPath)
  // withSecrets: whole JSON will be encrypted -- skip placeholder/hard-fail
  const mcp = withSecrets ? rawMcp : placeholderMcp(rawMcp, mcpPath, bindingLookup)

  const settingsRaw = safeReadText(settingsPath)
  const settings = settingsRaw ? JSON.parse(settingsRaw) as Record<string, unknown> : {}

  // M4: in plaintext export, hard-fail if settings.env contains secrets
  if (!withSecrets && typeof settings.env === 'object' && settings.env !== null) {
    for (const [key, val] of Object.entries(settings.env as Record<string, unknown>)) {
      if (typeof val === 'string' && looksLikeSecret(val)) {
        throw new UserFacingError(
          `Titkosítatlan secret az agent "${name}" settings.json env blokkjában: kulcs="${key}". ` +
          `Adj meg vault jelszót az exporthoz, vagy távolítsd el a titkot a settings.json-ból.`
        )
      }
    }
  }

  // channels/access.json per provider (not .env -- vault-gated)
  const channelsAccess = exportChannelsAccess(join(claudeDir, 'channels'))

  // avatar -- preserve actual extension
  let avatar: string | null = null
  let avatarExt = 'png'
  const pngPath = join(dir, 'avatar.png')
  const jpgPath = join(dir, 'avatar.jpg')
  if (existsSync(pngPath)) {
    avatar = safeReadBase64(pngPath)
    avatarExt = 'png'
  } else if (existsSync(jpgPath)) {
    avatar = safeReadBase64(jpgPath)
    avatarExt = 'jpg'
  }

  return {
    name,
    // CODEXCONFHATAR1212 (C5): the boundary comes from the store record, never from the agent's own file.
    config: exportBoundaryConfig(safeReadJson(join(dir, 'agent-config.json')), boundaryRecordFor(name)),
    claudeMd: safeReadText(join(dir, 'CLAUDE.md')),
    soulMd: safeReadText(join(dir, 'SOUL.md')),
    mcp,
    settings,
    channelsAccess,
    avatar,
    avatarExt,
    agentSkills: listSkillsInDir(join(claudeDir, 'skills')),
  }
}

function exportScheduledTasks(): ScheduledTaskExport[] {
  if (!existsSync(SCHEDULED_TASKS_DIR)) return []
  const result: ScheduledTaskExport[] = []
  for (const dirName of readdirSync(SCHEDULED_TASKS_DIR)) {
    const dir = join(SCHEDULED_TASKS_DIR, dirName)
    try { if (!statSync(dir).isDirectory()) continue } catch { continue }
    const skillMd = safeReadText(join(dir, 'SKILL.md'))
    const configRaw = safeReadJson(join(dir, 'task-config.json'))
    result.push({ dirName, skillMd, config: { ...configRaw, enabled: false } })
  }
  return result
}

function exportDashboardSettings(): DashboardSettingsExport {
  const read = (name: string) => safeReadJson(join(STORE_DIR, name))
  return {
    autonomy: read('autonomy-config.json'),
    autoRestart: read('auto-restart.json'),
    agentsDesired: read('agents-desired.json'),
    norbertPersonal: read('norbert-personal.json'),
  }
}

function exportVault(): VaultExport | null {
  const vaultPath = join(STORE_DIR, 'vault.json')
  const bindingsPath = join(STORE_DIR, 'vault-bindings.json')

  // The master key is resolved by CONTENT from whichever source holds it
  // (.vault-key, .vault-key.migrated, Keychain), each verified against
  // vault.json -- not inferred from which filename happens to exist. A kept
  // .vault-key.migrated is a valid copy of the live key after a Keychain
  // migration, so its presence must not refuse the export. Null = no key and
  // no secret; a vault with secrets and no opening key throws VaultKeyError.
  const vaultKey = resolveMasterKeyForExport()
  if (!vaultKey) return null

  // Raw export: the entire FleetJson will be encrypted, so vault data is safe as plaintext here.
  const vaultStore = safeReadJson(vaultPath)
  const entries = (vaultStore.entries as Record<string, unknown>[]) ?? []
  const bindingsStore = safeReadJson(bindingsPath)
  const bindings = (bindingsStore.bindings as Record<string, unknown>[]) ?? []

  // Channel .env (bot tokens) are intentionally NOT exported -- see re-pair model comment in VaultExport.
  return { vaultKey, entries, bindings }
}

// Exposed for unit tests -- exercises the master-key source resolution above.
export const _exportVaultForTest = exportVault

// Encrypted export wrapper: {"enc":1,"blob":"<base64-of-encrypted-fleet-json>"}
// The enc field signals the import side to decrypt before parsing.
export const ENCRYPTED_FLEET_VERSION = 1

// skippedPackageAgents (MIOAGENTINSTALL1114, plan 4.2): the package agents left out of the export; the owner
// installs them again from the catalog on the new machine (the JSON would carry only their shell).
export type ExportedFleet = { data: string; exportedAt: string; skippedPackageAgents: string[] }

export function exportFleet(options: { vaultPassword?: string } = {}): ExportedFleet {
  if (options.vaultPassword !== undefined && options.vaultPassword.length < MIN_VAULT_PASSWORD_LEN) {
    throw new Error(`A vault jelszó legalább ${MIN_VAULT_PASSWORD_LEN} karakter kell legyen.`)
  }

  const withSecrets = !!options.vaultPassword
  const db = getDb()
  const bindingLookup = withSecrets ? new Map() : buildBindingLookup()

  const mainAgent = exportMainAgent(bindingLookup, withSecrets)
  const allNames = listAgentNames()
  const skippedPackageAgents = allNames.filter((name) => isPackageAgentDir(agentDir(name)))
  const agents = allNames.filter((name) => !skippedPackageAgents.includes(name)).map(name => exportAgent(name, bindingLookup, withSecrets))
  const skills = listSkillsInDir(join(homedir(), '.claude', 'skills'))
  const scheduledTasks = exportScheduledTasks()

  // Export ALL memories and daily_logs across every agent_id. A retracted memory
  // is left behind: the export carries no ids or retraction marks, so it would
  // arrive on the new host as a live claim again.
  const memories = db.prepare(
    `SELECT agent_id, content, sector, salience, created_at, accessed_at,
            category, auto_generated, keywords
     FROM memories WHERE retracted_at IS NULL ORDER BY agent_id ASC, created_at ASC`
  ).all() as MemoryRow[]

  const dailyLogs = db.prepare(
    'SELECT agent_id, date, content, created_at FROM daily_logs ORDER BY agent_id ASC, date ASC'
  ).all() as DailyLogRow[]

  const kanban: KanbanExport = {
    cards: db.prepare('SELECT * FROM kanban_cards').all() as Record<string, unknown>[],
    comments: db.prepare('SELECT * FROM kanban_comments').all() as Record<string, unknown>[],
    cardEvents: db.prepare('SELECT * FROM kanban_card_events').all() as Record<string, unknown>[],
    labels: db.prepare('SELECT * FROM labels').all() as Record<string, unknown>[],
    cardLabels: db.prepare('SELECT * FROM kanban_card_labels').all() as Record<string, unknown>[],
  }

  const ideaBox: IdeaBoxExport = {
    ideas: db.prepare('SELECT * FROM idea_box').all() as Record<string, unknown>[],
    comments: db.prepare('SELECT * FROM idea_comments').all() as Record<string, unknown>[],
    statusLog: db.prepare('SELECT * FROM idea_status_log').all() as Record<string, unknown>[],
  }

  // Vault section is only included in encrypted exports (whole-JSON encryption makes it safe)
  const vault = withSecrets ? exportVault() : undefined

  const fleet: FleetJson = {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    sourceHost: hostname(),
    mainAgent,
    agents,
    skills,
    scheduledTasks,
    memories,
    dailyLogs,
    kanban,
    ideaBox,
    teamNotes: db.prepare('SELECT * FROM team_notes').all() as Record<string, unknown>[],
    dashboardSettings: exportDashboardSettings(),
    ...(vault ? { vault } : {}),
  }

  // Normalize ALL absolute paths in the entire JSON in one pass
  const normalized = normalizePaths(JSON.stringify(fleet))

  if (withSecrets) {
    // Encrypt the entire JSON -- vault secrets, MCP tokens, settings.env all protected as a unit
    const blob = encryptWithPassword(normalized, options.vaultPassword!)
    const data = JSON.stringify({ enc: ENCRYPTED_FLEET_VERSION, blob })
    return { data, exportedAt: fleet.exportedAt, skippedPackageAgents }
  }

  return { data: normalized, exportedAt: fleet.exportedAt, skippedPackageAgents }
}

// ---------------------------------------------------------------------------
// Import -- validate, dry-run, and apply
// ---------------------------------------------------------------------------

function validateSchema(fleet: unknown): string[] {
  const errors: string[] = []
  if (!fleet || typeof fleet !== 'object') {
    errors.push('Érvénytelen JSON: a gyökér nem objektum.')
    return errors
  }
  const f = fleet as Record<string, unknown>
  if (f.schemaVersion === undefined || f.schemaVersion === null) {
    errors.push('schemaVersion hiányzik -- az export nem kompatibilis vagy pre-v1 build hozta létre.')
    return errors
  }
  if (f.schemaVersion !== FLEET_SCHEMA_VERSION) {
    const v = f.schemaVersion
    errors.push(
      `Az export schema v${v}, a telepített dashboard v${FLEET_SCHEMA_VERSION}-t támogat. ` +
      (Number(v) > FLEET_SCHEMA_VERSION
        ? 'Frissítsd a dashboardot az import előtt.'
        : 'Az export túl régi.')
    )
    return errors
  }
  if (!Array.isArray(f.agents)) errors.push('agents mező hiányzik vagy nem tömb.')
  return errors
}

// B1: validate all untrusted names before any file operation
// SECSZIVEK1007: the model ids an import would write (the main agent's
// .claude/settings.json and agent-config.json, each agent's agent-config.json
// and settings.json) go through the same allowlist as every other model writer
// (isValidModelId). A malformed id rejects the whole import before any write.
function validateModels(fleet: FleetJson): string[] {
  const errors: string[] = []
  const check = (where: string, obj: Record<string, unknown> | undefined): void => {
    const m = obj?.model
    if (m === undefined || m === null || m === '') return
    if (!isValidModelId(m)) errors.push(`Érvénytelen modell-azonosító (${where}).`)
  }
  check('mainAgent settings.json', fleet.mainAgent?.settings)
  check('mainAgent agent-config.json', fleet.mainAgent?.config)
  for (const agent of fleet.agents ?? []) {
    check(`agent ${String(agent.name).slice(0, 60)} agent-config.json`, agent.config)
    check(`agent ${String(agent.name).slice(0, 60)} settings.json`, agent.settings)
  }
  return errors
}

function validateNames(fleet: FleetJson): string[] {
  const errors: string[] = []

  // mainAgent channel providers (written to ~/.claude/channels/<provider>/)
  for (const provider of Object.keys(fleet.mainAgent?.channelsAccess ?? {})) {
    if (!SAFE_NAME_RE.test(provider)) {
      errors.push(`Érvénytelen mainAgent channel provider: "${provider.slice(0, 60)}"`)
    }
  }

  for (const agent of fleet.agents ?? []) {
    if (!SAFE_NAME_RE.test(String(agent.name ?? ''))) {
      errors.push(`Érvénytelen agent.name: "${String(agent.name).slice(0, 60)}"`)
    }
    // FLEETRESERVEDNAME1021 + VOICECHANNELID1022: a sub-agent under an id the
    // message layer owns (the voice channel id in effect included) could not
    // send, or would be framed as something it is not -- refused here like in
    // POST /api/agents and the agent bundle import.
    if (RESERVED_AGENT_IDS.includes(String(agent.name ?? ''))) {
      errors.push(`Reserved agent.name: "${String(agent.name).slice(0, 60)}" is reserved by the system`)
    }
    // B1: avatarExt defense-in-depth guard (primary enforcement in planAgentFiles)
    if (agent.avatar && agent.avatarExt !== undefined &&
        !/^(png|jpe?g|webp)$/i.test(String(agent.avatarExt))) {
      errors.push(`Érvénytelen avatarExt (agent ${agent.name}): "${String(agent.avatarExt).slice(0, 20)}"`)
    }
    for (const skill of agent.agentSkills ?? []) {
      if (!SAFE_NAME_RE.test(String(skill.name ?? ''))) {
        errors.push(`Érvénytelen skill.name (agent ${agent.name}): "${String(skill.name).slice(0, 60)}"`)
      }
    }
    for (const provider of Object.keys(agent.channelsAccess ?? {})) {
      if (!SAFE_NAME_RE.test(provider)) {
        errors.push(`Érvénytelen channel provider (agent ${agent.name}): "${provider.slice(0, 60)}"`)
      }
    }
  }
  for (const skill of fleet.skills ?? []) {
    if (!SAFE_NAME_RE.test(String(skill.name ?? ''))) {
      errors.push(`Érvénytelen global skill.name: "${String(skill.name).slice(0, 60)}"`)
    }
  }
  for (const task of fleet.scheduledTasks ?? []) {
    if (!SAFE_NAME_RE.test(String(task.dirName ?? ''))) {
      errors.push(`Érvénytelen scheduledTask.dirName: "${String(task.dirName).slice(0, 60)}"`)
    }
  }
  return errors
}

// FLEETIMPORTBIDI1203: a label name and a wait-reason note reach the owner's board. The routes refuse a control or
// bidi character there (KANBANWAITBIDI1203); the import has nobody to give the error back to (the owner restores
// their own export), so it CLEANS instead, and says how many it cleaned. After cleaning, the wait reason goes
// through the routes' own validator, so the import never stores one a route would refuse (an "external" reason
// whose note is gone, a note over 200 characters, a "date" without a timestamp): such a reason is dropped and
// counted. A label whose name is empty after cleaning is left out, like a label without a name, and a card link
// to a label that will not exist is left out too, so no link points at nothing. Label names are not unique
// (labels.id is the key), so two names that become equal both stay, each with its own links.
// The dry run and the apply both read this one plan, so they report the same numbers.
type BoardTextPlan = {
  labelNames: Map<string, string>
  skippedLabelIds: Set<string>
  waitReasons: Map<string, { kind: string | null; note: string | null; until: number | null }>
  keepCardLabel: (labelId: unknown) => boolean
  // KANBANTEXTBIDI1203: a card's title, description and test steps, and a comment, cleaned the multi-line way
  // (newline, tab and carriage return kept). A title left empty falls back to the card's id, so the card and
  // everything that hangs on it (comments, links, events) still arrives.
  cardText: Map<string, { title: string; description: string | null; test_steps: string | null }>
  cleanComment: (content: unknown) => unknown
  droppedReasonCardIds: string[]
  counts: {
    labelsCleaned: number; labelsSkipped: number; notesCleaned: number; reasonsDropped: number; linksDropped: number
    cardsCleaned: number; commentsCleaned: number
  }
}

export function planImportedBoardText(fleet: FleetJson, labelExists: (id: string) => boolean): BoardTextPlan {
  const counts = { labelsCleaned: 0, labelsSkipped: 0, notesCleaned: 0, reasonsDropped: 0, linksDropped: 0, cardsCleaned: 0, commentsCleaned: 0 }
  const droppedReasonCardIds: string[] = []
  const cardText = new Map<string, { title: string; description: string | null; test_steps: string | null }>()
  const labelNames = new Map<string, string>()
  const skippedLabelIds = new Set<string>()
  const importable = new Set<string>()
  for (const label of fleet.kanban?.labels ?? []) {
    const l = label as any
    if (!l.id || !l.name) continue
    if (typeof l.name === 'string' && hasControlOrBidiChar(l.name)) {
      const cleaned = stripControlOrBidiChars(l.name).trim()
      if (!cleaned) { skippedLabelIds.add(String(l.id)); counts.labelsSkipped++; continue }
      labelNames.set(String(l.id), cleaned)
      counts.labelsCleaned++
    }
    importable.add(String(l.id))
  }
  const waitReasons = new Map<string, { kind: string | null; note: string | null; until: number | null }>()
  for (const card of fleet.kanban?.cards ?? []) {
    const c = card as any
    if (!c.id) continue
    const texts = [c.title, c.description, c.test_steps]
    if (texts.some((t) => typeof t === 'string' && firstDisallowedBoardTextChar(t) !== null)) {
      const clean = (t: unknown) => (typeof t === 'string' ? stripDisallowedBoardTextChars(t) : (t ?? null))
      const title = clean(c.title)
      cardText.set(String(c.id), {
        title: typeof title === 'string' && title.trim() ? title : String(c.id),
        description: clean(c.description) as string | null,
        test_steps: clean(c.test_steps) as string | null,
      })
      counts.cardsCleaned++
    }
    const raw = { kind: c.wait_kind ?? null, note: c.wait_note ?? null, until: c.wait_until ?? null }
    if (raw.kind === null) {
      // no reason: nothing to store; stray note/until fields cannot come from a route
      if (raw.note !== null || raw.until !== null) { counts.reasonsDropped++; droppedReasonCardIds.push(String(c.id)) }
      waitReasons.set(String(c.id), { kind: null, note: null, until: null })
      continue
    }
    let note = raw.note
    if (typeof note === 'string' && hasControlOrBidiChar(note)) { note = stripControlOrBidiChars(note); counts.notesCleaned++ }
    // the blocker of a "card" reason travels in kanban_card_blockers; only the reason's shape is checked here
    const parsed = validateKanbanWaitReason({
      kind: raw.kind,
      ...(note !== null ? { note } : {}),
      ...(raw.kind === 'date' ? { until: raw.until } : {}),
      ...(raw.kind === 'card' ? { blockerId: 'import' } : {}),
    })
    if (!parsed.ok || parsed.reason === null) {
      counts.reasonsDropped++
      droppedReasonCardIds.push(String(c.id))
      waitReasons.set(String(c.id), { kind: null, note: null, until: null })
      continue
    }
    waitReasons.set(String(c.id), {
      kind: parsed.reason.kind,
      note: parsed.reason.note ?? null,
      until: parsed.reason.kind === 'date' ? (parsed.reason.until ?? null) : null,
    })
  }
  const keepCardLabel = (labelId: unknown) => importable.has(String(labelId)) || labelExists(String(labelId))
  for (const cl of fleet.kanban?.cardLabels ?? []) {
    const c = cl as any
    if (c.card_id && c.label_id && !keepCardLabel(c.label_id)) counts.linksDropped++
  }
  const cleanComment = (content: unknown) => (typeof content === 'string' ? stripDisallowedBoardTextChars(content) : content)
  for (const comment of fleet.kanban?.comments ?? []) {
    const c = comment as any
    if (c.card_id && typeof c.content === 'string' && firstDisallowedBoardTextChar(c.content) !== null) counts.commentsCleaned++
  }
  return { labelNames, skippedLabelIds, waitReasons, keepCardLabel, cardText, cleanComment, droppedReasonCardIds, counts }
}

/** The owner's one line about the cleaning and the cards that go in without their parent (planKanbanCards), counts only
 *  (never the text itself); null when there is nothing to say. */
export function boardTextWarning(counts: BoardTextPlan['counts'], withoutParent: number): string | null {
  const parts: string[] = []
  if (counts.labelsCleaned) parts.push(`${counts.labelsCleaned} címkenévből vezérlő- vagy irányváltó karakter került ki`)
  if (counts.labelsSkipped) parts.push(`${counts.labelsSkipped} címke kimaradt, mert a neve csak ilyen karakterekből állt`)
  if (counts.linksDropped) parts.push(`${counts.linksDropped} kártya-címke kapcsolat kimaradt, mert a címkéje nem kerül be`)
  if (counts.notesCleaned) parts.push(`${counts.notesCleaned} várakozási megjegyzésből vezérlő- vagy irányváltó karakter került ki`)
  if (counts.reasonsDropped) parts.push(`${counts.reasonsDropped} kártya várakozási oka kimaradt, mert a tisztítás után nem érvényes`)
  if (counts.cardsCleaned) parts.push(`${counts.cardsCleaned} kártya címéből, leírásából vagy teszt-lépéseiből vezérlő- vagy irányváltó karakter került ki`)
  if (counts.commentsCleaned) parts.push(`${counts.commentsCleaned} kommentből vezérlő- vagy irányváltó karakter került ki`)
  if (withoutParent) parts.push(`${withoutParent} kártya szülő nélkül kerül be (utólag beállítható), mert a szülője hiányzik, vagy a szülő-kapcsolat körbe ér`)
  return parts.length ? `Kanban: ${parts.join('; ')}.` : null
}

// KANBANCARDEXISTS3211 (#3211): the card-exists gates on kanban_comments and
// kanban_card_events abort a write whose card is not there, so both the dry
// run's promise and the apply's write must see the same card set: a card that
// is already on this host, or one the import itself will write. The import
// writes a card only when its required fields are all present and hold a value
// the table takes, so that rule lives here, once, between the two readers.
// IMPORTDROPPED1217: INSERT OR IGNORE leaves a row out without an error when a
// CHECK or a NOT NULL column refuses it. The two lists are the CHECKs of
// kanban_cards; fleet-import-kanban-real-db.test.ts holds them to the live schema.
const CARD_STATUSES = new Set<unknown>(['planned', 'in_progress', 'testing', 'waiting', 'done'])
const CARD_PRIORITIES = new Set<unknown>(['low', 'normal', 'high', 'urgent'])
function importableKanbanCard(c: any): boolean {
  // Text ids only: a number would be stored as 1.0 while its child names the parent '1', which rolls the import back.
  return typeof c.id === 'string' && !!(c.id && c.title && c.sort_order != null && c.created_at != null && c.updated_at != null)
    && CARD_STATUSES.has(c.status) && CARD_PRIORITIES.has(c.priority)
}

/** The cards the import writes, in the order it writes them, each with the parent it gets. */
export type KanbanCardPlan = {
  cards: { card: any; parentId: string | null }[]
  /** Ids of the cards that go in without the parent the export names, by reason. */
  parentMissing: string[]
  parentCycle: string[]
}

// IMPORTPARENTORDER1224: kanban_cards.parent_id is a foreign key, checked at every INSERT, and the import is one
// transaction: a child written before its parent rolled the whole restore back. An honest export can hold that order
// (a card can be moved under a younger one), so a parent goes in before its children, whatever the order of the file.
// A parent that is neither on this host nor written here is left out, and so is every link of a cycle (a card that is
// its own parent too): none of them can be told to be the wrong one, and this way the order of the file does not
// matter. The card itself always goes in. Shared by the dry run and the apply, so both see the same cards.
export function planKanbanCards(fleet: FleetJson, cardOnHost: (id: unknown) => boolean): KanbanCardPlan {
  const byId = new Map<string, any>()
  for (const card of fleet.kanban?.cards ?? []) {
    const c = card as any
    // The first of two rows with one id is the one INSERT OR IGNORE keeps; a card already here is not touched.
    if (importableKanbanCard(c) && !byId.has(String(c.id)) && !cardOnHost(c.id)) byId.set(String(c.id), c)
  }
  const parents = new Map<string, string | null>()
  const parentMissing: string[] = []
  for (const [id, c] of byId) {
    const parent = c.parent_id == null || c.parent_id === '' ? null : String(c.parent_id)
    const lands = parent === null || byId.has(parent) || cardOnHost(parent)
    if (!lands) parentMissing.push(id)
    parents.set(id, lands ? parent : null)
  }

  // Walk up from every card once. Meeting a card of the same walk again closes a cycle: from that card to the end.
  const parentCycle: string[] = []
  const walked = new Set<string>()
  for (const start of byId.keys()) {
    const path: string[] = []
    let id: string | null = start
    while (id !== null && byId.has(id) && !walked.has(id)) {
      walked.add(id)
      path.push(id)
      id = parents.get(id) ?? null
    }
    const from = id === null ? -1 : path.indexOf(id)
    if (from >= 0) parentCycle.push(...path.slice(from))
  }
  for (const id of parentCycle) parents.set(id, null)

  const cards: KanbanCardPlan['cards'] = []
  const placed = new Set<string>()
  for (const start of byId.keys()) {
    const chain: string[] = []
    for (let id: string | null = start; id !== null && byId.has(id) && !placed.has(id); id = parents.get(id) ?? null) {
      placed.add(id)
      chain.push(id)
    }
    for (const id of chain.reverse()) cards.push({ card: byId.get(id), parentId: parents.get(id) ?? null })
  }
  return { cards, parentMissing, parentCycle }
}

/** The ids of the cards the import itself will write (importableKanbanCard). */
function importedKanbanCardIds(fleet: FleetJson): Set<string> {
  const ids = new Set<string>()
  for (const card of fleet.kanban?.cards ?? []) {
    if (importableKanbanCard(card as any)) ids.add(String((card as any).id))
  }
  return ids
}

// IMPORTDROPPED1217 (follow-up to #3354): a comment or a card event whose card is neither on this host nor
// written by the import is left out by the apply (the card-exists gates would abort it). deleteKanbanCard keeps a
// deleted card's events, so an honest export can carry such rows. The dry run counts them here, BEFORE the apply,
// through the same importableKanbanCard rule and the same per-row filters as the apply's loops, so the number the
// owner sees first is the number the apply then leaves out.
export type DroppedKanbanRows = { kanbanComments: number; kanbanCardEvents: number }

export function planDroppedKanbanRows(
  fleet: FleetJson,
  cardOnHost: (id: unknown) => boolean,
  cleanComment: (content: unknown) => unknown,
): DroppedKanbanRows {
  const imported = importedKanbanCardIds(fleet)
  const cardLands = (id: unknown) => imported.has(String(id)) || cardOnHost(id)
  let kanbanComments = 0
  for (const comment of fleet.kanban?.comments ?? []) {
    const c = comment as any
    if (!c.card_id || !cleanComment(c.content)) continue
    if (!cardLands(c.card_id)) kanbanComments++
  }
  let kanbanCardEvents = 0
  for (const ev of fleet.kanban?.cardEvents ?? []) {
    const e = ev as any
    if (!e.card_id || !e.to_status) continue
    if (!cardLands(e.card_id)) kanbanCardEvents++
  }
  return { kanbanComments, kanbanCardEvents }
}

function buildDiffReport(fleet: FleetJson): DiffReport {
  const db = getDb()
  const warnings: string[] = []

  const existingAgents = new Set(listAgentNames())
  const newAgents = (fleet.agents ?? []).map(a => a.name).filter(n => !existingAgents.has(n))

  let newMemories = 0
  for (const mem of fleet.memories ?? []) {
    if (!db.prepare('SELECT 1 FROM memories WHERE agent_id = ? AND content = ?').get(mem.agent_id, mem.content)) {
      newMemories++
    }
  }

  const cardPlan = planKanbanCards(fleet, (id) => !!db.prepare('SELECT 1 FROM kanban_cards WHERE id = ?').get(id))
  const newCards = cardPlan.cards.length

  let newLabels = 0
  for (const label of fleet.kanban?.labels ?? []) {
    if (!db.prepare('SELECT 1 FROM labels WHERE id = ?').get((label as any).id)) newLabels++
  }

  let newDailyLogs = 0
  for (const log of fleet.dailyLogs ?? []) {
    if (!db.prepare('SELECT 1 FROM daily_logs WHERE agent_id = ? AND date = ? AND content = ?').get(log.agent_id, log.date, log.content)) {
      newDailyLogs++
    }
  }

  let newComments = 0
  // KANBANCARDEXISTS3211: the cards the apply will be able to write rows for:
  // what is already here plus what the import itself will write. A comment
  // whose card is in neither set cannot land (the gate aborts it), so the dry
  // run must not promise it either.
  const wouldLandCards = importedKanbanCardIds(fleet)
  for (const c of fleet.kanban?.comments ?? []) {
    const cardId = (c as any).card_id
    if (!wouldLandCards.has(String(cardId)) && !db.prepare('SELECT 1 FROM kanban_cards WHERE id = ?').get(cardId)) continue
    if (!db.prepare('SELECT 1 FROM kanban_comments WHERE card_id = ? AND content = ?')
      .get(cardId, (c as any).content)) newComments++
  }

  if (!fleet.vault) {
    warnings.push('vault szekció hiányzik -- az MCP szerverek token nélkül indulnak el, manuális re-auth szükséges.')
  }

  // H3: track which existing agents and main agent would be overwritten
  const existingAgentsToOverwrite = (fleet.agents ?? []).map(a => a.name).filter(n => existingAgents.has(n))
  const mainAgentOverwrite = !!fleet.mainAgent && existsSync(join(PROJECT_ROOT, 'CLAUDE.md'))

  // Channels: always warn -- bot tokens are not exported (re-pair model)
  const hasChannels = Object.keys(fleet.mainAgent?.channelsAccess ?? {}).length > 0 ||
    (fleet.agents ?? []).some(a => Object.keys(a.channelsAccess ?? {}).length > 0)
  if (hasChannels) {
    warnings.push('Csatornák: újra-párosítás szükséges a célgépen (bot token újboli megadása).')
  }

  // Identity takeover preview
  const dryPlan = planIdentityTakeover(fleet)
  warnings.push(...dryPlan.warnings)
  const dryBoardPlan = planImportedBoardText(fleet, (id) => !!db.prepare('SELECT 1 FROM labels WHERE id = ?').get(id))
  const boardWarning = boardTextWarning(dryBoardPlan.counts, cardPlan.parentMissing.length + cardPlan.parentCycle.length)
  if (boardWarning) warnings.push(boardWarning)
  const wouldDrop = planDroppedKanbanRows(fleet, (id) => !!db.prepare('SELECT 1 FROM kanban_cards WHERE id = ?').get(id), dryBoardPlan.cleanComment)
  const drySourceId = dryPlan.sourceAgentId
  if (drySourceId) {
    warnings.push(
      `Fő-agent identitás átvéve: ${drySourceId}. Apply után újraindítás szükséges hogy a dashboard ${drySourceId}-ként induljon.`
    )
  }

  return {
    dryRun: true,
    wouldCreate: {
      mainAgent: !!fleet.mainAgent,
      agents: newAgents,
      globalSkills: (fleet.skills ?? []).length,
      scheduledTasks: (fleet.scheduledTasks ?? []).length,
      memories: newMemories,
      kanbanCards: newCards,
      kanbanComments: newComments,
      labels: newLabels,
      dailyLogs: newDailyLogs,
      ideaBox: (fleet.ideaBox?.ideas ?? []).length,
      teamNotes: (fleet.teamNotes ?? []).filter((n) => !db.prepare('SELECT 1 FROM team_notes WHERE id = ?').get((n as any).id)).length,
    },
    wouldOverwrite: {
      agents: existingAgentsToOverwrite,
      mainAgent: mainAgentOverwrite,
    },
    wouldDrop,
    warnings,
    errors: [],
  }
}

// ---------------------------------------------------------------------------
// Apply helpers -- every file step is planned first (IMPORTFILEROLLBACK1224): the old state of each path is read
// before the first of them is overwritten, so a file that cannot be put back stops the import with nothing changed.
// ---------------------------------------------------------------------------

type FileStep = { dir: string } | { path: string; content: string | Buffer; mode?: number }
type FilePlan = FileStep[]

function planMkdir(path: string, plan: FilePlan): void {
  plan.push({ dir: path })
}

function planWrite(path: string, content: string | Buffer, plan: FilePlan, opts?: { mode?: number }): void {
  plan.push({ path, content, mode: opts?.mode })
}

function runFilePlan(plan: FilePlan, undo: FileUndo): void {
  for (const step of plan) {
    if ('dir' in step) undo.mkdir(step.dir)
    else undo.write(step.path, step.content, { mode: step.mode })
  }
}

const VAULT_FILES = ['.vault-key', 'vault.json', 'vault-bindings.json'].map((f) => join(STORE_DIR, f))

/** What a failed import tells the owner about the files, after they were put back. */
function undoOutcome({ failed, ownerLost }: UndoResult): string {
  if (failed.length === 0 && ownerLost.length === 0) return 'Semmi nem változott: az adatbázis és a fájlok a régiek.'
  const parts = ['Az import részben hatott: az adatbázis a régi, de nem minden fájl.']
  if (failed.length > 0) parts.push(`Nem álltak vissza: ${failed.join(', ')}.`)
  if (ownerLost.length > 0) {
    parts.push('A tartalmuk és a joguk a régi, de a tulajdonosuk a dashboard felhasználója lett, ezért az ügynök lehet, hogy nem tudja olvasni őket: ' +
      `${ownerLost.map((o) => `${o.path} (régi tulajdonos: ${o.uid}:${o.gid})`).join(', ')}.`)
  }
  return parts.join(' ')
}

function planMainAgentFiles(ma: MainAgentExport, plan: FilePlan): void {
  const claudeDir = join(PROJECT_ROOT, '.claude')
  planMkdir(claudeDir, plan)

  if (ma.claudeMd) planWrite(join(PROJECT_ROOT, 'CLAUDE.md'), ma.claudeMd, plan)
  if (ma.soulMd) planWrite(join(PROJECT_ROOT, 'SOUL.md'), ma.soulMd, plan)
  if (ma.config && Object.keys(ma.config).length)
    planWrite(join(PROJECT_ROOT, 'agent-config.json'), JSON.stringify(withoutBoundaryKeys(ma.config ?? {}), null, 2), plan)
  planWrite(join(PROJECT_ROOT, '.mcp.json'), JSON.stringify(deplaceholderMcp(ma.mcp), null, 2), plan, { mode: MCP_JSON_MODE })
  planWrite(join(claudeDir, 'settings.json'), JSON.stringify(ma.settings, null, 2), plan)

  // Main agent channel access: written into the #915-resolved state dir for
  // known providers (install-scoped on a fresh target), legacy shared base for
  // anything else. B1: provider names validated by validateNames() first.
  const channelsBase = join(homedir(), '.claude', 'channels')
  const knownProviders = new Set(['telegram', 'slack', 'discord', 'googlechat', 'teams'])
  for (const [provider, access] of Object.entries(ma.channelsAccess ?? {})) {
    const provDir = knownProviders.has(provider)
      ? channelStateDir(provider as ChannelProviderType)
      : safeJoin(channelsBase, provider)
    planMkdir(provDir, plan)
    planWrite(join(provDir, 'access.json'), JSON.stringify(access, null, 2), plan)
  }
}

function boundaryRecordFor(name: string): BoundaryRecord | undefined {
  const store = readEngineBoundaryStore()
  if (!store.ok) throw new Error('engine boundary store is unreadable; not exporting agent boundaries from the agents\' own files')
  return Object.hasOwn(store.agents, name) ? store.agents[name] : undefined
}

function planAgentFiles(agent: AgentExport, plan: FilePlan, boundary: Map<string, BoundaryRecord | null>): void {
  // B1: names already validated by validateNames() before this is called
  const dir = safeJoin(AGENTS_BASE_DIR, agent.name)
  const claudeDir = safeJoin(dir, '.claude')
  planMkdir(claudeDir, plan)

  // CODEXCONFHATAR1212: the boundary keys never land in the file; the record goes to the store after the import.
  const split = importBoundary(agent.config && typeof agent.config === 'object' && !Array.isArray(agent.config) ? agent.config : {})
  boundary.set(agent.name, importedRecord(agent.name, dir, split.record))
  planWrite(join(dir, 'agent-config.json'), JSON.stringify(split.fileConfig, null, 2), plan)
  if (agent.claudeMd) planWrite(join(dir, 'CLAUDE.md'), agent.claudeMd, plan)
  if (agent.soulMd) planWrite(join(dir, 'SOUL.md'), agent.soulMd, plan)

  // .mcp.json: de-placeholder vault refs (path denormalization happens at fleet level)
  planWrite(join(dir, '.mcp.json'), JSON.stringify(deplaceholderMcp(agent.mcp), null, 2), plan, { mode: MCP_JSON_MODE })

  planWrite(join(claudeDir, 'settings.json'), JSON.stringify(agent.settings, null, 2), plan)

  for (const [provider, access] of Object.entries(agent.channelsAccess ?? {})) {
    const provDir = safeJoin(claudeDir, 'channels', provider)
    planMkdir(provDir, plan)
    planWrite(join(provDir, 'access.json'), JSON.stringify(access, null, 2), plan)
  }

  if (agent.avatar) {
    // B1: whitelist extension to prevent path traversal via malicious avatarExt
    const ext = /^(png|jpe?g|webp)$/i.test(String(agent.avatarExt || '')) ? String(agent.avatarExt) : 'png'
    planWrite(safeJoin(dir, `avatar.${ext}`), Buffer.from(agent.avatar, 'base64'), plan)
  }

  for (const skill of agent.agentSkills ?? []) {
    const skillDir = safeJoin(claudeDir, 'skills', skill.name)
    planMkdir(skillDir, plan)
    planWrite(join(skillDir, 'SKILL.md'), skill.skillMd, plan)
  }
}

function planVaultFiles(vault: VaultExport, plan: FilePlan): void {
  // vault.vaultKey is plaintext -- the caller already decrypted the whole JSON with the user password
  planWrite(join(STORE_DIR, '.vault-key'), vault.vaultKey, plan, { mode: 0o600 })
  planWrite(join(STORE_DIR, 'vault.json'), JSON.stringify({ entries: vault.entries }, null, 2), plan, { mode: 0o600 })
  planWrite(join(STORE_DIR, 'vault-bindings.json'), JSON.stringify({ bindings: vault.bindings }, null, 2), plan)
  // Channel .env (bot tokens) are intentionally NOT imported -- target must re-pair channels manually.
}

const EMPTY_DIFF: DiffReport = {
  dryRun: true,
  wouldCreate: { mainAgent: false, agents: [], globalSkills: 0, scheduledTasks: 0, memories: 0, kanbanCards: 0, kanbanComments: 0, labels: 0, dailyLogs: 0, ideaBox: 0, teamNotes: 0 },
  wouldOverwrite: { agents: [], mainAgent: false },
  wouldDrop: { kanbanComments: 0, kanbanCardEvents: 0 },
  warnings: [],
  errors: [],
}

export function importFleet(
  rawBody: string,
  options: { vaultPassword?: string; apply: boolean },
): DiffReport | ImportResult {
  // Auto-detect encrypted export: {"enc":1,"blob":"..."}
  // H2/M2: decrypt FIRST, before any file writes or DB commits (fail-fast on wrong password)
  let jsonBody: string
  try {
    const parsed = JSON.parse(rawBody)
    if (parsed && typeof parsed === 'object' && parsed.enc === ENCRYPTED_FLEET_VERSION && typeof parsed.blob === 'string') {
      // Encrypted fleet -- password required
      if (!options.vaultPassword) {
        return { ...EMPTY_DIFF, errors: ['A fájl titkosítva van -- add meg a vault jelszót az importhoz.'] }
      }
      if (options.vaultPassword.length < MIN_VAULT_PASSWORD_LEN) {
        return { ...EMPTY_DIFF, errors: [`A vault jelszó legalább ${MIN_VAULT_PASSWORD_LEN} karakter kell legyen.`] }
      }
      try {
        jsonBody = decryptWithPassword(parsed.blob, options.vaultPassword)
      } catch {
        return { ...EMPTY_DIFF, errors: ['Helytelen vault jelszó -- a titkosított fájl nem dekódolható.'] }
      }
    } else {
      // Plaintext fleet JSON
      jsonBody = rawBody
    }
  } catch (err: any) {
    return { ...EMPTY_DIFF, errors: [`Érvénytelen JSON: ${err.message}`] }
  }

  // Denormalize paths in the entire JSON before any processing
  const fleet = JSON.parse(denormalizePaths(jsonBody)) as FleetJson

  const schemaErrors = validateSchema(fleet)
  if (schemaErrors.length > 0) {
    return { ...EMPTY_DIFF, errors: schemaErrors }
  }

  // B1: validate all names before dry-run or apply
  const nameErrors = validateNames(fleet)
  if (nameErrors.length > 0) {
    return { ...EMPTY_DIFF, errors: nameErrors }
  }
  const modelErrors = validateModels(fleet)
  if (modelErrors.length > 0) {
    return { ...EMPTY_DIFF, errors: modelErrors }
  }

  if (!options.apply) {
    const report = buildDiffReport(fleet)
    // M1: vault present in export but no password at import -> warning (apply would skip vault)
    if (fleet.vault && !options.vaultPassword) {
      report.warnings.push('vault szekció jelen van, de nem adtál meg jelszót -- a vault-titkok kihagyásra kerülnek.')
    }
    return report
  }

  // -------------------------------------------------------------------------
  // Apply phase (IMPORTFILEROLLBACK1224). Every file is written before the commit, the last ones inside the
  // transaction, so an error leaves both the database and the files as they were. Not covered: a process killed
  // while it writes, because the old content is in memory only.
  // -------------------------------------------------------------------------
  const db = getDb()
  const undo = new FileUndo([VAULT_FILES])
  const globalSkillsDir = join(homedir(), '.claude', 'skills')
  const importedTaskBytes = new Map<string, ScheduledTaskWritten>()
  const applyWarnings: string[] = []
  // IMPORTDROPPED1217: counted at the two card-exists skips below, the rows really left out
  const dropped: DroppedKanbanRows = { kanbanComments: 0, kanbanCardEvents: 0 }

  try {
    const plan: FilePlan = []
    // 0. Main agent files (PROJECT_ROOT level -- main agent persona, settings, channel pairing)
    if (fleet.mainAgent) {
      planMainAgentFiles(fleet.mainAgent, plan)
    }

    // 1. Sub-agent files
    const boundary = new Map<string, BoundaryRecord | null>()
    for (const agent of fleet.agents ?? []) {
      planAgentFiles(agent, plan, boundary)
    }

    // 2. Global skills
    planMkdir(globalSkillsDir, plan)
    for (const skill of fleet.skills ?? []) {
      const skillDir = safeJoin(globalSkillsDir, skill.name)
      planMkdir(skillDir, plan)
      planWrite(join(skillDir, 'SKILL.md'), skill.skillMd, plan)
    }

    // 3. Scheduled tasks (all paused: enabled=false already set at export time)
    if (existsSync(SCHEDULED_TASKS_DIR) || fleet.scheduledTasks?.length) {
      planMkdir(SCHEDULED_TASKS_DIR, plan)
    }
    for (const task of fleet.scheduledTasks ?? []) {
      const dir = safeJoin(SCHEDULED_TASKS_DIR, task.dirName)
      planMkdir(dir, plan)
      if (task.skillMd) planWrite(join(dir, 'SKILL.md'), task.skillMd, plan)
      const configContent = JSON.stringify({ ...task.config, enabled: false }, null, 2)
      planWrite(join(dir, 'task-config.json'), configContent, plan)
      importedTaskBytes.set(task.dirName, { skill: task.skillMd || null, config: configContent })
    }

    // 4. Dashboard settings
    const s = fleet.dashboardSettings ?? {}
    if (s.autonomy && Object.keys(s.autonomy).length)
      planWrite(join(STORE_DIR, 'autonomy-config.json'), JSON.stringify(s.autonomy, null, 2), plan)
    if (s.autoRestart && Object.keys(s.autoRestart).length)
      planWrite(join(STORE_DIR, 'auto-restart.json'), JSON.stringify(s.autoRestart, null, 2), plan)
    if (s.agentsDesired && Object.keys(s.agentsDesired).length)
      planWrite(join(STORE_DIR, 'agents-desired.json'), JSON.stringify(s.agentsDesired, null, 2), plan)
    if (s.norbertPersonal && Object.keys(s.norbertPersonal).length)
      planWrite(join(STORE_DIR, 'norbert-personal.json'), JSON.stringify(s.norbertPersonal, null, 2), plan)

    // Written at the end of the transaction. The vault's content is plaintext here (decrypted at the top of importFleet).
    const lastPlan: FilePlan = []
    if (fleet.vault) planVaultFiles(fleet.vault, lastPlan)

    // Identity takeover: the source identity set goes into config-overrides.json so the
    // target install adopts the source persona (name, brand, owner) on next restart.
    // Preference: use identity object (full set) if present; fall back to agentId-only for
    // exports produced before the identity field was added.
    const { identity: takeover, sourceAgentId, warnings: identityWarnings } = planIdentityTakeover(fleet)
    applyWarnings.push(...identityWarnings)
    if (sourceAgentId) {
      const overridesPath = join(STORE_DIR, 'config-overrides.json')
      // JSONCLOBBER926B: a corrupt config-overrides.json is refused, not
      // replaced by the identity keys alone (it holds every dashboard setting).
      const overrides = readJsonObjectForWrite(overridesPath)
      // Only the identity keys (FLEETIMPORTENVKEY1021); an export without the
      // identity field gives MAIN_AGENT_ID alone.
      Object.assign(overrides, takeover)
      planWrite(overridesPath, JSON.stringify(overrides, null, 2), lastPlan)
    }
    if (boundary.size > 0 && !readEngineBoundaryStore().ok) {
      throw new Error(`engine boundary store is unreadable, not overwriting it: ${engineBoundaryPath()}`)
    }

    // The old state of every path, before the first write.
    for (const step of [...plan, ...lastPlan]) if ('path' in step) undo.remember(step.path)
    if (sourceAgentId) undo.remember(ENV_FILE_PATH)
    if (boundary.size > 0) undo.remember(engineBoundaryPath())
    for (const name of boundary.keys()) undo.remember(codexLaunchFilePath(name))

    runFilePlan(plan, undo)

    // FLEETIMPORTBIDI1203: read BEFORE any label is written, so the link rule matches the dry run's.
    const boardPlan = planImportedBoardText(fleet, (id) => !!db.prepare('SELECT 1 FROM labels WHERE id = ?').get(id))

    const cardPlan = planKanbanCards(fleet, (id) => !!db.prepare('SELECT 1 FROM kanban_cards WHERE id = ?').get(id))

    const boardWarning = boardTextWarning(boardPlan.counts, cardPlan.parentMissing.length + cardPlan.parentCycle.length)
    if (boardWarning) applyWarnings.push(boardWarning)
    // KANBANTEXTBIDI1203 (Samu, on #3292): which cards lost their wait reason, for the log only; never the text
    if (boardPlan.droppedReasonCardIds.length > 0) {
      logger.warn({ cardIds: boardPlan.droppedReasonCardIds }, 'Fleet import: wait reasons dropped (not valid after cleaning)')
    }

    // 5. DB -- single transaction
    const importTx = db.transaction(() => {
      // labels first (FK dep for kanban_card_labels)
      // M3: skip rows with missing required fields to avoid SQLite constraint errors -> 500
      for (const label of fleet.kanban?.labels ?? []) {
        const l = label as any
        if (!l.id || !l.name) { logger.warn({ id: l.id }, 'Fleet import: skipping label with missing required fields'); continue }
        if (boardPlan.skippedLabelIds.has(String(l.id))) { logger.warn({ id: l.id }, 'Fleet import: skipping label whose name is only control or bidi characters'); continue }
        // the colour reaches CSS backgrounds on the dashboard: hex is kept as
        // written, a colour name / numeric rgb() / hsl() becomes hex, a bare
        // var(--token) is kept, anything else is replaced with the default
        const imported = importedLabelColor(l.color)
        if (imported.replaced) logger.warn({ id: l.id }, 'Fleet import: label colour is not a colour, replaced with the default')
        db.prepare('INSERT OR IGNORE INTO labels (id, name, color, created_at) VALUES (?, ?, ?, ?)')
          .run(l.id, boardPlan.labelNames.get(String(l.id)) ?? l.name, imported.color, l.created_at)
      }

      for (const card of fleet.kanban?.cards ?? []) {
        if (!importableKanbanCard(card)) logger.warn({ id: (card as any).id }, 'Fleet import: skipping kanban card with a missing or unknown required field')
      }
      if (cardPlan.parentMissing.length > 0) {
        logger.warn({ cardIds: cardPlan.parentMissing }, 'Fleet import: kanban cards written without their parent, it is not on this host')
      }
      if (cardPlan.parentCycle.length > 0) {
        logger.warn({ cardIds: cardPlan.parentCycle }, 'Fleet import: kanban cards written without their parent, the parents form a cycle')
      }
      for (const { card: c, parentId } of cardPlan.cards) {
        const writeCard = (assignee: string | null) => db.prepare(
          `INSERT OR IGNORE INTO kanban_cards
           (id, title, description, test_steps, status, assignee, priority, project, work_kind,
            due_date, start_date, sort_order, created_at, updated_at, archived_at, parent_id, dispatched_at,
            claimed_by, claimed_at, claim_expires_at, version, done_evidence,
            wait_kind, wait_note, wait_until)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(c.id, ...(() => {
          // KANBANTEXTBIDI1203: the cleaned text, when the plan had to clean it
          const t = boardPlan.cardText.get(String(c.id))
          return t ? [t.title, t.description, t.test_steps] : [c.title, c.description ?? null, c.test_steps ?? null]
        })(), c.status, assignee,
          c.priority, c.project ?? null, c.work_kind ?? null, c.due_date ?? null, c.start_date ?? null, c.sort_order,
          c.created_at, c.updated_at, c.archived_at ?? null, parentId, c.dispatched_at ?? null,
          // The claim lock rides along: a card someone was working on stays
          // held on the new host until the holder releases it or its TTL ends,
          // so a host move cannot hand the same card to a second agent.
          c.claimed_by ?? null, c.claimed_at ?? null, c.claim_expires_at ?? null,
          // The row version rides along too, so a copy read before the move is still
          // checked against the same number after it. An export from an install
          // without the column has none: the NOT NULL column starts at 0.
          Number.isSafeInteger(c.version) && c.version >= 0 ? c.version : 0,
          c.done_evidence ?? null,
          // Why a waiting card waits: the export is SELECT *, so without these the reason is dropped on the new host.
          // FLEETIMPORTBIDI1203: cleaned and validated like the routes do (planImportedBoardText).
          ...(() => { const w = boardPlan.waitReasons.get(String(c.id)); return [w?.kind ?? null, w?.note ?? null, w?.until ?? null] })())
        // A card this host's role table refuses goes in without its owner, and says so: one card must not roll back the restore.
        try {
          withRoleRefusal(db, () => c, () => writeCard(c.assignee ?? null))
        } catch (err) {
          if (!(err instanceof KanbanRoleError)) throw err
          writeCard(null)
          db.prepare('INSERT INTO kanban_comments (card_id, author, content, created_at, automated) VALUES (?, ?, ?, ?, 1)')
            .run(c.id, 'system', ownerlessNote(c.assignee, err.message), Math.floor(Date.now() / 1000))
        }
      }

      // kanban comments (idempotent: card_id + content)
      for (const comment of fleet.kanban?.comments ?? []) {
        const c = comment as any
        // KANBANTEXTBIDI1203: cleaned the multi-line way; one left empty is skipped like an empty one
        const content = boardPlan.cleanComment(c.content)
        if (!c.card_id || !content) continue
        // KANBANCARDEXISTS3211: the card-exists trigger on kanban_comments aborts
        // an INSERT whose card is not here, and the whole import is one
        // transaction -- one such row would roll the entire restore back. A
        // card skipped above (missing required fields) leaves exactly that
        // shape behind, so its comments are skipped visibly, like the card
        // itself, not fatally.
        if (!db.prepare('SELECT 1 FROM kanban_cards WHERE id = ?').get(c.card_id)) {
          logger.warn({ id: c.card_id }, 'Fleet import: skipping kanban comment whose card is not on this host')
          dropped.kanbanComments++
          continue
        }
        if (!db.prepare('SELECT 1 FROM kanban_comments WHERE card_id = ? AND content = ?').get(c.card_id, content)) {
          db.prepare('INSERT INTO kanban_comments (card_id, author, content, created_at) VALUES (?, ?, ?, ?)')
            .run(c.card_id, c.author, content, c.created_at)
        }
      }

      // kanban card events -- idempotent on (card_id, created_at, to_status)
      for (const ev of fleet.kanban?.cardEvents ?? []) {
        const e = ev as any
        if (!e.card_id || !e.to_status) continue
        // KANBANCARDEXISTS3211: same skip as the comments above. deleteKanbanCard
        // keeps a deleted card's event rows (the audit trail outlives its card),
        // so an honest export can carry events for cards this host never had.
        if (!db.prepare('SELECT 1 FROM kanban_cards WHERE id = ?').get(e.card_id)) {
          logger.warn({ id: e.card_id }, 'Fleet import: skipping kanban card event whose card is not on this host')
          dropped.kanbanCardEvents++
          continue
        }
        if (!db.prepare('SELECT 1 FROM kanban_card_events WHERE card_id = ? AND created_at = ? AND to_status = ?')
          .get(e.card_id, e.created_at, e.to_status)) {
          db.prepare('INSERT INTO kanban_card_events (card_id, from_status, to_status, actor, created_at) VALUES (?, ?, ?, ?, ?)')
            .run(e.card_id, e.from_status ?? null, e.to_status, e.actor, e.created_at)
        }
      }

      for (const cl of fleet.kanban?.cardLabels ?? []) {
        const c = cl as any
        if (!c.card_id || !c.label_id) continue
        if (!boardPlan.keepCardLabel(c.label_id)) continue
        db.prepare('INSERT OR IGNORE INTO kanban_card_labels (card_id, label_id, created_at) VALUES (?, ?, ?)')
          .run(c.card_id, c.label_id, c.created_at)
      }

      // memories -- idempotent on (agent_id, content); covers ALL agent_ids
      // agent_id-k pontosan a forrásból kerülnek át (a cél átveszi a forrás főagent identitását)
      const now = Math.floor(Date.now() / 1000)
      for (const mem of fleet.memories ?? []) {
        if (!db.prepare('SELECT 1 FROM memories WHERE agent_id = ? AND content = ?').get(mem.agent_id, mem.content)) {
          db.prepare(
            `INSERT INTO memories
             (chat_id, topic_key, content, sector, salience, created_at, accessed_at,
              agent_id, category, auto_generated, keywords)
             VALUES ('', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(mem.content, mem.sector, mem.salience, mem.created_at, mem.accessed_at ?? now,
            mem.agent_id, mem.category, mem.auto_generated ?? 0, mem.keywords ?? null)
        }
      }

      // daily logs -- idempotent on (agent_id, date, content); multiple rows per date are preserved
      for (const log of fleet.dailyLogs ?? []) {
        if (!db.prepare('SELECT 1 FROM daily_logs WHERE agent_id = ? AND date = ? AND content = ?').get(log.agent_id, log.date, log.content)) {
          db.prepare('INSERT INTO daily_logs (agent_id, date, content, created_at) VALUES (?, ?, ?, ?)')
            .run(log.agent_id, log.date, log.content, log.created_at)
        }
      }

      // idea_box -- idempotent on id
      for (const idea of fleet.ideaBox?.ideas ?? []) {
        const i = idea as any
        db.prepare(
          `INSERT OR IGNORE INTO idea_box
           (id, title, description, category, status, source, kanban_id, impact, effort, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(i.id, i.title, i.description ?? null, i.category, i.status, i.source ?? '',
          i.kanban_id ?? null, i.impact ?? null, i.effort ?? null, i.created_at, i.updated_at)
      }

      // idea_comments -- M5: idempotent on (idea_id, created_at, content)
      for (const comment of fleet.ideaBox?.comments ?? []) {
        const c = comment as any
        if (!db.prepare('SELECT 1 FROM idea_comments WHERE idea_id = ? AND created_at = ? AND content = ?')
          .get(c.idea_id, c.created_at, c.content)) {
          db.prepare('INSERT INTO idea_comments (idea_id, author, content, created_at) VALUES (?, ?, ?, ?)')
            .run(c.idea_id, c.author, c.content, c.created_at)
        }
      }

      // idea_status_log -- M5: idempotent on (idea_id, created_at, to_status)
      for (const log of fleet.ideaBox?.statusLog ?? []) {
        const l = log as any
        if (!db.prepare('SELECT 1 FROM idea_status_log WHERE idea_id = ? AND created_at = ? AND to_status = ?')
          .get(l.idea_id, l.created_at, l.to_status)) {
          db.prepare(
            'INSERT INTO idea_status_log (idea_id, from_status, to_status, actor, note, created_at) VALUES (?, ?, ?, ?, ?, ?)'
          ).run(l.idea_id, l.from_status ?? null, l.to_status, l.actor, l.note ?? null, l.created_at)
        }
      }

      // team_notes -- idempotent on id; deleted rows come along so the 7-day
      // deletion history (who, when, why) survives the move too.
      for (const note of fleet.teamNotes ?? []) {
        const n = note as any
        if (!n.id || !n.assignee || !n.content || n.created_at == null || !n.created_by) {
          logger.warn({ id: n.id }, 'Fleet import: skipping team note with missing required fields'); continue
        }
        db.prepare(
          `INSERT OR IGNORE INTO team_notes
           (id, assignee, content, due_date, created_at, created_by, deleted_at, deleted_by, delete_reason)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(n.id, n.assignee, n.content, n.due_date ?? null, n.created_at, n.created_by,
          n.deleted_at ?? null, n.deleted_by ?? null, n.delete_reason ?? null)
      }

      // FTS rebuild after all memory inserts
      db.prepare("INSERT INTO memories_fts(memories_fts) VALUES('rebuild')").run()

      // 6. The last files, before the commit: an error here, or in the commit itself, rolls the rows back too.
      runFilePlan(lastPlan, undo)
      if (sourceAgentId) {
        // Mirror the identity into .env as well. The dashboard reads identity via
        // cfg() (config-overrides.json > .env), but shell-side launchers -- above
        // all scripts/channels.sh -- read MAIN_AGENT_ID / CHANNEL_PROVIDER
        // DIRECTLY from .env. Without this the main agent would launch under the
        // pre-import identity (`${old-id}-channels`) while the dashboard looks for
        // `${new-id}-channels` and reports the main agent as down.
        undo.touch(ENV_FILE_PATH)
        updateEnvFile(takeover)

        applyWarnings.push(
          `Fő-agent identitás átvéve: ${sourceAgentId}. Újraindítás kell hogy a dashboard ${sourceAgentId}-ként induljon.`
        )
      }

      // CODEXCONFHATAR1212: the imported agents' boundary records, once every file is written. A record that waits for
      // the owner is named in the answer: such an agent does not start until the owner confirms it.
      const boundaryPending: string[] = []
      if (boundary.size > 0) undo.touch(engineBoundaryPath())
      for (const [name, record] of boundary) {
        writeEngineBoundaryRecord(name, record)
        if (record?.pending?.length) boundaryPending.push(name)
        // After the record: until then the launch file is what makes the agent wait for the owner. An overrides agent's
        // next start writes a new one.
        undo.touch(codexLaunchFilePath(name))
        removeCodexLaunchFile(name)
      }
      if (boundaryPending.length) {
        applyWarnings.push(`Engine boundary waits for the owner's confirmation: ${boundaryPending.join(', ')}`)
        logger.warn({ agents: boundaryPending }, 'Fleet import: engine boundary waits for the owner')
      }
    })

    importTx()
  } catch (err: any) {
    // better-sqlite3 has rolled the rows back by now (a failed commit too); the files follow.
    const outcome = undo.restore()
    logger.error({ err: err.message, notRestored: outcome.failed, ownerLost: outcome.ownerLost }, 'Fleet import failed, files put back')
    throw new Error(`${err.message} -- ${undoOutcome(outcome)}`, { cause: err })
  }

  // Committed: from here on nothing may put a file back, the old files would stand beside the new rows. A step that
  // fails is a warning in the answer, not a failed import.
  const afterCommit = (warning: string, step: () => void): void => {
    try {
      step()
    } catch (err) {
      logger.warn({ err }, `Fleet import done, but a later step failed: ${warning}`)
      applyWarnings.push(warning)
    }
  }

  // M3: fire-and-forget re-embed imported memories (embedding was stripped at export)
  afterCommit('Az importált emlékek beágyazása nem indult el.', () => {
    backfillEmbeddings().catch(err => logger.warn({ err: err?.message }, 'Fleet import: embedding backfill failed'))
  })

  // The role table knows only the agents that stood here at its last load (SZEREPTABLAKOD1226): an imported one the
  // owner's file does not list gets its row now, not at the next load.
  afterCommit('A szereptábla az importált ügynököket csak a következő betöltéskor ismeri meg.', () => {
    addUnlistedAgents(getDb(), (fleet.agents ?? []).map((a) => a.name))
  })

  // Scheduled-task registry: the imported tasks were written by the server from an
  // operator-authorized API import (and arrive paused, enabled=false), so they
  // are registered like any other API write; otherwise the operator could not
  // even toggle them on (the toggle route refuses unregistered files). Only the
  // bytes the import WROTE are registered: an existing target dir can hold
  // leftover files (a SKILL.md the import did not ship, a preCheck script), and
  // those must not become trusted as "api:fleet-import". Such a task is left
  // unregistered (the runner skips it) for the operator to review.
  for (const task of fleet.scheduledTasks ?? []) {
    const written = importedTaskBytes.get(task.dirName)
    afterCommit(`Az ütemezés nincs nyilvántartásba véve, ezért nem fut: ${task.dirName}.`, () => {
      if (!written || !registerScheduledTask(task.dirName, 'api:fleet-import', written, { noUnwrittenPreCheck: true, noUnwrittenDirFiles: true })) {
        logger.warn({ task: task.dirName }, 'Fleet import: scheduled task not registered (its dir holds files the import did not write); review it, then register')
      }
    })
  }

  logger.info({ agents: (fleet.agents ?? []).map(a => a.name) }, 'Fleet import completed')

  return {
    ok: true,
    imported: {
      mainAgent: !!fleet.mainAgent,
      agents: (fleet.agents ?? []).map(a => a.name),
      globalSkills: (fleet.skills ?? []).length,
      scheduledTasks: (fleet.scheduledTasks ?? []).length,
      memories: (fleet.memories ?? []).length,
      kanbanCards: (fleet.kanban?.cards ?? []).length,
      labels: (fleet.kanban?.labels ?? []).length,
      dailyLogs: (fleet.dailyLogs ?? []).length,
      ideaBox: (fleet.ideaBox?.ideas ?? []).length,
      teamNotes: (fleet.teamNotes ?? []).length,
    },
    dropped,
    ...(applyWarnings.length > 0 ? { warnings: applyWarnings } : {}),
  }
}
