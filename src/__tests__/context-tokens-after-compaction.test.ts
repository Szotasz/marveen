import { afterAll, describe, expect, it, vi } from 'vitest'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { projectsDirFor, readContextTokensFromProjectDir, readLastCompactionFromProjectDir, readTranscriptSessionFromProjectDir } from '../web/active-model.js'

// COMPACTCTX1220: a compaction written after the last usage line ends that reading. The context-token reader gives the
// boundary's postTokens (or null without one) until the next turn's usage, never the pre-compaction usage, which reads
// near 100% against the compaction point the same boundary sets (measured 2026-12-20: a session that held 124 669 read
// as 312 364 / 313 007 for about two and a half minutes, and the context guard asked it for a handoff).

const SANDBOX = mkdtempSync(join(tmpdir(), 'ctx-tokens-after-compaction-'))
afterAll(() => { rmSync(SANDBOX, { recursive: true, force: true }) })
const ROOT = join(SANDBOX, 'config-root')

const line = (o: unknown): string => JSON.stringify(o) + '\n'
const usage = (input: number, cacheRead: number, cacheCreation = 0): string =>
  line({ type: 'assistant', message: { model: 'claude-opus-5-5', usage: { input_tokens: input, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheCreation } } })
const boundary = (meta: Record<string, unknown>): string => line({ type: 'system', subtype: 'compact_boundary', compactMetadata: meta })
const summary = line({ type: 'user', isCompactSummary: true, message: { content: 'summary' } })

let n = 0
/** A fresh working dir per case: the reader caches its answer per dir for a few seconds. */
function transcript(content: string): { work: string; file: string } {
  const work = join(SANDBOX, `work-${n++}`)
  const dir = projectsDirFor(work, ROOT)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 's.jsonl')
  writeFileSync(file, content)
  return { work, file }
}

