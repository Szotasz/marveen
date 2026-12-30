// Promise log v1, the marveen-dashboard MCP tools. In this tracked base that server IS the relay shim
// (scripts/codex-relay/mcp-shim.mjs), which holds no secret and spools every call for the relay daemon
// (scripts/codex-relay/relay.mjs) -- the only side that holds the agent's credential. So these start the REAL
// shim and the REAL relay on a temp spool, in front of a local fake dashboard that answers the promise API the
// way the backend defines it, and check the whole path: tool call -> request file -> relay -> upstream call ->
// answer. What matters most: the promiser is the relay's credential, never a tool argument; a wrong argument is
// -32602 and no request file at all; a raw request that names another agent, or a malformed one, is refused
// before any upstream call; and the credential appears in none of the places an agent can read.
import { describe, it, expect } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer, type Server, type IncomingMessage } from 'node:http'
import { type AddressInfo } from 'node:net'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const RELAY_MJS = fileURLToPath(new URL('../../scripts/codex-relay/relay.mjs', import.meta.url))
const MCP_SHIM_MJS = fileURLToPath(new URL('../../scripts/codex-relay/mcp-shim.mjs', import.meta.url))
// Role-like labels for the two principals: the agent the relay and the shim act for, and the main agent that
// the shared dashboard credential acts as.
const AGENT = 'scout'
const MAIN = 'coordinator'
const T = 60_000
const NOW = 1_800_000_000

async function waitFor<T>(probe: () => T | null | undefined | false, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = probe()
    if (value) return value as T
    if (Date.now() >= deadline) throw new Error('waitFor timed out')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

function exited(child: ChildProcess): Promise<number | null> {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode)
  if (child.signalCode !== null) return Promise.resolve(null)
  return new Promise(resolve => child.on('exit', code => resolve(code)))
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** A port nothing listens on: the relay's fetch to it fails, like a dashboard that is down. */
async function closedPort(): Promise<number> {
  const srv = createServer()
  await new Promise<void>((resolve) => { srv.listen(0, '127.0.0.1', resolve) })
  const p = (srv.address() as AddressInfo).port
  await new Promise(resolve => srv.close(resolve))
  return p
}

function allFilesUnder(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...allFilesUnder(path))
    else out.push(path)
  }
  return out
}

// ---- the fake dashboard --------------------------------------------------------

interface Up { method: string; url: string; headers: IncomingMessage['headers']; body: string }
interface Answer { status: number; body: unknown }
interface Row {
  id: string; agent: string; to_whom: string; what: string; due_at: number; card_id: string | null
  status: 'open' | 'done' | 'withdrawn'; close_reason: string | null; created_at: number; updated_at: number
}

/**
 * The promise API as the backend defines it, in miniature. WHO the caller is comes from the credential alone: a
 * per-agent token is that agent, the shared token is the main agent -- which refuses an X-Agent-Id naming anyone
 * else. The body's agent / agent_id / from are ignored, a row is closed only by the agent that made it, and the
 * same close again is answered 200 with the row as it is.
 */
function promiseApi(agentsByToken: Map<string, string>) {
  const rows = new Map<string, Row>()
  let seq = 0
  const json = (status: number, body: unknown): Answer => ({ status, body })
  const handle = (up: Up): Answer => {
    const url = new URL(up.url, 'http://dashboard')
    const caller = agentsByToken.get((up.headers.authorization ?? '').replace(/^Bearer /, ''))
    if (!caller) return json(401, { error: 'Unauthorized' })
    const own = caller !== MAIN // a per-agent credential, i.e. not the shared one
    const body: Record<string, unknown> = up.body ? JSON.parse(up.body) : {}
    if (up.method === 'POST' && url.pathname === '/api/promises') {
      const claimed = String(up.headers['x-agent-id'] ?? '').trim()
      if (!own && claimed !== '' && claimed !== MAIN) return json(403, { error: 'refused', agent: MAIN, main_agent: MAIN, rule: 'agent-identity-binding' })
      if (typeof body.to_whom !== 'string' || typeof body.what !== 'string' || typeof body.due_at !== 'number') return json(400, { error: 'Invalid promise request' })
      const id = (++seq).toString(16).padStart(8, '0')
      const row: Row = {
        id, agent: caller, to_whom: body.to_whom, what: body.what, due_at: body.due_at, card_id: (body.card_id as string | null | undefined) ?? null,
        status: 'open', close_reason: null, created_at: NOW, updated_at: NOW,
      }
      rows.set(id, row)
      return json(201, { promise: row })
    }
    const item = /^\/api\/promises\/([0-9a-f]{8})$/.exec(url.pathname)
    if (up.method === 'PUT' && item) {
      const row = rows.get(item[1])
      if (!row) return json(404, { error: 'Promise not found' })
      if (row.agent !== caller) return json(403, { error: 'refused', agent: caller, main_agent: MAIN, rule: 'agent-identity-binding' })
      if (row.status !== 'open') {
        return row.status === body.status && row.close_reason === String(body.close_reason).trim()
          ? json(200, { promise: row })
          : json(409, { error: 'Promise already closed' })
      }
      row.status = body.status as Row['status']
      row.close_reason = String(body.close_reason).trim()
      row.updated_at = NOW
      return json(200, { promise: row })
    }
    if (up.method === 'GET' && url.pathname === '/api/promises') {
      const status = url.searchParams.get('status') ?? 'open'
      return json(200, [...rows.values()].filter(row => row.status === status && (!own || row.agent === caller)))
    }
    return json(404, { error: `no route ${up.method} ${url.pathname}` })
  }
  return { handle, seed: (row: Row) => { rows.set(row.id, row) } }
}

// ---- the shim ------------------------------------------------------------------

interface Reply { jsonrpc: string; id: number; result?: unknown; error?: { code: number; message: string } }
type Result = { content: Array<{ type: string; text: string }>; isError?: boolean }

interface Shim {
  /** tools/call; `arguments` is left out of the frame altogether when none is given. */
  call: (name: string, args?: unknown) => Promise<Reply>
  request: (method: string, params?: unknown) => Promise<Reply>
  requestsDir: string
  stdout: () => string
  stderr: () => string
}

