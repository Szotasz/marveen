// DLGATEHOLES1223: a program that only reads the database may still write it, through the option that names its output
// file. The database rule knew the programs that write (cp, tee, dd, a redirect), not these options.
import { afterAll, describe, expect, it } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, unwrapRun } from '../../scripts/hooks/db-write-gate.mjs'
// @ts-expect-error -- plain .mjs script, no types
import { shellWords } from '../../scripts/self-pace-gate.mjs'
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
    'A=archive; git $A -o store/claudeclaw.db HEAD grep',
    'git --shallow-file grep archive -o store/claudeclaw.db HEAD',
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

// The wrappers only this rule takes off, and the ones whose value-taking options may be clustered (`sudo -Hu x`).
describe('more wrappers, and the file a wrapper itself writes', () => {
  it.each([
    'arch cp a store/claudeclaw.db',
    'arch -arm64 cp a store/claudeclaw.db',
    'arch -arm64e cp a store/claudeclaw.db',
    'arch -arch arm64 -e X=1 -d Y cp a store/claudeclaw.db',
    '/usr/bin/arch -x86_64 rm store/claudeclaw.db',
    'xargs cp a store/claudeclaw.db',
    'xargs -n 1 cp a store/claudeclaw.db',
    'xargs -0I {} cp {} store/claudeclaw.db',
    'xargs -I{} cp {} store/claudeclaw.db',
    'xargs -a list cp a store/claudeclaw.db',
    'xargs -d , cp a store/claudeclaw.db',
    'xargs --max-args 1 --null tee store/claudeclaw.db',
    'xargs --max-args=1 tee store/claudeclaw.db',
    'taskpolicy -b cp a store/claudeclaw.db',
    'taskpolicy -c utility -P kill cp a store/claudeclaw.db',
    '/usr/sbin/taskpolicy -d throttle cp a store/claudeclaw.db',
    'xcrun cp a store/claudeclaw.db',
    'xcrun --sdk macosx cp a store/claudeclaw.db',
    'xcrun -sdk macosx cp a store/claudeclaw.db',
    'xcrun -r cp a store/claudeclaw.db',
    'doas cp a store/claudeclaw.db',
    'doas -n -u x cp a store/claudeclaw.db',
    'doas -nu x cp a store/claudeclaw.db',
    'chronic cp a store/claudeclaw.db',
    'chronic -ev cp a store/claudeclaw.db',
    'noglob cp a store/claudeclaw.db',
    'nocorrect cp a store/claudeclaw.db',
    '- cp a store/claudeclaw.db',
    'repeat 1 cp a store/claudeclaw.db',
    'repeat 1 do cp a store/claudeclaw.db; done',
    'coproc cp a store/claudeclaw.db',
    'gnice -n 5 cp a store/claudeclaw.db',
    'gnohup cp a store/claudeclaw.db',
    'genv X=1 cp a store/claudeclaw.db',
    'genv -S "cp a store/claudeclaw.db"',
    'gstdbuf -o L cp a store/claudeclaw.db',
    'script -q /dev/null cp a store/claudeclaw.db',
    'script -qt 0 /dev/null cp a store/claudeclaw.db',
    'script -qc "cp a store/claudeclaw.db" /dev/null',
    'script -qc "timeout 5 cp a store/claudeclaw.db" /dev/null',
    'script --command "cp a store/claudeclaw.db" /dev/null',
    'timeout 5 arch -arm64 nice cp a store/claudeclaw.db',
    'X=1 xargs -0 cp a store/claudeclaw.db',
    'xargs sqlite3 store/claudeclaw.db ".restore /tmp/x.db"',
    'sudo -Hu x cp a store/claudeclaw.db',
    'env -iS "cp a store/claudeclaw.db"',
    'env -iu X cp a store/claudeclaw.db',
    'timeout -vk 1 5 cp a store/claudeclaw.db',
    // the value written on to its option (a path here) is no cluster of further options
    'env -P/bin:/u cp a store/claudeclaw.db',
    'env -P/bin:/C cp a store/claudeclaw.db',
    'env -vP/bin:/u cp a store/claudeclaw.db',
    'env -Pbinu cp a store/claudeclaw.db',
    'env -P /bin cp a store/claudeclaw.db',
    'genv -a/x/u cp a store/claudeclaw.db',
    'genv -a x cp a store/claudeclaw.db',
    'genv --argv0 x cp a store/claudeclaw.db',
    'sudo -R/x/u cp a store/claudeclaw.db',
    'sudo -nR/x/u cp a store/claudeclaw.db',
    'sudo -Rjailu cp a store/claudeclaw.db',
    'sudo -R /x cp a store/claudeclaw.db',
    'genv -axu cp a store/claudeclaw.db',
    'sudo --chroot ls cp a store/claudeclaw.db',
    // an option the table does not know
    'sudo -Z/x/u cp a store/claudeclaw.db',
    '/usr/bin/time -o store/claudeclaw.db ls',
    '/usr/bin/time -ostore/claudeclaw.db ls',
    '/usr/bin/time -ao store/claudeclaw.db ls',
    '/usr/bin/time -aostore/claudeclaw.db ls',
    'env -S "/usr/bin/time -o store/claudeclaw.db ls"',
    '/usr/bin/time -lpo store/claudeclaw.db ls',
    'time --output=store/claudeclaw.db ls',
    'time --output store/claudeclaw.db ls',
    'time --outp=store/claudeclaw.db ls',
    '/usr/bin/time -o store/claudeclaw.db timeout 5 ls',
    'timeout 5 /usr/bin/time -o store/claudeclaw.db ls',
    'nice env X=1 /usr/bin/time -ao store/claudeclaw.db ls',
    'gtime -o store/claudeclaw.db ls',
    'D=store/claudeclaw.db; /usr/bin/time -o $D ls',
    'cd store && /usr/bin/time -o claudeclaw.db ls',
    'script store/claudeclaw.db',
    'script -q store/claudeclaw.db ls',
    'script -qt 0 store/claudeclaw.db ls',
    'script -aqF store/claudeclaw.db',
    'nice script -q store/claudeclaw.db ls',
    'script -qc ls store/claudeclaw.db',
    'script -q --log-out store/claudeclaw.db',
    'script -qB store/claudeclaw.db',
    'script -B /tmp/t -c "cp a store/claudeclaw.db"',
    'script --log-out /tmp/t -c "cp a store/claudeclaw.db"',
    'script -tstore/claudeclaw.db -c ls /dev/null',
    'script --log-timing=store/claudeclaw.db -c ls /dev/null',
  ])('is denied: %s', (command) => {
    expect(denied(command)).toBe(true)
    expect(denied(command, root, true)).toBe(true)
  })

  it.each([
    'arch -arm64 sqlite3 -readonly store/claudeclaw.db "select 1"',
    'arch -arm64 ls -la store/claudeclaw.db',
    'arch -arch arm64 grep -c cp store/claudeclaw.db',
    'xargs grep -c x store/claudeclaw.db',
    'xargs -n 1 sqlite3 -readonly store/claudeclaw.db "select 1"',
    'xargs -n 1 echo cp store/claudeclaw.db',
    'xargs -I tee ls store/claudeclaw.db',
    'taskpolicy -b sqlite3 store/claudeclaw.db "select id from kanban_cards"',
    'xcrun --sdk macosx strings store/claudeclaw.db',
    'doas -u tee ls store/claudeclaw.db',
    'chronic ls store/claudeclaw.db',
    'noglob ls store/claudeclaw.db',
    'repeat 2 ls store/claudeclaw.db',
    '/usr/bin/time -o /tmp/t ls store/claudeclaw.db',
    '/usr/bin/time -ao /tmp/t sqlite3 -readonly store/claudeclaw.db "select 1"',
    '/usr/bin/time -l ls store/claudeclaw.db',
    '/usr/bin/time -f %e ls store/claudeclaw.db',
    'time ls -o store/claudeclaw.db',
    '/usr/bin/time -p ls -o store/claudeclaw.db',
    'script -q /tmp/t ls store/claudeclaw.db',
    'script -q /tmp/t sqlite3 -readonly store/claudeclaw.db "select 1"',
    'script -qc "ls store/claudeclaw.db" /tmp/t',
    'script -qt 0 /tmp/t ls store/claudeclaw.db',
    'sudo -Hu tee ls store/claudeclaw.db',
    'timeout -vk 1 5 ls store/claudeclaw.db',
    'env -P/bin:/u ls store/claudeclaw.db',
    'sudo -nR/x/u ls store/claudeclaw.db',
  ])('a reader there stays free: %s', (command) => {
    expect(denied(command)).toBe(false)
  })

  it('only this rule reads clustered options: the other callers of unwrapRun see the words as before', () => {
    const words = ['sudo', '-Hu', 'x', 'cp', 'a'].map((value) => ({ value }))
    expect(unwrapRun(words).rest.map((w: { value: string }) => w.value)).toEqual(['x', 'cp', 'a'])
  })
})

