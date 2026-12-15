import { describe, it, expect, vi, afterAll, beforeEach } from 'vitest'
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// CGCOMPACT1212: Claude Code auto-compacts a "[1m]" session at roughly 340k-400k, so a guard measuring against 1M
// never reached its act (90%) or hard (97%) tier. The window is now capped where the CLI compacts: the smallest of the
// env, the settings files and the session's own last automatic compaction. Windows of 200k and less are unchanged.

const SANDBOX = mkdtempSync(join(tmpdir(), 'guard-compaction-cap-'))
afterAll(() => { rmSync(SANDBOX, { recursive: true, force: true }) })
mkdirSync(join(SANDBOX, 'store'), { recursive: true })
const CONFIG_ROOT = join(SANDBOX, 'config-root')
mkdirSync(CONFIG_ROOT, { recursive: true })

let model = 'claude-opus-5[1m]'
let tokens = 330_000
let measuredPoint: number | null = null
let limitTokens: number | null = null

vi.mock('../config.js', async (orig) => {
  const actual = await orig<typeof import('../config.js')>()
  return { ...actual, MAIN_AGENT_ID: 'marveen', PROJECT_ROOT: SANDBOX, STORE_DIR: join(SANDBOX, 'store') }
})
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }))
vi.mock('../db.js', () => ({ createAgentMessage: vi.fn() }))
vi.mock('../web/channel-monitor.js', () => ({
  hardRestartMarveenChannels: vi.fn(() => ({ ok: true })),
  lastMainRespawnAt: () => null,
  MARVEEN_POST_RESPAWN_GRACE_MS: 0,
}))
vi.mock('../web/stuck-tool-call-watcher.js', () => ({ shouldDeferForRecentRespawn: () => false }))
vi.mock('../web/agent-process.js', () => ({
  withTmuxBatch: (fn: () => unknown) => fn(),
  clearFeedbackModalAndRecheck: () => false,
  agentRunState: () => 'stopped',
  agentSessionName: (n: string) => `agent-${n}`,
  restartAgentProcess: vi.fn(),
  capturePane: () => null,
  sendPromptToSession: vi.fn(),
  isSessionReadyForPrompt: async () => false,
}))
vi.mock('../web/main-agent.js', () => ({ MAIN_CHANNELS_SESSION: 'marveen-channels' }))
vi.mock('../web/main-transcript-root.js', async (orig) => ({
  ...(await orig<typeof import('../web/main-transcript-root.js')>()),
  configDirFor: () => CONFIG_ROOT,
}))
vi.mock('../web/agent-config.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-config.js')>()),
  listAgentNames: () => ['a'],
  listAllAgentNames: () => ['a'],
  agentDir: (n: string) => join(SANDBOX, 'agents', n),
  readAgentModel: () => model,
  readAgentRemoteHost: () => null,
}))
vi.mock('../web/active-model.js', async (orig) => ({
  ...(await orig<typeof import('../web/active-model.js')>()),
  readContextTokensFromProjectDir: () => tokens,
  readAutoCompactPointFromProjectDir: () => measuredPoint,
  readActiveModelFromProjectDir: () => model,
  readTranscriptMtimeFromProjectDir: () => null,
}))

const { measurePct, compactionPoint } = await import('../web/context-guard-runner.js')
const { capAtCompaction, parseAutoCompactWindow, defaultCompactPoint, compactPointForWindow, DEFAULT_1M_COMPACT_POINT, DEFAULT_CONTEXT_GUARD } = await import('../context-guard.js')
const { readAutoCompactPointFromProjectDir, projectsDirFor } = await vi.importActual<typeof import('../web/active-model.js')>('../web/active-model.js')

const settings = (dir: string, body: unknown): void => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'settings.json'), JSON.stringify(body))
}
const clearSettings = (): void => {
  for (const d of [join(SANDBOX, '.claude'), join(SANDBOX, 'agents', 'a', '.claude')]) rmSync(d, { recursive: true, force: true })
  rmSync(join(CONFIG_ROOT, 'settings.json'), { force: true })
}

beforeEach(() => {
  model = 'claude-opus-5[1m]'
  tokens = 330_000
  measuredPoint = null
  limitTokens = null
  delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
  clearSettings()
})

