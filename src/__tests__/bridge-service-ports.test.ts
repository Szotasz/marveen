import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync, statSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  validateBridgeServicePorts,
  restrictOptionsWithServices,
  extractServicePorts,
  rewriteServicePorts,
  restrictOptions,
  MAX_BRIDGE_SERVICE_PORTS,
} from '../remote-enroll-core.js'
import { updateEnrolledServicePorts } from '../remote-enroll-fs.js'

// BRIDGEPORT817. The permitopen list in authorized_keys is the REAL boundary
// of the Bridge's service-tab feature; these tests pin the policy (validate),
// the grant shape (options builder), and the rewrite (only our line, options
// rebuilt from scratch). The live-sshd red probe -- a direct forward attempt
// with the key, no Bridge involved -- runs in the PR's verification, not here.

const WEB = 3420
const ID = '0f81a9a2-08d6-4f4c-9a09-93e35ad27182'
const B64 = 'AAAAC3NzaC1lZDI1NTE5AAAAIFakefakefakefakefakefakefakefakefakefake'
const OUR_LINE = `${restrictOptions(WEB)} ssh-ed25519 ${B64} marveen-remote:${ID}`
const FOREIGN_LINE = 'ssh-rsa AAAAB3Nza... someone@laptop'

describe('validateBridgeServicePorts (policy -- decided server-side)', () => {
  it('accepts a plain list, sorted and deduplicated, webPort implicit', () => {
    const v = validateBridgeServicePorts([8443, 4007, 4007, WEB], WEB)
    expect(v).toEqual({ ok: true, ports: [4007, 8443] })
  })

  it('refuses privileged ports on both sides of the boundary (22 included)', () => {
    expect(validateBridgeServicePorts([1023], WEB).ok).toBe(false)
    expect(validateBridgeServicePorts([1024], WEB)).toEqual({ ok: true, ports: [1024] })
    expect(validateBridgeServicePorts([22], WEB).ok).toBe(false)
    expect(validateBridgeServicePorts([65535], WEB)).toEqual({ ok: true, ports: [65535] })
    expect(validateBridgeServicePorts([65536], WEB).ok).toBe(false)
  })

  it('refuses non-integers and non-arrays', () => {
    expect(validateBridgeServicePorts([40.7], WEB).ok).toBe(false)
    expect(validateBridgeServicePorts(['4007' as unknown as number], WEB).ok).toBe(false)
    expect(validateBridgeServicePorts('4007', WEB).ok).toBe(false)
    expect(validateBridgeServicePorts(undefined, WEB).ok).toBe(false)
  })

  it('caps the list so an allowlist can never approximate a wildcard', () => {
    const max = Array.from({ length: MAX_BRIDGE_SERVICE_PORTS }, (_, i) => 5000 + i)
    expect(validateBridgeServicePorts(max, WEB).ok).toBe(true)
    expect(validateBridgeServicePorts([...max, 6000], WEB).ok).toBe(false)
  })
})

describe('restrictOptionsWithServices (the grant shape)', () => {
  it('keeps restrict + forced command, webPort first, explicit ports only', () => {
    expect(restrictOptionsWithServices(WEB, [4007, 8443])).toBe(
      'restrict,port-forwarding,permitopen="127.0.0.1:3420",permitopen="127.0.0.1:4007",permitopen="127.0.0.1:8443",permitlisten="127.0.0.1:1",command="/bin/false"',
    )
    // Below sshd 7.8 only: the same grant without the listen limit.
    expect(restrictOptionsWithServices(WEB, [4007], false)).toBe(
      'restrict,port-forwarding,permitopen="127.0.0.1:3420",permitopen="127.0.0.1:4007",command="/bin/false"',
    )
  })

  it('with no service ports it equals the enrollment default exactly', () => {
    expect(restrictOptionsWithServices(WEB, [])).toBe(restrictOptions(WEB))
  })

  it('never emits a wildcard, whatever the input', () => {
    const line = restrictOptionsWithServices(WEB, [4007])
    expect(line).not.toContain('*')
    expect(line.match(/permitopen="127\.0\.0\.1:\d+"/g)?.length).toBe(2)
  })
})

describe('extractServicePorts', () => {
  it('legacy single-port line yields no service ports', () => {
    expect(extractServicePorts(restrictOptions(WEB), WEB)).toEqual([])
  })
  it('multi-port options yield the sorted service set minus webPort', () => {
    expect(extractServicePorts(restrictOptionsWithServices(WEB, [8443, 4007]), WEB)).toEqual([4007, 8443])
  })
  it('never reads the listen limit as a port', () => {
    const opts = restrictOptionsWithServices(WEB, [4007])
    expect(opts).toContain('permitlisten="127.0.0.1:1"')
    expect(extractServicePorts(opts, WEB)).toEqual([4007])
    expect(extractServicePorts(restrictOptions(WEB), WEB)).toEqual([])
    // Even a listen entry on a port that looks like a service is not a grant to tunnel to.
    expect(extractServicePorts(`${restrictOptions(WEB)},permitlisten="127.0.0.1:8443"`, WEB)).toEqual([])
  })
})