// GNU programs take the start of a long option for the option, GNU xargs has options whose value stands only joined to
// them, and env takes every operand with a `=` for a variable: read otherwise, the writer was taken for a value.
describe('a wrapper whose options are written in a GNU form', () => {
  it.each([
    'timeout --sig KILL 5 cp a store/claudeclaw.db',
    'timeout --k 1 5 cp a store/claudeclaw.db',
    'gtimeout --kill-a 1 5 cp a store/claudeclaw.db',
    'gnice --adj 5 cp a store/claudeclaw.db',
    'env --uns X cp a store/claudeclaw.db',
    'genv --arg x cp a store/claudeclaw.db',
    'genv --split-s="cp a store/claudeclaw.db"',
    'sudo --us x cp a store/claudeclaw.db',
    'stdbuf --out L cp a store/claudeclaw.db',
    'ionice --classd 7 cp a store/claudeclaw.db',
    'xargs --max-a 1 cp a store/claudeclaw.db',
    'xargs --delim x cp a store/claudeclaw.db',
    'xargs --process 1 cp a store/claudeclaw.db',
    'script --comm "cp a store/claudeclaw.db" /tmp/t',
    'script --log-ou store/claudeclaw.db',
    'script --tim=store/claudeclaw.db -c ls /dev/null',
    'xargs -in cp a store/claudeclaw.db',
    'xargs -iP cp a store/claudeclaw.db',
    'xargs -tin cp a store/claudeclaw.db',
    'xargs -en cp a store/claudeclaw.db',
    'xargs -ln cp a store/claudeclaw.db',
    'xargs -i cp a store/claudeclaw.db',
    'xargs -l1 cp a store/claudeclaw.db',
    'xargs -0n 1 cp a store/claudeclaw.db',
    'env a-b=1 cp a store/claudeclaw.db',
    'env 1=1 X=2 cp a store/claudeclaw.db',
    'env =u cp a store/claudeclaw.db',
    'env -- a-b=1 cp a store/claudeclaw.db',
    'env - a-b=1 cp a store/claudeclaw.db',
    'nice genv a-b=1 cp a store/claudeclaw.db',
    'sudo a-b=1 cp a store/claudeclaw.db',
    'sudo X=1 -u x cp a store/claudeclaw.db',
    // sudo takes a word that starts with / or =, and any word after --, for the program
    'sudo /tmp/a=b/cp a store/claudeclaw.db',
    'sudo -u x /tmp/a=b/cp a store/claudeclaw.db',
    'sudo --user=x /tmp/a=b/cp a store/claudeclaw.db',
    'sudo X=1 /tmp/a=b/cp a store/claudeclaw.db',
    'sudo -- /tmp/a=b/cp a store/claudeclaw.db',
    'sudo =b/cp a store/claudeclaw.db',
    'sudo -- a=b/cp a store/claudeclaw.db',
    'sudo -- nice cp a store/claudeclaw.db',
    // the lone dash of zsh is not env's: the program stands after it
    '- /tmp/a=b/cp a store/claudeclaw.db',
    'nice - /tmp/a=b/cp a store/claudeclaw.db',
    'env - -u X cp a store/claudeclaw.db',
    'genv -S=u cp a store/claudeclaw.db',
    'env -S "-u X cp a store/claudeclaw.db"',
    'env -S "a-b=1 cp a store/claudeclaw.db"',
    // the env of macOS reads these as -i, -u with a joined name, -S: the GNU reading alone would take cp for a value
    'env --un cp a store/claudeclaw.db',
    'env --unset cp a store/claudeclaw.db',
    'env --u X cp a store/claudeclaw.db',
    'env -i-u X cp a store/claudeclaw.db',
    'env --S "cp a store/claudeclaw.db"',
    'env --iS "--u X cp a store/claudeclaw.db"',
    'env -S "--unset cp a store/claudeclaw.db"',
  ])('is denied: %s', (command) => {
    expect(denied(command)).toBe(true)
    expect(denied(command, root, true)).toBe(true)
  })

  it.each([
    'timeout --sig KILL 5 sqlite3 -readonly store/claudeclaw.db "select 1"',
    'timeout --sig=KILL 5 ls store/claudeclaw.db',
    'timeout --fore 5 ls store/claudeclaw.db',
    'genv --uns tee ls store/claudeclaw.db',
    'sudo --us tee ls store/claudeclaw.db',
    'genv --split-s="ls store/claudeclaw.db"',
    'xargs --max-a 1 grep -c x store/claudeclaw.db',
    'xargs -in grep -c x store/claudeclaw.db',
    'xargs -0n 1 grep -c x store/claudeclaw.db',
    'env a-b=1 ls store/claudeclaw.db',
    'env -- a-b=1 ls store/claudeclaw.db',
    'env -S "-u tee ls store/claudeclaw.db"',
    'nice -- grep a=b store/claudeclaw.db',
    'sudo X=1 ls store/claudeclaw.db',
    'sudo -- ls store/claudeclaw.db',
    // env has no such rule: this runs the program `a`
    'env /tmp/a=b/cp a store/claudeclaw.db',
  ])('a reader there stays free: %s', (command) => {
    expect(denied(command)).toBe(false)
  })

  it('only this rule reads them: the other callers of unwrapRun see the words as before', () => {
    const rest = (command: string) => unwrapRun(command.split(' ').map((value) => ({ value }))).rest.map((w: { value: string }) => w.value)
    expect(rest('timeout --sig KILL 5 cp a')).toEqual(['5', 'cp', 'a'])
    expect(rest('env a-b=1 cp a')).toEqual(['a-b=1', 'cp', 'a'])
    expect(rest('env -- X=1 cp a')).toEqual(['cp', 'a'])
    expect(rest('nice -- -n 5 cp a')).toEqual(['-n', '5', 'cp', 'a'])
    expect(rest('sudo -- X=1 cp a')).toEqual(['cp', 'a'])
    expect(rest('env - -u X cp a')).toEqual(['-', '-u', 'X', 'cp', 'a'])
    expect(rest('nice - cp a')).toEqual(['-', 'cp', 'a'])
  })
})

