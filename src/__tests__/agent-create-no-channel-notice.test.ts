import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

// CREATEOVERVIEW1219: a new agent opens on its Overview, not on the Channel tab: a channel is optional, and the
// footer's Delete read there as if it deleted the channel. A notice on the Overview says no channel is connected,
// with a button to the Channel tab and a close. Only the create shows it (agent-create-autostart.test.ts): an agent
// left without a channel on purpose is not nagged on every open. Runs the shipped app.js listeners.

const read = (p: string) => readFileSync(new URL(`../../web/${p}`, import.meta.url), 'utf-8')
const APP = read('app.js')
const HTML = read('index.html')
const CSS = read('style.css')

function block(start: string, end: string): string {
  const i = APP.indexOf(start)
  expect(i, start).toBeGreaterThan(-1)
  return APP.slice(i, APP.indexOf(end, i) + end.length)
}
const HIDE = "document.getElementById('agentNoChannelNotice').hidden = true"

function page() {
  const clicks: Record<string, () => void> = {}
  const notice = { hidden: false }
  const tabs: string[] = []
  const document = {
    getElementById: (id: string) => (id === 'agentNoChannelNotice' ? notice : { addEventListener: (_: string, fn: () => void) => { clicks[id] = fn } }),
  }
  const src = ['agentNoChannelConnect', 'agentNoChannelClose']
    .map(id => block(`document.getElementById('${id}').addEventListener('click'`, '\n})\n')).join('\n')
  new Function('document', 'switchAgentTab', src)(document, (t: string) => { tabs.push(t) })
  return { clicks, notice, tabs }
}

describe('the "no channel" notice of a new agent', () => {
  it('the button opens the Channel tab; the notice stays until a channel is connected or it is closed', () => {
    const p = page()
    p.clicks.agentNoChannelConnect()
    expect(p.tabs).toEqual(['channel'])
    expect(p.notice.hidden).toBe(false)
  })

  it('the close hides it and stays on the Overview', () => {
    const p = page()
    p.clicks.agentNoChannelClose()
    expect(p.notice.hidden).toBe(true)
    expect(p.tabs).toEqual([])
  })

  it('every open of the shared detail window starts without it, the main agent\'s too', () => {
    for (const start of ['async function openAgentDetail(agentName) {', 'async function openMarveenDetail() {']) {
      const body = block(start, '\n}\n')
      expect(body.split(HIDE).length - 1, start).toBe(1)
      // Before the window shows, so a leftover never flashes.
      expect(body.indexOf(HIDE)).toBeLessThan(body.indexOf('openModal(agentDetailOverlay)'))
    }
  })

  it('sits on the Overview tab, hidden in the page, and its display rule honours [hidden]', () => {
    const overview = HTML.slice(HTML.indexOf('id="tabOverview"'), HTML.indexOf('id="tabSettings"'))
    const tag = overview.match(/<div[^>]*id="agentNoChannelNotice"[^>]*>/)?.[0] ?? ''
    expect(tag).toContain(' hidden')
    expect(tag).toContain('tg-notice')
    expect(CSS).toContain('.tg-notice[hidden] { display: none; }')
const close = overview.match(/<button[^>]*id="agentNoChannelClose"[^>]*>/)?.[0] ?? ''
    expect(close).toContain('data-i18n-aria-label="common.btn.close"')
  })

  it('both languages carry the texts, with no dash', () => {
    for (const l of ['hu', 'en']) {
      const src = read(`lang/${l}.js`)
      for (const k of ['agents.no_channel.text', 'agents.no_channel.connect']) {
        const m = src.match(new RegExp(`'${k.replaceAll('.', '\\.')}':\\s*'([^']+)'`))
        expect(m?.[1], `${l} ${k}`).toBeTruthy()
        expect(m![1]).not.toMatch(/[\u2013\u2014]/)
        expect(HTML).toContain(`data-i18n="${k}"`)
      }
    }
  })
})
