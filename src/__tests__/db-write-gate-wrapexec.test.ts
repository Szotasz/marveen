// WRAPEXEC1117: a known run-time wrapper in front of a protected script (`timeout`, `nice`) is looked
// through by the "running a protected script is not writing it" exemption (isExecOf / peelWrappers). The wrapped line
// passes exactly as the same line without the wrapper does; a wrapper shape the gate does not fully know (an unknown
// timeout option, any `env` prefix, a `$` in the wrapper), a write behind a wrapper (`timeout 300 tee <path>`), and a
// protected path in the wrapper's own words stay denied. Decisions only; the install root is a temp dir.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'wrapexec-')))
  root = join(base, 'Install')
  for (const d of ['.claude', 'scripts/hooks', 'store', 'agents/samu']) mkdirSync(join(root, d), { recursive: true })
  writeFileSync(join(root, '.claude', 'settings.json'), '{}')
  writeFileSync(join(root, 'scripts', 'hooks', 'x.py'), 'print(1)\n')
  writeFileSync(join(root, 'scripts', 'hooks', 'y.sh'), 'echo 1\n')
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

// @H@ = the protected scripts/hooks directory of the temp install, @F@ = a data file outside the install
const expand = (c: string) => c.replaceAll('@H@', join(root, 'scripts', 'hooks')).replaceAll('@F@', join(base, 'wb.xlsx'))
const decide = (c: string, subAgent: boolean) => {
  const cwd = join(root, 'agents', 'samu')
  return gateDecision('Bash', { command: expand(c) }, { root, cwd, subAgent, projectDir: subAgent ? cwd : root, configDir: null })
}
const both = (c: string) => [decide(c, false), decide(c, true)]
const PASS = { deny: false }
const DENY = { deny: true, reason: 'install-file' }

describe('WRAPEXEC1117: the bare run passes (the baseline the wrapped forms are measured against)', () => {
  it.each([
    ['interpreter + script', 'python3 @H@/x.py @F@'],
    ['the script as the command word', '@H@/x.py @F@'],
    ['bash + shell script (the env cases below are measured against this)', 'bash @H@/y.sh @F@'],
    ['node + script', 'node @H@/x.py @F@'],
  ])('%s: passes', (_, c) => { for (const v of both(c)) expect(v, c).toEqual(PASS) })
  it('a bare write onto the protected path is denied', () => {
    for (const v of both('tee @H@/x.py')) expect(v).toEqual(DENY)
  })
})

describe('WRAPEXEC1117: a known wrapper is looked through, the run passes like the bare line', () => {
  it.each([
    ['timeout D', 'timeout 300 python3 @H@/x.py @F@'],
    ['timeout with a unit', 'timeout 5m python3 @H@/x.py @F@'],
    ['timeout -k D -s SIG D', 'timeout -k 5 -s KILL 60 python3 @H@/x.py @F@'],
    ['timeout --preserve-status --foreground', 'timeout --preserve-status --foreground 60 python3 @H@/x.py @F@'],
    ['nice -n N', 'nice -n 5 python3 @H@/x.py @F@'],
    ['nice -N', 'nice -10 python3 @H@/x.py @F@'],
    ['nice --adjustment=N', 'nice --adjustment=3 python3 @H@/x.py @F@'],
    ['plain nice', 'nice python3 @H@/x.py @F@'],
    ['nested wrappers', 'timeout 300 nice -n 5 python3 @H@/x.py @F@'],
    ['the script as the command word behind timeout', 'timeout 300 @H@/x.py @F@'],
    ['the script as the command word behind nice', 'nice -n 5 @H@/x.py'],
  ])('%s: passes', (_, c) => { for (const v of both(c)) expect(v, c).toEqual(PASS) })
})

describe('WRAPEXEC1117: what the wrapper rule does not prove stays denied', () => {
  it.each([
    ['an unknown timeout option', 'timeout --bogus 60 python3 @H@/x.py @F@'],
    ['an unknown short timeout option', 'timeout -x 60 python3 @H@/x.py @F@'],
    ['timeout without a duration', 'timeout python3 @H@/x.py @F@'],
    ['timeout -s with a lowercase / odd signal', 'timeout -s kill 60 python3 @H@/x.py @F@'],
    ['nice -n with a non-number', 'nice -n x python3 @H@/x.py @F@'],
    ['an unknown nice option', 'nice --bogus python3 @H@/x.py @F@'],
    ['env -S (splits a string into a command line)', "env -S 'python3 @H@/x.py' @F@"],
    ['env -C (changes directory)', 'env -C /tmp python3 @H@/x.py @F@'],
    ['env -i', 'env -i python3 @H@/x.py @F@'],
    ['env without an assignment', 'env python3 @H@/x.py @F@'],
    ['a $ variable as the duration', 'timeout $X python3 @H@/x.py @F@'],
    ['a $ variable as the nice level', 'nice -n $N python3 @H@/x.py @F@'],
    ['a $ variable as the timeout -k value', 'timeout -k $K 60 python3 @H@/x.py @F@'],
    ['a $ variable as the program behind the wrapper', 'timeout 300 $P @H@/x.py @F@'],
  ])('%s: denied', (_, c) => { for (const v of both(c)) expect(v, c).toEqual(DENY) })
})

