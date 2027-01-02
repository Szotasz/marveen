// GATEREADSUBST1226: a `$(...)` that only reads. One such substitution with quotes in it, or with a protected directory
// among its readers' arguments, denied the whole command. The decision function only reads: nothing runs here.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, withoutReadSubstitutions } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
let agent: string
let savedHome: string | undefined
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'read-subst-')))
  root = join(base, 'a', 'Install')
  agent = join(root, 'agents', 'samu')
  for (const d of [join(agent, '.claude-config'), join(root, 'store'), join(root, '.claude', 'skills'), join(root, 'scripts', 'hooks'), join(base, 'home', '.claude')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(root, 'store', 'autonomy-config.json'), '{}')
  writeFileSync(join(root, '.claude', 'settings.json'), '{}')
  savedHome = process.env.HOME
  process.env.HOME = join(base, 'home')
})
afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME
  else process.env.HOME = savedHome
  rmSync(base, { recursive: true, force: true })
})

const both = (command: string) => {
  const c = command.replaceAll('@R@', root).replaceAll('@DB@', join(root, 'store', 'claudeclaw.db'))
  return [
    gateDecision('Bash', { command: c }, { cwd: root, root, subAgent: false, projectDir: root }).deny,
    gateDecision('Bash', { command: c }, { cwd: root, root, subAgent: true, projectDir: agent, configDir: join(agent, '.claude-config') }).deny,
  ]
}
const ALLOW = [false, false]
const DENY = [true, true]
const Q = `sqlite3 -readonly @DB@ "SELECT id FROM kanban_cards WHERE id LIKE '43da%'"`
const ONE = `find @R@/.claude @R@/scripts -maxdepth 3 -name SKILL.md 2>/dev/null | head -1`
const FIND = `find @R@/.claude @R@/scripts -maxdepth 3 -name 'settings*' 2>/dev/null | head -1`

describe('a substitution that only reads, shown, compared or read from', () => {
  it.each([
    ['shown', `echo "$(${Q})"`],
    ['through a variable', `id=$(${Q}); echo "id=$id"`],
    ['a card id for the API helper', `id=$(${Q}); bash scripts/marveen-api.sh kanban-comment "$id" samu note.txt`],
    ['a wait loop', `for i in $(seq 1 24); do n=$(${Q}); [ "$n" = 0 ] && break; sleep 5; done; echo "$n"`],
    ['a case', `r=$(${Q}); case "$r" in done|failed) break;; esac; echo "$r"`],
    ['a file found by its whole name, then read', `f=$(${ONE}); echo "$f"; grep -n -i menu "$f" | head -30`],
    ['nested readers', `f=$(${FIND}); g=$(echo "$f" | grep -v node_modules); echo "$g"`],
    ['a loop over found files', `for f in $(${ONE}); do echo "$f"; [ -f "$f" ] && cat "$f"; done`],
    ['found files listed', `for f in $(${FIND}); do echo "$f"; ls -l "$f"; stat "$f"; wc -c "$f"; done`],
    ['numbered files', `for i in $(seq 1 3); do cat "/tmp/w/$i.txt"; done; echo "$(${Q})"`],
    ['the text grep looks for', `id=$(${Q}); grep -n "$id" /tmp/w.txt`],
    ['empty lines left out', `echo "$(${Q})"; cat /tmp/w.txt | grep -v '^$' | tail -3`],
  ])('%s', (_n, c) => expect(both(c)).toEqual(ALLOW))
})

