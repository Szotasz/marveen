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
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { claimedAgentName, dashboardTokenFile, installSetting, isLoopbackUrl } from '../vault-dashboard-client.mjs'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const DESKTOP_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
const REQUEST_TIMEOUT_MS = 90_000
const BASE = (process.env.DESKTOP_PROXY_URL || `http://127.0.0.1:${installSetting(ROOT, 'WEB_PORT', '3420')}`).replace(/\/+$/, '')
const keys = new Map()

// Review #3357 item 6: the dashboard marks the desktop's text untrusted and names the marking in `envelope`. This
// proxy takes that marking off ONLY where this agent's PostToolUse envelope hook covers the tool, so the hook wraps the
// text exactly once. Anywhere else the dashboard's marking stays (wrapped twice: noisy, never bare). The settings file
// is the agent's own (agents/<name>/.claude/settings.json), read once; DESKTOP_PROXY_SETTINGS names another (tests).
const ENVELOPE_SCHEME = 'untrusted/1'
const ENVELOPE_SCRIPT = 'browser-content-notice.py'
const ENVELOPE_TOOL_PREFIX = 'mcp__marveen-desktop__'
let envelopeGroups = null

function agentEnvelopeGroups() {
  if (envelopeGroups) return envelopeGroups
  envelopeGroups = []
  const agent = claimedAgentName()
  const file = process.env.DESKTOP_PROXY_SETTINGS || (agent ? join(ROOT, 'agents', agent, '.claude', 'settings.json') : '')
  if (!file) return envelopeGroups
  try {
    const post = JSON.parse(readFileSync(file, 'utf-8'))?.hooks?.PostToolUse
    if (Array.isArray(post)) {
      envelopeGroups = post.filter((g) => Array.isArray(g?.hooks) && g.hooks.some((h) => typeof h?.command === 'string' && h.command.includes(ENVELOPE_SCRIPT)))
    }
  } catch { /* no settings: nothing covers the tool */ }
  return envelopeGroups
}

// Claude Code's PostToolUse matching, as agent-scaffold's envelopeToolsCovered() reads it: a missing, '' or '*'
// matcher matches every tool; a plain name list matches exact names split on | or ,; anything else is an unanchored
// regex, and an invalid one (or a non-string) matches nothing.
function matcherCovers(matcher, tool) {
  if (matcher === undefined || matcher === '' || matcher === '*') return true
  if (typeof matcher !== 'string') return false
  if (/^[a-zA-Z0-9_|, -]+$/.test(matcher)) return matcher.split(/[|,]/).map((n) => n.trim()).includes(tool)
  try { return new RegExp(matcher).test(tool) } catch { return false }
}

function hookCovers(tool) {
  return agentEnvelopeGroups().some((g) => matcherCovers(g.matcher, ENVELOPE_TOOL_PREFIX + tool))
}

function validEnvelope(env) {
  return env && env.scheme === ENVELOPE_SCHEME && typeof env.source === 'string' && /^[a-zA-Z0-9.:/_?&=%-]{1,160}$/.test(env.source) &&
    typeof env.nonce === 'string' && /^[0-9a-f]{8,64}$/.test(env.nonce) &&
    typeof env.sentinel === 'string' && /^\[\[SECURITY_TAG_REMOVED_[0-9a-f]{8}\]\]$/.test(env.sentinel)
}

// Only the exact marking this answer names comes off; any other text is left as it is. The answer's own sentinel
// goes back to a plain <untrusted> tag, so the hook still reports the forged frame the desktop text held.
function unwrapText(text, env) {
  const open = `<untrusted source="${env.source}" fetch-nonce="${env.nonce}">\n`
  const close = '\n</untrusted>'
  if (typeof text !== 'string' || text.length < open.length + close.length || !text.startsWith(open) || !text.endsWith(close)) return text
  return text.slice(open.length, text.length - close.length).split(env.sentinel).join('<untrusted>')
}

function unwrapDescriptions(node, env, depth = 0) {
  if (depth > 32) return node
  if (Array.isArray(node)) return node.map((n) => unwrapDescriptions(n, env, depth + 1))
  if (!node || typeof node !== 'object') return node
  const out = {}
  for (const [k, v] of Object.entries(node)) out[k] = k === 'description' && typeof v === 'string' ? unwrapText(v, env) : unwrapDescriptions(v, env, depth + 1)
  return out
}

/** The text the agent gets: unwrapped only for a valid envelope on a tool the agent's envelope hook covers. */
function unwrapForHook(tool, kind, value, env) {
  if (!validEnvelope(env) || !hookCovers(tool)) return value
  if (kind === 'tools') return unwrapDescriptions(value, env)
  return Array.isArray(value) ? value.map((b) => (b && b.type === 'text' ? { ...b, text: unwrapText(b.text, env) } : b)) : value
}

async function request(method, path, { body, key } = {}) {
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
      return r.ok ? text(unwrapForHook('desktop_tools', 'tools', r.data.tools ?? [], r.data.envelope)) : refused('desktop_tools', r)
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
      const content = Array.isArray(result?.content) ? unwrapForHook('desktop_call', 'call', result.content, r.data.envelope) : []
      return { content, ...(result?.isError === true ? { isError: true } : {}) }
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
