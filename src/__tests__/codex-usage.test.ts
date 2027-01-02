import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('../logger.js', () => ({ logger: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} } }))

const { parseRolloutFile, findRolloutFiles, getCodexLimits } = await import('../web/codex-usage.js')

let root: string
beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'codex-usage-')) })
afterAll(() => { rmSync(root, { recursive: true, force: true }) })

const T = Date.parse('2026-12-26T12:00:00Z')
const at = (s: number) => new Date(T + s * 1000).toISOString()
const usage = (input: number, cached: number, output: number, reasoning = 0) =>
  ({ input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: reasoning, total_tokens: input + output })
const limits = (five: number, week: number) => ({
  plan_type: 'team',
  primary: { used_percent: five, window_minutes: 300, resets_at: T / 1000 + 3600 },
  secondary: { used_percent: week, window_minutes: 10080, resets_at: T / 1000 + 86400 },
})
const tokens = (s: number, total: unknown, last: unknown, rate?: unknown) =>
  ({ timestamp: at(s), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: last }, rate_limits: rate } })

function rollout(name: string, events: unknown[]): string {
  const dir = join(root, name, 'sessions', '2026', '12', '26')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'rollout-test.jsonl')
  writeFileSync(file, events.map((e) => JSON.stringify(e)).join('\n') + '\n')
  return file
}

const EVENTS = [
  { timestamp: at(0), type: 'session_meta', payload: { id: 'sess-1' } },
  { timestamp: at(1), type: 'turn_context', payload: { model: 'gpt-test-a' } },
  tokens(2, usage(100, 40, 10, 3), usage(100, 40, 10, 3), limits(5, 1)),
  // the same event written again: not a second call
  tokens(3, usage(100, 40, 10, 3), usage(100, 40, 10, 3), limits(5, 1)),
  { timestamp: at(4), type: 'turn_context', payload: { model: 'gpt-test-b' } },
  tokens(5, usage(300, 140, 30), usage(200, 100, 20), limits(9, 2)),
  { timestamp: at(6), type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: limits(11, 3) } },
]

describe('parseRolloutFile', () => {
  it('counts each call once from last_token_usage, cached tokens apart, with the model of its turn', async () => {
    const file = rollout('a', EVENTS)
    appendFileSync(file, '{"half written')
    expect(await parseRolloutFile(file)).toEqual([
      { sessionId: 'sess-1', timestamp: T / 1000 + 2, inputTokens: 60, outputTokens: 10, cacheReadTokens: 40, cacheCreationTokens: 0, thinkingTokens: 3, model: 'gpt-test-a', seq: 1 },
      { sessionId: 'sess-1', timestamp: T / 1000 + 5, inputTokens: 100, outputTokens: 20, cacheReadTokens: 100, cacheCreationTokens: 0, thinkingTokens: 0, model: 'gpt-test-b', seq: 2 },
    ])
  })

  it('does not follow symlinks out of the sessions tree', () => {
    const file = rollout('b', EVENTS)
    symlinkSync(file, join(root, 'b', 'sessions', 'rollout-link.jsonl'))
    symlinkSync(join(root, 'a'), join(root, 'b', 'sessions', 'linkdir'))
    expect(findRolloutFiles(join(root, 'b', 'sessions'))).toEqual([file])
  })
})

describe('getCodexLimits', () => {
  const sources = () => [{ agent: 'x', sessionsDir: join(root, 'a', 'sessions') }]

  it('takes the last reading, with its own time', async () => {
    const [x] = await getCodexLimits(T / 1000 + 60, sources())
    expect(x).toMatchObject({ agent: 'x', planType: 'team', readAt: T / 1000 + 6 })
    expect(x.windows.map((w) => [w.windowMinutes, w.usedPercent, w.expired])).toEqual([[300, 11, false], [10080, 3, false]])
  })

  it('marks a window that has reset since the reading', async () => {
    const [x] = await getCodexLimits(T / 1000 + 7200, sources())
    expect(x.windows.map((w) => w.expired)).toEqual([true, false])
  })

  it('marks a reading older than an hour as stale, though its windows have not reset', async () => {
    expect((await getCodexLimits(T / 1000 + 6 + 3600, sources()))[0].stale).toBe(false)
    const [x] = await getCodexLimits(T / 1000 + 6 + 3601, sources())
    expect(x.stale).toBe(true)
    expect(x.windows[1].expired).toBe(false)
  })

  it('an agent with no session has no reading', async () => {
    expect(await getCodexLimits(T / 1000, [{ agent: 'y', sessionsDir: join(root, 'none') }]))
      .toEqual([{ agent: 'y', planType: null, readAt: null, stale: false, windows: [] }])
  })
})
