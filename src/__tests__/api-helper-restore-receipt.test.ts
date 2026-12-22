// PR 3497: the receipt in the install's store and the restore script that reads it. Synthetic data only.
import { afterAll, describe, expect, it } from 'vitest'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { LEGACY_API_HELPER_RESTORE_FILE, recordApiHelperRestoreReceipt, removeApiHelperRestoreReceipt, restoredApiHelperBody } from '../web/api-helper-restore-receipt.js'

const BEGIN = '<!-- BEGIN GENERATED: api-helper (auto-generated, do not edit by hand) -->'
const END = '<!-- END GENERATED: api-helper -->'
const FULL = '\nFULL guidance line 1\nFULL guidance line 2\n'
const SHORT = '\nSHORT pointer\n'
const wrap = (body: string) => `# Agent\n\nowner\n\n${BEGIN}${body}${END}\n\ntail\n`
const SCRIPT = join(process.cwd(), 'scripts', 'api-helper-restore.cjs')

const dirs: string[] = []
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
function tmp(): string { const d = realpathSync(mkdtempSync(join(tmpdir(), 'api-helper-receipt-'))); dirs.push(d); return d }
// The contract, computed independently of the module: store/api-helper-restore/<sha256 of the real path>.json
const receiptIn = (storeDir: string, file: string) =>
  join(storeDir, 'api-helper-restore', createHash('sha256').update(realpathSync(file)).digest('hex') + '.json')
// An install root with a COPY of the script in scripts/ (its store is <root>/store), never the repository's own.
function install() {
  const root = tmp()
  mkdirSync(join(root, 'scripts'))
  mkdirSync(join(root, 'store'))
  const script = join(root, 'scripts', 'api-helper-restore.cjs')
  copyFileSync(SCRIPT, script)
  return { root, store: join(root, 'store'), script }
}
function fixture(text: string) {
  const inst = install()
  const dir = tmp()
  const file = join(dir, 'CLAUDE.md')
  writeFileSync(file, text)
  mkdirSync(join(inst.store, 'api-helper-restore'))
  return { ...inst, dir, file, receipt: receiptIn(inst.store, file) }
}
type Fx = ReturnType<typeof fixture>
const restore = (f: { script: string }, ...args: string[]) => spawnSync(process.execPath, [f.script, ...args], { encoding: 'utf8' })

describe('recordApiHelperRestoreReceipt', () => {
  it('writes { version, path, short, full } into the store when the body differs, mode 0600', () => {
    const f = fixture(wrap(SHORT))
    recordApiHelperRestoreReceipt(f.store, f.file, FULL, SHORT)
    expect(JSON.parse(readFileSync(f.receipt, 'utf8'))).toEqual({ version: 1, path: realpathSync(f.file), short: SHORT, full: FULL })
    expect(readFileSync(f.receipt, 'utf8').endsWith('}\n')).toBe(true)
    expect(statSync(f.receipt).mode & 0o777).toBe(0o600)
  })

  it('removes an existing receipt when the block is the complete body, when there is no block, and on request', () => {
    const f = fixture(wrap(FULL))
    writeFileSync(f.receipt, '{}')
    recordApiHelperRestoreReceipt(f.store, f.file, FULL, FULL)
    expect(existsSync(f.receipt)).toBe(false)
    writeFileSync(f.file, '# no block here\n')
    writeFileSync(f.receipt, '{}')
    recordApiHelperRestoreReceipt(f.store, f.file, FULL, null)
    expect(existsSync(f.receipt)).toBe(false)
    writeFileSync(f.receipt, '{}')
    removeApiHelperRestoreReceipt(f.store, f.file)
    expect(existsSync(f.receipt)).toBe(false)
    expect(() => removeApiHelperRestoreReceipt(f.store, f.file)).not.toThrow()
    expect(() => recordApiHelperRestoreReceipt(f.store, join(f.dir, 'missing.md'), FULL, null)).not.toThrow()
  })

  it('never throws when the file or its directory cannot be read or written', () => {
    expect(() => recordApiHelperRestoreReceipt(tmp(), '/synthetic/missing/dir/CLAUDE.md', FULL, null)).not.toThrow()
    expect(() => removeApiHelperRestoreReceipt(tmp(), '/synthetic/missing/dir/CLAUDE.md')).not.toThrow()
    const f = fixture(wrap(SHORT))
    // a directory where the receipt file belongs: neither write nor remove can succeed
    mkdirSync(join(f.receipt, 'inner'), { recursive: true })
    expect(() => recordApiHelperRestoreReceipt(f.store, f.file, FULL, SHORT)).not.toThrow()
    expect(() => removeApiHelperRestoreReceipt(f.store, f.file)).not.toThrow()
    const dirAsFile = tmp()
    expect(() => recordApiHelperRestoreReceipt(dirAsFile, dirAsFile, FULL, null)).not.toThrow()
  })
})

