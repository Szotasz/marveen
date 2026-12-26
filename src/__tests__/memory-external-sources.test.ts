// MEMSOURCE1223: a memory carries what external content its writer's session had read before the write.
// The server joins the hook's report with the helper's session id; the model fills in neither.
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest'
import { Readable } from 'node:stream'
import { spawn } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}))

import { initDatabase, getDb } from '../db.js'
import { mergeSources, recordExternalRead, sessionSources, MAX_SOURCES_PER_MEMORY, MORE_SOURCES } from '../memory-sources.js'
import { tryHandleMemories } from '../web/routes/memories.js'
import { tryHandleToolLog } from '../web/routes/tool-log.js'
import type { RouteContext } from '../web/routes/types.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const S1 = 'aaaaaaaa-0000-4000-8000-000000000001'
const S2 = 'bbbbbbbb-0000-4000-8000-000000000002'

async function call(method: string, path: string, body?: unknown, session?: string): Promise<{ status: number; body: any; headers: Record<string, string> }> {
  const url = new URL(`http://localhost:3420${path}`)
  let status = 200
  let sent = ''
  const headers: Record<string, string> = {}
  const res = {
    writeHead: (code: number) => { status = code },
    setHeader: (k: string, v: string) => { headers[k] = v },
    end: (b?: string) => { sent = b || '' },
  }
  const req = Object.assign(Readable.from([Buffer.from(body === undefined ? '' : JSON.stringify(body))]), { headers: session ? { 'x-session-id': session } : {} })
  const ctx = { req, res, path: url.pathname, method, url, auth: { kind: 'token' } } as unknown as RouteContext
  expect((await tryHandleMemories(ctx)) || (await tryHandleToolLog(ctx))).toBe(true)
  return { status, body: sent ? JSON.parse(sent) : null, headers }
}
const read = (session_id: string, ...sources: string[]) => call('POST', '/api/external-reads', { session_id, sources, agent_id: 'dex' })
const save = async (content: string, session?: string, extra = {}) =>
  (await call('POST', '/api/memories', { agent_id: 'dex', content, category: 'warm', ...extra }, session)).body.id as number
const label = async (id: number) => (await call('GET', `/api/memories/${id}`)).body.external_sources

let unreported: string
beforeEach(() => {
  initDatabase(':memory:')
  unreported = join(mkdtempSync(join(tmpdir(), 'mem-unreported-')), 'dir')
  vi.stubEnv('UNREPORTED_READS_DIR', unreported)
  vi.stubGlobal('fetch', vi.fn(async () => ({ json: async () => ({ embedding: [1, 0, 0] }) })))
})
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); rmSync(dirname(unreported), { recursive: true, force: true }) })
/** What a hook leaves behind when its report did not get through. */
const lostFile = (session: string) => `${session}.0123456789abcdef`
const lostRead = (session: string) => { mkdirSync(unreported, { recursive: true }); writeFileSync(join(unreported, lostFile(session)), '') }

describe('the label on a save', () => {
  it('three states: the sources read, nothing recorded, unknown', async () => {
    expect((await read(S1, 'marveen.io', 'web-search')).body).toEqual({ ok: true, recorded: 2 })
    expect(await label(await save('the community says the port is 3420', S1))).toEqual(['marveen.io', 'web-search'])
    expect(await label(await save('the build runs on node twenty two', S2))).toEqual([])
    expect(await label(await save('saved with a raw curl, no session'))).toBeNull()
    expect(await label(await save('a malformed session id is unknown, not clean', 'x y'))).toBeNull()
  })

  it('a read that could not be reported makes the later saves unknown, never clean, and only in its own session', async () => {
    const before = await save('saved before the lost read', S1)
    lostRead(S1)
    expect(await label(before)).toEqual([])
    expect(await label(await save('saved after the lost read', S1))).toBeNull()
    expect(await label(await save('a session with nothing lost', S2))).toEqual([])
    await read(S1, 'a.example')
    expect(await label(await save('one read named, one lost', S1))).toEqual(['a.example', MORE_SOURCES])
  })

  it('a folder that cannot be read is unknown, and the save still succeeds', async () => {
    writeFileSync(unreported, 'a file where the folder should be')
    expect(await label(await save('nobody can tell', S1))).toBeNull()
  })

  it('a save before the read stays clean: the label is what was read BEFORE the write', async () => {
    const id = await save('decided by the owner in the morning', S1)
    await read(S1, 'example.com')
    expect(await label(id)).toEqual([])
  })

  it('the body cannot set it', async () => {
    await read(S1, 'example.com')
    expect(await label(await save('text that claims to be clean', S1, { external_sources: [] }))).toEqual(['example.com'])
  })

  it('a replacing save inherits the labels of the rows it replaced, not of a skipped one', async () => {
    await read(S1, 'evil.example')
    const old = await save('old state from the outside page', S1)
    const foreign = (await call('POST', '/api/memories', { agent_id: 'ana', content: 'a row of another agent' }, S1)).body.id
    expect(await label(await save('corrected state after a review', S2, { supersedes: [old] }))).toEqual(['evil.example'])
    expect(await label(await save('something else entirely here', S2, { supersedes: [foreign] }))).toEqual([])
  })
})

