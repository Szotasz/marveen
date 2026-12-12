// DESKTOPLEASE1206: remote desktops an agent leases for a limited time.
//
// The owner registers a desktop: an id, a label, the agents allowed to lease it, and its endpoint URL. The endpoint
// is a secret: it lives in the vault as desktop-endpoint-<id> and is NEVER returned by any route, put in a log line
// or written to an audit row (isDesktopSecretId closes every generic vault path to it). The row in desktops holds
// what is not secret. An optional bearer key lives next to the endpoint at desktop-endpoint-<id>.bearer and is never
// returned, logged or audited; it reaches the desktop only as an Authorization header.
//
// A lease: at most one live lease per desktop (the partial unique index). It is live while ended_at IS NULL and
// expires_at > now; it ends by the holder (released), by the owner (revoked), by the clock (expired: lazily, by the
// next lease call, and by the 60 s sweep), or with the desktop (deleted). allowed_agents: an empty list (the default)
// means NO agent may lease the desktop.
//
// Every time in this feature comes from desktopDeps.now() (milliseconds); stored and answered as unix seconds.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { getDb } from '../db.js'
import { recordAction } from '../action-log.js'
import { deleteSecret, getSecret, listSecrets, setSecret } from './vault.js'
import { DESKTOP_SECRET_PREFIX } from './vault-acl.js'
import { MAIN_AGENT_ID } from '../config.js'
import { listAgentNames } from './agent-config.js'

/** Test seam: the clock. Never call Date.now() directly in this feature. */
export const desktopDeps: { now: () => number } = { now: () => Date.now() }

export const DESKTOP_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
export const DESKTOP_LABEL_MAX = 200
export const DESKTOP_ENDPOINT_MAX = 2048
export const DESKTOP_BEARER_KEY_MAX = 4096
export const DESKTOP_BEARER_KEY_RE = /^[\x21-\x7E]{1,4096}$/
export const DESKTOP_TTL_DEFAULT = 1800
export const DESKTOP_TTL_MIN = 60
export const DESKTOP_TTL_MAX = 28800

/** A lease key: 32 random bytes as base64url, answered once to the holder. The table keeps only its sha256. */
export const DESKTOP_LEASE_KEY_RE = /^[A-Za-z0-9_-]{43}$/
const SHA256_HEX_RE = /^[0-9a-f]{64}$/

export interface DesktopRow {
  id: string
  label: string
  allowed_agents: string
  disabled: number
  created_at: number
  updated_at: number
}

export interface LeaseRow {
  id: number
  desktop_id: string
  agent: string
  created_at: number
  expires_at: number
  ended_at: number | null
  end_reason: string | null
  key_hash: string | null
}

/** A refusal of a write: an English sentence and a code. */
export type DesktopInputError = { error: string; code: string }

function nowSec(): number {
  return Math.floor(desktopDeps.now() / 1000)
}

export function desktopSecretId(id: string): string {
  return `${DESKTOP_SECRET_PREFIX}${id}`
}

/** The vault id of a desktop's bearer key. It shares the endpoint prefix on purpose: every generic vault path that
 *  refuses the endpoint (isDesktopSecretId and the .mjs resolvers) refuses the key too, and a desktop id (a-z, 0-9,
 *  dash) can never end in '.bearer'. */
export function desktopBearerSecretId(id: string): string {
  return `${desktopSecretId(id)}.bearer`
}

/** The vault id of a paired machine's own request-signing key (review 3, TROY-20261209-07): under the endpoint
 *  prefix for the same reason as the bearer, so no generic vault path lists, serves, binds, writes or deletes it. */
export function desktopSigningSecretId(id: string): string {
  return `${desktopSecretId(id)}.signkey`
}

export function parseDesktopAgents(raw: string): string[] {
  try {
    const v = JSON.parse(raw) as unknown
    return Array.isArray(v) ? v.filter((a): a is string => typeof a === 'string') : []
  } catch {
    return []
  }
}

export function listDesktops(): DesktopRow[] {
  return getDb().prepare('SELECT * FROM desktops ORDER BY id ASC').all() as DesktopRow[]
}

