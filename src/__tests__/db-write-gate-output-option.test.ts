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
    'wget --output-doc store/claudeclaw.db http://localhost/x',
    'wget --save-cookies store/claudeclaw.db http://localhost/x',
    'wget -qO- --save-cookies store/claudeclaw.db http://localhost/x',
    'wget -qO- --append-out store/claudeclaw.db http://localhost/x',
    'wget -qO- --rejected-log store/claudeclaw.db http://localhost/x',
    'wget -P store http://localhost/claudeclaw.db',
    'curl --etag-save store/claudeclaw.db http://localhost/x',
    'curl --libcurl store/claudeclaw.db http://localhost/x',
    'curl --hsts store/claudeclaw.db http://localhost/x',
    'curl --alt-svc store/claudeclaw.db http://localhost/x',
    'curl -sO --output-dir store http://localhost/claudeclaw.db',
    'cd store && curl --remote-name http://localhost/claudeclaw.db?v=1',
    'cd store && curl -O http://localhost/claudeclaw.db?from=a/b',
    'git archive --output=store/claudeclaw.db HEAD',
    'A=archive; git $A -o store/claudeclaw.db HEAD',
    'git $(echo archive) -o store/claudeclaw.db HEAD',
    'git -c alias.x=archive x -o store/claudeclaw.db HEAD',
    'git -C grep archive -o ../store/claudeclaw.db HEAD',
    'git --work-tree ls-files archive -o store/claudeclaw.db HEAD',
    'git grep -o x --output=store/claudeclaw.db',
    'base64 -i a -o store/claudeclaw.db',
    'base64 -Do store/claudeclaw.db -i a',
    'base64 -i a --outp=store/claudeclaw.db',
    'uniq a store/claudeclaw.db',
    'uniq -c -f 1 - store/claudeclaw.db',
    'uniq -- a store/claudeclaw.db',
    'uniq --skip-fields 1 a store/claudeclaw.db',
    'uniq --check-chars 2 a store/claudeclaw.db',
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
    'git grep -o claudeclaw.db',
    'git ls-files -o store/claudeclaw.db',
    'git -C . --no-pager grep -o claudeclaw.db',
    'uniq store/claudeclaw.db',
    'uniq store/claudeclaw.db /tmp/x',
    'uniq -f store/claudeclaw.db a',
    'uniq --skip-chars 1 store/claudeclaw.db',
    'base64 -i store/claudeclaw.db -o /tmp/x',
    'curl -s http://localhost/claudeclaw.db',
    'wget -qO- http://localhost/claudeclaw.db',
    'curl -O http://localhost/x?from=store/claudeclaw.db',
    'curl -s -o /dev/null -d "the store/claudeclaw.db file" http://localhost/x',
    'curl -s -d"To store/claudeclaw.db" http://localhost/x',
    'sqlite3 -readonly store/claudeclaw.db "select 1" | sort -o /tmp/x',
  ])('a read of it stays free: %s', (command) => {
    expect(denied(command)).toBe(false)
  })
})

describe('a writer of the database behind a wrapper or an assignment', () => {
  it.each([
    'timeout 5 cp a store/claudeclaw.db',
    'timeout -k 1 5 rm store/claudeclaw.db-wal',
    `gtimeout 5 mv a ${DB}`,
    'nice cp a store/claudeclaw.db',
    'nice -n 5 dd if=a of=store/claudeclaw.db',
    'nohup tee store/claudeclaw.db',
    'time -p cp a store/claudeclaw.db',
    'caffeinate -t 1 cp a store/claudeclaw.db',
    'sudo -u x cp a store/claudeclaw.db',
    'timeout 5 nice cp a store/claudeclaw.db',
    'X=1 cp a store/claudeclaw.db',
    'env X=1 cp a store/claudeclaw.db',
    'env -u X cp a store/claudeclaw.db',
    'env -S "cp a store/claudeclaw.db"',
    'env -S"cp a" store/claudeclaw.db',
    'env -S"sort a -o" store/claudeclaw.db',
    'env -S "timeout 5 cp a store/claudeclaw.db"',
    'D=store/claudeclaw.db; timeout 5 cp a $D',
    'timeout 5 sed -i s/a/b/ store/claudeclaw.db',
    'timeout 5 sqlite3 store/claudeclaw.db ".restore /tmp/x.db"',
    'timeout 5 git log --output=store/claudeclaw.db',
    'LC_ALL=C sort a -o store/claudeclaw.db',
  ])('is denied: %s', (command) => {
    expect(denied(command)).toBe(true)
    expect(denied(command, root, true)).toBe(true)
  })

  it.each([
    'timeout 5 sqlite3 -readonly store/claudeclaw.db "select 1"',
    'timeout 5 sqlite3 store/claudeclaw.db "select id from kanban_cards"',
    'X=1 sqlite3 store/claudeclaw.db "select 1"',
    'timeout 5 ls -la store/claudeclaw.db',
    'nice grep -c x store/claudeclaw.db',
    'time python3 x.py store/claudeclaw.db',
    'LC_ALL=C sort store/claudeclaw.db',
    'timeout 5 echo cp a; ls store/claudeclaw.db',
  ])('a reader there stays free: %s', (command) => {
    expect(denied(command)).toBe(false)
  })
})