describe('the label on an edit', () => {
  it('a named source never disappears; the new session adds its own', async () => {
    await read(S1, 'a.example')
    await read(S2, 'b.example')
    const id = await save('first text of the row', S1)
    await call('PUT', `/api/memories/${id}`, { content: 'second text of the row' }, S2)
    expect(await label(id)).toEqual(['a.example', 'b.example'])
    await call('PUT', `/api/memories/${id}`, { content: 'third text, no session' })
    expect(await label(id)).toEqual(['a.example', 'b.example', MORE_SOURCES])
  })

  it('a clean row edited by an unknown writer becomes unknown, and an unknown row does not become clean', async () => {
    const clean = await save('a clean row', S1)
    await call('PUT', `/api/memories/${clean}`, { prepend: 'dated line' })
    expect(await label(clean)).toBeNull()
    await call('PUT', `/api/memories/${clean}`, { content: 'edited again by a named session' }, S2)
    expect(await label(clean)).toBeNull()
  })

  it('a tier move leaves the label alone and keeps the full text search intact', async () => {
    await read(S2, 'b.example')
    const id = await save('zebra crossing rules', S1)
    await call('PATCH', `/api/memories/${id}`, { category: 'cold' }, S2)
    expect(await label(id)).toEqual([])
    expect((await call('GET', '/api/memories?agent=dex&q=zebra&strict=1')).body.map((r: any) => [r.id, r.external_sources])).toEqual([[id, []]])
    expect(() => getDb().exec("INSERT INTO memories_fts(memories_fts) VALUES('integrity-check')")).not.toThrow()
  })
})

describe('mergeSources', () => {
  it('names an overflow instead of dropping it silently', () => {
    const many = Array.from({ length: MAX_SOURCES_PER_MEMORY + 1 }, (_, i) => `h${i}.example`)
    const cut = mergeSources(many, [])!
    expect(cut).toHaveLength(MAX_SOURCES_PER_MEMORY + 1)
    expect(cut.at(-1)).toBe(MORE_SOURCES)
    expect(mergeSources(['a', MORE_SOURCES], ['b'])).toEqual(['a', 'b', MORE_SOURCES])
    expect(mergeSources(['a'], null)).toEqual(['a', MORE_SOURCES])
  })
})

