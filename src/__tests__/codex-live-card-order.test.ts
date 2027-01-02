import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'

// The token usage Codex card, driven from web/app.js: the real loadTokenUsage, loadTuCodexLimits and the real
// Collect click handler, run against a small DOM stub and a fetch stub where each request is answered by the test.

const APP = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')
// from the start of the declaration line, so a leading "async" is kept
const fnSource = (name: string) => {
  const i = APP.indexOf(`function ${name}(`)
  if (i < 0) throw new Error(`missing ${name}`)
  const start = APP.lastIndexOf('\n', i) + 1
  return APP.slice(start, APP.indexOf('\n}\n', i) + 2)
}
const declSource = (name: string) => {
  const line = APP.split('\n').find((l) => l.startsWith(`let ${name} `) || l.startsWith(`const ${name} `))
  if (!line) throw new Error(`missing ${name}`)
  return line
}
// The names added by the draw-time and agent-list fix are absent from the code before it. The check that the new
// tests fail there runs the same file against that code, so a missing name is empty source, not a thrown error.
const optional = (get: () => string) => { try { return get() } catch { return '' } }
const clickSource = () => {
  const start = APP.indexOf("document.getElementById('tuCollectBtn')?.addEventListener('click', async () => {")
  if (start < 0) throw new Error('missing collect click handler')
  return APP.slice(start, APP.indexOf('\n})\n', start) + 4)
}

const t = (key: string, params?: Record<string, unknown>) => (params ? `${key}${JSON.stringify(params)}` : key)

type Pending = { url: string; method: string; respond: (data: unknown) => void; fail: () => void }

function harness() {
  // the timer callbacks the page registers (the once-a-minute card redraw); the test fires them
  const ticks: Array<() => void> = []
  const els: Record<string, any> = {
    tuCodexSection: { hidden: true },
    tuCodexCards: { innerHTML: '' },
    tuCodexNote: { textContent: '' },
    tuPeriod: { value: '7d' },
    tuCollectBtn: {
      disabled: false,
      textContent: '',
      listener: undefined as undefined | (() => Promise<void>),
      addEventListener(_event: string, fn: () => Promise<void>) { this.listener = fn },
    },
  }
  const doc = { getElementById: (id: string) => els[id] ?? null }
  const pending: Pending[] = []
  const fetch = (url: string, opts: { method?: string } = {}) => {
    const method = opts.method ?? 'GET'
    // the other token usage requests are answered at once with empty data
    if (/\/api\/token-usage\/(summary|timeline|model-dist|tool-stats)/.test(url)) {
      return Promise.resolve({ ok: true, json: async () => (url.includes('summary') ? [] : {}) })
    }
    return new Promise((resolve, reject) => {
      pending.push({
        url,
        method,
        respond: (data) => resolve({ ok: true, json: async () => data }),
        fail: () => reject(new TypeError('network down')),
      })
    })
  }
  const noop = () => {}
  const api = new Function(
    'document', 'fetch', 't', 'escapeHtml', 'chatDisplayName', 'tuFormatLocalDate', 'tuAssignColors',
    'renderTuSummary', 'renderTuTimeline', 'renderTuBudgetCards', 'renderTuModelDist', 'renderTuToolStats',
    'tuFetchDetails', 'setTimeout', 'setInterval',
    `${declSource('tuCodexGen')}
${declSource('tuCodexCards')}
${declSource('tuCodexNote')}
${optional(() => declSource('tuCodexReq'))}
${optional(() => declSource('tuCodexSetReq'))}
${optional(() => declSource('tuCodexTick'))}
${optional(() => declSource('TU_CODEX_STALE_AFTER_SEC'))}
${optional(() => declSource('TU_CODEX_TICK_MS'))}
${declSource('tuSelectedAgent')}
${declSource('tuDetailSearch')}
${fnSource('tuGetTimeRange')}
${fnSource('loadTokenUsage')}
${fnSource('loadTuCodexLimits')}
${optional(() => fnSource('tuCodexView'))}
${fnSource('mergeTuCodexCards')}
${fnSource('renderTuCodex')}
${fnSource('renderTuCodexCard')}
${clickSource()}
return { loadTokenUsage: loadTokenUsage, loadTuCodexLimits: loadTuCodexLimits }`,
  )(
    doc, fetch, t, (s: unknown) => String(s), (a: { agent: string }) => a.agent, (x: string) => `@${x}`,
    noop, noop, noop, noop, noop, noop, noop, () => {}, (fn: () => void) => { ticks.push(fn); return ticks.length },
  ) as {
    loadTokenUsage: () => Promise<void>
    loadTuCodexLimits: (opts?: { live?: boolean; gen?: number }) => Promise<void>
  }
  // the oldest pending request with this method and URL part; the test answers it
  const take = (method: string, part: string): Pending => {
    const i = pending.findIndex((p) => p.method === method && p.url.includes(part))
    if (i < 0) throw new Error(`no pending ${method} ${part}`)
    return pending.splice(i, 1)[0]
  }
  const settle = () => new Promise((r) => setTimeout(r, 0))
  // the real Collect click: the live Codex read beside the collect, then the token usage reload
  const click = async () => {
    const listener = els.tuCollectBtn.listener
    if (!listener) throw new Error('no click handler')
    const done = listener()
    take('POST', '/api/token-usage/collect').respond({ inserted: 0 })
    await settle()
    return done
  }
  const tick = () => { for (const fn of ticks) fn() }
  return { api, els, take, settle, click, tick }
}