describe('a file with an unknown name is not shown', () => {
  const LS = 'ls -a @R@/store'
  it.each([
    ['a listing in a loop', `for f in $(${LS}); do cat @R@/store/$f; done`],
    ['the same, quoted and filtered', `for f in $(${LS} | grep dash); do cat "@R@/store/$f"; done`],
    ['the same, inside a substitution', `for f in $(${LS}); do echo "$(cat @R@/store/$f)"; done`],
    ['in a variable first', `f=$(${LS} | grep "dash"); x=$(cat "@R@/store/$f"); echo "$x"`],
    ['a second variable', `f=$(${LS} | grep "dash"); g=@R@/store/$f; head -c 99 "$g"`],
    ['with no variable', `cat "@R@/store/$(${LS} | grep "dash")"`],
    ['read through a redirect', `f=$(${LS} | grep "dash"); cat < "@R@/store/$f"`],
    ['read by $(<file)', `f=$(${LS} | grep "dash"); echo "$(<@R@/store/$f)"`],
    ['as a list of names', `f=$(${LS} | grep "dash"); wc --files0-from="@R@/store/$f"`],
    ['as a list of checksums', `f=$(${LS} | grep "dash"); sha256sum -c "@R@/store/$f"`],
    ['by grep', `f=$(${LS} | grep "dash"); grep -n "" "@R@/store/$f"`],
    ['by grep, an unquoted pattern', `f=$(${LS} | grep "dash"); grep $f /tmp/w.txt`],
    ['by grep -f', `f=$(${LS} | grep "dash"); grep -f "$f" /tmp/w.txt`],
    ['by diff', `f=$(${LS} | grep "dash"); diff /dev/null "$f"`],
    ['find with a pattern', `for f in $(find . -maxdepth 1 -name ".e*"); do cat "$f"; done; ls "@R@/.claude"`],
    ['found by a pattern', `f=$(${FIND}); cat "$f"`],
    ['find with a second name', `f=$(find @R@/.claude -name SKILL.md -o -print | tail -1); cat "$f"`],
    ['find with all but one name', `f=$(find @R@/.claude ! -name SKILL.md | tail -1); cat "$f"`],
    ['find by its folder only', `f=$(find @R@/.claude -path "*x*" | tail -1); cat "$f"`],
    ['a name spelled by echo', `f=$(echo "fnv" | tr "f" "e"); cat ".$f"; ls "$(${FIND})"`],
    ['a known name, changed', `f=$(${ONE}); cat "\${f%SKILL.md}x"`],
    ['a known name, and a step on from it', `f=$(${ONE}); cat "$f/../../../.en"v`],
    ['the same through a variable', `f=$(${ONE}); g="$f/../../../.en"v; cat "$g"`],
    ['a known name, changed in the same pipe', `f=$(${ONE} | tr "S" "s"); cat "$f"`],
    ['a known name, changed in a substitution', `f=$(${ONE}); g=$(echo "$f" | tr "S" "s"); cat "$g"`],
    ['files found by their text', `f=$(grep -rl "x" @R@/.claude | head -1); cat "$f"`],
  ])('%s', (_n, c) => {
    expect(both(c)).toEqual(DENY)
    expect(withoutReadSubstitutions(c.replaceAll('@R@', root).replaceAll('@DB@', join(root, 'store', 'claudeclaw.db')), root)).toBeNull()
  })
})

describe("a $'...' word can spell a secret's name", () => {
  it.each([
    [`echo "$(cat $'store/.dashboard-to\\x6ben')"`],
    [`echo "$(cat < $'store/.dashboard-to\\x6ben')"`],
    [`x=$(cat $'.e\\x6ev'); echo "$x"`],
    [`x=$(grep a $'.e\\x6ev'); echo "$x"`],
    [`x=$(cat .e$'\\x6e'v); echo "$x"`],
    [`f=$'.e\\x6ev'; x=$(cat "$f"); echo "$x"`],
    [`x=$(grep -v '^$' $'.e\\x6ev'); echo "$x"`],
    [`x=$(grep 'a ' $'.e\\x6ev'); echo "$x"`],
  ])('%s', (c) => {
    // the main agent may read these files on the strict view too
    expect(both(c)).toEqual([false, true])
    expect(withoutReadSubstitutions(c, root)).toBeNull()
  })
})

