// GENBLOCKHAND1013: a line written by hand INSIDE a generated CLAUDE.md block
// must survive the next ensure*Section replace. Measured 2026-10-13 15:08:03:
// the dashboard boot's ensureEvidenceSection(MAIN) dropped a rule line, which had
// been added inside the evidence-rule block the evening before.

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { writeGeneratedClaudeMd, keepHandLines, handLines, generatedBlockBody, isInsertionOf } from '../web/generated-block-preserve.js'
import { buildEvidenceBody } from '../web/agent-scaffold.js'

const B = (n: string) => `<!-- BEGIN GENERATED: ${n} (auto-generated, do not edit by hand) -->`
const E = (n: string) => `<!-- END GENERATED: ${n} -->`
const doc = (body: string, name = 'evidence-rule') => `# Persona\n\nintro\n\n${B(name)}\n${body}\n${E(name)}\n\n## After\n\ntail\n`
// What an ensure pass computes: the same file with the block body regenerated.
const regen = (text: string, body: string, name = 'evidence-rule') =>
  text.replace(new RegExp(`${B(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${E(name)}`), `${B(name)}\n${body}\n${E(name)}`)

let dir: string
let store: string
let file: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'genblock-'))
  store = join(dir, 'store')
  mkdirSync(store)
  file = join(dir, 'CLAUDE.md')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function ensure(body: string, name = 'evidence-rule'): boolean {
  const existing = readFileSync(file, 'utf-8')
  return writeGeneratedClaudeMd(file, existing, regen(existing, body, name), name, store)
}

describe('writeGeneratedClaudeMd', () => {
  it('replays 2026-10-13: a rule added inside the evidence-rule block survives the boot ensure', () => {
    const tmpl = buildEvidenceBody(true)
    const rule = '**Minden állításnak forrása van.**'
    writeFileSync(file, doc(tmpl))
    ensure(tmpl) // boot before the edit: block current, hash recorded
    const edited = readFileSync(file, 'utf-8').replace('## Tények és találgatás\n', `## Tények és találgatás\n\n${rule}\n`)
    writeFileSync(file, edited)

    expect(ensure(tmpl)).toBe(true)
    const after = readFileSync(file, 'utf-8')
    expect(after).toContain(rule)
    expect(generatedBlockBody(after, 'evidence-rule')).toBe(`\n${tmpl}\n`)
    expect(after.indexOf(rule)).toBeGreaterThan(after.indexOf(E('evidence-rule')))
    expect(after.indexOf(rule)).toBeLessThan(after.indexOf('## After'))
  })

  it('rescues the hand line also when no hash was ever recorded (first boot after the upgrade)', () => {
    writeFileSync(file, doc('line one\nmy own rule\nline two'))
    ensure('line one\nline two')
    const after = readFileSync(file, 'utf-8')
    expect(after).toContain(`${E('evidence-rule')}\n\nmy own rule\n\n## After`)
  })

  it('is idempotent: the rescued line is not duplicated and the next pass does not write', () => {
    writeFileSync(file, doc('line one\nmy own rule\nline two'))
    ensure('line one\nline two')
    const once = readFileSync(file, 'utf-8')
    const mtime = statSync(file).mtimeMs
    expect(ensure('line one\nline two')).toBe(false)
    expect(readFileSync(file, 'utf-8')).toBe(once)
    expect(statSync(file).mtimeMs).toBe(mtime)
    expect(once.split('my own rule').length).toBe(2)
  })

  it('a template change replaces a recorded, untouched body without spilling the old template', () => {
    writeFileSync(file, doc('old template line'))
    ensure('old template line') // equal: records the hash
    expect(existsSync(join(store, 'generated-blocks.json'))).toBe(true)
    ensure('new template line')
    const after = readFileSync(file, 'utf-8')
    expect(after).not.toContain('old template line')
    expect(generatedBlockBody(after, 'evidence-rule')).toBe('\nnew template line\n')
  })

  it('a hand edit plus a template change keeps the hand line (the old template line is kept too, never lost)', () => {
    writeFileSync(file, doc('old template line'))
    ensure('old template line')
    writeFileSync(file, doc('old template line\nmy own rule'))
    ensure('new template line')
    const after = readFileSync(file, 'utf-8')
    expect(after).toContain('my own rule')
    expect(generatedBlockBody(after, 'evidence-rule')).toBe('\nnew template line\n')
  })

  it('without a store dir it still writes (the rescue runs, the hash is not recorded)', () => {
    rmSync(store, { recursive: true })
    writeFileSync(file, doc('a\nmine'))
    expect(ensure('a')).toBe(true)
    expect(readFileSync(file, 'utf-8')).toContain(`${E('evidence-rule')}\n\nmine`)
    expect(existsSync(store)).toBe(false)
  })

  it('only the named block is touched; a hand line in another block is left for that block\'s own pass', () => {
    writeFileSync(file, `${doc('ev\nhand-ev')}\n${B('fleet-auth')}\nfa\nhand-fa\n${E('fleet-auth')}\n`)
    ensure('ev')
    const after = readFileSync(file, 'utf-8')
    expect(generatedBlockBody(after, 'fleet-auth')).toBe('\nfa\nhand-fa\n')
    expect(after).toContain(`${E('evidence-rule')}\n\nhand-ev`)
  })
})