// The fake clock: the reading ages below are measured from here (seconds: 4000).
const NOW_SEC = 4000
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW_SEC * 1000) })
afterEach(() => { vi.useRealTimers() })

// one agent's row as the server sends it; source 'fallback' is the rollout reading, 'live' the live one
const row = (agent: string, readAt: number, used: number, extra: Record<string, unknown> = {}) => ({
  agent, planType: 'pro', windows: [{ windowMinutes: 300, usedPercent: used, resetsAt: 9000, expired: false }],
  readAt, stale: false, source: 'fallback', ...extra,
})
// one reading per call: the answer for maya alone
const reading = (readAt: number, used: number, extra: Record<string, unknown> = {}) => [row('maya', readAt, used, extra)]
const live = (readAt: number, used: number) => reading(readAt, used, { source: 'live', stale: false })
const liveFailed = (readAt: number, used: number) => reading(readAt, used, { liveError: 'failed' })
const pct = (n: number) => `"pct":${n}`
const shown = (h: ReturnType<typeof harness>) => h.els.tuCodexCards.innerHTML as string

describe('Codex card: the live result stays, whichever finishes first', () => {
  it('live finishes first, the rollout reading arrives later: the live result stays', async () => {
    const h = harness()
    const live$ = h.api.loadTuCodexLimits({ live: true })
    const reload$ = h.api.loadTuCodexLimits()
    h.take('POST', 'codex-limits').respond(live(3000, 42))
    await live$
    h.take('GET', 'codex-limits').respond(reading(1000, 10))
    await reload$
    expect(shown(h)).toContain(pct(42))
    expect(shown(h)).not.toContain(pct(10))
    expect(shown(h)).toContain('tokenUsage.codex_live_at')
  })

  it('the rollout reading finishes first, live arrives later: the live result replaces it', async () => {
    const h = harness()
    const live$ = h.api.loadTuCodexLimits({ live: true })
    const reload$ = h.api.loadTuCodexLimits()
    h.take('GET', 'codex-limits').respond(reading(1000, 10))
    await reload$
    expect(shown(h)).toContain(pct(10))
    h.take('POST', 'codex-limits').respond(live(3000, 42))
    await live$
    expect(shown(h)).toContain(pct(42))
    expect(shown(h)).not.toContain(pct(10))
  })
})

describe('a whole live failure (the POST itself)', () => {
  it.each([['the POST fails first', true], ['the GET finishes first', false]])('keeps the card and the failure note (%s)', async (_name, postFirst) => {
    const h = harness()
    const load$ = h.api.loadTuCodexLimits()
    h.take('GET', 'codex-limits').respond(reading(1000, 10))
    await load$
    const done = h.click()
    await h.settle()
    const post = h.take('POST', 'codex-limits')
    const get = h.take('GET', 'codex-limits')
    if (postFirst) {
      post.fail()
      await h.settle()
      get.respond(reading(2000, 12))
    } else {
      get.respond(reading(2000, 12))
      await h.settle()
      post.fail()
    }
    await done
    await h.settle()
    expect(h.els.tuCodexSection.hidden).toBe(false)
    expect(shown(h)).toContain(pct(12))
    expect(shown(h)).not.toContain(pct(10))
    expect(h.els.tuCodexNote.textContent).toBe('tokenUsage.codex_live_failed')
  })

  it('a failed POST and a failed reload keep the card visible with the note', async () => {
    const h = harness()
    const load$ = h.api.loadTuCodexLimits()
    h.take('GET', 'codex-limits').respond(reading(1000, 10))
    await load$
    const done = h.click()
    await h.settle()
    h.take('POST', 'codex-limits').fail()
    h.take('GET', 'codex-limits').fail()
    await done
    await h.settle()
    expect(h.els.tuCodexSection.hidden).toBe(false)
    expect(shown(h)).toContain(pct(10))
    expect(h.els.tuCodexNote.textContent).toBe('tokenUsage.codex_live_failed')
  })

  it('on an empty page a failed POST still shows the note; a failed plain load hides the section', async () => {
    const h = harness()
    const failedLoad$ = h.api.loadTuCodexLimits()
    h.take('GET', 'codex-limits').fail()
    await failedLoad$
    expect(h.els.tuCodexSection.hidden).toBe(true)

    const done = h.click()
    await h.settle()
    h.take('POST', 'codex-limits').fail()
    h.take('GET', 'codex-limits').respond([])
    await done
    await h.settle()
    expect(h.els.tuCodexSection.hidden).toBe(false)
    expect(shown(h)).toBe('')
    expect(h.els.tuCodexNote.textContent).toBe('tokenUsage.codex_live_failed')
  })
})

