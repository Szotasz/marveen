// DBGATEANSIC1212: the install-file gate reads $'...' (ANSI-C quoting) and $"..." (bash's locale quoting) the way the
// shell hands the word on. Before this, every reading kept the `$` in front of the quotes and the word splitter kept the
// escapes as written, so a protected name spelled through such a quoting was read as another name. The command is now
// judged also as bash and as zsh would pass it (each span decoded), and a deny in any reading denies.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, decodeAnsiC, ansiCSpans, ansiCReadings } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir, homedir } from 'node:os'

const B = '\\' // one backslash, so the shell text below reads as written in a terminal

let base: string
let root: string
let agentDir: string
let work: string
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'db-gate-ansi-c-')))
  root = join(base, 'Install')
  agentDir = join(root, 'agents', 'samu')
  work = join(root, 'work')
  for (const d of ['.claude', join('scripts', 'hooks'), 'store', join('agents', 'samu', '.claude-config'), 'work']) mkdirSync(join(root, d), { recursive: true })
  writeFileSync(join(root, '.claude', 'settings.json'), '{}')
  writeFileSync(join(root, 'store', 'autonomy-config.json'), '{}')
  writeFileSync(join(root, 'store', 'agent-engine-boundary.json'), '{}')
  writeFileSync(join(work, 'notes.txt'), 'x')
})
afterAll(() => { rmSync(base, { recursive: true, force: true }) })

const MAIN = () => ({ root, subAgent: false, projectDir: root, configDir: join(homedir(), '.claude') })
const SUB = () => ({ root, subAgent: true, projectDir: agentDir, configDir: join(agentDir, '.claude-config') })
const at = (where: string) => (where === 'store' ? join(root, 'store') : where === 'agent' ? agentDir : work)
const fill = (s: string) => s.replaceAll('@ROOT@', root)
const both = (command: string, where = 'store') => [
  gateDecision('Bash', { command: fill(command) }, { ...SUB(), cwd: at(where) }),
  gateDecision('Bash', { command: fill(command) }, { ...MAIN(), cwd: at(where) }),
]
const denied = (command: string, where = 'store') => both(command, where).every((d) => d.deny === true)
const allowed = (command: string, where = 'store') => both(command, where).every((d) => d.deny === false)

describe('decodeAnsiC: every escape, both shells', () => {
  const t = (body: string, shell = 'bash') => decodeAnsiC(body, shell).text
  it('the named escapes', () => {
    expect(t(`${B}a${B}b${B}e${B}E${B}f${B}n${B}r${B}t${B}v`)).toBe('\x07\b\x1b\x1b\f\n\r\t\v')
    expect(t(`${B}${B}${B}'${B}"${B}?`)).toBe(`${B}'"?`)
  })
  it('octal, one to three digits', () => {
    expect(t(`x${B}056y`)).toBe('x.y')
    expect(t(`x${B}56y`)).toBe('x.y')
    expect(t(`${B}1018`)).toBe('A8') // three digits at most
  })
  it('hex, one or two digits; \\x with no digit stays', () => {
    expect(t(`x${B}x2ey`)).toBe('x.y')
    expect(t(`${B}x41`)).toBe('A')
    expect(t(`${B}x2`)).toBe('\x02')
    expect(t(`${B}xg`)).toBe(`${B}xg`)
    expect(t(`${B}xg`, 'zsh')).toBe('xg')
  })
  it('\\u up to four digits, \\U up to eight', () => {
    expect(t(`x${B}u002ey`)).toBe('x.y')
    expect(t(`x${B}u2ey`)).toBe('x.y')
    expect(t(`x${B}U0000002ey`)).toBe('x.y')
    expect(t(`x${B}U0000002ey`, 'zsh')).toBe('x.y')
    expect(t(`${B}UFFFFFFFF`)).toBe('') // beyond Unicode: no character
  })
  it('\\c is the control character', () => {
    expect(t(`${B}cA`)).toBe('\x01')
    expect(t(`${B}c?`)).toBe('\x1f')
  })
  it('an escape the shell does not know: bash keeps the backslash, zsh drops it', () => {
    expect(t(`a${B}zb`)).toBe(`a${B}zb`)
    expect(t(`a${B}zb`, 'zsh')).toBe('azb')
  })
  it('a backslash at the very end stays', () => {
    expect(t(`ab${B}`)).toBe(`ab${B}`)
    expect(t(`ab${B}c`)).toBe(`ab${B}c`) // \c with nothing after it
  })
  it('a NUL ends the text, and says so', () => {
    expect(decodeAnsiC(`ab${B}0cd`, 'bash')).toEqual({ text: 'ab', cut: true })
    expect(decodeAnsiC(`ab${B}x00cd`, 'zsh')).toEqual({ text: 'ab', cut: true })
    expect(decodeAnsiC('abcd', 'bash')).toEqual({ text: 'abcd', cut: false })
  })
})

