// DLGATEHOLES1223: Homebrew installs the GNU tools under a g beside the system's own (grm, gcp, gsed). The gates knew the
// programs that write by their plain names only.
import { afterAll, describe, expect, it } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
// @ts-expect-error -- plain .mjs script, no types
import { commandName, shellWords } from '../../scripts/self-pace-gate.mjs'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const base = realpathSync(mkdtempSync(join(tmpdir(), 'gnu-names-')))
afterAll(() => rmSync(base, { recursive: true, force: true }))
const root = join(base, 'Install')
for (const d of [join(root, '.git'), join(root, 'store')]) mkdirSync(d, { recursive: true })
writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n')
writeFileSync(join(root, 'store', 'claudeclaw.db'), '')
const DB = 'store/claudeclaw.db'

const denied = (command: string) => gateDecision('Bash', { command }, { root, cwd: root, subAgent: false, projectDir: root }).deny
const name = (command: string) => commandName(shellWords(command))

// One line for each program of the list: the database, or the folder that holds it.
const WRITES = [
  `rm ${DB}`, `unlink ${DB}`, `shred -u ${DB}`, `mv ${DB} /tmp/b`, `cp /tmp/a ${DB}`, `ln -sf /tmp/a ${DB}`, `install /tmp/a ${DB}`,
  `touch ${DB}`, `truncate -s 0 ${DB}`, `tee ${DB}`, `dd if=/tmp/a of=${DB}`, `sort -o ${DB} /tmp/a`, `uniq /tmp/a ${DB}`,
  `patch ${DB} /tmp/a`,
  `sed -i s/a/b/ ${DB}`, 'find store -delete', 'rmdir store', 'chmod 000 store', 'chown nobody store', 'tar -xf /tmp/a -C store',
]

describe('a GNU tool under its g name', () => {
  it.each([...WRITES, 'rm -r store', 'mv store /tmp/b', `chroot / rm ${DB}`])('is judged as the plain one: g%s', (c) => {
    expect(denied(c)).toBe(true)
    expect(denied(`g${c}`)).toBe(true)
  })

  it.each([
    `/opt/homebrew/bin/grm ${DB}`,
    `/opt/homebrew/opt/coreutils/bin/gchroot / rm -r store`,
    `nice grm ${DB}`,
    'sudo grm -r store',
    `watch 'gcp /tmp/a ${DB}'`,
    `ls | gtee ${DB}`,
    `gfind store -name '*.db' -exec grm {} +`,
    `cd store && gtruncate -s 0 claudeclaw.db`,
  ])('is judged behind a path, a wrapper, a pipe: %s', (c) => {
    expect(denied(c)).toBe(true)
  })

  it.each([
    `gsed -n 1p ${DB}`,
    `gsort ${DB}`,
    `guniq -c ${DB}`,
    `gfind store -name '*.db'`,
    'gsed -n 1p scripts/hooks/db-write-gate.mjs',
    'gcp scripts/hooks/db-write-gate.mjs /tmp/b',
    'grm /tmp/a',
    'gtar -tf /tmp/a.tar',
  ])('may read where the plain one may: %s', (c) => {
    expect(denied(c.replace(/^g/, ''))).toBe(false)
    expect(denied(c)).toBe(false)
  })

  // a lone dash is uniq's input, and behind `--` every word is a file: the second one is written
  it.each([
    'uniq - scripts/hooks/db-write-gate.mjs',
    'uniq -c - scripts/hooks/db-write-gate.mjs',
    'uniq -- - scripts/hooks/db-write-gate.mjs',
    'uniq -- -a scripts/hooks/db-write-gate.mjs',
    `uniq - ${DB}`,
    `uniq -- -a ${DB}`,
  ])('uniq writes its second file: %s', (c) => {
    expect(denied(`echo x | ${c}`)).toBe(true)
    expect(denied(`echo x | g${c}`)).toBe(true)
  })

  it.each(['uniq -', 'uniq -c -', 'uniq -c scripts/hooks/db-write-gate.mjs', 'uniq -- scripts/hooks/db-write-gate.mjs'])('uniq reads its first: %s', (c) => {
    expect(denied(`cat scripts/hooks/db-write-gate.mjs | ${c}`)).toBe(false)
    expect(denied(`cat scripts/hooks/db-write-gate.mjs | g${c}`)).toBe(false)
  })

  it('is named by a closed list, not by the letter', () => {
    expect(['grm x', '/opt/homebrew/bin/gsed x', '/usr/local/bin/gtar x'].map(name)).toEqual(['rm', 'sed', 'tar'])
    expect(['git x', 'grep x', 'gzip x', 'gcat x', 'gawk x', 'ggrm x', 'srm x', '/tmp/grm x'].map(name))
      .toEqual(['git', 'grep', 'gzip', 'gcat', 'gawk', 'ggrm', 'srm', ''])
  })
})
