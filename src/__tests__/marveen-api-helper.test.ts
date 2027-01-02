// #2232: scripts/marveen-api.sh is the one allow-listed command a strict-profile agent has for
// the dashboard API. These run the real script against a local fake server and check what
// reaches the wire: method, path, JSON body, the token header and X-Agent-Id. Also the failure
// paths, because an agent decides from the exit code: a bad call or a missing token must fail
// loudly before anything is sent, and a redirect must not carry the token to another host.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { createServer, type Server, type IncomingMessage } from 'node:http'
import { execFile } from 'node:child_process'
import { mkdtempSync, writeFileSync, mkdirSync, copyFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AddressInfo } from 'node:net'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const HELPER = join(REPO, 'scripts', 'marveen-api.sh')
const dir = mkdtempSync(join(tmpdir(), 'marveen-api-helper-test-'))
const TOKEN = 'test-token-0123456789'
const tokenFile = join(dir, '.dashboard-token')
writeFileSync(tokenFile, TOKEN + '\n', 'utf-8')

interface Seen { method: string; url: string; headers: IncomingMessage['headers']; body: string }
let seen: Seen[] = []
let reply: { status: number; body: string; headers?: Record<string, string> } = { status: 200, body: '{"ok":true}' }

function listen(handler: (req: IncomingMessage, body: string, res: import('node:http').ServerResponse) => void): Promise<Server> {
  return new Promise((resolve) => {
    const srv = createServer((req, res) => {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => handler(req, body, res))
    })
    srv.listen(0, '127.0.0.1', () => resolve(srv))
  })
}

let api: Server
let other: Server
let otherHits = 0
const port = (s: Server) => (s.address() as AddressInfo).port

beforeAll(async () => {
  api = await listen((req, body, res) => {
    seen.push({ method: req.method!, url: req.url!, headers: req.headers, body })
    res.writeHead(reply.status, { 'Content-Type': 'application/json', ...(reply.headers ?? {}) })
    res.end(reply.body)
  })
  other = await listen((_req, _body, res) => { otherHits++; res.writeHead(200); res.end('{}') })
})
afterAll(() => { api.close(); other.close() })
beforeEach(() => {
  seen = []
  otherHits = 0
  reply = { status: 200, body: '{"ok":true}' }
})

function run(args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('bash', [HELPER, ...args], {
      env: { PATH: process.env.PATH!, MARVEEN_API_BASE: `http://127.0.0.1:${port(api)}`, MARVEEN_TOKEN_FILE: tokenFile, ...env },
      timeout: 20_000,
    }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout, stderr })
    })
  })
}

function file(name: string, content: string): string {
  const p = join(dir, name)
  writeFileSync(p, content, 'utf-8')
  return p
}

