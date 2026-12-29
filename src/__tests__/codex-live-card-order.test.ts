import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

// The token usage Codex card when the Collect button runs the live quota read beside the collect, and the
// collect's reload asks for the rollout reading too. Whichever of the two finishes last, the live result (and its
// "failed" line) must stay on the card. The functions are taken from web/app.js and run against a small DOM stub.

const APP = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')
// from the start of the declaration line, so a leading "async" is kept
const fnSource = (name: string) => {
  const i = APP.indexOf(`function ${name}(`)
  if (i < 0) throw new Error(`missing ${name}`)
  const start = APP.lastIndexOf('\n', i) + 1
  return APP.slice(start, APP.indexOf('\n}\n', i) + 2)
}
const LIVE_FLAG = 'let tuCodexLiveShown = false'

const t = (key: string, params?: Record<string, unknown>) => (params ? `${key}${JSON.stringify(params)}` : key)

type Pending = { method: string; respond: (data: unknown) => void; fail: () => void }

function harness() {
  const els: Record<string, { hidden?: boolean; innerHTML?: string; textContent?: string }> = {
    tuCodexSection: { hidden: true },
    tuCodexCards: { innerHTML: '' },
    tuCodexNote: { textContent: '' },
  }
  const doc = { getElementById: (id: string) => els[id] ?? null }
  const pending: Pending[] = []
  const fetch = (_url: string, opts: { method?: string } = {}) => new Promise((resolve, reject) => {
    pending.push({
      method: opts.method ?? 'GET',
      respond: (data) => resolve({ ok: true, json: async () => data }),
      fail: () => reject(new TypeError('network down')),
    })
  })
  const api = new Function(
    'document', 'fetch', 't', 'escapeHtml', 'chatDisplayName', 'tuFormatLocalDate',
    `${LIVE_FLAG}\n${fnSource('loadTuCodexLimits')}\n${fnSource('renderTuCodexCard')}\nreturn { loadTuCodexLimits }`,
  )(doc, fetch, t, (s: unknown) => String(s), (a: { agent: string }) => a.agent, (x: string) => `@${x}`) as {
    loadTuCodexLimits: (opts?: { live?: boolean }) => Promise<void>
  }
  // takes the oldest pending request with this method
  const take = (method: string): Pending => {
    const i = pending.findIndex((p) => p.method === method)
    if (i < 0) throw new Error(`no pending ${method}`)
    return pending.splice(i, 1)[0]
  }
  return {
    api,
    els,
    answer: (method: string, data: unknown) => take(method).respond(data),
    fail: (method: string) => take(method).fail(),
  }
}

const rollout = [{ agent: 'maya', planType: 'pro', windows: [{ windowMinutes: 300, usedPercent: 10, resetsAt: 2000, expired: false }], readAt: 1000, stale: true, source: 'fallback' }]
const live = [{ agent: 'maya', planType: 'pro', windows: [{ windowMinutes: 300, usedPercent: 42, resetsAt: 2000, expired: false }], readAt: 3000, stale: false, source: 'live' }]
const liveFailed = [{ ...rollout[0], liveError: 'failed' }]

describe('Codex card: live result beats the collect reload, in both orders', () => {
  it('live finishes first, the rollout reading arrives later: the live result stays', async () => {
    const h = harness()
    const live$ = h.api.loadTuCodexLimits({ live: true })
    const reload$ = h.api.loadTuCodexLimits()
    h.answer('POST', live)
    await live$
    h.answer('GET', rollout)
    await reload$
    expect(h.els.tuCodexCards.innerHTML).toContain('42')
    expect(h.els.tuCodexCards.innerHTML).not.toContain('>10')
    expect(h.els.tuCodexCards.innerHTML).toContain('tokenUsage.codex_live_at')
  })

  it('the rollout reading finishes first, live arrives later: the live result replaces it', async () => {
    const h = harness()
    const live$ = h.api.loadTuCodexLimits({ live: true })
    const reload$ = h.api.loadTuCodexLimits()
    h.answer('GET', rollout)
    await reload$
    expect(h.els.tuCodexCards.innerHTML).toContain('10')
    h.answer('POST', live)
    await live$
    expect(h.els.tuCodexCards.innerHTML).toContain('42')
    expect(h.els.tuCodexCards.innerHTML).not.toContain('>10')
    expect(h.els.tuCodexCards.innerHTML).toContain('tokenUsage.codex_live_at')
  })

  it.each([['live first', true], ['rollout first', false]])('the "failed" line survives the reload (%s)', async (_name, liveFirst) => {
    const h = harness()
    const live$ = h.api.loadTuCodexLimits({ live: true })
    const reload$ = h.api.loadTuCodexLimits()
    if (liveFirst) {
      h.answer('POST', liveFailed)
      await live$
      h.answer('GET', rollout)
      await reload$
    } else {
      h.answer('GET', rollout)
      await reload$
      h.answer('POST', liveFailed)
      await live$
    }
    expect(h.els.tuCodexCards.innerHTML).toContain('tokenUsage.codex_live_error{"reason":"tokenUsage.codex_live_err.failed"}')
    expect(h.els.tuCodexCards.innerHTML).toContain('tokenUsage.codex_stale')
    expect(h.els.tuCodexNote.textContent).toBe('tokenUsage.codex_live_partial')
  })

  it('a failed live request keeps the rollout card and only says so', async () => {
    const h = harness()
    const reload$ = h.api.loadTuCodexLimits()
    h.answer('GET', rollout)
    await reload$
    const before = h.els.tuCodexCards.innerHTML
    const live$ = h.api.loadTuCodexLimits({ live: true })
    h.fail('POST')
    await live$
    expect(h.els.tuCodexCards.innerHTML).toBe(before)
    expect(h.els.tuCodexNote.textContent).toBe('tokenUsage.codex_live_failed')
  })

  it('a failed rollout reload does not hide a live card', async () => {
    const h = harness()
    const live$ = h.api.loadTuCodexLimits({ live: true })
    h.answer('POST', live)
    await live$
    const reload$ = h.api.loadTuCodexLimits()
    h.fail('GET')
    await reload$
    expect(h.els.tuCodexSection.hidden).toBe(false)
    expect(h.els.tuCodexCards.innerHTML).toContain('42')
  })

  it('page load without a click still shows the rollout reading', async () => {
    const h = harness()
    const load$ = h.api.loadTuCodexLimits()
    h.answer('GET', rollout)
    await load$
    expect(h.els.tuCodexSection.hidden).toBe(false)
    expect(h.els.tuCodexCards.innerHTML).toContain('10')
    expect(h.els.tuCodexNote.textContent).toBe('')
  })
})
