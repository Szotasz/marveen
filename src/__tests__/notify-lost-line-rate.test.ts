// NOTIFYLOSTLINERATE1219: a caller that tries again every minute must not write an ELVESZETT line every minute. Only the
// line is thinned: the first loss of a run is written at once and in full, then one summary with the count per hour, and
// one closing line when the route delivers again. The sends, their number and their results stay as they were.
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'

const SETTINGS = vi.hoisted(() => ({ v: {} as Record<string, string> }))
const READY = vi.hoisted(() => ({ v: false }))
const PROVIDER = vi.hoisted(() => ({ v: 'telegram' }))
const SLACK = vi.hoisted(() => ({ result: { ok: false, error: 'http_500' } as { ok: boolean; error?: string }, calls: 0 }))
const LOG = vi.hoisted(() => ({ lines: [] as { level: string; obj: Record<string, unknown>; msg: string }[] }))
vi.mock('../settings-store.js', () => ({ getEffectiveSettingValue: (k: string) => SETTINGS.v[k] ?? '' }))
vi.mock('../slack-notify.js', () => ({ sendSlackNotification: async () => { SLACK.calls++; return SLACK.result } }))
vi.mock('../web/main-gromzo-launch.js', async (orig) => ({ ...(await orig<object>()), mainGromzoPrimaryReady: () => READY.v }))
vi.mock('../config.js', async (orig) => {
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  return { ...(await orig<object>()), get CHANNEL_PROVIDER() { return PROVIDER.v }, CHANNEL_TOKEN: '', CHANNEL_CHAT_ID: '', ALERT_CHAT_ID: '', STORE_DIR: mkdtempSync(join(tmpdir(), 'lost-line-')) }
})
vi.mock('../logger.js', async (orig) => {
  const a = await orig<typeof import('../logger.js')>()
  const wrap = Object.create(a.logger)
  for (const level of ['error', 'warn']) {
    wrap[level] = (...args: unknown[]) => { LOG.lines.push({ level, obj: (args.length > 1 ? args[0] : {}) as Record<string, unknown>, msg: String(args[args.length - 1]) }) }
  }
  return { ...a, logger: wrap }
})

const { deliverWithSlack, flushGromzoPendingOwnerAlerts,notifyChannel, notifyOwner, notifyOwnerFromOutbox, noteOwnPendingAlertsAtShutdown, setGromzoMainLive, setOwnerRelaySink } = await import('../notify.js')

const MIN = 60_000
const lost = () => LOG.lines.filter((l) => l.level === 'error' && l.msg.includes('ELVESZETT'))
const recovered = () => LOG.lines.filter((l) => l.msg.includes('HELYREALLT'))
const quota = () => notifyOwner('AI-keret 91%', { kind: 'quota-notice' }, { keepWhenDown: false })
const NO_TARGET = { NOTIFY_GROMZO: 'fallback', NOTIFY_TELEGRAM_FALLBACK: '0' }
const SLACK_DOWN = { ...NO_TARGET, NOTIFY_SLACK_TARGET: 'dm' }

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-30T10:00:00Z') })
  PROVIDER.v = 'telegram'
  // the runs live in the module: a delivery on both routes closes what an earlier test left open
  SETTINGS.v = { ...SLACK_DOWN, NOTIFY_TELEGRAM: '0' }; SLACK.result = { ok: true }
  await notifyOwner('x'); await notifyChannel('x')
  // and so do the alerts an earlier test had kept while the channel was down
  READY.v = true; setGromzoMainLive(true); setOwnerRelaySink(() => true); flushGromzoPendingOwnerAlerts()
  SLACK.result = { ok: false, error: 'http_500' }; SLACK.calls = 0; READY.v = false
  setGromzoMainLive(false); setOwnerRelaySink(null); LOG.lines.length = 0
})
afterEach(() => { vi.useRealTimers() })

/** One try per minute, `n` tries, the first one now. */
async function everyMinute(n: number, send: () => Promise<boolean>): Promise<boolean[]> {
  const results: boolean[] = []
  for (let i = 0; i < n; i++) {
    results.push(await send())
    vi.setSystemTime(Date.now() + MIN)
  }
  return results
}