/** The real shim on a spool directory. `env` is its whole environment: two variables and no credential. */
async function withShim(env: Record<string, string>, relayDir: string, fn: (shim: Shim) => Promise<void>): Promise<void> {
  const requestsDir = join(relayDir, 'requests')
  mkdirSync(requestsDir, { recursive: true })
  mkdirSync(join(relayDir, 'responses'), { recursive: true })
  const child = spawn(process.execPath, [MCP_SHIM_MJS], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  let buffer = '', transcript = '', stderrText = ''
  const queue: Reply[] = []
  const waiters: Array<(reply: Reply) => void> = []
  child.stdout.on('data', chunk => {
    buffer += chunk
    let nl
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      transcript += `${line}\n`
      if (!line) continue
      const reply = JSON.parse(line) as Reply
      const waiter = waiters.shift()
      if (waiter) waiter(reply)
      else queue.push(reply)
    }
  })
  child.stderr.on('data', chunk => { stderrText += chunk })
  const next = (): Promise<Reply> => new Promise((resolve, reject) => {
    if (queue.length) return resolve(queue.shift()!)
    const timer = setTimeout(() => reject(new Error('the shim did not answer in 20 s')), 20_000)
    waiters.push(reply => { clearTimeout(timer); resolve(reply) })
  })
  let nextId = 0
  const request = (method: string, params?: unknown): Promise<Reply> => {
    const id = ++nextId
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) })}\n`)
    return next()
  }
  try {
    const init = await request('initialize')
    expect((init.result as { serverInfo: { name: string } }).serverInfo.name).toBe('marveen-dashboard-relay-shim')
    await fn({
      call: (name, args) => (args === undefined ? request('tools/call', { name }) : request('tools/call', { name, arguments: args })),
      request,
      requestsDir,
      stdout: () => transcript,
      stderr: () => stderrText,
    })
  } finally {
    child.kill()
    await exited(child)
  }
}

// ---- the shim in front of the real relay ----------------------------------------

interface Res { id: string; status: number; error?: string; body?: unknown }
type Raw = { method: string; path: string; body?: unknown }
type AuditLine = Record<string, unknown>

interface Stack extends Shim {
  raw: (method: string, path: string, body?: unknown) => Promise<Res>
  rawMany: (reqs: Raw[]) => Promise<Res[]>
  /** Every request the dashboard received, in order. */
  seen: Up[]
  seed: (row: Row) => void
  /** Answers the dashboard with this instead of the promise API. */
  override: (handler: ((up: Up) => Answer) | null) => void
  token: string
  sharedToken: string
  relayDir: string
  auditPath: string
  audit: () => AuditLine[]
  /** The audit log once it holds `count` lines: the relay answers a request first and appends its audit line after. */
  settledAudit: (count: number) => Promise<AuditLine[]>
  relayOutput: () => string
  relayArgv: string[]
}

/**
 * The real shim AND the real relay, on a temp spool, in front of the fake dashboard. The credential is generated
 * here and written to a file OUTSIDE the spool; the relay is given that file path, never the value.
 */
async function withStack(fn: (h: Stack) => Promise<void>, opts: { dashboardDown?: boolean } = {}): Promise<void> {
  const work = mkdtempSync(join(tmpdir(), 'marveen-promise-mcp-'))
  const relayDir = join(work, 'spool', AGENT)
  // the relay insists that the parent of its spool is a real directory (it refuses to start otherwise)
  mkdirSync(dirname(relayDir), { recursive: true })
  const tokenFile = join(work, 'credentials', `${AGENT}.token`)
  const auditPath = join(work, 'audit.log')
  mkdirSync(dirname(tokenFile), { recursive: true })
  const token = `tok-${randomBytes(16).toString('hex')}`
  const sharedToken = `tok-${randomBytes(16).toString('hex')}`
  writeFileSync(tokenFile, `${token}\n`)
  const api = promiseApi(new Map([[token, AGENT], [sharedToken, MAIN]]))

  const seen: Up[] = []
  let override: ((up: Up) => Answer) | null = null
  const server: Server = createServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      const up: Up = { method: req.method!, url: req.url!, headers: req.headers, body }
      seen.push(up)
      const answer = override ? override(up) : api.handle(up)
      res.writeHead(answer.status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(answer.body))
    })
  })
  const processes: ChildProcess[] = [] // what the finally below has to stop
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
    const url = opts.dashboardDown ? `http://127.0.0.1:${await closedPort()}` : `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const relayArgv = [RELAY_MJS, '--agent', AGENT, '--relay-dir', relayDir, '--token-file', tokenFile, '--dashboard-url', url, '--audit-log', auditPath]
    const daemon = spawn(process.execPath, relayArgv, { stdio: ['ignore', 'pipe', 'pipe'] })
    processes.push(daemon)
    let relayOut = ''
    daemon.stdout.on('data', c => { relayOut += c })
    daemon.stderr.on('data', c => { relayOut += c })
    await waitFor(() => (existsSync(join(relayDir, 'relay.ready')) ? readFileSync(join(relayDir, 'relay.ready'), 'utf-8').trim() === String(daemon.pid) : false))
    const requestsDir = join(relayDir, 'requests')
    const responsesDir = join(relayDir, 'responses')
    let n = 0
    // A raw request the way a sandboxed process could write one: a file in requests/, published by a rename the
    // way the shim does it (the daemon only picks up names ending in .json, never a partly written file).
    const collect = (id: string) => waitFor(() => (existsSync(join(responsesDir, `${id}.json`)) ? JSON.parse(readFileSync(join(responsesDir, `${id}.json`), 'utf-8')) as Res : null)) as Promise<Res>
    const put = (id: string, req: Raw) => {
      const path = join(requestsDir, `${id}.json`)
      writeFileSync(`${path}.tmp`, JSON.stringify({ id, ...req }))
      renameSync(`${path}.tmp`, path)
    }
    const rawMany = async (reqs: Raw[]) => {
      const ids = reqs.map(() => `m-${String(n++).padStart(4, '0')}`)
      ids.forEach((id, i) => put(id, reqs[i]))
      return Promise.all(ids.map(collect))
    }
    const raw = async (method: string, path: string, body?: unknown) => {
      const id = `r-${String(n++).padStart(4, '0')}`
      put(id, { method, path, body })
      return collect(id)
    }
    const audit = (): AuditLine[] => (existsSync(auditPath) ? readFileSync(auditPath, 'utf-8').split('\n').filter(Boolean).map(line => JSON.parse(line) as AuditLine) : [])
    await withShim({ MARVEEN_AGENT_NAME: AGENT, MARVEEN_RELAY_DIR: relayDir }, relayDir, async (shim) => {
      await fn({
        ...shim, raw, rawMany, seen, seed: api.seed, token, sharedToken, relayDir, auditPath, relayArgv, audit,
        override: handler => { override = handler },
        settledAudit: async count => {
          await waitFor(() => audit().length >= count)
          return audit()
        },
        relayOutput: () => relayOut,
      })
    })
  } finally {
    for (const child of processes) {
      child.kill('SIGTERM')
      await exited(child)
    }
    await new Promise(resolve => server.close(resolve))
    rmSync(work, { recursive: true, force: true })
  }
}

// ---- helpers for the assertions ------------------------------------------------

const resultOf = (reply: Reply): Result => reply.result as Result
const textOf = (reply: Reply): string => resultOf(reply).content[0]!.text
const isError = (reply: Reply): boolean => resultOf(reply).isError === true
const bodyOf = (up: Up) => JSON.parse(up.body) as Record<string, unknown>
const row = (over: Partial<Row> = {}): Row => ({
  id: '0a1b2c3d', agent: AGENT, to_whom: 'ops-lead', what: 'send the report', due_at: 1_893_456_000, card_id: null,
  status: 'open', close_reason: null, created_at: 1_893_000_000, updated_at: 1_893_000_000, ...over,
})
const ADD_ARGS = { to_whom: 'ops-lead', what: 'Send the weekly report', due_at: 1_893_456_000 }
/** The relay's answer to a raw request that it refused, or that the dashboard answered. */
const failedText = (status: number, answer: unknown) => `relay ${status}: ${JSON.stringify(answer)}`

