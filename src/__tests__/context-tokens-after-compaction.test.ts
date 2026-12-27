import { afterAll, describe, expect, it, vi } from 'vitest'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { projectsDirFor, readContextTokensFromProjectDir } from '../web/active-model.js'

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
  it('CGIDLE1227, cassiel 2026-12-27: usage 288 483, then an idle compaction (pre 289 182, post 12 815) -> 12 815', () => {
    const turnEnd = line({ type: 'system', subtype: 'turn_duration' })
    const route = line({ type: 'api-request-route' })
    const { work } = transcript(usage(3, 280_000, 8_480) + turnEnd + route + boundary({ trigger: 'auto', preTokens: 289_182, postTokens: 12_815 }) + summary + route)
    expect(readContextTokensFromProjectDir(work, ROOT)).toBe(12_815)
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
