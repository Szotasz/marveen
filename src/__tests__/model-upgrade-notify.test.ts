import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SETTINGS_REGISTRY } from '../config-registry.js'

// The owner's switch, as the settings store reports it. Unset: the registry default (what a fresh install runs).
const h = vi.hoisted(() => ({ notifySetting: undefined as string | undefined }))
vi.mock('../settings-store.js', async (orig) => {
  const real = await orig<typeof import('../settings-store.js')>()
  const { SETTINGS_REGISTRY: registry } = await import('../config-registry.js')
  return {
    ...real,
    getEffectiveSettingValue: (key: string) => {
      if (key !== 'MODEL_UPGRADE_NOTIFY') return real.getEffectiveSettingValue(key)
      return h.notifySetting ?? registry.find(e => e.key === key)!.default
    },
  }
})

const { modelUpgradeMessage, pendingModelUpgrades, runModelUpgradeNotice } = await import('../web/model-upgrade-notify.js')
type AgentModelRow = import('../web/model-upgrade-notify.js').AgentModelRow

// MODELUPGRADEHINT1216: after a dashboard start the owner gets ONE message listing the sub-agents pinned to an
// older Claude model, each (agent -> newer model) pair once. A pair is recorded only after the message went out,
// so a failed delivery is retried at the next start; a missing, corrupt or unwritable record never stops anything.

