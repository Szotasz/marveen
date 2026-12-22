// Per-device dashboard keys (AUTHPLAN1 #1).
//
// A device key is a long-lived Bearer credential minted for ONE device (a
// Bridge install, a phone) so it can be revoked alone, without rotating the
// shared dashboard token that every fleet script embeds. Modeled on
// auth-sessions.ts: only sha256(key) is stored -- in the DB (device_keys) and
// the in-memory cache -- so neither a DB leak nor a heap dump yields a usable
// credential.
//
// Differences from sessions, both deliberate:
//   - No idle/absolute TTL by default. A rarely used phone must not die
//     silently; expiry is per-key OPT-IN (expires_at) chosen at mint time.
//   - The principal is the device itself (name + id), not a user.
//
// Zero rows = the feature is off: resolveDeviceKey misses and the gate falls
// through exactly as before, so a byte-copy fresh install is unaffected.
//
// What a device key may DO is decided elsewhere: the gate hands out
// { kind: 'device' } and the per-endpoint allowlists (routes/auth.ts) deny it
// on every access-granting path -- a device can use the dashboard, it can
// never mint users, keys, or reset passwords.

import { randomBytes, createHash } from 'node:crypto'
import { getDb } from '../db.js'

const LAST_USED_DEBOUNCE_SEC = 60

// Prefix makes a leaked credential recognizable in logs/repos (secret
// scanners) and visually distinct from the 64-hex dashboard token.
const KEY_PREFIX = 'mvdk_'

/**
 * What a key may reach (DASHOPERATOR1005). 'full' is every key minted before
 * this field existed and stays the default. 'operator' is the IT operator's
 * key: the gate lets it reach /api/operator/* only (operator-gate.ts), and it
 * must expire -- an operator key without an end date cannot be minted.
 */
export type DeviceKeyScope = 'full' | 'operator' | 'messenger' | 'companion' | 'desktop'
/** The scopes the generic mint route accepts. 'desktop' is not among them: only desktop pairing mints one. */
export const DEVICE_KEY_SCOPES: readonly DeviceKeyScope[] = ['full', 'operator', 'messenger', 'companion']
/** MVDKSCOPE917: a 'messenger' key (the voice-robot relay) only sends messages as itself, marked with this
 *  origin_note, and reads the replies to its own messages (auth-gate.ts MESSENGER_ALLOWLIST). It must expire, with
 *  the operator key's bounds. */
export const MESSENGER_ORIGIN_NOTE = 'hang-robot'
export const OPERATOR_KEY_DEFAULT_EXPIRY_DAYS = 90
/** FIGURAKULCS1125: a 'companion' key (the desktop companion) sends the owner's typed messages as COMPANION_SENDER_ID to
 *  the recipients listed on the key (the main agent when none are), and lists those recipients; nothing else
 *  (auth-gate.ts COMPANION_ALLOWLIST). It must expire, sooner than an operator key: any later version of the companion
 *  page can read the key file on the owner's machine (Dani, plan v2). */
export const COMPANION_KEY_DEFAULT_EXPIRY_DAYS = 30
export const COMPANION_KEY_MAX_EXPIRY_DAYS = 90
/** An operator key lives at most a year (owner decision 2026-10-05; a full key keeps its own ceiling). */
export const OPERATOR_KEY_MAX_EXPIRY_DAYS = 365

export interface DeviceKeyPrincipal {
  id: number
  name: string
  scope: DeviceKeyScope
}

/** FIGURAKULCS1125: a companion key's own limits, read by the gate on every request (getCompanionKeyLimits). */
export interface CompanionKeyLimits {
  /** The agent ids the key may send to; null = the main agent only. */
  recipients: string[] | null
  /** The one source address the key is accepted from; null = any (the default, off). */
  boundIp: string | null
}

