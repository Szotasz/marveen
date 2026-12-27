// Token Monitor pricing for OpenAI (Codex engine) models. The price table lives in the classic-script
// web/app.js, so the pricing block is lifted out and evaluated in isolation (same pattern as
// token-monitor-agent-colors.test.ts). Checks: gpt-6.3-astra is priced from the official row, any other
// gpt-/codex id stays unpriced, Claude pricing is unchanged, and cached input is billed once at the cache rate.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const APP = readFileSync(join(__dirname, '../../web/app.js'), 'utf-8')

const BLOCK_START = APP.indexOf('const TU_MODEL_PRICING = {')
const FMT_START = APP.indexOf('function tuFormatCostUSD(usd) {')
const BLOCK_END = APP.indexOf('\n}\n', FMT_START) + 3

type Pricing = {
  TU_MODEL_PRICING: Record<string, { in: number; out: number; cw: number; cr: number }>
  tuIsUnpricedModel: (m: string | null) => boolean
  tuPriceForModel: (m: string | null) => { in: number; out: number; cw: number; cr: number }
  tuCalcCostUSD: (i: number, o: number, cr: number, cc: number, m: string | null) => number
  tuFormatCostUSD: (usd: number) => string
}

function load(): Pricing {
  const src = APP.slice(BLOCK_START, BLOCK_END) +
    'return { TU_MODEL_PRICING, tuIsUnpricedModel, tuPriceForModel, tuCalcCostUSD, tuFormatCostUSD }'
  return new Function(src)() as Pricing
}

describe('token monitor OpenAI pricing', () => {
  it('extracts the pricing block from web/app.js', () => {
    expect(BLOCK_START).toBeGreaterThan(0)
    expect(BLOCK_END).toBeGreaterThan(FMT_START)
  })

  it('gpt-6.3-astra uses the official row (input 8, output 40, cache read 0.40)', () => {
    const p = load().TU_MODEL_PRICING['gpt-6.3-astra']
    expect(p).toEqual({ in: 8.0, out: 40.0, cw: 10.0, cr: 0.4 })
  })

  it('gpt-6.3-astra is priced, not "nincs ár"', () => {
    const c = load()
    expect(c.tuIsUnpricedModel('gpt-6.3-astra')).toBe(false)
    expect(c.tuIsUnpricedModel('gpt-6.3-astra-2026-05-18')).toBe(false)
  })

  it('other gpt- and codex ids stay unpriced (no guessed rate)', () => {
    const c = load()
    for (const m of ['gpt-6.1-sol', 'gpt-5.1-codex', 'gpt-5', 'codex-mini']) {
      expect(c.tuIsUnpricedModel(m)).toBe(true)
      expect(c.tuCalcCostUSD(1_000_000, 1_000_000, 0, 0, m)).toBe(0)
    }
  })

  it('Claude models are unchanged and not flagged unpriced', () => {
    const c = load()
    expect(c.tuIsUnpricedModel('claude-sonnet-4-6')).toBe(false)
    expect(c.tuPriceForModel('claude-haiku-5-5')).toEqual({ in: 0.1, out: 0.5, cw: 0.125, cr: 0.01 })
    expect(c.tuPriceForModel('some-unknown-model')).toEqual(c.TU_MODEL_PRICING.default)
    expect(c.tuIsUnpricedModel(null)).toBe(false)
  })

  it('bills each token once: net input, cached input at 0.40, output with reasoning already inside', () => {
    const c = load()
    // Codex row shape: input_tokens already excludes cached tokens (codex-usage.ts), output includes reasoning.
    // 1M fresh input at $8, 1M cached at $0.40, 1M output at $40 -> $48.40
    expect(c.tuCalcCostUSD(1_000_000, 1_000_000, 1_000_000, 0, 'gpt-6.3-astra')).toBeCloseTo(48.4, 10)
    // Reasoning is not added on top of output: the cost depends on output_tokens only.
    expect(c.tuCalcCostUSD(0, 500_000, 0, 0, 'gpt-6.3-astra')).toBeCloseTo(20, 10)
  })

  it('formats the cost for the table', () => {
    const c = load()
    expect(c.tuFormatCostUSD(c.tuCalcCostUSD(385647, 54361, 10242043, 0, 'gpt-6.3-astra'))).toBe('$9.36')
  })
})