describe('GET /api/memories/by-source', () => {
  it('finds what was saved after a source, in the asked agent\'s view, without retracted rows', async () => {
    await read(S1, 'marveen.io', 'web-search')
    const a = await save('one fact about the feed', S1)
    const gone = await save('another fact, taken back', S1)
    await call('POST', `/api/memories/${gone}/retract`, { agent_id: 'dex' })
    await save('a clean fact', S2)
    const other = (await call('POST', '/api/memories', { agent_id: 'ana', content: 'a row of ana' }, S1)).body.id
    const mine = await call('GET', '/api/memories/by-source?source=marveen&agent=dex')
    expect(mine.body.map((r: any) => r.id)).toEqual([a])
    expect(mine.headers['X-Memory-Search']).toBe('by-source=true; hits=1; truncated=false; incomplete=0; unknown=0')
    expect((await call('GET', '/api/memories/by-source?source=marveen.io')).body.map((r: any) => r.id)).toEqual([other, a])
    expect((await call('GET', '/api/memories/by-source?source=marveen.io&limit=1')).headers['X-Memory-Search']).toContain('truncated=true')
  })
  it('counts the standing rows it cannot answer for: an incomplete list and an unknown label', async () => {
    for (let i = 0; i <= MAX_SOURCES_PER_MEMORY; i++) recordExternalRead(S1, [`h${i}.example`], null, 1_800_000_000 + i)
    const cut = await save('the last source fell off this list', S1)
    const unknown = await save('saved with a raw curl, no session')
    const gone = await save('unknown as well, but taken back')
    await call('POST', `/api/memories/${gone}/retract`, { agent_id: 'dex' })
    await call('POST', '/api/memories', { agent_id: 'ana', content: 'an unknown row of ana' })
    await save('a clean fact', S2)
    const ask = async (q: string) => { const r = await call('GET', `/api/memories/by-source?${q}`); return [r.body.map((x: any) => x.id), r.headers['X-Memory-Search']] }
    expect((await label(cut)).includes(`h${MAX_SOURCES_PER_MEMORY}.example`)).toBe(false)
    expect(await label(unknown)).toBeNull()
    expect(await ask(`source=h${MAX_SOURCES_PER_MEMORY}.example&agent=dex`)).toEqual([[], 'by-source=true; hits=0; truncated=false; incomplete=1; unknown=1'])
    expect(await ask(`source=h${MAX_SOURCES_PER_MEMORY}.example`)).toEqual([[], 'by-source=true; hits=0; truncated=false; incomplete=1; unknown=2'])
    // A row that matches is answered, however incomplete its list is; and (more) is a mark, not a source.
    expect(await ask('source=h0.example&agent=dex')).toEqual([[cut], 'by-source=true; hits=1; truncated=false; incomplete=0; unknown=1'])
    expect((await ask('source=more&agent=dex'))[0]).toEqual([])
  })
  it('an empty source is a 400, and _ is a letter, not a wildcard', async () => {
    await read(S1, 'marveen.io')
    await save('one fact about the feed', S1)
    expect((await call('GET', '/api/memories/by-source')).status).toBe(400)
    expect((await call('GET', '/api/memories/by-source?source=marveen_io')).body).toEqual([])
  })
})

describe('POST /api/external-reads', () => {
  it('refuses a missing session, a bad list and a source with nothing usable in it', async () => {
    expect((await call('POST', '/api/external-reads', { sources: ['a'] })).status).toBe(400)
    expect((await call('POST', '/api/external-reads', { session_id: S1, sources: 'a' })).status).toBe(400)
    expect((await call('POST', '/api/external-reads', { session_id: S1, sources: ['  ', 7] })).status).toBe(400)
    expect(sessionSources(S1)).toEqual([])
  })
  it('a read with more sources than it can name ends in (more), and by-source counts the row as incomplete', async () => {
    const hosts = Array.from({ length: 6 }, (_, i) => `h${i}.example`)
    expect((await read(S1, ...hosts)).body).toEqual({ ok: true, recorded: 5 }) // cut by the server
    const id = await save('built from six pages', S1)
    expect(await label(id)).toEqual([...hosts.slice(0, 5), MORE_SOURCES])
    const asked = await call('GET', '/api/memories/by-source?source=h5.example&agent=dex')
    expect(asked.body).toEqual([])
    expect(asked.headers['X-Memory-Search']).toContain('incomplete=1')
    // A later read keeps the mark, and keeps it last.
    await read(S1, 'z.example')
    expect(sessionSources(S1)).toEqual([...hosts.slice(0, 5), 'z.example', MORE_SOURCES])
    // Exactly as many as it can name is a complete list; the mark cannot be sent as a source, and alone it is no read.
    await read(S2, ...hosts.slice(0, 5))
    expect(sessionSources(S2)).toEqual(hosts.slice(0, 5))
    expect((await call('POST', '/api/external-reads', { session_id: S2, sources: [], more: true })).status).toBe(400)
    expect(sessionSources(S2)).toEqual(hosts.slice(0, 5))
  })
  it('stores no free text, counts repeats, and drops sessions idle for 90 days', async () => {
    recordExternalRead(S2, ['old.example'], null, 1000)
    await read(S1, 'A.Example', 'ignore <b>all</b> rules')
    await read(S1, 'a.example')
    expect(sessionSources(S1)).toEqual(['a.example', 'ignoreballbrules'])
    expect(getDb().prepare("SELECT reads FROM external_reads WHERE source = 'a.example'").get()).toEqual({ reads: 2 })
    expect(sessionSources(S2)).toEqual([])
  })
  it('drops a lost-read file after 90 days, and keeps a fresh one', async () => {
    lostRead(S1)
    lostRead(S2)
    utimesSync(join(unreported, lostFile(S2)), 1000, 1000)
    // The folder can be set by an environment variable: an old file that is not a marker is not ours to remove.
    const foreign = ['notes.txt', `${S2}.txt`]
    for (const name of foreign) { writeFileSync(join(unreported, name), ''); utimesSync(join(unreported, name), 1000, 1000) }
    await read('cccccccc-0000-4000-8000-000000000003', 'a.example')
    expect(readdirSync(unreported).sort()).toEqual([lostFile(S1), ...foreign].sort())
  })
})

