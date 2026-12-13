// PR 3497: a block that is exactly a generated template carries no hand-written line, whatever the record says.
import { afterAll, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  const dir = mkdtempSync(join(tmpdir(), 'generated-exact-'))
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
