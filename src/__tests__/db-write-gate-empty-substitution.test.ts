// GATEOLDGAPS1222: (1) a command substitution can print nothing, so what is left of its word is read as a path of its own,
// the same for `$(...)` and a backtick; (2) a reading program's name that the command itself gives to a function or an
// alias is no reading program. Decisions only (gateDecision): nothing here runs a command.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, unquotedBareGlob } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
let agentDir: string
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'db-gate-empty-')))
  root = join(base, 'Install')
  agentDir = join(root, 'agents', 'samu')
  for (const d of ['.claude', 'store', join('agents', 'samu', '.claude-config'), 'work']) mkdirSync(join(root, d), { recursive: true })
  writeFileSync(join(root, '.claude', 'settings.json'), '{}')
  writeFileSync(join(root, 'store', 'autonomy-config.json'), '{}')
})
afterAll(() => { rmSync(base, { recursive: true, force: true }) })

const denies = (command: string, where: 'store' | 'work' | 'agent' | '.' = 'store') => gateDecision('Bash', { command }, {
  root, subAgent: true, projectDir: agentDir, configDir: join(agentDir, '.claude-config'), cwd: where === 'agent' ? agentDir : join(root, where),
}).deny === true

describe('what a substitution that prints nothing leaves of its word', () => {
  it.each(['.', '..', './', '../store', '*', './*', '?*', '[a-z]*'])('rm -r <substitution>%s: the same answer as without the substitution', (rest) => {
    expect(denies(`rm -r ${rest}`), 'the word alone').toBe(true)
    expect(denies(`rm -r \`true\`${rest}`), 'a backtick').toBe(true)
    expect(denies(`rm -r $(true)${rest}`), '$(...)').toBe(true)
  })

  it.each(['store', '.claude', '.cl*', 'st*', './store', 'agents/samu/.claude-config'])('rm -r <substitution>%s from the root: the same answer too', (rest) => {
    for (const head of ['', '`true`', '$(true)', '"$(true)"', '$(true)$(true)']) expect(denies(`rm -r ${head}${rest}`, '.'), head).toBe(true)
    expect(denies(`rm -r x$(true)${rest}`, '.'), 'another name').toBe(false)
  })

  it.each([
    ['two substitutions', 'rm -r $(true)$(true)*'],
    ['two substitutions and a dot', 'rm -r $(true)$(true).'],
    ['one inside the word', 'rm -r st$(true)ore', '.'],
    ['one inside a word with a glob', 'rm -r st$(true)*', '.'],
    ['one between two dots', 'rm -r .$(true).', 'work'],
    ['one with arguments', 'rm -r $(cat list.txt).'],
    ['one with a group in it', 'rm -r $(echo $(true)).'],
    ['in double quotes', 'rm -r "$(true)".'],
    ['a move', 'mv $(true)* /tmp/x'],
    ['in the agent\'s own folder', 'rm -r $(true)*', 'agent'],
    ['the parent, from a folder beside the protected one', 'rm -r $(true)..', 'work'],
  ] as [string, string, ('work' | 'agent' | '.')?][])('%s', (_why, command, where) => {
    expect(denies(command, where)).toBe(true)
  })

  it.each([
    ['a reader', 'ls $(true)*'],
    ['a reader with a dot', 'ls -la $(true).'],
    ['a name after it', 'rm -r $(true)notes.txt'],
    ['a slash after it: an absolute path when it prints nothing, a made folder otherwise', 'rm -rf $(mktemp -d)/*'],
    ['an absolute head', 'rm -r /srv/cache/$(date +%s)*'],
    ['a named head', 'rm -r notes-$(date +%s)*'],
    ['a sentence\'s end in quotes', 'echo "today is $(date)."'],
    ['a folder that holds nothing protected', 'rm -r $(true)*', 'work'],
    ['a reader of the name', 'ls $(true)store', '.'],
    ['a slash and the name after it', 'rm -rf $(mktemp -d)/store', '.'],
    ['another name', 'rm -r $(true)storey', '.'],
  ] as [string, string, ('work' | 'agent' | '.')?][])('still passes: %s', (_why, command, where) => {
    expect(denies(command, where)).toBe(false)
  })

  it('an absolute head is judged by the folder it names: the one that holds the installation is refused', () => {
    expect(denies(`rm -r ${base}/$(date +%s)*`)).toBe(true)
    expect(denies(`rm -r ${base}/none/$(date +%s)*`), 'a folder beside the installation').toBe(false)
  })

  it('stated limit: a variable is not read as empty', () => {
    expect(denies('rm -r $X.')).toBe(false)
    expect(denies('rm -r $X*')).toBe(false)
  })

  it('the bare glob rule reads the marker of a substitution as nothing', () => {
    expect(unquotedBareGlob('rm -r \u0000s0\u0000*')).toBe(true)
    expect(unquotedBareGlob('rm -r x\u0000s0\u0000*')).toBe(false)
    expect(unquotedBareGlob("rm -r '\u0000s0\u0000*'")).toBe(false)
  })
})

describe('a reading program\'s name given to something else', () => {
  const RUN = "'rm -r *'"
  it.each([
    ['a function', `grep() { bash -c "$1"; }; grep ${RUN}`],
    ['a function, a space before the group', `grep () { bash -c "$1"; }; grep ${RUN}`],
    ['the function keyword', `function grep { bash -c "$1"; }; grep ${RUN}`],
    ['another reader', `cat() { bash -c "$1"; }; cat ${RUN}`],
    ['inside a group', `{ head() { bash -c "$1"; }; head ${RUN}; }`],
    ['zsh\'s table of functions', `functions[grep]='bash -c "$1"'; grep ${RUN}`],
    ['the whole table', `functions=(grep 'bash -c "$1"'); grep ${RUN}`],
    ['an added entry', `functions+=(grep 'bash -c "$1"'); grep ${RUN}`],
    ['an alias', `alias cat='bash -c'\ncat ${RUN}`],
    ['zsh\'s table of aliases', `aliases[cat]='bash -c'\ncat ${RUN}`],
    ['zsh\'s table of global aliases', `galiases[cat]='bash -c'\ncat ${RUN}`],
  ])('%s', (_why, command) => {
    expect(denies(command)).toBe(true)
  })

  it.each([
    ['no redefinition', `grep ${RUN} notes.txt`],
    ['another name\'s function', `show() { date; }; grep ${RUN} notes.txt`],
    ['a longer name', `mygrep() { date; }; grep ${RUN} notes.txt`],
    ['a longer name after the keyword', `function grep2 { date; }; grep ${RUN} notes.txt`],
    ['a longer alias', `alias grepx='date'; grep ${RUN} notes.txt`],
  ])('still passes: %s', (_why, command) => {
    expect(denies(command)).toBe(false)
  })
})
