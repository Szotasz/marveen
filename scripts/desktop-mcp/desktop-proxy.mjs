// DESKTOPLEASE1206 phase 3b: marveen-desktop, the stdio MCP server a sub-agent runs when some desktop allows it.
// It offers five tools (desktop_list, desktop_lease, desktop_release, desktop_tools, desktop_call) and turns each
// into a request to the dashboard of this install (the marveen-desktop entry in the agent's .mcp.json names this
// script and the agent). It talks only to the dashboard on this machine: a dashboard address that is not a
// loopback address is refused before any request. Every local refusal names a code ("<code>: <message>"), like
// the dashboard's refusals; an answer to a refused dashboard request keeps the dashboard's code as before.
//
// The lease key of a granted lease lives in this process's memory only: never in a tool answer, never on stdout
// or stderr, never in a file. An agent whose session restarts loses its key; such a lease ends at its expiry or
// when the owner revokes it, and until then a renewed lease in a new session cannot list tools or call.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { boundTokenFile, boundTokenProblem, claimedAgentName, dashboardTokenFile, installSetting, isLoopbackUrl } from '../vault-dashboard-client.mjs'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const DESKTOP_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
const REQUEST_TIMEOUT_MS = 90_000
const BASE = (process.env.DESKTOP_PROXY_URL || `http://127.0.0.1:${installSetting(ROOT, 'WEB_PORT', '3420')}`).replace(/\/+$/, '')
const keys = new Map()

async function request(method, path, { body, key } = {}) {
  // AGENTTOKENS1104: an agent bound to its own token file uses that file or nothing, like the vault resolvers.
  const bound = boundTokenFile(ROOT)
  const problem = bound ? boundTokenProblem(bound) : ''
  if (problem) return { ok: false, status: 0, code: 'no_dashboard_token', error: problem }
  let token = ''
  try { token = readFileSync(dashboardTokenFile(ROOT), 'utf-8').trim() } catch { token = '' }
  if (!token) return { ok: false, status: 0, code: 'no_dashboard_token', error: 'No dashboard token on this machine' }
  const headers = { Authorization: `Bearer ${token}` }
  const agent = claimedAgentName()
  if (agent) headers['X-Agent-Id'] = agent
  if (typeof key === 'string' && key) headers['X-Desktop-Lease-Key'] = key
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  let res
  try {
    res = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), redirect: 'error' })
  } catch {
    return { ok: false, status: 0, code: 'dashboard_unreachable', error: 'The dashboard could not be reached' }
  }
  const data = await res.json().catch(() => ({}))
  if (!res.ok) return { ok: false, status: res.status, code: typeof data.code === 'string' ? data.code : `http_${res.status}`, error: typeof data.error === 'string' ? data.error : '' }
  return { ok: true, status: res.status, data }
}

function text(value) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] }
}
function failure(code, message) {
  return { content: [{ type: 'text', text: `${code}: ${message}` }], isError: true }
}
// A dashboard refusal keeps the dashboard's own code in its text, so it is not prefixed with a local one.
function refused(tool, r) {
  return { content: [{ type: 'text', text: `${tool} refused: ${r.code}` + (r.error ? ` (${r.error})` : '') }], isError: true }
}

const DESKTOP_PROP = { type: 'string', description: 'The desktop id, as desktop_list answers it.' }
const TOOLS = [
  {
    name: 'desktop_list',
    description: 'The desktops this agent may lease, with their lease state.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'desktop_lease',
    description: 'Lease a desktop, or renew the lease this session holds.',
    inputSchema: {
      type: 'object',
      properties: { desktop: DESKTOP_PROP, ttlSeconds: { type: 'integer', minimum: 60, maximum: 28800, description: 'How long the lease lasts; default 1800 seconds.' } },
      required: ['desktop'],
    },
  },
  {
    name: 'desktop_release',
    description: 'End the lease this session holds on a desktop.',
    inputSchema: { type: 'object', properties: { desktop: DESKTOP_PROP }, required: ['desktop'] },
  },
  {
    name: 'desktop_tools',
    description: 'The leased desktop\'s MCP tools.',
    inputSchema: { type: 'object', properties: { desktop: DESKTOP_PROP }, required: ['desktop'] },
  },
  {
    name: 'desktop_call',
    description: 'Call one tool on the leased desktop.',
    inputSchema: {
      type: 'object',
      properties: { desktop: DESKTOP_PROP, tool: { type: 'string', description: 'The name of the tool, as desktop_tools answers it.' }, arguments: { type: 'object', description: 'The tool\'s arguments.' } },
      required: ['desktop', 'tool'],
    },
  },
]

