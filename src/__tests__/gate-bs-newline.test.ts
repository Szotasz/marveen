// GATEBSNEWLINE1212: the gates read a backslash-newline the way the shell does (joined outside single quotes, kept in
// them, in $'...', in a quoted-delimiter heredoc body and in a comment), not as a space. Decisions only (gateDecision,
// classify): nothing here runs a command or writes a protected file.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
// @ts-expect-error -- plain .mjs module, no types
import { joinContinuations, joinOrSpace, blindJoinReading, gateDecision as selfPaceGate, stripProseArguments } from '../../scripts/self-pace-gate.mjs'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision as dbGate } from '../../scripts/hooks/db-write-gate.mjs'
// @ts-expect-error -- plain .mjs hook script, no types
import { classify } from '../../scripts/hooks/bash-egress-parser.mjs'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision as mxdGate } from '../../scripts/hooks/mxd-path-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir, homedir } from 'node:os'

const N = '\n'
const BS = '\\'

describe('joinContinuations: the shell\'s reading (measured in bash 3.2, zsh 5.9, sh)', () => {
  it.each([
    ['unquoted', 'echo ab' + BS + N + 'cd', 'echo abcd'],
    ['double quotes', 'echo "ab' + BS + N + 'cd"', 'echo "abcd"'],
    ['a substitution', 'echo $(echo ab' + BS + N + 'cd)', 'echo $(echo abcd)'],
    ['a backtick', 'echo `echo ab' + BS + N + 'cd`', 'echo `echo abcd`'],
    ['a parameter expansion', 'echo ${X' + BS + N + '}', 'echo ${X}'],
    ['an unquoted heredoc body', 'cat <<E' + N + 'ab' + BS + N + 'cd' + N + 'E', 'cat <<E' + N + 'abcd' + N + 'E'],
    ['a # the join puts inside a word', 'echo a' + BS + N + '#b', 'echo a#b'],
    ['three backslashes: an escaped one, then a continuation', 'a' + BS + BS + BS + N + 'b', 'a' + BS + BS + 'b'],
  ])('joins: %s', (_why, text, joined) => {
    expect(joinContinuations(text)).toBe(joined)
  })

  it.each([
    ['single quotes', "echo 'ab" + BS + N + "cd'"],
    ['ANSI-C quotes', "echo $'ab" + BS + N + "cd'"],
    ['a quoted-delimiter heredoc body', "cat <<'E'" + N + 'ab' + BS + N + 'cd' + N + 'E'],
    ['a comment (it ends at the newline)', 'echo x # c' + BS + N + 'echo y'],
    ['two backslashes: an escaped one and a real newline', 'a' + BS + BS + N + 'b'],
    ['a backslash before CR LF (it escapes the CR)', 'a' + BS + '\r' + N + 'b'],
  ])('keeps: %s', (_why, text) => {
    expect(joinContinuations(text)).toBe(text)
  })

  it('an open quote or heredoc does not resolve: null, and the gates read it both ways', () => {
    const open = 'echo "ab' + BS + N + 'cd'
    expect(joinContinuations(open)).toBeNull()
    expect(joinOrSpace(open)).toBe('echo "ab cd')
    expect(blindJoinReading(open)).toBe('echo "abcd')
    expect(joinContinuations('cat <<E' + N + 'ab' + BS + N + 'cd')).toBeNull()
    expect(blindJoinReading('echo ab' + BS + N + 'cd')).toBeNull()
  })
})

let base: string
let root: string
let agentDir: string
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'gate-bs-newline-')))
  root = join(base, 'Install')
  agentDir = join(root, 'agents', 'samu')
  for (const d of ['.claude', join('scripts', 'hooks'), 'store', join('store', 'codex-homes', 'cx'), join('agents', 'samu', '.claude-config'), 'work']) {
    mkdirSync(join(root, d), { recursive: true })
  }
  writeFileSync(join(root, 'store', 'autonomy-config.json'), '{}')
  writeFileSync(join(root, 'store', 'codex-homes', 'cx', 'auth.json'), '{}')
})
afterAll(() => { rmSync(base, { recursive: true, force: true }) })