// `env` is not a wrapper the gate looks through: an environment variable can change what the run does, so any `env`
// prefix in front of a protected script stays denied, as on develop (no peel at all).
describe('WRAPEXEC1117: an expansion in an env assignment is denied', () => {
  it.each([
    ['$B in an env value', 'env A=$B python3 @H@/x.py @F@'],
    ['${B} in an env value', 'env A=${B} python3 @H@/x.py @F@'],
    ['a variable set earlier on the line', 'B=1; env A=$B python3 @H@/x.py'],
    ['a command substitution in an env value', 'env A=$(echo 1) python3 @H@/x.py'],
    ['a backtick substitution in an env value', 'env A=`echo 1` python3 @H@/x.py'],
    ['a quoted $B in an env value', 'env A="$B" python3 @H@/x.py'],
  ])('%s: denied', (_, c) => { for (const v of both(c)) expect(v, c).toEqual(DENY) })
})

describe('WRAPEXEC1117: an env prefix is never peeled', () => {
  it.each([
    ['a plain env assignment', 'env A=1 python3 @H@/x.py @F@'],
    ['env with two assignments', 'env A=1 B=two python3 @H@/x.py @F@'],
    ['env nested inside timeout', 'timeout 300 env A=1 nice -n 5 python3 @H@/x.py @F@'],
    ['env LANG=C', 'env LANG=C python3 @H@/x.py @F@'],
    ['env with a path value', 'env FOO=/tmp/p python3 @H@/x.py'],
    ['env in front of bash', 'env FOO=1 bash @H@/y.sh'],
    ['env in front of node', 'env FOO=1 node @H@/x.py'],
    ['env in front of sh', 'env FOO=1 sh @H@/y.sh'],
    ['env in front of zsh', 'env FOO=1 zsh @H@/y.sh'],
    ['env after another segment', 'true; env FOO=1 python3 @H@/x.py'],
    ['env after a pipe', 'echo 1 | env FOO=1 bash @H@/y.sh'],
    ['env with a quoted value', "env FOO=1 'BAR=two words' bash @H@/y.sh"],
  ])('%s: denied', (_, c) => { for (const v of both(c)) expect(v, c).toEqual(DENY) })
})

describe('WRAPEXEC1117: a write behind a wrapper is still a write', () => {
  it.each([
    ['timeout 300 tee', 'timeout 300 tee @H@/x.py'],
    ['nice -n 5 tee', 'nice -n 5 tee @H@/x.py'],
    ['env A=1 tee', 'env A=1 tee @H@/x.py'],
    ['timeout 300 cp onto the path', 'timeout 300 cp /tmp/a @H@/x.py'],
    ['timeout 300 bash -c with a redirect', 'timeout 300 bash -c "echo > @H@/x.py"'],
    ['timeout 300 python3 -c with the path as an argument', 'timeout 300 python3 -c "open(1)" @H@/x.py'],
    ['the protected script handed itself as an argument', 'timeout 300 python3 @H@/x.py @H@/x.py'],
  ])('%s: denied', (_, c) => { for (const v of both(c)) expect(v, c).toEqual(DENY) })
})

describe('WRAPEXEC1117: a protected path in the wrapper\'s own words is never the exempt hit', () => {
  it.each([
    ['as the timeout duration', 'timeout @H@/x.py python3 @H@/x.py'],
    ['as the timeout -k value', 'timeout -k @H@/x.py 60 python3 @H@/x.py'],
    ['as the nice -n value', 'nice -n @H@/x.py python3 @H@/x.py'],
  ])('%s: denied', (_, c) => { for (const v of both(c)) expect(v, c).toEqual(DENY) })
  it('an env assignment naming the path in front of another program: denied', () => {
    for (const v of both('env A=@H@/x.py python3 /tmp/w.py')) expect(v).toEqual(DENY)
  })
  // An assignment's value is a wrapper word too: `env A=<path> python3 <path>` is denied, as on develop.
  it('an env assignment naming the same protected path as the run script is denied', () => {
    for (const v of both('env A=@H@/x.py python3 @H@/x.py')) expect(v).toEqual(DENY)
  })
})