const NO_KEY = (id) => `No lease key for ${id} in this session: lease the desktop with desktop_lease first.`

async function callTool(name, args) {
  if (!TOOLS.some((t) => t.name === name)) return failure('unknown_tool', `Unknown tool: ${name}`)
  if (!isLoopbackUrl(BASE)) return failure('not_loopback', 'The dashboard address is not a loopback address on this machine; nothing was sent.')
  let id = ''
  if (name !== 'desktop_list') {
    id = args.desktop
    if (typeof id !== 'string' || !DESKTOP_ID_RE.test(id)) return failure('bad_desktop_id', 'desktop must be a desktop id (lowercase letters, digits and hyphens, at most 64)')
  }
  switch (name) {
    case 'desktop_list': {
      const r = await request('GET', '/api/desktops')
      return r.ok ? text(r.data.desktops ?? []) : refused('desktop_list', r)
    }
    case 'desktop_lease': {
      const ttl = args.ttlSeconds
      if (ttl !== undefined && !Number.isInteger(ttl)) return failure('bad_ttl', 'ttlSeconds must be a whole number of seconds')
      const r = await request('POST', `/api/desktops/${id}/lease`, { body: ttl === undefined ? {} : { ttlSeconds: ttl } })
      if (!r.ok) return refused('desktop_lease', r)
      if (typeof r.data.leaseKey === 'string') keys.set(id, r.data.leaseKey)
      const answer = { desktop: id, renewed: r.data.renewed === true, lease: r.data.lease }
      if (r.data.renewed === true && !keys.has(id)) {
        answer.note = 'This session holds no lease key for this lease (an earlier session leased it): desktop_tools and desktop_call are refused until the lease ends or the owner revokes it.'
      }
      return text(answer)
    }
    case 'desktop_release': {
      const r = await request('POST', `/api/desktops/${id}/release`, { key: keys.get(id) })
      if (r.ok || r.code === 'not_holder') keys.delete(id)
      return r.ok ? text({ desktop: id, released: true }) : refused('desktop_release', r)
    }
    case 'desktop_tools': {
      const key = keys.get(id)
      if (!key) return failure('no_lease_key', NO_KEY(id))
      const r = await request('POST', `/api/desktops/${id}/tools`, { key })
      return r.ok ? text(r.data.tools ?? []) : refused('desktop_tools', r)
    }
    case 'desktop_call': {
      const key = keys.get(id)
      if (!key) return failure('no_lease_key', NO_KEY(id))
      const tool = args.tool
      if (typeof tool !== 'string' || tool === '') return failure('bad_tool', 'tool must be the name of a tool on the desktop')
      const a = args.arguments
      if (a !== undefined && (typeof a !== 'object' || a === null || Array.isArray(a))) return failure('bad_arguments', 'arguments must be a JSON object')
      const r = await request('POST', `/api/desktops/${id}/call`, { key, body: { name: tool, arguments: a === undefined ? {} : a } })
      if (!r.ok) return refused('desktop_call', r)
      const result = r.data.result
      return { content: Array.isArray(result?.content) ? result.content : [], ...(result?.isError === true ? { isError: true } : {}) }
    }
  }
  return failure('unknown_tool', `Unknown tool: ${name}`)
}

const server = new Server({ name: 'marveen-desktop', version: '1.0.0' }, { capabilities: { tools: {} } })

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }))
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  try {
    return await callTool(req.params.name, req.params.arguments ?? {})
  } catch {
    return failure('proxy_error', 'The desktop proxy failed on this request')
  }
})

try {
  await server.connect(new StdioServerTransport())
} catch {
  process.stderr.write('marveen-desktop: could not start\n')
  process.exit(1)
}