export interface DeviceKeyInfo {
  id: number
  name: string
  createdAt: number
  lastUsedAt: number | null
  expiresAt: number | null
  /** SSH enrollment id (marveen-remote:<uuid>) for Bridge-paired keys; null
   *  for keys minted outside the pairing flow. */
  installId: string | null
  scope: DeviceKeyScope
}

export interface MintedDeviceKey extends DeviceKeyInfo {
  /** The raw credential. Returned ONCE at mint time, never recoverable. */
  key: string
}

interface CachedKey {
  id: number
  name: string
  lastUsedAt: number | null
  expiresAt: number | null
  scope: DeviceKeyScope
}

// Fail closed: only the literal 'full' (the column default) is a full key. An
// unexpected stored value reads as the narrowest scope, never the widest.
function toScope(value: unknown): DeviceKeyScope {
  if (value === 'full') return 'full'
  if (value === 'messenger') return 'messenger'
  if (value === 'companion') return 'companion'
  if (value === 'desktop') return 'desktop'
  return 'operator'
}

const cache = new Map<string, CachedKey>()

function sha256hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000)
}

// Mint a new key. The raw value exists only in the returned object; the row
// stores its hash. expiresInDays is opt-in -- omitted means the key lives until
// revoked.
export function createDeviceKey(
  name: string,
  opts: { expiresInDays?: number; installId?: string; scope?: DeviceKeyScope; companion?: Partial<CompanionKeyLimits> } = {},
): MintedDeviceKey {
  const scope = opts.scope ?? 'full'
  // MVDKSCOPE917: a messenger key expires under the operator key's rule; a companion key too, with its own ceiling.
  const mustExpire = scope === 'operator' || scope === 'messenger' || scope === 'companion'
  if (mustExpire && !(opts.expiresInDays && opts.expiresInDays > 0)) {
    throw new Error(`an ${scope} key must expire`)
  }
  const maxDays = scope === 'companion' ? COMPANION_KEY_MAX_EXPIRY_DAYS : OPERATOR_KEY_MAX_EXPIRY_DAYS
  if (mustExpire && opts.expiresInDays! > maxDays) {
    throw new Error(`an ${scope} key lives at most ${maxDays} days`)
  }
  if (opts.companion && scope !== 'companion') throw new Error('recipients and a bound address are for a companion key only')
  const recipients = scope === 'companion' && opts.companion?.recipients?.length ? JSON.stringify(opts.companion.recipients) : null
  const boundIp = scope === 'companion' ? opts.companion?.boundIp ?? null : null
  const raw = KEY_PREFIX + randomBytes(32).toString('base64url')
  const keyHash = sha256hex(raw)
  const now = nowSec()
  const expiresAt = opts.expiresInDays ? now + Math.floor(opts.expiresInDays * 24 * 60 * 60) : null
  const installId = opts.installId ?? null
  const info = getDb()
    .prepare('INSERT INTO device_keys (key_hash, name, created_at, last_used_at, expires_at, install_id, scope, companion_recipients, bound_ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(keyHash, name, now, null, expiresAt, installId, scope, recipients, boundIp)
  const id = Number(info.lastInsertRowid)
  cache.set(keyHash, { id, name, lastUsedAt: null, expiresAt, scope })
  return { id, name, createdAt: now, lastUsedAt: null, expiresAt, installId, scope, key: raw }
}

function removeByHash(keyHash: string): void {
  cache.delete(keyHash)
  getDb().prepare('DELETE FROM device_keys WHERE key_hash = ?').run(keyHash)
}

// Validate a presented raw key. Returns the device principal or null. Enforces
// the opt-in expiry and debounces the last_used write to <= once per 60s. The
// cache is hydrated lazily from SQLite so keys survive dashboard restarts.
export function resolveDeviceKey(raw: string): DeviceKeyPrincipal | null {
  if (!raw || !raw.startsWith(KEY_PREFIX)) return null
  const keyHash = sha256hex(raw)
  let entry = cache.get(keyHash)
  if (!entry) {
    const row = getDb()
      .prepare('SELECT id, name, last_used_at, expires_at, scope FROM device_keys WHERE key_hash = ?')
      .get(keyHash) as { id: number; name: string; last_used_at: number | null; expires_at: number | null; scope: string } | undefined
    if (!row) return null
    entry = { id: row.id, name: row.name, lastUsedAt: row.last_used_at, expiresAt: row.expires_at, scope: toScope(row.scope) }
    cache.set(keyHash, entry)
  }
  const now = nowSec()
  if (entry.expiresAt !== null && now > entry.expiresAt) {
    removeByHash(keyHash)
    return null
  }
  if (entry.lastUsedAt === null || now - entry.lastUsedAt >= LAST_USED_DEBOUNCE_SEC) {
    entry.lastUsedAt = now
    const res = getDb().prepare('UPDATE device_keys SET last_used_at = ? WHERE key_hash = ?').run(now, keyHash)
    // The debounced write doubles as an existence check: zero changed rows
    // means the key was revoked OUTSIDE this process (dashboard-user
    // security:reset runs in its own process and cannot reach this cache), so
    // an out-of-band revocation takes effect here within <=60s instead of
    // lingering until the next restart.
    if (res.changes === 0) {
      cache.delete(keyHash)
      return null
    }
  }
  return { id: entry.id, name: entry.name, scope: entry.scope }
}

/** FIGURAKULCS1125: a companion key's recipients and bound address, read from the row (not the cache) so a change made
 *  outside this process is seen at once; null when the key is gone or not a companion key. A stored recipient list that
 *  does not parse as an array of strings reads as an empty list: the key then sends to nobody (fail closed). */
export function getCompanionKeyLimits(id: number): CompanionKeyLimits | null {
  const row = getDb().prepare('SELECT scope, companion_recipients, bound_ip FROM device_keys WHERE id = ?').get(id) as
    { scope: string; companion_recipients: string | null; bound_ip: string | null } | undefined
  if (!row || toScope(row.scope) !== 'companion') return null
  let recipients: string[] | null = null
  if (row.companion_recipients !== null) {
    try {
      const parsed: unknown = JSON.parse(row.companion_recipients)
      recipients = Array.isArray(parsed) && parsed.every((r) => typeof r === 'string') ? parsed : []
    } catch {
      recipients = []
    }
  }
  return { recipients, boundIp: row.bound_ip }
}

function rowToInfo(r: { id: number; name: string; created_at: number; last_used_at: number | null; expires_at: number | null; install_id: string | null; scope: string }): DeviceKeyInfo {
  return { id: r.id, name: r.name, createdAt: r.created_at, lastUsedAt: r.last_used_at, expiresAt: r.expires_at, installId: r.install_id, scope: toScope(r.scope) }
}

const INFO_COLUMNS = 'id, name, created_at, last_used_at, expires_at, install_id, scope'

export function listDeviceKeys(): DeviceKeyInfo[] {
  const rows = getDb()
    .prepare(`SELECT ${INFO_COLUMNS} FROM device_keys ORDER BY created_at DESC`)
    .all() as Parameters<typeof rowToInfo>[0][]
  return rows.map(rowToInfo)
}

export function getDeviceKey(id: number): DeviceKeyInfo | null {
  const row = getDb().prepare(`SELECT ${INFO_COLUMNS} FROM device_keys WHERE id = ?`).get(id) as Parameters<typeof rowToInfo>[0] | undefined
  return row ? rowToInfo(row) : null
}

/** Bridge re-pairing: find the key minted by a previous enrollment of the same
 *  device (same marveen-remote:<uuid>), so it can be replaced, not duplicated. */
export function findDeviceKeyByInstallId(installId: string): DeviceKeyInfo | null {
  const row = getDb().prepare(`SELECT ${INFO_COLUMNS} FROM device_keys WHERE install_id = ?`).get(installId) as Parameters<typeof rowToInfo>[0] | undefined
  return row ? rowToInfo(row) : null
}

/** A device key's display name: 1-64 letters, digits, space, `.`, `_`, `-`. */
export const DEVICE_NAME_RE = /^[\p{L}\p{N} ._-]{1,64}$/u

/** Mint the per-device key of a Bridge-paired device, bound to its
 *  marveen-remote:<uuid> install id, and revoke any key a previous pairing of
 *  the same device left behind (replace-by-id, so a device never accumulates
 *  keys). The ONE implementation behind every pairing path -- the dashboard
 *  route and the server-side CLIs the remote installer calls -- so a device
 *  paired either way is listed and revocable alike (BRIDGEINSTKEY1020). */
export function mintBridgeDeviceKey(name: string, installId: string): { minted: MintedDeviceKey; replaced: boolean } {
  const prior = findDeviceKeyByInstallId(installId)
  if (prior) revokeDeviceKey(prior.id)
  const minted = createDeviceKey(name, { installId })
  return { minted, replaced: prior !== null }
}

/** DESKTOPPAIR1207: the key of a paired desktop machine. Its scope is 'desktop': the gate lets it reach
 *  POST /api/desktops/self/unpair and nothing else (auth-gate.ts), so the uninstaller can withdraw its own pairing.
 *  It lives as long as the pairing (revoked with it). A prior key of the same install id is replaced, never kept. */
export function mintDesktopDeviceKey(name: string, installId: string): { minted: MintedDeviceKey; replaced: boolean } {
  const prior = findDeviceKeyByInstallId(installId)
  if (prior) revokeDeviceKey(prior.id)
  const minted = createDeviceKey(name, { installId, scope: 'desktop' })
  return { minted, replaced: prior !== null }
}

/** OWNERGATE4-1104: has a device key EVER been issued on this install? Revoking and the expiry sweep DELETE the row,
 *  so a row count alone would forget a revoked key; device_keys.id is AUTOINCREMENT, and sqlite_sequence keeps the
 *  highest id ever handed out across those deletes. So: any row (an expired one too) or a non-zero sequence. The
 *  first-device setup path (routes/auth.ts mayActAsOwnerOrFirstRun) is open only while this is false; an error reading
 *  it counts as true (fail closed). */
export function deviceKeyEverIssued(): boolean {
  try {
    const db = getDb()
    const rows = (db.prepare('SELECT COUNT(*) AS c FROM device_keys').get() as { c: number }).c
    if (rows > 0) return true
    const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'device_keys'").get() as { seq: number } | undefined
    return (seq?.seq ?? 0) > 0
  } catch {
    return true
  }
}

// Revocation is immediate: the row and any cached entry go together, so the
// very next request with the key falls through the gate.
export function revokeDeviceKey(id: number): boolean {
  const res = getDb().prepare('DELETE FROM device_keys WHERE id = ?').run(id)
  for (const [hash, entry] of cache) {
    if (entry.id === id) cache.delete(hash)
  }
  return res.changes > 0
}

// Nuclear option for the security:reset break-glass path (#5): every device
// loses access at once. Returns the number of keys revoked.
export function revokeAllDeviceKeys(): number {
  const res = getDb().prepare('DELETE FROM device_keys').run()
  cache.clear()
  return res.changes
}

// Hourly sweep of keys past their (opt-in) expiry, alongside the session sweep.
// Keys without expires_at are never touched.
export function sweepExpiredDeviceKeys(): number {
  const now = nowSec()
  const res = getDb().prepare('DELETE FROM device_keys WHERE expires_at IS NOT NULL AND expires_at < ?').run(now)
  for (const [hash, entry] of cache) {
    if (entry.expiresAt !== null && entry.expiresAt < now) cache.delete(hash)
  }
  return res.changes
}

// Test seam: drop the in-memory cache to simulate a process restart (durable
// rows in device_keys must still resolve afterwards).
export function _clearDeviceKeyCacheForTest(): void {
  cache.clear()
}

// Test seam: direct cache access, so tests can age a last_used stamp across
// the debounce window without sleeping.
export const _cacheForTest = cache