describe('capAtCompaction', () => {
  it('caps a window above 200k at the compaction point', () => {
    expect(capAtCompaction(1_000_000, 367_000)).toBe(367_000)
    expect(capAtCompaction(500_000, 367_000)).toBe(367_000)
  })
  it('never raises a window', () => {
    expect(capAtCompaction(500_000, 900_000)).toBe(500_000)
  })
  it('leaves a 200k window and an unknown point alone', () => {
    expect(capAtCompaction(200_000, 150_000)).toBe(200_000)
    expect(capAtCompaction(1_000_000, null)).toBe(1_000_000)
  })
})

describe('parseAutoCompactWindow', () => {
  it.each([[400_000, 400_000], ['400000', 400_000], ['400k', 400_000], [' 250K ', 250_000], ['1M', 1_000_000], [100_000, 100_000]])('%s -> %s', (raw, want) => {
    expect(parseAutoCompactWindow(raw)).toBe(want)
  })
  it.each(['auto', 99_999, '50k', 'abc', '', null, undefined, {}, Number.NaN])('%s -> null', (raw) => {
    expect(parseAutoCompactWindow(raw)).toBeNull()
  })
})

describe('defaultCompactPoint', () => {
  it.each(['claude-opus-5[1m]', 'claude-fable-5-1', 'claude-fable-5-2', 'claude-sonnet-5-5', 'claude-opus-4-7'])('%s -> the documented point', (id) => {
    expect(defaultCompactPoint(id)).toBe(DEFAULT_1M_COMPACT_POINT)
  })
  it.each(['claude-haiku-4-5', 'minimax-m3', 'deepseek/deepseek-v4.1-flash', 'qwen3:14b', null])('%s -> null', (id) => {
    expect(defaultCompactPoint(id)).toBeNull()
  })
})

describe('compactPointForWindow', () => {
  it('the one measured pair: the default 400k window compacts at 367k', () => {
    expect(compactPointForWindow(400_000)).toBe(367_000)
  })
  // The other values are an estimate from that one pair, in the loud direction (the smaller of margin and ratio).
  it.each([100_000, 150_000, 199_999, 200_000, 250_000, 399_999, 500_000, 1_000_000])('%i: below the window and above zero', (w) => {
    const p = compactPointForWindow(w)
    expect(p).toBeLessThan(w)
    expect(p).toBeGreaterThan(0)
    expect(p).toBe(Math.min(w - 33_000, Math.floor((w * 367) / 400)))
  })
})

describe('readAutoCompactPointFromProjectDir', () => {
  const work = join(SANDBOX, 'reader-work')
  const root = join(SANDBOX, 'reader-root')
  const dir = projectsDirFor(work, root)
  const line = (o: unknown): string => JSON.stringify(o) + '\n'
  const boundary = (trigger: string, preTokens: number) =>
    line({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger, preTokens, postTokens: 60_000 } })
  const usage = line({ type: 'assistant', message: { usage: { input_tokens: 10, cache_read_input_tokens: 90_000 } } })

  it('reads the last AUTOMATIC compaction, not a manual one', () => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 's1.jsonl'), usage + boundary('auto', 371_089) + usage + boundary('manual', 420_000) + usage)
    expect(readAutoCompactPointFromProjectDir(work, root)).toBe(371_089)
  })
  it('one early compaction does not set the point: the largest of the last three wins (Samu 95851)', () => {
    const w = join(SANDBOX, 'reader-work-3')
    const d = projectsDirFor(w, root)
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 's3.jsonl'), usage + boundary('auto', 368_000) + usage + boundary('auto', 366_000) + usage + boundary('auto', 201_000) + usage)
    expect(readAutoCompactPointFromProjectDir(w, root)).toBe(368_000)
  })
  it('only the last three count: an older, larger one is not read', () => {
    const w = join(SANDBOX, 'reader-work-4')
    const d = projectsDirFor(w, root)
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 's4.jsonl'), boundary('auto', 500_000) + usage + boundary('auto', 360_000) + boundary('auto', 350_000) + usage + boundary('auto', 201_000))
    expect(readAutoCompactPointFromProjectDir(w, root)).toBe(360_000)
  })
  it('a grown transcript is read again: the newest three after the append', () => {
    const w = join(SANDBOX, 'reader-work-5')
    const d = projectsDirFor(w, root)
    mkdirSync(d, { recursive: true })
    const f = join(d, 's5.jsonl')
    writeFileSync(f, boundary('auto', 370_000) + usage + boundary('auto', 365_000) + usage)
    expect(readAutoCompactPointFromProjectDir(w, root)).toBe(370_000)
    appendFileSync(f, boundary('auto', 250_000) + usage + boundary('auto', 240_000) + usage)
    expect(readAutoCompactPointFromProjectDir(w, root)).toBe(365_000)
    appendFileSync(f, boundary('auto', 230_000) + usage)
    expect(readAutoCompactPointFromProjectDir(w, root)).toBe(250_000)
  })
  it('is null for a session that has not auto-compacted', () => {
    const w2 = join(SANDBOX, 'reader-work-2')
    const d2 = projectsDirFor(w2, root)
    mkdirSync(d2, { recursive: true })
    writeFileSync(join(d2, 's2.jsonl'), usage + boundary('manual', 120_000) + usage)
    expect(readAutoCompactPointFromProjectDir(w2, root)).toBeNull()
  })
})

