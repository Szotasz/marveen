// XARGSREADER: a file list piped into `xargs <reader>` (`xargs grep -l`, `xargs cat`) is read, not acted on: the reader
// opens each file only to read it. The xargs options are skipped (-0, -r, -t; -n, -I, -L, -P, -d, -s, -E with their
// value) to find the program it runs. It counts as a reader only inside the PIPECHAIN rule: every later stage of the pipe
// must read too. `xargs rm`, `xargs sed -i`, `xargs cp`, `xargs sh -c` and `xargs <reader> | xargs rm` keep the deny.
// Decisions on a temp install root, for the main agent (cwd: the install root) and for a sub-agent (its own directory,
// `cd` to the root first).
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
  base = realpathSync(mkdtempSync(join(tmpdir(), 'xargs-reader-')))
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

describe('XARGSREADER: xargs <reader> reads the files it is handed', () => {
  it('P1-P4 a file list into xargs grep / xargs -0 grep / xargs -n 1 grep passes', () => {
    for (const c of [
      `grep -rl -i x --include='*.md' . | xargs grep -l -i y | head`,
      `grep -rl x . | xargs grep -l y | head -5`,
      `grep -rl x . | xargs -0 grep -l y`,
      `grep -rl x . | xargs -n 1 grep -c y | wc -l`,
    ]) for (const v of both(c)) expect(v, c).toEqual(PASS)
  })

  it('N1-N9 xargs with a writer, a runner, a redirect or a writing stage after it: still denied', () => {
    const cases: [string, string][] = [
      ['N1 xargs rm', `grep -rl x . | xargs rm`],
      ['N2 xargs grep, then xargs rm', `grep -rl x . | xargs grep -l y | xargs rm`],
      ['N3 xargs -I{} cp', `grep -rl x . | xargs -I{} cp {} /tmp/`],
      ['N4 xargs sed -i', `grep -rl x . | xargs sed -i s/a/b/`],
      ['N5 xargs -0 sh -c', `grep -rl x . | xargs -0 sh -c 'rm "$@"' x`],
      ['N6 xargs grep onto a protected file', `grep -rl x . | xargs grep -l y > ${root}/scripts/hooks/x.mjs`],
      ['N7 xargs -n 1 rm (an option with a value)', `grep -rl x . | xargs -n 1 rm`],
      ['N8 xargs -I % rm %', `grep -rl x . | xargs -I % rm %`],
      ['N9 xargs grep, tee, xargs rm', `grep -rl x . | xargs grep -l y | tee /tmp/l.txt | xargs rm`],
    ]
    for (const [label, c] of cases) for (const v of both(c)) expect(v, label).toMatchObject({ deny: true })
  })
})
