// Card 24c66372: several second readings reach the same text in every order of them, and a decision judges each
// distinct text once. The counts are of decisions, not of time.
import { it, expect } from 'vitest'
// @ts-expect-error -- plain .mjs without types
import { altReadings, everyReading } from '../../scripts/self-pace-gate.mjs'
// @ts-expect-error -- plain .mjs without types
import { gateDecision as mxdGate } from '../../scripts/hooks/mxd-path-gate.mjs'
// @ts-expect-error -- plain .mjs without types
import { decide as downloadDecide } from '../../scripts/hooks/download-exec-gate.mjs'

const CONT = '\\\n'
// four second readings apply: both backslash-newline ones, `>&-x` and coproc
const FOUR = `echo 'a${CONT}b' >&-x; coproc cat\necho hi # n ${CONT}echo z`

// what a gate that calls itself on every reading judges, in the order it judges
const recursion = (t: string, out: string[] = []): string[] => {
  for (const r of altReadings(t)) { recursion(r, out); out.push(r) }
  return out
}

it('everyReading gives each text of the recursion once, in the order it was first judged', () => {
  const all = recursion(FOUR)
  expect([...everyReading(FOUR)]).toEqual([...new Set(all)])
  // the command itself is judged once more, after its readings
  expect([all.length + 1, new Set(all).size + 1]).toEqual([46, 16])
})

it('the mxd gate judges each distinct text once', () => {
  let judged = 0
  const opts = { cwd: '/tmp', get runDirs() { judged++; return ['/nonexistent-run-dir'] } }
  expect(mxdGate('Bash', { command: FOUR }, opts).deny).toBe(false)
  expect(judged).toBe(16)
})

it('the download gate judges each distinct text once', () => {
  const passes: string[] = []
  const allowed = { owners: new Set<string>(), npm: new Set<string>(), pip: new Set<string>() }
  // three readings apply: the no-break space, `>&-x` and coproc
  const verdict = downloadDecide('ls >&-x; coproc cat; echo a\u00a0b', '/tmp', { allowed, ledger: [], passes })
  expect(verdict.allow).toBe(true)
  expect(passes.length).toBe(8)
})
