// GROMZOJOEDOCKER1208 A: a WEB_HOST that is one non-loopback address also listens on 127.0.0.1 (the Bridge's tunnel and
// local tools reach the dashboard there); a loopback and a wildcard WEB_HOST behave as before (no second listener).
import { describe, it, expect, afterEach } from 'vitest'
import http from 'node:http'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loopbackCompanionNeeded, startLoopbackCompanion, LOOPBACK_COMPANION_HOST } from '../web/loopback-companion.js'

const log = { info: () => {}, error: () => {} }
const open: http.Server[] = []
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))))
})

function mainServer(): http.Server {
  // The dashboard's server stand-in: never listening here, it only answers what the companion hands it.
  return http.createServer((req, res) => { res.end(`main:${req.url}`) })
}

function listening(s: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    if (s.listening) return resolve((s.address() as { port: number }).port)
    s.once('listening', () => resolve((s.address() as { port: number }).port))
    s.once('error', reject)
  })
}

function get(port: number, path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path }, (res) => {
      let b = ''
      res.on('data', (c) => { b += c })
      res.on('end', () => resolve(b))
    }).on('error', reject)
  })
}

describe('which WEB_HOST gets the 127.0.0.1 companion', () => {
  it('a loopback WEB_HOST: none (it is 127.0.0.1 already)', () => {
    for (const h of ['127.0.0.1', 'localhost', '::1', '[::1]', '127.0.0.5', 'LOCALHOST', ' 127.0.0.1 ']) {
      expect(loopbackCompanionNeeded(h), h).toBe(false)
    }
  })
  it('a wildcard WEB_HOST: none (it covers 127.0.0.1)', () => {
    for (const h of ['0.0.0.0', '::', '[::]', '']) expect(loopbackCompanionNeeded(h), h).toBe(false)
  })
  it('one non-loopback address (LAN, Tailscale, a name): the companion', () => {
    for (const h of ['192.168.1.10', '100.101.102.103', '10.0.0.4', 'fd7a:115c:a1e0::1', 'marveen.tailnet.ts.net']) {
      expect(loopbackCompanionNeeded(h), h).toBe(true)
    }
  })
})

describe('the companion on a real socket', () => {
  it('a non-loopback WEB_HOST: 127.0.0.1 answers with the dashboard handler', async () => {
    const main = mainServer()
    const c = startLoopbackCompanion(main, 0, '100.101.102.103', log)
    expect(c).not.toBeNull()
    open.push(c!)
    const port = await listening(c!)
    expect((c!.address() as { address: string }).address).toBe(LOOPBACK_COMPANION_HOST)
    expect(await get(port, '/api/health')).toBe('main:/api/health')
  })
  it('a loopback WEB_HOST and a wildcard one: no second listener', () => {
    for (const h of ['127.0.0.1', '0.0.0.0']) expect(startLoopbackCompanion(mainServer(), 0, h, log), h).toBeNull()
  })
  it('a taken 127.0.0.1 port is logged, not thrown', async () => {
    const holder = http.createServer(() => {}).listen(0, '127.0.0.1')
    open.push(holder)
    const port = await listening(holder)
    const errors: object[] = []
    const c = startLoopbackCompanion(mainServer(), port, '192.168.1.10', { info: () => {}, error: (o) => { errors.push(o) } })
    await new Promise((r) => setTimeout(r, 200))
    expect(errors.length).toBe(1)
    expect(c!.listening).toBe(false)
  })
})

describe('the dashboard starts it', () => {
  it('web.ts hands its own server, port and WEB_HOST to the companion before it listens', () => {
    const src = readFileSync(join(__dirname, '..', 'web.ts'), 'utf-8')
    const call = src.indexOf('  startLoopbackCompanion(server, port, WEB_HOST, logger)\n')
    const listen = src.indexOf('  server.listen(port, WEB_HOST, () => {\n    logger.info({ port }, `Web dashboard: http://localhost:${port}`)')
    expect(call).toBeGreaterThan(0)
    expect(listen).toBeGreaterThan(call)
  })
})