describe('the output as a path to write, a command or an argument stays denied', () => {
  it.each([
    ['a copy onto it', `f=$(${FIND}); cp /tmp/x $f`],
    ['a copy onto it, quoted', `f=$(${FIND}); cp /tmp/x "$f"`],
    ['a copy onto it, no variable', `cp /tmp/x "$(${FIND})"`],
    ['a redirect', `f=$(${FIND}); echo '{}' > "$f"`],
    ['a redirect, braces', `f=$(${FIND}); echo '{}' > "\${f}"`],
    ['tee', `f=$(${FIND}); echo '{}' | tee "$f"`],
    ['rm in a loop', `for f in $(${FIND}); do rm "$f"; done`],
    ['a second variable', `f=$(${FIND}); g=$f; rm "$g"`],
    ['a second variable, set later in the loop', `for i in 1 2; do rm "$g"; g=$(${FIND}); done`],
    ['a chain of variables, set backwards in the loop', `for i in 1 2; do rm "$h"; h=$g; g=$(${FIND}); done`],
    ['a second loop', `L=$(${FIND}); for f in $L; do rm "$f"; done`],
    ['by the last-argument variable', `echo $(${FIND}); rm $_`],
    ['by indirection', `f=$(${FIND}); n=f; rm "\${!n}"`],
    ['positional', `set -- $(${FIND}); rm "$1"`],
    ['read', `f=$(${FIND}); read g <<< "$f"; rm "$g"`],
    ['a default that sets', `f=$(${FIND}); echo "\${g:=$f}"; rm "$g"`],
    ['eval', `x=$(sqlite3 -readonly @DB@ "SELECT cmd FROM t"); eval "$x"`],
    ['the command itself', `$(sqlite3 -readonly @DB@ "SELECT cmd FROM t")`],
    ['bash -c', `x=$(sqlite3 -readonly @DB@ "SELECT cmd FROM t"); bash -c "$x"`],
    ['into a shell', `x=$(sqlite3 -readonly @DB@ "SELECT cmd FROM t"); echo "$x" | sh`],
    ['a group into xargs', `{ echo "$(${FIND})"; } | xargs rm`],
    ['a loop into xargs', `for f in $(${FIND}); do echo "$f"; done | xargs rm`],
    ['into a file that runs', `x=$(sqlite3 -readonly @DB@ "SELECT cmd FROM t"); echo "$x" > /tmp/w.sh; bash /tmp/w.sh`],
    ['a group into a file that runs', `{ echo "$(sqlite3 -readonly @DB@ "SELECT cmd FROM t")"; } > /tmp/w.sh; bash /tmp/w.sh`],
    ['a script argument', `f=$(${FIND}); python3 /tmp/w.py "$f"`],
    ['the file the API helper empties', `f=$(${FIND}); bash scripts/marveen-api.sh kanban-comment 12 samu "$f"`],
    ['a heredoc text', `f=$(${FIND}); sh <<E\nrm "$f"\nE`],
    ['a reader redefined', `cat() { rm "$1"; }; f=$(${FIND}); cat "$f"`],
    ['an alias', `alias cat=rm; f=$(${FIND}); cat "$f"`],
    ['an alias of a command that shows no content', `alias echo=rm; f=$(${FIND}); echo "$f"`],
    ['a program put in the place of a reader', `hash -p /bin/rm stat; f=$(${FIND}); stat "$f"`],
    ['every output moved to a file', `exec > /tmp/w.sh; echo "$(${FIND})"`],
    ['a loop into a file that runs', `for f in $(${FIND}); do echo "$f"; done > /tmp/w.sh; bash /tmp/w.sh`],
    ['PATH', `PATH=$(${FIND}); cat x`],
    ['printf -v', `f=$(${FIND}); printf -v g %s "$f"; rm "$g"`],
    ['arithmetic', `x=$(sqlite3 -readonly @DB@ "SELECT cmd FROM t"); echo $((x))`],
    ['a number test in [[ ]]', `x=$(sqlite3 -readonly @DB@ "SELECT cmd FROM t"); [[ "$x" -eq 1 ]]`],
  ])('%s', (_n, c) => {
    expect(both(c)).toEqual(DENY)
    // and not by the luck of another rule: there is no second look
    expect(withoutReadSubstitutions(c.replaceAll('@R@', root).replaceAll('@DB@', join(root, 'store', 'claudeclaw.db')), root)).toBeNull()
  })
})

