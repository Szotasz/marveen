// DESKTOPPAIR1207: pairing a desktop machine from the dashboard, on top of the Bridge pairing and the remote
// desktops (DESKTOPLEASE1206).
//
// The machine dials OUT over SSH and exposes its local MCP endpoint on this server's loopback with a remote forward
// (-R 127.0.0.1:<listenPort>). Pairing takes the machine's `ssh-ed25519 ... marveen-remote:<uuid>` line and, in
// one step:
//   1. picks a free listen port (DESKTOP_LISTEN_PORT_MIN..MAX, one per machine; a re-pair keeps its port),
//   2. writes the restricted authorized_keys line (restrict, port-forwarding, permitopen=<dashboard>,
//      permitlisten=<listenPort>, command=/bin/false) through the Bridge's own locked writer,
//   3. mints a 'desktop' scoped device key (it can only withdraw this pairing: auth-gate.ts desktopKeyGate),
//   4. registers the remote desktop: endpoint http://127.0.0.1:<listenPort>/mcp, no bearer (every request is signed
//      by this server and every answer by the machine's key, desktop-sign.ts), with an empty allowlist: the owner picks the sub-agents on the Desktops page (the main agent has no desktop
//      proxy, so its results would reach it without the untrusted-content envelope),
//   5. records the pairing and answers the bundle (a SECRET, shown once).
// A failure after a write takes the earlier writes back. The machine is identified by its key's install id, never by
// a source address (the same machine was measured arriving from two addresses).
//
// Unpairing (the owner, the device-key list, or the machine's own uninstaller) removes all of it AND ends the live SSH
// session: sshd applies authorized_keys at authentication only, so without that an established tunnel would outlive
// the revocation. On Linux the session process (sshd, running as this user) is found by the listening socket of the
// listen port; elsewhere the answer says the live session was not ended.
import { createConnection, createServer } from 'node:net'
import { readFileSync, readdirSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'
import { hostname, networkInterfaces, userInfo } from 'node:os'
import { getDb } from '../db.js'
import { logger } from '../logger.js'
import { WEB_PORT } from '../config.js'
import {
  validatePublicKeyLine,
  buildDesktopRestrictedLine,
  buildDesktopBundle,
  encodeBundle,
  resolveHostKey,
  RemoteEnrollError,
} from '../remote-enroll-core.js'
import { enrollAuthorizedKey, removeEnrolledKey } from '../remote-enroll-fs.js'
import { defaultBridgeEnrollDeps, selectEnrollHost, type BridgeEnrollDeps } from './bridge-enroll.js'
import { findDeviceKeyByInstallId, mintDesktopDeviceKey, revokeDeviceKey } from './auth-device-keys.js'
import { createDesktop, deleteDesktop, desktopBearerSecretId, desktopSecretId, desktopSigningSecretId, getDesktop } from './desktops.js'
import { deleteSecret, setSecret } from './vault.js'
import { newServerSigningKey, publicKeyRawBase64, sshEd25519PublicKey } from './desktop-sign.js'
import { createHash, type KeyObject } from 'node:crypto'

export const DESKTOP_LISTEN_PORT_MIN = 18100
export const DESKTOP_LISTEN_PORT_MAX = 18199
/** A pairing not seen for this long (or never seen this long after pairing) is shown as orphaned. */
export const DESKTOP_ORPHAN_AFTER_SEC = 7 * 24 * 3600
export const DESKTOP_NEVER_SEEN_ORPHAN_SEC = 24 * 3600

export interface DesktopPairingRow {
  desktop_id: string
  install_id: string
  listen_port: number
  device_key_id: number | null
  created_at: number
  last_seen_at: number | null
  /** sha256 (hex) of the paired SSH key; its answers count only under that key. */
  key_sha256: string | null
}

export type DesktopPairingStatus = 'online' | 'offline' | 'orphaned'

export interface DesktopEnrollDeps extends BridgeEnrollDeps {
  /** Whether something listens on 127.0.0.1:port now. */
  portInUse: (port: number) => Promise<boolean>
  /** End the live SSH session holding 127.0.0.1:port. Returns the number of processes signalled, or null when this
   *  platform cannot tell. */
  endSession: (port: number) => number | null
  now: () => number
}

/** Test seam: the route uses these. */
export const desktopEnrollDeps: { make: () => DesktopEnrollDeps } = { make: () => defaultDesktopEnrollDeps() }

export function defaultDesktopEnrollDeps(): DesktopEnrollDeps {
  return {
    ...defaultBridgeEnrollDeps(),
    portInUse: probeListening,
    endSession: endSshSessionOnPort,
    now: () => Date.now(),
  }
}

/** The keys of every live authorized_keys line enrolled for an install id (read only). A commented-out line is not
 *  live: sshd ignores it, so it is no key here either (Troy, 13899). */
export function enrolledKeyBodies(sshDir: string, installId: string): string[] {
  let text = ''
  try { text = readFileSync(join(sshDir, 'authorized_keys'), 'utf8') } catch { return [] }
  const out: string[] = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line.startsWith('#')) continue
    const m = /(?:^|\s)ssh-ed25519\s+(\S+)\s+marveen-remote:(\S+)\s*$/.exec(line)
    if (m && m[2].toLowerCase() === installId.toLowerCase()) out.push(m[1])
  }
  return out
}

