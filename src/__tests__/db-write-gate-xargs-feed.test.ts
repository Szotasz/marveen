// XARGSFEED: a pipe consumer `xargs CMD` is judged by where its names come from, not by the name of CMD. The names may be
// protected when a stage of its pipe lists the cwd (or a directory) that reaches a protected place, names a protected
// word, or cannot be read: then it stays denied, whatever CMD is. Output the gate cannot bound (a program's output, a
// file's content) is denied only when CMD changes the names it is handed (rm, cp, sed -i, a shell code with a writer or
// a redirect, an interpreter, a git that is no read). Names under unprotected operands pass on to the other rules. A shell
// that reads its code from stdin, a parallel, and an xargs that runs in another directory keep the deny.
// The review lines of the stdin sender round are measured here (all passed on the base): the install root for the main
// agent, and an agent directory for a sub-agent, with and without a `cd` to the root first.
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
  base = realpathSync(mkdtempSync(join(tmpdir(), 'xargs-feed-')))
  root = join(base, 'Install')
  agentDir = join(root, 'agents', 'samu')
  for (const d of [join(agentDir, '.claude'), join(agentDir, '.claude-config'), join(root, '.claude'), join(root, 'scripts', 'hooks'), join(root, 'store'), join(root, '.git'), join(root, 'src')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(agentDir, '.claude', 'settings.json'), '{}')
  writeFileSync(join(root, '.claude', 'settings.json'), '{}')
  // a directory outside the install root (no ancestor of it): its listing as bare names still lands in the cwd
  mkdirSync(join(base, 'elsewhere', 'sub'), { recursive: true })
  writeFileSync(join(base, 'elsewhere', 'a.txt'), 'x')
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

const main = (c: string) => gateDecision('Bash', { command: c }, { root, cwd: root, subAgent: false, projectDir: root, configDir: null })
const sub = (c: string) => gateDecision('Bash', { command: c }, { root, cwd: agentDir, subAgent: true, projectDir: agentDir, configDir: null })
const subCd = (c: string) => gateDecision('Bash', { command: `cd ${root}; ${c}` }, { root, cwd: agentDir, subAgent: true, projectDir: agentDir, configDir: null })
const all = (c: string) => [main(c), sub(c), subCd(c)]
const PASS = { deny: false }

describe('XARGSFEED: read-only pipelines with xargs pass', () => {
  it('R1-R7 the review lines pass from the install root and from an agent directory (R5 in its template-free spelling, see K24b)', () => {
    const cases: [string, string][] = [
      ['R1 program output into a read-only program', `docker volume ls -q | xargs docker volume inspect`],
      ['R2 names under an unprotected directory into sed -n', `grep -rln x src/ | xargs sed -n 1,5p`],
      ['R3 a file of pairs into a script', `xargs -P 8 -n 2 ./sweep.sh < pairs.txt > t1.txt`],
      ['R3b the same with an absolute script path', `xargs -P 8 -n 2 /tmp/sweep.sh < pairs.txt > t1.txt`],
      ['R4 a glob that names no protected path into sh -c echo', `ls a-*.sh | xargs -n1 sh -c 'echo "$0"'`],
      ['R5 program output into a template ps (no shell: the name stays an argument)', `tmux list-panes -t x -F '#{pane_pid}' | head -1 | xargs -I{} ps -p {}`],
      ['R6 xargs grep inside a substitution', `F=$(find /tmp/x -name "*.swift" | xargs grep -l T | head -1); echo "$F"`],
      ['R7 a script run by bash inside a substitution of a piped loop', `for i in $(seq 1 3); do V=$(bash /tmp/x.sh | grep x); echo "$V"; done | tail -3`],
    ]
    for (const [label, c] of cases) for (const v of all(c)) expect(v, label).toEqual(PASS)
  })

  it('C1-C4 the controls keep passing', () => {
    for (const c of [
      `ls | xargs echo`,
      `ls | xargs wc -l`,
      `for i in 1 2; do echo $i; done | tail -3`,
      `cd /tmp && git ls-files -z | xargs -0 grep -l x`,
    ]) for (const v of all(c)) expect(v, c).toEqual(PASS)
  })
})

describe('XARGSFEED: the pipe consumer class stays closed', () => {
  it('K1-K14 names that may be protected (a listing of the root, a protected word): denied whatever xargs runs', () => {
    const cases: [string, string][] = [
      ['K1 ls into rm', `ls | xargs rm`],
      ['K2 grep -rl . into cp {}', `grep -rl x . | xargs -I{} cp {} /tmp/`],
      ['K3 grep -rl . into sh -c rm', `grep -rl x . | xargs -0 sh -c 'rm "$@"' x`],
      ['K4 ls into sh -c rm $0', `ls | xargs -n1 sh -c 'rm "$0"'`],
      ['K5 ls into a template sh -c rm', `ls | xargs -I{} sh -c 'rm {}'`],
      ['K6 ls into cp onto the names', `ls | xargs cp /tmp/evil`],
      ['K8 ls into sed -i', `ls | xargs sed -i s/a/b/`],
      ['K9 ls into a read-only program', `ls | xargs docker volume inspect`],
      ['K11 ls into a script', `ls | xargs ./sweep.sh`],
      ['K12 a recursive grep of the cwd into sed -n', `grep -rl x | xargs sed -n 1p`],
      ['K13 find . into a script', `find . -name '*.json' | xargs ./sweep.sh`],
      ['K14 a protected word printed into a script', `echo store/claudeclaw.db | xargs ./sweep.sh`],
      ['K15 git ls-files in the root into a script', `git ls-files | xargs ./sweep.sh`],
      ['K16 a lister of a directory on the way to a protected file', `find agents -type f | xargs ./sweep.sh`],
    ]
    for (const [label, c] of cases) for (const v of [main(c), subCd(c)]) expect(v, label).toMatchObject({ deny: true })
  })

  it('K17-K19 bare names of a directory elsewhere land in the cwd: denied; a file operand passes', () => {
    const cases: [string, string][] = [
      ['K17 ls of a directory elsewhere', `ls ${base}/elsewhere | xargs ./sweep.sh`],
      ['K18 a glob that matches a directory elsewhere', `ls ${base}/else* | xargs ./sweep.sh`],
      ['K19 find printing bare names of a directory elsewhere', `find ${base}/elsewhere -printf '%f\\n' | xargs ./sweep.sh`],
      ['K42 a negated glob set that matches a directory', `ls ${base}/elsewher[!y] | xargs ./sweep.sh`],
      ['K43 ls -I with a value that reads like -d', `ls -Id ${base}/elsewhere | xargs ./sweep.sh`],
      ['K44 an rg option value that looks like a path', `rg -l x --max-filesize 9.9M | xargs ./sweep.sh`],
      ['K45 a BSD ls -D format', `ls -D %Y.%m | xargs ./sweep.sh`],
      ['K46 a du -I pattern', `du -I x.y | xargs ./sweep.sh`],
      ['K47 a recursive grep of a directory that holds the install root', `grep -rl x ${base} | xargs ./sweep.sh`],
    ]
    for (const [label, c] of cases) for (const v of [main(c), subCd(c)]) expect(v, label).toMatchObject({ deny: true })
    for (const c of [
      `ls ${base}/elsewhere/a.txt | xargs ./sweep.sh`,
      `ls -d ${base}/elsewhere | xargs ./sweep.sh`,
      `find ${base}/elsewhere -name '*.txt' | xargs ./sweep.sh`,
    ]) for (const v of [main(c), subCd(c)]) expect(v, c).toEqual(PASS)
  })

  it('K20-K32 output the gate cannot bound, into a program that changes the names: denied', () => {
    const cases: [string, string][] = [
      ['K20 a file list into rm', `xargs rm < list.txt`],
      ['K21 cat of a file into rm', `cat list.txt | xargs rm`],
      ['K22 program output into rm', `docker volume ls -q | xargs rm`],
      ['K23 a printf with an escape into touch', `printf 'a\\n' | xargs touch`],
      ['K24 program output into a template sh -c rm', `tmux list-panes | xargs -I{} sh -c 'rm {}'`],
      ['K25 program output into sh -c with a redirect', `docker ps -q | xargs -I{} sh -c 'echo {} > f'`],
      ['K26 program output into sh -c with code built at run time', `docker ps -q | xargs sh -c "$CODE"`],
      ['K27 program output into an interpreter', `docker ps -q | xargs python3 -c 'import sys'`],
      ['K28 program output into git rm', `docker ps -q | xargs git rm`],
      ['K29 program output into sed -i', `docker ps -q | xargs sed -i s/a/b/`],
      ['K30 names under src/ rewritten by sed, into rm', `grep -rl x src/ | sed s/a/b/ | xargs rm`],
      ['K31 program output into a parallel', `docker ps -q | parallel docker inspect`],
      ['K32 program output into xargs env -C', `docker ps -q | xargs env -C store rm`],
      ['K24b program output into a template sh -c: the name becomes code (review R5)', `tmux list-panes -t x -F '#{pane_pid}' | head -1 | xargs -I{} sh -c 'ps -p {}'`],
      ['K33 names under src/ into sed -i: xargs splits a name with a blank itself', `grep -rl x src/ | xargs sed -i s/a/b/`],
      ['K34 a here-string xargs unquotes into a protected name', `xargs rm -rf <<< "scr'ipt's"`],
      ['K35 a literal word xargs -d splits into a protected name', `echo scriptsXa | xargs -d X rm -rf`],
      ['K36 the same through a filter', `echo scriptsXa | head | xargs -d X rm -rf`],
      ['K37 a g-prefixed GNU writer', `docker ps -q | xargs grm -rf`],
      ['K38 sort -o', `docker ps -q | xargs sort -o out`],
      ['K39 a command word built at run time in sh -c', `docker ps -q | xargs sh -c '"$0" "$@"'`],
      ['K40 a wrapper the gate does not unwrap', `docker ps -q | xargs arch rm`],
      ['K41 awk', `docker ps -q | xargs awk 1`],
    ]
    for (const [label, c] of cases) for (const v of [main(c), subCd(c)]) expect(v, label).toMatchObject({ deny: true })
  })
})