describe('scripts/api-helper-restore.cjs with the real receipt', () => {
  it('restores a shortened file to the complete text, keeping everything around the block', () => {
    const f = fixture(wrap(SHORT))
    recordApiHelperRestoreReceipt(f.store, f.file, FULL, SHORT)
    const r = restore(f, f.file)
    expect(r.status).toBe(0)
    expect(r.stderr).toBe(`api-helper: the preflight could not run; the complete inline Dashboard guidance was put back from the receipt (${f.file})\n`)
    expect(readFileSync(f.file, 'utf8')).toBe(wrap(FULL))
  })

  it('keeps the file mode', () => {
    const f = fixture(wrap(SHORT))
    recordApiHelperRestoreReceipt(f.store, f.file, FULL, SHORT)
    spawnSync('chmod', ['640', f.file])
    restore(f, f.file)
    expect(statSync(f.file).mode & 0o777).toBe(0o640)
  })

  it('leaves an edited block as it is', () => {
    const f = fixture(wrap(SHORT))
    recordApiHelperRestoreReceipt(f.store, f.file, FULL, SHORT)
    const edited = wrap(`${SHORT}hand line\n`)
    writeFileSync(f.file, edited)
    const r = restore(f, f.file)
    expect(r.status).toBe(0)
    expect(r.stderr.trim().split('\n')).toHaveLength(1)
    expect(readFileSync(f.file, 'utf8')).toBe(edited)
  })

  it('leaves the file as it is without a receipt', () => {
    const f = fixture(wrap(SHORT))
    const r = restore(f, f.file)
    expect(r.status).toBe(0)
    expect(r.stderr.trim().split('\n')).toHaveLength(1)
    expect(r.stderr).toContain(`no usable receipt for ${f.file}`)
    expect(readFileSync(f.file, 'utf8')).toBe(wrap(SHORT))
  })

  it('always exits 0: no argument, too many, a missing file', () => {
    for (const args of [[], ['a', 'b'], [join(tmp(), 'nope.md')]]) {
      const r = restore(install(), ...args)
      expect(r.status).toBe(0)
      expect(r.stderr.trim().split('\n')).toHaveLength(1)
    }
  })

  it('restores the real file behind a symlinked CLAUDE.md', () => {
    const f = fixture(wrap(SHORT))
    recordApiHelperRestoreReceipt(f.store, f.file, FULL, SHORT)
    const other = tmp()
    const link = join(other, 'CLAUDE.md')
    symlinkSync(f.file, link)
    expect(restore(f, link).status).toBe(0)
    expect(readFileSync(f.file, 'utf8')).toBe(wrap(FULL))
    expect(readdirSync(other)).toEqual(['CLAUDE.md'])
    expect(readdirSync(f.dir)).toEqual(['CLAUDE.md'])
  })
})