describe('readContextTokensFromProjectDir after a compaction', () => {
  it('the measured order: usage 312 364, then an automatic boundary (pre 313 007, post 20 409) -> 20 409', () => {
    const { work } = transcript(usage(2, 300_000, 12_362) + boundary({ trigger: 'auto', preTokens: 313_007, postTokens: 20_409 }) + summary)
    expect(readContextTokensFromProjectDir(work, ROOT)).toBe(20_409)
  })
  it('a manual /compact ends the reading the same way', () => {
    const { work } = transcript(usage(2, 300_000) + boundary({ trigger: 'manual', preTokens: 300_002, postTokens: 18_000 }))
    expect(readContextTokensFromProjectDir(work, ROOT)).toBe(18_000)
  })
  it('a boundary without postTokens -> null (unmeasurable), not the pre-compaction usage', () => {
    const { work } = transcript(usage(2, 300_000) + boundary({ trigger: 'auto', preTokens: 300_002 }) + summary)
    expect(readContextTokensFromProjectDir(work, ROOT)).toBeNull()
  })
  it.each([0, -5, 'many', null])('a boundary whose postTokens is %s -> null', (post) => {
    const { work } = transcript(usage(2, 300_000) + boundary({ trigger: 'auto', preTokens: 300_002, postTokens: post }))
    expect(readContextTokensFromProjectDir(work, ROOT)).toBeNull()
  })
  it('a fresh usage line after the boundary -> that usage (unchanged behaviour)', () => {
    const { work } = transcript(usage(2, 300_000) + boundary({ trigger: 'auto', preTokens: 300_002, postTokens: 20_000 }) + summary + usage(5, 124_664))
    expect(readContextTokensFromProjectDir(work, ROOT)).toBe(124_669)
  })
  it('no boundary at all -> the last usage (unchanged behaviour)', () => {
    const { work } = transcript(usage(2, 100_000) + summary + usage(1, 150_000, 9))
    expect(readContextTokensFromProjectDir(work, ROOT)).toBe(150_010)
  })
  it('a system line that is not a compact_boundary does not end the reading', () => {
    const { work } = transcript(usage(2, 100_000) + line({ type: 'system', subtype: 'turn_duration', compactMetadata: { postTokens: 7 } }))
    expect(readContextTokensFromProjectDir(work, ROOT)).toBe(100_002)
  })
  it('a compact_boundary that is not a system line does not end the reading', () => {
    const { work } = transcript(usage(2, 100_000) + line({ type: 'user', subtype: 'compact_boundary', compactMetadata: { postTokens: 7 } }))
    expect(readContextTokensFromProjectDir(work, ROOT)).toBe(100_002)
  })
  it('read incrementally: a boundary appended after a usage, then the next usage', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      let clock = Date.parse('2026-12-20T12:00:00Z')
      const later = (): void => { clock += 10_000; vi.setSystemTime(clock) } // past the reader's 3 s answer cache
      later()
      const { work, file } = transcript(usage(2, 300_000))
      expect(readContextTokensFromProjectDir(work, ROOT)).toBe(300_002)
      later()
      appendFileSync(file, boundary({ trigger: 'auto', preTokens: 300_002, postTokens: 20_000 }))
      expect(readContextTokensFromProjectDir(work, ROOT)).toBe(20_000)
      later()
      appendFileSync(file, summary + usage(5, 30_000))
      expect(readContextTokensFromProjectDir(work, ROOT)).toBe(30_005)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('readLastCompactionFromProjectDir (CGUARDDENOMLOW1221)', () => {
  const at = (min: number): string => new Date(Date.UTC(2026, 11, 23, 12, min)).toISOString()
  // The transcript file is s.jsonl, so the live session is 's'.
  const compaction = (min: number, over: Record<string, unknown> = {}, meta: Record<string, unknown> = { trigger: 'auto', preTokens: 369_026, postTokens: 44_724 }): string =>
    line({ type: 'system', subtype: 'compact_boundary', sessionId: 's', isSidechain: false, timestamp: at(min), compactMetadata: meta, ...over })

  it('gives the newest one: its session, time and size', () => {
    const { work, file } = transcript(compaction(1) + usage(2, 300_000) + compaction(9, {}, { trigger: 'manual', postTokens: 18_000 }) + summary + usage(2, 30_000))
    expect(readLastCompactionFromProjectDir(work, ROOT)).toEqual({ session: 's', atMs: Date.parse(at(9)), postTokens: 18_000 })
    appendFileSync(file, compaction(12))
    expect(readLastCompactionFromProjectDir(work, ROOT)).toEqual({ session: 's', atMs: Date.parse(at(12)), postTokens: 44_724 })
  })
  it.each([
    ['of another session', { sessionId: 'other' }],
    ['of a sub-agent', { isSidechain: true }],
    ['without a time', { timestamp: undefined }],
    ['with an unreadable time', { timestamp: 'soon' }],
  ])('a line %s is passed over', (_case, over) => {
    const { work } = transcript(compaction(1) + compaction(9, over))
    expect(readLastCompactionFromProjectDir(work, ROOT)?.atMs).toBe(Date.parse(at(1)))
  })
  it.each([undefined, null, 0, -5, '44724'])('a size of %s is null, the line still counts', (postTokens) => {
    const { work } = transcript(compaction(9, {}, { trigger: 'auto', postTokens }))
    expect(readLastCompactionFromProjectDir(work, ROOT)).toEqual({ session: 's', atMs: Date.parse(at(9)), postTokens: null })
  })
  it('no compaction, or no transcript -> null; the session is the newest transcript', () => {
    const { work } = transcript(usage(2, 100_000))
    expect(readLastCompactionFromProjectDir(work, ROOT)).toBeNull()
    expect(readTranscriptSessionFromProjectDir(work, ROOT)).toBe('s')
    expect(readLastCompactionFromProjectDir(join(SANDBOX, 'nowhere'), ROOT)).toBeNull()
    expect(readTranscriptSessionFromProjectDir(join(SANDBOX, 'nowhere'), ROOT)).toBeNull()
  })
})
