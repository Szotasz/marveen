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
/** Set: the point is read from this working dir's transcript by the real reader. */
let fromDir: string | null = null
const real = await vi.importActual<typeof import('../web/active-model.js')>('../web/active-model.js')
vi.mock('../web/active-model.js', async (orig) => ({
  ...(await orig<typeof import('../web/active-model.js')>()),
  readContextTokensFromProjectDir: () => tokens,
  readAutoCompactPointFromProjectDir: (w: string, r?: string) => (fromDir ? real.readAutoCompactPointFromProjectDir(fromDir, r) : measuredPoint),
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
  fromDir = null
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

describe('an idle compaction is not the point (CGUARDDENOMLOW1221)', () => {
  const root = CONFIG_ROOT
  const T0 = Date.UTC(2026, 11, 23, 6)
  const iso = (min: number): string => new Date(T0 + min * 60_000).toISOString()
  const line = (o: unknown): string => JSON.stringify(o) + '\n'
  const answer = (min: number | null, over: Record<string, unknown> = {}): string =>
    line({ type: 'assistant', ...(min === null ? {} : { timestamp: iso(min) }), message: { usage: { input_tokens: 10, cache_read_input_tokens: 220_000 } }, ...over })
  const compacted = (min: number | null, preTokens: number): string =>
    line({ type: 'system', subtype: 'compact_boundary', ...(min === null ? {} : { timestamp: iso(min) }), compactMetadata: { trigger: 'auto', preTokens, postTokens: 30_000 } })
  let n = 0
  const session = (content: string): { work: string; file: string } => {
    const work = join(SANDBOX, `idle-work-${n++}`)
    const d = projectsDirFor(work, root)
    mkdirSync(d, { recursive: true })
    const file = join(d, 's.jsonl')
    writeFileSync(file, content)
    return { work, file }
  }
  const point = (content: string): number | null => readAutoCompactPointFromProjectDir(session(content).work, root)

  it('the measured case: 55 minutes after the last answer -> no point; while working -> the point', () => {
    expect(point(answer(0) + compacted(55, 226_557))).toBeNull()
    expect(point(answer(0) + compacted(1, 367_722))).toBe(367_722)
  })
  it('40 minutes still counts, a moment more does not', () => {
    expect(point(answer(0) + compacted(40, 300_000))).toBe(300_000)
    expect(point(answer(0) + compacted(40.001, 300_000))).toBeNull()
  })
  it('up to 200k it is never an idle one: a session with a smaller window compacts after a long pause, too', () => {
    expect(point(answer(0) + compacted(120, 167_000))).toBe(167_000)
    expect(point(answer(0) + compacted(120, 200_000))).toBe(200_000)
    expect(point(answer(0) + compacted(120, 200_001))).toBeNull()
  })
  it('only the newest three are looked at: an older one never takes an idle one\'s place', () => {
    const threeIdle = answer(2) + compacted(60, 249_006) + answer(61) + compacted(120, 224_642) + answer(121) + compacted(180, 227_144)
    // The measured case (2026-12-23): one near 1M behind idle ones would have become the point.
    expect(point(answer(0) + compacted(1, 969_365) + threeIdle)).toBeNull()
    expect(point(answer(0) + compacted(1, 500_000) + answer(2) + compacted(3, 366_000) + answer(4) + compacted(65, 210_000) + answer(66) + compacted(67, 364_000))).toBe(366_000)
  })
  it('the same when the transcript is read as it grows', () => {
    const { work, file } = session(answer(0) + compacted(1, 969_365))
    expect(readAutoCompactPointFromProjectDir(work, root)).toBe(969_365)
    appendFileSync(file, answer(2) + compacted(60, 249_006))
    expect(readAutoCompactPointFromProjectDir(work, root)).toBe(969_365)
    appendFileSync(file, answer(61) + compacted(120, 224_642) + answer(121))
    expect(readAutoCompactPointFromProjectDir(work, root)).toBe(969_365)
    appendFileSync(file, compacted(180, 227_144))
    expect(readAutoCompactPointFromProjectDir(work, root)).toBeNull()
    expect(readAutoCompactPointFromProjectDir(work, root)).toBeNull()
  })
  it.each([
    ['no answer before it', compacted(55, 226_557)],
    ['an answer without a time', answer(0) + answer(null) + compacted(55, 226_557)],
    ['an answer with an unreadable time', answer(null, { timestamp: 'soon' }) + compacted(55, 226_557)],
    ['no time of its own', answer(0) + compacted(null, 226_557)],
  ])('%s: it counts, as before', (_case, content) => {
    expect(point(content)).toBe(226_557)
  })
  it('a sub-agent\'s answer, an empty usage and a user line are not the last answer', () => {
    const noise = answer(54, { isSidechain: true }) + line({ type: 'assistant', timestamp: iso(54), message: { usage: { input_tokens: 0 } } }) + line({ type: 'user', timestamp: iso(54), message: { content: 'x' } })
    expect(point(answer(0) + noise + compacted(55, 226_557))).toBeNull()
  })
  it('a transcript read before the compaction was written: the answer is found in the part already read', () => {
    const { work, file } = session(answer(0) + compacted(1, 368_000) + answer(2) + line({ type: 'user', message: { content: 'x' } }) + line({ type: 'user', message: { content: 'y' } }))
    expect(readAutoCompactPointFromProjectDir(work, root)).toBe(368_000)
    appendFileSync(file, compacted(57, 226_557))
    expect(readAutoCompactPointFromProjectDir(work, root)).toBe(368_000)
    appendFileSync(file, answer(58) + compacted(59, 371_000))
    expect(readAutoCompactPointFromProjectDir(work, root)).toBe(371_000)
    appendFileSync(file, compacted(130, 210_000) + answer(131) + answer(132))
    expect(readAutoCompactPointFromProjectDir(work, root)).toBe(371_000)
  })

  it('the same with no working compaction in the file: still no point', () => {
    const { work, file } = session(answer(0) + line({ type: 'user', message: { content: 'x' } }))
    expect(readAutoCompactPointFromProjectDir(work, root)).toBeNull()
    appendFileSync(file, compacted(55, 226_557))
    expect(readAutoCompactPointFromProjectDir(work, root)).toBeNull()
  })
  it('two compactions without an answer between them: the one read before is not counted twice', () => {
    const { work, file } = session(answer(0) + compacted(1, 368_000) + answer(2) + compacted(3, 366_000))
    expect(readAutoCompactPointFromProjectDir(work, root)).toBe(368_000)
    appendFileSync(file, compacted(4, 365_000))
    expect(readAutoCompactPointFromProjectDir(work, root)).toBe(368_000)
  })
  it('three idle ones in a row, no answer between them: none counts', () => {
    expect(point(answer(0) + compacted(55, 226_000) + compacted(56, 225_000) + compacted(57, 224_000))).toBeNull()
  })
  it('three working ones are enough: the rest of a long transcript is not read', () => {
    const filler = line({ type: 'user', message: { content: 'x'.repeat(3_000_000) } })
    const { work } = session(filler + [1, 3, 5].map((m) => answer(m) + compacted(m + 1, 360_000 + m)).join(''))
    real.resetTranscriptScansForTests()
    expect(readAutoCompactPointFromProjectDir(work, root)).toBe(360_005)
    expect(real.transcriptScanBytesReadForTests()).toBeLessThan(1_000_000)
  })

  describe('with only idle compactions the model\'s own default holds', () => {
    beforeEach(() => { fromDir = session(answer(0) + compacted(55, 215_000)).work })
    it('an Anthropic 1M model: the documented point', () => {
      expect(measurePct('a', null, { learn: false })).toBeCloseTo(330_000 / DEFAULT_1M_COMPACT_POINT)
    })
    it('a 200k model: never above its window', () => {
      model = 'claude-haiku-4-5'
      tokens = 190_000
      expect(measurePct('a', null, { learn: false })).toBeCloseTo(190_000 / 200_000)
    })
    it('a configured compaction window, and a pinned limit, still win', () => {
      settings(CONFIG_ROOT, { autoCompactWindow: 300_000 })
      expect(measurePct('a', null, { learn: false })).toBeCloseTo(330_000 / compactPointForWindow(300_000))
      expect(measurePct('a', 250_000, { learn: false })).toBeCloseTo(330_000 / 250_000)
    })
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
