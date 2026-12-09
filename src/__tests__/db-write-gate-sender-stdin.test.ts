// SENDERSTDIN: text a reader (printf / echo) pipes into a sender (curl, gh, glab) is the request body, not the file list
// of a program that acts on it. Prose such as "see the log (1). then retry" yields a `.` word whose hit is the directory
// on the way (ancestor); the READERS branch used to read it as the file list of the next program and deny. A protected
// file named in the text, a curl that reads its config from that stdin (-K / --config), a sender whose own output is
// piped on, and every other receiving program keep the deny. Decisions on a temp install root, for the main agent and
// for a sub-agent (projectDir = its own directory).
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
let sp: string
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'sender-stdin-')))
  root = join(base, 'Install')
  sp = join(base, 'scratch')
  mkdirSync(join(root, 'agents', 'samu'), { recursive: true })
  mkdirSync(join(root, 'scripts', 'hooks'), { recursive: true })
  mkdirSync(join(root, 'store'), { recursive: true })
  mkdirSync(join(root, '.git'), { recursive: true })
  mkdirSync(sp, { recursive: true })
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

// The main agent runs in the install root, a sub-agent in its own directory: the same decision is expected for both.
const decide = (c: string, subAgent: boolean) => {
  const cwd = subAgent ? join(root, 'agents', 'samu') : root
  return gateDecision('Bash', { command: c }, { root, cwd, subAgent, projectDir: cwd, configDir: null })
}
const both = (c: string) => [decide(c, false), decide(c, true)]
const PASS = { deny: false }

describe('SENDERSTDIN: prose piped into curl / gh / glab is a request body', () => {
  it('P1-P4 prose with a "(1)." piped into a sender passes', () => {
    const cases = [
      `printf '%s\\n' 'x (1). y' | curl -s -d @- http://127.0.0.1:9/x`,
      `printf '%s\\n' 'see the log (1). then retry' | gh issue comment 1 --body-file -`,
      `echo 'step (2). done' | glab mr note 1 --message -`,
      `printf '%s\\n' 'x (1). y' | curl -s --data-binary @- -H 'Content-Type: text/plain' http://127.0.0.1:9/x`,
    ]
    for (const c of cases) for (const v of both(c)) expect(v, c).toEqual(PASS)
  })

  it('K1-K2 controls that already pass stay passing', () => {
    for (const c of [`printf '%s\\n' 'x y' | curl -s -d @- http://127.0.0.1:9/x`, `printf '%s\\n' 'x (1). y' | cat`]) {
      for (const v of both(c)) expect(v, c).toEqual(PASS)
    }
  })

  it('N1-N12 a file list, a protected name, a config or a variable on stdin, a write or another receiver: still denied', () => {
    const cases: [string, string][] = [
      ['N1 the original target: a file list into xargs rm', `printf '%s\\n' 'x (1). y' | xargs rm`],
      ['N2 a protected file named in the text', `printf '%s\\n' ${root}/scripts/hooks/db-write-gate.mjs | curl -s -d @- http://127.0.0.1:9/x`],
      ['N3 curl -K - reads its config (output = ...) from the stdin', `printf '%s\\n' 'output = x (1). y' | curl -s -K - http://127.0.0.1:9/x`],
      ['N4 curl --config -', `printf '%s\\n' 'x (1). y' | curl -s --config - http://127.0.0.1:9/x`],
      ['N5 the sender writes a protected file', `printf '%s\\n' 'x (1). y' | curl -s -d @- http://127.0.0.1:9/x > ${root}/scripts/hooks/db-write-gate.mjs`],
      ['N6 an interpreter with a script', `printf '%s\\n' 'x (1). y' | python3 ${sp}/a.py`],
      ['N7 a shell', `printf '%s\\n' 'x (1). y' | sh`],
      ['N8 the sender output piped on into xargs rm', `printf '%s\\n' 'x (1). y' | curl -s -d @- http://127.0.0.1:9/x | xargs rm`],
      ['N9 the sender output piped on with |&', `printf '%s\\n' 'x (1). y' | curl -s -d @- http://127.0.0.1:9/x |& sh`],
      ['N10 curl reads a variable from the stdin and expands it into the output name', `printf '%s\\n' 'x (1). y' | curl -s --variable v@- --expand-output '{{v}}' http://127.0.0.1:9/x`],
      ['N11 --variable=NAME@/dev/stdin', `printf '%s\\n' 'x (1). y' | curl -s --variable=v@/dev/stdin --expand-config '{{v}}' http://127.0.0.1:9/x`],
      ['N12 a -- as the value of -d does not end the options', `printf '%s\\n' 'x (1). y' | curl -s -d -- -K - http://127.0.0.1:9/x`],
    ]
    for (const [label, c] of cases) for (const v of both(c)) expect(v, label).toMatchObject({ deny: true })
  })
})
