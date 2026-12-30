// #3750: the Idle flush box of the MAIN agent's settings showed the defaults instead of the stored values, because
// GET /api/marveen did not carry contextGuard, and Save then wrote the defaults over what the owner had set.
// That box and the auto-restart box also showed the old values when the pane was opened again after a save.
// The real route, the real store and the real pane code of web/app.js, on a store in a temp folder.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const tmp = mkdtempSync(join(tmpdir(), 'main-idle-flush-'))
mkdirSync(join(tmp, 'store'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))
vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), PROJECT_ROOT: tmp }))

const { MAIN_AGENT_ID } = await import('../config.js')
const { tryHandleMarveen } = await import('../web/routes/marveen.js')
const { mergeContextGuardConfig, readContextGuardConfig, writeContextGuardConfig } = await import('../web/context-guard-store.js')
const { readAutoRestartConfig, writeAutoRestartConfig } = await import('../web/auto-restart-store.js')

async function getMarveen(): Promise<Record<string, unknown>> {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost')
    await tryHandleMarveen({ req, res, path: url.pathname, method: req.method || 'GET', url } as never, tmp)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  try {
    return await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/marveen`)).json() as Record<string, unknown>
  } finally {
    server.close()
  }
}

const app = readFileSync(join(import.meta.dirname, '..', '..', 'web', 'app.js'), 'utf-8')
/** The code that starts at `start`, up to its matching closing brace. */
function block(start: string): string {
  const i = app.indexOf(start)
  let depth = 0
  for (let j = app.indexOf('{', i); i >= 0 && j < app.length; j++) {
    if (app[j] === '{') depth++
    else if (app[j] === '}' && --depth === 0) return app.slice(i, j + 1)
  }
  throw new Error(`not found: ${start}`)
}

/** The line of openMarveenDetail that fills currentAgent from the cached answer. */
const openLine = /currentAgent = \{ \.\.\.m, .*\}/.exec(block('async function openMarveenDetail()'))![0].replace('...m', '...window._marveen')

/** The pane: opened from the cached /api/marveen answer as openMarveenDetail does, saved through the real store. */
function pane(marveen: Record<string, unknown>) {
  const fields = { ifEnabled: { checked: false }, ifTokens: { value: '' as unknown }, ifMinutes: { value: '' as unknown } }
  const toasts: string[] = []
  let click: () => Promise<void> = async () => { throw new Error('no save handler') }
  const document = {
    getElementById: (id: string) => fields[id as keyof typeof fields],
  }
  const fakeFetch = async (url: string, init?: { method?: string; body?: string }) => {
    expect(url).toBe(`/api/agents/${MAIN_AGENT_ID}/context-guard`)
    const contextGuard = init?.method === 'PUT'
      ? mergeContextGuardConfig(MAIN_AGENT_ID, JSON.parse(init.body!))
      : readContextGuardConfig(MAIN_AGENT_ID)
    return { ok: true, json: async () => ({ ok: true, contextGuard }) }
  }
  const window = { _marveen: marveen }
  const wireSectionSave = (_o: unknown, _id: string, _l: unknown, _f: string, save: () => Promise<void>) => { click = save }
  const open = new Function('wireSectionSave', 'window', 'document', 'fetch', 'showToast', 't', `
    let currentAgent = null, agentDetailOverlay = null
    ${block('function mainAgentId()')}
    ${block('function setupIdleFlushUI(agent)')}
    function showIdleFlushScheduleWarning() {}
    ${block("wireSectionSave(agentDetailOverlay, 'saveIdleFlushBtn'")})
    return () => { ${openLine}; setupIdleFlushUI(currentAgent) }
  `)(wireSectionSave, window, document, fakeFetch, (m: string) => toasts.push(m), (k: string) => k) as () => void
  return { fields, toasts, open, save: () => click() }
}

const stored = { enabled: true, idleFlushEnabled: true, idleFlushTokens: 200_000, idleMinutes: 60 }

describe("the main agent's Idle flush box", () => {
  beforeEach(() => { writeContextGuardConfig(MAIN_AGENT_ID, stored) })

  it('GET /api/marveen carries the stored config, like the detail of a sub-agent', async () => {
    const m = await getMarveen()
    expect(m.contextGuard).toEqual(readContextGuardConfig(MAIN_AGENT_ID))
    expect(m.contextGuard).toMatchObject(stored)
  })

  it('shows the stored values, and an untouched Save changes nothing', async () => {
    const before = readContextGuardConfig(MAIN_AGENT_ID)
    const p = pane(await getMarveen())
    p.open()
    expect(p.fields).toEqual({ ifEnabled: { checked: true }, ifTokens: { value: 200 }, ifMinutes: { value: 60 } })
    await p.save()
    expect(p.toasts).toEqual(['agents.toast.idle_flush_saved'])
    expect(readContextGuardConfig(MAIN_AGENT_ID)).toEqual(before)
  })

  it('an untouched Save does not round a count that is not a whole thousand', async () => {
    writeContextGuardConfig(MAIN_AGENT_ID, { ...stored, idleFlushTokens: 200_499 })
    const p = pane(await getMarveen())
    p.open()
    await p.save()
    expect(readContextGuardConfig(MAIN_AGENT_ID).idleFlushTokens).toBe(200_499)
  })

  it('a changed value is saved, and the pane shows it when it is opened again without a new load', async () => {
    const p = pane(await getMarveen())
    p.open()
    p.fields.ifTokens.value = '300'
    p.fields.ifMinutes.value = '45'
    await p.save()
    expect(readContextGuardConfig(MAIN_AGENT_ID)).toMatchObject({ ...stored, idleFlushTokens: 300_000, idleMinutes: 45 })
    p.open()
    expect(p.fields).toEqual({ ifEnabled: { checked: true }, ifTokens: { value: 300 }, ifMinutes: { value: 45 } })
  })
})

describe("the main agent's auto-restart box", () => {
  function restartPane(marveen: Record<string, unknown>) {
    const el = () => ({ value: '' as unknown, checked: false, hidden: false, dataset: {}, addEventListener: () => {} })
    const f = { arEnabled: el(), arMode: el(), arSchedKind: el(), arDailyWrap: el(), arDailyTime: el(), arIntervalWrap: el(), arIntervalHours: el() }
    let click: () => Promise<void> = async () => { throw new Error('no save handler') }
    const document = {
      getElementById: (id: string) => f[id as keyof typeof f] ?? null,
    }
    const fakeFetch = async (url: string, init: { body: string }) => {
      expect(url).toBe(`/api/agents/${MAIN_AGENT_ID}/auto-restart`)
      return { ok: true, status: 200, json: async () => ({ ok: true, autoRestart: writeAutoRestartConfig(MAIN_AGENT_ID, JSON.parse(init.body)) }) }
    }
    const wireSectionSave = (_o: unknown, _id: string, _l: unknown, _f: string, save: () => Promise<void>) => { click = save }
    const open = new Function('wireSectionSave', 'window', 'document', 'fetch', 'showToast', 't', 'formatContextTokens', `
      let currentAgent = null, agentDetailOverlay = null
      ${block('function mainAgentId()')}
      ${block('async function readActionReply(res)')}
      ${block('function setupAutoRestartUI(agent)')}
      ${block("wireSectionSave(agentDetailOverlay, 'saveAutoRestartBtn'")})
      return () => { ${openLine}; setupAutoRestartUI(currentAgent) }
    `)(wireSectionSave, { _marveen: marveen }, document, fakeFetch, () => {}, (k: string) => k, () => '') as () => void
    return { f, open, save: () => click() }
  }

  it('a second Save, after the pane is opened again without a new load, keeps what the first one stored', async () => {
    writeAutoRestartConfig(MAIN_AGENT_ID, { enabled: false, mode: 'continue', dailyTime: '04:00', intervalHours: null })
    const p = restartPane(await getMarveen())
    p.open()
    expect(p.f.arDailyTime.value).toBe('04:00')
    p.f.arEnabled.checked = true
    p.f.arDailyTime.value = '05:30'
    await p.save()
    const saved = readAutoRestartConfig(MAIN_AGENT_ID)
    expect(saved).toMatchObject({ enabled: true, dailyTime: '05:30' })
    p.open()
    await p.save()
    expect(readAutoRestartConfig(MAIN_AGENT_ID)).toEqual(saved)
    expect([p.f.arEnabled.checked, p.f.arDailyTime.value]).toEqual([true, '05:30'])
  })
})