export function getDesktop(id: string): DesktopRow | null {
  return (getDb().prepare('SELECT * FROM desktops WHERE id = ?').get(id) as DesktopRow | undefined) ?? null
}

/** Whether the vault holds the endpoint of a desktop. Judged on the id list: the value is not even decrypted. */
export function desktopHasEndpoint(id: string): boolean {
  const sid = desktopSecretId(id)
  return listSecrets().some((s) => s.id === sid)
}

/** Whether the vault holds the bearer key of a desktop. Judged on the id list: the value is not even decrypted. */
export function desktopHasBearerKey(id: string): boolean {
  const sid = desktopBearerSecretId(id)
  return listSecrets().some((s) => s.id === sid)
}

function isLive(l: LeaseRow, now: number): boolean {
  return l.ended_at === null && l.expires_at > now
}

/** The lease row that is not ended, live or stale. */
export function openLease(desktopId: string): LeaseRow | null {
  return (getDb().prepare('SELECT * FROM desktop_leases WHERE desktop_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1')
    .get(desktopId) as LeaseRow | undefined) ?? null
}

/** The live lease of a desktop, or null (none, or a stale one the clock already ended). */
export function liveLease(desktopId: string, now = nowSec()): LeaseRow | null {
  const l = openLease(desktopId)
  return l && isLive(l, now) ? l : null
}

/** Every lease the clock ended (not ended in the table, expires_at <= now). */
function staleLeases(now: number): LeaseRow[] {
  return getDb().prepare('SELECT * FROM desktop_leases WHERE ended_at IS NULL AND expires_at <= ? ORDER BY id ASC').all(now) as LeaseRow[]
}

function expireLease(l: LeaseRow, now: number): void {
  getDb().prepare("UPDATE desktop_leases SET ended_at = ?, end_reason = 'expired' WHERE id = ? AND ended_at IS NULL").run(now, l.id)
}

/** The audit row of an expiry: the desktop and the holder, never anything else. */
function auditExpired(l: LeaseRow): void {
  recordAction('desktop.expired', `Desktop ${l.desktop_id}: the lease of ${l.agent} expired`, { desktop: l.desktop_id, agent: l.agent }, l.agent)
}

/** End every lease at or past its expiry (end_reason 'expired'), one audit row each. Returns how many it ended. */
export function sweepExpiredDesktopLeases(): number {
  const now = nowSec()
  const stale = staleLeases(now)
  const db = getDb()
  db.transaction(() => { for (const l of stale) expireLease(l, now) })()
  for (const l of stale) auditExpired(l)
  return stale.length
}

// ---------------------------------------------------------------------------
// Validation (pure)
// ---------------------------------------------------------------------------

function validateLabel(v: unknown): string | null {
  if (v === undefined) return ''
  if (typeof v !== 'string' || v.length > DESKTOP_LABEL_MAX) return null
  return v
}

/** An http(s) URL without whitespace. Anything else is refused: file:, javascript:, a bare host name. */
export function validDesktopEndpoint(v: unknown): v is string {
  if (typeof v !== 'string' || v.length === 0 || v.length > DESKTOP_ENDPOINT_MAX) return false
  if (/\s/.test(v)) return false
  let u: URL
  try { u = new URL(v) } catch { return false }
  return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname !== ''
}

/** Agent names the desktop allows: known sub-agents, no duplicates. Not the main agent: the desktop proxy and the
 *  envelope on its results are a sub-agent's (syncAgentDesktopMcp writes sub-agents only), so the main agent would
 *  reach a desktop only over a raw API call, and the screen text would come back as unenveloped Bash output. */
export function validateDesktopAgents(v: unknown, known: readonly string[]): string[] | null {
  if (v === undefined) return []
  if (!Array.isArray(v)) return null
  const out: string[] = []
  for (const a of v) {
    if (typeof a !== 'string' || a === MAIN_AGENT_ID || !known.includes(a)) return null
    if (!out.includes(a)) out.push(a)
  }
  return out
}

export interface DesktopInput {
  label?: unknown
  endpointUrl?: unknown
  bearerKey?: unknown
  allowedAgents?: unknown
  disabled?: unknown
}

