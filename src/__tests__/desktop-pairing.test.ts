// DESKTOPPAIR1207: pairing a desktop machine from the dashboard. What is pinned: the authorized_keys line is the
// measured B2 shape (permitopen to the dashboard AND one permitlisten); the bundle carries the listen port, this
// server's request-signing public key and a 'desktop' device key; the desktop is registered with its endpoint in the
// vault, no bearer (review 3) and no agent on its allowlist; a re-pair keeps the port and the desktop id and replaces the secrets; a Bridge key cannot be
// re-used as a desktop (nor the other way round); the desktop key reaches the self-unpair path and nothing else;
// unpairing (owner, desktop delete, the machine itself, the device-key list) removes every part and ends the live
// session; the service-port editor never rewrites a desktop line; the orphan flag follows last_seen_at.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RouteContext } from '../web/routes/types.js'

const h = vi.hoisted(() => ({
  vault: new Map<string, string>(),
  notes: [] as string[],
  failVaultWrite: false,
}))

vi.mock('../web/vault.js', async (orig) => ({
  ...(await orig<typeof import('../web/vault.js')>()),
  setSecret: (id: string, _label: string, value: string) => { if (h.failVaultWrite) throw new Error('vault write failed (test)'); h.vault.set(id, value) },
  getSecret: (id: string) => h.vault.get(id) ?? null,
  deleteSecret: (id: string) => h.vault.delete(id),
  listSecrets: () => [...h.vault.keys()].map((id) => ({ id, label: id, createdAt: '', updatedAt: '' })),
}))
vi.mock('../web/agent-config.js', async (orig) => ({ ...(await orig<typeof import('../web/agent-config.js')>()), listAgentNames: () => ['geri'] }))
vi.mock('../notify.js', async (orig) => ({ ...(await orig<typeof import('../notify.js')>()), notifySecurityEvent: async (t: string) => { h.notes.push(t) } }))

const { initDatabase, getDb } = await import('../db.js')
const { MAIN_AGENT_ID, WEB_PORT } = await import('../config.js')
const { tryHandleDesktops } = await import('../web/routes/desktops.js')
const { desktopDeps, desktopSecretId, desktopBearerSecretId, desktopSigningSecretId, getDesktop, parseDesktopAgents } = await import('../web/desktops.js')
const { desktopMcpDeps } = await import('../web/desktop-mcp.js')
const enroll = await import('../web/desktop-enroll.js')
const { desktopEnrollDeps, DESKTOP_LISTEN_PORT_MIN, listeningInodes, pairingStatus, DESKTOP_ORPHAN_AFTER_SEC, DESKTOP_NEVER_SEEN_ORPHAN_SEC } = enroll
const { decodeBundle, desktopRestrictOptions, rewriteServicePorts, isDesktopOptions, restrictOptions, restrictOptionsWithServices, upgradeListenLimit } = await import('../remote-enroll-core.js')
const { findDeviceKeyByInstallId, resolveDeviceKey, mintBridgeDeviceKey } = await import('../web/auth-device-keys.js')
const { desktopKeyGate, gateRequest } = await import('../web/auth-gate.js')
const { bridgeEnroll } = await import('../web/bridge-enroll.js')
const { parseServerSigningKey, publicKeyRawBase64 } = await import('../web/desktop-sign.js')
const { isDesktopSecretId } = await import('../web/vault-acl.js')

const HOST_KEY = 'AAAAC3NzaC1lZDI1NTE5AAAAIBkVJpdCMVisBffeou8qZw5a3/57Vkofvrlub9HHU5HG'
const SESSION: RouteContext['auth'] = { kind: 'session', user: 'owner' }
const TOKEN: RouteContext['auth'] = { kind: 'token' }

function keyLine(installId: string = randomUUID()): { line: string; installId: string } {
  const { publicKey } = generateKeyPairSync('ed25519')
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)
  const t = Buffer.from('ssh-ed25519')
  const blob = Buffer.concat([Buffer.from([0, 0, 0, t.length]), t, Buffer.from([0, 0, 0, 32]), raw])
  return { line: `ssh-ed25519 ${blob.toString('base64')} marveen-remote:${installId}`, installId }
}

let sshDir: string
let listening: Set<number>
let ended: number[]
let nowMs: number
let endedCount = 1

