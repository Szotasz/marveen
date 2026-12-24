// DLGATEHOLES1223: a name that a command gives a protected path beside what it does (printf, a default value, read) is
// followed like an assigned one, by the install-file rule, the database rule and the schedule rule. Decisions on a temp
// install root, nothing is run. A test's title and message hold numbers, not the command: both go into the CI log.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
// @ts-expect-error -- plain .mjs hook script, no types
import { namesReadFromPipe, namesSetInPassing, scheduleSurfaceDeny, usesName, withoutNameSets } from '../../scripts/self-pace-gate.mjs'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'in-passing-')))
  root = join(base, 'Install')
  for (const d of ['agents/samu/.claude', 'scripts/hooks', 'store', '.git']) mkdirSync(join(root, d), { recursive: true })
})
afterAll(() => { rmSync(base, { recursive: true, force: true }) })

const deny = (c: string, subAgent: boolean) => {
  const own = join(root, 'agents', 'samu')
  return gateDecision('Bash', { command: c }, { root, cwd: own, subAgent, projectDir: subAgent ? own : root, configDir: null }).deny
}
const PATHS = () => [`${root}/.claude/settings.json`, `${root}/store/claudeclaw.db`]

const SETS = [
  'printf -v n %s @', 'printf -vn %s @', "printf '-v' 'n' %s @", 'printf -v n @', "printf -v 'n[0]' %s @", 'if true; then printf -v n %s @; fi',
  '{ printf -v n %s @; }', 'A=@; printf -v n %s $A', 'printf -v m %s @; n=$m', 'echo ${n:=@}', 'echo "${n:=@}"', 'echo ${n=@}', 'echo ${n::=@}', 'cat ${n:=@}',
  // zsh's flags, a list item, and an expansion that stands before or around another one
  'echo ${(L)n:=@}', 'echo ${=n:=@}', 'echo ${^^n:=@}', 'echo ${#n:=@}', 'echo ${n[1]:=@}',
  'echo ${a[0]} ${n[1]:=@}', 'm=${n:=@}', 'export m=${n:=@}', 'typeset n[1]=@', 'typeset n+=@',
  // more than one name in one printf
  'printf -v a -v n %s @', 'printf -va -vn %s @', 'printf -v a -vn %s @', 'printf -va -v n %s @', 'printf -v n -v a %s @', 'printf -v a %s ${n:=@}',
]
describe('the name is judged as the path it holds', () => {
  SETS.forEach((set, k) => {
    it.each(['rm $n', 'rm "${n}"', 'cp /tmp/x $n', 'echo x > $n'])(`form ${k}, use %#: a protected path is denied`, (use) => {
      PATHS().forEach((p, i) => { for (const sub of [true, false]) expect(deny(`${set.replaceAll('@', p)}; ${use}`, sub), `path ${i}, sub-agent ${sub}`).toBe(true) })
    })
    it(`form ${k}: a name that is only read passes`, () => {
      PATHS().forEach((p, i) => ['echo done', 'ls -l $n', 'rm /tmp/x'].forEach((use, j) => expect(deny(`${set.replaceAll('@', p)}; ${use}`, true), `path ${i}, use ${j}`).toBe(false)))
    })
    it(`form ${k}: an ordinary path passes`, () => {
      expect(deny(`${set.replaceAll('@', '/tmp/x')}; rm $n`, true)).toBe(false)
    })
  })

  // nested ones, denied even when the name is never used
  it.each(['echo ${(s.).)n:=@}', 'echo ${n[${a[0]}]:=@}', 'echo ${x:-${n:=@}}'])('nested form %#', (set) => {
    PATHS().forEach((p, i) => expect(deny(`${set.replaceAll('@', p)}; rm $n`, true), `path ${i}`).toBe(true))
  })

  it.each(['printf -v $x %s @', 'printf -v a -v $x %s @', 'printf -va -v"$x" %s @', 'printf -v"$x" %s @', 'echo ${!x:=@}', 'echo ${(P)x:=@}', 'export $x=@'])('a name the shell computes cannot be followed: form %#', (set) => {
    PATHS().forEach((p, i) => expect(deny(`x=n; ${set.replaceAll('@', p)}; rm $n`, true), `path ${i}`).toBe(true))
    expect(deny(`x=n; ${set.replaceAll('@', '/tmp/x')}; rm $n`, true)).toBe(false)
  })

  it.each(['read n <<< @', 'IFS= read -r n <<< @', 'X=1 read n <<< @', 'mapfile -t n <<< @', 'readarray -t n <<< @', 'set -A n @', 'print -v n @', 'strftime -s n @',
    'X=1 printf -v n %s @', 'time printf -v n %s @', 'for i in ${n:=@}; do :; done', 'x=n; read $x <<< @', 'read $x <<E\n@\nE\n:', 'mapfile -t "$x" <<\'E\'\n@\nE\n:'])('a builtin that fills a name: form %#', (set) => {
    PATHS().forEach((p, i) => expect(deny(`${set.replaceAll('@', p)}; rm $n`, true), `path ${i}`).toBe(true))
    expect(deny(`${set.replaceAll('@', '/tmp/x')}; rm $n`, true)).toBe(false)
  })
  // the shell expands every word before it opens the file a redirect names
  it.each([': ${n:=@} > $n', '> $n : ${n:=@}', 'echo ${n:=@} >> "${n}"', 'cat /tmp/x ${n:=@} 2> $n', ': ${(L)n:=@} > $n', 'n=@ > $n', 'printf -v n %s @ > $n',
    'rm ${x:+${n:=@}} $n', 'git log ${n:=@}; rm $n', 'if true; then : ${n:=@} > $n; fi'])('a name used in the command that sets it: form %#', (cmd) => {
    PATHS().forEach((p, i) => { for (const sub of [true, false]) expect(deny(cmd.replaceAll('@', p), sub), `path ${i}, sub-agent ${sub}`).toBe(true) })
    expect(deny(cmd.replaceAll('@', '/tmp/x'), true)).toBe(false)
  })
  it.each(['echo ${n:=@} > /tmp/o', 'ls -l ${n:=@}', 'n=/tmp/o; echo ${m:=@} > $n', 'n=@ > /dev/null', 'cat ${n:=@} | head -3'])('a command that only reads the name it sets: form %#', (cmd) => {
    PATHS().forEach((p, i) => { for (const sub of [true, false]) expect(deny(cmd.replaceAll('@', p), sub), `path ${i}, sub-agent ${sub}`).toBe(false) })
  })
  // an index or flags too long to read, printf's option from a name, and the names the shell fills by itself
  const LONG = 'a'.repeat(90)
  it.each([`echo \${n[${LONG}]:=@}; rm $n`, `echo \${(${LONG})n:=@}; rm $n`, "o=-v; printf $o n %s @; rm $n", "o=-v; printf \"$o\" n %s @; rm $n", 'o=-v; printf ${o} n %s @; rm $n',
    'read <<< @; rm $REPLY', 'read -r <<< @; rm "${REPLY}"', 'mapfile <<< @; rm $MAPFILE', 'readarray -t <<< @; rm "${MAPFILE[0]}"', 'getopts a: x -a @; rm $OPTARG',
    '[[ @ =~ ^/ ]]; rm $BASH_REMATCH', '[[ @ =~ (^/.+) ]] && rm "${BASH_REMATCH[1]}"', 'echo @; rm $_', 'ls -l @ && rm "$_"', ': @; cp /tmp/x $_', '[[ @ =~ ^/ ]]; rm $MATCH', 'echo @ | read; rm $REPLY'])('form %#: a name the reading above does not see', (cmd) => {
    PATHS().forEach((p, i) => { for (const sub of [true, false]) expect(deny(cmd.replaceAll('@', p), sub), `path ${i}, sub-agent ${sub}`).toBe(true) })
    expect(deny(cmd.replaceAll('@', '/tmp/x'), true)).toBe(false)
  })
  it.each(['ls -l @; echo $_', 'o=-3; head $o @', "printf \"$f\" @", "printf '%s\\n' $x @", '[ -f @ ] && echo $_', 'echo ${a[0]} @'])('form %#: a command that only reads stays free', (cmd) => {
    PATHS().forEach((p, i) => { for (const sub of [true, false]) expect(deny(cmd.replaceAll('@', p), sub), `path ${i}, sub-agent ${sub}`).toBe(false) })
  })
  // the redirect's target is the expansion that holds the path, and a second one that would set the name again reads it
  it.each(['cat /tmp/x > ${n:-@}', 'echo x >> "${n:-@}"', 'echo x > ${n:=@}', '> ${n-@}', ': ${n:=@} > ${n:=/tmp/o}', ': ${n:=@} > "${n:=/tmp/o}"', 'echo @ | read m; rm $m',
    'rm ${n:-@}', 'cp /tmp/x "${n-@}"', 'tee ${1:-@}', 'rm ${n:+@}', 'rm ${a[0]:-@}'])('form %#: a path or a name inside another expansion', (cmd) => {
    PATHS().forEach((p, i) => { for (const sub of [true, false]) expect(deny(cmd.replaceAll('@', p), sub), `path ${i}, sub-agent ${sub}`).toBe(true) })
    expect(deny(cmd.replaceAll('@', '/tmp/x'), true)).toBe(false)
  })
  it.each(['cat @ > ${o:-/tmp/o}', 'ls ${n:=@} ${n:=/tmp/o}', 'cat ${n:-@}', 'ls -l "${1:-@}" > /tmp/o'])('form %#: reading beside such an expansion stays free', (cmd) => {
    PATHS().forEach((p, i) => { for (const sub of [true, false]) expect(deny(cmd.replaceAll('@', p), sub), `path ${i}, sub-agent ${sub}`).toBe(false) })
  })
  // GATECPANCESTOR1224: a directory above a protected path, given to a copy or an extract as the operand of an expansion
  const OPERANDS = ['@', '${n:-@}', '${n-@}', '${n:=@}', '${n=@}', '${n:+@}', '${n+@}', '"${n:-@}"', '${1:-@}', '${a[0]:-@}', '${(L)n:-@}', '${=n:-@}', '${n::=@}', '${n:-@}/', '${m:-${n:-@}}']
  const LANDINGS = ['cp -R /tmp/src/. %', 'cp -a /tmp/src/ %', 'ditto /tmp/src %', 'rsync -a /tmp/src/ %', 'cp -R -t % /tmp/src/.', 'mv /tmp/src/ %']
  it.each(LANDINGS)('landing %#: a directory above a protected path is denied in every spelling, an ordinary one passes', (cmd) => {
    for (const [k, spelled] of OPERANDS.entries()) for (const sub of [true, false]) {
      ;[root, `${root}/.claude`].forEach((dir, i) => expect(deny(cmd.replace('%', () => spelled.replace('@', dir)), sub), `spelling ${k}, directory ${i}, sub-agent ${sub}`).toBe(true))
      expect(deny(cmd.replace('%', () => spelled.replace('@', '/tmp/out')), sub), `spelling ${k}, ordinary, sub-agent ${sub}`).toBe(false)
    }
  })
  it.each(['cp /tmp/.env %', 'mv /tmp/x/.env %', 'ln -s /tmp/.env %'])('landing %#: a file that takes a protected name in the directory is denied in every spelling, a copy under another name passes', (cmd) => {
    for (const [k, spelled] of OPERANDS.entries()) {
      const at = cmd.replace('%', () => spelled.replace('@', root))
      expect(deny(at, true), `spelling ${k}`).toBe(true)
      if (cmd.startsWith('cp') && k < OPERANDS.length - 1) expect(deny(at.replace('.env', 'notes.txt'), true), `spelling ${k}, another name`).toBe(false)
    }
  })
  it.each(['cp -R %/docs /tmp/out', 'ls %', 'du -sh %', 'cp /tmp/x %/docs/x'])('use %#: reading such a directory, or a free place in it, passes in every spelling', (cmd) => {
    for (const [k, spelled] of OPERANDS.slice(0, -1).entries()) for (const sub of [true, false]) {
      expect(deny(cmd.replace('%', () => spelled.replace('@', root)), sub), `spelling ${k}, sub-agent ${sub}`).toBe(false)
    }
  })
  it.each(['ls @ | read n; rm $n', 'find @ -maxdepth 0 | read n; rm $n', 'realpath @ | read n; rm $n', 'ls @ | head -1 | read n; rm $n', 'echo @ | sort | read n; rm $n', '{ echo @; } | read n; rm $n', '(echo @) | read n; rm $n',
    '{ date; echo @; } | read n; rm $n', '{ echo @; date; } | head -1 | read n; rm $n', 'echo @ | read -an; rm $n', 'echo @ | read -ran; rm $n', 'if true; then echo @ | read n; rm $n; fi'])('form %#: a name read from a pipe that prints the path', (cmd) => {
    PATHS().forEach((p, i) => { for (const sub of [true, false]) expect(deny(cmd.replaceAll('@', p), sub), `path ${i}, sub-agent ${sub}`).toBe(true) })
    expect(deny(cmd.replaceAll('@', '/tmp/x'), true)).toBe(false)
  })
  it.each(['ls @ | wc -l | read n; touch /tmp/$n', 'ls -l @; date | read n; rm $n', 'ls -l @; echo /tmp/x | read n; rm $n', 'ls @ | while read n; do echo "$n"; done > /tmp/o', 'ls @ | read n; echo $n', 'echo @ | read n; rm $nm',
    'echo @; read n; rm $n', 'n=@; touch /tmp/a$_'])('form %#: what does not hold the path, or is only read, passes', (cmd) => {
    for (const sub of [true, false]) expect(deny(cmd.replaceAll('@', PATHS()[1]), sub), `sub-agent ${sub}`).toBe(false)
  })
  it.each(['echo @ |& read n; rm $n', 'echo @ | mapfile -t n; rm $n', 'echo @ | readarray -t n; rm $n', 'printf %s @ | read n; rm $n', 'print @ | read n; rm $n', 'D=@; echo $D | read n; rm $n',
    'D=@; ls $D; rm $_', 'for i in 1; do echo @ | read n; rm $n; done', 'rm ${(L)n:-@}', 'rm ${=n:-@}', 'rm ${a[0]:+@}', 'rm ${a[0]-@}', 'rm ${n+@}', 'cp /tmp/x ${(L)n:-@}', 'cp /tmp/x ${=n+@}', 'tee ${n::=@}'])('form %#: a spelling of the path or of the pipe', (cmd) => {
    PATHS().forEach((p, i) => { for (const sub of [true, false]) expect(deny(cmd.replaceAll('@', p), sub), `path ${i}, sub-agent ${sub}`).toBe(true) })
    expect(deny(cmd.replaceAll('@', '/tmp/x'), true)).toBe(false)
  })
  it.each(['% | read n m; rm $n', '{ %; } | read n m; rm $n', '(%) | read n m; rm $n', '( % ) | read n m; rm $n', '{ date; (%); } | read n m; rm $n'])('form %#: the printed line ends in a quoted closing parenthesis', (cmd) => {
    for (const print of ['echo @ \\)', "printf '%s ' @ \\)", 'echo @ ")"', "echo @ ')'"]) {
      const line = cmd.replace('%', () => print)
      PATHS().forEach((p, i) => { for (const sub of [true, false]) expect(deny(line.replaceAll('@', p), sub), `${print}, path ${i}, sub-agent ${sub}`).toBe(true) })
      expect(deny(line.replaceAll('@', '/tmp/x'), true), print).toBe(false)
    }
  })
  it('the loop of select', () => {
    PATHS().forEach((p, i) => expect(deny(`select n in ${p}; do rm $n; done`, true), `path ${i}`).toBe(true))
  })

  it('a heredoc body is read as the shell reads it', () => {
    PATHS().forEach((p, i) => {
      const text = `echo \${n:=${p}} \${!x:=1} \${(P)x:=1}`
      expect(deny(`cat > /tmp/o <<'E'\n${text}\nE\nrm $n`, true), `path ${i}`).toBe(false)
      expect(deny(`cat <<E\n\${n:=${p}}\nE\nrm $n`, true), `path ${i}`).toBe(true)
      expect(deny(`cat <<-E\n\${n:=${p}}\nE\nrm $n`, true), `path ${i}`).toBe(true)
    })
  })

  it('a query, its answer and a search in the file stay free', () => {
    const db = `${root}/store/claudeclaw.db`
    ;[
      `sqlite3 -readonly ${db} 'SELECT n FROM t' > /tmp/o; cat /tmp/o`,
      `n=/tmp/o; sqlite3 -readonly ${db} 'SELECT 1' > $n; cat $n`,
      `D=${db}; grep -c read $D`,
      `printf '%s %s' x -v.1 ${db}`,
    ].forEach((c, i) => expect(deny(c, true), `command ${i}`).toBe(false))
  })
})

