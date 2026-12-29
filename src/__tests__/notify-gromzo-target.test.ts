// SLACKNOTIFYGROMZO1218: NOTIFY_GROMZO gives the owner notifications a Gromzo route through the main agent, whatever
// the install's primary channel. 'off' (the default) changes nothing; 'fallback' takes a notification only where the
// Slack/Telegram chain would lose it, and says in front that Slack did not deliver; 'on' tries Gromzo first. The relay
// is a fake here: nothing is sent.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const settings: Record<string, string> = {}
vi.mock('../settings-store.js', () => ({ getEffectiveSettingValue: (k: string) => settings[k] ?? '' }))

const { deliverWithSlack, setOwnerRelayLang } = await import('../notify.js')
const registry = await import('../config-registry.js')

type Outcome = { slack?: 'ok' | 'fail'; telegram?: boolean; gromzo?: boolean | 'retry' }

async function run(o: Outcome) {
  const telegram = vi.fn(async () => o.telegram ?? true)
  const send = vi.fn(async () => (o.slack === 'ok' ? { ok: true } : { ok: false, error: 'boom' }))
  const gromzo = vi.fn((_t: string, _route: 'first' | 'last') => o.gromzo ?? true)
  const result = await deliverWithSlack('owner', 'a mentés nem futott le', telegram, send as never, gromzo)
  return { result, telegram, send, gromzo }
}

beforeEach(() => {
  for (const k of Object.keys(settings)) delete settings[k]
  setOwnerRelayLang(() => 'hu')
})

describe('NOTIFY_GROMZO off (the default): the chain is unchanged and Gromzo is never asked', () => {
  for (const mode of ['', 'off']) {
    it(`"${mode}": Slack fails with the Telegram fallback off -> lost (false), no Gromzo`, async () => {
      Object.assign(settings, { NOTIFY_GROMZO: mode, NOTIFY_SLACK_TARGET: 'dm', NOTIFY_TELEGRAM_FALLBACK: '0' })
      const r = await run({ slack: 'fail' })
      expect(r.result).toBe(false)
      expect(r.gromzo).not.toHaveBeenCalled()
    })
    it(`"${mode}": no Slack target, Telegram fails -> false, no Gromzo`, async () => {
      settings.NOTIFY_GROMZO = mode
      const r = await run({ telegram: false })
      expect(r.result).toBe(false)
      expect(r.gromzo).not.toHaveBeenCalled()
    })
  }
})

describe('NOTIFY_GROMZO=fallback: Gromzo only where the chain would lose the message', () => {
  beforeEach(() => { settings.NOTIFY_GROMZO = 'fallback' })

  it('no Slack target, Telegram fallback off -> Gromzo, marked, true', async () => {
    settings.NOTIFY_TELEGRAM_FALLBACK = '0'
    const r = await run({})
    expect(r.result).toBe(true)
    expect(r.telegram).not.toHaveBeenCalled()
    expect(r.gromzo).toHaveBeenCalledTimes(1)
    expect(r.gromzo.mock.calls[0][0]).toContain('(Nincs Slack-cél, a Telegram-tartalék ki van kapcsolva.) a mentés nem futott le')
  })
  it('no Slack target, Telegram fallback off, Gromzo refuses -> lost (false)', async () => {
    settings.NOTIFY_TELEGRAM_FALLBACK = '0'
    expect((await run({ gromzo: false })).result).toBe(false)
  })
  it('no Slack target, Telegram fails -> Gromzo', async () => {
    const r = await run({ telegram: false })
    expect(r.result).toBe(true)
    expect(r.gromzo.mock.calls[0][0]).toContain('(Nincs Slack-cél, és a Telegram-küldés nem ment ki.)')
  })
  it('no Slack target, Telegram delivers -> no Gromzo', async () => {
    const r = await run({ telegram: true })
    expect(r.result).toBe(true)
    expect(r.gromzo).not.toHaveBeenCalled()
  })
  it('Slack fails, Telegram fallback off -> Gromzo, marked "A Slack-értesítés nem ment ki."', async () => {
    Object.assign(settings, { NOTIFY_SLACK_TARGET: 'dm', NOTIFY_TELEGRAM_FALLBACK: '0' })
    const r = await run({ slack: 'fail' })
    expect(r.result).toBe(true)
    expect(r.telegram).not.toHaveBeenCalled()
    expect(r.gromzo.mock.calls[0][0]).toContain('(A Slack-értesítés nem ment ki.) a mentés nem futott le')
    // nothing else is left: the relay may keep it while the channel is down
    expect(r.gromzo.mock.calls[0][1]).toBe('last')
  })
  it('Slack fails, Telegram fallback off, Gromzo refuses -> lost (false)', async () => {
    Object.assign(settings, { NOTIFY_SLACK_TARGET: 'dm', NOTIFY_TELEGRAM_FALLBACK: '0' })
    expect((await run({ slack: 'fail', gromzo: false })).result).toBe(false)
  })
  it('Slack fails and the Telegram fallback fails too -> Gromzo', async () => {
    settings.NOTIFY_SLACK_TARGET = 'dm'
    const r = await run({ slack: 'fail', telegram: false })
    expect(r.result).toBe(true)
    expect(r.gromzo.mock.calls[0][0]).toContain('(A Slack-értesítés nem ment ki, és a Telegram-tartalék sem.)')
  })
  it('Slack fails, the Telegram fallback delivers -> no Gromzo', async () => {
    settings.NOTIFY_SLACK_TARGET = 'dm'
    const r = await run({ slack: 'fail', telegram: true })
    expect(r.result).toBe(true)
    expect(r.gromzo).not.toHaveBeenCalled()
  })
  it('Slack delivers -> no Gromzo, even when the Telegram copy beside it fails', async () => {
    settings.NOTIFY_SLACK_TARGET = 'dm'
    const r = await run({ slack: 'ok', telegram: false })
    expect(r.result).toBe(true)
    expect(r.gromzo).not.toHaveBeenCalled()
  })
  it('the note follows the agent-text language', async () => {
    setOwnerRelayLang(() => 'en')
    Object.assign(settings, { NOTIFY_SLACK_TARGET: 'dm', NOTIFY_TELEGRAM_FALLBACK: '0' })
    const r = await run({ slack: 'fail' })
    expect(r.gromzo.mock.calls[0][0]).toContain('(The Slack notification failed.) a mentés nem futott le')
  })
})