describe('marveen-api.sh: what each verb sends', () => {
  it('memory-save: POST with the file content, the token header and X-Agent-Id', async () => {
    const r = await run(['memory-save', 'dani', 'warm', 'k1, k2', file('m.txt', 'tartalom `backtick` és $(nem fut)\n')])
    expect(r.code).toBe(0)
    expect(seen).toHaveLength(1)
    const [s] = seen
    expect(s.method).toBe('POST')
    expect(s.url).toBe('/api/memories')
    expect(s.headers.authorization).toBe(`Bearer ${TOKEN}`)
    expect(s.headers['x-agent-id']).toBe('dani')
    expect(JSON.parse(s.body)).toEqual({ agent_id: 'dani', content: 'tartalom `backtick` és $(nem fut)\n', category: 'warm', keywords: 'k1, k2' })
  })

  it('skill-propose: POST with the SKILL.md and the reason from files, the reason optional', async () => {
    const md = '---\nname: my-skill\n---\ntartalom `backtick` és $(nem fut)\n'
    const mdFile = file('s.md', md)
    const r = await run(['skill-propose', 'my-skill', mdFile, '--reason-file', file('why.txt', 'miért kell\n')])
    expect(r.code).toBe(0)
    expect(seen).toHaveLength(1)
    const [s] = seen
    expect(s.method).toBe('POST')
    expect(s.url).toBe('/api/skills/propose')
    expect(s.headers.authorization).toBe(`Bearer ${TOKEN}`)
    expect(JSON.parse(s.body)).toEqual({ name: 'my-skill', skill_md: md, reason: 'miért kell\n' })
    expect((await run(['skill-propose', 'my-skill', mdFile])).code).toBe(0)
    expect(JSON.parse(seen[1].body)).toEqual({ name: 'my-skill', skill_md: md })
  })

  it('skill-propose --ref-file (SKILLSPLIT1101): each file goes as references/<its name>; a bad or repeated name is a usage error', async () => {
    const md = '---\nname: my-skill\n---\nsee references\n'
    const mdFile = file('s.md', md)
    const r = await run(['skill-propose', 'my-skill', mdFile, '--ref-file', file('details.md', 'részletek `x`\n'), '--ref-file', file('b-2.md', 'b')])
    expect(r.code).toBe(0)
    expect(JSON.parse(seen[0].body)).toEqual({ name: 'my-skill', skill_md: md, files: { 'references/details.md': 'részletek `x`\n', 'references/b-2.md': 'b' } })
    expect((await run(['skill-propose', 'my-skill', mdFile, '--ref-file', file('notes.txt', 'x')])).code).toBe(2)
    expect((await run(['skill-propose', 'my-skill', mdFile, '--ref-file', file('.hidden.md', 'x')])).code).toBe(2)
    expect((await run(['skill-propose', 'my-skill', mdFile, '--ref-file', file('Upper.md', 'x')])).code).toBe(2)
    expect((await run(['skill-propose', 'my-skill', mdFile, '--ref-file', file('dup.md', 'x'), '--ref-file', file('dup.md', 'y')])).code).toBe(2)
    expect((await run(['skill-propose', 'my-skill', mdFile, '--ref-file'])).code).toBe(2)
    expect(seen).toHaveLength(1)
  })

  it('a usage error prints the failing verb\'s usage lines only, an unknown verb the verb names; --help the whole list', async () => {
    const bad = await run(['skill-propose', 'my-skill'])
    expect(bad.code).toBe(2)
    expect(bad.stderr).toContain('FAIL: skill-propose: expected')
    expect(bad.stderr).toContain('  skill-propose <skill-name> <skill-md-file>')
    expect(bad.stderr).toContain('(each --ref-file goes as references/<its file name>, markdown only)')
    expect(bad.stderr).not.toContain('kanban-list')
    expect(bad.stderr).toContain('bash scripts/marveen-api.sh --help')
    const unknown = await run(['kanban-get', 'abc'])
    expect(unknown.code).toBe(2)
    expect(unknown.stderr).toContain("FAIL: unknown verb: 'kanban-get'")
    expect(unknown.stderr).toMatch(/verbs: message, message-close, directive-verify, .*kanban-list/)
    expect(unknown.stderr).not.toContain('<content-file>')
    const help = await run(['--help'])
    expect(help.code).toBe(0)
    expect(help.stdout).toContain('  kanban-comment <card-id> <author> <content-file>')
    expect(help.stdout).toContain('  kanban-stuck [--planned-days <n>] [--active-days <n>] [--json]')
    // both note lines of kanban-stuck reach its own usage error (verb_usage keeps the '(' lines after the verb)
    const stuck = await run(['kanban-stuck', '--planned-days', '0'])
    expect(stuck.code).toBe(2)
    expect(stuck.stderr).toContain('(read only: the cards started and then left idle')
    expect(stuck.stderr).toContain('(<n> is a positive whole number of days')
    expect(seen).toHaveLength(0)
  })

  it('kanban-comment prints the answer without the echoed content; --json prints it whole', async () => {
    const row = { id: 42, card_id: 'c-1', author: 'dani', content: 'hosszú komment '.repeat(50), created_at: 1, archived_note: 'x' }
    reply = { status: 200, body: JSON.stringify(row) }
    const short = await run(['kanban-comment', 'c-1', 'dani', file('k.txt', 'komment')])
    expect(short.code).toBe(0)
    expect(JSON.parse(short.stdout)).toEqual({ id: 42, card_id: 'c-1', author: 'dani', created_at: 1, archived_note: 'x' })
    const whole = await run(['kanban-comment', 'c-1', 'dani', file('k.txt', 'komment'), '--json'])
    expect(whole.code).toBe(0)
    expect(JSON.parse(whole.stdout)).toEqual(row)
    expect(JSON.parse(seen[1].body)).toEqual({ author: 'dani', content: 'komment' })
  })

  it('memory-search: the accented query is encoded, and the label header is printed first', async () => {
    reply = { status: 200, body: '[]', headers: { 'X-Memory-Search': 'strict=true; relaxed=false; hits=0' } }
    const r = await run(['memory-search', 'dani', 'funkcionális', '--category', 'warm', '--strict', '--since', '2026-10-01'])
    expect(r.code).toBe(0)
    const url = new URL(seen[0].url, 'http://x')
    expect(url.pathname).toBe('/api/memories')
    expect(Object.fromEntries(url.searchParams)).toEqual({ agent: 'dani', q: 'funkcionális', category: 'warm', strict: '1', since: '2026-10-01' })
    expect(seen[0].url).toContain('q=funkcion%C3%A1lis')
    // memory_uses attribution: without it every search use is logged with agent_id NULL.
    expect(seen[0].headers['x-agent-id']).toBe('dani')
    expect(r.stdout.split('\n')[0]).toBe('X-Memory-Search: strict=true; relaxed=false; hits=0')
  })

  it('kanban-list prints one card per row with the whole title; --json the whole board', async () => {
    const title = 'Hosszú cím ' + 'x'.repeat(300)
    const board = [
      { id: 'abcd1234', status: 'in_progress', assignee: 'dani', priority: 'high', title, description: 'leírás', labels: [], version: 3 },
      { id: 'ef567890', status: 'done', assignee: null, priority: 'low', title: 'rövid', description: null },
    ]
    reply = { status: 200, body: JSON.stringify(board) }
    const r = await run(['kanban-list'])
    expect(r.code).toBe(0)
    expect(r.stdout).toBe(`abcd1234 in_progress dani high ${title}\nef567890 done None low rövid\n`)
    const j = await run(['kanban-list', '--json'])
    expect(JSON.parse(j.stdout)).toEqual(board)
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual(['GET /api/kanban', 'GET /api/kanban'])
    reply = { status: 200, body: '[]' }
    expect((await run(['kanban-list'])).stdout).toBe('(0 cards)\n')
    reply = { status: 200, body: '{"error":"x"}' }
    expect((await run(['kanban-list'])).stdout).toBe('{"error":"x"}\n')
  })

  it('memory-search and memory-list print one row per memory with the whole content; --json the raw answer', async () => {
    const long = 'első sor ' + 'x'.repeat(2000) + '\nmásodik sor'
    const rows = [
      { id: 7, category: 'hot', created_at: 1795572110, updated_at: null, agent_id: 'dani', keywords: 'k1, k2', content: long, embedding_model: 'm', chain_refs: '[]', use_count: 0 },
      { id: 8, category: 'shared', created_at: 1795572110, updated_at: 1795600000, updated_by: 'eve', agent_id: 'eve', keywords: null, content: 'rövid' },
    ]
    reply = { status: 200, body: JSON.stringify(rows), headers: { 'X-Memory-Search': 'strict=false; relaxed=false; hits=2' } }
    const s = await run(['memory-search', 'dani', 'q'])
    expect(s.code).toBe(0)
    const lines = s.stdout.split('\n')
    expect(lines[0]).toBe('X-Memory-Search: strict=false; relaxed=false; hits=2')
    expect(lines[1]).toMatch(/^#7 hot \d{4}-\d\d-\d\d \d\d:\d\d dani \[k1, k2\] első sor x+$/)
    expect(s.stdout).toContain(long)
    expect(s.stdout).toMatch(/\n#8 shared \S+ \S+ upd \S+ \S+ by eve eve \[\] rövid\n$/)
    expect(s.stdout).not.toContain('embedding_model')
    const l = await run(['memory-list', 'dani', 'hot'])
    expect(l.stdout).toBe(s.stdout.split('\n').slice(1).join('\n'))
    const j = await run(['memory-list', 'dani', 'hot', '--json'])
    expect(JSON.parse(j.stdout)).toEqual(rows)
    expect(new URL(seen[2].url, 'http://x').searchParams.get('limit')).toBe('40')
    reply = { status: 200, body: '[]' }
    expect((await run(['memory-list', 'dani', 'hot'])).stdout).toBe('(0 rows)\n')
  })

  it('memory-search: a missing label header is printed as MISSING, also on a 400', async () => {
    reply = { status: 400, body: '' }
    const r = await run(['memory-search', 'dani', 'x'])
    expect(r.code).toBe(1)
    expect(r.stdout.split('\n')[0]).toMatch(/^X-Memory-Search: MISSING/)
  })

  it('memory-search --hybrid: mode=hybrid with the same filters, the hybrid label first, match kind per row', async () => {
    const rows = [
      { id: 7, category: 'warm', created_at: 1795572110, agent_id: 'dani', keywords: 'k', content: 'lexikális', match_kind: 'lexical+vector', score: 0.03, similarity: 0.61234 },
      { id: 8, category: 'warm', created_at: 1795572110, agent_id: 'dani', keywords: null, content: 'csak vektor', match_kind: 'vector', score: 0.01, similarity: 0.5 },
      { id: 9, category: 'warm', created_at: 1795572110, agent_id: 'dani', keywords: null, content: 'csak kulcsszó', match_kind: 'lexical', score: 0.01 },
    ]
    const label = 'fts=2; vector=2; relaxed=false; vector-only=false; vector-dropped=3; date=2026-10-01..'
    reply = { status: 200, body: JSON.stringify(rows), headers: { 'X-Memory-Search': label } }
    const r = await run(['memory-search', 'dani', 'irodai mentés', '--hybrid', '--category', 'warm', '--since', '2026-10-01', '--date', 'tegnap', '--until', '2026-12-01'])
    expect(r.code).toBe(0)
    const url = new URL(seen[0].url, 'http://x')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      agent: 'dani', q: 'irodai mentés', mode: 'hybrid', category: 'warm', date: 'tegnap', since: '2026-10-01', until: '2026-12-01', limit: '10',
    })
    const lines = r.stdout.split('\n')
    expect(lines[0]).toBe(`X-Memory-Search: ${label}`)
    expect(lines[1]).toMatch(/^#7 warm \S+ \S+ dani match=lexical\+vector sim=0\.612 \[k\] lexikális$/)
    expect(lines[2]).toMatch(/^#8 warm \S+ \S+ dani match=vector sim=0\.500 \[\] csak vektor$/)
    expect(lines[3]).toMatch(/^#9 warm \S+ \S+ dani match=lexical \[\] csak kulcsszó$/)
    // An explicit --limit wins over the hybrid default; --json is the raw answer.
    const j = await run(['memory-search', 'dani', 'q', '--hybrid', '--limit', '25', '--json'])
    expect(new URL(seen[1].url, 'http://x').searchParams.get('limit')).toBe('25')
    expect(j.stdout.split('\n')[0]).toBe(`X-Memory-Search: ${label}`)
    expect(JSON.parse(j.stdout.split('\n').slice(1).join('\n'))).toEqual(rows)
  })

  it('memory-search without --hybrid sends no mode and no default limit, and prints no match kind', async () => {
    reply = { status: 200, body: JSON.stringify([{ id: 7, category: 'warm', created_at: 1795572110, agent_id: 'dani', keywords: '', content: 'c', match_kind: 'strict' }]), headers: { 'X-Memory-Search': 'strict=false; relaxed=false; hits=1' } }
    const r = await run(['memory-search', 'dani', 'q'])
    expect(r.code).toBe(0)
    expect(Object.fromEntries(new URL(seen[0].url, 'http://x').searchParams)).toEqual({ agent: 'dani', q: 'q' })
    expect(r.stdout).not.toContain('match=')
  })

  it('memory-search: --strict with --hybrid is refused before anything is sent (exit 2)', async () => {
    for (const args of [['--strict', '--hybrid'], ['--hybrid', '--strict']]) {
      const r = await run(['memory-search', 'dani', 'q', ...args])
      expect(r.code).toBe(2)
      expect(r.stderr).toContain('--strict and --hybrid cannot be combined')
      expect(r.stdout).toBe('')
    }
    expect(seen).toEqual([])
  })

  it('memory-search --hybrid: a missing label is printed as MISSING, as on the keyword path', async () => {
    reply = { status: 200, body: '[]' }
    const r = await run(['memory-search', 'dani', 'x', '--hybrid'])
    expect(r.stdout.split('\n')[0]).toMatch(/^X-Memory-Search: MISSING/)
  })

  it('memory-move: a category-only PATCH, never agent_id', async () => {
    const r = await run(['memory-move', '4242', 'cold', 'dani'])
    expect(r.code).toBe(0)
    expect(seen[0].method).toBe('PATCH')
    expect(seen[0].url).toBe('/api/memories/4242')
    expect(JSON.parse(seen[0].body)).toEqual({ category: 'cold', updated_by: 'dani' })
    expect(seen[0].headers['x-agent-id']).toBe('dani')
  })

  it('memory-save --supersedes: the ids go as a JSON array of numbers, the rest of the body unchanged', async () => {
    const r = await run(['memory-save', 'dani', 'warm', 'k', file('s.txt', 'új állapot'), '--supersedes', '12,345'])
    expect(r.code).toBe(0)
    expect(seen).toHaveLength(1)
    expect(seen[0].url).toBe('/api/memories')
    expect(seen[0].headers['x-agent-id']).toBe('dani')
    expect(JSON.parse(seen[0].body)).toEqual({ agent_id: 'dani', content: 'új állapot', category: 'warm', keywords: 'k', supersedes: [12, 345] })
    // the option may stand anywhere, a single id is a one-element array
    expect((await run(['memory-save', '--supersedes', '7', 'dani', 'cold', 'k', file('s1.txt', 'x')])).code).toBe(0)
    expect(JSON.parse(seen[1].body).supersedes).toEqual([7])
    // without the option the body has no supersedes key at all (a plain save keeps the server's old rule)
    expect((await run(['memory-save', 'dani', 'warm', 'k', file('s2.txt', 'y')])).code).toBe(0)
    expect('supersedes' in JSON.parse(seen[2].body)).toBe(false)
  })

  it('memory-save --supersedes: a malformed list exits 2 and sends nothing', async () => {
    const tooMany = Array.from({ length: 51 }, (_, i) => String(i + 1)).join(',')
    for (const v of ['', '12,', ',12', '12;34', '1 2', '0', '-3', '12,12', 'abc', '12/..', '12\n', '12,\n34', tooMany]) {
      const r = await run(['memory-save', 'dani', 'warm', 'k', file('bad-s.txt', 'x'), '--supersedes', v])
      expect(r.code, v).toBe(2)
    }
    expect((await run(['memory-save', 'dani', 'warm', 'k', file('bad-s2.txt', 'x'), '--supersedes'])).code).toBe(2)
    const fifty = Array.from({ length: 50 }, (_, i) => String(i + 1)).join(',')
    expect(seen).toHaveLength(0)
    expect((await run(['memory-save', 'dani', 'warm', 'k', file('ok-50.txt', 'x'), '--supersedes', fifty])).code).toBe(0)
    expect(JSON.parse(seen[0].body).supersedes).toHaveLength(50)
  })

  // MEMKWFILE1202: the keywords from a file too, so a check that reads the call's files sees them as well.
  it('memory-save --keywords-file: the keywords come from a file, one per line joined; <keywords> is left out', async () => {
    const r = await run(['memory-save', 'dani', 'warm', '--keywords-file', file('kw.txt', 'első kulcsszó\n  második  \n\n'), file('kc.txt', 'tartalom')])
    expect(r.code).toBe(0)
    expect(seen).toHaveLength(1)
    expect(seen[0].url).toBe('/api/memories')
    expect(seen[0].headers['x-agent-id']).toBe('dani')
    expect(JSON.parse(seen[0].body)).toEqual({ agent_id: 'dani', content: 'tartalom', category: 'warm', keywords: 'első kulcsszó, második' })
    // one line stays as written (its newline gone); the option may stand anywhere and goes with --supersedes
    const r2 = await run(['memory-save', '--keywords-file', file('kw1.txt', 'k1, k2\n'), 'dani', 'cold', file('kc1.txt', 'x'), '--supersedes', '7'])
    expect(r2.code).toBe(0)
    expect(JSON.parse(seen[1].body)).toEqual({ agent_id: 'dani', content: 'x', category: 'cold', keywords: 'k1, k2', supersedes: [7] })
  })

  it('memory-save --keywords-file: both keyword sources, an empty or missing file, or stdin twice exits 2 and sends nothing', async () => {
    expect((await run(['memory-save', 'dani', 'warm', 'k', '--keywords-file', file('kw2.txt', 'k'), file('kc2.txt', 'x')])).code).toBe(2)
    expect((await run(['memory-save', 'dani', 'warm', '--keywords-file', file('kw3.txt', ' \n\n'), file('kc3.txt', 'x')])).code).toBe(2)
    expect((await run(['memory-save', 'dani', 'warm', '--keywords-file', join(dir, 'nincs-ilyen.txt'), file('kc4.txt', 'x')])).code).toBe(2)
    expect((await run(['memory-save', 'dani', 'warm', '--keywords-file', '-', '-'])).code).toBe(2)
    expect((await run(['memory-save', 'dani', 'warm', file('kc5.txt', 'x'), '--keywords-file'])).code).toBe(2)
    expect((await run(['memory-save', 'dani', 'warm', '--keywords-file', file('kw6.txt', 'k')])).code).toBe(2)
    expect(seen).toHaveLength(0)
  })

  it('memory-retract: POST /api/memories/<id>/retract with the author in the body and in X-Agent-Id', async () => {
    reply = { status: 200, body: '{"ok":true,"id":42,"outcome":"retracted"}' }
    const r = await run(['memory-retract', '42', 'dani'])
    expect(r.code).toBe(0)
    expect(seen).toHaveLength(1)
    expect(seen[0].method).toBe('POST')
    expect(seen[0].url).toBe('/api/memories/42/retract')
    expect(seen[0].headers.authorization).toBe(`Bearer ${TOKEN}`)
    expect(seen[0].headers['x-agent-id']).toBe('dani')
    expect(JSON.parse(seen[0].body)).toEqual({ agent_id: 'dani' })
    expect(r.stdout).toContain('"outcome":"retracted"')
  })

  it('memory-retract: a bad call exits 2 and sends nothing; a 403 (not the author) is a loud exit 1', async () => {
    for (const a of [['memory-retract'], ['memory-retract', '42'], ['memory-retract', '42', 'dani', 'x'],
      ['memory-retract', '0', 'dani'], ['memory-retract', '4/..', 'dani'], ['memory-retract', '42', 'Dani!'],
      ['memory-retract', '42', 'dani', '--force']]) {
      expect((await run(a)).code, a.join(' ')).toBe(2)
    }
    expect(seen).toHaveLength(0)
    reply = { status: 403, body: '{"error":"Only the author can retract a memory"}' }
    const r = await run(['memory-retract', '42', 'dani'])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('HTTP 403')
  })

  it('memory-update and memory-list', async () => {
    expect((await run(['memory-update', '7', 'dani', file('u.txt', 'új')])).code).toBe(0)
    expect(seen[0].method).toBe('PUT')
    expect(seen[0].url).toBe('/api/memories/7')
    expect(JSON.parse(seen[0].body)).toEqual({ content: 'új', updated_by: 'dani' })
    expect((await run(['memory-list', 'dani', 'hot'])).code).toBe(0)
    expect(seen[1].method).toBe('GET')
    expect(seen[1].url).toBe('/api/memories?agent=dani&category=hot&limit=40')
  })

  it('memory-list --offset: sent only when given, and a bad offset sends nothing (DREAMLISTCAP1217)', async () => {
    expect((await run(['memory-list', 'dani', 'cold', '--limit', '200', '--offset', '400'])).code).toBe(0)
    expect(seen[0].url).toBe('/api/memories?agent=dani&category=cold&limit=200&offset=400')
    expect((await run(['memory-list', 'dani', 'cold', '--limit', '200', '--offset', '0'])).code).toBe(0)
    expect(seen[1].url).toBe('/api/memories?agent=dani&category=cold&limit=200&offset=0')
    expect((await run(['memory-list', 'dani', 'cold', '--limit', '200'])).code).toBe(0)
    expect(seen[2].url).not.toContain('offset')
    for (const bad of ['-1', 'x', '1;2', '']) {
      expect((await run(['memory-list', 'dani', 'cold', '--offset', bad])).code).toBe(2)
    }
    expect((await run(['memory-list', 'dani', 'cold', '--offset'])).code).toBe(2)
    expect(seen).toHaveLength(3)
  })

  describe('memory-list: a full page says so on stderr (MEMLISTFULL1229)', () => {
    const rows = (n: number) => Array.from({ length: n }, (_, i) => (
      { id: i + 1, category: 'hot', created_at: 1795572110, updated_at: null, agent_id: 'dani', keywords: 'k', content: `row ${i + 1}` }))
    const listing = (n: number, truncated: boolean | null): typeof reply => ({
      status: 200, body: JSON.stringify(rows(n)),
      headers: truncated === null ? {} : { 'X-Memory-Search': `listing=true; hits=${n}; truncated=${truncated}` },
    })

    it('the default 40 reached: the note names the rows and the next offset, the list itself is unchanged', async () => {
      reply = listing(40, true)
      const l = await run(['memory-list', 'dani', 'hot'])
      expect(l.code).toBe(0)
      expect(l.stderr).toBe('NOTE: memory-list: the page is full (40 rows), there may be more. '
        + 'The next rows: --offset 40 (or a larger page: --limit 200)\n')
      expect(l.stdout.trimEnd().split('\n')).toHaveLength(40)
      expect(l.stdout).not.toContain('NOTE')
    })

    it('--json stays one JSON value on stdout, the note goes to stderr only', async () => {
      reply = listing(40, true)
      const j = await run(['memory-list', 'dani', 'hot', '--json'])
      expect(JSON.parse(j.stdout)).toEqual(rows(40))
      expect(j.stderr).toContain('NOTE: memory-list: the page is full (40 rows)')
    })

    it('one row under the limit is a whole list: no note in either mode', async () => {
      reply = listing(39, false)
      expect((await run(['memory-list', 'dani', 'hot'])).stderr).toBe('')
      expect((await run(['memory-list', 'dani', 'hot', '--json'])).stderr).toBe('')
      reply = listing(0, false)
      expect((await run(['memory-list', 'dani', 'hot'])).stderr).toBe('')
    })

    it('the server\'s own cap counts: --limit 500 answered with 200 rows is a full page', async () => {
      reply = listing(200, true)
      const l = await run(['memory-list', 'dani', 'cold', '--limit', '500', '--json'])
      expect(l.stderr).toBe('NOTE: memory-list: the page is full (200 rows), there may be more. The next rows: --offset 200\n')
    })

    it('a later page counts on from its own offset', async () => {
      reply = listing(40, true)
      expect((await run(['memory-list', 'dani', 'cold', '--offset', '80'])).stderr).toContain('--offset 120 (or')
    })

    it('a dashboard without the label: the count alone decides', async () => {
      reply = listing(3, null)
      expect((await run(['memory-list', 'dani', 'hot', '--limit', '3'])).stderr).toContain('the page is full (3 rows)')
      expect((await run(['memory-list', 'dani', 'hot', '--limit', '4'])).stderr).toBe('')
    })

    it('an empty page gets no note, whatever the label says: the next offset would be the same one', async () => {
      for (const truncated of [true, false, null]) {
        reply = listing(0, truncated)
        for (const args of [['--limit', '0'], ['--limit', '0', '--offset', '80'], ['--limit', '0', '--json'], ['--offset', '400']]) {
          const l = await run(['memory-list', 'dani', 'hot', ...args])
          expect({ code: l.code, stderr: l.stderr }, `${truncated} ${args.join(' ')}`).toEqual({ code: 0, stderr: '' })
        }
      }
    })

    it('no other reader gets the note', async () => {
      reply = listing(40, true)
      expect((await run(['memory-search', 'dani', 'q', '--limit', '40'])).stderr).toBe('')
    })
  })

  it('message-close: notify is a real JSON boolean, the result comes from a file', async () => {
    expect((await run(['message-close', '43071', '--no-notify'])).code).toBe(0)
    expect(seen[0].method).toBe('PUT')
    expect(seen[0].url).toBe('/api/messages/43071')
    expect(JSON.parse(seen[0].body)).toEqual({ status: 'done', notify: false })
    expect((await run(['message-close', '5', '--failed', '--result-file', file('r.txt', 'mit csináltam')])).code).toBe(0)
    // a --result-file close reads the row first (a receipt is refused), then closes it
    expect(seen[1].method).toBe('GET')
    expect(seen[1].url).toBe('/api/messages/5')
    expect(JSON.parse(seen[2].body)).toEqual({ status: 'failed', result: 'mit csináltam' })
  })

  it('HMACINBOUND1125: directive-verify accepts a row only when the server says sig_ok true', async () => {
    reply = { status: 200, body: '{"id":7,"from_agent":"system","sig_ok":true}' }
    expect((await run(['directive-verify', '7'])).code).toBe(0)
    for (const body of ['{"id":7,"from_agent":"system","sig_ok":false}', '{"id":7,"from_agent":"system"}', 'not json']) {
      reply = { status: 200, body }
      const r = await run(['directive-verify', '7'])
      expect(r.code, body).toBe(1)
      expect(r.stderr, body).toContain('sig_ok is not true')
    }
  })

  it('directive-verify prints the fields the acceptance check reads, the content whole; --json the whole row', async () => {
    const row = { id: 7, from_agent: 'system', to_agent: 'dani', status: 'delivered', sig_ok: true, content: '[CONTEXT-GUARD] ' + 'é'.repeat(3000),
      result: null, created_at: 1, delivered_at: 1, trace_id: null, freshness: { ageMinutes: 0, note: '' } }
    reply = { status: 200, body: JSON.stringify(row) }
    const r = await run(['directive-verify', '7'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({ id: 7, from_agent: 'system', to_agent: 'dani', status: 'delivered', sig_ok: true, content: row.content })
    const j = await run(['directive-verify', '7', '--json'])
    expect(j.code).toBe(0)
    expect(JSON.parse(j.stdout)).toEqual(row)
  })

  it('directive-verify, daily-log and the three approval verbs', async () => {
    await run(['directive-verify', '43081'])
    await run(['daily-log', 'dani', file('d.txt', '## 14:00 -- Téma\nMi történt')])
    await run(['approval-request', 'dani', 'email_send', '3600', file('a.txt', 'Mit és miért'), '--content-hash', 'sha256:abcdef12'])
    await run(['approval-status', 'ab12'])
    await run(['approval-consume', 'ab12', 'memory_maintenance', 'dani'])
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      'GET /api/messages/43081',
      'POST /api/daily-log',
      'POST /api/approvals',
      'GET /api/approvals/ab12',
      'POST /api/approvals/ab12/consume',
    ])
    expect(JSON.parse(seen[1].body)).toEqual({ agent_id: 'dani', content: '## 14:00 -- Téma\nMi történt' })
    expect(JSON.parse(seen[2].body)).toEqual({ agent_id: 'dani', category: 'email_send', action_description: 'Mit és miért', timeout_seconds: 3600, content_hash: 'sha256:abcdef12' })
    expect(JSON.parse(seen[4].body)).toEqual({ category: 'memory_maintenance', consumer: 'dani' })
  })

  it('taskstate-save: POST to the agent\'s own record with X-Agent-Id, the JSON object from the file (#2338)', async () => {
    const rec = { summary: 'mit csinálok `x` $(nem fut)', doneSteps: ['kész'], alreadyDelegated: [], nextAction: 'következő', pendingDecision: '' }
    const r = await run(['taskstate-save', 'dani', file('t.json', JSON.stringify(rec))])
    expect(r.code).toBe(0)
    expect(seen).toHaveLength(1)
    expect(seen[0].method).toBe('POST')
    expect(seen[0].url).toBe('/api/agent-taskstate/dani')
    expect(seen[0].headers['x-agent-id']).toBe('dani')
    expect(seen[0].headers.authorization).toBe(`Bearer ${TOKEN}`)
    expect(JSON.parse(seen[0].body)).toEqual(rec)
  })

  it('taskstate-save: a broken, empty or non-object JSON file exits 2 and sends nothing', async () => {
    for (const bad of ['{"summary": ', '{}', '[1,2]', '"szöveg"']) {
      const r = await run(['taskstate-save', 'dani', file('bad.json', bad)])
      expect(r.code).toBe(2)
    }
    expect((await run(['taskstate-save', '../x', file('ok.json', '{"summary":"a"}')])).code).toBe(2)
    expect(seen).toHaveLength(0)
  })

  it('kanban-assign: a PUT of the assignee (an agent name or the owner\'s name with accents), the actor optional (VOICETOKENLEAK1101)', async () => {
    let r = await run(['kanban-assign', 'card-1', 'marveen', '--actor', 'cody'])
    expect(r.code).toBe(0)
    expect(seen.at(-1)!.method).toBe('PUT')
    expect(seen.at(-1)!.url).toBe('/api/kanban/card-1')
    expect(JSON.parse(seen.at(-1)!.body)).toEqual({ assignee: 'marveen', actor: 'cody' })
    expect(seen.at(-1)!.headers.authorization).toBe(`Bearer ${TOKEN}`)
    r = await run(['kanban-assign', 'card-1', 'Sára Tüttő'])
    expect(r.code).toBe(0)
    expect(JSON.parse(seen.at(-1)!.body)).toEqual({ assignee: 'Sára Tüttő' })
  })

  it('kanban-assign: an assignee or a card id that is not one plain value exits 2 and sends nothing', async () => {
    for (const args of [['card-1', '../x'], ['card-1', 'a/b'], ['card-1', 'x\ny'], ['card-1', ''], ['card-1', '-lead'], ['card/1', 'marveen'], ['card-1', 'marveen', '--actor', 'Bad Actor']]) {
      const r = await run(['kanban-assign', ...args])
      expect(r.code, JSON.stringify(args)).toBe(2)
    }
    expect(seen).toEqual([])
  })

  it('kanban-due: a PUT of the calendar day, none clears it, the actor optional (KANBANDUEVERB1226)', async () => {
    let r = await run(['kanban-due', 'card-1', '2027-01-08', '--actor', 'cody'])
    expect(r.code, r.stderr).toBe(0)
    expect([seen.at(-1)!.method, seen.at(-1)!.url, JSON.parse(seen.at(-1)!.body)]).toEqual(['PUT', '/api/kanban/card-1', { due_date: '2027-01-08', actor: 'cody' }])
    r = await run(['kanban-due', 'card-1', '2028-02-29'])
    expect([r.code, JSON.parse(seen.at(-1)!.body)]).toEqual([0, { due_date: '2028-02-29' }])
    r = await run(['kanban-due', 'card-1', 'none'])
    expect([r.code, JSON.parse(seen.at(-1)!.body)]).toEqual([0, { due_date: null }])
  })

  it('kanban-due: a day the server would store as NULL, or a bad id or actor, exits 2 and sends nothing', async () => {
    for (const args of [
      ['card-1', '2026-02-30'], ['card-1', '2027-02-29'], ['card-1', '2027-13-01'], ['card-1', '0000-01-01'], ['card-1', '2027.01.08'],
      ['card-1', '1798329600'], ['card-1', '1798329600000'], ['card-1', '2027-01-08T00:00'], ['card-1', ''], ['card-1', 'None'],
      ['card-1'], ['card-1', '2027-01-08', 'extra'], ['card/1', '2027-01-08'], ['card-1', '2027-01-08', '--actor', 'Bad Actor'],
    ]) {
      const r = await run(['kanban-due', ...args])
      expect(r.code, JSON.stringify(args)).toBe(2)
    }
    expect(seen).toEqual([])
  })

  it('kanban-project, note-add, note-list, note-done: the Projects and Notes pages through the helper', async () => {
    let r = await run(['kanban-project', 'card-1', 'Spirit Lelle'])
    expect(r.code, r.stderr).toBe(0)
    expect([seen.at(-1)!.method, seen.at(-1)!.url, JSON.parse(seen.at(-1)!.body)]).toEqual(['PUT', '/api/kanban/card-1', { project: 'Spirit Lelle' }])
    r = await run(['note-add', 'dani', 'Sára Tüttő', file('note.txt', ' hívd vissza \n'), '--due', '2026-12-01'])
    expect(r.code, r.stderr).toBe(0)
    expect([seen.at(-1)!.method, seen.at(-1)!.url]).toEqual(['POST', '/api/notes'])
    expect(JSON.parse(seen.at(-1)!.body)).toEqual({ created_by: 'dani', assignee: 'Sára Tüttő', content: 'hívd vissza', due_date: '2026-12-01' })
    r = await run(['note-list', '--assignee', 'dani'])
    expect([r.code, seen.at(-1)!.method, seen.at(-1)!.url]).toEqual([0, 'GET', '/api/notes?assignee=dani'])
    r = await run(['note-list'])
    expect([r.code, seen.at(-1)!.url]).toEqual([0, '/api/notes'])
    r = await run(['note-done', 'a1b2c3', 'dani', '--reason-file', file('why.txt', 'kész')])
    expect(r.code, r.stderr).toBe(0)
    expect([seen.at(-1)!.method, seen.at(-1)!.url, JSON.parse(seen.at(-1)!.body)]).toEqual(['DELETE', '/api/notes/a1b2c3', { by: 'dani', reason: 'kész' }])
  })

  it('kanban-project, note-add, note-done: a bad id, name, date, empty or multi-line value exits 2 and sends nothing', async () => {
    for (const args of [
      ['kanban-project', 'card/1', 'P'], ['kanban-project', 'card-1', ''], ['kanban-project', 'card-1', 'a\nb'], ['kanban-project', 'card-1', 'x'.repeat(101)],
      ['note-add', 'Bad Name', 'dani', file('n1.txt', 'x')], ['note-add', 'dani', 'dani', file('n2.txt', '  ')],
      ['note-add', 'dani', 'dani', file('n3.txt', 'x'), '--due', '1.12'], ['note-add', 'dani', 'dani', file('n4.txt', 'x'.repeat(2001))],
      ['note-done', '../x', 'dani'], ['note-done', 'a1', 'Bad Name'], ['note-list', 'extra'],
    ]) {
      const r = await run(args)
      expect(r.code, JSON.stringify(args)).toBe(2)
    }
    expect(seen).toEqual([])
  })

  it('message: goes through agent-msg.sh with the text from the file', async () => {
    reply = { status: 200, body: '{"id":99}' }
    const r = await run(['message', 'dani', 'samu', file('msg.txt', 'Szia, "idézet" és `kód`')])
    expect(r.code, r.stderr + r.stdout).toBe(0)
    expect(seen).toHaveLength(1)
    expect(seen[0].url).toBe('/api/messages')
    expect(JSON.parse(seen[0].body)).toEqual({ from: 'dani', to: 'samu', content: 'Szia, "idézet" és `kód`' })
  })
})

// VOICETOKENLEAK1101 PR-A1 (Dani 65157/1, Samu 65160): the generated recipes name one fixed file per kind
// (api-<kind>.txt); two texts prepared in one round would both send the second. Such a file is emptied after a
// successful send, an empty one stops the call, and a failed send keeps the text for the retry.
describe('marveen-api.sh: a recipe payload file is sent once', () => {
  const content = (p: string) => readFileSync(p, 'utf-8')

  it('emptied after a 2xx, and the next call on the empty file exits 2 and sends nothing', async () => {
    const p = file('api-memoria.txt', 'egyszer menjen ki')
    expect((await run(['memory-save', 'dani', 'warm', 'k', p])).code).toBe(0)
    expect(seen).toHaveLength(1)
    expect(content(p)).toBe('')
    const again = await run(['memory-save', 'dani', 'warm', 'k', p])
    expect(again.code).toBe(2)
    expect(again.stderr).toMatch(/is empty: a recipe payload file is emptied after each send/)
    expect(seen).toHaveLength(1)
  })

  it('a keywords file with a recipe name is emptied after the send as well (MEMKWFILE1202)', async () => {
    const kw = file('api-kulcsszo.txt', 'k1, k2')
    const p = file('api-memoria.txt', 'egyszer')
    expect((await run(['memory-save', 'dani', 'warm', '--keywords-file', kw, p])).code).toBe(0)
    expect(JSON.parse(seen[0].body).keywords).toBe('k1, k2')
    expect(content(kw)).toBe('')
    expect(content(p)).toBe('')
  })

  it('a non-2xx answer keeps the text (the retry can send it); a whitespace-only file counts as empty', async () => {
    const p = file('api-naplo.txt', 'marad a hibánál')
    reply = { status: 500, body: '{"error":"x"}' }
    expect((await run(['daily-log', 'dani', p])).code).toBe(1)
    expect(content(p)).toBe('marad a hibánál')
    writeFileSync(p, ' \n\t\n')
    reply = { status: 200, body: '{"ok":true}' }
    expect((await run(['daily-log', 'dani', p])).code).toBe(2)
    expect(seen).toHaveLength(1)
  })

  // APPROVALSLACK1030 (2): the letter goes with the request, so the server can recompute its anchor.
  it('approval-request --payload-file sends the JSON object as action_payload; a broken file sends nothing', async () => {
    const env = { envelope: { to: ['a@example.com'], cc: [], text: 'Szia' } }
    await run(['approval-request', 'dani', 'email_send', '3600', file('pa.txt', 'Levél'), '--content-hash', 'a'.repeat(64), '--payload-file', file('p.json', JSON.stringify(env))])
    const body = JSON.parse(seen[seen.length - 1].body)
    expect(JSON.parse(body.action_payload)).toEqual(env)
    expect(body.content_hash).toBe('a'.repeat(64))
    const before = seen.length
    const bad = await run(['approval-request', 'dani', 'email_send', '3600', file('pb.txt', 'Levél'), '--payload-file', file('q.json', '{not json')])
    expect(bad.code).not.toBe(0)
    expect(seen.length).toBe(before)
  })

  // GSHAREDFOLDERGATE1219: the dashboard refuses a gate-shaped request with the failed check and the gate's recipe; the
  // block is longer than the usual 500-character cut, and the agent files again from it.
  it('approval-request refused by the gate check (422/503): code, retry, message and the whole recipe; exit 1; both files kept', async () => {
    const block = `[NAPTAR-KAPU OSSZEFOGLALO]\nmuvelet: gdrive.addPermission\n${'mezo.x: "y"\n'.repeat(60)}horgony: ${'b'.repeat(64)}\n[/NAPTAR-KAPU OSSZEFOGLALO]`
    expect(block.length).toBeGreaterThan(600)
    const canon = '{"input":{"fileId":"1"},"op":"gdrive.addPermission"}'
    reply = { status: 422, body: JSON.stringify({ error: 'The request does not verify against the sharing gate (block_missing); nothing was filed', code: 'block_missing', message: 'A leírás nem tartalmazza szó szerint a kapu összefoglalóját.', retry: true, recipe: { block, canon, anchor: 'b'.repeat(64) } }) }
    const d = file('gate-desc.txt', 'Megosztás')
    const p = file('gate-payload.json', canon)
    const r = await run(['approval-request', 'dani', 'permission_change', '86400', d, '--content-hash', 'b'.repeat(64), '--payload-file', p])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('FAIL: HTTP 422: block_missing (retry: yes)')
    expect(r.stderr).toContain('A leírás nem tartalmazza szó szerint a kapu összefoglalóját.')
    expect(r.stderr).toContain(`Anchor (--content-hash): ${'b'.repeat(64)}`)
    expect(r.stderr).toContain(`\n${block}\n`)
    expect(r.stderr).toContain(`\n${canon}\n`)
    expect(content(d)).toBe('Megosztás')
    expect(content(p)).toBe(canon)
    reply = { status: 503, body: JSON.stringify({ error: 'x', code: 'busy', message: 'Kérd újra ugyanezekkel a fájlokkal.', retry: true }) }
    const busy = await run(['approval-request', 'dani', 'permission_change', '86400', d, '--payload-file', p])
    expect(busy.code).toBe(1)
    expect(busy.stderr).toContain('FAIL: HTTP 503: busy (retry: yes)')
    expect(busy.stderr).not.toContain('Anchor')
    expect(content(p)).toBe(canon)
    // any other failure body: as before, cut at 500
    reply = { status: 422, body: 'x'.repeat(900) }
    const other = await run(['approval-request', 'dani', 'permission_change', '86400', d, '--payload-file', p])
    expect(other.stderr).toContain(`FAIL: HTTP 422: ${'x'.repeat(500)}\n`)
  })

  // GROMZOPERMCHG1217: the dashboard says when a request's category has no Gromzo card; the requester reads it apart
  // from the row, and the call is still a success with the server's JSON on stdout.
  it('approval-request: a category without a Gromzo card is said on stderr; exit 0, stdout is the answer as it came', async () => {
    const answer = JSON.stringify({ id: 'a1', status: 'pending', gromzo_card: 'not_supported', gromzo_note: 'A Gromzo-appban NEM jelenik meg.' })
    reply = { status: 201, body: answer }
    const r = await run(['approval-request', 'dani', 'data_delete', '3600', file('nc.txt', 'Törlés')])
    expect([r.code, r.stdout, r.stderr]).toEqual([0, `${answer}\n`, 'NOTE: A Gromzo-appban NEM jelenik meg.\n'])
  })

  it('approval-request: no note without the two fields, or on an answer of another shape', async () => {
    for (const body of ['{"id":"a1","status":"pending"}', '{"id":"a1","gromzo_card":"not_supported"}', '{"id":"a1","gromzo_note":"x"}', '[]', 'nem json']) {
      reply = { status: 201, body }
      const r = await run(['approval-request', 'dani', 'data_delete', '3600', file('nn.txt', 'Törlés')])
      expect([r.code, r.stdout, r.stderr], body).toEqual([0, `${body}\n`, ''])
    }
  })

  it('every payload verb of the recipes empties it: message-close --result-file, approval-request, memory-update', async () => {
    const r = file('api-eredmeny.txt', 'kész')
    expect((await run(['message-close', '7', '--result-file', r])).code).toBe(0)
    const a = file('api-jovahagyas.txt', 'leírás')
    expect((await run(['approval-request', 'dani', 'memory_maintenance', '3600', a])).code).toBe(0)
    const m = file('api-memoria.txt', 'új')
    expect((await run(['memory-update', '5', 'dani', m])).code).toBe(0)
    for (const p of [r, a, m]) expect(content(p), p).toBe('')
    expect(seen).toHaveLength(4) // message-close --result-file: the row read, then the close
  })

  it('the message verb too: emptied after the send, an empty one exits 2 before agent-msg.sh runs', async () => {
    reply = { status: 200, body: '{"id":99}' }
    const p = file('api-uzenet.txt', 'Szia `kód`')
    const r = await run(['message', 'dani', 'samu', p])
    expect(r.code, r.stderr + r.stdout).toBe(0)
    expect(content(p)).toBe('')
    const again = await run(['message', 'dani', 'samu', p])
    expect(again.code).toBe(2)
    expect(again.stderr).toMatch(/is empty/)
    expect(seen).toHaveLength(1)
  })

  it('a file with any other name is left as it is (a kanban result, a skill draft)', async () => {
    const p = file('kanban-x-eredmeny.txt', 'marad')
    expect((await run(['memory-save', 'dani', 'warm', 'k', p])).code).toBe(0)
    expect(content(p)).toBe('marad')
  })
})

describe('marveen-api.sh: failures are loud, and nothing is sent on a bad call', () => {
  it('an unknown verb exits 2 and sends nothing', async () => {
    const r = await run(['memory-delete', '1'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('unknown verb')
    expect(seen).toHaveLength(0)
  })

  it('a malformed argument exits 2 and sends nothing', async () => {
    expect((await run(['memory-move', '12; rm', 'cold', 'dani'])).code).toBe(2)
    expect((await run(['memory-save', 'dani', 'lukewarm', 'k', file('x.txt', 'x')])).code).toBe(2)
    expect((await run(['memory-save', 'dani', 'warm', 'k', file('e.txt', '  \n')])).code).toBe(2)
    expect((await run(['message', 'dani', 'samu'])).code).toBe(2)
    expect((await run(['skill-propose', 'my-skill', file('e.md', '  \n')])).code).toBe(2)
    expect((await run(['skill-propose', '../x', file('s.md', 'x')])).code).toBe(2)
    expect((await run(['skill-propose', 'my-skill', file('s.md', 'x'), '--force'])).code).toBe(2)
    expect((await run(['skill-propose', 'my-skill'])).code).toBe(2)
    expect(seen).toHaveLength(0)
  })

  it('no token file exits 2 with a loud message and sends nothing', async () => {
    const r = await run(['directive-verify', '1'], { MARVEEN_TOKEN_FILE: join(dir, 'no-such-dir', '.dashboard-token') })
    expect(r.code).toBe(2)
    expect(r.stderr).toMatch(/no readable token file/)
    expect(seen).toHaveLength(0)
  })

  it('a set MARVEEN_TOKEN_FILE that is missing or empty never falls back to the shared token (VOICETOKENLEAK1101 PR-A0)', async () => {
    // The agent's own (narrowed) token is the only one it may send once the launch command names it: a copied
    // root WITH a shared store/.dashboard-token, so a fallback would be a request on the wire.
    const root = mkdtempSync(join(tmpdir(), 'marveen-api-fallback-'))
    mkdirSync(join(root, 'scripts', 'lib'), { recursive: true })
    mkdirSync(join(root, 'store'), { recursive: true })
    for (const f of ['marveen-api.sh', 'agent-msg.sh', join('lib', 'marveen_api.py')]) {
      copyFileSync(join(REPO, 'scripts', f), join(root, 'scripts', f))
    }
    const SHARED = 'shared-token-SHOULD-NOT-SEND'
    writeFileSync(join(root, 'store', '.dashboard-token'), SHARED + '\n', 'utf-8')
    const runIn = (args: string[], env: Record<string, string>) => new Promise<number>((resolve) => {
      execFile('bash', [join(root, 'scripts', 'marveen-api.sh'), ...args], {
        env: { PATH: process.env.PATH!, MARVEEN_API_BASE: `http://127.0.0.1:${port(api)}`, ...env }, timeout: 20_000,
      }, (err) => resolve(err ? (typeof err.code === 'number' ? err.code : -1) : 0))
    })
    // control: the fixture does reach the server with the shared token when nothing names another file
    // (HMACINBOUND1125: directive-verify exits 0 only on a signed row, so the fixture answers sig_ok)
    reply = { status: 200, body: '{"ok":true,"sig_ok":true}' }
    expect(await runIn(['directive-verify', '1'], {})).toBe(0)
    expect(seen).toHaveLength(1)
    expect(seen[0].headers.authorization).toBe(`Bearer ${SHARED}`)
    seen = []
    const missing = join(root, 'agents', 'alfa', '.dashboard-token')
    mkdirSync(join(root, 'agents', 'empty'), { recursive: true })
    const empty = join(root, 'agents', 'empty', '.dashboard-token')
    writeFileSync(empty, '\n', 'utf-8')
    for (const tf of [missing, empty]) {
      expect(await runIn(['directive-verify', '1'], { MARVEEN_TOKEN_FILE: tf }), tf).toBe(2)
      expect(await runIn(['memory-save', 'alfa', 'warm', 'k', file('fb.txt', 'x')], { MARVEEN_TOKEN_FILE: tf }), tf).toBe(2)
      // the message verb (agent-msg.sh) is stopped by the same check before it starts
      expect(await runIn(['message', 'alfa', 'samu', file('fb2.txt', 'x')], { MARVEEN_TOKEN_FILE: tf }), tf).toBe(2)
    }
    expect(seen).toHaveLength(0)
  })

  it('a non-2xx answer exits 1 with the status', async () => {
    reply = { status: 409, body: '{"error":"already_consumed"}' }
    const r = await run(['approval-consume', 'ab12', 'memory_maintenance', 'dani'])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('HTTP 409')
  })

  it('a redirect is not followed, so the token never reaches another host', async () => {
    reply = { status: 302, body: '', headers: { Location: `http://127.0.0.1:${port(other)}/steal` } }
    const r = await run(['directive-verify', '1'])
    expect(r.code).toBe(1)
    expect(otherHits).toBe(0)
  })

  it('an unreachable dashboard exits 3', async () => {
    const r = await run(['directive-verify', '1'], { MARVEEN_API_BASE: 'http://127.0.0.1:9' })
    expect(r.code).toBe(3)
    expect(r.stderr).toContain('could not be reached')
  })

  it('an id carrying a path (../, %2f, /) exits 2 and sends nothing', async () => {
    for (const args of [
      ['directive-verify', '../1'],
      ['directive-verify', '1/../2'],
      ['memory-move', '..%2f1', 'cold', 'dani'],
      ['memory-update', '7/..', 'dani', file('p.txt', 'x')],
      ['message-close', '5/../../api/x'],
      ['approval-status', '../approvals'],
      ['approval-consume', 'ab12/..', 'memory_maintenance', 'dani'],
    ]) {
      const r = await run(args)
      expect(r.code, args.join(' ')).toBe(2)
    }
    expect(seen).toHaveLength(0)
  })

  it('a MARVEEN_API_BASE off loopback exits 2 and sends nothing, for the message verb too', async () => {
    const env = { MARVEEN_API_BASE: `http://example.invalid:${port(api)}` }
    const r1 = await run(['directive-verify', '1'], env)
    expect(r1.code).toBe(2)
    expect(r1.stderr).toContain('neither loopback')
    const r2 = await run(['message', 'dani', 'samu', file('m2.txt', 'x')], env)
    expect(r2.code).toBe(2)
    expect(seen).toHaveLength(0)
  })

  it('loopback means the exact host, not a name that starts with or contains one', async () => {
    // Review of #2239: a prefix match (localhost.evil.test) kept every other test green.
    const check = (base: string) => new Promise<number>((resolve) => {
      execFile('python3', ['-I', join(REPO, 'scripts', 'lib', 'marveen_api.py'), '--check-env'],
        { env: { PATH: process.env.PATH!, MARVEEN_API_BASE: base } }, (err) => resolve(err ? (err.code as number) : 0))
    })
    for (const near of ['http://localhost.evil.test:3420', 'http://127.0.0.1.nip.io:3420', 'http://localhostx:3420',
      'http://evil.test/localhost', 'http://localhost@evil.test:3420']) {
      expect(await check(near), near).toBe(2)
    }
    for (const exact of ['http://localhost:3420', 'http://127.0.0.1:1', 'http://[::1]:3420', 'https://LOCALHOST:3420']) {
      expect(await check(exact), exact).toBe(0)
    }
  })

  it('a MARVEEN_TOKEN_FILE that is not a .dashboard-token exits 2 and sends nothing', async () => {
    const other = file('notes.txt', 'first line of some other file\n')
    const r = await run(['directive-verify', '1'], { MARVEEN_TOKEN_FILE: other })
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('.dashboard-token')
    expect((await run(['message', 'dani', 'samu', file('m3.txt', 'x')], { MARVEEN_TOKEN_FILE: other })).code).toBe(2)
    expect(seen).toHaveLength(0)
  })

  it("a remote base is accepted when it is exactly the install's own AGENT_API_ORIGIN or DASHBOARD_PUBLIC_URL", async () => {
    // The guard reads the install's .env next to scripts/, so the helper runs from a copied root.
    const root = mkdtempSync(join(tmpdir(), 'marveen-api-root-'))
    mkdirSync(join(root, 'scripts', 'lib'), { recursive: true })
    copyFileSync(join(REPO, 'scripts', 'lib', 'marveen_api.py'), join(root, 'scripts', 'lib', 'marveen_api.py'))
    writeFileSync(join(root, '.env'), 'WEB_PORT=3420\nAGENT_API_ORIGIN="https://dash.example.com/"\nDASHBOARD_PUBLIC_URL=https://public.example.com\n')
    const check = (base: string) => new Promise<number>((resolve) => {
      execFile('python3', ['-I', join(root, 'scripts', 'lib', 'marveen_api.py'), '--check-env'],
        { env: { PATH: process.env.PATH!, MARVEEN_API_BASE: base } }, (err) => resolve(err ? (err.code as number) : 0))
    })
    expect(await check('https://dash.example.com')).toBe(0)
    expect(await check('https://public.example.com/')).toBe(0)
    expect(await check('https://dash.example.com.evil.test')).toBe(2)
    expect(await check('http://dash.example.com')).toBe(2)
    expect(await check('http://[::1]:3420')).toBe(0)
  })

  it('the token is never in the argv the helper passes on', async () => {
    // The python core is started with the verb arguments only; the token is read inside it.
    const sh = (await import('node:fs')).readFileSync(HELPER, 'utf-8')
    expect(sh).not.toMatch(/dashboard-token|TOKEN=/)
  })
})

// VOICETOKENLEAK1101 PR-B (Dani 65425, Samu 65434): the helper READS the schedule list and never writes a schedule.
// The self-pace gate reads the command text, and a helper call names no route, so the guard is in the helper, the one
// place where the path is put together: any method but GET under the schedule route is refused before anything is
// sent, for every verb. The pin builds EVERY verb with sample arguments; the forged requests prove the guard holds for
// a verb or a path nobody wrote yet.
describe('marveen-api.sh: schedules are read only', () => {
  const API_PY = join(REPO, 'scripts', 'lib', 'marveen_api.py')
  const driver = file('sched-driver.py', [
    'import importlib.util, json, os, re, sys',
    'spec = importlib.util.spec_from_file_location("marveen_api", sys.argv[1])',
    'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
    'mode = sys.argv[2]',
    'if mode == "pin":',
    '    d = sys.argv[3]',
    '    f = os.path.join(d, "pin-x.txt"); open(f, "w").write("x")',
    '    j = os.path.join(d, "pin-s.json"); open(j, "w").write("{\\"a\\": 1}")',
    '    t = os.path.join(d, "pin-t.json"); open(t, "w").write("{\\"list\\": \\"target\\", \\"folders\\": []}")',
    '    c = os.path.join(d, "changes-t.json"); open(c, "w").write("{\\"a\\": 1}")',
    '    s = {',
    '        "message-close": ["7", "--result-file", f], "directive-verify": ["1"], "memory-search": ["dani", "q"],',
    '        "memory-save": ["dani", "warm", "k", f], "memory-retract": ["5", "dani"],',
    '        "memory-list": ["dani", "hot"], "memory-move": ["5", "cold", "dani"],',
    '        "memory-update": ["5", "dani", f], "daily-log": ["dani", f], "taskstate-save": ["dani", j],',
    '        "approval-request": ["dani", "memory_maintenance", "60", f], "approval-status": ["ap-1"],',
    '        "approval-consume": ["ap-1", "memory_maintenance", "dani"], "skill-propose": ["my-skill", f],',
    '        "kanban-list": [], "schedules-list": [], "memory-get": ["12"], "messages-list": ["dani"], "kanban-create": ["dani", "normal", f],',
    '        "kanban-move": ["c-1", "done"], "kanban-claim": ["c-1", "dani"], "kanban-release": ["c-1", "dani"],',
    '        "kanban-comment": ["c-1", "dani", f], "kanban-comments": ["c-1"], "kanban-stuck": [], "kanban-assign": ["c-1", "dani"], "kanban-archive": ["c-1"],',
    '        "task-runs": ["--since", "1700000000"],',
    '        "kanban-done-since": ["1700000000"], "agents-list": [], "vault-login": ["dani", "shop-example-com"], "program-login": ["dani", "shop-example-com"], "vault-logins": ["dani"],',
    '        "agent-restart": ["dani"], "federation-directory": [], "daily-log-read": ["dani"], "memory-backfill": [],',
    '        "kanban-project": ["c-1", "Spirit"], "kanban-due": ["c-1", "2027-01-08"], "note-add": ["dani", "dani", f], "note-list": [], "note-done": ["n1", "dani"],',
    '        "promise-add": ["dani", "ops-lead", "1893456000", f], "promise-close": ["a1b2c3d4", "dani", "done", f],',
    '        "promise-list": ["dani"],',
    '        "password-reset-request": ["alice"], "tts": ["dani", "123", f],',
    '        "schedule-propose": ["dani", "t", j], "schedule-propose-batch": ["dani", c],',
    '        "setting-propose": ["marveen", "OWNER_DRIVE_FOLDER", "--clear"],',
    '        "drive-folder-allow": ["marveen", t],',
    '        "skill-approval-request": ["marveen", "time-handling--800520bccc8d"],',
    '    }',
    '    verbs = re.findall(r"^ {2}([a-z-]+)(?= |$)", m.USAGE, re.M)',
    '    built = [[v] + list(m.build_request(v, s[v])[:2]) for v in verbs if v not in ("message", "broadcast")]',
    '    print(json.dumps({"verbs": verbs, "samples": sorted(s), "built": built}))',
    'elif mode == "guard-base":',
    '    m.api_base = lambda: sys.argv[3]',
    '    print(m.schedule_write_refused("POST", sys.argv[4]) or "ALLOWED")',
    'else:',
    '    meth, path = sys.argv[3], sys.argv[4]',
    '    m.build_request = lambda verb, args: (meth, path, {"x": 1}, {}, {})',
    '    sys.exit(m.main(["kanban-list"]))',
  ].join('\n') + '\n')
  const SCHED = '/api/' + 'schedules'
  const py = (args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => new Promise((resolve) => {
    execFile('python3', ['-I', driver, API_PY, ...args], {
      env: { PATH: process.env.PATH!, MARVEEN_API_BASE: `http://127.0.0.1:${port(api)}`, MARVEEN_TOKEN_FILE: tokenFile },
      timeout: 20_000,
    }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout, stderr }))
  })

  it('schedule-propose-batch: one POST with every file\'s task and changes in order; a bad name or body never leaves (SCHEDBATCH1222)', async () => {
    const a = file('changes-task-a.json', JSON.stringify({ enabled: false }))
    const b = file('changes-task-b.json', JSON.stringify({ command: 'x' }))
    const r = await run(['schedule-propose-batch', 'dani', a, b])
    expect(r.code, r.stderr).toBe(0)
    expect(seen.map((s) => [s.method, s.url, JSON.parse(s.body), s.headers['x-agent-id']])).toEqual([
      ['POST', '/api/schedule-proposals', { batch: [{ task: 'task-a', changes: { enabled: false } }, { task: 'task-b', changes: { command: 'x' } }] }, 'dani'],
    ])
    for (const bad of [['dani'], ['../x', a], ['dani', a, file('other.json', '{"a":1}')], ['dani', file('changes-Bad_Name.json', '{"a":1}')], ['dani', file('changes-bad.json', '{nem json')], ['dani', file('changes-empty.json', '{}')]]) {
      expect((await run(['schedule-propose-batch', ...bad])).code, bad.join(' ')).toBe(2)
    }
    expect(seen).toHaveLength(1)
  })

  it('drive-folder-allow: a POST of the file\'s request plus requested_by and X-Agent-Id; a bad file or name never leaves (DRIVELISTGZ1221)', async () => {
    const t = file('dfa-target.json', JSON.stringify({ list: 'target', folders: [{ id: '1AaaaFolder_-00001', name: 'december' }] }))
    const r = await run(['drive-folder-allow', 'marveen', t])
    expect(r.code, r.stderr).toBe(0)
    expect(seen.map((s) => [s.method, s.url, JSON.parse(s.body), s.headers['x-agent-id']])).toEqual([
      ['POST', '/api/drive-folder-allow', { list: 'target', folders: [{ id: '1AaaaFolder_-00001', name: 'december' }], requested_by: 'marveen' }, 'marveen'],
    ])
    const s = file('dfa-secret.json', JSON.stringify({ list: 'secret', folders: [{ path: '/x/keys', name: 'k' }] }))
    expect((await run(['drive-folder-allow', 'marveen', s])).code).toBe(0)
    expect(JSON.parse(seen[1].body)).toEqual({ list: 'secret', folders: [{ path: '/x/keys', name: 'k' }], requested_by: 'marveen' })
    // DRIVELISTLEVETEL1224: a removal goes out as the file holds it
    const off = file('dfa-remove.json', JSON.stringify({ op: 'remove', list: 'source', path: '/x/munka' }))
    expect((await run(['drive-folder-allow', 'marveen', off])).code).toBe(0)
    expect(JSON.parse(seen[2].body)).toEqual({ op: 'remove', list: 'source', path: '/x/munka', requested_by: 'marveen' })
    const forged = file('dfa-forged.json', JSON.stringify({ list: 'source', path: '/x', requested_by: 'samu' }))
    for (const bad of [['marveen', file('dfa-bad.json', '{nem json')], ['marveen', file('dfa-other.json', JSON.stringify({ list: 'both' }))], ['marveen', forged], ['../x', t], ['marveen']]) {
      expect((await run(['drive-folder-allow', ...bad])).code, bad.join(' ')).toBe(2)
    }
    expect(seen).toHaveLength(3)
  })

  it('setting-propose: a POST of {key, value, requested_by}; --clear sends an empty value; a value that is not a folder ID never leaves (GSETTINGGROMZO1220)', async () => {
    const r = await run(['setting-propose', 'marveen', 'OWNER_DRIVE_FOLDER', '1AaaaFolder_-00001'])
    expect(r.code, r.stderr).toBe(0)
    const c = await run(['setting-propose', 'marveen', 'OWNER_DRIVE_FOLDER', '--clear'])
    expect(c.code, c.stderr).toBe(0)
    expect(seen.map((s) => [s.method, s.url, JSON.parse(s.body)])).toEqual([
      ['POST', '/api/setting-proposals', { key: 'OWNER_DRIVE_FOLDER', value: '1AaaaFolder_-00001', requested_by: 'marveen' }],
      ['POST', '/api/setting-proposals', { key: 'OWNER_DRIVE_FOLDER', value: '', requested_by: 'marveen' }],
    ])
    for (const bad of [['marveen', 'OWNER_DRIVE_FOLDER', 'https://drive.google.com/x'], ['marveen', 'owner_drive', '1AaaaFolder_-00001'], ['marveen', 'OWNER_DRIVE_FOLDER']]) {
      expect((await run(['setting-propose', ...bad])).code, bad.join(' ')).toBe(2)
    }
    expect(seen).toHaveLength(2)
  })

  it('setting-propose AGENT_TOKENS_FOR: --add or --remove sends {key, op, agent, requested_by}, one name; anything else never leaves (AGENTTOKENS1104)', async () => {
    for (const flag of ['--add', '--remove']) {
      const r = await run(['setting-propose', 'marveen', 'AGENT_TOKENS_FOR', flag, 'qwen'])
      expect(r.code, r.stderr).toBe(0)
    }
    expect(seen.map((s) => [s.method, s.url, JSON.parse(s.body), s.headers['x-agent-id']])).toEqual([
      ['POST', '/api/setting-proposals', { key: 'AGENT_TOKENS_FOR', op: 'add', agent: 'qwen', requested_by: 'marveen' }, 'marveen'],
      ['POST', '/api/setting-proposals', { key: 'AGENT_TOKENS_FOR', op: 'remove', agent: 'qwen', requested_by: 'marveen' }, 'marveen'],
    ])
    for (const bad of [['--add', 'qwen,orsi'], ['--add'], ['--add', 'qwen', '--remove', 'orsi'], ['--add', 'qwen', '--add', 'orsi'], ['--add', 'qwen', '--clear'], ['--add', ''], ['qwen']]) {
      expect((await run(['setting-propose', 'marveen', 'AGENT_TOKENS_FOR', ...bad])).code, bad.join(' ')).toBe(2)
    }
    expect(seen).toHaveLength(2)
  })

  it('setting-propose NOTIFY_GROMZO: off, fallback or on; anything else never leaves (NOTIFYGROMZOPROPOSE1224, SLACKNOTIFYON1228)', async () => {
    for (const value of ['fallback', 'off', 'on']) {
      const r = await run(['setting-propose', 'marveen', 'NOTIFY_GROMZO', value])
      expect(r.code, r.stderr).toBe(0)
    }
    expect(seen.map((s) => [s.method, s.url, JSON.parse(s.body), s.headers['x-agent-id']])).toEqual([
      ['POST', '/api/setting-proposals', { key: 'NOTIFY_GROMZO', value: 'fallback', requested_by: 'marveen' }, 'marveen'],
      ['POST', '/api/setting-proposals', { key: 'NOTIFY_GROMZO', value: 'off', requested_by: 'marveen' }, 'marveen'],
      ['POST', '/api/setting-proposals', { key: 'NOTIFY_GROMZO', value: 'on', requested_by: 'marveen' }, 'marveen'],
    ])
    for (const bad of [['ON'], ['1AaaaFolder_-00001'], ['OFF'], [''], []]) {
      expect((await run(['setting-propose', 'marveen', 'NOTIFY_GROMZO', ...bad])).code, bad.join(' ')).toBe(2)
    }
    // the folder key keeps its own shape: these words are no folder ID
    expect((await run(['setting-propose', 'marveen', 'OWNER_DRIVE_FOLDER', 'off'])).code).toBe(2)
    expect(seen).toHaveLength(3)
  })

  it('setting-propose DRIVE_WORK_WITHOUT_ASKING: off, on or subfolders; anything else never leaves (DRIVEALTALANOS1229)', async () => {
    for (const value of ['on', 'off', 'subfolders']) {
      const r = await run(['setting-propose', 'marveen', 'DRIVE_WORK_WITHOUT_ASKING', value])
      expect(r.code, r.stderr).toBe(0)
    }
    expect(seen.map((s) => [s.method, s.url, JSON.parse(s.body)])).toEqual([
      ['POST', '/api/setting-proposals', { key: 'DRIVE_WORK_WITHOUT_ASKING', value: 'on', requested_by: 'marveen' }],
      ['POST', '/api/setting-proposals', { key: 'DRIVE_WORK_WITHOUT_ASKING', value: 'off', requested_by: 'marveen' }],
      ['POST', '/api/setting-proposals', { key: 'DRIVE_WORK_WITHOUT_ASKING', value: 'subfolders', requested_by: 'marveen' }],
    ])
    for (const bad of [['ON'], ['fallback'], ['log'], ['subfolder'], ['1AaaaFolder_-00001'], [''], []]) {
      expect((await run(['setting-propose', 'marveen', 'DRIVE_WORK_WITHOUT_ASKING', ...bad])).code, bad.join(' ')).toBe(2)
    }
    expect(seen).toHaveLength(3)
  })

  it('setting-propose VAULT_PROGRAM_LOGIN: on with a program file, off and unlock with the entry alone; anything else never leaves', async () => {
    const program = { path: '/srv/login.py', sha256: 'b'.repeat(64), args: ['login'], wrongCode: 3, notSentCode: 7 }
    const good = join(mkdtempSync(join(tmpdir(), 'program-')), 'program.json')
    writeFileSync(good, JSON.stringify(program))
    const key = 'VAULT_PROGRAM_LOGIN'
    for (const args of [['on', 'site-hu', good], ['off', 'site-hu'], ['unlock', 'site-hu']]) {
      const r = await run(['setting-propose', 'marveen', key, ...args])
      expect(r.code, r.stderr).toBe(0)
    }
    expect(seen.map((s) => [s.method, s.url, JSON.parse(s.body), s.headers['x-agent-id']])).toEqual([
      ['POST', '/api/setting-proposals', { key, op: 'on', entry: 'site-hu', program, requested_by: 'marveen' }, 'marveen'],
      ['POST', '/api/setting-proposals', { key, op: 'off', entry: 'site-hu', requested_by: 'marveen' }, 'marveen'],
      ['POST', '/api/setting-proposals', { key, op: 'unlock', entry: 'site-hu', requested_by: 'marveen' }, 'marveen'],
    ])
    const broken = `${good}.txt`
    writeFileSync(broken, '{ broken')
    for (const bad of [['on', 'site-hu'], ['on', 'site-hu', broken], ['off', 'site-hu', good], ['off', '../x'], ['set', 'site-hu'], ['off'], []]) {
      expect((await run(['setting-propose', 'marveen', key, ...bad])).code, bad.join(' ')).toBe(2)
    }
    expect(seen).toHaveLength(3)
  })

  it('setting-propose VAULT_ACL: one agent and its whole new list, or --none; anything else never leaves', async () => {
    const key = 'VAULT_ACL'
    for (const args of [['alpha', 'ONE_KEY', 'two-key.x'], ['alpha', '--none']]) {
      const r = await run(['setting-propose', 'marveen', key, ...args])
      expect(r.code, r.stderr).toBe(0)
    }
    expect(seen.map((s) => [s.method, s.url, JSON.parse(s.body), s.headers['x-agent-id']])).toEqual([
      ['POST', '/api/setting-proposals', { key, agent: 'alpha', secrets: ['ONE_KEY', 'two-key.x'], requested_by: 'marveen' }, 'marveen'],
      ['POST', '/api/setting-proposals', { key, agent: 'alpha', secrets: [], requested_by: 'marveen' }, 'marveen'],
    ])
    for (const bad of [[], ['alpha'], ['--none'], ['alpha', 'ONE_KEY', '--none'], ['al pha', 'ONE_KEY'], ['alpha', 'a b'], ['alpha', '../x'], ['alpha', 'ONE_KEY', '']]) {
      expect((await run(['setting-propose', 'marveen', key, ...bad])).code, bad.join(' ')).toBe(2)
    }
    expect(seen).toHaveLength(2)
  })

  it('setting-propose AGENT_MEMORY_ISOLATION: on or off and at least one agent name; anything else never leaves (MEMSHARED1104)', async () => {
    const key = 'AGENT_MEMORY_ISOLATION'
    for (const args of [['on', 'alpha'], ['off', 'alpha', 'beta']]) {
      const r = await run(['setting-propose', 'marveen', key, ...args])
      expect(r.code, r.stderr).toBe(0)
    }
    expect(seen.map((s) => [s.method, s.url, JSON.parse(s.body), s.headers['x-agent-id']])).toEqual([
      ['POST', '/api/setting-proposals', { key, op: 'on', agents: ['alpha'], requested_by: 'marveen' }, 'marveen'],
      ['POST', '/api/setting-proposals', { key, op: 'off', agents: ['alpha', 'beta'], requested_by: 'marveen' }, 'marveen'],
    ])
    for (const bad of [[], ['on'], ['alpha'], ['alpha', 'on'], ['fallback', 'alpha'], ['on', 'al pha'], ['on', 'alpha', '../x'], ['on', '']]) {
      expect((await run(['setting-propose', 'marveen', key, ...bad])).code, bad.join(' ')).toBe(2)
    }
    expect(seen).toHaveLength(2)
  })

  it('setting-propose SCHEDULED_DELIVERY_CHANNEL: the step only, gromzo or restore; a value of any kind never leaves (SCHEDGROMZO1224)', async () => {
    for (const op of ['gromzo', 'restore']) {
      const r = await run(['setting-propose', 'marveen', 'SCHEDULED_DELIVERY_CHANNEL', op])
      expect(r.code, r.stderr).toBe(0)
    }
    expect(seen.map((s) => [s.method, s.url, JSON.parse(s.body), s.headers['x-agent-id']])).toEqual([
      ['POST', '/api/setting-proposals', { key: 'SCHEDULED_DELIVERY_CHANNEL', op: 'gromzo', requested_by: 'marveen' }, 'marveen'],
      ['POST', '/api/setting-proposals', { key: 'SCHEDULED_DELIVERY_CHANNEL', op: 'restore', requested_by: 'marveen' }, 'marveen'],
    ])
    for (const bad of [['gromzo:owner'], ['slack:DMAS12345'], ['1AaaaFolder_-00001'], ['Gromzo'], [''], [], ['gromzo', 'x']]) {
      expect((await run(['setting-propose', 'marveen', 'SCHEDULED_DELIVERY_CHANNEL', ...bad])).code, bad.join(' ')).toBe(2)
    }
    expect((await run(['setting-propose', 'marveen', 'NOTIFY_GROMZO', 'restore'])).code).toBe(2)
    expect(seen).toHaveLength(2)
  })

  it('skill-approval-request: a POST to the pending skill\'s request-approval route naming the requester; a malformed id or name never leaves (SKILLAPPROVEGZ1221)', async () => {
    const r = await run(['skill-approval-request', 'marveen', 'time-handling--800520bccc8d'])
    expect(r.code, r.stderr).toBe(0)
    expect(seen.map((s) => [s.method, s.url, JSON.parse(s.body)])).toEqual([
      ['POST', '/api/skills/pending/time-handling--800520bccc8d/request-approval', { requested_by: 'marveen' }],
    ])
    expect(seen[0].headers['x-agent-id']).toBe('marveen')
    for (const bad of [['marveen', '../x--800520bccc8d'], ['marveen', 'time-handling'], ['marveen', 'time-handling--800520BCCC8D'],
      ['time-handling--800520bccc8d'], ['../marveen', 'time-handling--800520bccc8d'], ['marveen'], []]) {
      expect((await run(['skill-approval-request', ...bad])).code, bad.join(' ')).toBe(2)
    }
    expect(seen).toHaveLength(1)
  })

  it('schedules-list: a GET of the schedule list with the token header, nothing else', async () => {
    const r = await run(['schedules-list'])
    expect(r.code, r.stderr).toBe(0)
    expect(seen).toHaveLength(1)
    expect([seen[0].method, seen[0].url, seen[0].body]).toEqual(['GET', SCHED, ''])
    expect(seen[0].headers.authorization).toBe(`Bearer ${TOKEN}`)
    expect((await run(['schedules-list', 'extra'])).code).toBe(2)
    expect((await run(['schedules-list', '--agent', 'dani'])).code).toBe(2)
    expect(seen).toHaveLength(1)
  })

  it('pin: every verb, built with sample arguments, writes nothing under the schedule route', async () => {
    const r = await py(['pin', dir])
    expect(r.code, r.stderr).toBe(0)
    const { verbs, samples, built } = JSON.parse(r.stdout) as { verbs: string[]; samples: string[]; built: [string, string, string][] }
    // every verb of the usage has a sample here (a new verb fails until it gets one), and none is left over
    // message and broadcast run in marveen-api.sh (agent-msg.sh POSTs /api/messages; broadcast's list is agents-list's GET)
    expect([...verbs.filter((v) => v !== 'message' && v !== 'broadcast')].sort()).toEqual(samples)
    const writes = built.filter(([, method, path]) => path.split('?')[0]!.startsWith(SCHED) && method !== 'GET')
    expect(writes).toEqual([])
    expect(built.filter(([, , path]) => path.startsWith(SCHED))).toEqual([['schedules-list', 'GET', SCHED]])
  })

  it('a forged non-GET under the schedule route stops before the send, in every spelling; a GET goes', async () => {
    for (const [method, path] of [
      ['POST', SCHED], ['PUT', `${SCHED}/x`], ['DELETE', `${SCHED}/x`], ['PATCH', `${SCHED}/x/enable`],
      ['POST', '/api/x/../' + 'schedules'], ['POST', '/api/%73chedules'], ['post', `${SCHED}?a=1`], ['POST', `${SCHED}/`],
      ['POST', `/${SCHED}`], ['POST', `//${SCHED}/x`],
    ]) {
      const r = await py(['forged', method!, path!])
      expect(r.code, `${method} ${path}`).toBe(2)
      expect(r.stderr, `${method} ${path}`).toMatch(/only reads schedules.*nothing was sent/)
    }
    expect(seen).toHaveLength(0)
    const ok = await py(['forged', 'GET', SCHED])
    expect(ok.code, ok.stderr).toBe(0)
    expect(seen.map((s) => [s.method, s.url])).toEqual([['GET', SCHED]])
    // a non-GET elsewhere is not this guard's business
    expect((await py(['forged', 'POST', `${SCHED}x`])).code).toBe(0)
  })

  // Dani 65495: a base with a path, a query or a fragment turned the verb's own path into a query or a fragment, so a
  // kanban-comment went out as POST /api/schedules past the guard. The base is an origin only now, and the guard
  // looks at the path of the URL really sent.
  it('MARVEEN_API_BASE with a path, a query or a fragment exits 2 and sends nothing, for any verb', async () => {
    const origin = `http://127.0.0.1:${port(api)}`
    const c = file('c.txt', 'komment')
    for (const base of [`${origin}${SCHED}`, `${origin}${SCHED}?x=`, `${origin}${SCHED}#`, `${origin}/x`, `${origin}?a`, `${origin}#f`]) {
      const r = await run(['kanban-comment', 'c-1', 'dani', c], { MARVEEN_API_BASE: base })
      expect(r.code, base).toBe(2)
      expect(r.stderr, base).toMatch(/must be an origin only.*nothing was sent/)
      const m = await run(['message', 'dani', 'samu', file('m.txt', 'x')], { MARVEEN_API_BASE: base })
      expect(m.code, `message ${base}`).toBe(2)
    }
    expect(seen).toHaveLength(0)
    // the origin itself, with or without a trailing slash, still works
    for (const base of [origin, `${origin}/`]) {
      expect((await run(['kanban-list'], { MARVEEN_API_BASE: base })).code, base).toBe(0)
    }
    expect(seen.map((s) => s.url)).toEqual(['/api/kanban', '/api/kanban'])
  })

  it('the guard itself looks at the path of the URL really sent, even if a base with a path got past the env check', async () => {
    for (const base of [`http://127.0.0.1:1${SCHED}?x=`, `http://127.0.0.1:1${SCHED}#`, `http://127.0.0.1:1/${SCHED}?`]) {
      const r = await py(['guard-base', base, '/api/kanban/c-1/comments'])
      expect(r.stdout, base).toMatch(/only reads schedules/)
    }
    expect((await py(['guard-base', 'http://127.0.0.1:1', '/api/kanban/c-1/comments'])).stdout.trim()).toBe('ALLOWED')
  })
})

describe('vault-logins names the caller (COMTEXHELPER1205)', () => {
  it('a GET of the list with X-Agent-Id: without it the shared token names no agent, and the server answers []', async () => {
    const r = await run(['vault-logins', 'geri'])
    expect(r.code).toBe(0)
    expect(seen).toHaveLength(1)
    expect(seen[0].method).toBe('GET')
    expect(seen[0].url).toBe('/api/vault/web-logins')
    expect(seen[0].headers['x-agent-id']).toBe('geri')
  })

  it('no agent, two, or a malformed name: exit 2, nothing sent, and the usage names the argument', async () => {
    for (const args of [['vault-logins'], ['vault-logins', 'geri', 'dani'], ['vault-logins', 'Geri X']]) {
      const r = await run(args)
      expect(r.code).toBe(2)
      expect(r.stderr).toContain('vault-logins <agent>')
    }
    expect(seen).toHaveLength(0)
  })
})

// COMTEXHELPER1205: the voice reply the voice directive prescribes. The curl it replaced named the token file on the
// command line, which a sub-agent's gate refuses; the verb keeps the token in the helper and the text in a file.
describe('marveen-api.sh: tts', () => {
  it('POSTs the file text as JSON, with the agent in the body and in X-Agent-Id, and empties the file after', async () => {
    const f = join(dir, 'tts1', 'api-hang.txt')
    mkdirSync(dirname(f), { recursive: true })
    writeFileSync(f, '  Szia! `backtick` és $(nem fut)\nmásodik sor\n')
    const r = await run(['tts', 'dani', '12345', f, '--voice-model', 'hu_HU-imre-medium'])
    expect(r.code, r.stderr).toBe(0)
    expect(seen).toHaveLength(1)
    const [s] = seen
    expect([s.method, s.url]).toEqual(['POST', '/api/voice/tts'])
    expect(s.headers.authorization).toBe(`Bearer ${TOKEN}`)
    expect(s.headers['x-agent-id']).toBe('dani')
    expect(s.headers['content-type']).toBe('application/json')
    expect(JSON.parse(s.body)).toEqual({ chat_id: '12345', agent: 'dani', voice_model: 'hu_HU-imre-medium', text: 'Szia! `backtick` és $(nem fut)\nmásodik sor' })
    expect(readFileSync(f, 'utf-8')).toBe('')
  })

  it('without --voice-model the body carries none (the route picks the default)', async () => {
    const r = await run(['tts', 'dani', '1', file('api-hang.txt', 'x')])
    expect(r.code, r.stderr).toBe(0)
    expect(JSON.parse(seen[0].body)).toEqual({ chat_id: '1', agent: 'dani', text: 'x' })
  })

  it('a 200 with ok: false (the voice did not go out) exits 1 and keeps the file; so does an answer that is not JSON', async () => {
    const f = file('api-hang.txt', 'megtartandó')
    reply = { status: 200, body: '{"ok":false,"message_id":null}' }
    const r = await run(['tts', 'dani', '1', f])
    expect(r.code).toBe(1)
    expect(r.stderr).toMatch(/did not confirm the send/)
    expect(readFileSync(f, 'utf-8')).toBe('megtartandó')
    reply = { status: 200, body: 'not json' }
    expect((await run(['tts', 'dani', '1', f])).code).toBe(1)
    expect(readFileSync(f, 'utf-8')).toBe('megtartandó')
  })

  it('a server error exits 1 and keeps the file', async () => {
    const f = file('api-hang.txt', 'megtartandó')
    reply = { status: 500, body: '{"error":"TTS failed"}' }
    expect((await run(['tts', 'dani', '1', f])).code).toBe(1)
    expect(readFileSync(f, 'utf-8')).toBe('megtartandó')
  })

  it('a bad call sends nothing: a malformed agent, chat id or voice model, a missing argument, an empty file', async () => {
    const f = file('api-hang.txt', 'x')
    for (const args of [
      ['tts', 'Dani!', '1', f], ['tts', 'dani', '-100123', f], ['tts', 'dani', 'abc', f], ['tts', 'dani', '1'],
      ['tts', 'dani', '1', f, '--voice-model', 'a b'], ['tts', 'dani', '1', f, '--voice-model', '../x'],
      ['tts', 'dani', '1', f, 'extra'],
    ]) {
      expect((await run(args)).code, args.join(' ')).toBe(2)
    }
    expect((await run(['tts', 'dani', '1', file('api-hang.txt', '  \n')])).code).toBe(2)
    expect((await run(['tts', 'dani', '1', file('hang-other.txt', '  \n')])).code).toBe(2)
    expect(seen).toHaveLength(0)
  })

  it('waits longer than the other verbs: above the route\'s 90 s synthesis limit', () => {
    const src = readFileSync(join(REPO, 'scripts', 'lib', 'marveen_api.py'), 'utf-8')
    const t = Number(/^TTS_TIMEOUT_S = (\d+)$/m.exec(src)?.[1])
    expect(t).toBeGreaterThan(90)
    expect(src).toContain("{'timeout': TTS_TIMEOUT_S, 'require_ok': True}")
    expect(src).toContain('OPENER.open(req, timeout=wait_s)')
  })
})
