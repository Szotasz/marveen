// DREAMLISTCAP1217: the memories list route caps a page at 200 rows, and the dream-engine read every tier with one
// capped memory-list call, so on a fleet with more rows a bucket worked on a cut list (measured: the main agent's
// warm tier 200 of 756, its 30-day cold rows 97 of 273). The blocks now page with --offset until a short page.
// These tests RUN the shipped python blocks of the HU and EN recipe against a fake helper that serves rows by
// limit/offset: every row arrives, a list that moves between pages is reported and counted once, a helper that
// always answers a full page stops at the page cap, and the memory-health block only reads (it moves nothing).
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), 'utf-8')
const RECIPES = {
  hu: read('scheduled-tasks', 'dream-engine', 'SKILL.md'),
  en: read('i18n', 'en', 'scheduled-tasks', 'dream-engine', 'SKILL.md'),
}

const section = (text: string, from: string, to: string) => {
  const a = text.indexOf(from)
  const b = text.indexOf(to, a)
  if (a < 0 || b < 0) throw new Error(`section ${from} not found`)
  return text.slice(a, b)
}
// The python block of a bucket that reads memories: the heredoc body between the opening line and the closing PY.
function block(text: string, bucket: 0 | 1 | 2): { args: string[]; code: string } {
  const next = ['### Bucket 1', '### Bucket 2', '### Bucket 3'][bucket]
  const s = section(text, `### Bucket ${bucket}`, next)
  const re = /python3 -I - ([^\n]*?)<<'PY'\n([\s\S]*?)\nPY\n/g
  for (let m = re.exec(s); m; m = re.exec(s)) {
    if (m[2].includes('"memory-list"')) return { args: m[1].trim() ? m[1].trim().split(/\s+/) : [], code: m[2] }
  }
  throw new Error(`no memory-list block in Bucket ${bucket}`)
}

// A fake marveen-api.sh: logs every call, serves `FAKE_ROWS` rows per tier by --limit/--offset.
// FAKE_MODE=jump: after the first page the last row jumps to the top (a search between two pages).
// FAKE_MODE=drop: after the first page a row of that page (id 50) leaves the tier (moved or retracted elsewhere).
// FAKE_MODE=full: every page is full of fresh ids (a helper that never ends).
const FAKE_PY = String.raw`
import json, os, sys, time
args = sys.argv[1:]
with open(os.environ["FAKE_LOG"], "a") as f:
    f.write(" ".join(args) + "\n")
mode = os.environ.get("FAKE_MODE", "normal")
n = int(os.environ.get("FAKE_ROWS", "450"))
now = int(time.time())
verb = args[0]
if verb in ("agents-list", "daily-log-read"):
    print("[]")
    sys.exit(0)
if verb != "memory-list":
    print("unexpected verb " + verb, file=sys.stderr)
    sys.exit(2)
ag, tier = args[1], args[2]
limit = int(args[args.index("--limit") + 1])
off = int(args[args.index("--offset") + 1]) if "--offset" in args else 0
def row(i):
    return {"id": i, "agent_id": ag, "category": tier, "content": f"{tier} row {i}", "keywords": "",
            "created_at": now - 60, "updated_at": now - 30 * 86400 if tier == "hot" else None}
if mode == "full":
    ids = range(off * 1000 + 1, off * 1000 + limit + 1)
else:
    order = list(range(1, n + 1))
    if mode == "jump" and off > 0:
        order = [order[-1]] + order[:-1]
    if mode == "drop" and off > 0:
        order = [i for i in order if i != 50]
    ids = order[off:off + limit]
print(json.dumps([row(i) for i in ids]))
`

let dir = ''
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'dream-paging-'))
  mkdirSync(join(dir, 'scripts'))
  writeFileSync(join(dir, 'fake.py'), FAKE_PY)
  writeFileSync(join(dir, 'scripts', 'marveen-api.sh'), `#!/bin/bash\nexec python3 -I "${join(dir, 'fake.py')}" "$@"\n`)
})
afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }) })

let runNo = 0
function run(text: string, bucket: 0 | 1 | 2, mode: 'normal' | 'jump' | 'drop' | 'full', args?: string[]) {
  const b = block(text, bucket)
  const code = b.code.replaceAll('{{INSTALL_DIR}}', dir).replaceAll('{{MAIN_AGENT_ID}}', 'main')
  const log = join(dir, `calls-${++runNo}.log`)
  writeFileSync(log, '')
  const r = spawnSync('python3', ['-I', '-', ...(args ?? b.args)], {
    input: code, encoding: 'utf-8', timeout: 110_000, maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, FAKE_LOG: log, FAKE_MODE: mode },
  })
  const calls = readFileSync(log, 'utf-8').split('\n').filter(Boolean)
  return { code: r.status, out: r.stdout, err: r.stderr, calls }
}
const listCalls = (calls: string[], tier: string) => calls.filter((c) => c.startsWith(`memory-list main ${tier} `))