// A wrapper whose options are not in the table (none of these is on a Mac): the command may start at any of its words, and a
// word with a blank in it may be a text it hands to a shell.
describe('the remaining wrappers, and a program whose name holds a `=`', () => {
  it.each([
    'lockf /tmp/l cp a store/claudeclaw.db',
    'lockf -kst 5 /tmp/l cp a store/claudeclaw.db',
    // lockf removes its lock file when it is done
    'lockf store/claudeclaw.db ls',
    'lockf -t 5 store/claudeclaw.db ls',
    'sandbox-exec -p x cp a store/claudeclaw.db',
    'sandbox-exec -D a=b -f p cp a store/claudeclaw.db',
    'sandbox-exec -n no-network cp a store/claudeclaw.db',
    'gxargs -n 1 cp a store/claudeclaw.db',
    'gxargs -in cp a store/claudeclaw.db',
    'flock /tmp/l cp a store/claudeclaw.db',
    'flock -nE 3 /tmp/l cp a store/claudeclaw.db',
    'flock /tmp/l -c "cp a store/claudeclaw.db"',
    'flock /tmp/l -c "ls; cp a store/claudeclaw.db"',
    'flock /tmp/l timeout 5 cp a store/claudeclaw.db',
    'flock /tmp/l env -S "cp a store/claudeclaw.db"',
    'nice flock /tmp/l cp a store/claudeclaw.db',
    'flock /tmp/l ./cp a store/claudeclaw.db',
    'flock /tmp/l a=b/cp a store/claudeclaw.db',
    'D=store/claudeclaw.db; flock /tmp/l cp a $D',
    'D=store/claudeclaw.db; flock /tmp/l -c "cp a $D"',
    'watch -n 5 cp a store/claudeclaw.db',
    'watch "cp a store/claudeclaw.db"',
    'watch "ls && cp a store/claudeclaw.db"',
    'chrt -f 5 cp a store/claudeclaw.db',
    'taskset -c 0 cp a store/claudeclaw.db',
    'chroot --userspec=a /x cp a store/claudeclaw.db',
    'setarch x86_64 -R cp a store/claudeclaw.db',
    'linux32 cp a store/claudeclaw.db',
    'linux64 cp a store/claudeclaw.db',
    'runuser -u x -- cp a store/claudeclaw.db',
    'runuser -l x -c "cp a store/claudeclaw.db"',
    'su x -c "cp a store/claudeclaw.db"',
    'su -c "cp a store/claudeclaw.db" x',
    'unbuffer -p cp a store/claudeclaw.db',
    'parallel -j 4 cp a store/claudeclaw.db',
    'parallel cp a ::: store/claudeclaw.db',
    'parallel "cp a {}" ::: store/claudeclaw.db',
    'parallel ::: "cp a store/claudeclaw.db"',
    'strace -e trace=file cp a store/claudeclaw.db',
    'strace -f -o store/claudeclaw.db ls',
    'strace -ostore/claudeclaw.db ls',
    'strace -fo store/claudeclaw.db ls',
    'strace --output=store/claudeclaw.db ls',
    'strace --output store/claudeclaw.db ls',
    'parallel --joblog store/claudeclaw.db ls ::: a',
    'parallel --results=store/claudeclaw.db ls ::: a',
    'flock /tmp/l time -o store/claudeclaw.db ls',
    // the text joined to its option
    'flock /tmp/l --command="cp a store/claudeclaw.db"',
    'flock /tmp/l -c"cp a store/claudeclaw.db"',
    'flock /tmp/l -nc"cp a store/claudeclaw.db"',
    'su x --command="cp a store/claudeclaw.db"',
    'su x -c"cp a store/claudeclaw.db"',
    'su x --session-command="cp a store/claudeclaw.db"',
    'runuser x -c"cp a store/claudeclaw.db"',
    // a text without a blank
    'flock /tmp/l -c "ls>store/claudeclaw.db"',
    'flock /tmp/l -c">store/claudeclaw.db"',
    "flock /tmp/l -c 'cp${IFS}a${IFS}store/claudeclaw.db'",
    "watch '{cp,a,store/claudeclaw.db}'",
    // the output file of one such wrapper behind another
    'flock /tmp/l strace -o store/claudeclaw.db ls',
    'watch strace -ostore/claudeclaw.db ls',
    'busybox strace --output=store/claudeclaw.db ls',
    'flock /tmp/l nice strace -o store/claudeclaw.db ls',
    'flock /tmp/l parallel --joblog store/claudeclaw.db ls ::: a',
    'flock /tmp/l -c"strace -o store/claudeclaw.db ls"',
    'flock /tmp/l $X/cp a store/claudeclaw.db',
    'flock /tmp/l $C a store/claudeclaw.db',
    'flock /tmp/l $(echo cp) a store/claudeclaw.db',
    'flock /tmp/l ${X:-/bin/cp} a store/claudeclaw.db',
    'busybox cp a store/claudeclaw.db',
    'busybox nice cp a store/claudeclaw.db',
    'script -qc "ls; cp a store/claudeclaw.db" /dev/null',
    // only the shell's own prefixes, env and sudo take `X=1` for a variable; behind the others it is the program
    'nice a=b/cp a store/claudeclaw.db',
    'timeout 5 a=b/cp a store/claudeclaw.db',
    'nohup a=b/cp a store/claudeclaw.db',
    'stdbuf -o L a=b/cp a store/claudeclaw.db',
    '/usr/bin/time a=b/cp a store/claudeclaw.db',
    'time nice a=b/cp a store/claudeclaw.db',
    'noglob a=b/cp a store/claudeclaw.db',
    'time X=1 cp a store/claudeclaw.db',
    'nocorrect X=1 cp a store/claudeclaw.db',
    'repeat 1 X=1 cp a store/claudeclaw.db',
    'coproc X=1 cp a store/claudeclaw.db',
    'nice env X=1 cp a store/claudeclaw.db',
    // behind two of them the shells differ (measured on bash 3.2 and zsh): either reading denies
    'time time a=b/cp a store/claudeclaw.db',
    '! time a=b/cp a store/claudeclaw.db',
    'coproc time a=b/cp a store/claudeclaw.db',
    '! time X=1 cp a store/claudeclaw.db',
    'time nocorrect X=1 cp a store/claudeclaw.db',
  ])('is denied: %s', (command) => {
    expect(denied(command)).toBe(true)
    expect(denied(command, root, true)).toBe(true)
  })

  it.each([
    'lockf /tmp/l ls store/claudeclaw.db',
    'lockf -t 5 /tmp/l sqlite3 -readonly store/claudeclaw.db "select 1"',
    'sandbox-exec -p x ls store/claudeclaw.db',
    'flock /tmp/l ls -la store/claudeclaw.db',
    'flock /tmp/l ls -lo store/claudeclaw.db',
    'flock /tmp/l ls /tmp/ store/claudeclaw.db',
    'flock /tmp/l sqlite3 -readonly store/claudeclaw.db "select 1"',
    'flock /tmp/l -c "sqlite3 -readonly store/claudeclaw.db \'select 1\'"',
    'flock /tmp/l --command="ls store/claudeclaw.db"',
    'flock /tmp/l -nc"ls -la store/claudeclaw.db | tail -1"',
    'su x --session-command="sqlite3 -readonly store/claudeclaw.db \'select 1\'"',
    'flock /tmp/l strace -o /tmp/o ls store/claudeclaw.db',
    'flock /tmp/l parallel --joblog /tmp/o ls ::: store/claudeclaw.db',
    "flock /tmp/l grep -cE 'a|b;c' store/claudeclaw.db",
    'flock /tmp/l ls $HOME/ClaudeClaw/store/claudeclaw.db',
    'flock /tmp/l ls ${HOME}/ClaudeClaw/store/claudeclaw.db',
    'parallel ls "{}" ::: store/claudeclaw.db',
    'flock /tmp/l ls "${HOME}/ClaudeClaw/store/claudeclaw.db"',
    'watch -n 5 ls -la store/claudeclaw.db',
    'watch "ls -la store/claudeclaw.db | tail -1"',
    'taskset -c 0 grep -c x store/claudeclaw.db',
    'su x -c "ls store/claudeclaw.db"',
    'strace -f -o /tmp/o ls store/claudeclaw.db',
    'parallel ls ::: store/claudeclaw.db',
    'busybox ls store/claudeclaw.db',
    'script -qc "ls; ls store/claudeclaw.db" /dev/null',
    'time X=1 ls store/claudeclaw.db',
    'time X=/tmp/a ls store/claudeclaw.db',
    '! time X=1 ls store/claudeclaw.db',
    'if true; then time X=/tmp/a ls store/claudeclaw.db; fi',
    'nice ls a=b store/claudeclaw.db',
  ])('a reader there stays free: %s', (command) => {
    expect(denied(command)).toBe(false)
  })

  it('a line with too many words to try is denied, and takes no long time', () => {
    const start = Date.now()
    const db = 'store/claudeclaw.db'
    for (const n of [250, 4000]) {
      for (const c of [`flock /tmp/l ls ${'a '.repeat(n)}${db}`, `watch ${'nice '.repeat(n)}ls ${db}`, `watch ${'env -S '.repeat(n)}ls ${db}`]) expect(denied(c), c.slice(0, 30)).toBe(true)
    }
    for (const c of [`flock /tmp/l ls ${'a '.repeat(190)}${db}`, `watch ${'nice '.repeat(190)}ls ${db}`, `${'watch '.repeat(190)}ls ${db}`, `watch ${'env -S '.repeat(90)}ls ${db}`,
      `ls ${'a '.repeat(4000)}${db}`, `nice ls ${'a '.repeat(4000)}${db}`]) expect(denied(c), c.slice(0, 30)).toBe(false)
    expect(Date.now() - start).toBeLessThan(20_000)
  }, 60_000)
})