const SONNET55 = { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', cliTooOld: false }
const ROWS: AgentModelRow[] = [
  { name: 'a', model: 'claude-sonnet-4-6', newer: SONNET55 },
  { name: 'b', model: 'claude-sonnet-5-5', newer: null },
]

let DIR = ''
let PATH = ''
beforeEach(() => {
  DIR = mkdtempSync(join(tmpdir(), 'model-upgrade-'))
  PATH = join(DIR, 'model-upgrade-notified.json')
})
afterEach(() => {
  rmSync(DIR, { recursive: true, force: true })
  h.notifySetting = undefined
})

function fakeNotify(ok = true) {
  const sent: string[] = []
  return { sent, notify: async (text: string) => { sent.push(text); return ok } }
}

describe('pendingModelUpgrades', () => {
  it('keeps the agents with a newer model that was not reported yet', () => {
    expect(pendingModelUpgrades(ROWS, {})).toEqual([{ name: 'a', from: 'claude-sonnet-4-6', to: SONNET55 }])
  })

  it('a pair already reported is not reported again', () => {
    expect(pendingModelUpgrades(ROWS, { a: 'claude-sonnet-5-5' })).toEqual([])
  })

  it('a model the CLI cannot start yet is not reported (nor recorded), until the CLI can', () => {
    const tooOld: AgentModelRow[] = [{ name: 'a', model: 'claude-sonnet-4-6', newer: { ...SONNET55, cliTooOld: true } }]
    expect(pendingModelUpgrades(tooOld, {})).toEqual([])
    expect(pendingModelUpgrades(ROWS, {})).toHaveLength(1)
  })

  it('a newer model than the one reported is reported again', () => {
    expect(pendingModelUpgrades(ROWS, { a: 'claude-sonnet-5' })).toHaveLength(1)
  })
})

describe('modelUpgradeMessage', () => {
  it('a dated id reads as its model', () => {
    const items = [{ name: 'x', from: 'claude-haiku-4-5-20251001', to: { id: 'claude-haiku-5-5', label: 'Haiku 5.5', cliTooOld: false } }]
    expect(modelUpgradeMessage(items, 'hu')).toContain('• x: Haiku 4.5 → Haiku 5.5')
  })

  it('Hungarian: one line per agent, old and new model, and where to switch', () => {
    const text = modelUpgradeMessage(pendingModelUpgrades(ROWS, {}), 'hu')
    expect(text).toContain('Újabb Claude-modell érhető el')
    expect(text).toContain('• a: Sonnet 4.6 → Sonnet 5.5')
    expect(text).toContain('Átváltás')
  })

  it('English', () => {
    const text = modelUpgradeMessage(pendingModelUpgrades(ROWS, {}), 'en')
    expect(text).toContain('• a: Sonnet 4.6 → Sonnet 5.5')
    expect(text).toMatch(/newer Claude model/i)
    expect(text).not.toContain('Újabb')
  })

})

describe('runModelUpgradeNotice', () => {
  it('sends once, records the pair, and a second run sends nothing', async () => {
    const n = fakeNotify()
    expect(await runModelUpgradeNotice({ agents: () => ROWS, notify: n.notify, path: PATH, enabled: true, lang: 'hu' })).toBe('sent')
    expect(JSON.parse(readFileSync(PATH, 'utf-8'))).toEqual({ a: 'claude-sonnet-5-5' })
    expect(await runModelUpgradeNotice({ agents: () => ROWS, notify: n.notify, path: PATH, enabled: true, lang: 'hu' })).toBe('none')
    expect(n.sent).toHaveLength(1)
  })

  it('keeps the pairs recorded before', async () => {
    writeFileSync(PATH, JSON.stringify({ old: 'claude-opus-5-5[1m]' }))
    await runModelUpgradeNotice({ agents: () => ROWS, notify: fakeNotify().notify, path: PATH, enabled: true, lang: 'hu' })
    expect(JSON.parse(readFileSync(PATH, 'utf-8'))).toEqual({ old: 'claude-opus-5-5[1m]', a: 'claude-sonnet-5-5' })
  })

  it('a failed delivery records nothing, so the next start tries again', async () => {
    const n = fakeNotify(false)
    expect(await runModelUpgradeNotice({ agents: () => ROWS, notify: n.notify, path: PATH, enabled: true, lang: 'hu' })).toBe('failed')
    expect(existsSync(PATH)).toBe(false)
    const m = fakeNotify()
    expect(await runModelUpgradeNotice({ agents: () => ROWS, notify: m.notify, path: PATH, enabled: true, lang: 'hu' })).toBe('sent')
  })

  it('a throwing delivery counts as failed and does not throw', async () => {
    const notify = async () => { throw new Error('telegram down') }
    expect(await runModelUpgradeNotice({ agents: () => ROWS, notify, path: PATH, enabled: true, lang: 'hu' })).toBe('failed')
    expect(existsSync(PATH)).toBe(false)
  })

  it('a corrupt record counts as empty', async () => {
    writeFileSync(PATH, 'not json')
    const n = fakeNotify()
    expect(await runModelUpgradeNotice({ agents: () => ROWS, notify: n.notify, path: PATH, enabled: true, lang: 'hu' })).toBe('sent')
    expect(n.sent).toHaveLength(1)
  })

  it('a record that is valid JSON but no object counts as empty', async () => {
    writeFileSync(PATH, '["a"]')
    expect(await runModelUpgradeNotice({ agents: () => ROWS, notify: fakeNotify().notify, path: PATH, enabled: true, lang: 'hu' })).toBe('sent')
  })

  it('switched off: nothing is sent', async () => {
    const n = fakeNotify()
    expect(await runModelUpgradeNotice({ agents: () => ROWS, notify: n.notify, path: PATH, enabled: false, lang: 'hu' })).toBe('disabled')
    expect(n.sent).toHaveLength(0)
  })

  it('nothing newer: nothing is sent', async () => {
    const n = fakeNotify()
    expect(await runModelUpgradeNotice({ agents: () => [ROWS[1]], notify: n.notify, path: PATH, enabled: true, lang: 'hu' })).toBe('none')
    expect(n.sent).toHaveLength(0)
  })

  it('an unwritable record: the message still counts as sent, and nothing throws', async () => {
    mkdirSync(PATH) // a directory where the file should be
    const n = fakeNotify()
    expect(await runModelUpgradeNotice({ agents: () => ROWS, notify: n.notify, path: PATH, enabled: true, lang: 'hu' })).toBe('sent')
    expect(n.sent).toHaveLength(1)
  })

  it('an agent list that throws: nothing is sent, and nothing throws', async () => {
    const n = fakeNotify()
    expect(await runModelUpgradeNotice({ agents: () => { throw new Error('boom') }, notify: n.notify, path: PATH, enabled: true, lang: 'hu' })).toBe('none')
    expect(n.sent).toHaveLength(0)
  })
})

describe('the setting', () => {
  it('MODEL_UPGRADE_NOTIFY is a boolean, on by default', () => {
    const entry = SETTINGS_REGISTRY.find(e => e.key === 'MODEL_UPGRADE_NOTIFY')
    expect(entry?.type).toBe('boolean')
    expect(entry?.default).toBe('1')
  })

  it('the owner switched it off (MODEL_UPGRADE_NOTIFY=0): nothing is sent, nor recorded', async () => {
    h.notifySetting = '0'
    const n = fakeNotify()
    expect(await runModelUpgradeNotice({ agents: () => ROWS, notify: n.notify, path: PATH, lang: 'hu' })).toBe('disabled')
    expect(n.sent).toHaveLength(0)
    expect(existsSync(PATH)).toBe(false)
  })

  it('left at its default, the notice runs', async () => {
    const n = fakeNotify()
    expect(await runModelUpgradeNotice({ agents: () => ROWS, notify: n.notify, path: PATH, lang: 'hu' })).toBe('sent')
    expect(n.sent).toHaveLength(1)
  })

  it('is documented, and the dashboard start schedules the notice', () => {
    const docs = readFileSync(new URL('../../docs/config-reference.md', import.meta.url), 'utf-8')
    expect(docs).toContain('`MODEL_UPGRADE_NOTIFY`')
    const web = readFileSync(new URL('../web.ts', import.meta.url), 'utf-8')
    expect(web).toMatch(/if \(!servicesOff\) scheduleModelUpgradeNotice\(\)/)
  })
})