describe('a per-row live failure survives a plain reload', () => {
  it.each([['the POST first', true], ['the GET first', false]])('keeps the "failed" line (%s)', async (_name, postFirst) => {
    const h = harness()
    const load$ = h.api.loadTuCodexLimits()
    h.take('GET', 'codex-limits').respond(reading(1000, 10))
    await load$
    const live$ = h.api.loadTuCodexLimits({ live: true })
    const reload$ = h.api.loadTuCodexLimits()
    if (postFirst) {
      h.take('POST', 'codex-limits').respond(liveFailed(1000, 10))
      await live$
      h.take('GET', 'codex-limits').respond(reading(1000, 10))
      await reload$
    } else {
      h.take('GET', 'codex-limits').respond(reading(1000, 10))
      await reload$
      h.take('POST', 'codex-limits').respond(liveFailed(1000, 10))
      await live$
    }
    expect(shown(h)).toContain('tokenUsage.codex_live_err.failed')
    expect(h.els.tuCodexNote.textContent).toBe('tokenUsage.codex_live_partial')
  })
})

describe('a late first-round reload after a second Collect click', () => {
  it.each([['the stale reply arrives before the second replies', true], ['the stale reply arrives after them', false]])('is dropped (%s)', async (_name, staleFirst) => {
    const h = harness()
    // first click: its reload (generation 1) is left pending on purpose
    const first = h.click()
    await h.settle()
    h.take('POST', 'codex-limits').respond(live(500, 5))
    await first
    const staleGet = h.take('GET', 'codex-limits')

    // second click, while the first reload is still out
    const second = h.click()
    await h.settle()
    const secondPost = h.take('POST', 'codex-limits')
    const secondGet = h.take('GET', 'codex-limits')
    // the stale reply is even newer than the live result: only the generation check can drop it
    if (staleFirst) staleGet.respond(reading(4000, 77))
    secondPost.respond(live(3000, 42))
    secondGet.respond(reading(2500, 30))
    await second
    await h.settle()
    if (!staleFirst) staleGet.respond(reading(4000, 77))
    await h.settle()
    expect(shown(h)).toContain(pct(42))
    expect(shown(h)).not.toContain(pct(77))
    expect(shown(h)).not.toContain(pct(10))
    expect(shown(h)).not.toContain(pct(5))
    expect(shown(h)).not.toContain(pct(30))
  })
})

describe('later loads: a newer reading wins, an older one does not', () => {
  it.each([
    ['a newer reading replaces the live result', 4000, 55, 55],
    ['an older reading leaves the live result', 2000, 7, 42],
  ])('page navigation: %s', async (_name, readAt, used, expected) => {
    const h = harness()
    const first = h.api.loadTuCodexLimits({ live: true })
    h.take('POST', 'codex-limits').respond(live(3000, 42))
    await first

    const nav = h.api.loadTokenUsage()
    await h.settle()
    h.take('GET', 'codex-limits').respond(reading(readAt, used))
    await nav
    await h.settle()
    expect(shown(h)).toContain(pct(expected))
    if (expected !== used) expect(shown(h)).not.toContain(pct(used))
  })

  it('a filter change after a Collect click reloads without losing the newer live result', async () => {
    const h = harness()
    const done = h.click()
    await h.settle()
    h.take('POST', 'codex-limits').respond(live(3000, 42))
    h.take('GET', 'codex-limits').respond(reading(1000, 10))
    await done
    await h.settle()
    const filter = h.api.loadTokenUsage()
    await h.settle()
    h.take('GET', 'codex-limits').respond(reading(1500, 11))
    await filter
    await h.settle()
    expect(shown(h)).toContain(pct(42))
    expect(shown(h)).not.toContain(pct(11))
  })
})

