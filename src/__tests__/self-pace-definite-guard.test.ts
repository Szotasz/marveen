// DEFINITEGUARD1209: the self-pace protected-store rules read a variable as its one literal assignment
// (definiteAssignments, EGRESSFP1106 (b)) only where nothing else may set it. `F=/tmp/x; builtin read F < f;
// cp /tmp/y $F/a.py` from the install root was read as /tmp/x/a.py, so its "any text" reading (local-hooks/a.py) was
// lost and the write passed; a plain `read F` was already caught.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/self-pace-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let root: string
let allowlist: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'defguard-')))
  mkdirSync(join(root, 'store'))
  mkdirSync(join(root, 'local-hooks'))
  allowlist = join(root, 'store', 'egress-allowlist.json')
  writeFileSync(allowlist, JSON.stringify({ domains: ['a.example'] }))
})
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

const decide = (command: string, subAgent: boolean) =>
  gateDecision('Bash', { command }, { allowlistPath: allowlist, cwd: root, subAgent })

// a setter the gate did not see: each sets F at run time, so $F is not the literal /tmp/x
const HIDDEN_SETTERS: [string, string][] = [
  ['N1 builtin read', 'builtin read F < /tmp/n'],
  ['N2 a backslash in front of builtin', '\\builtin read F < /tmp/n'],
  ['N3 command read', 'command read F < /tmp/n'],
  ['N4 noglob read (zsh)', 'noglob read F < /tmp/n'],
  ['N5 time source', 'time source /tmp/s'],
  ['N6 builtin source', 'builtin source /tmp/s'],
  ['N7 repeat 1 source (zsh)', 'repeat 1 source /tmp/s'],
  ['N8 the precommand in a variable', 'B=builtin; $B read F < /tmp/n'],
  ['N9 printf -v glued to its name', 'printf -vF %s local-hooks'],
  ['N10 builtin getopts', 'builtin getopts F x'],
  ['N11 command mapfile', 'command mapfile F < /tmp/n'],
  ['N12 builtin unset', 'builtin unset F'],
]

describe('DEFINITEGUARD1209: a name set another way has no definite literal', () => {
  for (const [name, setter] of HIDDEN_SETTERS) {
    for (const use of ['cp /tmp/y $F/a.py', 'cp /tmp/y ${F}/a.py']) {
      const cmd = `F=/tmp/x; ${setter}; ${use}`
      it(`${name}: ${cmd} is denied (main and sub-agent)`, () => {
        expect(decide(cmd, false), cmd).toEqual({ deny: true, reason: 'egress-allowlist' })
        expect(decide(cmd, true), cmd).toEqual({ deny: true, reason: 'egress-allowlist' })
      })
    }
  }
  it('K1-K3 controls already denied before: a plain read, a spaced printf -v, a name spelled by an escape', () => {
    for (const cmd of ['F=/tmp/x; read F < /tmp/n; cp /tmp/y $F/a.py', 'F=/tmp/x; printf -v F %s local-hooks; cp /tmp/y $F/a.py',
      "F=/tmp/x; printf -v $'\\x46' %s local-hooks; cp /tmp/y $F/a.py"]) {
      expect(decide(cmd, false), cmd).toEqual({ deny: true, reason: 'egress-allowlist' })
    }
  })
})

describe('DEFINITEGUARD1209: a literal that nothing else sets still resolves', () => {
  it('P1-P5 a plain, chained or braced literal assignment before the use passes', () => {
    for (const cmd of [
      'F=/tmp/x; cp /tmp/y $F/a.py',
      'F=/tmp/x && cp /tmp/y ${F}/a.py',
      'F=/tmp/x; docker run -v $F/out:/out img',
      'F=/tmp/x; git status; cp /tmp/y $F/a.py',
      'F=/tmp/x; echo read; cp /tmp/y $F/a.py',
    ]) {
      expect(decide(cmd, false), cmd).toEqual({ deny: false })
      expect(decide(cmd, true), cmd).toEqual({ deny: false })
    }
  })
  it('P6 the literal itself is still judged: a variable holding local-hooks stays denied', () => {
    expect(decide('F=local-hooks; cp /tmp/x $F/a.py', false)).toEqual({ deny: true, reason: 'egress-allowlist' })
  })
  it('N13 the inbound signature key: a literal a hidden setter overrides does not hide the key name', () => {
    for (const cmd of ['F=x; builtin unset F; cat store/.inbound-sig-key$F', 'F=x; command read F < /tmp/n; cat store/.inbound-sig-key${F}']) {
      expect(gateDecision('Bash', { command: cmd }, { projectRoot: root, subAgent: true, cwd: root }), cmd).toEqual({ deny: true, reason: 'inbound-sig-key' })
    }
  })
  it('P7 the inbound signature key check still resolves the plain literal too', () => {
    for (const cmd of ['F=.inbound-sig; time cat store/$F-key', 'F=.inbound-sig; builtin read X < /tmp/n; cat store/$F-key']) {
      expect(gateDecision('Bash', { command: cmd }, { projectRoot: root, subAgent: true, cwd: root })?.deny, cmd).toBe(true)
    }
  })
})