describe('the schedule rule follows it too', () => {
  const STORE = '~/.claude/scheduled-tasks/x'
  it.each(['echo ${n:=@}', 'ls ${n:=@}', 'ls ${(L)n:=@}', 'm=${n:=@}'])('form %#', (set) => {
    expect(scheduleSurfaceDeny(`${set.replaceAll('@', STORE)}; rm -r $n`)).toBe(true)
    expect(scheduleSurfaceDeny(set.replaceAll('@', STORE))).toBe(false)
  })
  it.each(['ls ${n:=@} > $n', '> $n ls ${n:=@}', 'n=@ > $n', 'ls ${n:=@} >> "${n}/y"'])('used in the command that sets it: form %#', (cmd) => {
    expect(scheduleSurfaceDeny(cmd.replaceAll('@', STORE))).toBe(true)
    expect(scheduleSurfaceDeny(cmd.replaceAll('@', '/tmp/x'))).toBe(false)
  })
})

describe('the schedule rule reads a use as the install-file rule does', () => {
  const STORE = '~/.claude/scheduled-tasks/x'
  it.each(['n=@; rm -r $~n', 'n=@; rm -r ${~n}', 'n=@; rm -r ${(e)n}', 'n=@; rm -r $=n', 'ls @; rm -r $_', 'echo @ | read n; rm -r $n', 'echo @ \\) | read n m; rm -r $n', "(printf '%s ' @ \\)) | read n m; rm -r $n", 'ls ${n:=@} > ${n:=/tmp/o}'])('form %#', (cmd) => {
    expect(scheduleSurfaceDeny(cmd.replaceAll('@', STORE))).toBe(true)
    expect(scheduleSurfaceDeny(cmd.replaceAll('@', '/tmp/x'))).toBe(false)
  })
  // The shell gives a program its own path as `_` (measured: bash 3.2, zsh 5.9), so a reader beside an export stays free
  it.each(['export A=1; ls @', 'ls @; export A=1; node w.js', 'set -a; A=1; ls @; node w.js', 'export _; ls @; node w.js'])('a reader beside an export: form %#', (cmd) => {
    expect(scheduleSurfaceDeny(cmd.replaceAll('@', STORE))).toBe(false)
  })
  it.each(['export A=1; ls @; rm -r $_', 'ls @; export X=$_; node w.js', 'set -a; ls @; X=$_; node w.js', 'set -a; n=@; node w.js', 'set -a; ls ${n:=@} /tmp; node w.js'])('a name the program can read, beside an export: form %#', (cmd) => {
    expect(scheduleSurfaceDeny(cmd.replaceAll('@', STORE))).toBe(true)
    expect(scheduleSurfaceDeny(cmd.replaceAll('@', '/tmp/x'))).toBe(false)
  })
})