/** The key of the first live authorized_keys line enrolled for an install id, or null when there is none. */
export function enrolledKeyBase64(sshDir: string, installId: string): string | null {
  return enrolledKeyBodies(sshDir, installId)[0] ?? null
}

export const sshKeySha256 = (body: string) => createHash('sha256').update(Buffer.from(body, 'base64')).digest('hex')

export interface DesktopEnrollInput {
  keyLine: string
  /** The machine's display name: the device key's name and the desktop's label. */
  name: string
  host?: string
  sshPort?: number
  /** Replace an existing pairing of this install id (the dashboard sends it after its confirmation). */
  replace?: boolean
}

export interface DesktopEnrollOutcome {
  desktopId: string
  installId: string
  listenPort: number
  deviceKeyId: number
  replaced: boolean
  host: string
  hostKeySource: string
  warnings: string[]
  bundle: string
}

function nowSec(deps: Pick<DesktopEnrollDeps, 'now'>): number {
  return Math.floor(deps.now() / 1000)
}

export function listDesktopPairings(): DesktopPairingRow[] {
  return getDb().prepare('SELECT * FROM desktop_pairings ORDER BY desktop_id ASC').all() as DesktopPairingRow[]
}

export function getDesktopPairing(desktopId: string): DesktopPairingRow | null {
  return (getDb().prepare('SELECT * FROM desktop_pairings WHERE desktop_id = ?').get(desktopId) as DesktopPairingRow | undefined) ?? null
}

export function findDesktopPairingByInstallId(installId: string): DesktopPairingRow | null {
  return (getDb().prepare('SELECT * FROM desktop_pairings WHERE install_id = ?').get(installId) as DesktopPairingRow | undefined) ?? null
}

/** The desktop id of a machine: derived from its install id, so a re-pair lands on the same desktop. */
export function desktopIdFor(installId: string): string {
  return `pc-${installId.toLowerCase().replace(/[^0-9a-f]/g, '').slice(0, 12)}`
}

/** True when 127.0.0.1:port accepts a connection within 500 ms. */
export function probeListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createConnection({ host: '127.0.0.1', port })
    const done = (v: boolean) => { s.destroy(); resolve(v) }
    s.setTimeout(500, () => done(false))
    s.once('connect', () => done(true))
    s.once('error', () => done(false))
  })
}

/** True when this process can bind 127.0.0.1:port right now (nobody else holds it). */
function canBind(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer()
    srv.once('error', () => resolve(false))
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)))
  })
}

/** The lowest port in the range no other pairing holds and nobody listens on; null when the range is full. */
export async function allocateListenPort(deps: Pick<DesktopEnrollDeps, 'portInUse'>, taken: ReadonlySet<number>): Promise<number | null> {
  for (let p = DESKTOP_LISTEN_PORT_MIN; p <= DESKTOP_LISTEN_PORT_MAX; p++) {
    if (p === WEB_PORT || taken.has(p)) continue
    if (await deps.portInUse(p)) continue
    if (deps.portInUse === probeListening && !(await canBind(p))) continue
    return p
  }
  return null
}

