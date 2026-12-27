import { afterAll, describe, expect, it, vi } from 'vitest'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const HOME = vi.hoisted(() => ({ dir: '' }))
vi.mock('../logger.js', () => ({ logger: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} } }))
vi.mock('../web/agent-config.js', async (orig) => ({
  ...(await orig<object>()),
  listAgentNames: () => ['codey'],
  readAgentEngineConfigSafe: (name: string) =>
    name === 'codey' ? { engine: 'codex', codexConfigDir: HOME.dir } : { engine: 'claude', codexConfigDir: null },
}))
// No Claude transcripts in this test: only the Codex source may write rows.
vi.mock('node:os', async (orig) => {
  const real = await orig<typeof import('node:os')>()
  const { mkdtempSync } = await import('node:fs')
  const fake = mkdtempSync(`${real.tmpdir()}/codex-collect-home-`)
  return { ...real, homedir: () => fake }
})
vi.mock('../web/inbound-probe.js', async (orig) => ({ ...(await orig<object>()), mainConfigRoots: () => [] }))
vi.mock('../web/agent-process.js', async (orig) => ({ ...(await orig<object>()), resolveMainAgentRotatedConfigDir: () => null, resolveMainAgentPlan: () => null }))

const { initDatabase, getDb } = await import('../db.js')
const { collectTokenUsage, getTokenSummary } = await import('../web/token-usage.js')

HOME.dir = mkdtempSync(join(tmpdir(), 'codex-collect-'))
afterAll(() => { rmSync(HOME.dir, { recursive: true, force: true }) })

const usage = (input: number, cached: number, output: number) =>
  ({ input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output })
const line = (o: unknown) => JSON.stringify(o) + '\n'
const tokens = (ts: string, total: unknown, last: unknown) =>
  line({ timestamp: ts, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: last } } })

describe('collectTokenUsage with a Codex agent', () => {
  it('books the calls under the agent, and a grown file adds only the new ones', async () => {
    initDatabase(':memory:')
    const dir = join(HOME.dir, 'sessions', '2026', '12', '26')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'rollout-test.jsonl')
    writeFileSync(file,
      line({ timestamp: '2026-12-26T12:00:00Z', type: 'session_meta', payload: { id: 's' } }) +
      line({ timestamp: '2026-12-26T12:00:00Z', type: 'turn_context', payload: { model: 'gpt-test' } }) +
      tokens('2026-12-26T12:00:01Z', usage(100, 40, 10), usage(100, 40, 10)))
    expect((await collectTokenUsage()).inserted).toBe(1)
    expect((await collectTokenUsage()).inserted).toBe(0)

    appendFileSync(file, tokens('2026-12-26T12:00:09Z', usage(300, 140, 30), usage(200, 100, 20)))
    expect((await collectTokenUsage()).inserted).toBe(1)

    expect(getTokenSummary()).toMatchObject([{ agent: 'codey', totalCalls: 2, totalInput: 160, totalOutput: 30, totalCacheRead: 140 }])
    expect(getDb().prepare('SELECT DISTINCT model, content_preview FROM token_usage').all()).toEqual([{ model: 'gpt-test', content_preview: null }])
  })

  it('keeps two calls with the same numbers in the same second, and still drops the repeated event', async () => {
    getDb().exec('DELETE FROM token_usage; DELETE FROM token_usage_cursors')
    const file = join(HOME.dir, 'sessions', '2026', '12', '26', 'rollout-test.jsonl')
    const same = usage(100, 40, 10)
    writeFileSync(file,
      line({ timestamp: '2026-12-26T12:00:00Z', type: 'session_meta', payload: { id: 's2' } }) +
      tokens('2026-12-26T12:00:01.100Z', usage(100, 40, 10), same) +
      tokens('2026-12-26T12:00:01.200Z', usage(100, 40, 10), same))
    expect((await collectTokenUsage()).inserted).toBe(1)

    appendFileSync(file, tokens('2026-12-26T12:00:01.900Z', usage(200, 80, 20), same))
    expect((await collectTokenUsage()).inserted).toBe(1)
    expect(getTokenSummary()).toMatchObject([{ totalCalls: 2, totalInput: 120, totalOutput: 20 }])
  })

  it('the schema migration keeps the rows stored under the old index', () => {
    const db = getDb()
    db.exec(`DELETE FROM token_usage; DROP INDEX idx_token_usage_dedup_seq;
      ALTER TABLE token_usage DROP COLUMN call_seq;
      CREATE UNIQUE INDEX idx_token_usage_dedup ON token_usage(agent, session_id, timestamp, input_tokens, output_tokens);
      INSERT INTO token_usage (agent, session_id, timestamp, input_tokens, output_tokens) VALUES ('a','s',1,1,1), ('a','s',2,1,1)`)
    const file = join(HOME.dir, 'old.db')
    db.exec(`VACUUM INTO '${file}'`)
    initDatabase(file)
    expect(getDb().prepare('SELECT COUNT(*) AS n, SUM(call_seq) AS seq FROM token_usage').get()).toEqual({ n: 2, seq: 0 })
    expect(getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_token_usage_dedup%'").all())
      .toEqual([{ name: 'idx_token_usage_dedup_seq' }])
  })
})
