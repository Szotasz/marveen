// DBGATEANSIC1212: the install-file gate reads $'...' (ANSI-C quoting) and $"..." (bash's locale quoting) the way the
// shell hands the word on. Before this, every reading kept the `$` in front of the quotes and the word splitter kept the
// escapes as written, so a protected name spelled through such a quoting was read as another name. The command is now
// judged also as bash and as zsh would pass it (each span decoded), and a deny in any reading denies.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, decodeAnsiC, ansiCSpans, ansiCLooseSpans, ansiCReadings, heredocBodiesExpanded, QUOTE_UNDECIDABLE_GATE_MSG } from '../../scripts/hooks/db-write-gate.mjs'
// @ts-expect-error -- plain .mjs hook script, no types
import { shellWords } from '../../scripts/self-pace-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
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
  it('hex, one or two digits; \\x with no digit: bash keeps it, zsh reads a NUL', () => {
    expect(t(`x${B}x2ey`)).toBe('x.y')
    expect(t(`${B}x41`)).toBe('A')
    expect(t(`${B}x2`)).toBe('\x02')
    expect(t(`${B}xg`)).toBe(`${B}xg`)
    expect(decodeAnsiC(`a${B}xgb`, 'zsh')).toEqual({ text: 'a', cut: true })
  })
  it('\\u up to four digits, \\U up to eight', () => {
    expect(t(`x${B}u002ey`)).toBe('x.y')
    expect(t(`x${B}u2ey`)).toBe('x.y')
    expect(t(`x${B}U0000002ey`)).toBe('x.y')
    expect(t(`x${B}U0000002ey`, 'zsh')).toBe('x.y')
    expect(t(`${B}UFFFFFFFF`)).toBe('') // beyond Unicode: no character
  })
  it('\\c is the control character in bash; zsh does not know it and drops the backslash', () => {
    expect(t(`${B}cA`)).toBe('\x01')
    expect(t(`${B}c?`)).toBe('\x1f')
    expect(t(`${B}cA`, 'zsh')).toBe('cA')
  })
  it('an escape the shell does not know: bash keeps the backslash, zsh drops it', () => {
    expect(t(`a${B}zb`)).toBe(`a${B}zb`)
    expect(t(`a${B}zb`, 'zsh')).toBe('azb')
  })
  it('a backslash at the very end stays; bash reads a \\c with nothing after it as a backslash', () => {
    expect(t(`ab${B}`)).toBe(`ab${B}`)
    expect(t(`ab${B}c`)).toBe(`ab${B}`)
  })
  it('a NUL ends the text, and says so', () => {
    expect(decodeAnsiC(`ab${B}0cd`, 'bash')).toEqual({ text: 'ab', cut: true })
    expect(decodeAnsiC(`ab${B}x00cd`, 'zsh')).toEqual({ text: 'ab', cut: true })
    expect(decodeAnsiC('abcd', 'bash')).toEqual({ text: 'abcd', cut: false })
  })
})