// --- Ending the live session (Linux) ----------------------------------------

/** The socket inodes listening on 127.0.0.1:port, from /proc/net/tcp (state 0A). Pure over the file content. */
export function listeningInodes(procNetTcp: string, port: number): string[] {
  const want = `0100007F:${port.toString(16).toUpperCase().padStart(4, '0')}`
  const out: string[] = []
  for (const line of procNetTcp.split('\n').slice(1)) {
    const f = line.trim().split(/\s+/)
    if (f.length < 10) continue
    if (f[1] === want && f[3] === '0A') out.push(f[9])
  }
  return out
}

/** Signal the sshd session process(es) listening on 127.0.0.1:port. Only processes of this user whose command line
 *  starts with "sshd" are touched: the dashboard never signals anything else. Returns 0 when nothing listens, and null
 *  when something does but no process could be signalled: a stock sshd marks its session processes non-dumpable, so
 *  their /proc/<pid>/fd is root's and the listener cannot be traced to a process (measured, OpenSSH 9.6). */
export function endSshSessionOnPort(port: number): number | null {
  if (process.platform !== 'linux') return null
  let inodes: string[]
  try { inodes = listeningInodes(readFileSync('/proc/net/tcp', 'utf8'), port) } catch { return null }
  if (inodes.length === 0) return 0
  const targets = new Set(inodes.map((i) => `socket:[${i}]`))
  let signalled = 0
  for (const pid of readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
    let fds: string[]
    try { fds = readdirSync(`/proc/${pid}/fd`) } catch { continue } // another user's process: not readable, not ours
    if (!fds.some((fd) => { try { return targets.has(readlinkSync(`/proc/${pid}/fd/${fd}`)) } catch { return false } })) continue
    let cmd = ''
    try { cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim() } catch { continue }
    if (!/^sshd(:|\s|$)/.test(cmd)) {
      logger.warn({ port, pid: Number(pid) }, 'desktop unpair: the listen port is held by a process that is not sshd; left alone')
      continue
    }
    try { process.kill(Number(pid), 'SIGTERM'); signalled++ } catch { /* gone already */ }
  }
  return signalled > 0 ? signalled : null
}

// --- Pairing -------------------------------------------------------------------

/** The paired machine's device key, the only key its answers are accepted under: exactly one live authorized_keys
 *  line for its install id, holding the key it was paired with. Null otherwise: no line, a commented-out one, two
 *  lines (sshd would let both in, only one could be checked), or a line swapped to another key (Troy, 13899). */
export function pairedDeviceKey(p: DesktopPairingRow, deps: Pick<DesktopEnrollDeps, 'sshDir'> = desktopEnrollDeps.make()): KeyObject | null {
  const bodies = enrolledKeyBodies(deps.sshDir, p.install_id)
  if (bodies.length !== 1 || !p.key_sha256 || sshKeySha256(bodies[0]!) !== p.key_sha256) return null
  return sshEd25519PublicKey(bodies[0]!)
}