describe('the error line follows the latest live attempt, the value follows readAt', () => {
  it.each([['the live POST finishes first', true], ['the reload GET finishes first', false]])('a failed attempt with an older fallback reading keeps its reason (%s)', async (_name, postFirst) => {
    const h = harness()
    const first = h.click()
    await h.settle()
    h.take('POST', 'codex-limits').respond(live(3000, 42))
    h.take('GET', 'codex-limits').respond(reading(1000, 10))
    await first
    await h.settle()
    expect(shown(h)).toContain(pct(42))

    // second click: the live attempt fails with an older fallback reading
    const done = h.click()
    await h.settle()
    const post = h.take('POST', 'codex-limits')
    const get = h.take('GET', 'codex-limits')
    if (postFirst) {
      post.respond(liveFailed(1000, 10))
      await h.settle()
      get.respond(reading(1000, 10))
    } else {
      get.respond(reading(1000, 10))
      await h.settle()
      post.respond(liveFailed(1000, 10))
    }
    await done
    await h.settle()
    expect(shown(h)).toContain(pct(42))
    expect(shown(h)).not.toContain(pct(10))
    expect(shown(h)).toContain('tokenUsage.codex_live_err.failed')
    expect(h.els.tuCodexNote.textContent).toBe('tokenUsage.codex_live_partial')
  })

  it.each([['the live POST finishes first', true], ['the reload GET finishes first', false]])('the next successful live attempt clears the error (%s)', async (_name, postFirst) => {
    const h = harness()
    const first = h.click()
    await h.settle()
    h.take('POST', 'codex-limits').respond(live(3000, 42))
    h.take('GET', 'codex-limits').respond(reading(1000, 10))
    await first
    await h.settle()

    const failed = h.click()
    await h.settle()
    h.take('POST', 'codex-limits').respond(liveFailed(1000, 10))
    h.take('GET', 'codex-limits').respond(reading(1000, 10))
    await failed
    await h.settle()
    expect(shown(h)).toContain('tokenUsage.codex_live_err.failed')

    // third click succeeds with a newer live reading
    const ok = h.click()
    await h.settle()
    const post = h.take('POST', 'codex-limits')
    const get = h.take('GET', 'codex-limits')
    if (postFirst) {
      post.respond(live(5000, 50))
      await h.settle()
      get.respond(reading(1000, 10))
    } else {
      get.respond(reading(1000, 10))
      await h.settle()
      post.respond(live(5000, 50))
    }
    await ok
    await h.settle()
    expect(shown(h)).toContain(pct(50))
    expect(shown(h)).not.toContain(pct(42))
    expect(shown(h)).not.toContain('tokenUsage.codex_live_err.failed')
    expect(h.els.tuCodexNote.textContent).toBe('')
  })

  it('a newer plain reading after a failed attempt keeps the error line until the next live attempt', async () => {
    const h = harness()
    const load$ = h.api.loadTuCodexLimits({ live: true })
    h.take('POST', 'codex-limits').respond(liveFailed(1000, 10))
    await load$
    const reload$ = h.api.loadTuCodexLimits()
    h.take('GET', 'codex-limits').respond(reading(4000, 55))
    await reload$
    expect(shown(h)).toContain(pct(55))
    expect(shown(h)).toContain('tokenUsage.codex_live_err.failed')
  })
})

describe('the plain load without a click', () => {
  it('still shows the rollout reading', async () => {
    const h = harness()
    const load$ = h.api.loadTuCodexLimits()
    h.take('GET', 'codex-limits').respond(reading(1000, 10))
    await load$
    expect(h.els.tuCodexSection.hidden).toBe(false)
    expect(shown(h)).toContain(pct(10))
    expect(h.els.tuCodexNote.textContent).toBe('')
  })
})

