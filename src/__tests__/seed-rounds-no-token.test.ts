import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

// SEEDNOTOKEN1218: the shipped scheduled rounds read the dashboard through `bash {{INSTALL_DIR}}/scripts/marveen-api.sh`,
// which reads the token itself. A recipe that does `TOKEN="$(cat .../.dashboard-token)"` and then
// `curl -H "Authorization: Bearer $TOKEN"` puts the token on a command line, where every process of the same user
// can read it (ps), and it teaches the agent the same habit. nap-zaro and kanban-audit did exactly that in 11 places
// each language; this file keeps every shipped round (Hungarian source and English copy) free of both patterns.

const ROOT = join(__dirname, '..', '..')
const ROUND_DIRS = ['seed-scheduled-tasks', join('i18n', 'en', 'seed-scheduled-tasks')]

const read = (file: string): string => readFileSync(file, 'utf-8')

function walk(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry)
    if (statSync(p).isDirectory()) out.push(...walk(p))
    else if (p.endsWith('.md')) out.push(p)
  }
  return out
}

const FILES = ROUND_DIRS.flatMap((d) => walk(join(ROOT, d)))

const TOKEN_FILE = /\.dashboard-token/
const BEARER = /Authorization:\s*Bearer/i

/** Every line of `text` that carries one of the two patterns, as `file:line: text`. */
function offenders(file: string, text: string): string[] {
  return text.split('\n').flatMap((l, i) => (TOKEN_FILE.test(l) || BEARER.test(l) ? [`${file.slice(ROOT.length + 1)}:${i + 1}: ${l.trim().slice(0, 100)}`] : []))
}

describe('shipped scheduled rounds carry no dashboard token', () => {
  it('finds the round files at all (positive control)', () => {
    for (const d of ROUND_DIRS) expect(FILES.some((f) => f.startsWith(join(ROOT, d) + '/')), d).toBe(true)
    for (const round of ['nap-zaro', 'kanban-audit']) {
      expect(FILES.filter((f) => f.includes(`${round}/SKILL.md`)), round).toHaveLength(2)
    }
    // the references are walked too, not only SKILL.md
    expect(FILES.some((f) => f.includes(join('kanban-audit', 'references')))).toBe(true)
  })

  it('the matcher catches both patterns (so a zero below is a real zero)', () => {
    expect(offenders(join(ROOT, 'x.md'), 'TOKEN="$(cat {{INSTALL_DIR}}/store/.dashboard-token)"')).toHaveLength(1)
    expect(offenders(join(ROOT, 'x.md'), 'curl -s -H "Authorization: Bearer $TOKEN" "http://localhost:$PORT/api/kanban"')).toHaveLength(1)
    expect(offenders(join(ROOT, 'x.md'), 'bash {{INSTALL_DIR}}/scripts/marveen-api.sh kanban-list --json')).toHaveLength(0)
  })

  it('no .md under seed-scheduled-tasks/ or i18n/en/seed-scheduled-tasks/ names the token file or sends a Bearer header', () => {
    expect(FILES.flatMap((f) => offenders(f, read(f)))).toEqual([])
  })

  it('the two rewritten rounds neither curl the dashboard nor resolve its port: the helper does both', () => {
    const rounds = FILES.filter((f) => /(nap-zaro|kanban-audit)[/\\]SKILL\.md$/.test(f))
    expect(rounds).toHaveLength(4)
    for (const f of rounds) {
      const text = read(f)
      expect(text, f).not.toMatch(/\bcurl\s[^\n]*localhost|WEB_PORT=|\$TOKEN\b/)
      expect(text, f).toContain('{{INSTALL_DIR}}/scripts/marveen-api.sh')
    }
  })
})