describe('rewriteServicePorts (only our line, options rebuilt from scratch)', () => {
  const FILE = `${FOREIGN_LINE}\n${OUR_LINE}\n`

  it('rewrites the target line, preserves every other byte, reports before/after', () => {
    const r = rewriteServicePorts(FILE, ID, WEB, [4007])
    expect(r.found).toBe(true)
    expect(r.before).toEqual([])
    expect(r.after).toEqual([4007])
    const lines = r.content.split('\n')
    expect(lines[0]).toBe(FOREIGN_LINE)
    expect(lines[1]).toBe(`${restrictOptionsWithServices(WEB, [4007])} ssh-ed25519 ${B64} marveen-remote:${ID}`)
    expect(r.content.endsWith('\n')).toBe(true)
  })

  it('narrowing back to [] restores the exact enrollment-default line', () => {
    const widened = rewriteServicePorts(FILE, ID, WEB, [4007]).content
    const narrowed = rewriteServicePorts(widened, ID, WEB, [])
    expect(narrowed.before).toEqual([4007])
    expect(narrowed.after).toEqual([])
    expect(narrowed.content).toBe(FILE)
  })

  it('a hand-edited options field cannot smuggle a grant through a rewrite', () => {
    // Someone edited OUR line to also permit 6666; the rewrite rebuilds the
    // options from scratch, so the smuggled grant does not survive.
    const tampered = FILE.replace(
      restrictOptions(WEB),
      `restrict,port-forwarding,permitopen="127.0.0.1:${WEB}",permitopen="127.0.0.1:6666",command="/bin/false"`,
    )
    const r = rewriteServicePorts(tampered, ID, WEB, [4007])
    expect(r.before).toEqual([6666])
    expect(r.content).not.toContain('6666')
  })

  it('unknown install id: found:false, content unchanged shape', () => {
    const r = rewriteServicePorts(FILE, 'f0000000-0000-4000-8000-000000000000', WEB, [4007])
    expect(r.found).toBe(false)
    expect(r.content).toBe(FILE)
  })

  it('splits the way sshd does: a line it rejects (NBSP, VT or FF between fields) is not rebuilt into a live one', () => {
    for (const sep of ['\u00a0', '\v', '\f']) {
      const dead = `${restrictOptions(WEB)}${sep}ssh-ed25519 ${B64} marveen-remote:${ID}\n`
      const r = rewriteServicePorts(dead, ID, WEB, [4007])
      expect(r.found).toBe(false)
      expect(r.content).toBe(dead)
    }
  })

  it('a line carrying our comment but a foreign shape is not ours to rewrite', () => {
    const odd = `command="uptime" ssh-rsa ${B64} extra marveen-remote:${ID}\n`
    const r = rewriteServicePorts(odd, ID, WEB, [4007])
    expect(r.found).toBe(false)
    expect(r.content).toBe(odd)
  })
})

describe('updateEnrolledServicePorts (fs, temp dir)', () => {
  it('rewrites under lock, keeps 0600, reports before/after', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mv-svc-ports-'))
    const authPath = join(dir, 'authorized_keys')
    writeFileSync(authPath, `${FOREIGN_LINE}\n${OUR_LINE}\n`, { mode: 0o600 })
    const r = await updateEnrolledServicePorts({ sshDir: dir, installId: ID, webPort: WEB, ports: [4007, 8443] })
    expect(r.found).toBe(true)
    expect(r.after).toEqual([4007, 8443])
    const content = readFileSync(authPath, 'utf8')
    expect(content).toContain('permitopen="127.0.0.1:4007"')
    expect(content.split('\n')[0]).toBe(FOREIGN_LINE)
    expect(statSync(authPath).mode & 0o777).toBe(0o600)
    rmSync(dir, { recursive: true, force: true })
  })

  it('missing file or missing line: found:false, nothing written', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mv-svc-ports-'))
    const none = await updateEnrolledServicePorts({ sshDir: dir, installId: ID, webPort: WEB, ports: [4007] })
    expect(none.found).toBe(false)
    writeFileSync(join(dir, 'authorized_keys'), `${FOREIGN_LINE}\n`, { mode: 0o600 })
    const miss = await updateEnrolledServicePorts({ sshDir: dir, installId: ID, webPort: WEB, ports: [4007] })
    expect(miss.found).toBe(false)
    expect(readFileSync(join(dir, 'authorized_keys'), 'utf8')).toBe(`${FOREIGN_LINE}\n`)
    rmSync(dir, { recursive: true, force: true })
  })
})