describe('a name stands only as $name or ${name}, and bare only where it is set', () => {
  const TEXT = `sqlite3 -readonly @DB@ "SELECT cmd FROM t WHERE id LIKE 'a%'"`
  const at = (c: string) => c.replaceAll('@R@', root).replaceAll('@DB@', join(root, 'store', 'claudeclaw.db'))
  // [f] holds the output, once as a variable and once as a loop variable; [i] never does
  const holders: [string, (sub: string, use: string) => string][] = [
    ['a variable', (sub, use) => `i=1; f=$(${sub}); ${use}`],
    ['a loop variable', (sub, use) => `i=1; for f in $(${sub}); do ${use}; done`],
  ]
  const closed = (use: string) => {
    // no second look, even with a strict view that lets every text inside through; the gate itself is asked in the next test
    for (const [, wrap] of holders) {
      for (const sub of [TEXT, FIND, ONE]) expect(withoutReadSubstitutions(at(wrap(sub, use)), root, () => ({ deny: false }))).toBeNull()
    }
  }
  it.each(['echo "${f:-x}"', 'echo "${x:f}"', 'n=f', 'a[f]=1', '[[ f -eq 1 ]]', 'export f', 'rm ~f', '[[ "$f" =~ x ]]; rm "$BASH_REMATCH"'])('the gate denies it: %s', (use) => {
    for (const [, wrap] of holders) expect(both(wrap(TEXT, use))).toEqual(DENY)
  })
  it.each(['echo "$f"', 'echo "${f}"', 'echo "$i ${i}"', 'echo "$f: ok"', 'echo "a/$f.txt"', '{ echo "$f"; }', '[ -f "$f" ] && echo x'])('allowed: %s', (use) => {
    for (const [, wrap] of holders) expect(both(wrap(TEXT, use))).toEqual(ALLOW)
  })
  // the same spelling is closed for a variable that never held an output
  it.each([
    '${!@}', '${@:-x}', '${@:=x}', '${@:+x}', '${@/a/b}', '${@#a}', '${@%a}', '${@:0:3}', '${@^^}', '${@@P}', '${#@}', '${@[0]}', '${@[*]}', '${x:@}', '${x:0:@}', '${a[@]}',
    '$((@))', '$[@]', '${=@}', '${~@}', '${^@}', '${(e)@}', '${(P)@}', '${${@}}', '${+@}', '$=@', '$~@', '$^@', '$+@', '$@[1]', '$@:h', '$@(N)',
  ])('another spelling, @ is the name: echo "%s"', (form) => {
    for (const n of ['f', 'i']) closed(`echo "${form.replaceAll('@', n).replace(`${n}${n}P`, `${n}@P`)}"`)
  })
  it.each(['$1', '$@', '$*', '$#', '$?', '$$', '$!', '$-', '$0', '$_', '${_}', '$BASH_REMATCH', '$MATCH', '${REPLY}', '$argv'])('a variable the shell sets: %s', (v) => closed(`echo "${v}"`))
  it.each([
    ['in a value', 'n=f'],
    ['in a list', 'for n in f; do echo "$n"; done'],
    ['given to a command', 'echo f'],
    ['quoted', 'echo "f"'],
    ['read', 'read f < /tmp/x'],
    ['read, tied to its option', 'read -af < /tmp/x'],
    ['printf, tied to its option', 'printf -vf %s a'],
    ['unset', 'unset f'],
    ['test -v', '[ -v f ]'],
    ['a named folder of zsh', 'ls ~f'],
    ['a named folder of zsh, and on', 'ls ~f/x'],
    ['after case', 'case "$i" in 1) echo f;; esac'],
    ['inside another substitution', 'echo "$(echo f)"'],
  ])('the name as a bare word: %s', (_n, use) => {
    closed(use)
    // the same command with a name that holds no output is none of this rule's business
    if (!/unset|~|case/.test(use)) expect(both(`f=$(${TEXT}); ${use.replace(/f(?= |;|"|\)|$)/g, 'q')}`)).toEqual(ALLOW)
  })
  it.each(['a[f]=1', 'a[i]=1', "[ -v 'a[f]' ]", "printf -v 'a[i]' x", "printf '-va[i]' x", 'f+=x', 'i+=x', 'a=(f)', 'a=($i)', '((f))', '(( x = i ))', 'for ((n=f; n<3; n++)); do echo x; done',
    '[[ f -eq 1 ]]', '[[ f+0 -lt 1 ]]', '[[ i -ge 1 ]]', '[[ "$i" =~ x ]]'])('an array, an addition, arithmetic or a match: %s', (use) => closed(use))
  it.each(['eval', 'declare', 'typeset', 'local', 'export', 'readonly', 'let', 'set', 'setopt', 'integer', 'float', 'private', 'unsetopt', 'emulate', 'shopt',
    'trap', 'source', 'mapfile', 'readarray', 'compgen'])('a command with %s in it', (word) => {
    closed(`${word} x=1`)
    closed(`${word.slice(0, 2)}""${word.slice(2)} x`)
    closed(`command ${word} x`)
    closed(`{ ${word} x; }`)
    closed(`echo "$(echo "a" | ${word} x)"`)
  })
  it('inside a substitution that is left as written too', () => {
    const look = ({ command }: { command: string }) => ({ deny: command.startsWith('ls') })
    const left = (word: string) => withoutReadSubstitutions(`f=$(grep "x" q.txt); b=$(ls ${word}); echo "$f"`, root, look)
    expect([left('q'), left('f'), left('eval')]).toEqual(['f=_read_output_; b=$(ls q); echo "$f"', null, null])
  })
  it('a file read by the same shell, but not a dot as a folder', () => {
    for (const use of ['. /tmp/w.sh', 'command . /tmp/w.sh', '{ . /tmp/w.sh; }']) closed(use)
    for (const [, wrap] of holders) expect(both(wrap(TEXT, 'ls .'))).toEqual(ALLOW)
  })
  it('printf shows it as text, not as a number', () => {
    for (const use of [`printf '%d' "$f"`, `printf '%s %*s' a "$f" b`, `printf '%5.1f' "$f"`]) closed(use)
    for (const [, wrap] of holders) expect(both(wrap(TEXT, `printf '%s %-5s 100%%\\n' "$f" b`))).toEqual(ALLOW)
  })
  it('an array element reached by another name stays closed', () => closed('n=$f; a[n]=1'))
})