export async function desktopEnroll(input: DesktopEnrollInput, deps: DesktopEnrollDeps = desktopEnrollDeps.make()): Promise<DesktopEnrollOutcome> {
  const parsed = validatePublicKeyLine(input.keyLine)

  // A Bridge (or any non-desktop) key with the same install id would be silently replaced by a desktop key: refuse.
  const existingKey = findDeviceKeyByInstallId(parsed.installId)
  if (existingKey && existingKey.scope !== 'desktop') {
    throw new RemoteEnrollError('this key is already paired as a Bridge device; a desktop needs its own key', 'install_id_in_use')
  }

  const keyscanOutput = await deps.keyscan()
  const resolved = resolveHostKey({ readFile: deps.readFile, keyscan: () => keyscanOutput })
  if (resolved === null) {
    throw new RemoteEnrollError(
      "could not obtain this machine's ssh-ed25519 host key; ensure the SSH server is running",
      'host_key_missing',
    )
  }

  const prior = findDesktopPairingByInstallId(parsed.installId)
  const desktopId = prior?.desktop_id ?? desktopIdFor(parsed.installId)
  if (prior) {
    // The app always changes its install id together with its key (store.ts), so the same id under another key is
    // not that machine re-pairing: refused, replace or not (review I, Troy).
    const stored = enrolledKeyBase64(deps.sshDir, parsed.installId)
    if (stored !== null && stored !== parsed.base64) {
      throw new RemoteEnrollError('this install id is paired with another key; unpair the machine first', 'install_id_key_mismatch', { id: desktopId })
    }
    if (!input.replace) {
      throw new RemoteEnrollError('this machine is already paired; pairing it again replaces its secrets and needs replace: true', 'already_paired', { id: desktopId })
    }
  }
  if (!prior && getDesktop(desktopId)) {
    throw new RemoteEnrollError(`a desktop with the id ${desktopId} already exists and is not a paired machine`, 'desktop_id_taken', { id: desktopId })
  }
  let listenPort = prior?.listen_port ?? null
  if (listenPort === null) {
    const taken = new Set(listDesktopPairings().map((r) => r.listen_port))
    listenPort = await allocateListenPort(deps, taken)
    if (listenPort === null) {
      throw new RemoteEnrollError(
        `no free listen port left in ${DESKTOP_LISTEN_PORT_MIN}-${DESKTOP_LISTEN_PORT_MAX}`,
        'no_listen_port',
        { min: DESKTOP_LISTEN_PORT_MIN, max: DESKTOP_LISTEN_PORT_MAX },
      )
    }
  }

  const enrollResult = await enrollAuthorizedKey({
    sshDir: deps.sshDir,
    restrictedLine: buildDesktopRestrictedLine(parsed, WEB_PORT, listenPort),
    installId: parsed.installId,
  })

  let deviceKeyId: number | null = null
  try {
    const { minted } = mintDesktopDeviceKey(input.name, parsed.installId)
    deviceKeyId = minted.id
    // This machine's own server key (TROY-20261209-06/07): a request signed for it is good on no other machine.
    const signKey = newServerSigningKey()
    const serverSignKey = publicKeyRawBase64(signKey.key)
    const endpointUrl = `http://127.0.0.1:${listenPort}/mcp`
    const db = getDb()
    db.transaction(() => {
      // A re-pair replaces the desktop: the lease (if any) ends with it.
      if (prior) deleteDesktop(desktopId)
      const created = createDesktop(
        { id: desktopId, label: input.name, endpointUrl, allowedAgents: [] },
        [],
      )
      if ('code' in created) throw new RemoteEnrollError(created.error, `desktop_${created.code}`)
      db.prepare(
        'INSERT INTO desktop_pairings (desktop_id, install_id, listen_port, device_key_id, created_at, last_seen_at, key_sha256) VALUES (?, ?, ?, ?, ?, NULL, ?) ' +
        'ON CONFLICT(desktop_id) DO UPDATE SET install_id = excluded.install_id, listen_port = excluded.listen_port, device_key_id = excluded.device_key_id, created_at = excluded.created_at, last_seen_at = NULL, key_sha256 = excluded.key_sha256',
      ).run(desktopId, parsed.installId, listenPort, minted.id, nowSec(deps), sshKeySha256(parsed.base64))
    })()
    // After the transaction: a re-pair's deleteDesktop above took the old key out.
    setSecret(desktopSigningSecretId(desktopId), `Desktop ${desktopId} request signing key`, signKey.pem)

    const host = input.host ?? selectEnrollHost(networkInterfaces()) ?? hostname()
    const bundle = encodeBundle(buildDesktopBundle({
      displayName: hostname(),
      host,
      sshPort: input.sshPort ?? 22,
      sshUser: userInfo().username,
      installId: parsed.installId,
      hostKey: resolved.body,
      webPort: WEB_PORT,
      desktopId,
      listenPort,
      serverSignKey,
      dashboardToken: minted.key,
    }))
    return {
      desktopId,
      installId: parsed.installId,
      listenPort,
      deviceKeyId: minted.id,
      replaced: prior !== null,
      host,
      hostKeySource: resolved.source,
      warnings: enrollResult.warnings,
      bundle,
    }
  } catch (err) {
    // Take the earlier writes back: the SSH line, the device key, and the vault entries createDesktop wrote (the
    // desktop and pairing rows are in one transaction, already rolled back; the vault is not in it).
    if (deviceKeyId !== null) revokeDeviceKey(deviceKeyId)
    if (!getDesktop(desktopId)) {
      deleteSecret(desktopSecretId(desktopId))
      deleteSecret(desktopBearerSecretId(desktopId))
      deleteSecret(desktopSigningSecretId(desktopId))
    }
    if (!prior) {
      try { await removeEnrolledKey({ sshDir: deps.sshDir, installId: parsed.installId }) } catch (e) {
        logger.error({ err: e, installId: parsed.installId }, 'desktop enroll: rollback of the authorized_keys line failed')
      }
    }
    throw err
  }
}