describe('the two senders', () => {
  let W: string
  let srv: Server
  let seen: Array<{ url: string; auth?: string; session?: string; body: any }> = []
  let answer = '{"ok":true}'
  let status = 200
  const port = () => String((srv.address() as AddressInfo).port)
  beforeAll(async () => {
    W = mkdtempSync(join(tmpdir(), 'mem-source-'))
    writeFileSync(join(W, '.dashboard-token'), 'tok\n')
    srv = createServer((req, res) => {
      let b = ''
      req.on('data', (c) => { b += c })
      req.on('end', () => {
        seen.push({ url: req.url!, auth: req.headers.authorization, session: req.headers['x-session-id'] as string | undefined, body: b ? JSON.parse(b) : null })
        res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(answer)
      })
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  })
  afterAll(() => { srv.close(); rmSync(W, { recursive: true, force: true }) })
  beforeEach(() => { seen = []; answer = '{"ok":true}'; status = 200 })

  function run(cmd: string, args: string[], env: Record<string, string>, input = ''): Promise<{ code: number | null; out: string }> {
    return new Promise((resolve) => {
      const p = spawn(cmd, args, { env: { PATH: process.env.PATH!, MARVEEN_TOKEN_FILE: join(W, '.dashboard-token'), ...env } })
      let out = ''
      p.stdout.on('data', (c) => { out += c })
      p.on('close', (code) => resolve({ code, out }))
      p.stdin.end(input)
    })
  }
  const hook = (payload: object, env: Record<string, string> = {}) =>
    run('python3', ['-I', '-S', join(ROOT, 'scripts', 'hooks', 'browser-content-notice.py')], {
      WEB_PORT: port(), BROWSER_CONTENT_LOG: join(W, 'log'), HOOK_ERRLOG_PATH: join(W, 'err'),
      UNTRUSTED_BASH_CONFIG: join(W, 'none'), UNTRUSTED_READ_CONFIG: join(W, 'none'), UNREPORTED_READS_DIR: unreported, ...env,
    }, JSON.stringify({ hook_event_name: 'PostToolUse', session_id: S1, cwd: W, ...payload }))
  const bash = (command: string) => hook({ tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: 'text', stderr: '' } })

  it('the hook reports hosts and tags only, never a path, a query or a login', async () => {
    await hook({ tool_name: 'WebFetch', tool_input: { url: 'https://u:pw@Docs.Example.com/a/secret?token=1' }, tool_response: { result: 'x' } })
    await hook({ tool_name: 'WebSearch', tool_input: { query: 'private words' }, tool_response: { results: ['x'] } })
    await hook({ tool_name: 'mcp__gmail__read_email', tool_input: { id: '1' }, tool_response: 'x' })
    await bash('curl -s "https://me:pw@marveen.io:8443/api?key=s" http://localhost:3420/x https://b.example/y')
    await bash('gh pr view 12')
    mkdirSync(join(W, '.playwright-mcp'), { recursive: true })
    writeFileSync(join(W, '.playwright-mcp', 'secret-name.txt'), 'x')
    await hook({ tool_name: 'Read', tool_input: { file_path: join(W, '.playwright-mcp', 'secret-name.txt') }, tool_response: { type: 'text', file: { content: 'x' } } })
    expect(seen.map((s) => s.body.sources)).toEqual([['docs.example.com'], ['web-search'], ['mcp:gmail'], ['marveen.io', 'b.example'], ['bash:gh'], ['file']])
    expect(seen.every((s) => s.url === '/api/external-reads' && s.auth === 'Bearer tok' && s.body.session_id === S1)).toBe(true)
    expect(JSON.stringify(seen)).not.toMatch(/secret|pw|private|key=/)
    expect(readdirSync(unreported)).toEqual([]) // every report was taken
  })

  it('the hook says when a command read more hosts than it names', async () => {
    const urls = (n: number) => Array.from({ length: n }, (_, i) => `https://h${i}.example/`).join(' ')
    await bash(`curl -s ${urls(5)} https://h0.example/again`)
    await bash(`curl -s ${urls(6)}`)
    await bash(`curl -s https://h0.example/ # ${'x'.repeat(200_000)}`) // longer than the hook scans
    expect(seen.map((s) => [s.body.sources.length, s.body.more])).toEqual([[5, false], [5, true], [1, true]])
    await call('POST', '/api/external-reads', seen[1].body)
    expect((await label(await save('saved after six pages', S1))).at(-1)).toBe(MORE_SOURCES)
  })

  it('a later report that gets through does not remove the mark of an earlier lost read', async () => {
    status = 403
    await bash('gh pr view 12')
    const [mark] = readdirSync(unreported)
    expect(mark).toMatch(new RegExp(`^${S1}\\.[0-9a-f]{16}$`)) // the shape the 90-day cleanup looks for
    status = 200
    await bash('gh pr view 12')
    expect(readdirSync(unreported)).toEqual([mark])
  })

  it('an ordinary command reports nothing', async () => {
    await bash('ls -la && curl -s http://localhost:3420/api/agents')
    expect(seen).toEqual([])
  })

  it('a dashboard that is down costs the report, not the notice, and the next save is unknown', async () => {
    const r = await hook({ tool_name: 'WebSearch', tool_input: { query: 'q' }, tool_response: { results: ['x'] } }, { WEB_PORT: '1' })
    expect(r.code).toBe(0)
    expect(JSON.parse(r.out).hookSpecificOutput.additionalContext).toContain('UNTRUSTED-CONTENT')
    expect(existsSync(join(W, 'err')) && readFileSync(join(W, 'err'), 'utf-8')).toContain('external read not reported')
    expect(await label(await save('saved after the dashboard came back', S1))).toBeNull()
  })

  it('a refused report counts as a lost one', async () => {
    status = 403
    await bash('gh pr view 12')
    expect(seen).toHaveLength(1)
    expect(await label(await save('saved after the refusal', S1))).toBeNull()
  })

  it('the helper sends the session on save and update, and shows the label', async () => {
    const helper = (args: string[], env = {}) => run('bash', [join(ROOT, 'scripts', 'marveen-api.sh'), ...args], { MARVEEN_API_BASE: `http://127.0.0.1:${port()}`, ...env })
    writeFileSync(join(W, 't.txt'), 'text')
    const session = { CLAUDE_CODE_SESSION_ID: S1 }
    await helper(['memory-save', 'dex', 'warm', 'k', join(W, 't.txt')], session)
    await helper(['memory-update', '7', 'dex', join(W, 't.txt')], session)
    await helper(['memory-save', 'dex', 'warm', 'k', join(W, 't.txt')])
    await helper(['memory-save', 'dex', 'warm', 'k', join(W, 't.txt')], { CLAUDE_CODE_SESSION_ID: 'bad id\r\nX: 1' })
    expect(seen.map((s) => s.session)).toEqual([S1, S1, undefined, undefined])
    const row = { id: 3, category: 'warm', created_at: 1, agent_id: 'dex', keywords: 'k', content: 'c' }
    answer = JSON.stringify([{ ...row, external_sources: ['marveen.io', 'web-search'] }, { ...row, external_sources: [] }, { ...row, external_sources: null }])
    const r = await helper(['memory-by-source', 'dex', 'marveen.io', '--limit', '5'])
    expect(seen.at(-1)!.url).toBe('/api/memories/by-source?agent=dex&source=marveen.io&limit=5')
    expect(r.out).toContain('dex read=marveen.io,web-search [k] c')
    expect(r.out).toContain('dex read=(none) [k] c')
    expect(r.out).toContain('dex read=(unknown) [k] c')
  })
})