function deps() {
  return {
    sshDir,
    keyscan: async () => `127.0.0.1 ssh-ed25519 ${HOST_KEY}\n`,
    readFile: () => null,
    portInUse: async (p: number) => listening.has(p),
    endSession: (p: number) => { ended.push(p); return endedCount },
    now: () => nowMs,
  }
}

async function call(method: string, path: string, auth: RouteContext['auth'], body?: unknown) {
  const raw = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  const req = Readable.from(raw) as unknown as http.IncomingMessage
  req.headers = { 'content-type': 'application/json' }
  const out = { status: 0, body: '' }
  const finish: Array<() => void> = []
  const res = {
    writeHead(s: number) { out.status = s; return res },
    setHeader() {},
    once(ev: string, cb: () => void) { if (ev === 'finish') finish.push(cb); return res },
    end(d?: string | Buffer) { if (d !== undefined) out.body += d.toString(); for (const f of finish.splice(0)) f() },
  }
  const url = new URL(`http://127.0.0.1:3420${path}`)
  const handled = await tryHandleDesktops({ req, res: res as unknown as http.ServerResponse, path: url.pathname, method, url, auth, fedPeer: null })
  expect(handled).toBe(true)
  return { status: out.status || 200, json: () => JSON.parse(out.body || '{}') as Record<string, any> }
}

const authorizedKeys = () => { try { return readFileSync(join(sshDir, 'authorized_keys'), 'utf8') } catch { return '' } }

async function pair(name = 'Test PC', k = keyLine(), extra: Record<string, unknown> = {}) {
  const r = await call('POST', '/api/desktops/pair', SESSION, { key_line: k.line, name, ...extra })
  return { r, k }
}

beforeAll(() => {
  process.env.NODE_ENV = 'test'
  initDatabase(':memory:')
})
beforeEach(() => {
  getDb().exec('DELETE FROM desktops; DELETE FROM desktop_leases; DELETE FROM desktop_pairings; DELETE FROM device_keys; DELETE FROM action_log')
  h.vault.clear(); h.notes.length = 0
  sshDir = mkdtempSync(join(tmpdir(), 'desktop-pair-test-'))
  listening = new Set()
  ended = []
  nowMs = Date.UTC(2026, 11, 7, 12, 0, 0)
  desktopDeps.now = () => nowMs
  desktopMcpDeps.sync = () => []
  desktopEnrollDeps.make = deps
})
afterEach(() => { rmSync(sshDir, { recursive: true, force: true }) })

describe('the authorized_keys line and the bundle', () => {
  it('the line is restrict + permitopen to the dashboard + ONE permitlisten + /bin/false, verbatim key and comment', async () => {
    const { r, k } = await pair()
    expect(r.status).toBe(201)
    const port = r.json().listenPort as number
    expect(port).toBe(DESKTOP_LISTEN_PORT_MIN)
    const line = authorizedKeys().trim()
    expect(line).toBe(`restrict,port-forwarding,permitopen="127.0.0.1:${WEB_PORT}",permitlisten="127.0.0.1:${port}",command="/bin/false" ${k.line}`)
    expect(desktopRestrictOptions(3420, 18100)).toBe('restrict,port-forwarding,permitopen="127.0.0.1:3420",permitlisten="127.0.0.1:18100",command="/bin/false"')
  })

  it('the bundle carries the listen port, the server signing key (no bearer), the pinned host key and a desktop-scoped device key', async () => {
    const { r, k } = await pair()
    const j = r.json()
    const b = decodeBundle(j.bundle) as unknown as Record<string, unknown>
    expect(b).toMatchObject({ format: 'marveen-remote/1', kind: 'desktop', hostKey: HOST_KEY, installId: k.installId, listenPort: j.listenPort, desktopId: j.desktopId, remotePort: WEB_PORT })
    expect(b).not.toHaveProperty('mcpBearer')
    expect(Buffer.from(b.serverSignKey as string, 'base64')).toHaveLength(32)
    // This machine's own key, kept under the desktop prefix no generic vault path serves (TROY-20261209-06/07).
    expect(isDesktopSecretId(desktopSigningSecretId(j.desktopId))).toBe(true)
    expect(b.serverSignKey).toBe(publicKeyRawBase64(parseServerSigningKey(h.vault.get(desktopSigningSecretId(j.desktopId)) ?? null)!))
    const principal = resolveDeviceKey(b.dashboardToken as string)
    expect(principal?.scope).toBe('desktop')
    expect(findDeviceKeyByInstallId(k.installId)?.scope).toBe('desktop')
  })

  it('the desktop is registered: endpoint in the vault, no bearer (review 3), no agent allowed yet (review 4a)', async () => {
    const { r } = await pair('Test PC')
    const j = r.json()
    const d = getDesktop(j.desktopId)!
    expect(d.label).toBe('Test PC')
    // The main agent has no desktop proxy (its results would reach it unenveloped): the owner picks sub-agents.
    expect(parseDesktopAgents(d.allowed_agents)).toEqual([])
    expect(h.notes.join('\n')).not.toMatch(/fő ügynök/)
    expect(h.vault.get(desktopSecretId(j.desktopId))).toBe(`http://127.0.0.1:${j.listenPort}/mcp`)
    expect(h.vault.has(desktopBearerSecretId(j.desktopId))).toBe(false)
  })

  it('the owner list shows the pairing; the secrets are in no answer of the list', async () => {
    const { r } = await pair()
    const b = decodeBundle(r.json().bundle) as unknown as Record<string, string>
    listening.add(r.json().listenPort)
    const l = await call('GET', '/api/desktops', SESSION)
    const text = JSON.stringify(l.json())
    expect(l.json().desktops[0].pairing).toMatchObject({ listenPort: r.json().listenPort, status: 'online' })
    expect(text).not.toContain(b.dashboardToken)
    expect(text).not.toContain(b.dashboardToken)
  })
})

