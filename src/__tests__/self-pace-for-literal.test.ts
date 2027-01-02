// FORLITERAL: a sub-agent's loop over literal values from the install root (`cd <root> && for m in 101 102; do bash
// scripts/x.sh $m; done`, `for t in AA BB; do git log --grep "$t"; done`) was denied by the self-pace gate: the loop
// variable was read as an unresolved expansion (any text, `*`), and from the root `*` can be local-hooks. A `for NAME in
// <literal words>` header gives NAME exactly those values (plain path characters only: no expansion, glob, quote, brace,
// ~ or backslash; at most MAX_ASSIGNMENT_VARIANTS), so each value is judged instead of `*`. NAME set any other way in the
// command (NAME=, read, mapfile, unset, export, eval, source, behind a precommand word, in trap code, as an array
// element or an argument such as print -v NAME), a header with an expansion or a glob, a `for NAME;`
// over the positional parameters, and a use glued to another unresolved expansion (`$m$n`) keep the unresolved reading.
// Every negative is denied by the self-pace gate or by the write gate.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision as selfPaceDecision } from '../../scripts/self-pace-gate.mjs'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
let agentDir: string
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'for-literal-')))
  root = join(base, 'Install')
  agentDir = join(root, 'agents', 'samu')
  for (const d of [join(agentDir, '.claude'), join(root, 'scripts', 'hooks'), join(root, 'store'), join(root, 'local-hooks'), join(root, '.git')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(agentDir, '.claude', 'settings.json'), '{}')
  writeFileSync(join(root, 'store', 'egress-allowlist.json'), '{"domains":[]}')
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

const pace = (c: string) => selfPaceDecision('Bash', { command: c }, { allowlistPath: join(root, 'store', 'egress-allowlist.json'), cwd: agentDir })
const db = (c: string) => gateDecision('Bash', { command: c }, { root, cwd: agentDir, subAgent: true, projectDir: agentDir, configDir: null })

describe('FORLITERAL: a loop over literal values is judged by its values', () => {
  it('P1-P3 the self-pace gate lets the literal loops through', () => {
    for (const c of [
      `cd ${root} && for m in 101 102; do bash ${root}/scripts/x.sh verify $m 2>&1 | head -c 2500; echo; echo ----; done`,
      `cd ${root} && for t in AA BB; do git log -1 --grep "$t"; done`,
      `cd ${root}; for n in 1 2 3; do echo "$n"; done`,
    ]) expect(pace(c).deny, c).toBe(false)
  })
  it('P4 two loops over a few values each pass', () => {
    const c = `cd ${root} && for a in 1 2; do for b in 3 4; do bash ${root}/scripts/x.sh verify $a $b; done; done`
    expect(pace(c).deny, c).toBe(false)
  })
  it('P5 the same use outside quotes takes the loop values, which spell no protected name', () => {
    const c = `cd ${root}; for m in x y; do cp /tmp/k.txt local-\${m}hooks/; done`
    expect(pace(c).deny, c).toBe(false)
  })
  it('N1-N10 a named target, a set variable, a non-literal header or a glued expansion: still denied', () => {
    const cases: [string, string][] = [
      ['N1 the allowlist named in the loop', `for m in 1 2; do echo x > ${root}/store/egress-allowlist.json; done`],
      ['N2 a glob header over the hooks', `for f in ${root}/scripts/hooks/*.py; do echo x >> "$f"; done`],
      ['N3 a value that is local-hooks', `cd ${root}; for m in local-hooks store; do cp /tmp/k.txt $m/; done`],
      ['N4 reassigned in the body', `cd ${root}; for m in a b; do m=local-hooks; cp /tmp/k.txt $m/; done`],
      ['N5 read in the body', `cd ${root}; for m in a b; do read m; cp /tmp/k.txt $m/; done`],
      ['N6 for over the positional parameters', `cd ${root}; for m; do cp /tmp/k.txt $m; done`],
      ['N7 a substitution in the header', `cd ${root}; for m in $(cat /tmp/l); do cp /tmp/k.txt $m; done`],
      ['N8 glued to another expansion', `cd ${root}; for m in a b; do cp /tmp/k.txt $m$n; done`],
      ['N9 a glob in the header', `cd ${root}; for m in local-*; do cp /tmp/k.txt $m; done`],
      ['N10 two headers for the same name', `cd ${root}; for m in a b; do cp /tmp/k.txt $m; done; for m in local-hooks; do cp /tmp/k.txt $m; done`],
    ]
    for (const [label, c] of cases) expect(pace(c).deny || db(c).deny, label).toBe(true)
  })
  it('N3, N5, N8, N10 the self-pace gate denies on its own', () => {
    for (const c of [
      `cd ${root}; for m in local-hooks store; do cp /tmp/k.txt $m/; done`,
      `cd ${root}; for m in a b; do read m; cp /tmp/k.txt $m/; done`,
      `cd ${root}; for m in a b; do cp /tmp/k.txt $m$n; done`,
      `cd ${root}; for m in a b; do cp /tmp/k.txt $m; done; for m in local-hooks; do cp /tmp/k.txt $m; done`,
    ]) expect(pace(c).deny, c).toBe(true)
  })
  it('N11-N24 NAME set behind a precommand word, in quoted code, as an array element, as an argument or by an escape; two loops; a single-quoted use: the self-pace gate denies', () => {
    const cases: [string, string][] = [
      ['N11 trap code', `cd ${root}; for m in a b; do trap 'm=local-hooks' ERR; false; cp /tmp/k.txt $m/; done`],
      ['N12 an array element', `cd ${root}; for m in a b; do m[0]=local-hooks; cp /tmp/k.txt $m/; done`],
      ['N13 print -v (zsh)', `cd ${root}; for m in a b; do print -v m local-hooks; cp /tmp/k.txt $m/; done`],
      ['N14 printf -v glued to the name', `cd ${root}; for m in a b; do printf -vm %s local-hooks; cp /tmp/k.txt $m/; done`],
      ['N15 builtin read', `cd ${root}; for m in a b; do builtin read m < /tmp/n; cp /tmp/k.txt $m/; done`],
      ['N16 the precommand in a variable', `cd ${root}; B=builtin; for m in a b; do $B read m < /tmp/n; cp /tmp/k.txt $m/; done`],
      ['N17 time source', `cd ${root}; for m in a b; do time source /tmp/s; cp /tmp/k.txt $m/; done`],
      ['N18 set -A (zsh)', `cd ${root}; for m in a b; do set -A m local-hooks; cp /tmp/k.txt $m/; done`],
      ['N19 two nested loops meet in every pair', `cd ${root}; for a in x local; do for b in hooks y; do cp /tmp/k.txt $a-$b/; done; done`],
      ['N20 a loop after a loop: the first name keeps its last value', `cd ${root}; for a in x local; do :; done; for b in hooks y; do cp /tmp/k.txt $a-$b/; done`],
      ['N21 a single-quoted use is expanded by the inner shell, where the name is unset', `cd ${root}; for m in a b; do sh -c 'cp /tmp/k.txt \${m}local-hooks/'; done`],
      ['N22 printf -v with the name spelled by an escape', `cd ${root}; for m in a b; do printf -v $'\\x6d' %s local-hooks; cp /tmp/k.txt $m/; done`],
      ['N23 a single-quoted use inside a name, run later by flock -c: only the unset name spells it', `cd ${root}; for m in x y; do flock /tmp/l -c 'cp /tmp/k.txt local-\${m}hooks/'; done`],
      ['N24 the same, run later by watch', `cd ${root}; for m in x y; do watch -n 1 'cp /tmp/k.txt local-\${m}hooks/'; done`],
    ]
    for (const [label, c] of cases) expect(pace(c).deny, label).toBe(true)
  })
})

// A whole word `-NAME` (`head -c` in a loop over `c`, `rm -f` in a loop over `f`) was read as NAME set by an option, so
// the variable lost its literal values and `$c` was any text again: from the root it can be local-hooks.
describe('a flag word spelled like the variable does not set it', () => {
  it('a loop or a definite assignment beside such a flag passes', () => {
    for (const c of [
      `cd ${root}; for c in a b; do echo -n "$c "; bash scripts/marveen-api.sh kanban-move $c in_progress --actor x | head -c 120; echo; done`,
      `cd ${root}; for n in a b; do echo -n "$n "; bash scripts/marveen-api.sh kanban-claim $n x; done`,
      `cd ${root}; for f in a.txt b.txt; do rm -f $f; done`,
      `cd ${root}; for v in a b; do bash scripts/x.sh $v | grep -v done; done`,
      `cd ${root}; c=a; head -c 5 x; bash scripts/marveen-api.sh kanban-move $c in_progress`,
    ]) expect(pace(c).deny, c).toBe(false)
  })
  it('a write to a protected file beside such a flag is still denied', () => {
    const loop = (values: string, body: string) => `cd ${root}; for c in ${values}; do head -c 9 x; ${body}; done`
    for (const c of [
      loop('a', `awk '{print > "store/egress-allowlist.json"}' x`),
      loop('a', 'head -c 9 x | tee store/egress-allowlist.json'),
      loop('a', 'echo x > store/egress-allowlist.json'),
      loop('egress-allowlist', 'echo x > store/$c.json'),
      loop('local-hooks', 'cp /tmp/k.txt $c/'),
      loop('egress', 'cp /tmp/k.txt store/$c-*'),
      loop('a', 'cp /tmp/k.txt store/egress-*'),
    ]) expect(pace(c).deny, c).toBe(true)
  })
  it('a flag-like word that does write the name keeps the any-text reading', () => {
    for (const body of [
      'echo ${x: -c ++}', 'echo ${x: -c --}', '(( --c ))', 'printf -vc %s%s local -hooks', 'printf -v c %s%s local -hooks', 'x=-c',
    ]) {
      const c = `cd ${root}; for c in zz; do ${body}; cp /tmp/k.txt store/$c*; done`
      expect(pace(c).deny, c).toBe(true)
    }
  })
})