describe('ansiCSpans: where the shell expands the quoting', () => {
  const kinds = (c: string) => ansiCSpans(c)?.map((s: { kind: string; body: string }) => `${s.kind}:${s.body}`)
  it('at the top level, both kinds; in the middle of a word and side by side', () => {
    expect(kinds(`rm a$'b' c$"d"`)).toEqual(['ansi:b', 'locale:d'])
    expect(kinds(`rm a$'b'$'c'd$"e"$'f'`)).toEqual(['ansi:b', 'ansi:c', 'locale:e', 'ansi:f'])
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
  it('a heredoc word it does not follow: null, it does not read on (\\EOF, a digit, a partly quoted word)', () => {
    for (const w of [`${B}EOF`, '1', `E'O'F`, '"E"OF', `E${B}OF`, 'E-F', '"E$X"']) expect(ansiCSpans(`cat <<${w}\n'\nEOF\nrm a$'b' # '`)).toBeNull()
    // the same, with an end line the misread word would take: still null, not a span read from a body
    expect(ansiCSpans(`cat <<E"O"F\nE\n$'x'\nEOF\nrm a$'b'`)).toBeNull()
    expect(ansiCSpans(`cat <<1\n$'x'\n1\nrm a$'b'`)).toBeNull()
  })
  it('the end line is the tag alone: an indented or trailing-blank line is body; after <<- leading tabs are stripped', () => {
    expect(kinds(`cat <<'EOF'\n EOF\n'\nEOF\nrm a$'b' # '`)).toEqual(['ansi:b'])
    expect(kinds(`cat <<'EOF'\nEOF \n'\nEOF\nrm a$'b' # '`)).toEqual(['ansi:b'])
    expect(kinds(`cat <<-'EOF'\n\t$'x'\n\tEOF\nrm a$'b'`)).toEqual(['ansi:b'])
  })
  it('a # at the start of a word is a comment, also right after ( and )', () => {
    expect(kinds(`(#'\nrm a$'b' # '\n)`)).toEqual(['ansi:b'])
    expect(kinds(`echo "$(#'\nrm a$'b' # '\n)"`)).toEqual(['ansi:b'])
    expect(kinds(`(true)#'\nrm a$'b' # '`)).toEqual(['ansi:b'])
  })
  it('a (...) nests inside $(...); << in $(( )), (( )), $[ ] and ${...} is no heredoc; a case inside (...) is not followed', () => {
    expect(kinds(`echo \${x:-<<'T' }\nrm a$'b'\nT`)).toEqual(['ansi:b'])
    expect(kinds(`echo $((1<<"2"))\nrm a$'b'\n2`)).toEqual(['ansi:b'])
    expect(kinds(`((1<<"2"))\nrm a$'b'\n2`)).toEqual(['ansi:b'])
    expect(kinds(`echo $[1<<"2"]\nrm a$'b'\n2`)).toEqual(['ansi:b'])
    expect(kinds(`echo "$( (echo a) ; echo "x'" )" $'b' #'`)).toEqual(['ansi:b'])
    expect(kinds(`(cat <<'T'\n'\nT\n) $'b'`)).toEqual(['ansi:b'])
    expect(ansiCSpans(`echo "$(case a in (a) echo "x'";; esac)" $'b' #'`)).toBeNull()
    expect(ansiCSpans(`echo "$(case a in a) rm a$'b';; esac)"`)).toBeNull()
    expect(kinds(`case a in a) rm a$'b';; esac`)).toEqual(['ansi:b'])
  })
  it('a backtick body ends at the next backtick and is read as a command of its own: a # at its start is a comment', () => {
    expect(kinds("echo `#$'`; rm a$'b' # '`")).toEqual(['ansi:b'])
    expect(kinds("echo `#'`; rm a$'b' # '`")).toEqual(['ansi:b'])
    expect(kinds("echo `rm a$'b'` $'c'")).toEqual(['ansi:b', 'ansi:c'])
    // the shell removes a backslash before $ in the body first: a span may sit where the text shows none
    expect(ansiCSpans("echo `rm a\\$'b'`")).toBeNull()
    expect(kinds("echo `echo \\$HOME` $'c'")).toEqual(['ansi:c'])
    expect(ansiCSpans("echo `echo '`; rm a$'b' # '`")).toBeNull()
    // a heredoc still pending when the body spans a newline: where its body lines end is not followed
    expect(ansiCReadings("cat <<T `true\nrm x$'.json'\nT\n`\nT")).toBe('undecidable')
  })
})

describe('ansiCReadings: the command as each shell hands it on', () => {
  it('no $\' or $" in the text: null, and no reading is made', () => {
    expect(ansiCReadings('rm a.txt')).toBeNull()
  })
  it('the context-free reading: every $\'...\' in the text, also where the scan reads literal text', () => {
    expect(ansiCLooseSpans(`echo "a$'b'" '$"c"'`).map((s: { body: string }) => s.body)).toEqual(['b', 'c'])
    // same spans as the scan: two readings; other spans: two more
    expect(ansiCReadings(`rm a$'b'`)).toHaveLength(2)
    expect(ansiCReadings(`echo "a$'b'"`)).toEqual([`echo "a'b'"`, `echo "a'b'"`])
  })
  it('the context-free reading: a $ after an odd number of backslashes starts no span; a $"..." stays as written in its zsh reading', () => {
    expect(ansiCLooseSpans(String.raw`echo "a\$" b "c" \$'d'`)).toEqual([])
    expect(ansiCLooseSpans(String.raw`echo \\$'d'`).map((s: { body: string }) => s.body)).toEqual(['d'])
    // the end of a regex in "..." inside '...': the search pairs its $" with the next quote
    const c = `bash -c 'ls | grep -E "x$" | tr "a" "b"'`
    expect(ansiCSpans(c)).toEqual([])
    expect(ansiCReadings(c)).toEqual([`bash -c 'ls | grep -E "x" | tr "a" "b"'`, c])
  })
  it('the context-free search tries every $ as a start, also inside another span, and overlapping spans go to separate readings', () => {
    expect(ansiCLooseSpans(`echo $'q x$'.json'`).map((s: { body: string }) => s.body)).toEqual(['q x$', '.json'])
    // the scan reads both as literal text (bash 3.2 expands them); the first span would hide the second one's opening
    const c = `rm "\${X:-$'q}" "\${Y:-autonomy-config$'.json'}"`
    expect(ansiCSpans(c)).toEqual([])
    const readings = ansiCReadings(c)
    expect(readings).toHaveLength(4)
    expect(readings.some((r: string) => r.includes("autonomy-config'.json'"))).toBe(true)
  })
  it('a $ after backslashes: one or three keep it a letter, two open a span (bash 3.2 and zsh 5.9 hand on a$b, a\\b, a\\$b)', () => {
    const cases: [string, string[]][] = [[String.raw`printf %s a\$'b'`, []], [String.raw`printf %s a\\$'b'`, ['b']], [String.raw`printf %s a\\\$'b'`, []]]
    for (const [c, bodies] of cases) {
      expect(ansiCSpans(c)!.map((s: { body: string }) => s.body)).toEqual(bodies)
      expect(ansiCLooseSpans(c).map((s: { body: string }) => s.body)).toEqual(bodies)
    }
    expect(ansiCReadings(String.raw`printf %s a\\$'b'`)).toEqual([String.raw`printf %s a\\'b'`, String.raw`printf %s a\\'b'`])
  })
  it('on the text alone, whatever the scan reads: a backtick with a \\$ before a quote, and a backslash-newline after $', () => {
    // a backslash-newline before # joins the line (the # is no comment); the scan does not follow that (GATEBSNEWLINE1212)
    const c = `echo a${B}\n#' ' \`echo x${B}$'${B}x41'y\``
    expect(ansiCSpans(c)).toEqual([])
    expect(ansiCReadings(c)).toBe('undecidable')
    expect(ansiCReadings(`echo x$${B}\n'${B}x41'y`)).toBe('undecidable')
    expect(ansiCReadings(`echo x$${B}\n${B}\n"a"y`)).toBe('undecidable')
    // the body of a heredoc with an unquoted word: the shell removes the backslash first (a quoted word keeps it)
    expect(ansiCReadings(`bash <<EOF\nrm a${B}$'b'\nEOF`)).toBe('undecidable')
    expect(ansiCReadings(`bash <<-EOF\n\trm a${B}$'b'\n\tEOF`)).toBe('undecidable')
    // in "..." the shell removes the backslash too, and a later shell reads a span; the rule does not tell "..." from the
    // top level or from a quoted heredoc word, and denies those as well (the accepted cost)
    for (const c of [`watch "rm a${B}$'b'"`, `bash <<<"rm a${B}$'b'"`, `rm a${B}$${B}'b${B}'`, `watch "rm a${B}$${B}"b${B}""`,
      `bash <<'EOF'\nrm a${B}$'b'\nEOF`, `echo x${B}$'a'`]) expect(ansiCReadings(c)).toBe('undecidable')
    // a \$" ends "...": no span for a later shell outside a backtick or a heredoc
    expect(ansiCReadings(`grep -q "^x $h${B}$" && echo $'b'`)).toHaveLength(2)
  })
  it('heredocBodiesExpanded: the body of a heredoc with an unquoted word as the shell hands it on', () => {
    expect(heredocBodiesExpanded(`bash <<EOF\nrm a${B}$'b'\nEOF`)).toBe(`bash <<EOF\nrm a$'b'\nEOF`)
    expect(heredocBodiesExpanded(`bash <<-EOF\n\trm a${B}$'b'\n\tEOF`)).toBe(`bash <<-EOF\n\trm a$'b'\n\tEOF`)
    expect(heredocBodiesExpanded(`bash <<'EOF'\nrm a${B}$'b'\nEOF`)).toBe(`bash <<'EOF'\nrm a${B}$'b'\nEOF`)
    // only before $ ` \ and a newline
    expect(heredocBodiesExpanded(`cat <<EOF\nx ${B}${B} ${B}\` ${B}" ${B}q\nEOF`)).toBe(`cat <<EOF\nx ${B} \` ${B}" ${B}q\nEOF`)
    expect(heredocBodiesExpanded(`bash <<EOF\nrm a${B}\nb\nEOF`)).toBe(`bash <<EOF\nrm ab\nEOF`)
    // a backslash-newline that ends the body is kept: removed, it would join the body with its end line
    expect(heredocBodiesExpanded(`bash <<EOF\necho a${B}\nEOF`)).toBe(`bash <<EOF\necho a${B}\nEOF`)
    expect(heredocBodiesExpanded(`echo $(cat <<EOF\nx${B}$'y'\nEOF\n)`)).toBe(`echo $(cat <<EOF\nx$'y'\nEOF\n)`)
    expect(heredocBodiesExpanded('git status')).toBe('git status')
  })
  it('more sets of spans than the limit, or more context-free spans: undecidable, not read in part', () => {
    // each $'x$' overlaps the next one: one set per span
    const chain = (n: number) => 'echo ' + "$'x".repeat(n) + "'"
    expect(ansiCSpans(chain(17))).not.toBeNull()
    expect(ansiCReadings(chain(17))).toBe('undecidable')
    expect(ansiCSpans(chain(15))).not.toBeNull()
    expect(ansiCReadings(chain(15))).not.toBe('undecidable')
    expect(ansiCReadings('echo ' + "$'x' ".repeat(257))).toBe('undecidable')
    expect(ansiCReadings('echo ' + "$'x' ".repeat(256))).toHaveLength(2)
  })
  it('the context-free reading finds a span the scan reads as literal text but a shell expands', () => {
    // bash 3.2 expands $'...' in a "${X:-...}" default
    for (const c of [`rm "\${X:-autonomy-config$'.json'}"`]) {
      expect(ansiCSpans(c)).toEqual([])
      const readings = ansiCReadings(c)
      expect(readings).toHaveLength(2)
      for (const r of readings) expect(r).toContain("autonomy-config'.json'")
    }
  })
  it('one reading per shell; $"..." differs between them', () => {
    expect(ansiCReadings(`rm a$'${B}x2e'json b$".x"`)).toEqual([`rm a'.'json b".x"`, `rm a'.'json b'$'".x"`])
  })
  it('a quote in the decoded text stays one word', () => {
    expect(ansiCReadings(`rm $'it${B}'s'`)).toEqual([`rm 'it'${B}''s'`, `rm 'it'${B}''s'`])
  })
  it('a NUL: bash ends the span and the word goes on; zsh ends the argument and drops the rest of the word', () => {
    expect(ansiCReadings(`rm a$'b${B}0c'd e`)).toEqual([`rm a'b'd e`, `rm a'b' e`])
    expect(ansiCReadings(`rm a$'${B}0'b$'c'd'q' e`)).toEqual([`rm a''b'c'd'q' e`, `rm a'' e`])
    expect(ansiCReadings(`IFS= read -r -d $'${B}0' x`)).toEqual([`IFS= read -r -d '' x`, `IFS= read -r -d '' x`])
    // the rest of the word holds a substitution or a double quote: not followed, the gate denies
    expect(ansiCReadings(`rm a$'${B}0'"b" e`)).toBe('undecidable')
  })
  it('each reading hands the decoded text on as ONE word: quote, newline, NUL, and shell syntax stay inside it', () => {
    const bodies = [`it${B}'s`, `a${B}nb`, `${B}x27; rm x; ${B}x27`, `${B}'${B}'`, `a"b`, `a${B}${B}b`, '$(id)', '`id`', '$HOME',
      `a${B}x0ab${B}x27c`, `x${B}x27${B}x0a${B}x27y`, `a${B}x27${B}0b`]
    for (const body of bodies) {
      const readings = ansiCReadings(`rm $'${body}'`)
      ;['bash', 'zsh'].forEach((sh, k) => {
        const words = shellWords(readings[k]).map((w: { value: string }) => w.value)
        expect(words).toEqual(['rm', decodeAnsiC(body, sh).text])
      })
    }
  })
  it('a reading holds no span of its own: one level of reading is enough, and the gate reads a reading only once', () => {
    const cmds = [`rm a$'${B}x2e'b$'c'`, `rm a$"b"$'${B}x27'`, `rm a$'${B}0'b$'c' d$'e${B}0'f`, `echo "$(rm a$'b')" \`rm c$'d'\``,
      `bash -c $'rm a${B}x27b'`, `rm $'${B}x24${B}x27x${B}x27'`, `rm $'${B}x24${B}x22x${B}x22'`]
    for (const c of cmds) {
      const readings = ansiCReadings(c)
      expect(Array.isArray(readings)).toBe(true)
      for (const r of readings) expect(ansiCSpans(r)).toEqual([])
    }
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
  it('a NUL: before it is the file (zsh), and in bash the word goes on after the span', () => {
    expect(denied(`rm ${name}.json$'${B}0'x`)).toBe(true)
    expect(denied(`rm ${name}$'${B}0'.json`)).toBe(true)
    expect(denied(`cp @ROOT@/work/notes.txt ${name}.json$'${B}0'x`)).toBe(true)
    expect(denied(`rm ${name}.json$'${B}xg'`)).toBe(true)
  })
  it('zsh drops the backslash of \\c', () => {
    expect(denied(`rm autonomy-$'${B}c'onfig.json`)).toBe(true)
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
    expect(denied('echo `rm ' + name + "$'.json'`")).toBe(true)
  })
  it('side by side spans spell the name', () => {
    expect(denied(`rm auto$'nomy'$'-config'.json`)).toBe(true)
    expect(denied(`rm auto$'nomy'$"-config".json`)).toBe(true)
  })
  it('code handed to a shell inside code handed to a shell: the inner text is read from its own top level again', () => {
    expect(denied(`bash -c "sh -c ${B}"rm ${name}${B}${B}${B}$'.json'${B}""`)).toBe(true)
  })
  it('a form denied before this change stays denied: the original command is still judged', () => {
    expect(denied(`rm $'${name}.json'`)).toBe(true)
    expect(denied(`echo $'a${B}tb' && rm ${name}.json`)).toBe(true)
    expect(denied(`bash -c $'rm ${name}${B}x2ejson'`)).toBe(true)
  })
  it('Samu\'s four forms: a heredoc tag, an indented end line, a comment after ( and after $(', () => {
    expect(denied(`cat <<${B}EOF\n'\nEOF\nrm ${name}$'.json' # '`)).toBe(true)
    expect(denied(`cat <<'EOF'\n EOF\n'\nEOF\nrm ${name}$'.json' # '`)).toBe(true)
    expect(denied(`(#'\nrm ${name}$'.json' # '\n)`)).toBe(true)
    expect(denied(`echo "$(#'\nrm ${name}$'.json' # '\n)"`)).toBe(true)
  })
  it('a digit heredoc tag and a comment after ): denied', () => {
    expect(denied(`cat <<1\n'\n1\nrm ${name}$'.json' # '`)).toBe(true)
    expect(denied(`(true)#'\nrm ${name}$'.json' # '`)).toBe(true)
  })
  it('a comment at the start of a backtick body, and a backslash before $ inside one: denied', () => {
    expect(denied("echo `#$'`; rm " + name + "$'.json' # '`")).toBe(true)
    expect(denied("echo `#$'`; rm " + name + "$'\\x2ejson' # '`")).toBe(true)
    expect(denied("echo `rm " + name + "\\$'.json'`")).toBe(true)
  })
  it('five forms where the scan loses the shell\'s state, with an escaped $ in a backtick, and a backslash-newline after $: denied', () => {
    const bt = `\`rm ${name}${B}$'.json'\``
    expect(denied(`echo \${x:-<<'T' }\necho ${bt}\nT`)).toBe(true)
    expect(denied(`echo $((1<<"2"))\necho ${bt}\n2`)).toBe(true)
    expect(denied(`echo "$( (echo a) ; echo "x'" )" ${bt} #'`)).toBe(true)
    expect(denied(`echo "$(case a in (a) echo "x'";; esac)" ${bt} #'`)).toBe(true)
    expect(denied(`rm ${name}$${B}\n'.json'`)).toBe(true)
  })
  it('a heredoc with an unquoted word handed to a shell, the name written with \\$\'...\' in its body: denied', () => {
    for (const sh of ['bash', 'sh', 'zsh', 'bash -s']) expect(denied(`${sh} <<EOF\nrm ${name}${B}$'.json'\nEOF`)).toBe(true)
    expect(denied(`bash <<-EOF\n\trm ${name}${B}$'${B}x2ejson'\n\tEOF`)).toBe(true)
    expect(denied(`bash <<EOF\nrm autonomy-con${B}$'${B}x66'ig.json\nEOF`)).toBe(true)
  })
  it('their controls: a quoted word with $\'...\' in the body, and cat <<EOF | bash: denied', () => {
    expect(denied(`bash <<'EOF'\nrm ${name}$'.json'\nEOF`)).toBe(true)
    expect(denied(`cat <<EOF | bash\nrm ${name}${B}$'.json'\nEOF`)).toBe(true)
  })
  it('a form only the body as the shell hands it on catches: a backslash-newline inside the name', () => {
    expect(denied(`bash <<EOF\nrm autonomy-con${B}\nfig.json\nEOF`)).toBe(true)
    // the same with a $'...' elsewhere: the command itself is still judged after its readings
    expect(denied(`echo $'x'; bash <<EOF\nrm autonomy-con${B}\nfig.json\nEOF`)).toBe(true)
  })
  it('a form only the text-alone rule catches: a backslash-newline before # hides a heredoc from the scan', () => {
    expect(denied(`echo a${B}\n#' '; bash <<EOF\nrm ${name}${B}$'.json'\nEOF`)).toBe(true)
    // \$ before a bare " (bash and zsh both run kitalalt.json from it): only this rule sees it
    expect(denied(`echo a${B}\n#' '; bash <<EOF\nrm ${name}${B}$".json"\nEOF`)).toBe(true)
  })
  it('a program that hands its words to a shell later, the name written with \\$\'...\' in "..." or with \\$\\\'...\\\': denied', () => {
    expect(denied(`watch -n1 "rm ${name}${B}$'.json'"`)).toBe(true)
    expect(denied(`tmux new-session -d "rm ${name}${B}$'.json'"`)).toBe(true)
    expect(denied(`source <(echo "rm ${name}${B}$'.json'")`)).toBe(true)
    expect(denied(`watch -n1 rm ${name}${B}$${B}'.json${B}'`)).toBe(true)
  })
  it('a form only the text-alone rule catches: a backslash-newline before # hides a backtick from the scan', () => {
    expect(denied(`echo a${B}\n#' ' \`rm ${name}${B}$'.json'\``)).toBe(true)
    expect(denied(`echo a${B}\n#' ' \`rm ${name}${B}$".json"\``)).toBe(true)
  })
  it('more sets of spans than the limit: denied', () => {
    expect(denied('echo ' + "$'x".repeat(17) + "'", 'work')).toBe(true)
    expect(allowed('echo ' + "$'x".repeat(15) + "'", 'work')).toBe(true)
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
    expect(allowed(`IFS= read -r -d $'${B}0' x < notes.txt`, 'work')).toBe(true)
    expect(allowed(`find . -print0 | while IFS= read -r -d $'${B}0' f; do echo "$f"; done`, 'work')).toBe(true)
    expect(allowed(`echo "cost: $'5'" > out.txt`, 'work')).toBe(true)
    expect(allowed(`grep -n 'autonomy-config$' notes.txt`, 'work')).toBe(true)
    expect(allowed(`cat <<-EOF > x.txt\n\tx $'a'\n\tEOF`, 'work')).toBe(true)
    // the end of a regex before a quote, and an escaped $ before one: the context-free search must not shift the quoting
    expect(allowed(`bash -c 'L=$(ls | grep -E "${B}.ts$" | tr "${B}n" " "); npx vitest run $L 2>&1 | grep -E "Tests |FAIL" | head -5'`, 'work')).toBe(true)
    expect(allowed(`git log -1 | grep -q "^x $h${B}$" && echo "posted $n"`, 'work')).toBe(true)
  })
  it('the quoting as literal text inside a quoted heredoc stays free', () => {
    expect(allowed(`cat > x.txt <<'EOF'\nrm autonomy-config$'.json'\nEOF`, 'work')).toBe(true)
  })
})

// GATEUNDECMSG1213: the undecidable branch keeps its deny, with its own reason and text (it was install-file).
describe('an undecidable quoting: its own reason and text, the same deny', () => {
  const reasons = (command: string, where = 'store') => both(command, where).map((d) => [d.deny, d.reason])
  it.each([
    // a harmless pattern naming no protected file (the replay's class, Samu's measure): denied all the same
    [`grep -n 'x${B}$' notes.txt`, 'work'],
    [`python3 -c "print('a${B}$')"`, 'work'],
    // a protected name behind the same quoting
    [`rm a${B}$'b'`, 'store'],
    [`echo x$${B}\n'${B}x41'y`, 'store'],
    [`rm a$'b`, 'store'],
    ['echo ' + "$'x' ".repeat(257), 'work'],
  ])('%s', (command, where) => {
    expect(reasons(command, where)).toEqual([[true, 'quote-undecidable'], [true, 'quote-undecidable']])
  })
  it('a protected path without such quoting keeps install-file; a decidable $\'...\' to it too', () => {
    expect(reasons('echo x > @ROOT@/store/autonomy-config.json'.replaceAll('@ROOT@', root))).toEqual([[true, 'install-file'], [true, 'install-file']])
    expect(reasons(`echo x > ${root}/store/autonomy$'-'config.json`)).toEqual([[true, 'install-file'], [true, 'install-file']])
  })
  it('the text says what is wrong, that a plain file name is denied too, and the way out', () => {
    expect(QUOTE_UNDECIDABLE_GATE_MSG).toMatch(/GATEUNDECMSG1213/)
    expect(QUOTE_UNDECIDABLE_GATE_MSG).toMatch(/nem tud egyertelmuen felbontani/)
    expect(QUOTE_UNDECIDABLE_GATE_MSG).toMatch(/nem vedett fajlt/)
    expect(QUOTE_UNDECIDABLE_GATE_MSG).toContain('[$]')
    expect(QUOTE_UNDECIDABLE_GATE_MSG).toMatch(/fajlbol/)
    expect(QUOTE_UNDECIDABLE_GATE_MSG).toMatch(/szoveg-alapu fek, NEM OS-hatar/)
    expect(QUOTE_UNDECIDABLE_GATE_MSG).not.toMatch(/[\u2013\u2014]/)
  })
  it('the hook process prints that text, not the install-file one', () => {
    const hook = join(__dirname, '..', '..', 'scripts', 'hooks', 'db-write-gate.mjs')
    const r = spawnSync(process.execPath, [hook], { input: JSON.stringify({ tool_name: 'Bash', cwd: work, tool_input: { command: `grep -n 'x${B}$' notes.txt` } }), encoding: 'utf-8' })
    expect(r.status).toBe(0)
    const out = JSON.parse(r.stdout).hookSpecificOutput
    expect(out.permissionDecision).toBe('deny')
    expect(out.permissionDecisionReason).toBe(QUOTE_UNDECIDABLE_GATE_MSG)
  })
})
