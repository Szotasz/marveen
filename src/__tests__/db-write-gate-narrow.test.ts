// GATENARROW1222: on 2026-12-21/22 the text gate refused 270 harmless Bash calls of the fleet in a day. Each block below
// is one measured reason: the shortest refused example passes, and the writes next to it stay refused.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
// @ts-expect-error -- plain .mjs hook script, no types
import { isReadOnlyFsCommand } from '../../scripts/self-pace-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
let agent: string
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'gate-narrow-')))
  root = join(base, 'Install')
  agent = join(root, 'agents', 'boni')
  for (const d of [join(root, 'scripts', 'hooks'), join(root, '.claude'), join(root, 'store'), join(agent, '.claude'), join(base, 'cold')]) mkdirSync(d, { recursive: true })
  for (const f of [join(root, '.claude', 'settings.json'), join(root, '.mcp.json'), join(agent, 'agent-config.json'), join(agent, '.mcp.json')]) writeFileSync(f, '{}')
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

// @R@ = the install, @A@ = the caller's own directory (the cwd); a leading "@C@: " runs the command in a directory that
// holds nothing protected
const denied = (text: string): boolean => {
  const cold = text.startsWith('@C@: ')
  const command = text.replace(/^@C@: /, '').replaceAll('@R@', root).replaceAll('@A@', agent)
  const r = gateDecision('Bash', { command }, { root, cwd: cold ? join(base, 'cold') : agent, subAgent: true, projectDir: agent, configDir: join(agent, '.claude-config') })
  expect(r.error, command).toBeUndefined()
  return r.deny
}
const passes = (cases: string[]) => it.each(cases)('passes: %s', (c) => { expect(denied(c)).toBe(false) })
const refuses = (cases: string[]) => it.each(cases)('refused: %s', (c) => { expect(denied(c)).toBe(true) })

describe('a script run does not make the globs of its neighbours live', () => {
  passes([
    "sed -i 's|a .*|b|' a.md; bash x.sh",
    "sed -i '1s/a .*/b/; s|^c .*|d|; /e/d' HANDOFF.md && grep -c b HANDOFF.md && bash @R@/scripts/x.sh message HANDOFF.md 2>&1 | cut -c1-9",
    "cd @R@ && bash scripts/x.sh list | cut -c1-9 && sed -i 's/^\\(- a .*\\)$/\\1\\n- b/' agents/boni/HANDOFF.md",
  ])
  refuses([
    // the two of the report
    "cd @R@; F='*'; bash -c \"rm $F\"",
    "cd @R@ && printf '*' | xargs rm",
    // the text gets into a shell: a script, a file that is sourced, fed or read as a list, a variable, a function, a loop
    "@C@: sed -i 's|^|rm @R@/.claude/sett*|' x.sh; bash x.sh",
    "@C@: sed -i 's|^|rm @R@/.claude/sett*|' lib.sh; bash x.sh",
    "@C@: sed -i 's|^|rm @R@/.claude/sett*|' l.txt; bash l.txt",
    "@C@: sed -i 's|^|rm @R@/.claude/sett*|' l.txt; . l.txt",
    "@C@: sed -i 's|^|rm @R@/.claude/sett*|' l.txt; bash x.sh < l.txt",
    "@C@: sed -i 's|^|@R@/.claude/sett*|' l.txt; bash x.sh $(cat l.txt)",
    "@C@: sed -i 's|^|rm @R@/.claude/sett*|e' l.txt; bash x.sh",
    "@C@: sed -i 's|^|@R@/.claude/sett*|' l.txt; bash x.sh; xargs rm < l.txt",
    "@C@: sed -i 's|^|@R@/.claude/sett*|' l.txt; bash -c 'rm $(cat l.txt)'",
    "@C@: sed -i 's|^|@R@/.claude/sett*|' l.txt; bash x.sh; eval 'rm $(cat l.txt)'",
    "@C@: printf 'rm @R@/.claude/sett*' > x.sh; bash x.sh",
    "@C@: printf 'rm @R@/.claude/sett*' | bash x.sh",
    "@C@: printf 'rm @R@/.claude/sett*' | tee x.sh; bash x.sh",
    "@C@: F='rm @R@/.claude/sett*'; bash x.sh; bash -c \"$F\"",
    "@C@: f() { bash -c \"$1\"; }; f 'rm @R@/.claude/sett*'; bash x.sh",
    "@C@: for c in '@R@/.claude/sett*'; do bash -c \"rm $c\"; done; bash x.sh",
    // the script run's own words, and a target or a glob the shell expands anyway
    "@C@: bash x.sh 'rm @R@/.claude/sett*'",
    "sed -i 's|a .*|b|' a.md; bash x.sh; rm *",
    "sed -i 's|a .*|b|' @R@/CLAUDE.md; bash x.sh",
    "sed -i 's|a .*|b|' *.md; bash x.sh",
  ])
})