describe('who may pair, and what', () => {
  it('only the owner pairs: the shared token alone is refused and nothing is written', async () => {
    const k = keyLine()
    const r = await call('POST', '/api/desktops/pair', TOKEN, { key_line: k.line, name: 'x' })
    expect(r.status).toBe(403)
    expect(authorizedKeys()).toBe('')
    expect(findDeviceKeyByInstallId(k.installId)).toBeNull()
  })

  it('a key line with options or a wrong comment is refused', async () => {
    const k = keyLine()
    for (const bad of [`command="x" ${k.line}`, k.line.replace('marveen-remote:', 'other:')]) {
      const r = await call('POST', '/api/desktops/pair', SESSION, { key_line: bad, name: 'x' })
      expect(r.status).toBe(400)
    }
    expect(authorizedKeys()).toBe('')
  })

  it('a re-pair keeps the port and the desktop id, replaces the server signing key and the device key, and does not add a line', async () => {
    const k = keyLine()
    const a = (await pair('PC', k)).r.json()
    const b = (await pair('PC', k, { replace: true })).r.json()
    expect(b.replaced).toBe(true)
    expect(b.listenPort).toBe(a.listenPort)
    expect(b.desktopId).toBe(a.desktopId)
    const ba = decodeBundle(a.bundle) as unknown as Record<string, string>
    const bb = decodeBundle(b.bundle) as unknown as Record<string, string>
    expect(bb.serverSignKey).not.toBe(ba.serverSignKey)
    expect(publicKeyRawBase64(parseServerSigningKey(h.vault.get(desktopSigningSecretId(b.desktopId)) ?? null)!)).toBe(bb.serverSignKey)
    expect(resolveDeviceKey(ba.dashboardToken)).toBeNull()
    expect(resolveDeviceKey(bb.dashboardToken)?.scope).toBe('desktop')
    expect(authorizedKeys().trim().split('\n')).toHaveLength(1)
  })

  it('review I: a paired machine is replaced only with replace: true, and never by another key for its install id', async () => {
    const k = keyLine()
    const a = (await pair('PC', k)).r.json()
    const lineBefore = authorizedKeys()
    const again = (await pair('PC', k)).r
    expect(again.status).toBe(409)
    expect(again.json().code).toBe('already_paired')
    const other = keyLine(k.installId)
    for (const extra of [{}, { replace: true }]) {
      const r = (await pair('PC', other, extra)).r
      expect(r.status).toBe(409)
      expect(r.json().code).toBe('install_id_key_mismatch')
    }
    // nothing changed: the line, the device key
    expect(authorizedKeys()).toBe(lineBefore)
    const ba = decodeBundle(a.bundle) as unknown as Record<string, string>
    expect(resolveDeviceKey(ba.dashboardToken)?.scope).toBe('desktop')
  })

  it('two machines get two ports; a port somebody listens on is skipped', async () => {
    listening.add(DESKTOP_LISTEN_PORT_MIN)
    const a = (await pair('A')).r.json()
    const b = (await pair('B')).r.json()
    expect(a.listenPort).toBe(DESKTOP_LISTEN_PORT_MIN + 1)
    expect(b.listenPort).toBe(DESKTOP_LISTEN_PORT_MIN + 2)
  })

  it('a Bridge key cannot be paired as a desktop, and a desktop key cannot be paired as a Bridge', async () => {
    const k = keyLine()
    mintBridgeDeviceKey('bridge', k.installId)
    const r = await call('POST', '/api/desktops/pair', SESSION, { key_line: k.line, name: 'x' })
    expect(r.status).toBe(400)
    expect(r.json().code).toBe('install_id_in_use')
    expect(findDeviceKeyByInstallId(k.installId)?.scope).toBe('full')

    const d = keyLine()
    expect((await pair('D', d)).r.status).toBe(201)
    await expect(bridgeEnroll({ keyLine: d.line, name: 'D' }, { sshDir, keyscan: async () => `x ssh-ed25519 ${HOST_KEY}`, readFile: () => null }))
      .rejects.toMatchObject({ code: 'install_id_in_use' })
    expect(isDesktopOptions(authorizedKeys().trim().split(' ')[0])).toBe(true)
  })

  it('review E: a failure after the line and the key were written takes both back (the rollback itself)', async () => {
    const k = keyLine()
    const desktopId = enroll.desktopIdFor(k.installId)
    // The signing key is written only after the transaction, so this failure never reaches it: a leftover key under the
    // desktop's id stands in for one, so that the rollback's deleteSecret of it is what this test sees.
    h.vault.set(desktopSigningSecretId(desktopId), 'leftover')
    h.failVaultWrite = true
    let r
    try { r = await call('POST', '/api/desktops/pair', SESSION, { key_line: k.line, name: 'x' }) } finally { h.failVaultWrite = false }
    expect(r.status).toBe(500)
    expect(authorizedKeys()).not.toContain(k.installId)
    expect(findDeviceKeyByInstallId(k.installId)).toBeNull()
    expect(enroll.findDesktopPairingByInstallId(k.installId)).toBeNull()
    expect(getDesktop(desktopId)).toBeNull()
    expect(h.vault.has(desktopSigningSecretId(desktopId))).toBe(false)
  })

  it('a desktop id taken by a non-paired desktop is refused before any write', async () => {
    const k = keyLine()
    // A desktop with the derived id that is not a paired machine: refused before any write.
    getDb().prepare('INSERT INTO desktops (id, label, allowed_agents, disabled, created_at, updated_at) VALUES (?, ?, ?, 0, 1, 1)')
      .run(enroll.desktopIdFor(k.installId), 'manual', '[]')
    const r = await call('POST', '/api/desktops/pair', SESSION, { key_line: k.line, name: 'x' })
    expect(r.status).toBe(400)
    expect(r.json().code).toBe('desktop_id_taken')
    expect(authorizedKeys()).toBe('')
    expect(findDeviceKeyByInstallId(k.installId)).toBeNull()
  })
})