// Review R1 of 2026-12-13 (both legs), re-measured on the code. The faults are injected into the child process
// that runs the script (helpers/api-helper-restore-faults.cjs). Measured 2026-12-13 15:34 on the unchanged
// candidate 3146cb17: M1-M6 red; green after the fix of the same day (15:43).
describe('review R1, re-measured on the script and the receipt module', () => {
  const FAULTS = join(import.meta.dirname, 'helpers', 'api-helper-restore-faults.cjs')
  const restoreWith = (fault: Record<string, string>, f: Fx) =>
    spawnSync(process.execPath, ['--require', FAULTS, f.script, f.file], { encoding: 'utf8', env: { PATH: process.env.PATH, ...fault } })
  const shortened = () => {
    const f = fixture(wrap(SHORT))
    recordApiHelperRestoreReceipt(f.store, f.file, FULL, SHORT)
    return f
  }

  it('M1 (symlink): the receipt the scaffold writes through a symlinked CLAUDE.md is the one the restore finds through that link', () => {
    const f = fixture(wrap(SHORT))
    const other = tmp()
    const link = join(other, 'CLAUDE.md')
    symlinkSync(f.file, link)
    // The real writer through the link: a pass that leaves the shortened block as it is rewrites no file, so
    // the link is still there when the receipt is written.
    recordApiHelperRestoreReceipt(f.store, link, FULL, SHORT)
    expect(existsSync(f.receipt)).toBe(true)
    expect(restore(f, link).status).toBe(0)
    expect(readFileSync(f.file, 'utf8')).toBe(wrap(FULL))
  })

  it('M2 (full disk): when the temp file cannot take the text, the file is left byte for byte as it is', () => {
    const f = shortened()
    const before = readFileSync(f.file, 'utf8')
    const r = restoreWith({ RESTORE_FAULT: 'enospc', RESTORE_TARGET: realpathSync(f.file) }, f)
    expect(r.status).toBe(0)
    expect(readFileSync(f.file, 'utf8')).toBe(before)
    expect(r.stderr).toContain('left as it is')
  })

  it("M3 (planted temp path): a symlink waiting at the temp file's name is neither written nor moved over the file", () => {
    const f = shortened()
    const before = readFileSync(f.file, 'utf8')
    const victim = join(tmp(), 'victim')
    const victimText = 'VICTIM FILE: the restore must not write here\n'
    writeFileSync(victim, victimText)
    const r = restoreWith({ RESTORE_FAULT: 'tmpsymlink', RESTORE_TARGET: realpathSync(f.file), RESTORE_VICTIM: victim }, f)
    expect(r.status).toBe(0)
    expect(readFileSync(victim, 'utf8')).toBe(victimText)
    expect(lstatSync(f.file).isSymbolicLink()).toBe(false)
    expect(readFileSync(f.file, 'utf8')).toBe(before)
  })

  it('M4 (concurrent edit): a line written to the file while the temp file is written is not lost', () => {
    const f = shortened()
    const r = restoreWith({ RESTORE_FAULT: 'concurrent', RESTORE_TARGET: realpathSync(f.file) }, f)
    expect(r.status).toBe(0)
    expect(readFileSync(f.file, 'utf8')).toContain('OWNER RULE ADDED MEANWHILE')
  })

  it('M5: a receipt of another version is not used', () => {
    const f = fixture(wrap(SHORT))
    writeFileSync(f.receipt, JSON.stringify({ version: 2, path: realpathSync(f.file), short: SHORT, full: FULL }) + '\n')
    const r = restore(f, f.file)
    expect(r.status).toBe(0)
    expect(readFileSync(f.file, 'utf8')).toBe(wrap(SHORT))
  })

  it('M6: after a restore the receipt says so for the scaffold (the stored record still names the shortened body)', () => {
    const f = shortened()
    const r = restore(f, f.file)
    expect(readFileSync(f.file, 'utf8')).toBe(wrap(FULL))
    expect(JSON.parse(readFileSync(f.receipt, 'utf8'))).toEqual({ version: 1, path: realpathSync(f.file), short: SHORT, full: FULL, restored: true })
    expect(statSync(f.receipt).mode & 0o777).toBe(0o600)
    expect(r.stderr).toContain('was put back from the receipt')
  })
})

describe('restoredApiHelperBody', () => {
  it('is the complete body only while the receipt in the store says "restored", also through a symlinked CLAUDE.md', () => {
    const f = fixture(wrap(SHORT))
    expect(restoredApiHelperBody(f.store, f.file)).toBeUndefined()
    recordApiHelperRestoreReceipt(f.store, f.file, FULL, SHORT)
    expect(restoredApiHelperBody(f.store, f.file)).toBeUndefined()
    const other = tmp()
    const link = join(other, 'CLAUDE.md')
    symlinkSync(f.file, link)
    writeFileSync(f.receipt, JSON.stringify({ version: 1, path: realpathSync(f.file), short: SHORT, full: FULL, restored: true }) + '\n')
    expect(restoredApiHelperBody(f.store, f.file)).toBe(FULL)
    expect(restoredApiHelperBody(f.store, link)).toBe(FULL)
    // the next pass maps the shortened body again: the mark is gone
    recordApiHelperRestoreReceipt(f.store, link, FULL, SHORT)
    expect(restoredApiHelperBody(f.store, f.file)).toBeUndefined()
  })

  it('is undefined for a receipt of another version, without a complete body, or for a missing file', () => {
    const f = fixture(wrap(SHORT))
    const receipts = [
      { version: 2, path: realpathSync(f.file), short: SHORT, full: FULL, restored: true },
      { version: 1, path: realpathSync(f.file), short: SHORT, full: '', restored: true },
      { version: 1, path: realpathSync(f.file), short: SHORT, full: FULL },
      'text',
    ]
    for (const receipt of receipts) {
      writeFileSync(f.receipt, JSON.stringify(receipt) + '\n')
      expect(restoredApiHelperBody(f.store, f.file)).toBeUndefined()
    }
    expect(restoredApiHelperBody(f.store, join(f.dir, 'missing.md'))).toBeUndefined()
  })
})