describe('marveen-dashboard MCP tools: the promise log', () => {
  it('promise_tools_are_listed_with_exact_schemas', async () => {
    const work = mkdtempSync(join(tmpdir(), 'marveen-promise-mcp-list-'))
    try {
      await withShim({ MARVEEN_AGENT_NAME: AGENT, MARVEEN_RELAY_DIR: work }, work, async ({ request }) => {
        const listed = await request('tools/list')
        type Tool = { name: string; description: string; inputSchema: Record<string, unknown> }
        const tools = (listed.result as { tools: Tool[] }).tools
        // the eight that existed, in their order, then the three promise tools in order, then the two Gromzo tools
        // (CODEXGROMZOCH1213)
        expect(tools.map(tool => tool.name)).toEqual([
          'marveen_kanban_query', 'marveen_kanban_comment_post', 'marveen_kanban_move', 'marveen_memory_save',
          'marveen_memory_search', 'marveen_memory_retract', 'marveen_daily_log_append', 'marveen_inter_agent_message',
          'marveen_promise_add', 'marveen_promise_close', 'marveen_promise_list',
          'marveen_gromzo_reply', 'marveen_gromzo_typing',
          'marveen_telegram_reply', 'marveen_telegram_typing',
        ])
        // sha256 of the JSON of those eight definitions as they were committed before the promise log: a name,
        // a description or a field changed on any of them changes this
        expect(createHash('sha256').update(JSON.stringify(tools.slice(0, 8))).digest('hex'))
          .toBe('c6307989c2b8c17d7e65ab66c716fe68d9b4837836d0b6e441b5f04fa2e766ad')

        const described = expect.stringMatching(/\S/)
        const [add, close, list] = tools.slice(8, 11)
        expect(add.inputSchema).toEqual({
          type: 'object',
          additionalProperties: false,
          properties: {
            to_whom: { type: 'string', description: described },
            what: { type: 'string', description: described },
            due_at: { type: 'integer', minimum: 0, maximum: 253402300799, description: described },
            card_id: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$', description: described },
          },
          required: ['to_whom', 'what', 'due_at'],
        })
        expect(close.inputSchema).toEqual({
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', pattern: '^[0-9a-f]{8}$', description: described },
            status: { type: 'string', enum: ['done', 'withdrawn'], description: described },
            close_reason: { type: 'string', description: described },
          },
          required: ['id', 'status', 'close_reason'],
        })
        expect(list.inputSchema).toEqual({
          type: 'object',
          additionalProperties: false,
          properties: { status: { type: 'string', enum: ['open', 'done', 'withdrawn'], description: described } },
        })
        // no tool takes an agent: who promises is the agent the server runs for; the card is optional
        for (const tool of tools.slice(8)) {
          expect(Object.keys(tool.inputSchema['properties'] as object)).not.toContain('agent')
          expect(Object.keys(tool.inputSchema['properties'] as object)).not.toContain('agent_id')
          expect(Object.keys(tool.inputSchema['properties'] as object)).not.toContain('from')
          expect(tool.inputSchema['additionalProperties']).toBe(false)
        }
        // the descriptions say what each tool does -- record, close, list, and explicitly -- and that the
        // promise notices are internal: never an automatic message to a human
        expect(add.description).toMatch(/^POST \/api\/promises\b/)
        expect(add.description).toMatch(/record/i)
        expect(add.description).toMatch(/explicit/i)
        expect(add.description).toContain('MARVEEN_AGENT_NAME')
        expect(close.description).toMatch(/^PUT \/api\/promises\b/)
        expect(close.description).toMatch(/close/i)
        expect(list.description).toMatch(/^GET \/api\/promises\b/)
        expect(list.description).toMatch(/list/i)
        expect(list.description).toMatch(/open/i)
        for (const tool of tools.slice(8, 11)) {
          expect(tool.description).toMatch(/internal/i)
          expect(tool.description).toMatch(/never/i)
          expect(tool.description).toMatch(/human/)
        }
      })
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }, T)

  it('promise_mcp_add_pins_identity', async () => {
    await withStack(async (h) => {
      const what = '  Send the "weekly" report `now` $(y) é\nsecond line  '
      // the caller names three other identities and adds a field of its own: none of it may count
      const reply = await h.call('marveen_promise_add', {
        ...ADD_ARGS, what, card_id: 'CARD-1', agent: MAIN, agent_id: MAIN, from: MAIN, author: MAIN, scope: 'fleet',
      })
      expect(h.seen).toHaveLength(1)
      const [up] = h.seen
      expect([up.method, up.url]).toEqual(['POST', '/api/promises'])
      // only the copied fields reach the upstream body: the original text, untrimmed, and no identity
      expect(bodyOf(up)).toEqual({ to_whom: 'ops-lead', what, due_at: 1_893_456_000, card_id: 'CARD-1' })
      for (const key of ['agent', 'agent_id', 'from', 'author', 'scope']) expect(up.body).not.toContain(`"${key}"`)
      // the identity is the relay's: its agent in X-Agent-Id, its credential in Authorization
      expect(up.headers['x-agent-id']).toBe(AGENT)
      expect(up.headers.authorization).toBe(`Bearer ${h.token}`)
      // the upstream 201 {promise} is a successful result carrying that answer
      expect(reply.error).toBeUndefined()
      expect(isError(reply)).toBe(false)
      expect(reply.result).toEqual({ content: [{ type: 'text', text: textOf(reply) }] })
      expect(JSON.parse(textOf(reply))).toEqual({
        promise: {
          id: '00000001', agent: AGENT, to_whom: 'ops-lead', what, due_at: 1_893_456_000, card_id: 'CARD-1',
          status: 'open', close_reason: null, created_at: NOW, updated_at: NOW,
        },
      })

      // without card_id the field is absent (not null); the deadline is a number, 0 included
      const second = await h.call('marveen_promise_add', { to_whom: 'release-captain', what: 'x', due_at: 0 })
      expect(bodyOf(h.seen[1])).toEqual({ to_whom: 'release-captain', what: 'x', due_at: 0 })
      const created = JSON.parse(textOf(second)) as { promise: Row }
      expect([created.promise.id, created.promise.agent, created.promise.due_at, created.promise.card_id]).toEqual(['00000002', AGENT, 0, null])

      // nothing else was called on the dashboard, and each call was the relay's own
      expect(h.seen.map(up => `${up.method} ${up.url}`)).toEqual(['POST /api/promises', 'POST /api/promises'])
      for (const up of h.seen) expect(up.headers.authorization).toBe(`Bearer ${h.token}`)
      expect((await h.settledAudit(2)).map(line => [line['route'], line['decision'], line['status']])).toEqual([['promise.add', 'forwarded', 201], ['promise.add', 'forwarded', 201]])
    })
  }, T)

  it('promise_mcp_close_uses_put', async () => {
    await withStack(async (h) => {
      // an open promise of this very agent, filed through the same path
      const filed = (JSON.parse(textOf(await h.call('marveen_promise_add', ADD_ARGS))) as { promise: Row }).promise
      const reason = '  Sent on Friday `x` "y"  '
      const closed = await h.call('marveen_promise_close', { id: filed.id, status: 'done', close_reason: reason, agent: MAIN })
      const put = h.seen.at(-1)!
      expect([put.method, put.url]).toEqual(['PUT', `/api/promises/${filed.id}`]) // PUT, never the POST of the other writes
      expect(bodyOf(put)).toEqual({ status: 'done', close_reason: reason }) // the original text; the server trims
      expect([put.headers['x-agent-id'], put.headers.authorization]).toEqual([AGENT, `Bearer ${h.token}`])
      expect(closed.result).toEqual({
        content: [{ type: 'text', text: JSON.stringify({ promise: { ...filed, status: 'done', close_reason: 'Sent on Friday `x` "y"', updated_at: NOW } }) }],
      })
      expect(isError(closed)).toBe(false)
      // withdrawn is the other closure
      const other = (JSON.parse(textOf(await h.call('marveen_promise_add', { ...ADD_ARGS, what: 'review the draft' }))) as { promise: Row }).promise
      const withdrawn = await h.call('marveen_promise_close', { id: other.id, status: 'withdrawn', close_reason: 'taken back', from: MAIN })
      expect([h.seen.at(-1)!.method, h.seen.at(-1)!.url, bodyOf(h.seen.at(-1)!)]).toEqual(['PUT', `/api/promises/${other.id}`, { status: 'withdrawn', close_reason: 'taken back' }])
      expect(isError(withdrawn)).toBe(false)

      // another agent's promise, an unknown id, a close that contradicts the one made: each is an error result
      // that carries the server's own status and answer
      h.seed(row({ id: 'aaaaaaaa', agent: 'archivist' }))
      const refused = async (args: Record<string, unknown>, status: number, answer: unknown) => {
        const before = h.seen.length
        const reply = await h.call('marveen_promise_close', args)
        expect(reply.result, JSON.stringify(args)).toEqual({ isError: true, content: [{ type: 'text', text: failedText(status, answer) }] })
        expect(reply.error, JSON.stringify(args)).toBeUndefined() // a tool result, as the other tools report a failed call
        expect(h.seen.slice(before).map(up => [up.method, up.url]), JSON.stringify(args)).toEqual([['PUT', `/api/promises/${args.id}`]])
      }
      await refused({ id: 'aaaaaaaa', status: 'done', close_reason: 'not mine to close' }, 403,
        { error: 'refused', agent: AGENT, main_agent: MAIN, rule: 'agent-identity-binding' })
      await refused({ id: 'ffffffff', status: 'done', close_reason: 'no such promise' }, 404, { error: 'Promise not found' })
      await refused({ id: filed.id, status: 'withdrawn', close_reason: 'another way' }, 409, { error: 'Promise already closed' })
      // the same close again is no error: the server answers 200 with the row as it is
      const again = await h.call('marveen_promise_close', { id: filed.id, status: 'done', close_reason: reason })
      expect(isError(again)).toBe(false)
      // every promise call so far: two POSTs to file, and PUTs -- a close is never read first, never a POST
      expect(h.seen.filter(up => up.url.startsWith('/api/promises/') && up.method !== 'PUT')).toEqual([])
      expect(h.seen.filter(up => up.method === 'GET')).toEqual([])
      expect(h.seen.filter(up => up.method === 'POST').map(up => up.url)).toEqual(['/api/promises', '/api/promises'])
      for (const up of h.seen) expect([up.headers['x-agent-id'], up.headers.authorization]).toEqual([AGENT, `Bearer ${h.token}`])
    })
  }, T)

  it('promise_mcp_list_is_pinned', async () => {
    await withStack(async (h) => {
      const own = [
        row({ id: '0000000a', due_at: 1_893_456_000, created_at: 1 }),
        row({ id: '0000000b', to_whom: 'release-captain', what: 'review the draft', due_at: 1_893_500_000, card_id: 'CARD-1', created_at: 2 }),
      ]
      const foreign = row({ id: '0000000c', agent: 'archivist', what: 'someone else\'s promise' })
      const done = row({ id: '0000000d', status: 'done', close_reason: 'kept' })
      const withdrawn = row({ id: '0000000e', status: 'withdrawn', close_reason: 'taken back' })
      for (const r of [foreign, withdrawn, done, ...own]) h.seed(r)
      // the status asked for, and what a listing that names other agents looks like
      const cases: Array<[unknown, string, Row[]]> = [
        [undefined, 'open', own],
        [{}, 'open', own],
        [{ status: 'open' }, 'open', own],
        [{ status: 'done' }, 'done', [done]],
        [{ status: 'withdrawn' }, 'withdrawn', [withdrawn]],
        [{ status: 'done', agent: MAIN, agent_id: MAIN, from: MAIN }, 'done', [done]],
        [{ agent: 'archivist', agent_id: 'archivist', from: 'archivist', scope: 'fleet' }, 'open', own],
      ]
      for (const [args, status, expected] of cases) {
        const reply = await h.call('marveen_promise_list', args)
        const up = h.seen.at(-1)!
        // one GET of the relay's own agent and the status asked for, and no body
        expect([up.method, up.url, up.body], JSON.stringify(args) ?? 'no arguments')
          .toEqual(['GET', `/api/promises?agent=${AGENT}&status=${status}`, ''])
        expect(up.headers['x-agent-id'], JSON.stringify(args)).toBe(AGENT)
        expect(up.headers.authorization).toBe(`Bearer ${h.token}`)
        // the bare array of the upstream as the tool's text: nothing wrapped, filtered or reformatted
        expect(reply).toEqual({ jsonrpc: '2.0', id: expect.any(Number), result: { content: [{ type: 'text', text: JSON.stringify(expected) }] } })
      }
      expect(h.seen).toHaveLength(cases.length)
      expect((await h.settledAudit(cases.length)).map(line => line['route'])).toEqual(cases.map(() => 'promise.list'))
      // the first call had no `arguments` member at all, and listed the open promises
      expect(JSON.parse(textOf(await h.call('marveen_promise_list')))).toEqual(own)
      expect(h.seen.at(-1)!.url).toBe(`/api/promises?agent=${AGENT}&status=open`)
    })
  }, T)

  it('promise_mcp_rejects_invalid_parameters_without_spooling', async () => {
    await withStack(async (h) => {
      const add = { ...ADD_ARGS }
      const close = { id: '0a1b2c3d', status: 'done', close_reason: 'kept' }
      const invalid: Array<[string, unknown]> = [
        // (a missing or malformed MARVEEN_AGENT_NAME is checked below, on its own shims)
        ['marveen_promise_add', undefined], ['marveen_promise_add', {}],
        ['marveen_promise_add', { to_whom: 'ops-lead', what: 'x' }], ['marveen_promise_add', { what: 'x', due_at: 1 }],
        // to_whom: a non-empty string of at most 256 bytes once trimmed
        ['marveen_promise_add', { ...add, to_whom: '' }], ['marveen_promise_add', { ...add, to_whom: ' \u3000 ' }],
        ['marveen_promise_add', { ...add, to_whom: 5 }], ['marveen_promise_add', { ...add, to_whom: null }],
        ['marveen_promise_add', { ...add, to_whom: ['ops-lead'] }], ['marveen_promise_add', { ...add, to_whom: 'a\0b' }],
        ['marveen_promise_add', { ...add, to_whom: 'x'.repeat(257) }], ['marveen_promise_add', { ...add, to_whom: 'é'.repeat(129) }],
        // what: at most 8192 bytes once trimmed
        ['marveen_promise_add', { ...add, what: '' }], ['marveen_promise_add', { ...add, what: 5 }], ['marveen_promise_add', { ...add, what: null }],
        ['marveen_promise_add', { ...add, what: 'a\0b' }], ['marveen_promise_add', { ...add, what: 'x'.repeat(8193) }],
        ['marveen_promise_add', { ...add, what: 'é'.repeat(4097) }],
        // due_at: a whole number of seconds, 0..253402300799
        ['marveen_promise_add', { ...add, due_at: '1' }], ['marveen_promise_add', { ...add, due_at: -1 }],
        ['marveen_promise_add', { ...add, due_at: 1.5 }], ['marveen_promise_add', { ...add, due_at: 253402300800 }],
        ['marveen_promise_add', { ...add, due_at: null }], ['marveen_promise_add', { ...add, due_at: 1e21 }],
        ['marveen_promise_add', { ...add, due_at: true }], ['marveen_promise_add', { ...add, due_at: '1893456000' }],
        // card_id: a string, or absent -- null is not accepted here, unlike the raw route
        ['marveen_promise_add', { ...add, card_id: null }], ['marveen_promise_add', { ...add, card_id: 5 }],
        ['marveen_promise_add', { ...add, card_id: '' }], ['marveen_promise_add', { ...add, card_id: 'a/b' }],
        ['marveen_promise_add', { ...add, card_id: 'x'.repeat(65) }], ['marveen_promise_add', { ...add, card_id: ['CARD-1'] }],
        // the close: an eight-lowercase-hex id, done or withdrawn, and a reason of at most 2000 bytes
        ['marveen_promise_close', undefined], ['marveen_promise_close', {}], ['marveen_promise_close', { id: '0a1b2c3d' }],
        ['marveen_promise_close', { status: 'done', close_reason: 'kept' }],
        ['marveen_promise_close', { ...close, id: 'A1B2C3D4' }], ['marveen_promise_close', { ...close, id: 'a1b2c3d' }],
        ['marveen_promise_close', { ...close, id: '0a1b2c3d4e' }], ['marveen_promise_close', { ...close, id: 5 }], ['marveen_promise_close', { ...close, id: null }],
        ['marveen_promise_close', { ...close, id: '../0a1b2c3d' }], ['marveen_promise_close', { ...close, id: '%61bcd1234' }],
        ['marveen_promise_close', { ...close, status: 'open' }], ['marveen_promise_close', { ...close, status: 'DONE' }],
        ['marveen_promise_close', { ...close, status: 5 }], ['marveen_promise_close', { id: '0a1b2c3d', status: 'done' }],
        ['marveen_promise_close', { ...close, close_reason: '' }], ['marveen_promise_close', { ...close, close_reason: 5 }],
        ['marveen_promise_close', { ...close, close_reason: null }], ['marveen_promise_close', { ...close, close_reason: 'a\0b' }],
        ['marveen_promise_close', { ...close, close_reason: 'x'.repeat(2001) }], ['marveen_promise_close', { ...close, close_reason: 'ő'.repeat(1001) }],
        // the list: nothing but an optional status
        ['marveen_promise_list', { status: 'OPEN' }], ['marveen_promise_list', { status: null }], ['marveen_promise_list', { status: '' }],
        ['marveen_promise_list', { status: 0 }], ['marveen_promise_list', { status: ['open'] }], ['marveen_promise_list', { status: 'done ' }],
        // `arguments` itself has to be an object when it is supplied
        ['marveen_promise_list', null], ['marveen_promise_list', []], ['marveen_promise_list', 'open'], ['marveen_promise_list', 5], ['marveen_promise_list', true],
        ['marveen_promise_add', null], ['marveen_promise_add', [ADD_ARGS]], ['marveen_promise_add', 'x'], ['marveen_promise_close', ['0a1b2c3d']],
      ]
      for (const [name, args] of invalid) {
        const reply = await h.call(name, args)
        expect(reply.result, `${name} ${JSON.stringify(args) ?? 'no arguments'}`).toBeUndefined()
        expect(reply.error?.code, `${name} ${JSON.stringify(args) ?? 'no arguments'}`).toBe(-32602)
      }
      const nothingSpooled = async () => {
        // A request file that was written would either rest here or have been claimed by the relay, which
        // audits every request it handles and forwards or refuses it. A few poll ticks pass first.
        await sleep(600)
        expect(readdirSync(h.requestsDir)).toEqual([])
        expect(h.seen).toEqual([])
        expect(h.audit()).toEqual([])
      }
      await nothingSpooled()

      // the same on shims whose MARVEEN_AGENT_NAME is missing or is not an agent name: the promiser would be
      // unknown. They share this spool, so anything they wrote would be forwarded and show below.
      const noAgent: Array<Record<string, string>> = [
        { MARVEEN_RELAY_DIR: h.relayDir },
        { MARVEEN_AGENT_NAME: '', MARVEEN_RELAY_DIR: h.relayDir },
        { MARVEEN_AGENT_NAME: 'Bad Agent', MARVEEN_RELAY_DIR: h.relayDir },
        { MARVEEN_AGENT_NAME: '-scout', MARVEEN_RELAY_DIR: h.relayDir },
        { MARVEEN_AGENT_NAME: 'a'.repeat(65), MARVEEN_RELAY_DIR: h.relayDir },
      ]
      for (const env of noAgent) {
        await withShim(env, h.relayDir, async (other) => {
          for (const [name, args] of [['marveen_promise_add', add], ['marveen_promise_close', close], ['marveen_promise_list', undefined]] as const) {
            const reply = await other.call(name, args)
            expect(reply.error?.code, JSON.stringify(env) + name).toBe(-32602)
            expect(reply.result, JSON.stringify(env) + name).toBeUndefined()
          }
          expect(readdirSync(h.requestsDir)).toEqual([])
        })
      }
      await nothingSpooled()

      // the shim is alive and the spool works: a valid call goes through after all those refusals
      const ok = await h.call('marveen_promise_list')
      expect([isError(ok), textOf(ok)]).toEqual([false, '[]'])
      expect(h.seen.map(up => `${up.method} ${up.url}`)).toEqual([`GET /api/promises?agent=${AGENT}&status=open`])
      expect((await h.settledAudit(1)).map(line => [line['route'], line['decision']])).toEqual([['promise.list', 'forwarded']])
    })
  }, T)
})

