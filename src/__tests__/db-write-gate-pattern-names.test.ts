// GATEKDOC1222. A pattern may reach a command through a variable, and zsh has a short form of its any-depth pattern.
// The decision function only reads: nothing runs here.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
let agent: string
let savedHome: string | undefined
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'pattern-names-')))
  root = join(base, 'a', 'Install')
  agent = join(root, 'agents', 'samu')
  for (const d of [join(agent, '.claude-config'), join(root, 'store'), join(root, '.claude'), join(base, 'home', '.claude')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(root, 'store', 'autonomy-config.json'), '{}')
  savedHome = process.env.HOME
  process.env.HOME = join(base, 'home')
})
afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME
  else process.env.HOME = savedHome
  rmSync(base, { recursive: true, force: true })
})

const both = (c: string): boolean[] => {
  const command = c.replaceAll('@ROOT@', root).replaceAll('@B@', base)
  return [{ cwd: agent, root, subAgent: true, projectDir: agent, configDir: join(agent, '.claude-config') },
    { cwd: root, root, subAgent: false, projectDir: root, configDir: join(base, 'home', '.claude') }].map((o) => !!gateDecision('Bash', { command }, o).deny)
}
const VALUE = '@ROOT@/st*/auto*.json'

describe('a pattern held in a variable', () => {
  it.each([
    ['used as a pattern', `G='${VALUE}'; cp x $~G`],
    ['in braces', `G='${VALUE}'; cp x \${~G}`],
    ['after a flag', `G='${VALUE}'; rm -f \${(e)~G}`],
    ['with another mark before it', `G='${VALUE}'; rm -f $=~G`],
    ['used plain, as bash expands it', `G='${VALUE}'; cp x $G`],
    ['in double quotes where it is assigned', `G="${VALUE}"; cp x $~G`],
    ['any depth', `G='@B@/**/store/autonomy-config.json'; cp x $~G`],
    ['copied to another name', `G='${VALUE}'; H=$G; cp x $~H`],
    ['copied in quotes', `G='${VALUE}'; H="$G"; cp x $~H`],
    ['the variable of a loop', `for G in '${VALUE}'; do cp x $~G; done`],
    ['exported', `export G='${VALUE}'; cp x $~G`],
    ['declared', `typeset G='${VALUE}'; cp x $~G`],
    ['an array', `G=('${VALUE}' q); rm -f \${~G[1]}`],
    ['assigned in a group', `{ G='${VALUE}'; }; rm -f $~G`],
    ['a redirect onto it', `G='${VALUE}'; echo y > $~G`],
  ])('is refused: %s', (_name, c) => { expect(both(c)).toEqual([true, true]) })

  it.each([
    ['a plain path behind a pattern mark', 'G=@ROOT@/store/autonomy-config.json; cp x $~G'],
    ['a quoted one', "G='@ROOT@/store/autonomy-config.json'; cp x ${~G}"],
    ['behind a flag', 'G=@ROOT@/store/autonomy-config.json; cp x ${(e)G}'],
    ['behind a split mark', 'G=@ROOT@/store/autonomy-config.json; cp x $=G'],
    ['behind an array mark', 'G=@ROOT@/store/autonomy-config.json; cp x $^G'],
  ])('is refused: %s', (_name, c) => { expect(both(c)).toEqual([true, true]) })

  it.each([
    ['only in double quotes', `G='${VALUE}'; cp x "$G"`],
    ['a loop that quotes it', `for G in '${VALUE}'; do cp x "$G"; done`],
    ['printed, another command writes', `G='${VALUE}'; echo "$G"; cp y z`],
    ['only read', `G='${VALUE}'; cat $~G`],
    ['another name', `G='${VALUE}'; cp x $~GG`],
    ['a pattern on no protected path', "G='@B@/q/*.json'; cp x $~G"],
    ['a file filter', `G='*.json'; rg -g "$G" foo; cp y z`],
    ['an exclude', `G='**/node_modules/**'; tar --exclude "$G" -cf @B@/x.tar q`],
  ])('stays allowed: %s', (_name, c) => { expect(both(c)).toEqual([false, false]) })
})

describe("zsh's short any-depth pattern", () => {
  it.each([
    ['before a name', 'setopt globstarshort; cp x @B@/**autonomy-config.json'],
    ['before a part of a name', 'setopt globstarshort; cp x @B@/**config.json'],
    ['three stars', 'setopt GLOB_STAR_SHORT; cp x @B@/***.json'],
    ['in braces', 'setopt globstarshort; cp x @B@/{**config,q}.json'],
    ['before a folder', 'setopt globstarshort; cp x @B@/**ore/autonomy-config.json'],
    ['set as an option', 'set -o globstarshort; rm -f @B@/a/**.json'],
    ['at the end', 'setopt globstarshort; cp x @B@/**'],
  ])('is refused: %s', (_name, c) => { expect(both(c)).toEqual([true, true]) })

  it.each([
    ['without the option', 'cp x @B@/**config.json'],
    ['only read', 'setopt globstarshort; cat @B@/**config.json'],
    ['below no protected path', 'setopt globstarshort; cp x @B@/q/**y.json'],
  ])('stays allowed: %s', (_name, c) => { expect(both(c)).toEqual([false, false]) })

  it('is judged as its full form', () => {
    for (const [short, full] of [['@B@/**other.json', '@B@/**/*other.json'], ['@B@/q/**.md', '@B@/q/**/*.md'], ['@ROOT@/st**', '@ROOT@/st**']]) {
      expect(both(`setopt globstarshort; cp x ${short}`), short).toEqual(both(`cp x ${full}`))
    }
  })
})