describe('keepHandLines / handLines', () => {
  it('a block name is matched whole: fleet-roster does not match fleet-roster-x', () => {
    const t = `${B('fleet-roster-x')}\nx\n${E('fleet-roster-x')}\n`
    expect(generatedBlockBody(t, 'fleet-roster')).toBeNull()
    expect(keepHandLines(t, t.replace('x\n', 'y\n'), 'fleet-roster', undefined).moved).toEqual([])
  })

  it('keeps order and separates non-adjacent runs with one blank line', () => {
    expect(handLines('a\nh1\nh2\nb\n\nh3\nc', 'a\nb\nc')).toEqual(['h1', 'h2', '', 'h3'])
  })

  it('a matching recorded hash means pure generator output: nothing moved', () => {
    const existing = doc('old')
    const body = generatedBlockBody(existing, 'evidence-rule')!
    const h = createHash('sha256').update(body).digest('hex').slice(0, 32)
    expect(keepHandLines(existing, regen(existing, 'new'), 'evidence-rule', h).moved).toEqual([])
    expect(keepHandLines(existing, regen(existing, 'new'), 'evidence-rule', 'other').moved).toEqual(['old'])
  })

  it('no recorded hash and a stale template (new lines missing from the old body): replaced, the old lines reported as dropped, nothing spilled', () => {
    const existing = doc('old template a\nold template b')
    const r = keepHandLines(existing, regen(existing, 'new template a'), 'evidence-rule', undefined)
    expect(r.moved).toEqual([])
    expect(r.dropped).toEqual(['old template a', 'old template b'])
    expect(r.text).not.toContain('old template')
  })

  it('isInsertionOf: the template survives in order, only lines were added', () => {
    expect(isInsertionOf('a\nmine\nb\n\nc', 'a\nb\nc')).toBe(true)
    expect(isInsertionOf('a\nc', 'a\nb\nc')).toBe(false)
    expect(isInsertionOf('b\na', 'a\nb')).toBe(false)
  })
})

// Every ensure*Section that regenerates a BEGIN GENERATED block must write through the guard; a direct
// atomicWriteFileSync of the regenerated text drops a hand-written line again. A new section added later
// with the old two-line write fails here.
describe('agent-scaffold: every generated-block writer goes through the guard', () => {
  it('no function that tests a *_BLOCK_RE against the file writes the regenerated text directly', () => {
    const src = readFileSync(join(__dirname, '..', 'web', 'agent-scaffold.ts'), 'utf-8')
    const fns = src.split(/\n(?=(?:export )?function \w+)/)
    const writers = fns.filter((f) => /_BLOCK_RE\.test\(existing\)/.test(f) && /claudeMdPath/.test(f))
    expect(writers.length).toBeGreaterThanOrEqual(17)
    const direct = writers.filter((f) => /atomicWriteFileSync\(claudeMdPath, updated\)/.test(f))
      .map((f) => /function (\w+)/.exec(f)?.[1])
    expect(direct).toEqual([])
  })
})