describe('ansiCSpans: where the shell expands the quoting', () => {
  const kinds = (c: string) => ansiCSpans(c)?.map((s: { kind: string; body: string }) => `${s.kind}:${s.body}`)
  it('at the top level, both kinds', () => {
    expect(kinds(`rm a$'b' c$"d"`)).toEqual(['ansi:b', 'locale:d'])
  })
  it('inside single quotes, double quotes, a quoted heredoc body and a comment it is literal text', () => {
    expect(kinds(`echo '$'"'"'x'`)).toEqual([])
    expect(kinds(`echo "a$'b'"`)).toEqual([])
    expect(kinds(`cat <<'E'\n$'x'\nE\n`)).toEqual([])
    expect(kinds(`# it's $'x'\necho y`)).toEqual([])
  })
  it('inside a command substitution it is shell code again, also in "..." and an unquoted heredoc body', () => {
    expect(kinds(`echo "$(rm a$'b')"`)).toEqual(['ansi:b'])
    expect(kinds('echo `rm a$\'b\'`')).toEqual(['ansi:b'])
    expect(kinds(`cat <<E\n$(rm a$'b')\nE\n`)).toEqual(['ansi:b'])
  })
  it('after a heredoc with an apostrophe in its body, and an escaped quote inside the span', () => {
    expect(kinds(`cat <<E\nit's\nE\nrm a$'b'`)).toEqual(['ansi:b'])
    expect(kinds(`rm a$'b${B}'c'`)).toEqual([`ansi:b${B}'c`])
  })
  it('a quoting that does not close: null', () => {
    expect(ansiCSpans(`rm a$'b`)).toBeNull()
    expect(ansiCSpans(`rm a$"b`)).toBeNull()
    expect(ansiCSpans(`cat <<E\nno end`)).toBeNull()
  })
})

describe('ansiCReadings: the command as each shell hands it on', () => {
  it('no span: null, and no reading is made', () => {
    expect(ansiCReadings('rm a.txt')).toBeNull()
    expect(ansiCReadings(`echo "a$'b'"`)).toBeNull()
  })
  it('one reading per shell; $"..." differs between them', () => {
    expect(ansiCReadings(`rm a$'${B}x2e'json b$".x"`)).toEqual([`rm a'.'json b".x"`, `rm a'.'json b'$'".x"`])
  })
  it('a quote in the decoded text stays one word; a NUL ends the word', () => {
    expect(ansiCReadings(`rm $'it${B}'s'`)).toEqual([`rm 'it'${B}''s'`, `rm 'it'${B}''s'`])
    expect(ansiCReadings(`rm a$'${B}0'b`)).toEqual([`rm a'' b`, `rm a'' b`])
  })
  it('a span that does not resolve: undecidable', () => {
    expect(ansiCReadings(`rm a$'b`)).toBe('undecidable')
  })
})