describe('the desktop device key', () => {
  it('reaches POST /api/desktops/self/unpair and nothing else', () => {
    const res = () => { const o = { status: 0, writeHead(s: number) { o.status = s; return o }, end() {} }; return o }
    const ok = res()
    expect(desktopKeyGate(ok as unknown as http.ServerResponse, '/api/desktops/self/unpair', 'POST', 'pc')).toBe(true)
    for (const [m, p] of [['GET', '/api/desktops/self/unpair'], ['GET', '/api/desktops'], ['POST', '/api/messages'], ['GET', '/api/vault'], ['GET', '/'], ['POST', '/api/desktops/pair']]) {
      const o = res()
      expect(desktopKeyGate(o as unknown as http.ServerResponse, p, m, 'pc')).toBe(false)
      expect(o.status).toBe(403)
    }
  })
})

describe('HTTP: a desktop key in front of the real gate', () => {
  it('self-unpair goes through; every other path, with any method, is a 403 before any route runs', async () => {
    const { r, k } = await pair()
    const b = decodeBundle(r.json().bundle) as unknown as Record<string, string>
    const reached: string[] = []
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      const auth = await gateRequest(req, res, url, url.pathname, req.method || 'GET', { dashboardToken: 'main-token-xyz', mainAgentId: MAIN_AGENT_ID })
      if (auth === null) return
      reached.push(`${req.method} ${url.pathname}`)
      const ctx = { req, res, path: url.pathname, method: req.method || 'GET', url, fedPeer: null,
        auth: auth.kind === 'device' ? { kind: 'device' as const, device: auth.device, deviceId: auth.deviceId, scope: auth.scope } : undefined }
      if (await tryHandleDesktops(ctx)) return
      res.writeHead(200); res.end('static')
    })
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()))
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      const go = (m: string, p: string) => fetch(origin + p, { method: m, headers: { Authorization: `Bearer ${b.dashboardToken}` } })
      for (const [m, p] of [['GET', '/api/desktops'], ['POST', '/api/desktops/pair'], ['GET', '/api/vault'], ['GET', '/'], ['DELETE', `/api/desktops/${r.json().desktopId}/pairing`]]) {
        expect((await go(m, p)).status).toBe(403)
      }
      expect(reached).toEqual([])
      const u = await go('POST', '/api/desktops/self/unpair')
      expect(u.status).toBe(200)
      expect(findDeviceKeyByInstallId(k.installId)).toBeNull()
      // The key went with the pairing: the next call is not a desktop key any more.
      expect((await go('POST', '/api/desktops/self/unpair')).status).toBe(401)
    } finally {
      await new Promise<void>((res) => server.close(() => res()))
    }
  })
})

