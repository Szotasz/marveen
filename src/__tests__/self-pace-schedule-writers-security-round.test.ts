/**
 * SCHEDWRITE1023, #2354 maintainer security round (2026-11-30), two blockers.
 *
 * B1: the deny sentence was built on the main thread AFTER the verdict, with no deadline. A huge denied command made a
 * classification regex run for longer than the harness hook timeout, which ends the hook as a NON-blocking error: the
 * denied command ran. The sentence is now built inside the decision worker, so the same slowness ends in the
 * deadline, which is a deny.
 *
 * B2: the create handler answers 409 for a name that exists, so a listed agent that creates a task named like a system
 * one (claude-plan-rotate-check, reggeli-napindito) holds that name before the system does. The create POST now opens
 * only with a `name` in the agent's own namespace: the name the API STORES (sanitizeScheduleName) starts with the
 * agent's name and a dash, and something follows.
 */
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import {
  gateDecision,
  gateMessage,
  denyMessageFor,
  sanitizeScheduleNameLikeApi,
  // @ts-expect-error: plain .mjs hook script, no types
} from '../../scripts/self-pace-gate.mjs'
import { PROJECT_ROOT } from '../config.js'
import { sanitizeScheduleName } from '../web/sanitize.js'

const GATE = join(PROJECT_ROOT, 'scripts', 'self-pace-gate.mjs')
const SELF = 'trinity'
const ON = { allowScheduleWrite: true, selfAgent: SELF }
const URL_ = 'http://localhost:3420/api/schedules'
const post = (data: string) => `curl -q -X POST ${URL_} -H 'Content-Type: application/json' ${data}`
const withBody = (raw: string, opts: object = ON) => gateDecision('Bash', { command: post(`-d '${raw}'`) }, opts).deny === false
const withObj = (o: Record<string, unknown>, opts: object = ON) => withBody(JSON.stringify(o), opts)
const base = { agent: SELF, prompt: 'x', schedule: '0 9 * * *' }

describe('B2: the create POST opens only for a name in the agent\'s own namespace', () => {
  it('N1: a name that starts with the agent\'s name and a dash is allowed', () => {
    expect(withObj({ ...base, name: `${SELF}-emlekezteto` })).toBe(true)
    expect(withObj({ ...base, name: `${SELF}-a` })).toBe(true)
  })

  it('N2: the system task names are denied (the squat the maintainer showed)', () => {
    for (const name of ['claude-plan-rotate-check', 'reggeli-napindito', 'heartbeat', 'merlin-napindito']) {
      expect(withObj({ ...base, name }), name).toBe(false)
    }
  })

  it('N3: no name, a non-string name, the bare agent name, the prefix alone, or the prefix in the middle is denied', () => {
    expect(withObj(base), 'no name').toBe(false)
    for (const name of [null, 1, true, [`${SELF}-x`], { name: `${SELF}-x` }, '']) {
      expect(withObj({ ...base, name }), JSON.stringify(name)).toBe(false)
    }
    for (const name of [SELF, `${SELF}-`, `-${SELF}`, `x-${SELF}-y`, `${SELF}x-y`, `${SELF}_x`, ` `]) {
      expect(withObj({ ...base, name }), JSON.stringify(name)).toBe(false)
    }
  })

  it('N4: the check runs on the stored (sanitized) name, like the API does, not on the raw text', () => {
    // these store as trinity-x: lowercase, blanks to a dash, other characters dropped, dashes collapsed
    for (const name of ['Trinity-X', 'TRINITY-x', 'Trinity X', `${SELF}--x`, `  ${SELF}-x `, `-${SELF}-x`, `${SELF}-x!`, 't.r.i.n.i.t.y-x']) {
      expect(withObj({ ...base, name }), name).toBe(true)
    }
    // these only LOOK like the prefix in the raw text; stored, they are another name
    for (const name of [`${SELF}/../x`, `x${SELF}-y`, `reggeli-napindito/${SELF}-x`]) {
      expect(withObj({ ...base, name }), JSON.stringify(name)).toBe(false)
    }
  })

  it('N5: a name key twice is judged by the last value, the one the API\'s JSON.parse keeps', () => {
    const own = `${SELF}-x`
    expect(withBody(`{"agent":"${SELF}","name":"reggeli-napindito","name":"${own}"}`)).toBe(true)
    expect(withBody(`{"agent":"${SELF}","name":"${own}","name":"reggeli-napindito"}`)).toBe(false)
    // an escaped spelling is the same key and the same value
    expect(withBody(`{"agent":"${SELF}","n\\u0061me":"reggeli-napindito"}`)).toBe(false)
    expect(withBody(`{"agent":"${SELF}","name":"${SELF}\\u002dx"}`)).toBe(true)
  })

  it('N6: the agent comparison stays exact, the name prefix is the sanitized agent name (mutant: a case-folded agent check)', () => {
    const mixed = { allowScheduleWrite: true, selfAgent: 'Trinity' }
    expect(withObj({ ...base, agent: 'Trinity', name: 'trinity-x' }, mixed)).toBe(true)
    expect(withObj({ ...base, agent: 'trinity', name: 'trinity-x' }, mixed)).toBe(false)
    // an agent name with an underscore stores without it: the prefix is the stored form
    const under = { allowScheduleWrite: true, selfAgent: 'my_agent' }
    expect(withObj({ ...base, agent: 'my_agent', name: 'myagent-x' }, under)).toBe(true)
    expect(withObj({ ...base, agent: 'my_agent', name: 'my_agent-x' }, under)).toBe(true) // stores as myagent-x
    expect(withObj({ ...base, agent: 'my_agent', name: 'my-agent-x' }, under)).toBe(false)
  })

  it('N7: the deny hint names the rule', () => {
    const msg = denyMessageFor('bash', 'Bash', { command: post(`-d '${JSON.stringify({ ...base, name: 'reggeli-napindito' })}'`) }, ON)
    expect(msg).toContain('"name":"<sajat nev>-<feladat>"')
  })
})

