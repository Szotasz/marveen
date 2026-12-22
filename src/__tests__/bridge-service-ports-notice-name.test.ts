// BRIDGEPORTNAMECHARSET1219: a port name in PUT /api/bridge/service-ports is free text from the device. The owner's
// security notice shows it only when it fits the device name character set (DEVICE_NAME_RE), else the port number
// alone. The config-change ledger row is not narrowed here (a separate decision); this pins that it is unchanged.
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import type http from 'node:http'

const { notices } = vi.hoisted(() => ({ notices: [] as string[] }))
vi.mock('../notify.js', () => ({ notifySecurityEvent: async (t: string) => { notices.push(t) } }))
vi.mock('../bridge-listen-limit.js', () => ({ bridgeListenLimit: async () => ({ listenLimit: true, warning: null }) }))

const { initDatabase, getRecentConfigChanges } = await import('../db.js')
const { WEB_PORT } = await import('../config.js')
const { restrictOptions } = await import('../remote-enroll-core.js')
const { tryHandleBridgeServicePorts } = await import('../web/routes/bridge-service-ports.js')
type RouteContext = import('../web/routes/types.js').RouteContext

const ID = '0f81a9a2-08d6-4f4c-9a09-93e35ad27182'
const B64 = 'AAAAC3NzaC1lZDI1NTE5AAAAIFakefakefakefakefakefakefakefakefakefake'

function mkRes() {
  return {
    statusCode: 0,
    body: '',
    writeHead(status: number) { this.statusCode = status; return this },
    setHeader() {},
    end(data?: string) { if (data !== undefined) this.body += data },
  }
}

async function putPorts(ports: unknown[]): Promise<number> {
  const req = Readable.from([Buffer.from(JSON.stringify({ install_id: ID, ports }))]) as unknown as http.IncomingMessage & Record<string, unknown>
  req.headers = {}
  const res = mkRes()
  const path = '/api/bridge/service-ports'
  await tryHandleBridgeServicePorts({
    req: req as http.IncomingMessage,
    res: res as unknown as http.ServerResponse,
    path,
    method: 'PUT',
    url: new URL(`http://127.0.0.1:3420${path}`),
    auth: { kind: 'token' } as RouteContext['auth'],
  } as RouteContext)
  return res.statusCode
}

describe('the Bridge port-list notice shows a port name only in the device name character set', () => {
  const SUITE_DEFAULT_SSH_DIR = process.env.MARVEEN_SSH_DIR
  let dir: string

  beforeAll(() => {
    process.env.NODE_ENV = 'test'
    initDatabase(':memory:')
  })

  beforeEach(() => {
    notices.length = 0
    dir = mkdtempSync(join(tmpdir(), 'bridge-ports-notice-'))
    process.env.MARVEEN_SSH_DIR = dir
    writeFileSync(join(dir, 'authorized_keys'), `${restrictOptions(WEB_PORT)} ssh-ed25519 ${B64} marveen-remote:${ID}\n`)
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
    if (SUITE_DEFAULT_SSH_DIR === undefined) delete process.env.MARVEEN_SSH_DIR
    else process.env.MARVEEN_SSH_DIR = SUITE_DEFAULT_SSH_DIR
  })

  it('a plain name goes through unchanged, as name:port', async () => {
    expect(await putPorts([{ name: 'Grafana dev_2.0', port: 5432 }])).toBe(200)
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain('+ Grafana dev_2.0:5432 ')
  })

  it.each([
    ['a line break', 'db\nsecond line'],
    ['a bidi control mark', 'db\u202Etext'],
    ['square brackets', 'db [tag]'],
  ])('%s in the name: the notice carries the port number alone, none of the name', async (_what, name) => {
    expect(await putPorts([{ name, port: 5432 }])).toBe(200)
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain('+ 5432 ')
    expect(notices[0]).not.toContain(name.trim().slice(0, 32))
    expect(notices[0]).not.toContain('db')
    expect(notices[0]).not.toMatch(/[\n\u202E[\]]/)
  })

  it('one bad name among two: only that port loses its name', async () => {
    expect(await putPorts([{ name: 'web', port: 5000 }, { name: 'x\u2066y', port: 5432 }])).toBe(200)
    expect(notices[0]).toContain('+ web:5000, 5432 ')
  })

  it('the ledger row is not narrowed by this change (it keeps the trimmed name)', async () => {
    expect(await putPorts([{ name: 'db [x]', port: 5432 }])).toBe(200)
    const row = getRecentConfigChanges(5).find((r) => r.key === 'security.bridge_service_ports')
    // The whole value: the after list and the added list both keep the name (Samu 104119).
    expect(row?.new_value).toBe(`[db [x]:5432] (install ${ID}) added=[db [x]:5432] sshdir_override=1`)
  })
})