// A wrapper may hand its text to a shell that hands it to a further one, and `find` changes files without another program.
describe('a shell inside the text of a wrapper, and find', () => {
  it.each([
    `watch "sh -c 'cp a store/claudeclaw.db'"`,
    `watch "ls; bash -lc 'cp a store/claudeclaw.db'"`,
    `watch "nice sh -c 'cp a store/claudeclaw.db'"`,
    `watch "eval 'cp a store/claudeclaw.db'"`,
    `watch "sh <<< 'cp a store/claudeclaw.db'"`,
    `flock /tmp/l -c "sh -c 'ls>store/claudeclaw.db'"`,
    `flock /tmp/l --command="sh -c 'cp a store/claudeclaw.db'"`,
    `su x -c "sh -c 'nice cp a store/claudeclaw.db'"`,
    `script -qc "sh -c 'cp a store/claudeclaw.db'" /dev/null`,
    `nice watch "sh -c 'cp a store/claudeclaw.db'"`,
    `env -S "sh -c 'cp a store/claudeclaw.db'"`,
    `watch "sh -c 'sh -c \\"cp a store/claudeclaw.db\\"'"`,
    'watch "ls; cp a" store/claudeclaw.db',
    'watch "cp a store/claudeclaw.db; ls" b',
    'find store/claudeclaw.db -delete',
    'nice find store/claudeclaw.db -delete',
    'X=1 find store/claudeclaw.db -delete',
    'gfind store/claudeclaw.db -delete',
    `watch "find store -name claudeclaw.db -delete"`,
    'nice find store -name claudeclaw.db -delete',
    'find /tmp -fprint store/claudeclaw.db',
    'nice find /tmp -fprintf store/claudeclaw.db %p',
    'find /tmp -fprint0 store/claudeclaw.db',
    'find /tmp -fls store/claudeclaw.db',
  ])('is denied: %s', (command) => {
    expect(denied(command)).toBe(true)
    expect(denied(command, root, true)).toBe(true)
  })

  it.each([
    `watch "sh -c 'ls store/claudeclaw.db'"`,
    `flock /tmp/l -c "sh -c 'ls -la store/claudeclaw.db | tail -1'"`,
    `script -qc "bash -lc 'grep -c x store/claudeclaw.db'" /dev/null`,
    `env -S "sh -c 'ls store/claudeclaw.db'"`,
    'find store/claudeclaw.db -newer /tmp/x',
    'nice find store -name claudeclaw.db',
    'find store/claudeclaw.db -fprint /tmp/o',
    `watch "find store -name claudeclaw.db"`,
    `watch "grep '<<E' store/claudeclaw.db"`,
    'watch "rm /tmp/x; ls store/claudeclaw.db"',
    `watch "eval eval eval ls store/claudeclaw.db"`,
  ])('a reader there stays free: %s', (command) => {
    expect(denied(command)).toBe(false)
  })

  it('a text nested deeper than the gate reads is denied', () => {
    expect(denied(`watch "${'eval '.repeat(12)}ls store/claudeclaw.db"`)).toBe(true)
  })

  it('a heredoc operator is one only outside quotes', () => {
    const words = (text: string) => shellWords(text)?.map((w: { value: string }) => w.value)
    expect(words(`watch "sh <<< 'a b'" c`)).toEqual(['watch', "sh <<< 'a b'", 'c'])
    expect(words(`echo 'x <<E' "\\"<<E" c`)).toEqual(['echo', 'x <<E', '"<<E', 'c'])
    expect(words(`cat <<'E' c`)).toEqual(['cat', 'c'])
    expect(words('cat <<-E c')).toEqual(['cat', 'c'])
  })
})