describe('relay.mjs: the three promise routes', () => {
  const add = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ to_whom: 'ops-lead', what: 'send the report', due_at: 1_893_456_000, ...over })
  const close = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ status: 'done', close_reason: 'kept', ...over })

  it('promise_relay_rejects_raw_scope_spoofing', async () => {
    await withStack(async (h) => {
      const seeded = row()
      h.seed(seeded)
      // [method, path, body, answer]: a refusal is 403 for an identity or a route, 400 for a schema or a request
      // that cannot even be parsed.
      const cases: Array<[string, string, unknown, number, string]> = [
        // listing: another agent's scope is an identity refusal; a malformed query is a schema refusal, whatever
        // else the query says; nothing is ever fetched unscoped
        ['GET', '/api/promises?agent=other', undefined, 403, 'identity mismatch'],
        ['GET', `/api/promises?agent=${MAIN}`, undefined, 403, 'identity mismatch'],
        ['GET', '/api/promises?agent=other&status=open', undefined, 403, 'identity mismatch'],
        ['GET', '/api/promises?agent=other&status=done', undefined, 403, 'identity mismatch'],
        ['GET', '/api/promises?agent=other&agent=other', undefined, 400, 'schema: agent'],
        ['GET', `/api/promises?agent=other&agent=${AGENT}`, undefined, 400, 'schema: agent'],
        ['GET', '/api/promises?agent=other&status=OPEN', undefined, 400, 'schema: status'],
        ['GET', '/api/promises?agent=other&foo=1', undefined, 400, 'schema: foo'],
        ['GET', '/api/promises?agent=other&status=', undefined, 400, 'schema: status'],
        ['GET', '/api/promises?agent=Bad%20Agent&status=done', undefined, 400, 'schema: agent'],
        ['GET', '/api/promises?agent=', undefined, 400, 'schema: agent'],
        ['GET', '/api/promises?status=', undefined, 400, 'schema: status'],
        ['GET', '/api/promises?status=open&status=done', undefined, 400, 'schema: status'],
        [`GET`, `/api/promises?agent=${AGENT}&agent=${AGENT}&status=open`, undefined, 400, 'schema: agent'],
        ['GET', '/api/promises?agent_id=other', undefined, 400, 'schema: agent_id'],
        ['GET', '/api/promises?from=other', undefined, 400, 'schema: from'],
        ['GET', '/api/promises?assignee=other&limit=5', undefined, 400, 'schema: assignee'],
        ['GET', '/api/promises', {}, 400, 'schema: body'],
        ['GET', '/api/promises?status=open', { agent: 'other' }, 400, 'schema: body'],
        ['GET', '/api/promises', null, 400, 'schema: body'],
        // the writes: no query string, no identity field, no unknown field
        ['POST', '/api/promises?agent=other', add(), 400, 'schema: query'],
        ['POST', '/api/promises?x=1', add(), 400, 'schema: query'],
        ['POST', '/api/promises', add({ agent: 'other' }), 400, 'schema: agent'],
        ['POST', '/api/promises', add({ agent: AGENT }), 400, 'schema: agent'],
        ['POST', '/api/promises', add({ agent_id: 'other' }), 400, 'schema: agent_id'],
        ['POST', '/api/promises', add({ from: 'other' }), 400, 'schema: from'],
        ['POST', '/api/promises', add({ author: 'other', actor: 'other' }), 400, 'schema: author'],
        ['POST', '/api/promises', add({ id: 'aaaaaaaa' }), 400, 'schema: id'],
        ['POST', '/api/promises', add({ status: 'open' }), 400, 'schema: status'],
        ['POST', '/api/promises', add({ scope: 'fleet' }), 400, 'schema: scope'],
        ['PUT', '/api/promises/0a1b2c3d?agent=other', close(), 400, 'schema: query'],
        ['PUT', '/api/promises/0a1b2c3d', close({ agent: 'other' }), 400, 'schema: agent'],
        ['PUT', '/api/promises/0a1b2c3d', close({ agent_id: AGENT }), 400, 'schema: agent_id'],
        ['PUT', '/api/promises/0a1b2c3d', close({ from: 'other' }), 400, 'schema: from'],
        ['PUT', '/api/promises/0a1b2c3d', close({ card_id: 'CARD-1' }), 400, 'schema: card_id'],
        ['PUT', '/api/promises/0a1b2c3d', close({ due_at: 1 }), 400, 'schema: due_at'],
        ['PUT', '/api/promises/0a1b2c3d', close({ id: '0a1b2c3d' }), 400, 'schema: id'],
        // a malformed id never decodes or widens into the route: upper-case, short, long, not hex, encoded,
        // with a slash or another segment
        ['PUT', '/api/promises/AAAAAAAA', close(), 403, 'endpoint not allowed'],
        ['PUT', '/api/promises/0a1b2c3', close(), 403, 'endpoint not allowed'],
        ['PUT', '/api/promises/0a1b2c3d4', close(), 403, 'endpoint not allowed'],
        ['PUT', '/api/promises/0a1b2c3g', close(), 403, 'endpoint not allowed'],
        ['PUT', '/api/promises/%30a1b2c3d', close(), 403, 'endpoint not allowed'],
        ['PUT', '/api/promises/0a1b2c3d%2Fother', close(), 403, 'endpoint not allowed'],
        ['PUT', '/api/promises/0a1b2c3d/', close(), 403, 'endpoint not allowed'],
        ['PUT', '/api/promises/0a1b2c3d/close', close(), 403, 'endpoint not allowed'],
        ['PUT', '/api/promises/', close(), 403, 'endpoint not allowed'],
        ['PUT', '/api/promises', close(), 403, 'endpoint not allowed'],
        ['PUT', '/api/promises//0a1b2c3d', close(), 403, 'endpoint not allowed'],
        // and a promise path with a method that is not one of its three stays off-list
        ['POST', '/api/promises/0a1b2c3d', close(), 403, 'endpoint not allowed'],
        ['POST', '/api/promises/0a1b2c3d/close', add(), 403, 'endpoint not allowed'],
        ['GET', '/api/promises/0a1b2c3d', undefined, 403, 'endpoint not allowed'],
        ['DELETE', '/api/promises/0a1b2c3d', undefined, 403, 'endpoint not allowed'],
        ['PATCH', '/api/promises/0a1b2c3d', close(), 400, 'invalid request'],
        ['POST', '/api/promises/', add(), 403, 'endpoint not allowed'],
        ['GET', '/api/promises/?status=open', undefined, 403, 'endpoint not allowed'],
        ['POST', '/api/Promises', add(), 403, 'endpoint not allowed'],
        ['POST', '/api/promisesx', add(), 403, 'endpoint not allowed'],
        ['POST', '/api/agent/promises', add(), 403, 'endpoint not allowed'],
        // a request that is not a well-formed relay request at all
        ['POST', '/api/promises?', add(), 400, 'invalid request'],
        ['GET', '/api/promises#x', undefined, 400, 'invalid request'],
        ['POST', 'API/promises', add(), 400, 'invalid request'],
      ]
      const res = await h.rawMany(cases.map(([method, path, body]) => ({ method, path, body })))
      res.forEach((r, i) => {
        const [method, path, , status, error] = cases[i]
        expect([r.id.startsWith('m-'), r.status, r.error, r.body], `${method} ${path}`).toEqual([true, status, error, undefined])
      })
      // not one of them reached the dashboard, so nothing could have been read or written
      expect(h.seen).toEqual([])
      const audit = await h.settledAudit(cases.length)
      expect(audit.every(line => line['decision'] === 'denied')).toBe(true)
      expect(audit.map(line => line['reason'])).toEqual(cases.map(([, , , status, error]) =>
        error === 'identity mismatch' ? 'identity' : error === 'endpoint not allowed' ? 'off-list' : error === 'invalid request' ? 'invalid' : 'schema'))
      // a well-formed raw listing of the relay's own agent goes through -- as ONE canonical query: the relay's
      // agent whether it was named, left out or percent-encoded, and a status, `open` when none was asked for
      for (const [path, forwarded] of [
        ['/api/promises?status=done', `status=done`],
        ['/api/promises', 'status=open'],
        [`/api/promises?agent=${AGENT}`, 'status=open'],
        [`/api/promises?status=withdrawn&agent=${AGENT}`, 'status=withdrawn'],
        [`/api/promises?agent=sc%6Fut`, 'status=open'],
      ] as const) {
        const list = await h.raw('GET', path)
        // the one open promise seeded above, for an open listing; nothing for the other statuses
        expect([list.status, list.body], path).toEqual([200, forwarded === 'status=open' ? [seeded] : []])
        expect(h.seen.at(-1)!.url, path).toBe(`/api/promises?agent=${AGENT}&${forwarded}`)
        expect(h.seen.at(-1)!.body, path).toBe('')
      }
      expect(h.seen).toHaveLength(5)
      expect(h.seen.every(up => up.method === 'GET')).toBe(true)
    })
  }, T)

  it('promise_relay_validates_values_and_methods', async () => {
    const addInvalid: Array<[unknown, number, string]> = [
      [undefined, 400, 'schema: body'], [null, 400, 'schema: body'], [[], 400, 'schema: body'], [['x'], 400, 'schema: body'], ['x', 400, 'schema: body'],
      [{}, 400, 'schema: to_whom'], [{ to_whom: 'ops-lead' }, 400, 'schema: what'], [{ to_whom: 'ops-lead', what: 'x' }, 400, 'schema: due_at'],
      [add({ to_whom: 'ops-lead', what: 'x', due_at: 1, extra: 1 }), 400, 'schema: extra'],
      [add({ to_whom: 5 }), 400, 'schema: to_whom'], [add({ to_whom: null }), 400, 'schema: to_whom'], [add({ to_whom: '' }), 400, 'schema: to_whom'],
      [add({ to_whom: ' \t\r\n' }), 400, 'schema: to_whom'], [add({ to_whom: '\u00a0\u3000' }), 400, 'schema: to_whom'], [add({ to_whom: 'a\0b' }), 400, 'schema: to_whom'],
      [add({ to_whom: 'x'.repeat(257) }), 413, 'too large: to_whom'], [add({ to_whom: 'é'.repeat(129) }), 413, 'too large: to_whom'],
      [add({ what: 5 }), 400, 'schema: what'], [add({ what: null }), 400, 'schema: what'], [add({ what: '' }), 400, 'schema: what'],
      [add({ what: ' ' }), 400, 'schema: what'], [add({ what: 'a\0b' }), 400, 'schema: what'], [add({ what: `a\0${'b'.repeat(8193)}` }), 400, 'schema: what'],
      [add({ what: 'x'.repeat(8193) }), 413, 'too large: what'], [add({ what: 'é'.repeat(4097) }), 413, 'too large: what'],
      [add({ due_at: '1' }), 400, 'schema: due_at'], [add({ due_at: -1 }), 400, 'schema: due_at'], [add({ due_at: 1.5 }), 400, 'schema: due_at'],
      [add({ due_at: null }), 400, 'schema: due_at'], [add({ due_at: 253402300800 }), 400, 'schema: due_at'], [add({ due_at: 1e21 }), 400, 'schema: due_at'],
      [add({ due_at: 1735689600000 }), 400, 'schema: due_at'],
      [add({ card_id: 5 }), 400, 'schema: card_id'], [add({ card_id: '' }), 400, 'schema: card_id'], [add({ card_id: 'a/b' }), 400, 'schema: card_id'],
      [add({ card_id: 'x'.repeat(65) }), 400, 'schema: card_id'], [add({ card_id: 'á' }), 400, 'schema: card_id'],
    ]
    const closeInvalid: Array<[unknown, number, string]> = [
      [undefined, 400, 'schema: body'], [null, 400, 'schema: body'], ['x', 400, 'schema: body'], [[] as unknown, 400, 'schema: body'],
      [{}, 400, 'schema: status'], [{ status: 'done' }, 400, 'schema: close_reason'], [{ close_reason: 'kept' }, 400, 'schema: status'],
      [close({ status: 'open' }), 400, 'schema: status'], [close({ status: 'DONE' }), 400, 'schema: status'], [close({ status: 5 }), 400, 'schema: status'],
      [close({ close_reason: 5 }), 400, 'schema: close_reason'], [close({ close_reason: '' }), 400, 'schema: close_reason'],
      [close({ close_reason: ' \ufeff ' }), 400, 'schema: close_reason'], [close({ close_reason: 'a\0b' }), 400, 'schema: close_reason'],
      [close({ close_reason: 'x'.repeat(2001) }), 413, 'too large: close_reason'], [close({ close_reason: 'ő'.repeat(1001) }), 413, 'too large: close_reason'],
      [close({ id: '0a1b2c3d' }), 400, 'schema: id'],
    ]
    // Three daemons, on purpose: every request that reaches a write route uses a slot of that route's write
    // limit (30 a minute), refused or not, and each list here is close to thirty long.
    const refused = async (cases: Array<[unknown, number, string]>, method: string, path: string, route: string) => {
      for (let from = 0; from < cases.length; from += 25) {
        const part = cases.slice(from, from + 25)
        await withStack(async (h) => {
          const res = await h.rawMany(part.map(([body]) => ({ method, path, body })))
          res.forEach((r, i) => expect([r.status, r.error], JSON.stringify(part[i][0])?.slice(0, 60)).toEqual([part[i][1], part[i][2]]))
          expect(h.seen).toEqual([])
          const audit = await h.settledAudit(part.length)
          expect(audit.map(line => line['route'])).toEqual(part.map(() => route))
          expect(audit.every(line => line['decision'] === 'denied')).toBe(true)
        })
      }
    }
    await refused(addInvalid, 'POST', '/api/promises', 'promise.add')
    await refused(closeInvalid, 'PUT', '/api/promises/0a1b2c3d', 'promise.close')
    // a body over the relay's own cap, whoever its fields are
    await withStack(async (h) => {
      const big = await h.raw('POST', '/api/promises', add({ what: 'x'.repeat(70000) }))
      expect([big.status, big.error]).toEqual([413, 'body too large'])
      expect(h.seen).toEqual([])
    })

    // --- valid data at the exact boundaries, on a fresh daemon: forwarded as it came, by the row's method
    await withStack(async (h) => {
      h.seed(row({ id: 'aaaaaaaa' }))
      h.seed(row({ id: 'bbbbbbbb' }))
      const full = 'x'.repeat(8192)
      const valid: Array<[string, string, Record<string, unknown>]> = [
        // exactly at every limit; the raw text is longer than its limit outside the trim, and still goes out whole
        ['POST', '/api/promises', { to_whom: 'x'.repeat(256), what: full, due_at: 0, card_id: null }],
        ['POST', '/api/promises', { to_whom: ` ${'x'.repeat(256)}\u3000`, what: `\t${full}\n`, due_at: 253402300799, card_id: 'A'.repeat(64) }],
        ['POST', '/api/promises', { to_whom: 'é'.repeat(128), what: 'á'.repeat(4096), due_at: 1 }], // 256 and 8192 bytes, multibyte
        ['POST', '/api/promises', { to_whom: 'ops-lead', what: '  padded  ', due_at: 1_893_456_000 }],
        ['PUT', '/api/promises/aaaaaaaa', { status: 'done', close_reason: 'x'.repeat(2000) }],
        ['PUT', '/api/promises/bbbbbbbb', { status: 'withdrawn', close_reason: '  taken back  ' }],
      ]
      const res = await h.rawMany(valid.map(([method, path, body]) => ({ method, path, body })))
      expect(res.map(r => r.status)).toEqual([201, 201, 201, 201, 200, 200])
      expect(res.map(r => (r.body as { promise: Row }).promise.id)).toEqual(['00000001', '00000002', '00000003', '00000004', 'aaaaaaaa', 'bbbbbbbb'])
      // the original text, untrimmed; the methods and paths of the rows
      expect(h.seen.map(up => [up.method, up.url, up.body])).toEqual(valid.map(([method, path, body]) => [method, path, JSON.stringify(body)]))
      // a close is a PUT: never a POST, and never read first
      expect(h.seen.map(up => up.method)).toEqual(['POST', 'POST', 'POST', 'POST', 'PUT', 'PUT'])
      expect(h.seen.filter(up => up.method === 'GET')).toEqual([])
      for (const up of h.seen) expect([up.headers['x-agent-id'], up.headers.authorization]).toEqual([AGENT, `Bearer ${h.token}`])
      // an absent card_id is forwarded absent -- and a null one, as the raw route allows, as null
      expect('card_id' in bodyOf(h.seen[3])).toBe(false)
      expect(bodyOf(h.seen[0]).card_id).toBeNull()
      expect((await h.settledAudit(6)).map(line => [line['route'], line['status']])).toEqual([
        ['promise.add', 201], ['promise.add', 201], ['promise.add', 201], ['promise.add', 201], ['promise.close', 200], ['promise.close', 200],
      ])
    })
  }, T)

  it('promise_relay_rate_limits_writes', async () => {
    await withStack(async (h) => {
      // 31 valid adds inside the relay's one-minute window: the write limit lets 30 through, then answers 429
      const adds = Array.from({ length: 31 }, (_, i) => ({ method: 'POST', path: '/api/promises', body: add({ what: `promise ${i}` }) }))
      const res = await h.rawMany(adds)
      expect(res.map(r => r.status)).toEqual([...Array<number>(30).fill(201), 429])
      expect(res[30]).toMatchObject({ id: 'm-0030', status: 429, error: 'rate limited' })
      expect(h.seen).toHaveLength(30)
      expect(h.seen.every(up => up.method === 'POST' && up.url === '/api/promises')).toBe(true)
      // 'promise.add' is a write key: the limit spent above is the write one (30), not the read one (60)
      expect((await h.settledAudit(31)).filter(line => line['reason'] === 'rate')).toEqual([expect.objectContaining({ route: 'promise.add', status: 429 })])
      // the listing is a read, with the read limit of its own: the spent writes do not touch it
      const list = await h.raw('GET', '/api/promises')
      expect([list.status, (list.body as unknown[]).length]).toEqual([200, 30])
      // 'promise.close' is a write key too, with a window of its own
      const closes = Array.from({ length: 31 }, (_, i) => ({ method: 'PUT', path: '/api/promises/00000001', body: close({ close_reason: `why ${i}` }) }))
      const closed = await h.rawMany(closes)
      expect(closed.map(r => r.status)).toEqual([200, ...Array<number>(29).fill(409), 429]) // one close, then re-closes the server refuses
      expect(h.seen.filter(up => up.method === 'PUT')).toHaveLength(30)
      expect(h.seen).toHaveLength(61) // 30 adds, 1 listing, 30 closes: nothing was retried or duplicated
      // the listing has the READ limit, 60 a minute, in a window of its own -- not the write limit of 30: with
      // the one listing above, sixty a minute go through, and the sixty-first and sixty-second are refused
      const lists = Array.from({ length: 61 }, (_, i) => ({ method: 'GET', path: `/api/promises?status=${i % 2 ? 'done' : 'open'}` }))
      const listed = await h.rawMany(lists)
      expect(listed.map(r => r.status)).toEqual([...Array<number>(59).fill(200), 429, 429])
      expect(listed.slice(59).map(r => r.error)).toEqual(['rate limited', 'rate limited'])
      expect(h.seen.filter(up => up.method === 'GET')).toHaveLength(60) // sixty listings in all reached the dashboard
      expect(h.seen.filter(up => up.method === 'POST')).toHaveLength(30)
      expect(h.seen.filter(up => up.method === 'PUT')).toHaveLength(30) // the spent writes stayed spent
    })
  }, T)

  it('promise_mcp_failures_never_leak_credentials', async () => {
    // Everything an agent could read after the calls: the spool, the audit log, the MCP frames and the two
    // processes' output. None of it may hold the relay's credential (or the shared one, which it never had).
    const readable = (h: Stack): string[] => [
      ...allFilesUnder(h.relayDir).map(path => readFileSync(path, 'utf-8')),
      existsSync(h.auditPath) ? readFileSync(h.auditPath, 'utf-8') : '',
      h.stdout(), h.stderr(), h.relayOutput(),
    ]

    // --- a dashboard that fails every write; then the relay's own refusals on raw requests
    await withStack(async (h) => {
      h.override(up => (up.method === 'GET' ? { status: 200, body: [] } : { status: 500, body: { error: `upstream failed for ${up.url}` } }))
      const replies = [
        await h.call('marveen_promise_add', ADD_ARGS),
        await h.call('marveen_promise_close', { id: '0a1b2c3d', status: 'done', close_reason: 'kept' }),
        await h.call('marveen_promise_list'),
      ]
      expect(replies.map(isError)).toEqual([true, true, false])
      expect(replies.map(textOf)).toEqual([
        failedText(500, { error: 'upstream failed for /api/promises' }),
        failedText(500, { error: 'upstream failed for /api/promises/0a1b2c3d' }),
        '[]',
      ])
      const denied = await h.rawMany([
        { method: 'POST', path: '/api/promises', body: add({ agent: 'other' }) },
        { method: 'GET', path: '/api/promises?agent=other' },
        { method: 'GET', path: '/api/vault' },
        { method: 'POST', path: '/api/promises', body: add({ what: 'x'.repeat(70000) }) },
        { method: 'PUT', path: '/api/promises/0a1b2c3d', body: close({ close_reason: 'x'.repeat(2001) }) },
      ])
      expect(denied.map(r => [r.status, r.error])).toEqual([
        [400, 'schema: agent'], [403, 'identity mismatch'], [403, 'endpoint not allowed'], [413, 'body too large'], [413, 'too large: close_reason'],
      ])
      for (const text of readable(h)) for (const secret of [h.token, h.sharedToken]) expect(text).not.toContain(secret)
      // the audit names routes and outcomes -- never a body, a header or a credential
      expect((await h.settledAudit(8)).map(line => [line['route'], line['decision'], line['status']])).toEqual([
        ['promise.add', 'forwarded', 500], ['promise.close', 'forwarded', 500], ['promise.list', 'forwarded', 200],
        ['promise.add', 'denied', 400], ['promise.list', 'denied', 403], [null, 'denied', 403],
        ['promise.add', 'denied', 413], ['promise.close', 'denied', 413],
      ])
      // the ONLY calls made were the three promise routes on the dashboard: no messaging route of any kind, so
      // no human channel was ever contacted
      expect(h.seen.map(up => `${up.method} ${up.url.split('?')[0]}`)).toEqual(['POST /api/promises', 'PUT /api/promises/0a1b2c3d', 'GET /api/promises'])
      expect(h.seen.every(up => /^\/api\/promises(\/[0-9a-f]{8})?(\?|$)/.test(up.url))).toBe(true)
      expect(h.seen.some(up => /message|telegram|slack|email|smtp|mail|channel|notify|whatsapp|discord|webhook/i.test(up.url))).toBe(false)
      // the credential went to the dashboard as a header, and to the relay as a file path
      expect(h.seen.every(up => up.headers.authorization === `Bearer ${h.token}`)).toBe(true)
      expect(h.relayArgv.some(arg => arg.includes(h.token) || arg.includes(h.sharedToken))).toBe(false)
      expect(h.relayArgv[h.relayArgv.indexOf('--token-file') + 1]).toMatch(/\.token$/)
      expect(h.relayArgv.join(' ')).not.toMatch(/Authorization|Bearer/)
    })

    // --- the dashboard is down: the relay reports the failure, still without any credential
    await withStack(async (h) => {
      const reply = await h.call('marveen_promise_add', ADD_ARGS)
      expect([isError(reply), textOf(reply)]).toEqual([true, expect.stringMatching(/^relay 0: /)])
      for (const text of readable(h)) expect(text).not.toContain(h.token)
      expect((await h.settledAudit(1)).map(line => [line['route'], line['status']])).toEqual([['promise.add', 0]])
    }, { dashboardDown: true })

    // --- what the shim itself spools. It holds no credential at all, so nothing it writes can carry one; and
    // an identity argument it is handed is not copied either. A shim alone -- no daemon to claim the files --
    // leaves every request in place to be read.
    const work = mkdtempSync(join(tmpdir(), 'marveen-promise-mcp-spool-'))
    // the two spool directories the daemon would make
    mkdirSync(join(work, 'requests'))
    mkdirSync(join(work, 'responses'))
    const sentinel = `not-an-identity-${randomBytes(8).toString('hex')}`
    try {
      const env = { MARVEEN_AGENT_NAME: AGENT, MARVEEN_RELAY_DIR: work }
      expect(Object.keys(env)).toEqual(['MARVEEN_AGENT_NAME', 'MARVEEN_RELAY_DIR']) // the whole environment of the shim
      const child = spawn(process.execPath, [MCP_SHIM_MJS], { env, stdio: ['pipe', 'pipe', 'pipe'] })
      let frames = ''
      child.stdout.on('data', c => { frames += c })
      child.stderr.resume()
      try {
        const calls: Array<[string, unknown]> = [
          ['marveen_promise_add', { ...ADD_ARGS, agent: sentinel, agent_id: sentinel, from: sentinel, token: sentinel }],
          ['marveen_promise_close', { id: '0a1b2c3d', status: 'done', close_reason: 'kept', from: sentinel }],
          ['marveen_promise_list', {}],
        ]
        // The shim handles one call at a time and waits for its answer, so each request is answered here the
        // way the daemon would, and only then does the next one appear.
        for (const [name, args] of calls) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })}\n`)
        const read = new Set<string>()
        const spooled: string[] = []
        const deadline = Date.now() + 20_000
        while (spooled.length < calls.length) {
          for (const name of readdirSync(join(work, 'requests')).filter(f => f.endsWith('.json') && !read.has(f))) {
            read.add(name)
            const text = readFileSync(join(work, 'requests', name), 'utf-8')
            spooled.push(text)
            const req = JSON.parse(text) as { id: string }
            writeFileSync(join(work, 'responses', `${req.id}.json`), JSON.stringify({ id: req.id, status: 200, body: { ok: true } }))
          }
          if (Date.now() > deadline) throw new Error(`only ${spooled.length} of ${calls.length} calls were spooled`)
          await sleep(20)
        }
        await waitFor(() => frames.trim().split('\n').length === calls.length) // every call was answered
        // exactly {id, method, path, body?}: a request file is the call and nothing else -- no header, no credential
        expect(spooled.map(text => Object.keys(JSON.parse(text)).sort()).sort()).toEqual([['body', 'id', 'method', 'path'], ['body', 'id', 'method', 'path'], ['id', 'method', 'path']])
        expect(spooled.join('\n')).not.toContain(sentinel)
        expect(frames).not.toContain(sentinel)
      } finally {
        child.kill()
        await exited(child)
      }
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }, T)
})
