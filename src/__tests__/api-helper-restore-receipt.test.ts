// PR 3497: the receipt beside a CLAUDE.md and the restore script that reads it. Synthetic data only.
import { afterAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { API_HELPER_RESTORE_FILE, recordApiHelperRestoreReceipt, removeApiHelperRestoreReceipt } from '../web/api-helper-restore-receipt.js'

const BEGIN = '<!-- BEGIN GENERATED: api-helper (auto-generated, do not edit by hand) -->'
const END = '<!-- END GENERATED: api-helper -->'
const FULL = '\nFULL guidance line 1\nFULL guidance line 2\n'
const SHORT = '\nSHORT pointer\n'
const wrap = (body: string) => `# Agent\n\nowner\n\n${BEGIN}${body}${END}\n\ntail\n`
const SCRIPT = join(process.cwd(), 'scripts', 'api-helper-restore.cjs')

const dirs: string[] = []
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
function tmp(): string { const d = mkdtempSync(join(tmpdir(), 'api-helper-receipt-')); dirs.push(d); return d }
function fixture(text: string) {
  const dir = tmp()
  const file = join(dir, 'CLAUDE.md')
  writeFileSync(file, text)
  return { dir, file, receipt: join(dir, API_HELPER_RESTORE_FILE) }
}
const restore = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' })

describe('recordApiHelperRestoreReceipt', () => {
  it('writes { version, short, full } beside the file when the body differs, mode 0600', () => {
    const f = fixture(wrap(SHORT))
    recordApiHelperRestoreReceipt(f.file, FULL)
    expect(JSON.parse(readFileSync(f.receipt, 'utf8'))).toEqual({ version: 1, short: SHORT, full: FULL })
    expect(readFileSync(f.receipt, 'utf8').endsWith('}\n')).toBe(true)
    expect(statSync(f.receipt).mode & 0o777).toBe(0o600)
  })

  it('removes an existing receipt when the block is the complete body, when there is no block, and on request', () => {
    const f = fixture(wrap(FULL))
    writeFileSync(f.receipt, '{}')
    recordApiHelperRestoreReceipt(f.file, FULL)
    expect(existsSync(f.receipt)).toBe(false)
    writeFileSync(f.file, '# no block here\n')
    writeFileSync(f.receipt, '{}')
    recordApiHelperRestoreReceipt(f.file, FULL)
    expect(existsSync(f.receipt)).toBe(false)
    writeFileSync(f.receipt, '{}')
    removeApiHelperRestoreReceipt(f.file)
    expect(existsSync(f.receipt)).toBe(false)
    expect(() => removeApiHelperRestoreReceipt(f.file)).not.toThrow()
    expect(() => recordApiHelperRestoreReceipt(join(f.dir, 'missing.md'), FULL)).not.toThrow()
  })

  it('never throws when the file or its directory cannot be read or written', () => {
    expect(() => recordApiHelperRestoreReceipt('/synthetic/missing/dir/CLAUDE.md', FULL)).not.toThrow()
    expect(() => removeApiHelperRestoreReceipt('/synthetic/missing/dir/CLAUDE.md')).not.toThrow()
    const f = fixture(wrap(SHORT))
    // a directory where the receipt file belongs: neither write nor remove can succeed
    mkdirSync(join(f.receipt, 'inner'), { recursive: true })
    expect(() => recordApiHelperRestoreReceipt(f.file, FULL)).not.toThrow()
    expect(() => removeApiHelperRestoreReceipt(f.file)).not.toThrow()
    const dirAsFile = tmp()
    expect(() => recordApiHelperRestoreReceipt(dirAsFile, FULL)).not.toThrow()
  })
})

describe('scripts/api-helper-restore.cjs with the real receipt', () => {
  it('restores a shortened file to the complete text, keeping everything around the block', () => {
    const f = fixture(wrap(SHORT))
    recordApiHelperRestoreReceipt(f.file, FULL)
    const r = restore(f.file)
    expect(r.status).toBe(0)
    expect(r.stderr).toBe(`api-helper: the preflight could not run; the complete inline Dashboard guidance was put back from the receipt (${f.file})\n`)
    expect(readFileSync(f.file, 'utf8')).toBe(wrap(FULL))
  })

  it('keeps the file mode', () => {
    const f = fixture(wrap(SHORT))
    recordApiHelperRestoreReceipt(f.file, FULL)
    spawnSync('chmod', ['640', f.file])
    restore(f.file)
    expect(statSync(f.file).mode & 0o777).toBe(0o640)
  })

  it('leaves an edited block as it is', () => {
    const f = fixture(wrap(SHORT))
    recordApiHelperRestoreReceipt(f.file, FULL)
    const edited = wrap(`${SHORT}hand line\n`)
    writeFileSync(f.file, edited)
    const r = restore(f.file)
    expect(r.status).toBe(0)
    expect(r.stderr.trim().split('\n')).toHaveLength(1)
    expect(readFileSync(f.file, 'utf8')).toBe(edited)
  })

  it('leaves the file as it is without a receipt', () => {
    const f = fixture(wrap(SHORT))
    const r = restore(f.file)
    expect(r.status).toBe(0)
    expect(r.stderr.trim().split('\n')).toHaveLength(1)
    expect(readFileSync(f.file, 'utf8')).toBe(wrap(SHORT))
  })

  it('always exits 0: no argument, too many, a missing file', () => {
    for (const args of [[], ['a', 'b'], [join(tmp(), 'nope.md')]]) {
      const r = restore(...args)
      expect(r.status).toBe(0)
      expect(r.stderr.trim().split('\n')).toHaveLength(1)
    }
  })

  it('restores the real file behind a symlinked CLAUDE.md', () => {
    const f = fixture(wrap(SHORT))
    recordApiHelperRestoreReceipt(f.file, FULL)
    const other = tmp()
    const link = join(other, 'CLAUDE.md')
    symlinkSync(f.file, link)
    expect(restore(link).status).toBe(0)
    expect(readFileSync(f.file, 'utf8')).toBe(wrap(FULL))
    expect(existsSync(join(other, API_HELPER_RESTORE_FILE))).toBe(false)
  })
})