/** The fields of a write in their fixed order; null where a field is not valid. */
interface ValidatedDesktopFields {
  label: string | undefined
  endpointUrl: string | undefined
  bearerKey: string | null | undefined
  allowedAgents: string[] | undefined
  disabled: boolean | undefined
}

function validatedFields(input: DesktopInput, known: readonly string[]): DesktopInputError | ValidatedDesktopFields {
  const has = (k: keyof DesktopInput): boolean => input[k] !== undefined
  let label: string | undefined
  let endpointUrl: string | undefined
  let bearerKey: string | null | undefined
  let allowedAgents: string[] | undefined
  let disabled: boolean | undefined
  if (has('label')) {
    const l = validateLabel(input.label)
    if (l === null) return { error: 'label must be a string of at most 200 characters', code: 'bad_label' }
    label = l
  }
  if (has('endpointUrl')) {
    if (!validDesktopEndpoint(input.endpointUrl)) return { error: 'endpointUrl must be an http or https URL without whitespace', code: 'bad_endpoint' }
    endpointUrl = input.endpointUrl
  }
  if (input.bearerKey === null) bearerKey = null
  else if (input.bearerKey !== undefined) {
    if (typeof input.bearerKey !== 'string' || !DESKTOP_BEARER_KEY_RE.test(input.bearerKey)) {
      return { error: 'bearerKey must be 1 to 4096 visible ASCII characters without spaces, or null', code: 'bad_bearer_key' }
    }
    bearerKey = input.bearerKey
  }
  if (has('allowedAgents')) {
    const a = validateDesktopAgents(input.allowedAgents, known)
    if (!a) return { error: 'allowedAgents must list known agents only', code: 'bad_agents' }
    allowedAgents = a
  }
  if (has('disabled')) {
    if (typeof input.disabled !== 'boolean') return { error: 'disabled must be a boolean', code: 'bad_disabled' }
    disabled = input.disabled
  }
  return { label, endpointUrl, bearerKey, allowedAgents, disabled }
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export function createDesktop(input: DesktopInput & { id?: unknown }, known: readonly string[]):
  DesktopInputError | { desktop: DesktopRow } {
  if (typeof input.id !== 'string' || !DESKTOP_ID_RE.test(input.id)) {
    return { error: 'id must match a-z, 0-9 and dashes, start with a letter or a digit, and be at most 64 characters', code: 'bad_id' }
  }
  const f = validatedFields(input, known)
  if ('code' in f) return f
  if (f.endpointUrl === undefined) return { error: 'endpointUrl must be an http or https URL without whitespace', code: 'bad_endpoint' }
  if (getDesktop(input.id)) return { error: 'A desktop with this id exists', code: 'exists' }

  // The endpoint goes to the vault first; a refused insert (a race on the id) takes it back out.
  setSecret(desktopSecretId(input.id), `Desktop ${input.id} endpoint`, f.endpointUrl)
  if (typeof f.bearerKey === 'string') {
    setSecret(desktopBearerSecretId(input.id), `Desktop ${input.id} bearer key`, f.bearerKey)
  }
  const now = nowSec()
  try {
    getDb().prepare('INSERT INTO desktops (id, label, allowed_agents, disabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(input.id, f.label ?? '', JSON.stringify(f.allowedAgents ?? []), (f.disabled ?? false) ? 1 : 0, now, now)
  } catch (err) {
    deleteSecret(desktopSecretId(input.id))
    deleteSecret(desktopBearerSecretId(input.id))
    throw err
  }
  return { desktop: getDesktop(input.id)! }
}

/** Changes the fields the body names. Returns the row and the field names that were set (never their values). */
export function updateDesktop(id: string, input: DesktopInput, known: readonly string[]):
  DesktopInputError | { desktop: DesktopRow; fields: string[] } {
  if (!getDesktop(id)) return { error: 'Desktop not found', code: 'not_found' }
  const f = validatedFields(input, known)
  if ('code' in f) return f
  // The bearer was issued to the old endpoint: a new endpoint names a new bearer or drops it (null), it never
  // silently inherits it, or the old secret would be sent to whoever answers at the new address.
  if (f.endpointUrl !== undefined && f.bearerKey === undefined && getSecret(desktopBearerSecretId(id)) !== null) {
    return { error: 'A new endpoint needs a new bearerKey, or bearerKey: null to drop the old one', code: 'bearer_required' }
  }
  const sets: string[] = []
  const vals: unknown[] = []
  const fields: string[] = []
  if (f.label !== undefined) { sets.push('label = ?'); vals.push(f.label); fields.push('label') }
  if (f.allowedAgents !== undefined) { sets.push('allowed_agents = ?'); vals.push(JSON.stringify(f.allowedAgents)); fields.push('allowedAgents') }
  if (f.disabled !== undefined) { sets.push('disabled = ?'); vals.push(f.disabled ? 1 : 0); fields.push('disabled') }
  sets.push('updated_at = ?'); vals.push(nowSec())
  getDb().transaction(() => {
    if (f.endpointUrl !== undefined) {
      // A new endpoint replaces the vault value; the row has no endpoint column.
      setSecret(desktopSecretId(id), `Desktop ${id} endpoint`, f.endpointUrl)
      fields.push('endpointUrl')
    }
    if (typeof f.bearerKey === 'string') { setSecret(desktopBearerSecretId(id), `Desktop ${id} bearer key`, f.bearerKey); fields.push('bearerKey') }
    else if (f.bearerKey === null) { if (deleteSecret(desktopBearerSecretId(id))) fields.push('bearerKey') }
    getDb().prepare('UPDATE desktops SET ' + sets.join(', ') + ' WHERE id = ?').run(...vals, id)
  })()
  return { desktop: getDesktop(id)!, fields }
}

/** Deletes the desktop, ends its open lease ('deleted') and takes the endpoint out of the vault. */
export function deleteDesktop(id: string): boolean {
  const db = getDb()
  const gone = db.transaction(() => {
    if (!getDesktop(id)) return false
    db.prepare("UPDATE desktop_leases SET ended_at = ?, end_reason = 'deleted' WHERE desktop_id = ? AND ended_at IS NULL").run(nowSec(), id)
    db.prepare('DELETE FROM desktops WHERE id = ?').run(id)
    deleteSecret(desktopSecretId(id))
    deleteSecret(desktopBearerSecretId(id))
    deleteSecret(desktopSigningSecretId(id))
    return true
  })()
  return gone
}

export const DESKTOP_TTL_VALID = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= DESKTOP_TTL_MIN && v <= DESKTOP_TTL_MAX

export type LeaseOutcome =
  | { kind: 'granted'; lease: LeaseRow; key: string }
  | { kind: 'renewed'; lease: LeaseRow }
  | { kind: 'refused'; reason: 'not_allowed' | 'disabled' | 'busy'; holder?: string; expiresAt?: number }

/**
 * Lease (or renew) a desktop for an agent, in one transaction: a stale lease (the clock ended it) is ended first,
 * then renewed when the caller is the holder, granted when nobody holds it, refused otherwise. The audit rows are
 * written after the transaction: one 'desktop.expired' per stale lease (returned in expired), none for the outcome
 * itself (the route writes it).
 */
export function leaseDesktop(desktopId: string, agent: string, ttl: number): { outcome: LeaseOutcome; expired: LeaseRow[] } {
  const db = getDb()
  const r = db.transaction((): { outcome: LeaseOutcome; expired: LeaseRow[] } => {
    const now = nowSec()
    const expired: LeaseRow[] = []
    let open = openLease(desktopId)
    if (open && !isLive(open, now)) {
      expireLease(open, now)
      expired.push(open)
      open = null
    }
    if (open) {
      if (open.agent !== agent) return { outcome: { kind: 'refused', reason: 'busy', holder: open.agent, expiresAt: open.expires_at }, expired }
      db.prepare('UPDATE desktop_leases SET expires_at = ? WHERE id = ?').run(now + ttl, open.id)
      return { outcome: { kind: 'renewed', lease: { ...open, expires_at: now + ttl } }, expired }
    }
    const key = randomBytes(32).toString('base64url')
    const info = db.prepare('INSERT INTO desktop_leases (desktop_id, agent, created_at, expires_at, key_hash) VALUES (?, ?, ?, ?, ?)')
      .run(desktopId, agent, now, now + ttl, sha256Hex(key))
    const row = db.prepare('SELECT * FROM desktop_leases WHERE id = ?').get(info.lastInsertRowid) as LeaseRow
    return { outcome: { kind: 'granted', lease: row, key }, expired }
  })()
  for (const l of r.expired) auditExpired(l)
  return r
}

export type ReleaseOutcome = { kind: 'released'; lease: LeaseRow } | { kind: 'not_holder' } | { kind: 'bad_key' }

function sha256Hex(key: string): string {
  return createHash('sha256').update(key).digest('hex')
}

/** Whether a key is the key of a lease: a lease key in shape, and its sha256 is the lease's key_hash. */
export function leaseKeyMatches(lease: LeaseRow, key: unknown): boolean {
  if (typeof key !== 'string' || !DESKTOP_LEASE_KEY_RE.test(key)) return false
  if (typeof lease.key_hash !== 'string' || !SHA256_HEX_RE.test(lease.key_hash)) return false
  return timingSafeEqual(Buffer.from(sha256Hex(key), 'hex'), Buffer.from(lease.key_hash, 'hex'))
}

/** The endpoint URL of a desktop, or null when the vault holds none. The only place the forwarding path reads the vault. */
export function desktopEndpoint(id: string): string | null {
  const v = getSecret(desktopSecretId(id))
  return typeof v === 'string' && v !== '' ? v : null
}

/** A paired machine's request-signing key (PEM), or null when the vault holds none. Read by the forwarding path right
 *  after the endpoint, instead of the bearer. */
export function desktopSigningKeyPem(id: string): string | null {
  const v = getSecret(desktopSigningSecretId(id))
  return typeof v === 'string' && v !== '' ? v : null
}

/** The bearer key of a desktop, or null when the vault holds none. Read by the forwarding path right after the endpoint. */
export function desktopBearerKey(id: string): string | null {
  const v = getSecret(desktopBearerSecretId(id))
  return typeof v === 'string' && v !== '' ? v : null
}

/** The holder ends its live lease ('released') with its lease key; anyone else, or with no live lease, is not_holder; the holder with a wrong key is bad_key and the lease stays. */
export function releaseDesktop(desktopId: string, agent: string, key: unknown): ReleaseOutcome {
  const db = getDb()
  return db.transaction((): ReleaseOutcome => {
    const now = nowSec()
    const open = openLease(desktopId)
    if (!open || !isLive(open, now) || open.agent !== agent) return { kind: 'not_holder' }
    if (!leaseKeyMatches(open, key)) return { kind: 'bad_key' }
    db.prepare("UPDATE desktop_leases SET ended_at = ?, end_reason = 'released' WHERE id = ?").run(now, open.id)
    return { kind: 'released', lease: { ...open, ended_at: now, end_reason: 'released' } }
  })()
}

export type RevokeOutcome = { kind: 'revoked'; lease: LeaseRow } | { kind: 'none' }

/** The owner ends the live lease ('revoked') and takes the desktop from its holder: the holder leaves allowedAgents,
 *  so it cannot lease again a moment later with a fresh key. The owner allows it again explicitly. No live lease:
 *  nothing happens. */
export function revokeDesktop(desktopId: string): RevokeOutcome {
  const db = getDb()
  return db.transaction((): RevokeOutcome => {
    const now = nowSec()
    const open = openLease(desktopId)
    if (!open || !isLive(open, now)) return { kind: 'none' }
    db.prepare("UPDATE desktop_leases SET ended_at = ?, end_reason = 'revoked' WHERE id = ?").run(now, open.id)
    const row = getDesktop(desktopId)
    if (row) {
      const left = parseDesktopAgents(row.allowed_agents).filter((a) => a !== open.agent)
      db.prepare('UPDATE desktops SET allowed_agents = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(left), now, desktopId)
    }
    return { kind: 'revoked', lease: { ...open, ended_at: now, end_reason: 'revoked' } }
  })()
}
