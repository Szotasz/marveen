import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// #3977: after a reset in the middle of a window the old high reading and the new low one name the same window.
// The mod rule keeps the higher one, so the strip needs the usage collector's reading too. This runs the real
// readFleetQuota() on such readings; the source-text check of the wiring is in quota-mod.test.ts.

const root = mkdtempSync(join(tmpdir(), 'fleet-quota-'))
vi.mock('../config.js', async (orig) => ({
  ...(await orig<typeof import('../config.js')>()), PROJECT_ROOT: root, STORE_DIR: join(root, 'store'),
}))
const { readFleetQuota } = await import('../web/routes/overview.js')

const NOW = 1_791_200_000
const RESET = NOW + 4 * 86400
const iso = (sec: number) => new Date(sec * 1000).toISOString()
const states = join(root, 'store', 'mod-state')

function modReading(agent: string, pct: number, agoSec: number) {
  writeFileSync(join(states, `${agent}.json`), JSON.stringify({
    agent, state: 'idle', alive_at: (NOW - 5) * 1000, updated_at: (NOW - 5) * 1000,
    history: [{ ts: (NOW - agoSec) * 1000, from: 'working', to: 'idle', reason: 'turn.complete:answer' }],
    usage: { rateLimits: [{ kind: 'seven_day', percentUsed: pct, resetsAt: iso(RESET) }] },
  }))
}
function collectorReading(pct: number, agoSec: number) {
  writeFileSync(join(root, 'store', 'usage-latest.json'), JSON.stringify({ claude: {
    ok: true, measured_at: iso(NOW - agoSec), windows: { seven_day: { used_percent: pct, resets_at: RESET } },
  } }))
}

beforeEach(() => {
  rmSync(join(root, 'store'), { recursive: true, force: true })
  mkdirSync(states, { recursive: true })
  modReading('idle', 69, 7200) // from before the reset
  modReading('busy', 3, 60)    // from after it
})
afterAll(() => { rmSync(root, { recursive: true, force: true }) })

describe('readFleetQuota after a reset in the middle of a window', () => {
  it('shows the collector\'s younger reading instead of the old high one', () => {
    collectorReading(4, 30)
    expect(readFleetQuota(NOW).sevenDay?.usedPercentage).toBe(4)
  })

  it('without a collector reading the mod\'s highest one stays, as before', () => {
    expect(readFleetQuota(NOW)).toMatchObject({ source: 'mod', sevenDay: { usedPercentage: 69, sourceAgent: 'idle' } })
  })

  it('a collector reading older than the mod\'s does not replace it', () => {
    collectorReading(4, 10_000)
    expect(readFleetQuota(NOW).source).toBe('mod')
  })
})
