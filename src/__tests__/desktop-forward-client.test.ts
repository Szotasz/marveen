// DESKTOPLEASE1206 phase 3a: the dashboard's MCP client towards a leased desktop (forwardToDesktop), against a real
// MCP server in this process (the SDK's low-level Server over its stateless Streamable HTTP transport). Pinned: the
// endpoint URL is used as given (its query reaches the desktop); tools answers the tool list, call the whole tool
// result (an isError result is a result, not a failure); a desktop slower than the bound is upstream_timeout, an
// answer over the size bound is too_large, a refused connection or an HTTP error is upstream_error; it never throws
// and its outcome carries a code only, never the upstream text.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { forwardToDesktop } from '../web/desktop-forward.js'

const seenUrls: string[] = []
let desk: http.Server
let base = ''

function fakeDesktop(): http.Server {
  return http.createServer(async (req, res) => {
    seenUrls.push(req.url ?? '')
    if ((req.url ?? '').startsWith('/broken')) { res.writeHead(500).end('boom'); return }
    const server = new Server({ name: 'fake-desktop', version: '1.0.0' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: 'echo', inputSchema: { type: 'object' } }, { name: 'slow', inputSchema: { type: 'object' } }],
    }))
    server.setRequestHandler(CallToolRequestSchema, async (r) => {
      const name = r.params.name
      if (name === 'slow') { await new Promise((ok) => setTimeout(ok, 3000)); return { content: [{ type: 'text', text: 'late' }] } }
      if (name === 'big') return { content: [{ type: 'text', text: 'B'.repeat(4000) }] }
      if (name === 'fail') return { content: [{ type: 'text', text: 'no such window' }], isError: true }
      return { content: [{ type: 'text', text: 'echo:' + JSON.stringify(r.params.arguments ?? {}) }] }
    })
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    res.on('close', () => { void transport.close(); void server.close() })
    await server.connect(transport)
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined
    await transport.handleRequest(req, res, body)
  })
}

beforeAll(async () => {
  desk = fakeDesktop()
  await new Promise<void>((ok) => desk.listen(0, '127.0.0.1', ok))
  base = `http://127.0.0.1:${(desk.address() as AddressInfo).port}`
})
afterAll(async () => { await new Promise<void>((ok) => desk.close(() => ok())) })

const BOUNDS = { timeoutMs: 5000, maxBytes: 1_000_000 }

describe('forwardToDesktop', () => {
  it('tools answers the tool list; the endpoint, query included, is used as given', async () => {
    seenUrls.length = 0
    const out = await forwardToDesktop(`${base}/mcp?token=abc123`, { kind: 'tools' }, BOUNDS)
    expect(out.ok).toBe(true)
    expect((out as { ok: true; value: Array<{ name: string }> }).value.map((t) => t.name)).toEqual(['echo', 'slow'])
    expect(seenUrls.length).toBeGreaterThan(0)
    for (const u of seenUrls) expect(u).toBe('/mcp?token=abc123')
  })

  it('call answers the whole tool result, the arguments passed through; an isError result is a result', async () => {
    const out = await forwardToDesktop(`${base}/mcp`, { kind: 'call', name: 'echo', args: { x: 1 } }, BOUNDS)
    expect(out).toEqual({ ok: true, value: { content: [{ type: 'text', text: 'echo:{"x":1}' }] } })
    const failed = await forwardToDesktop(`${base}/mcp`, { kind: 'call', name: 'fail', args: {} }, BOUNDS)
    expect(failed).toEqual({ ok: true, value: { content: [{ type: 'text', text: 'no such window' }], isError: true } })
  })

  it('a desktop slower than the bound is upstream_timeout, within about the bound', async () => {
    const t0 = Date.now()
    const out = await forwardToDesktop(`${base}/mcp`, { kind: 'call', name: 'slow', args: {} }, { timeoutMs: 400, maxBytes: 1_000_000 })
    expect(out).toEqual({ ok: false, code: 'upstream_timeout' })
    expect(Date.now() - t0).toBeLessThan(2000)
  })

  it('an answer over the size bound is too_large', async () => {
    const out = await forwardToDesktop(`${base}/mcp`, { kind: 'call', name: 'big', args: {} }, { timeoutMs: 5000, maxBytes: 1000 })
    expect(out).toEqual({ ok: false, code: 'too_large' })
  })

  it('a refused connection and an HTTP error are upstream_error, never a throw, never the upstream text', async () => {
    const closed = http.createServer()
    await new Promise<void>((ok) => closed.listen(0, '127.0.0.1', ok))
    const port = (closed.address() as AddressInfo).port
    await new Promise<void>((ok) => closed.close(() => ok()))
    const refused = await forwardToDesktop(`http://127.0.0.1:${port}/mcp?token=secret-q`, { kind: 'tools' }, BOUNDS)
    expect(refused).toEqual({ ok: false, code: 'upstream_error' })
    const broken = await forwardToDesktop(`${base}/broken?token=secret-q`, { kind: 'call', name: 'echo', args: {} }, BOUNDS)
    expect(broken).toEqual({ ok: false, code: 'upstream_error' })
    expect(JSON.stringify([refused, broken])).not.toContain('secret-q')
  })
})
