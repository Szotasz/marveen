// "Kulcs hozzáadása az ügynökömnek": a colleague puts a key into the vault for the ONE sub-agent their
// board-access person names (people.<id>.vaultAgent), from the colleague login (docs/board-access.md,
// "Colleague login" -> "Vault keys for the colleague's agent").
//
// Write only. A colleague can add a key and replace a key they added themselves; nothing reads a value
// back: the answers carry metadata only (name, agent, times, length).
// Every other vault entry -- the owner's, another colleague's -- is out of reach: an id that exists in the
// vault but is not recorded here as this colleague's own is refused, never overwritten.
//
// Ownership lives in store/colleague-vault-keys.json (not a secret: no value in it). On a NEW key the reader
// allowlist (store/vault-acl.json) gets [<agent>, <main agent>]; a replaced key keeps whatever list the owner
// has set since. The owner changes who may read it the usual way (the ACL file).
//
// Only with per-agent tokens (Revizor 6638 S1): the shared dashboard token reads any vault id (owner lane), so a
// colleague key is confined to its agent only when agents read with their OWN token (AGENT_TOKENS on, and the
// agent has agents/<name>/.dashboard-token). Until then the feature is off for that agent (409 agent-tokens-off)
// and the page says so, rather than promising a confinement that does not hold.
//
// Failure is closed: an ownership file or an ACL file that exists but cannot be read refuses the write, so a
// broken file is never overwritten with a fresh one that forgets the owner's entries.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { STORE_DIR } from '../config.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { VAULT_ACL_PATH, isAgentReadableDecodedVaultId, isDesktopSecretId, isWebLoginSecretId } from './vault-acl.js'

export const COLLEAGUE_VAULT_PATH = join(STORE_DIR, 'colleague-vault-keys.json')

/** What the colleague types as the key's name: env-var-like, short. */
export const COLLEAGUE_KEY_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
export const COLLEAGUE_KEY_VALUE_MAX = 8192
/** At most this many own keys per colleague (Dani 6166015296 #2): a colleague login cannot grow vault.json and vault-acl.json without bound. */
export const COLLEAGUE_KEYS_MAX = 50

export interface ColleagueVaultRecord {
  username: string
  person: string
  agent: string
  name: string
  createdAt: string
  updatedAt: string
  length: number
  /** The vault entry's own createdAt / updatedAt right after this route wrote it. A replace trusts the row only while
   * the vault entry still carries both (Dani 6166015296 #1): a delete and re-create changes createdAt, an owner edit
   * changes updatedAt. Empty on a row from before this field existed: such a row is never trusted for a replace. */
  vaultCreatedAt: string
  vaultUpdatedAt: string
}

export type ColleagueVaultFile = Record<string, ColleagueVaultRecord>

export interface ColleagueKeyView {
  id: string
  name: string
  agent: string
  createdAt: string
  updatedAt: string
  length: number
}

export class ColleagueVaultError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message) }
}

/** The vault id a colleague key gets: the agent's name, a dot, the key name. */
export function colleagueSecretId(agent: string, name: string): string {
  return `${agent}.${name}`
}

/** Strict read: missing = empty; present but unreadable = throws (the caller refuses the write). */
export function readColleagueVault(path = COLLEAGUE_VAULT_PATH): ColleagueVaultFile {
  if (!existsSync(path)) return Object.create(null)
  let raw: unknown
  try { raw = JSON.parse(readFileSync(path, 'utf-8')) } catch {
    throw new ColleagueVaultError(503, 'ownership-unreadable', 'the colleague key list cannot be read; the owner has to fix it')
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ColleagueVaultError(503, 'ownership-unreadable', 'the colleague key list cannot be read; the owner has to fix it')
  }
  const out: ColleagueVaultFile = Object.create(null)
  for (const [id, r] of Object.entries(raw as Record<string, unknown>)) {
    if (!r || typeof r !== 'object') continue
    const x = r as Partial<ColleagueVaultRecord>
    if (typeof x.username !== 'string' || typeof x.agent !== 'string' || typeof x.name !== 'string') continue
    out[id] = {
      username: x.username, person: typeof x.person === 'string' ? x.person : '', agent: x.agent, name: x.name,
      createdAt: typeof x.createdAt === 'string' ? x.createdAt : '', updatedAt: typeof x.updatedAt === 'string' ? x.updatedAt : '',
      length: typeof x.length === 'number' ? x.length : 0,
      vaultCreatedAt: typeof x.vaultCreatedAt === 'string' ? x.vaultCreatedAt : '',
      vaultUpdatedAt: typeof x.vaultUpdatedAt === 'string' ? x.vaultUpdatedAt : '',
    }
  }
  return out
}