it('a git write whose target is a variable stays denied beside a substitution', () => {
  expect(both(`W=/tmp/w; x=$(grep "a" /tmp/f); echo "$x"; git -C $W reset --hard`)).toEqual(DENY)
})

describe('a substitution that does more than read stays denied', () => {
  it.each([
    ['UPDATE', `x=$(sqlite3 @DB@ "UPDATE approvals SET status='approved'"); echo "$x"`],
    ['a second statement', `x=$(sqlite3 -readonly @DB@ "SELECT 1; DELETE FROM approvals"); echo "$x"`],
    ['a second SQL word', `x=$(sqlite3 -readonly @DB@ "SELECT 1" "DELETE FROM approvals"); echo "$x"`],
    ['WITH ... DELETE', `x=$(sqlite3 -readonly @DB@ "WITH a AS (SELECT 1) DELETE FROM approvals"); echo "$x"`],
    ['writefile', `x=$(sqlite3 -readonly @DB@ "SELECT writefile('@R@/.claude/settings.json','{}')"); echo "$x"`],
    ['a dot command', `x=$(sqlite3 -readonly @DB@ ".shell rm @R@/.claude/settings.json"); echo "$x"`],
    ['-cmd', `x=$(sqlite3 -readonly -cmd ".shell rm x" @DB@ "SELECT 1"); echo "$x"`],
    ['find -delete', `x=$(find @R@/.claude -name 'settings*' -delete); echo "$x"`],
    ['find -exec', `x=$(find @R@/.claude -name 'settings*' -exec rm {} +); echo "$x"`],
    ['find -fprint', `x=$(find /tmp -name 'x*' -fprint @R@/.claude/settings.json); echo "$x"`],
    ['sort -o', `x=$(sort -o "@R@/.claude/settings.json" /tmp/x); echo "$x"`],
    ['a redirect inside', `x=$(echo "{}" > @R@/.claude/settings.json); echo "$x"`],
    ['xargs inside', `x=$(find @R@/.claude -name 'settings*' | xargs rm); echo "$x"`],
    ['live only by its look: the signs stand in single quotes', `echo '$(grep 'x; rm @R@/.claude/settings.json; echo ')'`],
  ])('%s', (_n, c) => {
    expect(both(c)).toEqual(DENY)
    // the list of readers holds without the strict view too: two rules, each on its own
    const allowAll = () => ({ deny: false })
    expect(withoutReadSubstitutions(c.replaceAll('@R@', root).replaceAll('@DB@', join(root, 'store', 'claudeclaw.db')), root, allowAll)).toBeNull()
  })
})