// --- Unpairing -------------------------------------------------------------------

export interface DesktopUnpairOutcome {
  desktopId: string
  installId: string
  sshRemoved: boolean
  /** The line could not be removed (not merely absent): it still lets the machine connect, remove it by hand. */
  sshRemoveFailed: boolean
  deviceKeyRevoked: boolean
  desktopDeleted: boolean
  /** Session processes ended; null when this platform cannot tell (the live session lasts until it drops). */
  sessionsEnded: number | null
}

/** Withdraw a pairing completely: the SSH line, the device key, the desktop (its vault entries), the pairing row, and
 *  the live session. Idempotent per part; a part that fails is reported, the others still run. */
export async function unpairDesktop(desktopId: string, deps: Pick<DesktopEnrollDeps, 'sshDir' | 'endSession'> = desktopEnrollDeps.make()): Promise<DesktopUnpairOutcome | null> {
  const p = getDesktopPairing(desktopId)
  if (!p) return null
  let sshRemoved = false
  let sshRemoveFailed = false
  try {
    sshRemoved = (await removeEnrolledKey({ sshDir: deps.sshDir, installId: p.install_id })).removed
  } catch (err) {
    sshRemoveFailed = true
    logger.error({ err, desktopId }, 'desktop unpair: authorized_keys removal failed')
  }
  const key = findDeviceKeyByInstallId(p.install_id)
  const deviceKeyRevoked = key ? revokeDeviceKey(key.id) : false
  const desktopDeleted = deleteDesktop(desktopId)
  getDb().prepare('DELETE FROM desktop_pairings WHERE desktop_id = ?').run(desktopId)
  // Last: with the line gone the machine cannot come back once its session ends.
  let sessionsEnded: number | null = null
  try { sessionsEnded = deps.endSession(p.listen_port) } catch (err) {
    logger.error({ err, desktopId }, 'desktop unpair: ending the live session failed')
  }
  return { desktopId, installId: p.install_id, sshRemoved, sshRemoveFailed, deviceKeyRevoked, desktopDeleted, sessionsEnded }
}

// --- Status ----------------------------------------------------------------------

export function pairingStatus(p: DesktopPairingRow, online: boolean, now: number): DesktopPairingStatus {
  if (online) return 'online'
  if (p.last_seen_at === null) return now - p.created_at > DESKTOP_NEVER_SEEN_ORPHAN_SEC ? 'orphaned' : 'offline'
  return now - p.last_seen_at > DESKTOP_ORPHAN_AFTER_SEC ? 'orphaned' : 'offline'
}

/** Probe every pairing's listen port; record last_seen_at for the ones that answer. Returns desktop id -> online. */
export async function sweepDesktopPairings(deps: Pick<DesktopEnrollDeps, 'portInUse' | 'now'> = desktopEnrollDeps.make()): Promise<Map<string, boolean>> {
  const out = new Map<string, boolean>()
  const now = nowSec(deps)
  for (const p of listDesktopPairings()) {
    const up = await deps.portInUse(p.listen_port)
    out.set(p.desktop_id, up)
    if (up) getDb().prepare('UPDATE desktop_pairings SET last_seen_at = ? WHERE desktop_id = ?').run(now, p.desktop_id)
  }
  return out
}