/** Strict ACL read for a write: missing = empty; present but not a JSON object = throws. */
function readAclForWrite(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {}
  let raw: unknown
  try { raw = JSON.parse(readFileSync(path, 'utf-8')) } catch {
    throw new ColleagueVaultError(503, 'acl-unreadable', 'the vault reader list cannot be read; the owner has to fix it')
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ColleagueVaultError(503, 'acl-unreadable', 'the vault reader list cannot be read; the owner has to fix it')
  }
  return raw as Record<string, unknown>
}

/** The colleague's OWN keys, metadata only. */
export function listOwnKeys(username: string, path = COLLEAGUE_VAULT_PATH): ColleagueKeyView[] {
  const file = readColleagueVault(path)
  return Object.entries(file)
    .filter(([, r]) => r.username === username)
    .map(([id, r]) => ({ id, name: r.name, agent: r.agent, createdAt: r.createdAt, updatedAt: r.updatedAt, length: r.length }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

export interface VaultEntryTimes { createdAt: string; updatedAt: string }

export interface SaveDeps {
  /** Every vault entry (any owner): id -> its createdAt / updatedAt (listSecrets; never a value). */
  vaultEntries: () => Map<string, VaultEntryTimes>
  /** Writes the value; never logged. */
  setSecret: (id: string, label: string, value: string) => void
  /** Agents that exist on this install. */
  agentExists: (agent: string) => boolean
  /** Per-agent tokens are on and this agent has its own token (colleagueVaultReady). */
  agentReady: (agent: string) => boolean
  mainAgent: string
  ownershipPath?: string
  aclPath?: string
  now?: () => Date
}

export interface SaveInput {
  username: string
  person: string
  agent: string | null
  name: unknown
  value: unknown
}

/** Adds or replaces the colleague's own key. Returns the metadata view; the value never leaves. */
export function saveColleagueKey(input: SaveInput, deps: SaveDeps): { key: ColleagueKeyView; created: boolean } {
  const ownershipPath = deps.ownershipPath ?? COLLEAGUE_VAULT_PATH
  const aclPath = deps.aclPath ?? VAULT_ACL_PATH
  if (!input.agent) throw new ColleagueVaultError(403, 'no-agent', 'no agent is assigned to this person')
  if (!deps.agentExists(input.agent)) throw new ColleagueVaultError(409, 'agent-missing', 'the assigned agent does not exist on this install')
  if (!deps.agentReady(input.agent)) {
    throw new ColleagueVaultError(409, 'agent-tokens-off', 'key upload is not switched on for this agent yet (per-agent tokens)')
  }
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!COLLEAGUE_KEY_NAME_RE.test(name)) {
    throw new ColleagueVaultError(400, 'bad-name', 'name: letters, digits, _ . - (at most 64, starts with a letter or digit)')
  }
  const value = typeof input.value === 'string' ? input.value : ''
  if (!value.trim()) throw new ColleagueVaultError(400, 'empty-value', 'the key is empty')
  if (value.length > COLLEAGUE_KEY_VALUE_MAX) throw new ColleagueVaultError(400, 'too-long', `the key is longer than ${COLLEAGUE_KEY_VALUE_MAX} characters`)

  const id = colleagueSecretId(input.agent, name)
  // The same floor the agent read path uses: an id an agent could never read is never created here.
  if (!isAgentReadableDecodedVaultId(id) || isWebLoginSecretId(id) || isDesktopSecretId(id)) {
    throw new ColleagueVaultError(400, 'bad-name', 'this name cannot be used for an agent key')
  }

  // Read both policy files strictly BEFORE writing anything.
  const own = readColleagueVault(ownershipPath)
  const acl = readAclForWrite(aclPath)

  let prior = Object.prototype.hasOwnProperty.call(own, id) ? own[id] : undefined
  if (prior && prior.username !== input.username) {
    throw new ColleagueVaultError(409, 'not-yours', 'a key with this name was added by someone else')
  }
  const entries = deps.vaultEntries()
  const current = entries.get(id)
  if (prior && !current) {
    // The owner deleted the colleague's key: the row is stale. A save is a NEW key again (the row is rewritten below).
    delete own[id]
    prior = undefined
  }
  if (prior && current && !(prior.vaultCreatedAt && prior.vaultCreatedAt === current.createdAt && prior.vaultUpdatedAt === current.updatedAt)) {
    // Dani 6166015296 #1: the vault entry is no longer the one this route wrote (deleted and re-created by the owner, or
    // edited by the owner): the owner's secret is never overwritten. The stale row goes, so the colleague's list is true.
    delete own[id]
    atomicWriteFileSync(ownershipPath, JSON.stringify(own, null, 2) + '\n', { mode: 0o600 })
    throw new ColleagueVaultError(409, 'exists', 'a key with this name already exists; choose another name')
  }
  if (!prior && current) {
    // Exists in the vault but is not this colleague's: the owner's (or an older) entry. Never overwritten.
    throw new ColleagueVaultError(409, 'exists', 'a key with this name already exists; choose another name')
  }
  // Szotasz delta review (be844507): only rows whose vault entry still exists count. A row stays after the owner
  // deletes the entry, so counting every row would lock the colleague out with an empty vault.
  if (!prior && Object.entries(own).filter(([k, r]) => r.username === input.username && entries.has(k)).length >= COLLEAGUE_KEYS_MAX) {
    throw new ColleagueVaultError(409, 'too-many', `at most ${COLLEAGUE_KEYS_MAX} own keys`)
  }

  // Szotasz 6166077427 #1: the reader list of a NEW id is written BEFORE the value. If the vault write then fails, an
  // entry for an id that does not exist is harmless; a key is never saved without readers. A key the colleague owns but
  // that has no ACL entry (the owner removed it) keeps it that way: a replace never touches the owner's list.
  if (!prior && !Object.prototype.hasOwnProperty.call(acl, id)) {
    acl[id] = [...new Set([input.agent, deps.mainAgent])]
    atomicWriteFileSync(aclPath, JSON.stringify(acl, null, 2) + '\n')
  }

  const now = (deps.now ?? (() => new Date()))().toISOString()
  deps.setSecret(id, `${name} (${input.username}, ${input.agent})`, value)
  // The entry's own times, read back after the write: the next replace checks them (Dani #1). If the ownership write
  // below fails, the retry finds the entry without a matching row and answers 409 exists: the safe direction.
  const written = deps.vaultEntries().get(id)

  const record: ColleagueVaultRecord = {
    username: input.username, person: input.person, agent: input.agent, name,
    createdAt: prior?.createdAt || now, updatedAt: now,
    length: value.length,
    vaultCreatedAt: written?.createdAt ?? '', vaultUpdatedAt: written?.updatedAt ?? '',
  }
  own[id] = record
  atomicWriteFileSync(ownershipPath, JSON.stringify(own, null, 2) + '\n', { mode: 0o600 })

  return {
    key: { id, name, agent: input.agent, createdAt: record.createdAt, updatedAt: record.updatedAt, length: record.length },
    created: !prior,
  }
}

/**
 * Whether a colleague may add keys for this agent: per-agent tokens are on (AGENT_TOKENS) and the agent's own
 * token is one the auth gate would accept. `agentTokens` is the token loader's map (loadAgentTokens), so the rule
 * is the same one: a link, an empty or malformed file, a copy of the main token (also as a hard link) and a value
 * another agent also holds are not ready. Only the map's keys are read here, never a token.
 */
export function colleagueVaultReady(agent: string | null, deps: { agentTokensOn: () => boolean; agentTokens: () => ReadonlyMap<string, string>; agentVaultMode?: () => string }): boolean {
  if (!agent || !deps.agentTokensOn()) return false
  // Dani 6166015296 #3: the [<agent>, <main agent>] confinement holds only while own-token reads are enforced; in the
  // 'audit' observation mode any agent with its own token could read a colleague key, so the feature is off.
  if (deps.agentVaultMode && deps.agentVaultMode() !== 'enforce') return false
  return deps.agentTokens().has(agent)
}
