// The setting_change proposal about which vault secrets ONE agent may read with its own token (key VAULT_ACL, the list
// store/vault-acl.json), approved on the owner's Gromzo app. The requester gives the agent and the whole new list of
// names; what the agent has now is read by the server, at the filing and again at the approval, and the list is written
// only when that is still what the owner was shown. Names only: no value is read here. No other agent's reading changes.
import { existsSync, readFileSync } from 'node:fs'
import { HEARTBEAT_AGENT_ID, MAIN_AGENT_ID } from '../config.js'
import { listAgentNames } from './agent-config.js'
import { canonicalJson } from './agent-create-spec.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { isRequesterName } from './permission-change-spec.js'
import { listSecrets } from './vault.js'
import { VAULT_ACL_PATH, isAgentReadableDecodedVaultId } from './vault-acl.js'

export const VAULT_READERS_KEY = 'VAULT_ACL'

/** had: what the agent may read now; secrets: what it may read after. Both sorted, without a repeat. */
export interface VaultReadersSpec { key: typeof VAULT_READERS_KEY; agent: string; had: string[]; secrets: string[]; requested_by: string }

const FIELDS = 'agent,had,key,requested_by,secrets'
const MAX_SECRETS = 100
/** A name that cannot be taken for a sentence of the card. */
const SECRET_RX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const sorted = (names: Iterable<string>): string[] => [...new Set(names)].sort()
const isSecretList = (v: unknown): v is string[] =>
  Array.isArray(v) && v.length <= MAX_SECRETS && v.every((s) => typeof s === 'string' && SECRET_RX.test(s)) && canonicalJson(sorted(v)) === canonicalJson(v)

/** The first problem of a spec's content; null when it may be filed or applied. */
export function vaultReadersProblem(s: Record<string, unknown>): string | null {
  if (Object.keys(s).sort().join(',') !== FIELDS) return `spec must have exactly ${FIELDS}`
  if (!isRequesterName(s.agent)) return 'agent must be one agent name'
  if (!isRequesterName(s.requested_by)) return 'requested_by must be an agent name'
  if (!isSecretList(s.had) || !isSecretList(s.secrets)) return `had and secrets must be sorted lists of at most ${MAX_SECRETS} plain secret names`
  return null
}

/** The list as it stands in the file; null when the file is there and is not a list of names. */
function readList(): Map<string, string[]> | null {
  if (!existsSync(VAULT_ACL_PATH)) return new Map()
  let raw: unknown
  try { raw = JSON.parse(readFileSync(VAULT_ACL_PATH, 'utf-8')) } catch { return null }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const rows = Object.entries(raw as Record<string, unknown>)
  return rows.every(([, agents]) => Array.isArray(agents) && agents.every((a) => typeof a === 'string')) ? new Map(rows as Array<[string, string[]]>) : null
}

/** The reader (vault-acl.ts readVaultAcl) trims the names, so they are compared trimmed here too. */
const lists = (agents: string[], agent: string): boolean => agents.some((a) => a.trim() === agent)
const readableBy = (list: Map<string, string[]>, agent: string): string[] => sorted([...list].filter(([, agents]) => lists(agents, agent)).map(([id]) => id))

export type VaultReadersPlan = { ok: true; spec: VaultReadersSpec } | { ok: false; code: string; message: string }

/** What a new list for an agent means now. */
export function planVaultReaders(agentName: string, wanted: string[], requestedBy: string): VaultReadersPlan {
  const no = (code: string, message: string): VaultReadersPlan => ({ ok: false, code, message })
  const agent = listAgentNames().find((n) => n.toLowerCase() === agentName.trim().toLowerCase())
  if (!agent) return no('unknown_agent', 'There is no such agent.')
  if (agent === MAIN_AGENT_ID || agent === HEARTBEAT_AGENT_ID) return no('agent_refused', `${agent} runs on the shared token, which this list does not hold.`)
  const list = readList()
  if (!list) return no('list_unreadable', 'store/vault-acl.json is not a list of names; nothing is written over it until it is fixed.')
  const secrets = sorted(wanted)
  const known = new Set(listSecrets().map((s) => s.id))
  const missing = secrets.filter((id) => !known.has(id))
  if (missing.length > 0) return no('unknown_secret', `Not in the vault: ${missing.join(', ')}`)
  const never = secrets.filter((id) => !isAgentReadableDecodedVaultId(id))
  if (never.length > 0) return no('secret_refused', `No agent may read these: ${never.join(', ')}`)
  const had = readableBy(list, agent)
  if (canonicalJson(had) === canonicalJson(secrets)) return no('no_change', `${agent} may read exactly these already.`)
  return { ok: true, spec: { key: VAULT_READERS_KEY, agent, had, secrets, requested_by: requestedBy } }
}

/** The plan worked out again at the approval, only when it is still what the owner was shown. */
export function replanVaultReaders(s: VaultReadersSpec): { ok: true } | { ok: false; code: string } {
  const plan = planVaultReaders(s.agent, s.secrets, s.requested_by)
  if (!plan.ok) return { ok: false, code: plan.code }
  return canonicalJson(plan.spec) === canonicalJson(s) ? { ok: true } : { ok: false, code: 'changed_since_filing' }
}

