import { describe, expect, it } from 'vitest'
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
const clickSource = () => {
  const start = APP.indexOf("document.getElementById('tuCollectBtn')?.addEventListener('click', async () => {")
  if (start < 0) throw new Error('missing collect click handler')
  return APP.slice(start, APP.indexOf('\n})\n', start) + 4)
}

const t = (key: string, params?: Record<string, unknown>) => (params ? `${key}${JSON.stringify(params)}` : key)

type Pending = { url: string; method: string; respond: (data: unknown) => void; fail: () => void }

function harness() {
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
    'tuFetchDetails', 'setTimeout',
    `${declSource('tuCodexGen')}
${declSource('tuCodexCards')}
${declSource('tuCodexNote')}
${declSource('tuSelectedAgent')}
${declSource('tuDetailSearch')}
${fnSource('tuGetTimeRange')}
${fnSource('loadTokenUsage')}
${fnSource('loadTuCodexLimits')}
${fnSource('mergeTuCodexCards')}
${fnSource('renderTuCodex')}
${fnSource('renderTuCodexCard')}
${clickSource()}
return { loadTokenUsage: loadTokenUsage, loadTuCodexLimits: loadTuCodexLimits }`,
  )(
    doc, fetch, t, (s: unknown) => String(s), (a: { agent: string }) => a.agent, (x: string) => `@${x}`,
    noop, noop, noop, noop, noop, noop, noop, () => {},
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
  return { api, els, take, settle, click }
}

// one reading per call; source 'fallback' is the rollout reading, 'live' the live one
const reading = (readAt: number, used: number, extra: Record<string, unknown> = {}) => [{
  agent: 'maya', planType: 'pro', windows: [{ windowMinutes: 300, usedPercent: used, resetsAt: 9000, expired: false }],
  readAt, stale: false, source: 'fallback', ...extra,
}]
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