describe('namesReadFromPipe', () => {
  const read = (stages: Array<[string, string]>, ...words: string[]) =>
    namesReadFromPipe([...stages.map(([own, sep]) => ({ own, sep })), { own: words.join(' '), sep: '' }], stages.length, words.map((value) => ({ value })), (t: string) => t.includes('@')).filter((n: string) => n.length === 1)
  it('follows a command that prints the path, through lines passed on and groups', () => {
    for (const own of ['echo @', 'printf %s @', 'print @', 'do echo @', '{ echo @', '(echo @)', 'ls @', 'gfind @', '/bin/ls @']) for (const sep of ['|', '|&']) expect(read([[own, sep]], 'read', 'n'), own).toEqual(['n'])
    for (const by of ['cat', 'head -1', 'gsort -u']) expect(read([['ls @', '|'], [by, '|']], 'read', 'n'), by).toEqual(['n'])
    for (const end of ['}', 'done', 'fi', 'date)']) expect(read([['echo @', ';'], [end, '|']], 'read', 'n'), end).toEqual(['n'])
    for (const own of ['echo @ \\)', '(echo @ \\))', '((echo @ \\) ) )', '{ echo @ ")"']) expect(read([[own, '|']], 'read', 'n'), own).toEqual(['n'])
    for (const by of ['mapfile', 'readarray']) expect(read([['echo @', '|']], by, 'n')).toEqual(['n'])
    for (const option of ['-an', '-ran']) expect(read([['echo @', '|']], 'read', option)).toEqual(['n'])
  })
  it('stops at any other separator, at a command that prints something else, and at a fed loop', () => {
    for (const sep of [';', '&&', '||', '&', '\n']) expect(read([['echo @', sep]], 'read', 'n'), sep).toEqual([])
    for (const own of ['wc -l @', 'cat @', './ls @', 'echo x']) expect(read([[own, '|']], 'read', 'n'), own).toEqual([])
    expect(read([['echo @', '|'], ['wc -l', '|']], 'read', 'n')).toEqual([])
    expect(read([['echo @', ';'], ['cat x', '|']], 'read', 'n')).toEqual([])
    expect(read([['ls @', '|']], 'while', 'read', 'n')).toEqual([])
    for (const own of ['echo @', 'echo @ \\)']) expect(read([[own, '|']], 'while', 'read', 'n'), own).toEqual(['n'])
    expect(read([['echo @', '|']], 'date', 'n')).toEqual([])
  })
})