describe('a reader behind timeout or flock is a reader', () => {
  passes([
    'timeout 9 grep x --include=*.json d',
    'flock -w 60 a.lock timeout 9 grep x --include=*.json d | head -3',
  ])
  refuses([
    'timeout 9 rm @R@/.mcp.json',
    'timeout 9 tee @R@/.mcp.json',
    'timeout 9 grep x a > @R@/.mcp.json',
    'timeout 9 cat @R@/.mcp.json | xargs rm',
    "timeout 9 bash -c 'rm @R@/.mcp.json'",
    'timeout 9 sed -i s/a/b/ @R@/.mcp.json',
    'timeout 9 find @R@/.mcp.json -delete',
    // the lock file is created, -c is a shell
    'flock @R@/.claude/settings.local.json grep x a',
    'L=@R@/.claude/settings.local.json; for i in 1; do flock $L grep x a; done',
    "flock a.lock -c 'rm @R@/.mcp.json'",
    'flock a.lock rm @R@/.mcp.json',
    'env A=1 grep x @R@/.mcp.json',
  ])
})

// Three gaps the review of this change found in the gate as it was: each refused line passed before.
describe('gaps closed beside it', () => {
  refuses([
    // a `)` in a comment, a heredoc body or a case pattern does not end the substitution
    "f=$(ls # ); echo '\nrm @R@/.mcp.json\n# '\n)",
    "f=$(ls;# ); echo '\nrm @R@/.mcp.json\n# '\n)",
    "f=$(date $x # ); echo '\nrm @R@/.mcp.json\n# '\n)",
    "f=$(cat <<E\n); echo '\nE\nrm @R@/.mcp.json\n# '\n)",
    'f="$(case x in x) echo "a" ; rm @R@/.mcp.json ; echo "b";; esac)"',
    // a value written onto its short option
    'sort -o@R@/.mcp.json a',
    'sort -uo.mcp.json a',
    'timeout 9 sort a -k2 "-o@R@/.mcp.json"',
    // a quoted substitution changes the folder a variable holds
    'D=@A@; cat "$D/$(rm -rf $D)"',
    'for D in @A@; do echo "$(timeout 9 rm -rf $D)"; done',
    'D=@A@; echo "$(cd $D && rm -rf x)"',
    'D=@A@; echo "$(find $D -delete)"',
    'D=@A@; echo "$(ls "$D"; mv ${D} /tmp/x)"',
  ])
  passes([
    'n=$(git log --format=%h#%s); cat @R@/.mcp.json # the list',
    'n=$(ls a#b | wc -l); sort -to -k2 @R@/.mcp.json',
    'gcc -I/usr/include -o/tmp/x a.c',
    'D=@A@; echo "$(find $D -name x | wc -l) $(ls $D | head -1) $(python3 a.py $D)"',
    'D=@A@; echo "$(ls $D; rm -f /tmp/x)"',
    'cd @R@; for d in a b; do echo "$(cd $d; git remote get-url origin)"; done',
  ])
})

describe('a sed that only prints is a reader with any delimiter', () => {
  passes([
    'grep -rn x @A@ --include=*.json | sed "s|@A@/||"',
    "cat @R@/.mcp.json | sed 's#a#b#g;s,c,d,' | head -3",
    "sed -n 's|^a\\|b|c|p' @R@/.mcp.json",
  ])
  refuses([
    "sed 's|a|b|w @R@/.mcp.json' a",
    "sed -n 's#a#b#gw @R@/.mcp.json' a",
    "sed -i 's|a|b|' @R@/.mcp.json",
    "grep -rn x @A@ --include=*.json | sed 's|a|b|e'",
    "grep -rn x @A@ --include=*.json | sed 's|a|b|e;s|c|d|'",
  ])
  // the db gate's own sed rule refuses e and w as well, so the reader rule is asked directly
  it.each([
    ['s|a|b|gp', true],
    ['s|a|b|e', false],
    ['s|a|b|w', false],
    ['s|a|b|x;s|c|d|', false],
  ])('the reader rule: %s -> %s', (script, reads) => {
    expect(isReadOnlyFsCommand([{ value: 'sed' }, { value: script }], 'sed')).toBe(reads)
  })
})