describe('the ELVESZETT line of a sender that tries again every minute', () => {
  it('the first loss is written at once, with the reason, the alert kind and the Slack error', async () => {
    SETTINGS.v = SLACK_DOWN
    expect(await quota()).toBe(false)
    expect(lost()).toEqual([{
      level: 'error',
      obj: { kind: 'owner', why: 'slack_failed', alert: 'quota-notice', agent: null, target: 'dm', error: 'http_500' },
      msg: 'Ertesites ELVESZETT: a Slack-kuldes bukott, a Telegram-tartalek ki van kapcsolva (NOTIFY_TELEGRAM_FALLBACK=0)',
    }])
  })

  it('then one summary per hour with the count; every try is still sent and still reports false', async () => {
    SETTINGS.v = SLACK_DOWN
    const results = await everyMinute(121, quota)
    expect(results).toEqual(Array(121).fill(false))
    expect(SLACK.calls).toBe(121)
    expect(lost().map((l) => [l.obj.lost, l.obj.lostTotal])).toEqual([[undefined, undefined], [60, 61], [60, 121]])
    expect(lost()[1].msg).toContain('a Slack-kuldes bukott')
    expect(lost()[1].msg).toContain('osszesites')
  })

  it('no summary before the hour is over', async () => {
    SETTINGS.v = NO_TARGET
    await everyMinute(60, quota)
    expect(lost()).toHaveLength(1)
    await quota()
    expect(lost()).toHaveLength(2)
  })

  it('another reason writes its own first line: no target, then a failing Slack, then another Slack error', async () => {
    SETTINGS.v = NO_TARGET
    await everyMinute(2, quota)
    SETTINGS.v = SLACK_DOWN
    await everyMinute(2, quota)
    SLACK.result = { ok: false, error: 'no_slack_token' }
    await everyMinute(2, quota)
    expect(lost().map((l) => [l.obj.why, l.obj.error])).toEqual([['no_target', undefined], ['slack_failed', 'http_500'], ['slack_failed', 'no_slack_token']])
  })

  it('another alert kind, another agent and the other route each write their own first line', async () => {
    SETTINGS.v = NO_TARGET
    const all = async () => {
      await quota()
      await notifyOwnerFromOutbox('limit', { kind: 'limit-monitor' })
      await notifyChannel('stuck', { kind: 'stuck', agent: 'a' })
      await notifyChannel('stuck', { kind: 'stuck', agent: 'b' })
      return notifyOwner('stuck', { kind: 'stuck', agent: 'a' })
    }
    await everyMinute(3, all)
    expect(lost().map((l) => [l.obj.kind, l.obj.alert, l.obj.agent])).toEqual([
      ['owner', 'quota-notice', null], ['owner', 'limit-monitor', null], ['alert', 'stuck', 'a'], ['alert', 'stuck', 'b'], ['owner', 'stuck', 'a'],
    ])
  })

  it('a notification whose caller names no kind is written every time', async () => {
    SETTINGS.v = NO_TARGET
    await notifyOwner('heartbeat')
    await notifyOwner('security event')
    expect(lost()).toHaveLength(2)
    expect(lost().every((l) => !l.msg.includes('osszesites'))).toBe(true)
  })
})

describe('the closing line', () => {
  it('Slack delivers again: one line with the number of lost sends per run, and the next loss is a first line again', async () => {
    SETTINGS.v = { ...SLACK_DOWN, NOTIFY_TELEGRAM: '0' }
    await everyMinute(5, quota)
    await notifyOwner('no kind')
    SLACK.result = { ok: true }
    expect(await quota()).toBe(true)
    expect(recovered()).toHaveLength(1)
    expect(recovered()[0].obj).toMatchObject({ kind: 'owner', lost: 6, runs: [{ alert: 'quota-notice', lost: 5 }, { alert: null, lost: 1 }] })
    expect(await quota()).toBe(true)
    expect(recovered()).toHaveLength(1)
    SLACK.result = { ok: false, error: 'http_500' }
    LOG.lines.length = 0
    await quota()
    expect(lost()).toHaveLength(1)
    expect(lost()[0].obj.lost).toBeUndefined()
  })

  it('a delivery on the other route does not close the run', async () => {
    SETTINGS.v = SLACK_DOWN
    await quota()
    SLACK.result = { ok: true }
    await notifyChannel('alert')
    expect(recovered()).toHaveLength(0)
  })

  it('the Gromzo channel is down: a KEPT alert is no recovery; once it lives, the next one closes the run', async () => {
    SETTINGS.v = NO_TARGET
    READY.v = true
    setOwnerRelaySink(() => true)
    await everyMinute(5, async () => {
      expect(await notifyOwner('kept')).toBe(true)
      return quota()
    })
    expect(recovered()).toHaveLength(0)
    expect(lost()).toHaveLength(1)
    setGromzoMainLive(true)
    expect(await quota()).toBe(true)
    expect(recovered().map((l) => l.obj.lost)).toEqual([5])
  })

  it('the Telegram fallback switched back on: a send Telegram took closes the run, one it did not take leaves it open', async () => {
    SETTINGS.v = NO_TARGET
    await everyMinute(3, quota)
    SETTINGS.v = {}
    expect(await deliverWithSlack('owner', 'x', async () => false)).toBe(false)
    expect(recovered()).toHaveLength(0)
    expect(await deliverWithSlack('owner', 'x', async () => true)).toBe(true)
    expect(recovered().map((l) => l.obj.lost)).toEqual([3])
  })

  it('the same on a gromzo install: kept while the channel is down is no recovery, relayed is', async () => {
    PROVIDER.v = 'gromzo'
    setOwnerRelaySink(() => true)
    SETTINGS.v = NO_TARGET
    await everyMinute(3, quota)
    SETTINGS.v = {}
    expect(await notifyOwner('kept')).toBe(true)
    expect(recovered()).toHaveLength(0)
    READY.v = true; setGromzoMainLive(true)
    expect(await notifyOwner('relayed')).toBe(true)
    expect(recovered().map((l) => l.obj.lost)).toEqual([3])
  })

  it("NOTIFY_GROMZO switched to 'on' with a live channel closes the run too", async () => {
    SETTINGS.v = NO_TARGET
    await everyMinute(3, quota)
    SETTINGS.v = { ...NO_TARGET, NOTIFY_GROMZO: 'on' }
    READY.v = true; setGromzoMainLive(true); setOwnerRelaySink(() => true)
    expect(await quota()).toBe(true)
    expect(recovered().map((l) => l.obj.lost)).toEqual([3])
  })
})

it('shutdown writes what no line has counted yet, once', async () => {
  SETTINGS.v = NO_TARGET
  await quota()
  noteOwnPendingAlertsAtShutdown()
  expect(lost()).toHaveLength(1)
  await everyMinute(4, quota)
  noteOwnPendingAlertsAtShutdown()
  noteOwnPendingAlertsAtShutdown()
  expect(lost().map((l) => l.obj.lost)).toEqual([undefined, 4])
})
