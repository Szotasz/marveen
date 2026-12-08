// OPSERVERTEXTEN1208 part 2 (Samu 92468, Dani 92470): the operator learns a health row only as a closed code with
// params checked field by field. These tests pin the schema's negative cases, that no value sentence and no
// exception text reaches the operator answer, and that /status's text does not change.
import { describe, it, expect, vi } from 'vitest'

vi.mock('../logger.js', () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

import { HEALTH_FACT_SCHEMA, operatorFact } from '../web/operator-health-facts.js'
import { formatSystemStatus, runCollectors, type BlockSpec } from '../web/system-status.js'
import { projectSystemStatus, logRowFailure, ROW_LOG_INTERVAL_MS } from '../web/routes/operator.js'
import { logger } from '../logger.js'

const SENTINEL = 'SENTINEL-7f3a /home/owner-name/secret-path'

describe('the fact schema', () => {
  it('a known code with exactly its params passes, and is copied', () => {
    const f = { code: 'version', params: { version: '1.47.0', commit: 'a1b2c3d', date: '2026-12-08' } }
    const out = operatorFact(f)
    expect(out).toEqual(f)
    expect(out).not.toBe(f)
  })

  it('an unknown code, a missing param, an extra param or a prototype name drops the fact', () => {
    expect(operatorFact({ code: 'nope' })).toBeUndefined()
    expect(operatorFact({ code: 'toString' })).toBeUndefined()
    expect(operatorFact({ code: 'version', params: { version: '1.0.0', commit: null } })).toBeUndefined()
    expect(operatorFact({ code: 'version', params: { version: '1.0.0', commit: null, date: null, extra: 1 } })).toBeUndefined()
    expect(operatorFact({ code: 'session_missing', params: { why: 'x' } })).toBeUndefined()
  })

  it('a field of the wrong shape drops the fact: slash, at-sign, colon, space, too long, a host name in a semver', () => {
    const v = (version: unknown) => operatorFact({ code: 'claude_version', params: { version: version as string } })
    expect(v('2.1.3')).toBeDefined()
    for (const bad of ['2.1.3/x', 'a@b', '2.1.3:9', '2.1 .3', '1.2.3-' + 'x'.repeat(80), 'srv1.example.com', '/home/u', '']) {
      expect(v(bad), bad).toBeUndefined()
    }
    const m = (measured: unknown) => operatorFact({ code: 'model', params: { measured: measured as string, measured_other: false, configured: 'claude-opus-5-5', source: 'env', differs: false } })
    expect(m('claude-haiku-4-5-20251001')).toBeDefined()
    expect(m('claude-opus-5-5[1m]')).toBeDefined()
    expect(m(null)).toBeDefined()
    for (const bad of ['anthropic/claude', 'model@host', 'a:b', 'a b', 'srv1.example.com', 'x'.repeat(65)]) expect(m(bad), bad).toBeUndefined()
    expect(operatorFact({ code: 'version', params: { version: '1.0.0', commit: 'srv1.example.com', date: null } })).toBeUndefined()
    expect(operatorFact({ code: 'version', params: { version: '1.0.0', commit: null, date: '2026-12-08T10:00' } })).toBeUndefined()
  })

  it('numbers are finite and whole; NaN and Infinity never go out', () => {
    const c = (percent: unknown) => operatorFact({ code: 'cache', params: { percent: percent as number } })
    expect(c(42)).toBeDefined()
    for (const bad of [NaN, Infinity, -Infinity, 42.5, -1, '42']) expect(c(bad), String(bad)).toBeUndefined()
    expect(operatorFact({ code: 'traffic', params: { last_in: NaN, last_out: null } })).toBeUndefined()
  })

  it('lists hold only their closed names; runs needs as many counts as names', () => {
    expect(operatorFact({ code: 'patch_missing', params: { patches: ['d4', 'fwd'] } })).toBeDefined()
    expect(operatorFact({ code: 'patch_missing', params: { patches: ['d4', 'rm -rf'] } })).toBeUndefined()
    expect(operatorFact({ code: 'fallback', params: { enabled: true, chain: ['claude-opus-5-5', 'srv1.example.com'], hidden: 0 } })).toBeUndefined()
    expect(operatorFact({ code: 'runs', params: { done: 3, lost: 0, other: ['skipped'], other_n: [2] } })).toBeDefined()
    expect(operatorFact({ code: 'runs', params: { done: 3, lost: 0, other: ['nyitott'], other_n: [2] } })).toBeUndefined()
    expect(operatorFact({ code: 'runs', params: { done: 3, lost: 0, other: ['skipped'], other_n: [] } })).toBeUndefined()
  })

  it('model: measured_other only beside a null measured, and always a bool (Dani 92524 #1)', () => {
    const f = (measured: unknown, other: unknown) => operatorFact({ code: 'model', params: { measured: measured as string, measured_other: other as boolean, configured: 'claude-opus-5-5', source: 'env', differs: true } })
    expect(f(null, true)).toBeDefined()
    expect(f(null, false)).toBeDefined()
    expect(f('claude-opus-5-5', false)).toBeDefined()
    expect(f('claude-opus-5-5', true)).toBeUndefined()
    expect(f(null, 'yes')).toBeUndefined()
    expect(f(null, 1)).toBeUndefined()
    expect(operatorFact({ code: 'model', params: { measured: null, configured: 'claude-opus-5-5', source: 'env', differs: true } })).toBeUndefined()
  })

  it('fallback: hidden is a whole number, and chain plus hidden stay within the bound (Dani 92524 #2)', () => {
    const f = (chain: string[], hidden: unknown) => operatorFact({ code: 'fallback', params: { enabled: true, chain, hidden: hidden as number } })
    expect(f(['claude-opus-5-5'], 3)).toBeDefined()
    expect(f(['claude-opus-5-5'], 19)).toBeDefined()
    expect(f(['claude-opus-5-5'], 20)).toBeUndefined()
    expect(f([], 21)).toBeUndefined()
    expect(f([], 1.5)).toBeUndefined()
    expect(f([], -1)).toBeUndefined()
    expect(f(Array(21).fill('claude-opus-5-5'), 0)).toBeUndefined()
    expect(operatorFact({ code: 'fallback', params: { enabled: true, chain: [] } })).toBeUndefined()
  })

  it('every schema field name is a plain key', () => {
    for (const [code, fields] of Object.entries(HEALTH_FACT_SCHEMA)) {
      expect(code).toMatch(/^[a-z][a-z0-9_]*$/)
      for (const k of Object.keys(fields)) expect(k, code).toMatch(/^[a-z][a-z0-9_]*$/)
    }
  })
})

describe('no sentence and no exception text reaches the operator', () => {
  const specs: BlockSpec[] = [
    {
      title: 'MARVEEN',
      rows: [
        // A collector that throws (system-status.ts runCollectors' catch).
        { label: 'Verzió', source: 's', collect: () => { throw new Error(SENTINEL) } },
        // A collector whose own catch puts a raw message into the sentence, as the storage row does with dirSizeBytes.
        { label: 'Dashboard', source: 's', collect: () => ({ text: `fut · nem mérhető (${SENTINEL})`, fact: { code: 'running_for', params: { seconds: 60 } } }) },
        // A fact that fails the schema: its text must not go out instead.
        { label: 'Auth', source: 's', collect: () => ({ text: `API kulcs (${SENTINEL})`, fact: { code: 'auth', params: { mode: SENTINEL } } }) },
      ],
    },
  ]

  it('the whole operator answer holds neither the sentence nor the exception text; no value or error field', async () => {
    vi.mocked(logger.warn).mockClear()
    const status = await runCollectors(specs, 0)
    const out = projectSystemStatus(status)
    const json = JSON.stringify(out)
    expect(json).not.toContain('SENTINEL')
    expect(json).not.toContain('owner-name')
    expect(json).not.toContain('"value"')
    expect(json).not.toContain('"error"')
    expect(out).toEqual([{ key: 'marveen', title: 'MARVEEN', rows: [
      { key: 'version', label: 'Verzió', fact: { code: 'collect_failed' } },
      { key: 'dashboard', label: 'Dashboard', fact: { code: 'running_for', params: { seconds: 60 } } },
      { key: 'auth', label: 'Auth' },
    ] }])
    // The exception text goes to the server log, by row key, once per change.
    expect(logger.warn).toHaveBeenCalledWith({ healthRow: 'version', error: SENTINEL }, expect.any(String))
    projectSystemStatus(status)
    expect(vi.mocked(logger.warn).mock.calls.filter(c => (c[0] as { healthRow?: string }).healthRow === 'version')).toHaveLength(1)
  })

  it('a row error that changes on every read is logged at most once per interval, with the skipped count', () => {
    vi.mocked(logger.warn).mockClear()
    const calls = () => vi.mocked(logger.warn).mock.calls.filter(c => (c[0] as { healthRow?: string }).healthRow === 'pidrow')
    logRowFailure('pidrow', 'died pid 1', 1_000)
    logRowFailure('pidrow', 'died pid 2', 2_000)
    logRowFailure('pidrow', 'died pid 3', 3_000)
    logRowFailure('pidrow', 'died pid 4', 1_000 + ROW_LOG_INTERVAL_MS - 1)
    expect(calls()).toHaveLength(1)
    logRowFailure('pidrow', 'died pid 5', 1_000 + ROW_LOG_INTERVAL_MS)
    expect(calls()).toHaveLength(2)
    expect(calls()[1]![0]).toEqual({ healthRow: 'pidrow', error: 'died pid 5', skippedSinceLast: 3 })
    logRowFailure('pidrow', 'died pid 5', 1_000 + 3 * ROW_LOG_INTERVAL_MS)
    expect(calls()).toHaveLength(2)
  })

  it('/status shows the same text with or without facts', async () => {
    const status = await runCollectors(specs, 0)
    const withoutFacts = { ...status, blocks: status.blocks.map(b => ({ ...b, rows: b.rows.map(({ fact: _f, ...r }) => r) })) }
    expect(formatSystemStatus(status)).toBe(formatSystemStatus(withoutFacts))
    expect(formatSystemStatus(status)).toContain(`Dashboard: fut · nem mérhető (${SENTINEL})`)
    expect(formatSystemStatus(status)).toContain(`Verzió: hiba (${SENTINEL})`)
  })
})
