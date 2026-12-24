import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

// KANBANAGINGBADGE1219: the "⏳ 24d" badge lay absolutely positioned over the card title, "d"/"h" were English in the
// Hungarian UI too, and its tooltip never showed (pointer-events: none) and would have read "{date}" (wrong parameter).

const read = (p: string) => readFileSync(new URL(`../../web/${p}`, import.meta.url), 'utf-8')
const APP = read('app.js')
const CSS = read('style.css')
const fn = (name: string) => { const i = APP.indexOf(`function ${name}(`); expect(i, name).toBeGreaterThan(-1); return APP.slice(i, APP.indexOf('\n}\n', i) + 2) }
const NOW = Date.UTC(2026, 11, 19, 12) / 1000

function aging(lang: 'hu' | 'en', card: Record<string, unknown>, tooltip?: string) {
  const window: Record<string, any> = { _marveen: { kanbanAging: { warnH: 12, cautionH: 48, criticalH: 168, warnColor: '#aaa', cautionColor: '#bbb', criticalColor: '#ccc' } } }
  const ctx = vm.createContext({
    window, _lang: lang,
    Date: class extends Date { static now() { return NOW * 1000 } },
    escapeHtml: (s: unknown) => String(s), safeCssColor: (s: unknown) => String(s),
  })
  vm.runInContext(read(`lang/${lang}.js`), ctx)
  const dict = Object.values(window).find(v => v && typeof v === 'object' && 'kanban.aging.tooltip' in (v[lang] ?? v)) as any
  ;(ctx as any).t = (k: string, p: Record<string, unknown> = {}) => String(tooltip && k === 'kanban.aging.tooltip' ? tooltip : (dict[lang] ?? dict)[k]).replace(/\{(\w+)\}/g, (m, n) => (n in p ? String(p[n]) : m))
  vm.runInContext(`${fn('escapeAttr')}\n${fn('formatDurationShort')}\n${fn('kanbanAging')}\n${fn('kanbanAgingBadge')}\nglobalThis.run = (c) => { const a = kanbanAging(c); return a && { ...a, html: kanbanAgingBadge(c) } }`, ctx)
  return (ctx as any).run({ status: 'planned', ...card }) as { level: string; html: string } | null
}
const text = (html: string) => html.replace(/<[^>]*>/g, '')
const H = 3600

describe('the age badge of a kanban card', () => {
  it('shows days and hours in the language of the dashboard', () => {
    expect(text(aging('hu', { last_status_at: NOW - 24 * 24 * H })!.html)).toBe('⏳ 24n')
    expect(text(aging('en', { last_status_at: NOW - 24 * 24 * H })!.html)).toBe('⏳ 24d')
    expect(text(aging('hu', { last_status_at: NOW - 13 * H })!.html)).toBe('⏳ 13ó')
    expect(text(aging('en', { last_status_at: NOW - 13 * H })!.html)).toBe('⏳ 13h')
  })

  it('its tooltip has the real date in it, written as the language of the dashboard writes it', () => {
    for (const [lang, says] of [['hu', /^Utolsó státuszváltás: 2026\. /], ['en', /^Last status change: \d{1,2}\/\d{1,2}\/2026/]] as const) {
      const title = /title="([^"]*)"/.exec(aging(lang, { last_status_at: NOW - 100 * H })!.html)![1]
      expect(title).toMatch(says)
      expect(title).not.toContain('{')
    }
  })

  it('a quote in the tooltip text stays inside the attribute', () => {
    const html = aging('en', { last_status_at: NOW - 100 * H }, 'Moved "here" {date}')!.html
    expect(html).toContain('title="Moved &quot;here&quot; ')
  })

  it('counts from the last status change, not from a later edit', () => {
    const badge = aging('en', { last_status_at: NOW - 24 * 24 * H, updated_at: NOW - H })!
    expect(badge.level).toBe('critical')
    expect(text(badge.html)).toBe('⏳ 24d')
  })

  it('the levels and the cards without a badge are as before', () => {
    const level = (h: number) => aging('hu', { last_status_at: NOW - h * H })?.level
    expect([11, 12, 47, 48, 167, 168].map(level)).toEqual([undefined, 'warn', 'warn', 'caution', 'caution', 'critical'])
    expect(aging('hu', { last_status_at: NOW - 500 * H, status: 'done' })).toBeNull()
    expect(aging('hu', { last_status_at: null, updated_at: NOW - 50 * H })!.level).toBe('caution')
  })

  it('it takes its own room beside the title: it floats before it, and can be hovered', () => {
    const card = fn('createCardEl')
    expect(card, 'the coloured stripe of the card').toContain('el.dataset.aging = aging.level')
    const badge = card.indexOf('${kanbanAgingBadge(card)}')
    expect(badge).toBeGreaterThan(-1)
    expect(badge).toBeLessThan(card.indexOf('<div class="kanban-card-title">'))
    const rule = /^\.kanban-card-aging-badge \{([^}]*)\}/m.exec(CSS)![1]
    expect(rule).toMatch(/float:\s*right/)
    expect(rule, 'the right margin is the room of the ⚡ button').toMatch(/margin:\s*2px 24px 0 8px/)
    expect(rule).not.toMatch(/position:\s*absolute|pointer-events/)
  })
})