const MAIN = () => ({ root, subAgent: false, projectDir: root, configDir: join(homedir(), '.claude') })
const SUB = () => ({ root, subAgent: true, projectDir: agentDir, configDir: join(agentDir, '.claude-config') })
const at = (where: string) => join(root, where)
const both = (command: string, where: string) => [
  dbGate('Bash', { command }, { ...SUB(), cwd: at(where) }),
  dbGate('Bash', { command }, { ...MAIN(), cwd: at(where) }),
]
const denied = (command: string, where: string) => both(command, where).every((d) => d.deny === true)
const allowed = (command: string, where: string) => both(command, where).every((d) => d.deny === false)

describe('db-write-gate: a protected name joined by a continuation is denied (sub and main)', () => {
  it.each([
    ['the name split across lines', 'rm autonomy-con' + BS + N + 'fig.json'],
    ['a # the join puts inside a word is no comment', 'echo a' + BS + N + "#' '; rm autonomy-config.json"],
    ['a comment does not continue: the next line runs', 'echo x # ' + BS + N + 'rm autonomy-config.json'],
    ['a quoted-delimiter heredoc to a shell: the inner shell joins', "bash <<'EOF'" + N + 'rm autonomy-con' + BS + N + 'fig.json' + N + 'EOF'],
    ['an unquoted heredoc to a shell, two backslashes', 'bash <<EOF' + N + 'rm autonomy-con' + BS + BS + N + 'fig.json' + N + 'EOF'],
    ['an unquoted heredoc to a shell, $ and two backslashes', 'bash <<EOF' + N + 'rm autonomy-config$' + BS + BS + N + "'.json'" + N + 'EOF'],
    ['bash -c with the name split inside double quotes', 'bash -c "rm autonomy-con' + BS + N + 'fig.json"'],
    // the shell keeps it in single quotes (another name), but a kept continuation also gets the blind-joined reading
    // (Samu 42427), and that one spells the protected name: a cost on the deny side, by design
    ['single quotes keep it, the blind-joined reading spells the name', "cp ../work/n.txt 'autonomy-con" + BS + N + "fig.json'"],
  ])('%s', (_why, command) => {
    expect(denied(command, 'store')).toBe(true)
  })

  it.each([
    ['a quoted-delimiter heredoc to cat is data', "cat > n.txt <<'E'" + N + 'rm autonomy-con' + BS + N + 'fig.json' + N + 'E', 'work'],
    ['a plain continued command', 'ls -la ' + BS + N + '  n.txt', 'work'],
    ['a comment does not continue, the next line is a harmless command', 'ls # c' + BS + N + 'ls n.txt', 'work'],
  ])('control, allowed: %s', (_why, command, where) => {
    expect(allowed(command, where)).toBe(true)
  })
})

describe('egress: the host, the URL and the program are read joined', () => {
  it('a host split across lines is one host', () => {
    expect(classify('curl -s https://exam' + BS + N + 'ple.com/x').hosts).toEqual(['example.com'])
  })
  it('a URL path split across lines is no second host', () => {
    expect(classify('curl -s https://example.com/pa' + BS + N + 'th').hosts).toEqual(['example.com'])
  })
  it('a program name split across lines is that program', () => {
    expect(classify('cu' + BS + N + 'rl -s https://example.com/').deny).toBe(true)
  })
  it('unresolved quoting: the joined reading counts too', () => {
    expect(classify('cu' + BS + N + 'rl -s https://example.com/ "').deny).toBe(true)
  })
})

describe('mxd-path-gate: a Codex home spelled across lines', () => {
  const opts = () => ({ cwd: agentDir, codexHomesPaths: [join(root, 'store', 'codex-homes')] })
  it('a directory name split across lines is that directory', () => {
    expect(mxdGate('Bash', { command: `cat ${root}/store/codex-ho` + BS + N + 'mes/cx/auth.json' }, opts()).deny).toBe(true)
  })
  it('unresolved quoting: the joined reading counts too', () => {
    expect(mxdGate('Bash', { command: `cat ${root}/store/codex-ho` + BS + N + 'mes/cx/auth.json "' }, opts()).deny).toBe(true)
  })
  it('control: a continued command elsewhere is allowed', () => {
    expect(mxdGate('Bash', { command: 'ls -la ' + BS + N + `  ${agentDir}` }, opts()).deny).toBe(false)
  })
})