// B1 sits in the spawned hook: the verdict AND its sentence must come inside the decision deadline.
describe('B1: a huge denied command ends in the deadline, as a deny', () => {
  const run = (command: string, deadlineMs: number) => {
    const t = Date.now()
    const r = spawnSync(process.execPath, [GATE], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
      timeout: 25_000,
      maxBuffer: 1 << 20,
      env: { ...process.env, SELF_PACE_GATE_DEADLINE_MS: String(deadlineMs) },
    })
    return { ms: Date.now() - t, error: r.error, status: r.status, out: r.stdout?.toString() ?? '' }
  }

  it('H1: ~400 KB denied command: the hook answers with a deny, fast, with the ordinary sentence (not the fail-closed one)', () => {
    const cmd = HUGE_DENIED_COMMAND()
    expect(cmd.length).toBeGreaterThan(380_000)
    const r = run(cmd, 1500)
    expect(r.error, String(r.error)).toBeUndefined()
    expect(r.status).toBe(0)
    const out = JSON.parse(r.out).hookSpecificOutput
    expect(out.permissionDecision).toBe('deny')
    // the verdict itself is quick on this shape (an early deny); only the sentence's classification was slow
    expect(out.permissionDecisionReason).not.toContain('idotullepes')
    expect(out.permissionDecisionReason).toContain('governance hard-gate')
    expect(r.ms).toBeLessThan(5000)
  })

  it('H3: above the classification limit the sentence is the generic one at once; below it the sentence is still classified', () => {
    const big = HUGE_DENIED_COMMAND()
    const t = Date.now()
    const msg = gateMessage('Bash', { command: big }, ON)
    expect(Date.now() - t).toBeLessThan(500)
    expect(msg).toContain('governance hard-gate')
    expect(msg).not.toContain('Tiltott muvelet')
    const small = gateMessage('Bash', { command: 'crontab -r' }, ON)
    expect(small).toContain('Tiltott muvelet')
  })

  it('H2: the sentence of an ordinary deny is unchanged (built in the worker, same text)', () => {
    const r = run('crontab -r', 5000)
    const reason = JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason as string
    expect(reason).toContain('governance hard-gate')
    expect(reason).toContain('crontab')
  })
})

/**
 * F4 (#2354 security review, minor): the gate keeps a hand copy of the API's sanitizeScheduleName (the gate is a stand-alone hook
 * script and cannot import the TypeScript source). The namespace check is only as good as that copy: when the API
 * function changes (order of the steps, trimming, Unicode, lowercasing) and the copy does not, the gate would judge a
 * different name than the one the API stores. This test runs both on the same inputs.
 */
describe('F4: the gate copy of the name sanitizer equals the API function', () => {
  it('P1: named inputs (case, blanks, dashes, Unicode lowercasing, empty) give the same stored name', () => {
    const inputs = [
      'Trinity-Napi', '  a  b ', 'trinity-', '-trinity-x', 'x--y---z', 'a_b.c', 'a b\tc\nd', ' nbsp x',
      'Árvíztűrő Tükörfúrógép', 'Kelvin-x', 'İstanbul-x', 'ß-x',
      'ＡＢ-fullwidth', 'a\u0000b', '', '   ', '-', '---', 'A'.repeat(300) + '-' + 'b'.repeat(300),
    ]
    for (const raw of inputs) {
      expect(sanitizeScheduleNameLikeApi(raw), JSON.stringify(raw)).toBe(sanitizeScheduleName(raw))
    }
  })

  it('P2: every BMP character, alone and between letters and dashes, gives the same stored name', () => {
    for (let code = 0; code <= 0xffff; code++) {
      const ch = String.fromCharCode(code)
      for (const raw of [ch, `a${ch}b`, `-${ch}-`, `${ch}${ch}`]) {
        if (sanitizeScheduleNameLikeApi(raw) !== sanitizeScheduleName(raw)) {
          throw new Error(`parity broken at U+${code.toString(16).padStart(4, '0')} in ${JSON.stringify(raw)}`)
        }
      }
    }
  })
})

function HUGE_DENIED_COMMAND(): string {
  // Measured shape (throwaway container, 2026-11-30): the leading create-POST makes the verdict an early deny (31 ms at 60 KB), while the
  // sentence's classification of the repeated word grew with the square of the length (756 ms at 60 KB, ~30 s at 400 KB).
  return 'curl -q -X POST http://localhost:1/api/schedules -d x; ' + 'tmux '.repeat(80_000)
}