describe('NOTIFY_GROMZO=on: Gromzo first', () => {
  beforeEach(() => { Object.assign(settings, { NOTIFY_GROMZO: 'on', NOTIFY_SLACK_TARGET: 'dm' }) })
  it('Gromzo takes it -> true, neither Slack nor Telegram', async () => {
    const r = await run({ slack: 'ok' })
    expect(r.result).toBe(true)
    expect(r.gromzo).toHaveBeenCalledTimes(1)
    expect(r.gromzo.mock.calls[0][0]).toContain('a mentés nem futott le')
    expect(r.gromzo.mock.calls[0][0]).not.toContain('nem ment ki')
    expect(r.gromzo.mock.calls[0][1]).toBe('first')
    expect(r.send).not.toHaveBeenCalled()
    expect(r.telegram).not.toHaveBeenCalled()
  })
  it('Gromzo refuses (no Gromzo channel) -> the chain as before, Gromzo asked once', async () => {
    const r = await run({ slack: 'ok', gromzo: false })
    expect(r.result).toBe(true)
    expect(r.send).toHaveBeenCalledTimes(1)
    expect(r.gromzo).toHaveBeenCalledTimes(1)
  })
  // SLACKNOTIFYON1228: a Slack success would count as delivered, and the caller would drop its own notice.
  it('the caller keeps its own notice and the channel is down -> false, neither Slack nor Telegram', async () => {
    const r = await run({ slack: 'ok', gromzo: 'retry' })
    expect(r.result).toBe(false)
    expect(r.send).not.toHaveBeenCalled()
    expect(r.telegram).not.toHaveBeenCalled()
  })
})

describe('the NOTIFY_GROMZO registry entry', () => {
  const entry = registry.SETTINGS_REGISTRY.find((e) => e.key === 'NOTIFY_GROMZO')
  it('defaults to off, accepts only off, fallback, on', () => {
    expect(entry?.default).toBe('off')
    for (const v of ['', 'off', 'fallback', 'on']) expect(entry?.validate?.(v)).toBeNull()
    for (const v of ['1', 'yes', 'gromzo']) expect(entry?.validate?.(v)).not.toBeNull()
  })
  it('any change needs the owner (it re-routes owner notifications)', () => {
    expect(entry?.loosens?.('off', 'fallback')).toBe(true)
    expect(entry?.loosens?.('on', 'off')).toBe(true)
    expect(entry?.loosens?.('off', 'off')).toBe(false)
  })
})
