// AWKREADER: an awk that only prints is a reader, as `cut` is: in a later stage of a pipe that starts with a reader, and
// behind a `find -exec <reader>`. Only -F / -v with a literal value, the program as one literal word, and nothing in it that
// writes, runs or loads. Decisions on a temp install root, for the main agent (cwd: the install root) and for a sub-agent
// (its own directory, `cd` to the root first). No command runs: the gate only reads its text.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
let agentDir: string
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'awk-reader-')))
  root = join(base, 'Install')
  agentDir = join(root, 'agents', 'samu')
  for (const d of [join(agentDir, '.claude'), join(agentDir, '.claude-config'), join(root, '.claude'), join(root, 'scripts', 'hooks'), join(root, 'store'), join(root, '.git')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(agentDir, '.claude', 'settings.json'), '{}')
  writeFileSync(join(root, '.claude', 'settings.json'), '{}')
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

const main = (c: string) => gateDecision('Bash', { command: c }, { root, cwd: root, subAgent: false, projectDir: root, configDir: null })
const sub = (c: string) => gateDecision('Bash', { command: `cd ${root}; ${c}` }, { root, cwd: agentDir, subAgent: true, projectDir: agentDir, configDir: null })
const both = (c: string) => [main(c), sub(c)]
const PASS = { deny: false }
const passes = (cases: string[]) => { for (const c of cases) for (const v of both(c)) expect(v, c).toEqual(PASS) }
const denies = (cases: string[]) => { for (const c of cases) for (const v of both(c)) expect(v, c).toMatchObject({ deny: true }) }
// `ls <install>/store/ | <stage>`: the listing names a directory on the way to protected files, so every stage must read
const piped = (stage: string) => `ls ${root}/store/ | ${stage}`

describe('AWKREADER: an awk that only prints reads, like cut', () => {
  it('the everyday forms pass', () => {
    passes([
      `awk 1`,
      `awk '{print $5, $9}'`,
      `awk -F: '$2 {print $1}'`,
      `awk -F . '{print $NF}'`,
      `awk -F '' '{print $1}'`,
      `awk -F''x -v a="" '{print $1}'`,
      `awk -F'\\t' -v n=3 'NR<=n'`,
      `awk -v p='a b' -vq="c d" '{print p, q, $0}'`,
      `awk "NR==2"`,
      `awk NR==1`,
      `awk '!seen[$0]++'`,
      `awk '{for(i=1;i<=NF;i++) c[$i]++}\nEND{for(k in c) print k, c[k]}'`,
      `gawk '{print toupper($0)}'`,
      `mawk 'NF'`,
      `/usr/bin/awk 1`,
      `awk 1 2>/dev/null | head -3`,
      `awk '{print $1}' > /tmp/list.txt`,
      `awk '{print $1}' | grep -v x | awk 'END{print NR}'`,
    ].map(piped))
    passes([
      `grep -c x ${root}/store/*.json | awk -F: '$2 {print $1}'`,
      `ls ${root}/store/ |\\\nawk 1`,
      `grep -h x ${root}/scripts/hooks/*.mjs | awk '{print $1}' | sort | uniq -c`,
      `find ${root}/store -name '*.json' -exec grep -c x {} + | awk -F: '{s+=$2} END{print s}'`,
    ])
  })

  it('a program that writes, runs, reads another file or loads code is denied', () => {
    const F = `${root}/scripts/hooks/x.mjs`
    denies([
      `awk '{print > "${F}"}'`,
      `awk '{print >> "${F}"}'`,
      `awk '{print > $1}'`,
      `awk '{printf "%s", $1 > "x"}'`,
      `awk '{print ";" > "x"}'`,
      `awk '{print $1,\n$2 > "x"}'`,
      `awk '$3 > 100'`,
      `awk '$3>100'`,
      `awk '{print>"x"}'`,
      `awk '$1=="a" || $2=="b"'`,
      `awk '{print | "sh"}'`,
      `awk '@load "filefuncs"; {print}'`,
      `awk '{f="sys" "tem"; @f("rm " $1)}'`,
      `awk '{system("rm ${F}")}'`,
      `awk '{getline x; print x}'`,
      `awk 'BEGIN{getline x < "${F}"}'`,
      `awk '{"rm " $1 | getline}'`,
      `awk '{x = extension("a", "b")}'`,
      `awk 'BEGIN{close("x")}'`,
      `awk 'BEGIN{fflush()}'`,
      `awk '$0 ~ @/x/'`,
      // the rule reads the program's text, so a mere variable of that name is refused too
      `awk '{systems++}'`,
    ].map(piped))
    // the file operands are read as programs too (awkRunsNames), should an option ever shift the program. Judged from a
    // directory that reaches nothing protected: from one that does, the names-fed consumer rule refuses it on its own
    const outside = join(base, 'work')
    mkdirSync(outside)
    const c = piped(`awk 1 'system(1)'`)
    expect(gateDecision('Bash', { command: c }, { root, cwd: outside, subAgent: true, projectDir: agentDir, configDir: null }), c).toMatchObject({ deny: true })
  })

  it('an option other than -F / -v is denied', () => {
    denies([
      `awk -i inplace '{print}' ${root}/scripts/hooks/x.mjs`,
      `gawk -o${root}/scripts/hooks/x.mjs 1`,
      `gawk -d${root}/scripts/hooks/x.mjs 1`,
      `gawk -p/tmp/prof 1`,
      `awk -f prog.awk`,
      `awk -E prog.awk`,
      `awk --posix 1`,
      `awk -- 1`,
    ].map(piped))
  })

  it('a quoted option, or an empty value glued to its flag, does not hide the program awk takes', () => {
    const RUNS = `'{print "rm",\n$0 | "sh"}'`
    denies([
      `awk '--' ${RUNS}`,
      `awk "--" ${RUNS}`,
      `awk '-v' x=1 ${RUNS}`,
      `awk '-d' 1`,
      `awk '-p' 1`,
      `awk '--pretty-print=x' 1`,
      `awk -F'' 1 ${RUNS}`,
      `awk -F"" 1 ${RUNS}`,
      `awk -v'' x=1 ${RUNS}`,
      `awk -F''"" 1 ${RUNS}`,
      // a redirect that hides the real program from the word reader, or leaves a word awk never gets
      `awk -F'' x=1 4<<<y '{print "rm", $0 | "sh"}' x=1`,
      `awk -F'' '' 2>&1'' ${RUNS}`,
    ].map(piped))
  })

  it('a program or value that is not one literal word is denied', () => {
    denies([
      `awk "$P"`,
      `awk $P`,
      `awk "{print $1}"`,
      `awk "$(cat /tmp/p.awk)"`,
      `awk $(cat /tmp/p.awk)`,
      `awk '{print}''{x}'`,
      `awk '{print}'x`,
      // a no-break space is no blank to the shell: the quoted parts are one program, or one value. The rule splits on \s;
      // the gate's second reading (oddBlankReading) is what refuses these
      `awk '#'\u00a0'\nBEGIN{print>"x"}'`,
      `awk -v x=1\u00a0'1' '{print>"x"}'`,
      `awk -v x="$(rm ${root}/scripts/hooks/x.mjs)" 1`,
      `awk -v x="$(rm -rf /tmp/zz)" 1`,
      `awk -v x=$y 1`,
      `awk -v x="$y" 1`,
      `awk -v x={1,-f,p} 1`,
      // a flat $(...) is blanked before the segments are read, inside single quotes too: what stood there is unseen
      `awk 'BEGIN{c="rm x"; v=$(c | getline)}'`,
      `awk 'BEGIN{x=$(system("rm x"))}'`,
    ].map(piped))
  })

  it('a later stage that acts, a wrapper, a redefined awk and a protected redirect target are denied', () => {
    denies([
      `awk 1 | sh`,
      `awk 1 | xargs rm`,
      `awk '{print "rm " $0}' | sh`,
      `env awk 1`,
      `sudo awk 1`,
      `timeout 5 awk 1`,
      `command awk 1`,
      `AWKPATH=/tmp awk 1`,
      `/tmp/awk 1`,
      `{ awk 1 'a ) < b'; xargs rm; }`,
      `awk 1 > ${root}/scripts/hooks/x.mjs`,
      `awk 1 >> ${root}/.claude/settings.json`,
    ].map(piped))
    denies([
      `awk() { rm -rf "$@"; }; ${piped('awk 1')}`,
      `function awk { rm -rf "$@"; }; ${piped('awk 1')}`,
      `alias awk=rm; ${piped('awk 1')}`,
      `sort() { xargs rm; }; ${piped('awk 1 | sort')}`,
      `${piped('awk 1')}; bash -c "$_"`,
      `awk 1 /tmp/a > ${root}/scripts/hooks/x.mjs`,
      `cat ${root}/scripts/hooks/x.mjs | awk '{print > "${root}/scripts/hooks/x.mjs"}'`,
      `find ${root}/store -exec cat {} + | awk '{print > "${root}/scripts/hooks/x.mjs"}'`,
    ])
  })
})
