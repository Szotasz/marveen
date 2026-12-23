// DLGATEHOLES1223: a program that only reads the database may still write it, through the option that names its output
// file. The database rule knew the programs that write (cp, tee, dd, a redirect), not these options.
import { afterAll, describe, expect, it } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const base = realpathSync(mkdtempSync(join(tmpdir(), 'output-option-')))
afterAll(() => rmSync(base, { recursive: true, force: true }))
const root = join(base, 'Install')
const agent = join(root, 'agents', 'samu')
for (const d of [join(root, '.git'), join(root, 'store'), agent, join(base, 'other')]) mkdirSync(d, { recursive: true })
writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n')
writeFileSync(join(root, 'store', 'claudeclaw.db'), '')
const DB = join(root, 'store', 'claudeclaw.db')

const denied = (command: string, cwd = root, subAgent = false) =>
  gateDecision('Bash', { command }, { root, cwd, subAgent, projectDir: subAgent ? agent : root }).deny

describe('an output option that names the database', () => {
  it.each([
    'git log --output=store/claudeclaw.db',
    'git log --output store/claudeclaw.db',
    `git log -1 --output="${DB}"`,
    'git --no-pager diff --output=store/claudeclaw.db-wal',
    'git show HEAD:a --output=./store/claudeclaw.db',
    'cd store && git log --output=claudeclaw.db',
    'D=store/claudeclaw.db; git log --output=$D',
    'git log --output=store/claude*.db',
    'sort a -o store/claudeclaw.db',
    'sort -ostore/claudeclaw.db a',
    'sort -uo store/claudeclaw.db a',
    'sort a --output=store/claudeclaw.db',
    'sort a --outp store/claudeclaw.db',
    'sort a --o=store/claudeclaw.db',
    'curl -o store/claudeclaw.db http://localhost/x',
    'curl -sSLo store/claudeclaw.db http://localhost/x',
    'curl -ostore/claudeclaw.db http://localhost/x',
    'curl -s http://localhost/x --output store/claudeclaw.db',
    'curl -sD store/claudeclaw.db http://localhost/x',
    'curl -c store/claudeclaw.db http://localhost/x',
    'curl --stderr store/claudeclaw.db http://localhost/x',
    'wget -qO store/claudeclaw.db http://localhost/x',
    'wget --output-document=store/claudeclaw.db http://localhost/x',
  ])('is a write of it: %s', (command) => {
    expect(denied(command)).toBe(true)
    expect(denied(command, root, true)).toBe(true)
  })

  it('counts from another directory too', () => {
    for (const c of [`git log --output=${DB}`, `git archive -o ${DB} HEAD`, `sort a -o ${DB}`]) expect(denied(c, join(base, 'other')), c).toBe(true)
  })

  it.each([
    'git log --oneline -5 -- store/claudeclaw.db',
    'git log -S store/claudeclaw.db --output=/tmp/x',
    'git diff --output-indicator-new=x store/claudeclaw.db',
    'sort store/claudeclaw.db',
    'sort store/claudeclaw.db -o /tmp/x',
    'sort -to store/claudeclaw.db',
    'grep -o claudeclaw.db src/a.ts',
    'curl -s -o /dev/null -d "the store/claudeclaw.db file" http://localhost/x',
    'curl -s -d"To store/claudeclaw.db" http://localhost/x',
    'sqlite3 -readonly store/claudeclaw.db "select 1" | sort -o /tmp/x',
  ])('a read of it stays free: %s', (command) => {
    expect(denied(command)).toBe(false)
  })
})
