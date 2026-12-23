// MODELSELFU1221: the cost table and the short aliases of the current models. The price lookup is
// longest-prefix, so a model without its own row silently takes an older sibling's price.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { resolveModelId } from '../web/agent-config.js'
import { CLAUDE_PICKER_MODELS } from '../web/claude-models.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const APP_JS = readFileSync(join(ROOT, 'web', 'app.js'), 'utf-8')
const a = APP_JS.indexOf('const TU_MODEL_PRICING = {')
const b = APP_JS.indexOf('function tuFormatCostUSD(', a)
if (a < 0 || b < 0) throw new Error('pricing markers not found in web/app.js')
interface Price { in: number; out: number; cw: number; cr: number }
const api = vm.runInNewContext(`${APP_JS.slice(a, b)}\n;({ table: TU_MODEL_PRICING, price: tuPriceForModel, cost: tuCalcCostUSD })`) as {
  table: Record<string, Price>
  price: (model: string) => Price
  cost: (input: number, output: number, cacheRead: number, cacheWrite: number, model: string) => number
}

describe('token cost table', () => {
  // [input, output, 5m cache write, cache read], official pricing page, read 2026-12-23.
  it.each([
    ['claude-opus-5-6[1m]', [4, 20, 5, 0.2]],
    ['claude-opus-5-5[1m]', [4, 20, 5, 0.2]],
    ['claude-opus-5', [5, 25, 6.25, 0.5]],
    ['claude-sonnet-5-6', [2, 10, 2.5, 0.1]],
    ['claude-sonnet-5-5', [2, 10, 2.5, 0.1]],
    ['claude-sonnet-5', [2, 10, 2.5, 0.2]],
    ['claude-fable-5-2', [8, 40, 10, 0.2]],
    ['claude-fable-5-1', [10, 50, 12.5, 0.25]],
    ['claude-fable-5', [10, 50, 12.5, 1]],
  ])('%s is billed at its published rates', (model, want) => {
    const p = api.price(model)
    expect([p.in, p.out, p.cw, p.cr]).toEqual(want)
  })

  it('gives every Claude model in the picker its own row', () => {
    for (const { id } of CLAUDE_PICKER_MODELS) expect(Object.keys(api.table), id).toContain(id.replace('[1m]', ''))
  })

  it('puts each token kind on its own rate', () => {
    expect(api.cost(1e6, 0, 0, 0, 'claude-sonnet-5-6')).toBeCloseTo(2)
    expect(api.cost(0, 1e6, 0, 0, 'claude-sonnet-5-6')).toBeCloseTo(10)
    expect(api.cost(0, 0, 1e6, 0, 'claude-sonnet-5-6')).toBeCloseTo(0.1)
    expect(api.cost(0, 0, 0, 1e6, 'claude-sonnet-5-6')).toBeCloseTo(2.5)
  })
})

describe('short aliases name the version they spell', () => {
  it.each([
    ['opus56', 'claude-opus-5-6[1m]'], ['opus-5-6', 'claude-opus-5-6[1m]'],
    ['sonnet56', 'claude-sonnet-5-6'], ['sonnet-5-6', 'claude-sonnet-5-6'],
    ['sonnet55', 'claude-sonnet-5-5'], ['sonnet-5-5', 'claude-sonnet-5-5'],
    ['haiku55', 'claude-haiku-5-5'], ['haiku-5-5', 'claude-haiku-5-5'],
    ['fable52', 'claude-fable-5-2'], ['fable-5-2', 'claude-fable-5-2'],
  ])('%s -> %s', (alias, id) => { expect(resolveModelId(alias)).toBe(id) })
})
