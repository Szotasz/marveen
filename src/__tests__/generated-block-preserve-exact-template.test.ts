// PR 3497: a block that is exactly a generated template carries no hand-written line, whatever the record says.
import { afterAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { writeGeneratedClaudeMd } from '../web/generated-block-preserve.js'

const BEGIN = '<!-- BEGIN GENERATED: api-helper (auto-generated, do not edit by hand) -->'
const END = '<!-- END GENERATED: api-helper -->'
const FULL = '\n## Dashboard\nline A\nline B\nline C\n'
const SHORT = '\n## Dashboard\npointer line\n'
const wrap = (body: string) => `# Agent\n\nowner\n\n${BEGIN}${body}${END}\n`

const dirs: string[] = []
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
function setup() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'generated-exact-')))
  dirs.push(dir)
  return { file: join(dir, 'CLAUDE.md'), storeDir: join(dir, 'records') }
}

it('a complete template put back outside the writer is not moved after the END marker', async () => {
  const { mkdirSync } = await import('node:fs')
  const { file, storeDir } = setup()
  mkdirSync(storeDir)
  writeFileSync(file, wrap(FULL))
  // the section's pass shortens the block (recorded)
  expect(writeGeneratedClaudeMd(file, wrap(FULL), wrap(SHORT), 'api-helper', storeDir, FULL)).toBe(true)
  expect(readFileSync(file, 'utf8')).toBe(wrap(SHORT))
  // the launch fallback puts the complete block back, outside the writer
  writeFileSync(file, wrap(FULL))
  // the next pass shortens again
  writeGeneratedClaudeMd(file, readFileSync(file, 'utf8'), wrap(SHORT), 'api-helper', storeDir, FULL)
  const result = readFileSync(file, 'utf8')
  expect(result).toBe(wrap(SHORT))
  expect(result.slice(result.indexOf(END) + END.length)).toBe('\n')
})

it('control: the complete template plus one hand-written line still moves that line after END', async () => {
  const { mkdirSync } = await import('node:fs')
  const { file, storeDir } = setup()
  mkdirSync(storeDir)
  const edited = FULL.replace('line B\n', 'line B\nHAND LINE\n')
  writeFileSync(file, wrap(SHORT))
  writeGeneratedClaudeMd(file, wrap(SHORT), wrap(SHORT), 'api-helper', storeDir, FULL)
  writeFileSync(file, wrap(edited))
  writeGeneratedClaudeMd(file, wrap(edited), wrap(SHORT), 'api-helper', storeDir, FULL)
  const result = readFileSync(file, 'utf8')
  expect(result.slice(0, result.indexOf(END) + END.length)).toBe(wrap(SHORT).trimEnd())
  expect(result.slice(result.indexOf(END) + END.length)).toContain('HAND LINE')
})

it('the complete template put back outside the writer plus one hand-written line: only that line moves after END', async () => {
  const { mkdirSync } = await import('node:fs')
  const { file, storeDir } = setup()
  mkdirSync(storeDir)
  writeFileSync(file, wrap(FULL))
  // the section's pass shortens the block (recorded), with both templates known to the writer
  const templates = [FULL, SHORT]
  writeGeneratedClaudeMd(file, wrap(FULL), wrap(SHORT), 'api-helper', storeDir, templates)
  // the launch fallback puts the complete block back, outside the writer; a line is then added inside it
  const edited = FULL.replace('line B\n', 'line B\nHAND LINE\n')
  writeFileSync(file, wrap(edited))
  writeGeneratedClaudeMd(file, wrap(edited), wrap(SHORT), 'api-helper', storeDir, templates)
  const result = readFileSync(file, 'utf8')
  expect(result.slice(0, result.indexOf(END) + END.length)).toBe(wrap(SHORT).trimEnd())
  expect(result.slice(result.indexOf(END) + END.length)).toBe('\n\nHAND LINE\n')
})

it('control: a record whose body the block still holds comes first, so template lines written again by hand are kept', async () => {
  const { mkdirSync } = await import('node:fs')
  const { file, storeDir } = setup()
  mkdirSync(storeDir)
  const templates = [FULL, SHORT]
  writeGeneratedClaudeMd(file, wrap(SHORT), wrap(SHORT), 'api-helper', storeDir, templates)
  // the shortened block with the complete template's other lines written again by hand after its pointer line
  const edited = SHORT.replace('pointer line\n', 'pointer line\nline A\nline B\nline C\n')
  writeFileSync(file, wrap(edited))
  writeGeneratedClaudeMd(file, wrap(edited), wrap(SHORT), 'api-helper', storeDir, templates)
  const result = readFileSync(file, 'utf8')
  expect(result.slice(0, result.indexOf(END) + END.length)).toBe(wrap(SHORT).trimEnd())
  expect(result.slice(result.indexOf(END) + END.length)).toBe('\n\nline A\nline B\nline C\n')
})

// Review R1 of 2026-12-13 (both legs): the owner edits the restored block before the next pass. The record still
// names SHORT, so only the body the restore put back (the last argument, from the receipt's "restored") tells the
// writer which lines are generated. These templates are the ambiguous kind: every line of SHORT is a line of FULL.
// Measured 2026-12-13 15:34 on the unchanged candidate 3146cb17: the four cases red; green after the fix (15:43).
describe('review R1: a restored block edited before the next pass, the restored body known to the pass', () => {
  const templates = [FULL, SHORT]
  const after = (text: string) => text.slice(text.indexOf(END) + END.length)
  /** The pass shortens (recorded), the restore puts the complete block back, the owner edits it, the pass runs again. */
  function pass(edited: string): string {
    const { file, storeDir } = setup()
    mkdirSync(storeDir)
    writeGeneratedClaudeMd(file, wrap(FULL), wrap(SHORT), 'api-helper', storeDir, templates)
    writeFileSync(file, wrap(edited))
    writeGeneratedClaudeMd(file, wrap(edited), wrap(SHORT), 'api-helper', storeDir, templates, FULL)
    const result = readFileSync(file, 'utf8')
    expect(result.slice(0, result.indexOf(END) + END.length)).toBe(wrap(SHORT).trimEnd())
    return after(result)
  }

  it('a line deleted: nothing is copied after the END marker', () => {
    expect(pass(FULL.replace('line B\n', ''))).toBe('\n')
  })

  it('a line reworded: only the reworded line moves after the END marker', () => {
    expect(pass(FULL.replace('line B\n', 'line B reworded\n'))).toBe('\n\nline B reworded\n')
  })

  it('a line replaced by a hand-written one: only that line moves after the END marker', () => {
    expect(pass(FULL.replace('line B\n', 'HAND LINE\n'))).toBe('\n\nHAND LINE\n')
  })

  it("a hand-written line equal to the shortened template's pointer line: only that line moves after the END marker", () => {
    expect(pass(`${FULL}pointer line\n`)).toBe('\n\npointer line\n')
  })
})