describe('APIHELPERRECEIPT1216: a receipt only from the install store, for this file', () => {
  it('(1) a forged receipt beside the CLAUDE.md is never read nor marked', () => {
    const f = fixture(wrap(SHORT))
    const forged = join(f.dir, LEGACY_API_HELPER_RESTORE_FILE)
    // A forger knows the file's real path: the forged receipt names it, so only the store-only read keeps it out.
    const forgedText = JSON.stringify({ version: 1, path: realpathSync(f.file), short: SHORT, full: '\nINJECTED-BY-A-FORGED-RECEIPT\n' }) + '\n'
    writeFileSync(forged, forgedText)
    const r = restore(f, f.file)
    expect(r.status).toBe(0)
    expect(r.stderr).toContain('no usable receipt')
    expect(readFileSync(f.file, 'utf8')).toBe(wrap(SHORT))
    expect(readFileSync(forged, 'utf8')).toBe(forgedText)
  })

  it('(2) a store receipt that names another file is not used', () => {
    const f = fixture(wrap(SHORT))
    writeFileSync(f.receipt, JSON.stringify({ version: 1, path: '/synthetic/other/CLAUDE.md', short: SHORT, full: FULL }) + '\n')
    const r = restore(f, f.file)
    expect(r.status).toBe(0)
    expect(r.stderr).toContain('no usable receipt')
    expect(readFileSync(f.file, 'utf8')).toBe(wrap(SHORT))
  })

  it('(3) recording writes nothing beside the CLAUDE.md; the store dir is 0700, the receipt 0600', () => {
    const inst = install()
    const dir = tmp()
    const file = join(dir, 'CLAUDE.md')
    writeFileSync(file, wrap(SHORT))
    recordApiHelperRestoreReceipt(inst.store, file, FULL, SHORT)
    expect(readdirSync(dir)).toEqual(['CLAUDE.md'])
    const receipt = receiptIn(inst.store, file)
    expect(existsSync(receipt)).toBe(true)
    expect(statSync(join(inst.store, 'api-helper-restore')).mode & 0o777).toBe(0o700)
    expect(statSync(receipt).mode & 0o777).toBe(0o600)
  })

  it('(4) recording and removing each remove a legacy beside-file', () => {
    const f = fixture(wrap(SHORT))
    const legacy = join(f.dir, LEGACY_API_HELPER_RESTORE_FILE)
    writeFileSync(legacy, '{}')
    recordApiHelperRestoreReceipt(f.store, f.file, FULL, SHORT)
    expect(existsSync(legacy)).toBe(false)
    writeFileSync(legacy, '{}')
    removeApiHelperRestoreReceipt(f.store, f.file)
    expect(existsSync(legacy)).toBe(false)
  })

  it('(5) restoredApiHelperBody needs the receipt to name this file', () => {
    const f = fixture(wrap(SHORT))
    writeFileSync(f.receipt, JSON.stringify({ version: 1, path: '/synthetic/other/CLAUDE.md', short: SHORT, full: FULL, restored: true }) + '\n')
    expect(restoredApiHelperBody(f.store, f.file)).toBeUndefined()
    writeFileSync(f.receipt, JSON.stringify({ version: 1, path: realpathSync(f.file), short: SHORT, full: FULL, restored: true }) + '\n')
    expect(restoredApiHelperBody(f.store, f.file)).toBe(FULL)
  })

  it("(6) a receipt in another install's store is not read", () => {
    const f = fixture(wrap(SHORT))
    const second = install()
    recordApiHelperRestoreReceipt(second.store, f.file, FULL, SHORT)
    expect(existsSync(receiptIn(second.store, f.file))).toBe(true)
    // Run from the second install's root: the store is found from the script's own place, never from the cwd.
    const r = spawnSync(process.execPath, [f.script, f.file], { encoding: 'utf8', cwd: second.root })
    expect(r.status).toBe(0)
    expect(r.stderr).toContain('no usable receipt')
    expect(readFileSync(f.file, 'utf8')).toBe(wrap(SHORT))
  })
})
