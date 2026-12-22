// SLACKNOTIFYGROMZO1218: the half-finished-build branch (the Slack module does not load) with NOTIFY_GROMZO=fallback:
// Gromzo takes what would be lost, marked; with Telegram allowed, it takes only what Telegram did not deliver.
import { beforeEach, describe, it, expect, vi } from 'vitest'

const SETTINGS = vi.hoisted(() => ({ v: {} as Record<string, string> }))
vi.mock('../settings-store.js', () => ({ getEffectiveSettingValue: (k: string) => SETTINGS.v[k] ?? '' }))
vi.mock('../slack-notify.js', () => { throw new Error('dist/slack-notify.js missing') })

const { deliverWithSlack } = await import('../notify.js')

beforeEach(() => { SETTINGS.v = { NOTIFY_SLACK_TARGET: 'dm', NOTIFY_GROMZO: 'fallback' } })

describe('Slack module load failure with NOTIFY_GROMZO=fallback', () => {
  it('Telegram fallback off -> Gromzo, marked, true', async () => {
    SETTINGS.v.NOTIFY_TELEGRAM_FALLBACK = '0'
    const telegram = vi.fn(async () => true)
    const gromzo = vi.fn((_t: string, _k: boolean) => true)
    expect(await deliverWithSlack('owner', 'x', telegram, undefined, gromzo)).toBe(true)
    expect(telegram).not.toHaveBeenCalled()
    expect(gromzo.mock.calls[0][0]).toContain('(A Slack-értesítés nem ment ki: a Slack-modul nem tölthető be.) x')
  })
  it('Telegram fallback off, Gromzo refuses -> lost (false)', async () => {
    SETTINGS.v.NOTIFY_TELEGRAM_FALLBACK = '0'
    expect(await deliverWithSlack('owner', 'x', vi.fn(async () => true), undefined, () => false)).toBe(false)
  })
  it('Telegram fails -> Gromzo', async () => {
    const gromzo = vi.fn((_t: string, _k: boolean) => true)
    expect(await deliverWithSlack('owner', 'x', vi.fn(async () => false), undefined, gromzo)).toBe(true)
    expect(gromzo.mock.calls[0][0]).toContain('(A Slack-értesítés nem ment ki, és a Telegram-tartalék sem.) x')
  })
  it('Telegram delivers -> no Gromzo', async () => {
    const gromzo = vi.fn((_t: string, _k: boolean) => true)
    expect(await deliverWithSlack('owner', 'x', vi.fn(async () => true), undefined, gromzo)).toBe(true)
    expect(gromzo).not.toHaveBeenCalled()
  })
})
