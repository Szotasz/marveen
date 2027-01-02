// the Token Monitor's Codex section. Page load reads the rollout files only; the live check runs only from
// an explicit collect click. The card renderer is evaluated out of the shipped web/app.js.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const APP = readFileSync(join(__dirname, '../../web/app.js'), 'utf-8')
const HTML = readFileSync(join(__dirname, '../../web/index.html'), 'utf-8')
const HU = readFileSync(join(__dirname, '../../web/lang/hu.js'), 'utf-8')
const EN = readFileSync(join(__dirname, '../../web/lang/en.js'), 'utf-8')

describe('the Codex section of the Token Monitor', () => {
  it('the page has the note line and the collect button, and no separate Codex Refresh button', () => {
    expect(HTML).toContain('id="tuCodexNote"')
    expect(HTML).toContain('id="tuCollectBtn"')
    expect(HTML).not.toContain('tuCodexRefreshBtn')
    expect(APP).not.toContain('tuCodexRefreshBtn')
  })

  it('page load and polling call the rollout reading only; the live call is the collect handler', () => {
    const calls = (APP.match(/loadTuCodexLimits\([^)]*\)/g) ?? []).filter((c) => c !== 'loadTuCodexLimits(opts = {})')
    expect(calls.length).toBeGreaterThan(0)
    // the page load passes the generation captured by loadTokenUsage; only the collect click passes live
    for (const c of calls) {
      if (c === 'loadTuCodexLimits()' || c === 'loadTuCodexLimits({ gen: codexGen })') continue
      expect(c).toBe('loadTuCodexLimits({ live: true, gen: tuCodexGen })')
    }
    const live = APP.match(/loadTuCodexLimits\(\{ live: true, gen: tuCodexGen \}\)/g) ?? []
    expect(live).toHaveLength(1)
    // the one live call sits inside the collect handler
    const collect = APP.match(/getElementById\('tuCollectBtn'\)\?\.addEventListener\('click'[\s\S]*?\n\}\)\n/)
    if (!collect) throw new Error('collect handler not found')
    expect(collect[0]).toContain('loadTuCodexLimits({ live: true, gen: tuCodexGen })')
    expect(collect[0]).toContain("fetch('/api/token-usage/collect'")
  })

  it('a failed live read cannot fail the collect: the live promise is caught and collect has its own try', () => {
    const collect = APP.match(/getElementById\('tuCollectBtn'\)\?\.addEventListener\('click'[\s\S]*?\n\}\)\n/)
    if (!collect) throw new Error('collect handler not found')
    expect(collect[0]).toMatch(/const live = loadTuCodexLimits\(\{ live: true, gen: tuCodexGen \}\)\.catch\(\(\) => \{\}\)/)
    expect(collect[0]).toMatch(/try \{[\s\S]*?collect_done[\s\S]*?\} catch \{[\s\S]*?collect_error/)
    expect(collect[0]).toContain('await live')
  })

  it('the live request is a POST, the page read is a GET, both to the same route', () => {
    expect(APP).toContain("fetch('/api/token-usage/codex-limits', { method: 'POST', cache: 'no-store' })")
    expect(APP).toContain("fetch('/api/token-usage/codex-limits', { cache: 'no-store' })")
  })

  it('every reason key the card can show exists in both languages', () => {
    const keys = [...APP.matchAll(/'tokenUsage\.codex_live_err\.' \+ a\.liveError/g)]
    expect(keys).toHaveLength(1)
    const reasons = ['no_login', 'unsafe', 'login_changed', 'timeout', 'protocol', 'invalid', 'failed']
    for (const r of reasons) {
      expect(HU).toContain(`'tokenUsage.codex_live_err.${r}':`)
      expect(EN).toContain(`'tokenUsage.codex_live_err.${r}':`)
    }
    for (const k of ['codex_live_at', 'codex_live_error', 'codex_live_partial', 'codex_live_failed']) {
      expect(HU).toContain(`'tokenUsage.${k}':`)
      expect(EN).toContain(`'tokenUsage.${k}':`)
    }
    for (const k of ['codex_refresh', 'codex_refreshing']) {
      expect(HU).not.toContain(`'tokenUsage.${k}':`)
      expect(EN).not.toContain(`'tokenUsage.${k}':`)
    }
  })

  it('the card shows a live reading with its time, and a failed live check with its reason under the stale rollout reading', () => {
    const fn = APP.match(/function renderTuCodexCard\(a\) \{[\s\S]*?\n\}\n/)
    if (!fn) throw new Error('renderTuCodexCard not found')
    const t = (k: string, p?: Record<string, unknown>) => (p ? `${k}|${JSON.stringify(p)}` : k)
    const render = new Function('t', 'chatDisplayName', 'escapeHtml', 'tuFormatLocalDate',
      `${fn[0]}; return renderTuCodexCard`)(
      t, (x: string) => x, (x: string) => x, (x: number) => `T${x}`)
    const base = { agent: 'agent-a', planType: 'team', windows: [{ windowMinutes: 300, usedPercent: 12, resetsAt: 1798000000, expired: false }] }

    const live = render({ ...base, readAt: 1798000100, stale: false, source: 'live' })
    expect(live).toContain('tokenUsage.codex_live_at|{"time":"T1798000100"}')
    expect(live).not.toContain('codex_live_error')

    const failed = render({ ...base, readAt: 1797990000, stale: true, source: 'fallback', liveError: 'timeout' })
    expect(failed).toContain('tokenUsage.codex_stale|{"time":"T1797990000"}')
    expect(failed).toContain('tokenUsage.codex_live_error|{"reason":"tokenUsage.codex_live_err.timeout"}')
  })
})