const L = {
  hu: { coldCount: '| cold sor: 450 ', cut: 'a lista lapozás közben elmozdult vagy elérte a 100 lapot', coldRead: 'cold sor olvasva: 449',
    moved: 'a lista lapozás közben elmozdult, egy sor kimaradhatott', capped: 'elérte a 100 lapot, 20000 sor olvasva, a lista csonka',
    stale: 'ANTIKVALT hot: 450 ' },
  en: { coldCount: '| cold rows: 450 ', cut: 'the list moved while paging or hit 100 pages', coldRead: 'cold rows read: 449',
    moved: 'the list moved while paging, a row may have been skipped', capped: 'hit 100 pages, 20000 rows read, the list is cut',
    stale: 'STALE hot: 450 ' },
}

for (const lang of ['hu', 'en'] as const) {
  const text = RECIPES[lang]
  const s = L[lang]
  describe(`dream-engine reads every row of a tier, page by page (${lang}, DREAMLISTCAP1217)`, () => {
    it('Bucket 0 probe: 450 cold rows over three pages, no cut note', () => {
      const r = run(text, 0, 'normal')
      expect(r.code, r.err).toBe(0)
      expect(r.out).toContain(s.coldCount)
      expect(r.out).not.toContain(s.cut)
      // every later page starts one row back, so the boundary row can be compared
      expect(listCalls(r.calls, 'cold')).toEqual([0, 199, 398].map((o) => `memory-list main cold --limit 200 --offset ${o} --json`))
    })

    it('Bucket 0 cold pass: a list that moved between pages counts each row once and says it may be cut', () => {
      const r = run(text, 0, 'jump', ['cold', 'main'])
      expect(r.code, r.err).toBe(0)
      const rows = r.out.split('\n').filter((l) => l.startsWith('main |'))
      expect(rows).toHaveLength(449)
      expect(new Set(rows).size).toBe(449)
      expect(r.out).toContain(s.coldRead)
      expect(r.out).toContain(s.cut)
    })

    it('Bucket 0 cold pass: a row that leaves the tier between pages shifts the boundary, which is reported, and no row is skipped', () => {
      const r = run(text, 0, 'drop', ['cold', 'main'])
      expect(r.code, r.err).toBe(0)
      const rows = r.out.split('\n').filter((l) => l.startsWith('main |'))
      expect(rows).toContain('main | cold row 201')
      expect(new Set(rows).size).toBe(rows.length)
      expect(r.out).toContain(s.cut)
    })

    it('Bucket 1: every hot and warm row of the day, no warning', () => {
      const r = run(text, 1, 'normal')
      expect(r.code, r.err).toBe(0)
      expect(r.out.split('\n').filter((l) => l.startsWith('main | hot |'))).toHaveLength(450)
      expect(r.out.split('\n').filter((l) => l.startsWith('main | warm |'))).toHaveLength(450)
      expect(r.out).not.toContain(s.moved)
    })

    it('Bucket 1: a list that moved between pages is reported, each row once', () => {
      const r = run(text, 1, 'jump')
      expect(r.code, r.err).toBe(0)
      const hot = r.out.split('\n').filter((l) => l.startsWith('main | hot |'))
      expect(hot).toHaveLength(449)
      expect(new Set(hot).size).toBe(449)
      expect(r.out).toContain(`main/hot: ${s.moved}`)
      expect(r.out).toContain(`main/warm: ${s.moved}`)
    })

    it('Bucket 1: a row that leaves the tier between pages is reported, the row behind the boundary is read', () => {
      const r = run(text, 1, 'drop')
      expect(r.code, r.err).toBe(0)
      const hot = r.out.split('\n').filter((l) => l.startsWith('main | hot |'))
      expect(hot.some((l) => l.endsWith('hot row 201'))).toBe(true)
      expect(new Set(hot).size).toBe(hot.length)
      expect(r.out).toContain(`main/hot: ${s.moved}`)
      expect(r.out).toContain(`main/warm: ${s.moved}`)
    })

    it('Bucket 1: a helper that always answers a full page stops at 100 pages and says so', () => {
      const r = run(text, 1, 'full')
      expect(r.code, r.err).toBe(0)
      expect(listCalls(r.calls, 'hot')).toHaveLength(100)
      expect(listCalls(r.calls, 'warm')).toHaveLength(100)
      expect(r.out).toContain(`main/hot: ${s.capped}`)
      expect(r.out).toContain(`main/warm: ${s.capped}`)
    }, 120_000)

    it('Bucket 2: sees every stale hot row, reads every page and moves nothing itself', () => {
      const r = run(text, 2, 'normal')
      expect(r.code, r.err).toBe(0)
      expect(r.out).toContain(s.stale)
      expect(listCalls(r.calls, 'hot')).toHaveLength(3)
      expect(listCalls(r.calls, 'warm')).toHaveLength(3)
      expect(r.calls.every((c) => c.startsWith('agents-list') || c.startsWith('memory-list '))).toBe(true)
      expect(r.calls.some((c) => c.startsWith('memory-move'))).toBe(false)
    })

    it('Bucket 2: a list that moved between pages is reported', () => {
      const r = run(text, 2, 'jump')
      expect(r.code, r.err).toBe(0)
      expect(r.out).toContain(`main/hot: ${s.moved}`)
    })

    it('Bucket 2: a row that leaves the tier between pages is reported', () => {
      const r = run(text, 2, 'drop')
      expect(r.code, r.err).toBe(0)
      expect(r.out).toContain(`main/hot: ${s.moved}`)
      expect(r.out).toContain(`main/warm: ${s.moved}`)
    })
  })
}