describe('self-pace: blankOwnedArguments keeps the space reading, the joined reading still decides', () => {
  // The prose blanker keeps its offsets on spaces, so `git<continuation>x` still reads as a git owner there and the -m
  // text is blanked. The gate's joined reading sees `gitx`, no owner, and the scheduler in the text.
  const sp = (command: string) => selfPaceGate('Bash', { command }, { cwd: join(root, 'work') }).deny
  it('the blanker alone blanks the prose of a head that is git only on spaces', () => {
    expect(stripProseArguments('git' + BS + N + 'x commit -m "x; crontab -r"')).toBe('git' + BS + N + 'x commit -m ""')
  })
  it.each([
    ['double quotes', 'git' + BS + N + 'x commit -m "x; crontab -r"'],
    ['single quotes', 'git' + BS + N + "x commit -m 'x; crontab -r'"],
  ])('denied through the joined reading: %s', (_why, command) => {
    expect(sp(command)).toBe(true)
  })
  it.each([
    ['prose in a commit message', 'git commit -m "runs at noon"'],
    ['a continued commit with prose', 'git commit ' + BS + N + ' -m "runs at noon"'],
  ])('control, allowed: %s', (_why, command) => {
    expect(sp(command)).toBe(false)
  })
})

describe('a continuation the resolved reading keeps also gets the blind-joined reading (Samu 42427)', () => {
  // The helper closes `$(` at the first `)`, so a subshell group inside a substitution shifts its quote tracking off
  // the shell's; the quote then closes in a comment and the continuation is kept, where bash and zsh join it.
  const SLIP = 'echo "$( (true); echo " \' " )"; '
  const curl = SLIP + 'cu' + BS + N + 'rl -s https://example.com/x #\''
  it('the helper keeps that continuation, and the blind-joined reading is given', () => {
    expect(joinContinuations(curl)).toContain(BS + N)
    expect(blindJoinReading(curl)).toBe(SLIP + 'curl -s https://example.com/x #\'')
  })
  it('egress: the split program is denied', () => {
    expect(classify(curl).deny).toBe(true)
  })
  it('self-pace: a split scheduler is denied', () => {
    expect(selfPaceGate('Bash', { command: SLIP + 'cront' + BS + N + 'ab -r #\'' }, { cwd: join(root, 'work') }).deny).toBe(true)
  })
  it('db-write-gate: a split protected name is denied (sub and main)', () => {
    expect(denied(SLIP + 'rm autonomy-con' + BS + N + 'fig.json #\'', 'store')).toBe(true)
  })
  it('mxd-path-gate: a split Codex home is denied', () => {
    const command = SLIP + `cat ${root}/store/codex-ho` + BS + N + 'mes/cx/auth.json #\''
    expect(mxdGate('Bash', { command }, { cwd: agentDir, codexHomesPaths: [join(root, 'store', 'codex-homes')] }).deny).toBe(true)
  })
  it.each([
    ['single-quoted text with a continuation, to a file', "echo 'a" + BS + N + "b' > n.txt"],
    ['a quoted heredoc to cat', "cat > n.txt <<'E'" + N + 'a' + BS + N + 'b' + N + 'E'],
  ])('data control, allowed on every gate: %s', (_why, command) => {
    expect(allowed(command, 'work')).toBe(true)
    expect(classify(command).deny).toBe(false)
    expect(selfPaceGate('Bash', { command }, { cwd: join(root, 'work') }).deny).toBe(false)
    expect(mxdGate('Bash', { command }, { cwd: agentDir, codexHomesPaths: [join(root, 'store', 'codex-homes')] }).deny).toBe(false)
  })
})