// ---------------------------------------------------------------------------
// HTTP layer: "not paired" must mean NOT PAIRED (ENROLL813).
//
// readCurrentPorts() used to wrap its whole body in `catch { /* missing file =
// not enrolled */ }`. That was fine while the only thing that could throw was a
// missing file -- but resolveSshDir() can now REFUSE, and a swallowed refusal
// came out of this route as 404 "No enrollment found for this install id": the
// system asserting the device is unpaired when it never managed to look. The
// owner would go and re-pair a device that was already paired, and the actual
// fault would leave no trace a user could see. Same silent-failure class the
// rest of this change exists to remove, one layer up.
import { Readable } from 'node:stream'
import type http from 'node:http'
import { initDatabase } from '../db.js'
import { WEB_PORT } from '../config.js'
import { tryHandleBridgeServicePorts } from '../web/routes/bridge-service-ports.js'
import type { RouteContext } from '../web/routes/types.js'

function mkRes() {
  return {
    statusCode: 0,
    headers: {} as Record<string, unknown>,
    body: '',
    writeHead(status: number, headers?: Record<string, unknown>) {
      this.statusCode = status
      if (headers) Object.assign(this.headers, headers)
      return this
    },
    setHeader(k: string, v: string) { this.headers[k] = v },
    end(data?: string) { if (data !== undefined) this.body += data },
  }
}

async function getPorts(installId: string): Promise<{ statusCode: number; json: () => Record<string, unknown> }> {
  const req = Readable.from([]) as unknown as http.IncomingMessage & Record<string, unknown>
  req.headers = {}
  const res = mkRes()
  const path = '/api/bridge/service-ports'
  await tryHandleBridgeServicePorts({
    req: req as http.IncomingMessage,
    res: res as unknown as http.ServerResponse,
    path,
    method: 'GET',
    url: new URL(`http://127.0.0.1:3420${path}?install_id=${installId}`),
    // Token principal: owner tooling naming the install explicitly. This is the
    // shortest route into readCurrentPorts -- no device-key row required.
    auth: { kind: 'token' } as RouteContext['auth'],
  } as RouteContext)
  return { statusCode: res.statusCode, json: () => JSON.parse(res.body || '{}') }
}

describe('GET /api/bridge/service-ports (HTTP) -- a fault is never dressed up as "not paired"', () => {
  const SUITE_DEFAULT_SSH_DIR = process.env.MARVEEN_SSH_DIR
  let routeDir: string

  beforeAll(() => {
    process.env.NODE_ENV = 'test'
    initDatabase(':memory:')
  })

  beforeEach(() => {
    routeDir = mkdtempSync(join(tmpdir(), 'bridge-ports-route-'))
    process.env.MARVEEN_SSH_DIR = routeDir
  })

  afterEach(() => {
    rmSync(routeDir, { recursive: true, force: true })
    // Restore the suite-wide seam rather than deleting it: a bare delete would
    // leave every later test in this worker resolving the real ~/.ssh again.
    if (SUITE_DEFAULT_SSH_DIR === undefined) delete process.env.MARVEEN_SSH_DIR
    else process.env.MARVEEN_SSH_DIR = SUITE_DEFAULT_SSH_DIR
  })

  it('no authorized_keys at all is still a plain 404 -- the ENOENT path is unchanged', async () => {
    const r = await getPorts(ID)
    expect(r.statusCode).toBe(404)
    expect(String(r.json().error ?? '')).toMatch(/No enrollment found/)
  })

  it('an enrolled line is found and its service ports returned', async () => {
    writeFileSync(
      join(routeDir, 'authorized_keys'),
      `${restrictOptionsWithServices(WEB_PORT, [4007])} ssh-ed25519 ${B64} marveen-remote:${ID}\n`,
    )
    const r = await getPorts(ID)
    expect(r.statusCode).toBe(200)
    expect(r.json().ports).toEqual([4007])
  })

  it('a guard refusal surfaces as 500 + enroll813, NOT as the 404 that would send the owner off to re-pair', async () => {
    // Unsetting the seam under a test runner is exactly the condition
    // resolveSshDir() refuses. Before the fix this produced the 404 above.
    delete process.env.MARVEEN_SSH_DIR
    const r = await getPorts(ID)
    expect(r.statusCode).toBe(500)
    // Lowercase on the wire, like every other code this server emits.
    expect(r.json().code).toBe('enroll813')
    expect(String(r.json().error ?? '')).not.toMatch(/No enrollment found/)
  })
})
