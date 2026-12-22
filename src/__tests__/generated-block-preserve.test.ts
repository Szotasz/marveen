// GENBLOCKHAND1013: a line written by hand INSIDE a generated CLAUDE.md block
// must survive the next ensure*Section replace. Measured 2026-10-13 15:08:03:
// the dashboard boot's ensureEvidenceSection(MAIN) dropped a rule line, which had
// been added inside the evidence-rule block the evening before.

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { writeGeneratedClaudeMd, keepHandLines, handLines, handLinesInOrder, generatedBlockBody, isInsertionOf } from '../web/generated-block-preserve.js'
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

  it('a hand edit plus a template change keeps only the hand line; the old template lines are not copied out', () => {
    writeFileSync(file, doc('old template a\nold template b'))
    ensure('old template a\nold template b')
    writeFileSync(file, doc('old template a\nmy own rule\nold template b'))
    ensure('new template line')
    const after = readFileSync(file, 'utf-8')
    expect(after).toContain(`${E('evidence-rule')}\n\nmy own rule\n\n## After`)
    expect(after).not.toContain('old template')
    expect(generatedBlockBody(after, 'evidence-rule')).toBe('\nnew template line\n')
  })

  it('switching to a short (compact) body with a hand line inside the full body moves only the hand line', () => {
    const full = Array.from({ length: 30 }, (_, i) => `full rule ${i}`).join('\n')
    writeFileSync(file, doc(full))
    ensure(full)
    writeFileSync(file, doc(full.replace('full rule 7\n', 'full rule 7\nmy own rule\n')))
    ensure('short rule\nsee CLAUDE-details.md')
    const after = readFileSync(file, 'utf-8')
    expect(after).not.toContain('full rule')
    expect(after.slice(after.indexOf(E('evidence-rule')))).toBe(`${E('evidence-rule')}\n\nmy own rule\n\n## After\n\ntail\n`)
  })

  it('a hand-written fenced snippet keeps its fence lines, even though the template has fences too', () => {
    const tmpl = 'run this:\n```bash\ncmd one\n```\nend'
    writeFileSync(file, doc(tmpl))
    ensure(tmpl)
    writeFileSync(file, doc(tmpl.replace('\nend', '\n```bash\nmy cmd\n```\nend')))
    ensure(tmpl.replace('cmd one', 'cmd two'))
    const after = readFileSync(file, 'utf-8')
    expect(after).toContain(`${E('evidence-rule')}\n\n\`\`\`bash\nmy cmd\n\`\`\`\n\n## After`)
  })

  it('a hand line equal to a template line is kept (lines are compared in order, not as a set)', () => {
    writeFileSync(file, doc('a\nb'))
    ensure('a\nb')
    writeFileSync(file, doc('a\nb\na'))
    ensure('a\nb')
    const after = readFileSync(file, 'utf-8')
    expect(after).toContain(`${E('evidence-rule')}\n\na\n\n## After`)
    expect(generatedBlockBody(after, 'evidence-rule')).toBe('\na\nb\n')
  })

  it('a pass that removes the block (profile change) keeps the hand lines where the block stood', () => {
    writeFileSync(file, doc('gen a\ngen b'))
    ensure('gen a\ngen b')
    writeFileSync(file, doc('gen a\nmy own rule\ngen b'))
    const existing = readFileSync(file, 'utf-8')
    const removed = existing.replace(new RegExp(`\\n*${B('evidence-rule').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${E('evidence-rule')}`), '')
    expect(writeGeneratedClaudeMd(file, existing, removed, 'evidence-rule', store)).toBe(true)
    expect(readFileSync(file, 'utf-8')).toBe('# Persona\n\nintro\n\nmy own rule\n\n## After\n\ntail\n')
    // without a hand line the block simply goes
    writeFileSync(file, doc('gen a\ngen b'))
    ensure('gen a\ngen b')
    const clean = readFileSync(file, 'utf-8')
    writeGeneratedClaudeMd(file, clean, clean.replace(/\n*<!-- BEGIN[\s\S]*?-->[\s\S]*?<!-- END GENERATED: evidence-rule -->/, ''), 'evidence-rule', store)
    expect(readFileSync(file, 'utf-8')).toBe('# Persona\n\nintro\n\n## After\n\ntail\n')
  })

  it('an older store that holds only the hash still works: unchanged body replaced, inserted hand line kept', () => {
    writeFileSync(file, doc('line one\nline two'))
    const h = createHash('sha256').update('\nline one\nline two\n').digest('hex').slice(0, 32)
    writeFileSync(join(store, 'generated-blocks.json'), JSON.stringify({ [file]: { 'evidence-rule': h } }))
    ensure('line one\nline two\nline three')
    expect(generatedBlockBody(readFileSync(file, 'utf-8'), 'evidence-rule')).toBe('\nline one\nline two\nline three\n')
    writeFileSync(file, doc('line one\nmine\nline two\nline three'))
    writeFileSync(join(store, 'generated-blocks.json'), JSON.stringify({ [file]: { 'evidence-rule': h } }))
    ensure('line one\nline two\nline three')
    expect(readFileSync(file, 'utf-8')).toContain(`${E('evidence-rule')}\n\nmine\n\n## After`)
  })

  it('an older hash-only store, a hand line and a template change in one pass: the hand line is moved out, not dropped', () => {
    const h = createHash('sha256').update('\nline one\nline two\n').digest('hex').slice(0, 32)
    writeFileSync(file, doc('line one\nmine\nline two'))
    writeFileSync(join(store, 'generated-blocks.json'), JSON.stringify({ [file]: { 'evidence-rule': h } }))
    ensure('line one\nline 2 rewritten')
    const after = readFileSync(file, 'utf-8')
    expect(after.slice(after.indexOf(E('evidence-rule')))).toContain('mine')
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

  it('a matching recorded body (or an older store\'s matching hash) means pure generator output: nothing moved', () => {
    const existing = doc('old')
    const body = generatedBlockBody(existing, 'evidence-rule')!
    const h = createHash('sha256').update(body).digest('hex').slice(0, 32)
    expect(keepHandLines(existing, regen(existing, 'new'), 'evidence-rule', { body }).moved).toEqual([])
    expect(keepHandLines(existing, regen(existing, 'new'), 'evidence-rule', h).moved).toEqual([])
    expect(keepHandLines(existing, regen(existing, 'new'), 'evidence-rule', { body: '\nolder\n' }).moved).toEqual(['old'])
    // a hash that no longer matches: the hand edit is certain, the generated text unknown: moved as before (rather spill than drop)
    const r = keepHandLines(existing, regen(existing, 'new'), 'evidence-rule', 'other')
    expect([r.moved, r.dropped]).toEqual([['old'], []])
  })

  it('handLinesInOrder: matches as early as possible, keeps hand runs whole', () => {
    expect(handLinesInOrder('a\n```\nx\n```\n```\nmine\n```\nb', 'a\n```\nx\n```\nb')).toEqual(['```', 'mine', '```'])
    expect(handLinesInOrder('a\nh1\nb\n\nh2\nc', 'a\nb\nc')).toEqual(['h1', '', 'h2'])
    expect(handLinesInOrder('a\nb', 'a\nb')).toEqual([])
    // the mirror case: a hand snippet BEFORE a template fence with the same opener stays one balanced run
    expect(handLinesInOrder('```bash\nmy cmd\n```\n```bash\ncmd one\n```', '```bash\ncmd one\n```')).toEqual(['```bash', 'my cmd', '```'])
  })

  it('handLinesInOrder: a hand snippet before a template fence, with template text before it, is not split (review of 45f509a)', () => {
    expect(handLinesInOrder('a\n```\nmine\n```\n```\nx\n```\nb', 'a\n```\nx\n```\nb')).toEqual(['```', 'mine', '```'])
    expect(handLinesInOrder('run this:\n```bash\nmy cmd\n```\n```bash\ncmd one\n```\nend', 'run this:\n```bash\ncmd one\n```\nend'))
      .toEqual(['```bash', 'my cmd', '```'])
    // the same snippet AFTER the template fence, and a tilde fence holding a backtick line, stay whole too
    expect(handLinesInOrder('run this:\n```bash\ncmd one\n```\n```bash\nmy cmd\n```\nend', 'run this:\n```bash\ncmd one\n```\nend'))
      .toEqual(['```bash', 'my cmd', '```'])
    expect(handLinesInOrder('a\n~~~\n```\n~~~\n```\nx\n```\nb', 'a\n```\nx\n```\nb')).toEqual(['~~~', '```', '~~~'])
  })

  it('handLinesInOrder: a repeated line keeps the hand order as written (fewest hand runs, then early)', () => {
    // generated X / Y, old X / H / X / Y: one hand run either way; the early match reads it as "H, X" inserted after X
    expect(handLinesInOrder('X\nH\nX\nY', 'X\nY')).toEqual(['H', 'X'])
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

  it('each writer passes the name of the block it writes (the BEGIN marker of the *_BLOCK_RE it tests)', () => {
    const read = (p: string) => readFileSync(join(__dirname, '..', 'web', p), 'utf-8')
    const src = read('agent-scaffold.ts')
    const names = new Map<string, string>()
    for (const m of (src + read('agent-package/marker.ts')).matchAll(/const (\w+)_BEGIN = ['`]<!-- BEGIN GENERATED: ([\w-]+)/g)) names.set(m[1], m[2])
    const fns = src.split(/\n(?=(?:export )?function \w+)/)
    const calls = fns.flatMap((f) => {
      const passed = [...f.matchAll(/writeGeneratedClaudeMd\(claudeMdPath, existing, \w+, '([\w-]+)'(?:,|\))/g)].map((m) => m[1])
      if (!passed.length) return []
      const written = [...f.matchAll(/(\w+)_BLOCK_RE\.test\(existing\)/g)].map((m) => names.get(m[1]))
      return passed.map((name) => ({ fn: /function (\w+)/.exec(f)?.[1], name, ok: written.includes(name) }))
    })
    expect(calls.length).toBeGreaterThanOrEqual(17)
    expect(calls.filter((c) => !c.ok)).toEqual([])
  })
})