describe('unpairing', () => {
  async function expectGone(desktopId: string, installId: string, port: number) {
    expect(authorizedKeys()).not.toContain(installId)
    expect(findDeviceKeyByInstallId(installId)).toBeNull()
    expect(getDesktop(desktopId)).toBeNull()
    expect(h.vault.has(desktopSecretId(desktopId))).toBe(false)
    expect(h.vault.has(desktopBearerSecretId(desktopId))).toBe(false)
    expect(h.vault.has(desktopSigningSecretId(desktopId))).toBe(false)
    expect(enroll.getDesktopPairing(desktopId)).toBeNull()
    expect(ended).toContain(port)
  }

  it('the owner withdraws a pairing in one step: line, key, desktop, vault, live session', async () => {
    const { r, k } = await pair()
    const j = r.json()
    const u = await call('DELETE', `/api/desktops/${j.desktopId}/pairing`, SESSION)
    expect(u.status).toBe(200)
    expect(u.json()).toMatchObject({ unpaired: true, sshRemoved: true, deviceKeyRevoked: true, desktopDeleted: true, sessionsEnded: 1 })
    await expectGone(j.desktopId, k.installId, j.listenPort)
  })

  it('review D / TROY-03: a line that could not be removed is not a success, and the owner is told to remove it by hand', async () => {
    // 'delete': DELETE /api/desktops/:id on a paired machine withdraws the whole pairing, so it must fail the same way.
    for (const how of ['owner', 'machine', 'delete'] as const) {
      const { r, k } = await pair()
      const j = r.json()
      const key = findDeviceKeyByInstallId(k.installId)!
      h.notes.length = 0
      chmodSync(sshDir, 0o500)
      let u
      try {
        u = how === 'owner'
          ? await call('DELETE', `/api/desktops/${j.desktopId}/pairing`, SESSION)
          : how === 'delete'
            ? await call('DELETE', `/api/desktops/${j.desktopId}`, SESSION)
            : await call('POST', '/api/desktops/self/unpair', { kind: 'device', device: key.name, deviceId: key.id, scope: 'desktop' })
      } finally { chmodSync(sshDir, 0o700) }
      expect(u.status, how).toBe(500)
      expect(how === 'delete' ? u.json().unpaired : u.json(), how).toMatchObject({ code: 'ssh_line_not_removed', sshRemoved: false, sshRemoveFailed: true })
      expect(authorizedKeys(), how).toContain(k.installId)
      expect(h.notes.join('\n'), how).toMatch(/NEM sikerült törölni/)
    }
  })

  it('review D: a line already gone is still a success, and "the server ended it" only when a session was ended', async () => {
    const { r, k } = await pair()
    const j = r.json()
    writeFileSync(join(sshDir, 'authorized_keys'), authorizedKeys().split('\n').filter((l) => !l.includes(k.installId)).join('\n'))
    h.notes.length = 0
    endedCount = 0
    const u = await call('DELETE', `/api/desktops/${j.desktopId}/pairing`, SESSION)
    expect(u.status).toBe(200)
    expect(u.json()).toMatchObject({ unpaired: true, sshRemoved: false, sshRemoveFailed: false, sessionsEnded: 0 })
    expect(h.notes.join('\n')).not.toMatch(/bontotta/)
    endedCount = 1
  })

  it('review H (Troy): a paired desktop keeps its tunnel endpoint and bearer; the label and agents stay editable', async () => {
    const { r } = await pair()
    const j = r.json()
    const before = { url: h.vault.get(desktopSecretId(j.desktopId)), bearer: h.vault.get(desktopBearerSecretId(j.desktopId)) }
    for (const body of [{ endpointUrl: 'https://elsewhere.example/mcp', bearerKey: 'x'.repeat(32) }, { endpointUrl: 'http://127.0.0.1:1/mcp', bearerKey: null }, { bearerKey: 'y'.repeat(32) }]) {
      const u = await call('PATCH', `/api/desktops/${j.desktopId}`, SESSION, body)
      expect(u.status, JSON.stringify(body)).toBe(400)
      expect(u.json().code).toBe('paired_endpoint_fixed')
    }
    expect(h.vault.get(desktopSecretId(j.desktopId))).toBe(before.url)
    expect(h.vault.get(desktopBearerSecretId(j.desktopId))).toBe(before.bearer)
    const ok = await call('PATCH', `/api/desktops/${j.desktopId}`, SESSION, { label: 'Új név', allowedAgents: ['geri'] })
    expect(ok.status).toBe(200)
  })

  it('the shared token alone cannot withdraw a pairing', async () => {
    const { r } = await pair()
    expect((await call('DELETE', `/api/desktops/${r.json().desktopId}/pairing`, TOKEN)).status).toBe(403)
    expect(enroll.getDesktopPairing(r.json().desktopId)).not.toBeNull()
  })

  it('deleting a paired desktop withdraws the whole pairing, not the desktop alone', async () => {
    const { r, k } = await pair()
    const j = r.json()
    const d = await call('DELETE', `/api/desktops/${j.desktopId}`, SESSION)
    expect(d.status).toBe(200)
    await expectGone(j.desktopId, k.installId, j.listenPort)
  })

  it('the machine withdraws itself with its desktop key', async () => {
    const { r, k } = await pair()
    const j = r.json()
    const key = findDeviceKeyByInstallId(k.installId)!
    const u = await call('POST', '/api/desktops/self/unpair', { kind: 'device', device: key.name, deviceId: key.id, scope: 'desktop' })
    expect(u.status).toBe(200)
    expect(u.json()).toMatchObject({ unpaired: true, desktopId: j.desktopId })
    await expectGone(j.desktopId, k.installId, j.listenPort)
  })

  it('every way of withdrawing resyncs the agents\' MCP config, since the desktop is gone', async () => {
    let syncs = 0
    desktopMcpDeps.sync = () => { syncs++; return ['bombe'] }
    const a = (await pair()).r.json()
    syncs = 0
    const u = await call('DELETE', `/api/desktops/${a.desktopId}/pairing`, SESSION)
    expect(syncs).toBe(1)
    expect(u.json().restartAgents).toEqual(['bombe'])
    const b = (await pair()).r.json()
    syncs = 0
    const d = await call('DELETE', `/api/desktops/${b.desktopId}`, SESSION)
    expect(syncs).toBe(1)
    expect(d.json().restartAgents).toEqual(['bombe'])
    const { k } = await pair()
    syncs = 0
    const key = findDeviceKeyByInstallId(k.installId)!
    await call('POST', '/api/desktops/self/unpair', { kind: 'device', device: key.name, deviceId: key.id, scope: 'desktop' })
    await vi.waitFor(() => expect(syncs).toBe(1), { timeout: 3000 })
  })

  it('self-unpair refuses any other credential', async () => {
    await pair()
    for (const a of [SESSION, TOKEN, { kind: 'device', device: 'x', deviceId: 1, scope: 'full' }] as RouteContext['auth'][]) {
      expect((await call('POST', '/api/desktops/self/unpair', a)).status).toBe(403)
    }
  })

  it('the service-port editor leaves a desktop line untouched (its permitlisten would be lost)', async () => {
    const { r, k } = await pair()
    const before = authorizedKeys()
    const rw = rewriteServicePorts(before, k.installId, WEB_PORT, [5000])
    expect(rw.found).toBe(false)
    expect(rw.content).toBe(before)
    expect(r.status).toBe(201)
  })

  // BRIDGEPERMITLISTENFIX1207 (develop) gave every Bridge line permitlisten="127.0.0.1:1"; that is not a desktop line.
  it('a Bridge line with its listen limit is not a desktop line, and its service ports are still rewritten', () => {
    expect(isDesktopOptions(restrictOptions(3420, true))).toBe(false)
    expect(isDesktopOptions(restrictOptionsWithServices(3420, [5000], true))).toBe(false)
    expect(isDesktopOptions(restrictOptions(3420, false))).toBe(false)
    expect(isDesktopOptions(desktopRestrictOptions(3420, 18100))).toBe(true)
    const id = randomUUID()
    const bridge = `${restrictOptions(WEB_PORT, true)} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBridgeLineForTest marveen-remote:${id}\n`
    const rw = rewriteServicePorts(bridge, id, WEB_PORT, [5000])
    expect(rw.found).toBe(true)
    expect(rw.content).toContain(`permitopen="127.0.0.1:5000"`)
  })

  it('the start-up listen-limit upgrade leaves a desktop line alone and does not report it as hand-edited', async () => {
    await pair()
    const before = authorizedKeys()
    const up = upgradeListenLimit(before)
    expect(up.content).toBe(before)
    expect(up.upgraded).toEqual([])
    expect(up.skipped).toEqual([])
  })
})

