/**
 * Memory Wiki (#3220): the read-only /api/memwiki/* endpoints and the display mask.
 *
 * The acceptance conditions from the maintainer: secret-shaped parts of memories and channel messages are
 * masked before they reach the page, and every endpoint only reads. Fake secrets are built at run time so
 * no literal token shape sits in this file.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const memDir = mkdtempSync(join(tmpdir(), 'memwiki-test-'))

vi.mock('../config.js', async () => {
  const actual = await vi.importActual<typeof import('../config.js')>('../config.js')
  return { ...actual, MAIN_AGENT_ID: 'main', ALLOWED_CHAT_ID: 'test-chat', OLLAMA_URL: '' }
})

vi.mock('../web/agent-file-memory.js', async () => {
  const actual = await vi.importActual<typeof import('../web/agent-file-memory.js')>('../web/agent-file-memory.js')
  return {
    ...actual,
    liveFleetFileMemory: () => new Map([
      ['main', { dir: memDir, shared: true }],
      ['helper', { dir: memDir, shared: true }],
    ]),
  }
})

import { initDatabase, getDb } from '../db.js'
import { tryHandleMemoryWiki } from '../web/routes/memory-wiki.js'
import { maskForDisplay, maskDeep, MASK } from '../web/memory-wiki-redact.js'
import type { RouteContext } from '../web/routes/types.js'

const ANTHROPIC = 'sk-ant-' + 'api03-' + 'Q'.repeat(12) + '7'.repeat(12) + 'w'.repeat(12)
const GOOGLE = 'AI' + 'za' + 'Sy' + 'B1c2'.repeat(9)
const GITHUB = 'gh' + 'p_' + 'a1B2'.repeat(9)
const OPAQUE = 'Zx9' + 'Qw8Er7Ty6Ui5Op4As3Df2Gh1Jk0LmNb'
const PEM_BODY = 'MIIE' + 'vQIB'.repeat(7)
const PEM = '-----BEGIN ' + 'PRIVATE KEY-----\n' + PEM_BODY + '\nabc\n-----END ' + 'PRIVATE KEY-----'

async function get(path: string, method = 'GET') {
  let status = 200
  let raw = ''
  const res = {
    writeHead: (code: number) => { status = code },
    setHeader: () => {},
    end: (b?: string) => { raw = b || '' },
  }
  const url = new URL('http://localhost:3420' + path)
  const ctx: RouteContext = { req: {} as any, res: res as any, path: url.pathname, method, url }
  const handled = await tryHandleMemoryWiki(ctx)
  return { handled, status, raw, body: raw ? JSON.parse(raw) : null }
}

const T0 = Math.floor(new Date(2026, 10, 20, 10, 0, 0).getTime() / 1000)

function seed() {
  const db = getDb()
  const mem = db.prepare(
    "INSERT INTO memories (chat_id, content, sector, salience, created_at, accessed_at, agent_id, category, auto_generated, keywords) VALUES ('test-chat', ?, 'semantic', 1.0, ?, ?, ?, ?, 0, ?)",
  )
  mem.run(`Radio key for the stream: ${ANTHROPIC} (rotated later)`, T0, T0, 'main', 'hot', 'radio, stream')
  mem.run(`Radio schedule moved to 08:00; google key ${GOOGLE}`, T0 + 60, T0 + 60, 'main', 'warm', 'Rádió, schedule')
  mem.run('Unrelated note about cooking', T0 + 120, T0 + 120, 'main', 'cold', 'cooking')
  mem.run(`Helper memory with jelszó: Kutya123 and ${OPAQUE}`, T0 + 180, T0 + 180, 'helper', 'warm', 'radio')
  db.prepare('INSERT INTO daily_logs (agent_id, date, content, created_at) VALUES (?, ?, ?, ?)')
    .run('main', '2026-11-20', `## 10:05 Radio\nDeployed with token=${'abcdef0123456789abcdef'}`, T0 + 300)
  db.prepare(`INSERT INTO conversation_log (agent_id, chat_id, direction, message_id, text, ts, created_at) VALUES (?, 'test-chat', ?, ?, ?, '', ?)`)
    .run('main', 'in', '1', `here is the radio github token ${GITHUB} please store it`, T0 + 400)
}

beforeEach(() => {
  initDatabase(':memory:')
  seed()
  rmSync(memDir, { recursive: true, force: true })
  mkdirSync(memDir, { recursive: true })
  writeFileSync(join(memDir, 'MEMORY.md'), '- [Radio](radio-page.md) — the radio\n')
  writeFileSync(join(memDir, 'radio-page.md'), `---\nname: radio-page\ndescription: Radio setup\ntype: project\n---\n\nKey block:\n${PEM}\n\nSee [[other-page]].\n`)
  writeFileSync(join(memDir, 'other-page.md'), '---\nname: other-page\ndescription: Other\n---\n\nBack to [the radio](radio-page.md).\n')
})

afterAll(() => { rmSync(memDir, { recursive: true, force: true }) })

describe('maskForDisplay', () => {
  it('masks known token shapes, labelled secrets, Hungarian labels, opaque runs and key blocks', () => {
    const text = [ANTHROPIC, GOOGLE, GITHUB, OPAQUE, 'jelszó: Kutya123', 'password=hunter22', PEM].join(' | ')
    const out = maskForDisplay(text)
    for (const s of [ANTHROPIC, GOOGLE, GITHUB, OPAQUE, 'Kutya123', 'hunter22', PEM_BODY]) expect(out).not.toContain(s)
    expect(out).toContain('jelszó: ' + MASK)
    expect(out).not.toContain('<REDACTED>')
  })

  it('leaves ordinary prose, dates and slugs alone', () => {
    const prose = 'A jelszó megváltozott 2026-11-20-án; see radio-page.md and memory-wiki, 08:00 Budapest.'
    expect(maskForDisplay(prose)).toBe(prose)
  })

  it('is idempotent and masks nested values', () => {
    const once = maskForDisplay(`x ${ANTHROPIC} y`)
    expect(maskForDisplay(once)).toBe(once)
    const deep = maskDeep({ a: [{ b: `k ${GITHUB}` }], n: 3, ok: true })
    expect(JSON.stringify(deep)).not.toContain(GITHUB)
    expect(deep.n).toBe(3)
  })
})

describe('/api/memwiki', () => {
  it('never returns a seeded secret from any endpoint', async () => {
    const paths = [
      '/api/memwiki/overview', '/api/memwiki/overview?agent=all', '/api/memwiki/subjects', '/api/memwiki/subjects/radio',
      '/api/memwiki/subjects/radio?agent=all', '/api/memwiki/days', '/api/memwiki/days/2026-11-20', '/api/memwiki/files',
      '/api/memwiki/files/radio-page.md', '/api/memwiki/agents',
    ]
    for (const p of paths) {
      const r = await get(p)
      expect(r.handled).toBe(true)
      expect(r.status, p).toBe(200)
      for (const s of [ANTHROPIC, GOOGLE, GITHUB, OPAQUE, 'Kutya123', 'abcdef0123456789abcdef', PEM_BODY]) {
        expect(r.raw, `${p} leaks ${s.slice(0, 6)}`).not.toContain(s)
      }
    }
  })

  it('masks a secret even where the text is clipped across it', async () => {
    const long = 'x'.repeat(380) + ' ' + ANTHROPIC
    getDb().prepare(
      "INSERT INTO memories (chat_id, content, sector, salience, created_at, accessed_at, agent_id, category, auto_generated, keywords) VALUES ('test-chat', ?, 'semantic', 1.0, ?, ?, 'main', 'hot', 0, 'clip')",
    ).run(long, T0 + 900, T0 + 900)
    const r = await get('/api/memwiki/overview')
    expect(r.raw).not.toContain(ANTHROPIC.slice(0, 14))
  })

  it('folds subjects by case and accent and links related subjects', async () => {
    const r = await get('/api/memwiki/subjects/radio')
    expect(r.body.count).toBe(2)
    expect(r.body.related.map((x: any) => x.slug)).toEqual(expect.arrayContaining(['stream', 'schedule']))
    expect(r.body.messages_total).toBe(1)
    expect(r.body.messages_from_owner).toBe(1)
    expect(r.body.files.map((f: any) => f.file)).toContain('radio-page.md')
  })

  it('shows a day with its log, memories and owner messages', async () => {
    const r = await get('/api/memwiki/days/2026-11-20')
    expect(r.body.log).toHaveLength(1)
    expect(r.body.memories.length).toBe(3)
    expect(r.body.messages_in).toBe(1)
  })

  it('resolves [[links]] and markdown links between memory files, with backlinks', async () => {
    const r = await get('/api/memwiki/files/radio-page.md')
    expect(r.body.links).toEqual([{ name: 'other-page', file: 'other-page.md' }])
    expect(r.body.backlinks).toEqual([{ file: 'other-page.md', name: 'other-page' }])
    const list = await get('/api/memwiki/files?agent=helper')
    expect(list.body.shared_with_main).toBe(true)
  })

  it('does not follow a link inside the memory folder', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'memwiki-outside-'))
    writeFileSync(join(outside, 'secret.md'), 'outside the memory folder')
    symlinkSync(join(outside, 'secret.md'), join(memDir, 'linked.md'))
    const r = await get('/api/memwiki/files/linked.md')
    expect(r.status).toBe(404)
    rmSync(outside, { recursive: true, force: true })
  })

  it('is read only: any other method is refused and nothing is written', async () => {
    const before = (getDb().prepare('SELECT COUNT(*) AS n FROM memories').get() as { n: number }).n
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const r = await get('/api/memwiki/overview', m)
      expect(r.handled).toBe(true)
      expect(r.status).toBe(405)
    }
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM memories').get() as { n: number }).n).toBe(before)
  })

  it('rejects bad input and leaves other paths alone', async () => {
    expect((await get('/api/memwiki/overview?agent=..%2Fetc')).status).toBe(400)
    expect((await get('/api/memwiki/files/..%2F..%2Fetc%2Fpasswd')).status).toBe(404)
    expect((await get('/api/memwiki/subjects/%E0%A4%A')).status).toBe(400)
    expect((await get('/api/memwiki/days/2026-13-99')).status).toBe(404)
    expect((await get('/api/memories')).handled).toBe(false)
    expect((await get('/api/memwikifoo')).handled).toBe(false)
  })
})