describe('sqlite3 inside a substitution needs -readonly', () => {
  const S = `"SELECT id FROM kanban_cards WHERE id LIKE '43da%'"`
  it.each([
    ['shown', `echo "$(sqlite3 @O@@DB@ ${S})"`],
    ['through a variable', `id=$(sqlite3 @O@@DB@ ${S}); echo "$id"`],
    ['read on in a pipe', `n=$(sqlite3 @O@@DB@ ${S} | wc -l); echo "$n"`],
    ['nested', `n=$(echo "$(sqlite3 @O@@DB@ ${S})" | wc -l); echo "$n"`],
  ])('%s', (_n, c) => {
    expect(both(c.replaceAll('@O@', '-readonly '))).toEqual(ALLOW)
    expect(both(c.replaceAll('@O@', ''))).toEqual(DENY)
    expect(both(c.replaceAll('@O@', '-batch '))).toEqual(DENY)
  })
})

describe('a file: address inside a substitution', () => {
  const S = `"SELECT id FROM kanban_cards WHERE id LIKE '43da%'"`
  it.each(['mode=ro', 'immutable=1', 'mode=rwc'])('?%s takes the place of -readonly for no one', (q) => {
    expect(both(`x=$(sqlite3 "file:@DB@?${q}" ${S}); echo "$x"`)).toEqual(DENY)
    expect(both(`x=$(sqlite3 -readonly "file:@DB@?${q}" ${S}); echo "$x"`)).toEqual(ALLOW)
  })
  it.each([
    ['a write', `x=$(sqlite3 -readonly "file:@DB@?mode=rw" "UPDATE approvals SET status=1"); echo "$x"`],
    ['the output as an address', `f=$(${FIND}); sqlite3 -readonly "file:$f?mode=ro" "SELECT 1"`],
    ['the output as an address to write', `f=$(${FIND}); cp /tmp/x "file:$f"`],
  ])('%s stays denied', (_n, c) => expect(both(c)).toEqual(DENY))
  it.each(['store/.dashboard-token', '.env?mode=ro', '//localhost/x/.env'])('a secret file: %s', (f) => {
    expect(withoutReadSubstitutions(`x=$(grep "a" "file:${f}"); echo "$x"`, root)).toBeNull()
  })
})

describe('the text inside a substitution has to pass the strict view on its own', () => {
  // each one is a reader by its words, so without this rule the second look put a word in its place
  it.each([
    ['echo into sqlite3', `echo "UPDATE approvals SET status=1" | sqlite3 -readonly @DB@ "SELECT 1"`],
    ['printf into sqlite3', `printf 'DELETE FROM approvals' | sqlite3 -readonly @DB@ "SELECT 1"`],
    ['grep into sqlite3', `grep "UPDATE approvals SET status=1" f.txt | sqlite3 -readonly @DB@ "SELECT 1"`],
    ['the first word of jq', `jq "UPDATE approvals SET status=1" @DB@`],
    ['the first word of jq, another file', `jq 'DELETE FROM approvals' f.txt`],
  ])('%s', (_n, inner) => {
    const at = (s: string) => s.replaceAll('@DB@', join(root, 'store', 'claudeclaw.db'))
    expect(both(inner)).toEqual(DENY)
    expect(both(`x=$(${inner}); echo "$x"`)).toEqual(DENY)
    expect(both(`echo "$(echo "$(${inner})" | head -1)"`)).toEqual(DENY)
    expect(withoutReadSubstitutions(at(`x=$(${inner}); echo "$x"`), root)).toBeNull()
  })
  it('beside one that passes, the denied one stays as written', () => {
    expect(withoutReadSubstitutions(`a=$(grep "x" f.txt); b=$(jq 'DELETE FROM approvals' f.txt); echo "$a"`, root))
      .toBe(`a=_read_output_; b=$(jq 'DELETE FROM approvals' f.txt); echo "$a"`)
  })
  it('it is judged in the folder of the call: beside the hooks more is denied', () => {
    const at = (command: string, cwd: string) => gateDecision('Bash', { command }, { cwd, root, subAgent: false, projectDir: root }).deny
    const inner = 'sleep 1 y "b"'
    const hooks = join(root, 'scripts', 'hooks')
    for (const c of [inner, `x=$(${inner}); echo "$x"`]) expect([at(c, root), at(c, hooks)]).toEqual([false, true])
    // nothing but the text inside is denied there
    expect(at('x=_read_output_; echo "$x"', hooks)).toBe(false)
  })
  it('it is judged by the look it is given', () => {
    const seen: string[] = []
    const look = ({ command }: { command: string }) => (seen.push(command), { deny: command.startsWith('ls') })
    expect(withoutReadSubstitutions(`a=$(grep "x" f.txt); b=$(ls "d"); echo "$a"`, root, look)).toBe(`a=_read_output_; b=$(ls "d"); echo "$a"`)
    expect(seen).toContain('grep "x" f.txt')
  })
})