describe('measurePct against the compaction point', () => {
  it('[1m] model, 330k observed, compacted at 360k, nothing set: the act tier is reached', () => {
    measuredPoint = 360_000
    const pct = measurePct('a', null, { learn: false })!
    expect(pct).toBeCloseTo(330_000 / 360_000)
    expect(pct).toBeGreaterThanOrEqual(DEFAULT_CONTEXT_GUARD.actPct)
  })
  it('without a set or measured point, an Anthropic 1M model takes the documented default (about 367k)', () => {
    expect(measurePct('a', null, { learn: false })).toBeCloseTo(330_000 / DEFAULT_1M_COMPACT_POINT)
    tokens = 340_000
    expect(measurePct('a', null, { learn: false })!).toBeGreaterThanOrEqual(DEFAULT_CONTEXT_GUARD.actPct)
  })
  it('another vendor\'s 1M window takes no default, only what is set or measured', () => {
    model = 'minimax-m3'
    expect(measurePct('a', null, { learn: false })).toBeCloseTo(0.33)
    measuredPoint = 360_000
    expect(measurePct('a', null, { learn: false })).toBeCloseTo(330_000 / 360_000)
  })
  it('a 200k model is unchanged even with a lower compaction point', () => {
    model = 'claude-haiku-4-5'
    tokens = 150_000
    measuredPoint = 160_000
    expect(measurePct('a', null, { learn: false })).toBeCloseTo(150_000 / 200_000)
  })
  it('the upward calibration never passes the compaction point', () => {
    model = 'qwen3:14b' // unknown: 200k base, calibrated up to 500k by a 300k observation
    tokens = 300_000
    measuredPoint = 360_000
    expect(measurePct('a', null, { learn: false })).toBeCloseTo(300_000 / 360_000)
  })
  it('a pinned limitTokens is not capped', () => {
    measuredPoint = 360_000
    expect(measurePct('a', 1_000_000, { learn: false })).toBeCloseTo(0.33)
  })
  it('the smallest source wins: env, settings files, measured (a configured window counts at its point)', () => {
    measuredPoint = 360_000
    process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = '340k'
    expect(compactionPoint('a')).toBe(compactPointForWindow(340_000))
    settings(join(SANDBOX, '.claude'), { autoCompactWindow: 330_000 })
    expect(compactionPoint('a')).toBe(compactPointForWindow(330_000))
    settings(join(SANDBOX, 'agents', 'a', '.claude'), { autoCompactWindow: '320k' })
    expect(compactionPoint('a')).toBe(compactPointForWindow(320_000))
    settings(CONFIG_ROOT, { autoCompactWindow: 310_000 })
    expect(compactionPoint('a')).toBe(compactPointForWindow(310_000))
  })
  it('a configured 400k window is the measured 367k point, not 400k', () => {
    process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = '400k'
    expect(compactionPoint('a')).toBe(367_000)
    delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
    settings(CONFIG_ROOT, { autoCompactWindow: 400_000 })
    expect(compactionPoint('a')).toBe(367_000)
  })
  it('a configured window still loses to a smaller measured point', () => {
    measuredPoint = 300_000
    process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = '400k'
    expect(compactionPoint('a')).toBe(300_000)
  })
  it('"auto" and values under the CLI minimum are not a window', () => {
    process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = 'auto'
    settings(CONFIG_ROOT, { autoCompactWindow: 50_000 })
    expect(compactionPoint('a')).toBeNull()
  })
})
