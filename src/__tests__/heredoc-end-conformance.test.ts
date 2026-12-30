// HEREDOCTAG1221: every copy of the heredoc end rule reads scripts/hooks/heredoc-end-cases.json the same way: the
// shell's rule (after << the exact tag, after <<- the tag after leading tabs only). A gate whose end was looser read
// the lines after an indented or blank-trailed tag as text while the shell ran them.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { heredocEndRx as selfPaceEnd } from '../../scripts/self-pace-gate.mjs'
// @ts-expect-error -- plain .mjs hook script, no types
import { heredocEndRx as mailEnd, heredocMatches } from '../../scripts/email-send-gate.mjs'

const ROOT = join(__dirname, '..', '..')
const GATE_PY = join(ROOT, 'scripts', 'hooks', 'outgoing-copy-gate.py')
const CASES = JSON.parse(readFileSync(join(ROOT, 'scripts', 'hooks', 'heredoc-end-cases.json'), 'utf-8')) as {
  end_cases: Array<{ name: string; dash: boolean; tag: string; lines: string[]; end: number | null }>
  match_cases: Array<{ name: string; cmd: string; bodies: string[] }>
}

// The closing line's index for one rule, or null.
function endLine(rx: RegExp, lines: string[]): number | null {
  const m = rx.exec(lines.join('\n'))
  return m ? lines.join('\n').slice(0, m.index).split('\n').length - 1 : null
}
// A match's body: the text between the operator line and the closing line.
const bodyOf = (full: string, intro: string): string => full.slice(intro.length + 1, full.lastIndexOf('\n') + 1)

// One python process for all cases.
const py = JSON.parse(execFileSync('python3', ['-c', `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('g', sys.argv[1]); g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
cases = json.load(sys.stdin)
def end_line(c):
    text = "\\n".join(c["lines"])
    m = g._heredoc_end_rx(c["tag"], c["dash"]).search(text)
    return None if not m else text[:m.start()].count("\\n")
def bodies(c):
    return [m.group(0)[len(m.group(1)) + 1:m.group(0).rfind("\\n") + 1] for m in g._heredoc_matches(c["cmd"])]
print(json.dumps({"ends": [end_line(c) for c in cases["end_cases"]], "bodies": [bodies(c) for c in cases["match_cases"]]}))
`, GATE_PY], { input: JSON.stringify(CASES) }).toString()) as { ends: Array<number | null>; bodies: string[][] }

describe('HEREDOCTAG1221: the heredoc end, the same in every copy', () => {
  CASES.end_cases.forEach((c, i) => {
    it(`${c.name} -> ${c.end}`, () => {
      expect(endLine(selfPaceEnd(c.tag, c.dash), c.lines), 'self-pace-gate.mjs').toBe(c.end)
      expect(endLine(mailEnd(c.tag, c.dash), c.lines), 'email-send-gate.mjs').toBe(c.end)
      expect(py.ends[i], 'outgoing-copy-gate.py').toBe(c.end)
    })
  })
  CASES.match_cases.forEach((c, i) => {
    it(`matches: ${c.name}`, () => {
      expect(heredocMatches(c.cmd).map((m: string[]) => bodyOf(m[0], m[1])), 'email-send-gate.mjs').toEqual(c.bodies)
      expect(py.bodies[i], 'outgoing-copy-gate.py').toEqual(c.bodies)
    })
  })
})
