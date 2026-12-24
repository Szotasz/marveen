// DLGATEHOLES1223: a name that a command gives a protected path beside what it does (printf, a default value, read) is
// followed like an assigned one, by the install-file rule, the database rule and the schedule rule. Decisions on a temp
// install root, nothing is run. A test's title and message hold numbers, not the command: both go into the CI log.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
// @ts-expect-error -- plain .mjs hook script, no types
import { namesSetInPassing, scheduleSurfaceDeny } from '../../scripts/self-pace-gate.mjs'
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

  it.each(['printf -v $x %s @', 'echo ${!x:=@}', 'echo ${(P)x:=@}', 'export $x=@'])('a name the shell computes cannot be followed: form %#', (set) => {
    PATHS().forEach((p, i) => expect(deny(`x=n; ${set.replaceAll('@', p)}; rm $n`, true), `path ${i}`).toBe(true))
    expect(deny(`x=n; ${set.replaceAll('@', '/tmp/x')}; rm $n`, true)).toBe(false)
  })

  it.each(['read n <<< @', 'IFS= read -r n <<< @', 'X=1 read n <<< @', 'mapfile -t n <<< @', 'readarray -t n <<< @', 'set -A n @', 'print -v n @', 'strftime -s n @',
    'X=1 printf -v n %s @', 'time printf -v n %s @', 'for i in ${n:=@}; do :; done', 'x=n; read $x <<< @'])('a builtin that fills a name: form %#', (set) => {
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

describe('namesSetInPassing', () => {
  const w = (...v: string[]) => v.map((value) => ({ value }))
  it('reads the option of printf only', () => {
    expect(namesSetInPassing(w('printf', '%s', 'x'), '')).toEqual([])
    expect(namesSetInPassing(w('printf', '%s', '-v', 'n'), '')).toEqual([])
    expect(namesSetInPassing(w('grep', '-v', 'n'), 'grep -v n')).toEqual([])
    expect(namesSetInPassing(w('/usr/bin/printf', '-vn', 'x'), '')).toEqual(['n'])
    expect(namesSetInPassing(w('printf', '-v'), '')).toBeNull()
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