describe('a program that changes a directory on the way to a protected file, behind a wrapper', () => {
  it.each([
    'rm -r store',
    'nice rm -r store',
    'X=1 rm -r store',
    'env X=1 rm -r store',
    'timeout 5 mv store /tmp/x',
    'sudo -u x rm -r store',
    'flock /tmp/l rm -r store',
    'watch "ls; rm -r store"',
    `watch "sh -c 'rm -r store'"`,
    'watch "ls; nice rm -r store"',
    'watch "ls; nice rm -r store; ls"',
    'watch "ls; rm -r store; ls"',
    'nice find store -maxdepth 1 -newer /tmp/a -delete',
    "nice find store -name '*.log' -delete",
    'nice cp -r /tmp/store .',
    `flock /tmp/l x ${'a '.repeat(201)}store`,
  ])('is denied: %s', (command) => {
    expect(denied(command)).toBe(true)
    expect(denied(command, root, true)).toBe(true)
  })

  it.each([
    'nice ls store',
    'X=1 find store -type f',
    'env X=1 find . -type f',
    'timeout 5 du -s store',
    'nice cp -r store /tmp/x',
    'X=1 cp -r store /tmp/x',
    'nice rm -r other',
    'X=1 npm install store',
    'timeout 5 npm run build -- store',
    'flock /tmp/l ls store',
    'watch "find store -type f | wc -l"',
    'watch "ls; ls store"',
    'watch "rm -r other; ls store"',
  ])('stays free: %s', (command) => {
    expect(denied(command)).toBe(false)
  })
})