describe('status and the live session', () => {
  it('online when the forward listens; offline; orphaned after a week unseen or a day never seen', () => {
    const base = { desktop_id: 'pc-1', install_id: 'x', listen_port: 18100, device_key_id: 1, created_at: 1000, last_seen_at: null as number | null, key_sha256: null }
    expect(pairingStatus(base, true, 2000)).toBe('online')
    expect(pairingStatus(base, false, 1000 + DESKTOP_NEVER_SEEN_ORPHAN_SEC)).toBe('offline')
    expect(pairingStatus(base, false, 1001 + DESKTOP_NEVER_SEEN_ORPHAN_SEC)).toBe('orphaned')
    const seen = { ...base, last_seen_at: 5000 }
    expect(pairingStatus(seen, false, 5000 + DESKTOP_ORPHAN_AFTER_SEC)).toBe('offline')
    expect(pairingStatus(seen, false, 5001 + DESKTOP_ORPHAN_AFTER_SEC)).toBe('orphaned')
  })

  it('the sweep records last_seen_at for a listening forward only', async () => {
    const a = (await pair('A')).r.json()
    const b = (await pair('B')).r.json()
    listening.add(a.listenPort)
    const m = await enroll.sweepDesktopPairings(deps())
    expect(m.get(a.desktopId)).toBe(true)
    expect(m.get(b.desktopId)).toBe(false)
    expect(enroll.getDesktopPairing(a.desktopId)!.last_seen_at).toBe(Math.floor(nowMs / 1000))
    expect(enroll.getDesktopPairing(b.desktopId)!.last_seen_at).toBeNull()
  })

  it('/proc/net/tcp: only a LISTEN socket on 127.0.0.1:<port> is the session', () => {
    const head = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n'
    const row = (local: string, st: string, inode: string) => `   0: ${local} 00000000:0000 ${st} 00000000:00000000 00:00000000 00000000  1001        0 ${inode} 1 0000000000000000 100 0 0 10 0\n`
    const text = head + row('0100007F:46B4', '0A', '111') + row('0100007F:46B4', '01', '222') + row('00000000:46B4', '0A', '333') + row('0100007F:46B5', '0A', '444')
    expect(listeningInodes(text, 18100)).toEqual(['111'])
  })
})

// The seam must not leak: the default deps resolve the real ssh dir, which the ENROLL813 guard refuses under a test
// runner. Keep a file here so a forgotten override shows up as a write in the temp dir, never in ~/.ssh.
describe('seam hygiene', () => {
  it('every write of this suite lands in the temp ssh dir', async () => {
    mkdirSync(sshDir, { recursive: true })
    writeFileSync(join(sshDir, 'authorized_keys'), 'ssh-ed25519 AAAA other@host\n')
    await pair()
    expect(authorizedKeys()).toContain('other@host')
    expect(authorizedKeys()).toContain('permitlisten=')
  })
})
