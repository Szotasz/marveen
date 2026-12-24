// DESKTOPLEASE1206 phase 3b: scripts/desktop-mcp/desktop-proxy.mjs, the stdio MCP server an allowed sub-agent runs.
// It speaks to the dashboard on this machine only (a non-loopback DESKTOP_PROXY_URL is refused before any request, and
// a redirect from the dashboard address is not followed),
// with the dashboard token (VAULT_RESOLVE_TOKEN_FILE in tests, as the vault client) and the agent's name in
// X-Agent-Id. Pinned: five tools in this order; the lease key from a granted lease is kept in the proxy's memory only
// (never in a tool answer, never on stderr) and sent in X-Desktop-Lease-Key on tools, call and release; a renewal
// keeps it; tools and call without a key, and a desktop argument that is not a desktop id, are refused locally,
// without a request; a release forgets it; a call's
// content (text and images) and its isError pass through; a dashboard refusal is an isError answer naming its code.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const PROXY = fileURLToPath(new URL('../../scripts/desktop-mcp/desktop-proxy.mjs', import.meta.url))
const KEY = 'K'.repeat(20) + '-leasekey-' + 'z'.repeat(13)
const TOKEN = 'tok-' + 'proxytest-' + '4411'
const IMAGE = { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }

type Seen = { method: string; url: string; auth?: string; agent?: string; key?: string; body: string }
const seen: Seen[] = []
let dash: http.Server
let base = ''
let tokenFile = ''

function fakeDashboard(): http.Server {
  return http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const h = req.headers
    seen.push({ method: req.method ?? '', url: req.url ?? '', auth: h.authorization as string, agent: h['x-agent-id'] as string, key: h['x-desktop-lease-key'] as string, body: Buffer.concat(chunks).toString() })
    const send = (status: number, body: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body)) }
    const lease = { desktopId: 'desk-1', agent: 'geri', createdAt: 1000, expiresAt: 2800 }
    const leases = seen.filter((s) => s.url === '/api/desktops/desk-1/lease').length
    switch (`${req.method} ${req.url}`) {
      case 'GET /api/desktops': return send(200, { desktops: [{ id: 'desk-1', label: 'Lab', disabled: false, lease: null }] })
      case 'POST /api/desktops/desk-1/lease': return leases === 1 ? send(201, { renewed: false, lease, leaseKey: KEY }) : send(200, { renewed: true, lease })
      case 'POST /api/desktops/desk-2/lease': return send(403, { error: 'This agent is not allowed to lease this desktop', code: 'not_allowed' })
      case 'POST /api/desktops/desk-1/tools': return h['x-desktop-lease-key'] === KEY ? send(200, { tools: [{ name: 'click', inputSchema: { type: 'object' } }] }) : send(403, { error: 'bad key', code: 'bad_lease_key' })
      case 'POST /api/desktops/desk-1/call': {
        if (h['x-desktop-lease-key'] !== KEY) return send(403, { error: 'bad key', code: 'bad_lease_key' })
        // A tool the desktop fails: its own error result, which is a result (200), not a refusal.
        if (JSON.parse(seen.at(-1)!.body).name === 'fail') return send(200, { result: { content: [{ type: 'text', text: 'no such window' }], isError: true } })
        return send(200, { result: { content: [{ type: 'text', text: 'clicked' }, IMAGE], isError: false } })
      }
      case 'POST /api/desktops/desk-1/release': return send(200, { released: true })
      default: return send(404, { error: 'nope', code: 'not_found' })
    }
  })
}

async function startProxy(url: string, extraEnv: Record<string, string> = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [PROXY],
    env: { PATH: process.env.PATH ?? '', HOME: tmpdir(), DESKTOP_PROXY_URL: url, VAULT_RESOLVE_TOKEN_FILE: tokenFile, MARVEEN_AGENT_NAME: 'geri', ...extraEnv },
    stderr: 'pipe',
  })
  let stderr = ''
  transport.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
  const client = new Client({ name: 'proxy-test', version: '1.0.0' })
  await client.connect(transport)
  return { client, stderr: () => stderr }
}
const text = (r: any) => (r.content as Array<{ type: string; text?: string }>).filter((c) => c.type === 'text').map((c) => c.text).join('\n')

beforeAll(async () => {
  dash = fakeDashboard()
  await new Promise<void>((ok) => dash.listen(0, '127.0.0.1', ok))
  base = `http://127.0.0.1:${(dash.address() as AddressInfo).port}`
  const dir = mkdtempSync(join(tmpdir(), 'dp-token-'))
  tokenFile = join(dir, 'token')
  writeFileSync(tokenFile, TOKEN + '\n')
})
afterAll(async () => { await new Promise<void>((ok) => dash.close(() => ok())) })