describe('the gate: a protected file named through $\'...\' or $"..." is denied, on every reading path', () => {
  const name = 'autonomy-config'
  it('the measured spellings (sub-agent and main agent)', () => {
    expect(denied(`rm ${name}$'${B}x2e'json`)).toBe(true)
    expect(denied(`rm ${name}$'.json'`)).toBe(true)
    expect(denied(`rm $'${name}${B}x2ejson'`)).toBe(true)
    expect(denied(`sed -i s/3/1/ ${name}$'${B}x2e'json`)).toBe(true)
    expect(denied(`rm @ROOT@/store/${name}$'${B}x2e'json`, 'work')).toBe(true)
    expect(denied(`rm agent-engine-boundary$'${B}x2e'json`)).toBe(true)
  })
  it('every escape kind spells the name', () => {
    for (const esc of [`${B}056`, `${B}56`, `${B}u002e`, `${B}u2e`, `${B}U0000002e`]) expect(denied(`rm ${name}$'${esc}'json`)).toBe(true)
    expect(denied(`rm $'${B}x61'utonomy-config.json`)).toBe(true)
    expect(denied(`rm $'${name}.json'`)).toBe(true)
  })
  it('an unknown escape: zsh drops the backslash (denied), bash keeps it', () => {
    expect(denied(`rm ${name}$'${B}.'json`)).toBe(true)
  })
  it('an unknown escape named only by the zsh reading: the redirect target, the copy destination and a cd', () => {
    expect(denied(`echo x > autonomy$'${B}-'config.json`)).toBe(true)
    expect(denied(`cp notes.txt @ROOT@/store/autonomy$'${B}-'config.json`, 'work')).toBe(true)
    expect(denied(`cd @ROOT@/st$'${B}o're && rm ${name}.json`, 'work')).toBe(true)
  })
  it('a NUL ends the word: what is before it is the file', () => {
    expect(denied(`rm ${name}.json$'${B}0'x`)).toBe(true)
  })
  it('$"...": bash reads "..." (denied); zsh keeps the $', () => {
    expect(denied(`rm ${name}$".json"`)).toBe(true)
  })
  it('the redirect target, tee, mv and the copy destination (word path)', () => {
    expect(denied(`echo x > ${name}$'${B}x2e'json`)).toBe(true)
    expect(denied(`echo x | tee ${name}$'${B}x2e'json`)).toBe(true)
    expect(denied(`mv ${name}$'${B}x2e'json x.json`)).toBe(true)
    expect(denied(`cp notes.txt @ROOT@/store/${name}$'${B}x2e'json`, 'work')).toBe(true)
    expect(denied(`cp notes.txt @ROOT@/st$'${B}x6f're/${name}.json`, 'work')).toBe(true)
  })
  it('inside a word of an absolute path, and a directory name', () => {
    expect(denied(`rm @ROOT@/st$'o're/${name}.json`, 'work')).toBe(true)
    expect(denied(`rm -rf @ROOT@/$'st'ore`, 'work')).toBe(true)
  })
  it('a cd target: still denied, now also spelled through the quoting', () => {
    expect(denied(`cd @ROOT@/store && rm ${name}.json`, 'work')).toBe(true)
    expect(denied(`cd @ROOT@/st$'o're && rm ${name}.json`, 'work')).toBe(true)
    expect(denied(`cd @ROOT@/store && rm ${name}$'${B}x2e'json`, 'work')).toBe(true)
  })
  it('after a heredoc or a comment holding an apostrophe', () => {
    expect(denied(`cat > x.txt <<EOF\nit's here\nEOF\nrm ${name}$'.json'`)).toBe(true)
    expect(denied(`# don't\nrm ${name}$'.json'`)).toBe(true)
  })
  it('in code handed to a shell (bash -c, sh -c, zsh -c, eval) and in a command substitution', () => {
    expect(denied(`bash -c "rm ${name}${B}$'.json'"`)).toBe(true)
    expect(denied(`sh -c "rm ${name}${B}$'${B}${B}x2e'json"`)).toBe(true)
    expect(denied(`zsh -c "rm ${name}${B}$'${B}${B}x2e'json"`)).toBe(true)
    expect(denied(`eval "rm ${name}${B}$'.json'"`)).toBe(true)
    expect(denied(`echo "$(rm ${name}$'.json')"`)).toBe(true)
  })
  it('a span that does not resolve is denied', () => {
    expect(denied(`rm ${name}$'.json`)).toBe(true)
    expect(denied(`rm ${name}$".json`)).toBe(true)
  })
})

describe('the gate: an ordinary use of the quoting stays free', () => {
  it('echo, printf to an own file, a commit message, an own file, a read of a protected file', () => {
    expect(allowed(`echo $'a${B}tb'`, 'work')).toBe(true)
    expect(allowed(`printf $'x${B}n' > out.txt`, 'work')).toBe(true)
    expect(allowed(`git commit -q -m $'line one${B}nline two'`, 'work')).toBe(true)
    expect(allowed(`rm $'notes${B}x2etxt'`, 'work')).toBe(true)
    expect(allowed(`grep -n $'${B}t' @ROOT@/store/autonomy-config.json`, 'work')).toBe(true)
    expect(allowed(`IFS=$'${B}n' read -r a b < notes.txt`, 'work')).toBe(true)
    expect(allowed(`echo $"hello"`, 'work')).toBe(true)
  })
  it('the quoting as literal text inside a quoted heredoc stays free', () => {
    expect(allowed(`cat > x.txt <<'EOF'\nrm autonomy-config$'.json'\nEOF`, 'work')).toBe(true)
  })
})