/** Writes an approved list; the file before it is kept next to it as vault-acl.json.bak. Throws when nothing was written. */
export function applyVaultReaders(s: VaultReadersSpec): void {
  const list = readList()
  if (!list) throw new Error('store/vault-acl.json is not a list of names')
  const wanted = new Set(s.secrets)
  for (const [id, agents] of list) {
    if (wanted.has(id) || !lists(agents, s.agent)) continue
    list.set(id, agents.filter((a) => a.trim() !== s.agent))
  }
  for (const id of s.secrets) {
    const agents = list.get(id) ?? []
    if (!lists(agents, s.agent)) list.set(id, [...agents, s.agent])
  }
  if (existsSync(VAULT_ACL_PATH)) atomicWriteFileSync(`${VAULT_ACL_PATH}.bak`, readFileSync(VAULT_ACL_PATH))
  atomicWriteFileSync(VAULT_ACL_PATH, JSON.stringify(Object.fromEntries(list), null, 2) + '\n')
}

/** Whether the agent may read exactly what was approved (the start-up sweep, after an interrupted run). */
export function isVaultReadersDone(s: VaultReadersSpec): boolean {
  const list = readList()
  return list !== null && canonicalJson(readableBy(list, s.agent)) === canonicalJson(s.secrets)
}

/** The change log's two values. */
export function vaultReadersLog(s: VaultReadersSpec): { from: string; to: string } {
  const line = (names: string[]): string => `${s.agent}: ${names.join(', ') || 'none'}`
  return { from: line(s.had), to: line(s.secrets) }
}

// ---------------------------------------------------------------------------
// The owner's texts
// ---------------------------------------------------------------------------

export function vaultReadersTitle(lang: 'hu' | 'en'): string {
  return lang === 'hu' ? 'Titkok, amelyeket egy ügynök olvashat' : 'Secrets an agent may read'
}

export function renderVaultReaders(s: VaultReadersSpec, hash: string, hu: boolean): string {
  const a = s.agent
  const n = s.secrets.length
  const part = (label: string, names: string[]): string[] => names.length > 0 ? [`${label} (${names.length}): ${names.join(', ')}`] : []
  const added = s.secrets.filter((id) => !s.had.includes(id))
  const removed = s.had.filter((id) => !s.secrets.includes(id))
  const kept = s.secrets.filter((id) => s.had.includes(id))
  return [
    ...(hu
      ? [
          `Titkok a széfből egy ügynöknek: ${a}`,
          `Kérte: ${s.requested_by} (nem ellenőrzött: a kérő nevét semmi nem igazolja).`,
          n > 0 ? `Ha jóváhagyod: ${a} a saját kulcsával ezt a ${n} titkot olvashatja a széfből, mást nem.` : `Ha jóváhagyod: ${a} a saját kulcsával egyetlen titkot sem olvashat a széfből.`,
          ...part('Hozzájön', added), ...part('Lekerül', removed), ...part('Marad', kept),
          `Csak arra hat, amit ${a} a saját kulcsával kér. Ha még nincs saját kulcsa, addig nem számít. Amit egy eszköze a közös kulccsal olvas, azt nem szűkíti.`,
          ...(added.length > 0 ? [`Mit kockáztatsz: ${a} a hozzájövő titkok értékét megkapja, és használhatja.`] : []),
          ...(removed.length > 0 ? [`Mit kockáztatsz: ha ${a} egy eszközének lekerülő titok kell, az az eszköz hibát ad.`] : []),
          'Más ügynök listája nem változik. A titkok értéke nincs ebben a kérésben.',
          'Visszavonás: bármikor, egy ugyanilyen Gromzo-kéréssel.',
        ]
      : [
          `Secrets from the vault for one agent: ${a}`,
          `Requested by: ${s.requested_by} (not verified: nothing confirms the requester).`,
          n > 0 ? `If you approve: with its own key ${a} may read these ${n} secrets from the vault, and no other.` : `If you approve: with its own key ${a} may read no secret from the vault.`,
          ...part('Added', added), ...part('Taken off', removed), ...part('Stays', kept),
          `Only what ${a} asks with its own key is affected. While it has no own key, the list does not count. What a tool of it reads with the shared key is not narrowed.`,
          ...(added.length > 0 ? [`What you risk: ${a} gets the value of the added secrets and can use it.`] : []),
          ...(removed.length > 0 ? [`What you risk: a tool of ${a} that needs a secret taken off fails.`] : []),
          "No other agent's list changes. The values of the secrets are not in this request.",
          'To undo: any time, with another request like this in Gromzo.',
        ]),
    `${hu ? 'Beállítás' : 'Setting'}: ${s.key}`,
    `${hu ? 'Ellenőrző kód' : 'Check code'}: ${hash.slice(0, 8)}`,
  ].join('\n')
}

/** The message the main agent gets for an applied change. */
export function vaultReadersAppliedMessage(approvalId: string, s: VaultReadersSpec): string {
  return `[setting_change alkalmazva] id:${approvalId} kulcs:${s.key}\nA gazda egy ellenőrzött Gromzo-eszközén jóváhagyta, mely titkokat olvashatja ${s.agent} a saját dashboard-tokenjével (${s.secrets.length} név), és a szerver beírta. Azonnal él.`
}