describe('what stands outside a text may reach any of its commands', () => {
  const db = 'store/claudeclaw.db'
  const writers = ['rm', 'cp a', 'tee', 'sed -i s/a/b/']
  it.each([
    ...writers.flatMap((w) => [
      `parallel '${w} {}; ls' ::: ${db}`,
      `parallel '${w} {1} && ls' ::: ${db}`,
      `parallel -I% '${w} %; ls' ::: ${db}`,
      `flock /tmp/l sh -c '${w} "$1"; ls' _ ${db}`,
      `watch sh -c 'ls; ${w} "$@"; ls' _ ${db}`,
      `su x -c '${w} "$1"; ls' _ ${db}`,
      `runuser x -c '${w} $1; ls' _ ${db}`,
      `strace nice sh -c '${w} "$1"; ls' _ ${db}`,
    ]),
    `flock /tmp/l sh -c 'ls; nice rm "$1"; ls' _ ${db}`,
    `flock /tmp/l sh -c 'rm -r "$1"; ls' _ store`,
    `watch "ls; rm -f" ${db}`,
    // a variable set outside the text
    ...writers.flatMap((w) => [
      `D=${db}; flock /tmp/l -c "${w} $D; ls"`,
      `D=${db}; watch 'ls; ${w} $D; ls'`,
      `for D in ${db}; do su x -c "ls; ${w} $D"; done`,
    ]),
    // no hole in the text, yet the gate does not tell the two apart
    `watch "rm /tmp/x; ls" ${db}`,
    `watch "rm /tmp/x; ls ${db}" other`,
    `flock /tmp/l sh -c '${'ls; '.repeat(201)}rm "$1"; ls' _ ${db}`,
  ])('a writer is denied: %s', (command) => {
    expect(denied(command)).toBe(true)
    expect(denied(command, root, true)).toBe(true)
  })

  it.each([
    `parallel 'cat {}; ls' ::: ${db}`,
    `flock /tmp/l sh -c 'cat "$1"; ls' _ ${db}`,
    `su x -c 'ls "$1"; echo' _ ${db}`,
    `watch "ls; cat" ${db}`,
    `D=${db}; watch "ls $D; rm -f /tmp/x"`,
    `watch "ls; ls ${db}; rm -f /tmp/x"`,
    `watch "rm /tmp/x; ls ${db}"`,
    `flock /tmp/l git commit -m "${'a word, another; '.repeat(600)}" ${db}`,
  ])('a reader is not: %s', (command) => {
    expect(denied(command)).toBe(false)
  })
})

describe('a very long word', () => {
  const long = (n: number) => 'a'.repeat(n)
  it('is judged in no long time, behind a dash too', () => {
    const start = process.cpuUsage()
    for (const c of [`ls -${long(16_000)} store/claudeclaw.db`, `watch ls -${long(16_000)} store/claudeclaw.db`, `ls ${long(16_000)} store/claudeclaw.db`]) expect(denied(c)).toBe(false)
    const used = process.cpuUsage(start)
    expect((used.user + used.system) / 1e6).toBeLessThan(4)
  }, 60_000)

  it('a protected path written onto its option is still seen, also after many letters', () => {
    const settings = '.claude/settings.json'
    for (const n of [1, 255, 300]) expect(denied(`sort -${long(n)}o${root}/${settings} a`), String(n)).toBe(true)
  })
})