describe('the marveen-desktop proxy', () => {
  it('offers five tools; keeps the lease key to itself; tools, call and release carry it; a release forgets it', async () => {
    seen.length = 0
    const { client, stderr } = await startProxy(base)
    try {
      const tools = await client.listTools()
      expect(tools.tools.map((t) => t.name)).toEqual(['desktop_list', 'desktop_lease', 'desktop_release', 'desktop_tools', 'desktop_call'])

      // Without a lease: refused locally, no request.
      const early = await client.callTool({ name: 'desktop_call', arguments: { desktop: 'desk-1', tool: 'click' } })
      expect(early.isError).toBe(true)
      expect(text(early)).toContain('desktop_lease')
      expect(text(early)).toContain('no_lease_key')
      expect(seen.filter((s) => s.url.endsWith('/call'))).toHaveLength(0)

      const list = await client.callTool({ name: 'desktop_list', arguments: {} })
      expect(text(list)).toContain('desk-1')
      expect(seen.at(-1)).toMatchObject({ method: 'GET', url: '/api/desktops', auth: `Bearer ${TOKEN}`, agent: 'geri' })

      const leased = await client.callTool({ name: 'desktop_lease', arguments: { desktop: 'desk-1', ttlSeconds: 600 } })
      expect(leased.isError).toBeFalsy()
      expect(JSON.stringify(leased)).not.toContain(KEY)
      expect(text(leased)).toContain('2800')
      expect(seen.at(-1)).toMatchObject({ method: 'POST', url: '/api/desktops/desk-1/lease', auth: `Bearer ${TOKEN}`, agent: 'geri' })
      expect(JSON.parse(seen.at(-1)!.body)).toEqual({ ttlSeconds: 600 })

      const dt = await client.callTool({ name: 'desktop_tools', arguments: { desktop: 'desk-1' } })
      expect(dt.isError).toBeFalsy()
      expect(text(dt)).toContain('click')
      expect(seen.at(-1)).toMatchObject({ url: '/api/desktops/desk-1/tools', key: KEY, agent: 'geri' })

      const called = await client.callTool({ name: 'desktop_call', arguments: { desktop: 'desk-1', tool: 'click', arguments: { x: 1 } } })
      expect(called.isError).toBeFalsy()
      expect(called.content).toEqual([{ type: 'text', text: 'clicked' }, IMAGE])
      expect(seen.at(-1)).toMatchObject({ url: '/api/desktops/desk-1/call', key: KEY })
      expect(JSON.parse(seen.at(-1)!.body)).toEqual({ name: 'click', arguments: { x: 1 } })

      // A renewal answers no key: the proxy keeps the one it has.
      const renewed = await client.callTool({ name: 'desktop_lease', arguments: { desktop: 'desk-1' } })
      expect(renewed.isError).toBeFalsy()
      expect(JSON.parse(seen.at(-1)!.body)).toEqual({})
      await client.callTool({ name: 'desktop_call', arguments: { desktop: 'desk-1', tool: 'click' } })
      expect(seen.at(-1)).toMatchObject({ url: '/api/desktops/desk-1/call', key: KEY })
      expect(JSON.parse(seen.at(-1)!.body)).toEqual({ name: 'click', arguments: {} })

      const released = await client.callTool({ name: 'desktop_release', arguments: { desktop: 'desk-1' } })
      expect(released.isError).toBeFalsy()
      expect(seen.at(-1)).toMatchObject({ url: '/api/desktops/desk-1/release', key: KEY })
      const n = seen.length
      const after = await client.callTool({ name: 'desktop_tools', arguments: { desktop: 'desk-1' } })
      expect(after.isError).toBe(true)
      expect(text(after)).toContain('no_lease_key')
      expect(seen.length).toBe(n)

      expect(stderr()).not.toContain(KEY)
      expect(stderr()).not.toContain(TOKEN)
    } finally {
      await client.close()
    }
  })

  it('a desktop tool that fails passes through as an isError answer with its content', async () => {
    seen.length = 0
    const { client } = await startProxy(base)
    try {
      expect((await client.callTool({ name: 'desktop_lease', arguments: { desktop: 'desk-1' } })).isError).toBeFalsy()
      const r = await client.callTool({ name: 'desktop_call', arguments: { desktop: 'desk-1', tool: 'fail' } })
      expect(seen.at(-1)).toMatchObject({ url: '/api/desktops/desk-1/call', key: KEY })
      expect(r.isError).toBe(true)
      expect(r.content).toEqual([{ type: 'text', text: 'no such window' }])
    } finally {
      await client.close()
    }
  })

  it('a bad input is refused locally, without a request, as an isError answer that names its code', async () => {
    seen.length = 0
    const { client } = await startProxy(base)
    try {
      // A fresh count makes the fake dashboard grant (with a key), so the call cases below get past the key check.
      expect((await client.callTool({ name: 'desktop_lease', arguments: { desktop: 'desk-1' } })).isError).toBeFalsy()
      expect(seen.at(-1)).toMatchObject({ url: '/api/desktops/desk-1/lease' })
      seen.length = 0
      const cases: Array<[string, Record<string, unknown>, string]> = [
        ['desktop_lease', { desktop: 'desk-1', ttlSeconds: 1.5 }, 'bad_ttl'],
        ['desktop_call', { desktop: 'desk-1', tool: '' }, 'bad_tool'],
        ['desktop_call', { desktop: 'desk-1', tool: 'click', arguments: [1] }, 'bad_arguments'],
        ['desktop_nope', { desktop: 'desk-1' }, 'unknown_tool'],
      ]
      for (const [name, args, code] of cases) {
        const r = await client.callTool({ name, arguments: args })
        expect(r.isError, code).toBe(true)
        expect(text(r), code).toContain(code)
      }
      expect(seen).toHaveLength(0)
    } finally {
      await client.close()
    }
  })

  it('a redirect from the dashboard address is not followed: nothing reaches the other address', async () => {
    const hits: string[] = []
    const other = http.createServer((req, res) => { hits.push(req.url ?? ''); res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ desktops: [] })) })
    await new Promise<void>((ok) => other.listen(0, '127.0.0.1', ok))
    const target = `http://127.0.0.1:${(other.address() as AddressInfo).port}`
    const redirecting = http.createServer((req, res) => { res.writeHead(307, { Location: target + (req.url ?? '/') }).end() })
    await new Promise<void>((ok) => redirecting.listen(0, '127.0.0.1', ok))
    const { client } = await startProxy(`http://127.0.0.1:${(redirecting.address() as AddressInfo).port}`)
    try {
      const r = await client.callTool({ name: 'desktop_list', arguments: {} })
      expect(r.isError).toBe(true)
      expect(text(r)).toContain('dashboard_unreachable')
      expect(hits).toEqual([])
    } finally {
      await client.close()
      await new Promise<void>((ok) => redirecting.close(() => ok()))
      await new Promise<void>((ok) => other.close(() => ok()))
    }
  })

  it('a dashboard refusal is an isError answer that names its code', async () => {
    const { client } = await startProxy(base)
    try {
      const r = await client.callTool({ name: 'desktop_lease', arguments: { desktop: 'desk-2' } })
      expect(r.isError).toBe(true)
      expect(text(r)).toContain('not_allowed')
    } finally {
      await client.close()
    }
  })

  it('a desktop that is not a desktop id is refused locally, without a request (it would be a path on the dashboard)', async () => {
    seen.length = 0
    const { client } = await startProxy(base)
    try {
      for (const desktop of ['../vault', 'desk-1/../../api/vault', 'DESK-1', '', 'a'.repeat(65)]) {
        for (const name of ['desktop_lease', 'desktop_release', 'desktop_tools', 'desktop_call']) {
          const r = await client.callTool({ name, arguments: { desktop, tool: 'click' } })
          expect(r.isError, `${name} ${desktop}`).toBe(true)
          expect(text(r)).toContain('desktop id')
          expect(text(r)).toContain('bad_desktop_id')
        }
      }
      expect(seen).toHaveLength(0)
    } finally {
      await client.close()
    }
  })

  it('an agent bound to its own token file (MARVEEN_TOKEN_FILE) uses that file or nothing: a link or a missing file sends no request', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dp-bound-'))
    const own = join(dir, '.dashboard-token')
    const list = async () => {
      seen.length = 0
      const { client } = await startProxy(base, { MARVEEN_TOKEN_FILE: own })
      try { return await client.callTool({ name: 'desktop_list', arguments: {} }) } finally { await client.close() }
    }
    try {
      const missing = await list()
      expect(missing.isError).toBe(true)
      expect(text(missing)).toContain('no_dashboard_token')
      expect(seen).toHaveLength(0)

      symlinkSync(tokenFile, own)
      const link = await list()
      expect(link.isError).toBe(true)
      expect(text(link)).toContain('not a regular file')
      expect(seen).toHaveLength(0)

      rmSync(own)
      writeFileSync(own, 'own-token\n')
      expect((await list()).isError).toBeFalsy()
      expect(seen.map((s) => s.auth)).toEqual(['Bearer own-token'])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('a dashboard address off this machine is refused before any request', async () => {
    seen.length = 0
    const { client } = await startProxy('http://dashboard.example.invalid:3420')
    try {
      const r = await client.callTool({ name: 'desktop_list', arguments: {} })
      expect(r.isError).toBe(true)
      expect(text(r)).toContain('loopback')
      expect(text(r)).toContain('not_loopback')
      expect(seen).toHaveLength(0)
    } finally {
      await client.close()
    }
  })
})