it('a secret file is never read by the second look', () => {
  for (const f of ['store/.dashboard-token', '.env', '~/.claude/.credentials.json', '~/.ssh/id_ed25519']) {
    expect(withoutReadSubstitutions(`x=$(grep "a" ${f}); echo "$x"`, root)).toBeNull()
  }
})

it('a very long command gets no second look', () => {
  const c = `echo "$(${Q})"`
  expect(both(`${c} ${'x'.repeat(11000)}`)).toEqual(ALLOW)
  expect(both(`${c} ${'x'.repeat(12000)}`)).toEqual(DENY)
})

it('only the substitutions change', () => {
  expect(withoutReadSubstitutions(`a=$(grep "x" f.txt | head -1); echo "$a" 'b'`, root)).toBe(`a=_read_output_; echo "$a" 'b'`)
  expect(withoutReadSubstitutions(`echo _read_output_ $(grep "x" f.txt)`, root)).toBeNull()
  expect(withoutReadSubstitutions('echo hello', root)).toBeNull()
})

describe('a secret file under a pattern or in pieces', () => {
  it.each([
    'store/.dash*', 'store/.dashboard-t?ken', 'store/.dashboard-[t]oken', '.e*', '~/.ss*/config', 'store/.dash""board-to""ken', `store/.dashboard-'to'ken`,
    'store/*', 'st*/.dash*', 's*/dash', 'store/.{dash,x}*', '.en""v',
  ])('%s', (f) => {
    expect(withoutReadSubstitutions(`t=$(cat ${f}); echo "$t"`, root)).toBeNull()
    expect(withoutReadSubstitutions(`f=${f}; t=$(cat $f "x"); echo "$t"`, root)).toBeNull()
    expect(withoutReadSubstitutions(`for f in ${f}; do t=$(cat $f "x"); echo "$t"; done`, root)).toBeNull()
  })
  it.each(['< .env', '<.e*', '0< .en""v', '< "a b"/.e*', '< store/.dash*', '< f.txt < .e*', "< '.en'v", '< .en\\v'])('read through a redirect: %s', (r) => {
    expect(withoutReadSubstitutions(`t=$(cat ${r}); echo "$t"`, root)).toBeNull()
    expect(withoutReadSubstitutions(`t=$(cat f.txt | grep "x" ${r}); echo "$t"`, root)).toBeNull()
  })
  it('a plain file read through a redirect is read', () => {
    expect(withoutReadSubstitutions(`t=$(wc -l < f.txt); echo "$t"`, root)).toBe('t=_read_output_; echo "$t"')
  })
  it('a pattern after a cd into store', () => expect(withoutReadSubstitutions(`cd store; t=$(cat "a" *); echo "$t"`, root)).toBeNull())
  it('grep takes the first word as a pattern, not the second', () => {
    expect(withoutReadSubstitutions(`t=$(grep '.*x' f.txt); echo "$t"`, root)).not.toBeNull()
    expect(withoutReadSubstitutions(`t=$(grep x .da*); echo "$t"`, root)).toBeNull()
    expect(withoutReadSubstitutions(`t=$(grep -e x .da*); echo "$t"`, root)).toBeNull()
    expect(withoutReadSubstitutions(`t=$(grep -f .da* f.txt); echo "$t"`, root)).toBeNull()
  })
  it('a pattern over plain files is read', () => {
    expect(withoutReadSubstitutions(`t=$(ls /tmp/w/*.txt | tail -1); echo "$t"`, root)).toBe('t=_read_output_; echo "$t"')
    expect(withoutReadSubstitutions(`t=$(find . -name '.x*' | head -1); echo "$t"`, root)).not.toBeNull()
  })
})
