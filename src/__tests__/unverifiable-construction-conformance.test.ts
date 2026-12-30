// EMAILGATESUBST1116: a send command built by process substitution, a here-string, a stdin heredoc or xargs is refused
// as unverifiable by every gate that classifies Bash sends. The predicate has two copies (outgoing-copy-gate.py ::
// unverifiable_send_construction for the copy gate and the main agent's approval gate, email-send-gate.mjs ::
// unverifiableSendConstruction for the sub-agent gate); scripts/hooks/unverifiable-construction-cases.json binds them.
// The fixture files of script-run-cases.json are written into a fresh directory and every case runs from it through
// BOTH copies. Nothing is executed: the commands are gate input only.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, unverifiableSendConstruction } from '../../scripts/email-send-gate.mjs'

const ROOT = join(__dirname, '..', '..')
const GATE_PY = join(ROOT, 'scripts', 'hooks', 'outgoing-copy-gate.py')
const FIXTURES = JSON.parse(readFileSync(join(ROOT, 'scripts', 'hooks', 'script-run-cases.json'), 'utf-8')) as {
  files: Record<string, string>; executable: string[]
}
const TABLE = JSON.parse(readFileSync(join(ROOT, 'scripts', 'hooks', 'unverifiable-construction-cases.json'), 'utf-8')) as {
  cases: Array<{ name: string; cmd: string; expected: boolean }>
}

let dir = ''
let py: boolean[] = []
beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'unverifiable-construction-')))
  for (const [rel, body] of Object.entries(FIXTURES.files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), body)
  }
  for (const rel of FIXTURES.executable) chmodSync(join(dir, rel), 0o755)
  const out = execFileSync('python3', ['-c', `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("gate", ${JSON.stringify(GATE_PY)})
g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
inp = json.load(sys.stdin)
print(json.dumps([g.unverifiable_send_construction(c, inp["cwd"]) for c in inp["cmds"]]))
`], { encoding: 'utf-8', input: JSON.stringify({ cmds: TABLE.cases.map((c) => c.cmd), cwd: dir }) })
  py = JSON.parse(out.trim())
})
afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }) })

describe('a send command built by process substitution, a here-string, a stdin heredoc, xargs or parallel, or whose command text a producer pipes or hands to a shell, is refused as unverifiable', () => {
  TABLE.cases.forEach((c, i) => {
    it(`${c.name} -> ${c.expected}`, () => {
      expect(unverifiableSendConstruction(c.cmd, dir), `JS (sub-agent gate) verdict for: ${c.cmd}`).toBe(c.expected)
      expect(py[i], `python (copy gate, approval gate) verdict for: ${c.cmd}`).toBe(c.expected)
    })
  })

  it('the table is non-trivial in both directions', () => {
    expect(TABLE.cases.filter((c) => c.expected).length).toBeGreaterThan(20)
    expect(TABLE.cases.filter((c) => !c.expected).length).toBeGreaterThan(10)
  })

  it('a run of unknown xargs options costs linear time in both copies (the option reading is memoized)', () => {
    const cmd = 'echo x | xargs ' + Array(40).fill('-Z').join(' ') + ' true'
    const t0 = Date.now()
    expect(unverifiableSendConstruction(cmd, dir)).toBe(false)
    expect(Date.now() - t0).toBeLessThan(1000)
    const pyMs = Number(execFileSync('python3', ['-c', `
import importlib.util, sys, time
spec = importlib.util.spec_from_file_location("gate", ${JSON.stringify(GATE_PY)})
g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
t = time.time(); assert g.unverifiable_send_construction(sys.argv[1], sys.argv[2]) is False
print(int((time.time() - t) * 1000))
`, cmd, dir], { encoding: 'utf-8' }).trim())
    expect(pyMs).toBeLessThan(1000)
  })

  it('reading producer texts, groups and substitutions costs linear time in both copies', () => {
    const sized = (n: number) => [
      "echo 'ls' " + '| cat '.repeat(n) + '| bash',
      '('.repeat(n) + 'echo ls' + ')'.repeat(n) + ' | bash',
      'eval $('.repeat(12 * n),
      Array(n).fill('bash -c "$(echo ls)"').join('; '),
      "printf '" + 'x'.repeat(2.5 * n) + "%s\\n' " + 'a '.repeat(1.5 * n) + '| bash',
      'echo $('.repeat(n) + 'printf ls' + ')'.repeat(n) + ' | bash',
      'echo ' + '$(echo a) '.repeat(n) + '| bash',
      'echo$(a)'.repeat(n) + ' | bash',
      Array(n).fill('eval `echo ls`').join('; '),
    ]
    const small = sized(250)
    const large = sized(2000)
    const cmds = [...small, ...small, ...small, ...large]
    const cpuMs: Record<string, (list: string[]) => number[]> = {
      js: (list) => list.map((c) => {
        const t0 = process.cpuUsage()
        unverifiableSendConstruction(c, dir)
        const cpu = process.cpuUsage(t0)
        return (cpu.user + cpu.system) / 1000
      }),
      python: (list) => JSON.parse(execFileSync('python3', ['-c', `
import importlib.util, json, sys, time
spec = importlib.util.spec_from_file_location("gate", ${JSON.stringify(GATE_PY)})
g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
r = []
for c in json.loads(sys.stdin.read()):
    t = time.process_time(); g.unverifiable_send_construction(c, sys.argv[1]); r.append((time.process_time() - t) * 1000)
print(json.dumps(r))
`, dir], { encoding: 'utf-8', input: JSON.stringify(list) }).trim()),
    }
    // The ratio of two sizes, not a ceiling in ms: a loaded machine slows both sizes, and a 5s CPU ceiling went red on it.
    // Eight times the input costs about 8x when the work is linear and 64x when it is quadratic. Load and a cold JIT only
    // add time, so the best run of each command counts: a small one runs three times before the first verdict (one cold
    // run let a quadratic scan pass), a slow verdict is measured again up to twice. Below 25 ms the clock is noise.
    for (const [copy, measure] of Object.entries(cpuMs)) {
      const best = new Map<string, number>()
      let slow: string[] = []
      for (let round = 0; round < 3; round++) {
        measure(cmds).forEach((ms, i) => best.set(cmds[i], Math.min(best.get(cmds[i]) ?? Infinity, ms)))
        slow = small.flatMap((c, i) => {
          const ratio = best.get(large[i])! / Math.max(best.get(c)!, 25)
          return ratio < 20 ? [] : [`${c.slice(0, 24)}: ${ratio.toFixed(1)}x`]
        })
        if (slow.length === 0) break
      }
      expect(slow, `${copy}: eight times the input`).toEqual([])
    }
  })

  it('the sub-agent gate denies such a command with its own reason, before the send checks', () => {
    for (const c of TABLE.cases.filter((x) => x.expected)) {
      expect(gateDecision('Bash', { command: c.cmd }, null, dir), c.cmd).toEqual({ deny: true, kind: 'unverifiable-construction' })
    }
    for (const c of TABLE.cases.filter((x) => !x.expected)) {
      expect(gateDecision('Bash', { command: c.cmd }, null, dir).kind, c.cmd).not.toBe('unverifiable-construction')
    }
  })
})