// The server's stale and expired flags are only true at the moment of the answer. The card derives them from
// readAt and resetsAt when it is drawn (thresholds: CODEX_STALE_AFTER_SEC and resetsAt <= now on the server).
describe('expired and stale are worked out when the card is drawn', () => {
  it('a window that resets while the page is open turns expired on the next redraw', async () => {
    const h = harness()
    const load$ = h.api.loadTuCodexLimits()
    h.take('GET', 'codex-limits').respond(reading(3000, 42))
    await load$
    expect(shown(h)).toContain(pct(42))
    expect(shown(h)).not.toContain('tokenUsage.codex_expired')

    // resetsAt is 9000: at 9000 the server would call the window reset (resetsAt <= now)
    vi.setSystemTime(9000 * 1000)
    h.tick()
    expect(shown(h)).toContain('tokenUsage.codex_expired')
    expect(shown(h)).not.toContain(pct(42))
  })

  it('a plain reload of the same reading redraws it with the current flags, not the ones it was first shown with', async () => {
    const h = harness()
    const first$ = h.api.loadTuCodexLimits()
    h.take('GET', 'codex-limits').respond(reading(3000, 42))
    await first$
    expect(shown(h)).toContain(pct(42))

    vi.setSystemTime(9001 * 1000)
    const reload$ = h.api.loadTuCodexLimits()
    // the same readAt, answered after the reset: the server now marks the window expired
    h.take('GET', 'codex-limits').respond([{ ...row('maya', 3000, 42), windows: [{ windowMinutes: 300, usedPercent: 42, resetsAt: 9000, expired: true }] }])
    await reload$
    expect(shown(h)).toContain('tokenUsage.codex_expired')
    expect(shown(h)).not.toContain(pct(42))
  })

  it('a reading turns stale after an hour, live or rollout, and not before (the server threshold is "more than 3600 s")', async () => {
    const h = harness()
    const load$ = h.api.loadTuCodexLimits({ live: true })
    h.take('POST', 'codex-limits').respond(live(3000, 42))
    await load$
    expect(shown(h)).toContain('tokenUsage.codex_live_at')

    vi.setSystemTime((3000 + 3600) * 1000)
    h.tick()
    expect(shown(h)).not.toContain('tokenUsage.codex_stale')

    vi.setSystemTime((3000 + 3600 + 1) * 1000)
    h.tick()
    expect(shown(h)).toContain('tokenUsage.codex_stale')
    expect(shown(h)).not.toContain('tokenUsage.codex_live_at')
  })

  it('the age is taken in whole seconds, as the server takes it: 3600.5 s old is not stale yet', async () => {
    const h = harness()
    const load$ = h.api.loadTuCodexLimits({ live: true })
    h.take('POST', 'codex-limits').respond(live(3000, 42))
    await load$

    // now is 6600.5 s: the server floors it to 6600, so the age is 3600, not above the threshold
    vi.setSystemTime((3000 + 3600) * 1000 + 500)
    h.tick()
    expect(shown(h)).not.toContain('tokenUsage.codex_stale')
    expect(shown(h)).toContain('tokenUsage.codex_live_at')

    vi.setSystemTime((3000 + 3600) * 1000 + 1000)
    h.tick()
    expect(shown(h)).toContain('tokenUsage.codex_stale')
  })
})

describe('the agent list follows the latest answer', () => {
  it('an agent missing from the newest answer leaves the card', async () => {
    const h = harness()
    const first$ = h.api.loadTuCodexLimits()
    h.take('GET', 'codex-limits').respond([row('maya', 1000, 10), row('ubul', 1000, 20)])
    await first$
    expect(shown(h)).toContain(pct(10))
    expect(shown(h)).toContain(pct(20))

    const second$ = h.api.loadTuCodexLimits()
    h.take('GET', 'codex-limits').respond([row('maya', 1000, 10)])
    await second$
    expect(shown(h)).toContain(pct(10))
    expect(shown(h)).not.toContain(pct(20))
  })

  it.each([['the newer answer arrives first', true], ['the older answer arrives first', false]])('an older answer that arrives late does not bring a dropped agent back (%s)', async (_name, newerFirst) => {
    const h = harness()
    const older$ = h.api.loadTuCodexLimits()
    const newer$ = h.api.loadTuCodexLimits()
    const older = h.take('GET', 'codex-limits')
    const newer = h.take('GET', 'codex-limits')
    if (newerFirst) {
      newer.respond([row('maya', 1000, 10)])
      await newer$
      older.respond([row('maya', 1000, 10), row('ubul', 1000, 20)])
      await older$
    } else {
      older.respond([row('maya', 1000, 10), row('ubul', 1000, 20)])
      await older$
      newer.respond([row('maya', 1000, 10)])
      await newer$
    }
    await h.settle()
    expect(shown(h)).toContain(pct(10))
    expect(shown(h)).not.toContain(pct(20))
  })

  it('a failed plain request erases no agent', async () => {
    const h = harness()
    const first$ = h.api.loadTuCodexLimits()
    h.take('GET', 'codex-limits').respond([row('maya', 1000, 10), row('ubul', 1000, 20)])
    await first$
    const failed$ = h.api.loadTuCodexLimits()
    h.take('GET', 'codex-limits').fail()
    await failed$
    expect(shown(h)).toContain(pct(10))
    expect(shown(h)).toContain(pct(20))
  })
})