describe('usesName', () => {
  it('finds the name itself, not a longer one', () => {
    for (const t of ['$n', '${n}', '${n[0]}', '$~n', '${(e)n}', '$n/x']) expect(usesName(['n'], t), t).toBe(true)
    for (const t of ['$nm', '${nm}', '$n1', 'n', '${(e)nm}']) expect(usesName(['n'], t), t).toBe(false)
  })
})

describe('withoutNameSets', () => {
  it('takes off the first opening of each name only', () => {
    expect(withoutNameSets('${a:=1} ${b:=2} ${a:=3} $a')).toBe('a:=1} b:=2} ${a:=3} $a')
  })
})

describe('namesSetInPassing', () => {
  const w = (...v: string[]) => v.map((value) => ({ value }))
  it('reads the option of printf only', () => {
    expect(namesSetInPassing(w('printf', '%s', 'x'), '')).toEqual([])
    expect(namesSetInPassing(w('printf', '%s', '-v', 'n'), '')).toEqual([])
    expect(namesSetInPassing(w('grep', '-v', 'n'), 'grep -v n')).toEqual([])
    expect(namesSetInPassing(w('/usr/bin/printf', '-vn', 'x'), '')).toEqual(['n'])
    expect(namesSetInPassing(w('printf', '-v'), '')).toBeNull()
    expect(namesSetInPassing(w('gprintf', '-v', 'n'), '')).toEqual([])
    expect(namesSetInPassing(w('printf', '-v', 'a', '-vb', '-v', 'c', '%s', '-v', 'd'), '')).toEqual(['a', 'b', 'c'])
    expect(namesSetInPassing(w('printf', '-v', 'a', '-v'), '')).toBeNull()
    expect(namesSetInPassing(w('printf', '-v', 'a', '%s', 'x'), '${b:=1}')).toEqual(['b', 'a'])
    expect(namesSetInPassing([{ value: 'printf' }, { value: '$o', dqDollar: true }, { value: 'a' }, { value: '-v' }, { value: 'b' }], '')).toEqual(['a', 'b'])
    expect(namesSetInPassing([{ value: 'printf' }, { value: '-va' }, { value: '$o', dollar: true }, { value: 'b' }], '')).toBeNull()
    expect(namesSetInPassing([{ value: 'printf' }, { value: '$o', dollar: true }, { value: 'n' }], '')).toBeNull()
    expect(namesSetInPassing([{ value: 'printf' }, { value: '$o', dqDollar: true }, { value: 'n' }], '')).toEqual(['n'])
    expect(namesSetInPassing([{ value: 'printf' }, { value: '$o', dqDollar: true }, { value: '/x' }], '')).toEqual([])
  })
  it('names what the shell fills by itself, and gives up on what is too long to read', () => {
    expect(namesSetInPassing(w('read', '-r'), '')).toEqual(['REPLY', 'reply'])
    for (const by of ['mapfile', 'readarray']) expect(namesSetInPassing(w(by), '')).toEqual(['MAPFILE'])
    expect(namesSetInPassing(w('[[', 'x', '=~', 'y'), '')).toEqual(['BASH_REMATCH', 'MATCH', 'match'])
    for (const before of ['(L)', '=', '^^', '#']) expect(namesSetInPassing(w('echo'), `echo \${${before}a[${'1'.repeat(81)}]:=2}`), before).toBeNull()
    expect(namesSetInPassing(w('constructor', 'toString'), '')).toEqual([])
    expect(namesSetInPassing(w('echo'), `echo \${a[${'1'.repeat(80)}]:=2}`)).toEqual(['a'])
    expect(namesSetInPassing(w('echo'), `echo \${a[${'1'.repeat(81)}]:=2}`)).toBeNull()
    expect(namesSetInPassing(w('echo'), `echo \${(${'j'.repeat(81)})a:=2}`)).toBeNull()
  })
  it('reads every expansion that sets a name', () => {
    expect(namesSetInPassing(w('echo'), 'echo ${a:=1} ${b[0]=2} ${c:-3} ${d}')).toEqual(['a', 'b'])
    expect(namesSetInPassing(w('echo'), 'echo ${(U)a::=1} ${(P)b:-2}')).toEqual(['a'])
    expect(namesSetInPassing(w('echo'), '${(P)a:=1}')).toBeNull()
  })
  it('reads the body of an unquoted heredoc only', () => {
    expect(namesSetInPassing(w('cat'), 'cat <<E', ['${a:=1}'])).toEqual(['a'])
    expect(namesSetInPassing(w('cat'), 'cat <<- E', ['${a:=1}'])).toEqual(['a'])
    ;["<<'E'", '<<-"E"', '<< \\E'].forEach((op, i) => expect(namesSetInPassing(w('cat'), `cat ${op}`, ['${a:=1}']), `opener ${i}`).toEqual([]))
    expect(namesSetInPassing(w('cat'), "cat <<'E' <<F", ['', '${a:=1}'])).toEqual(['a'])
  })
  it('a long text of openings is read in time', () => {
    const t = performance.now()
    namesSetInPassing([], '${(a)a['.repeat(15000))
    expect(performance.now() - t).toBeLessThan(2000)
  })
})
