// SLACKCMD1211: the write evidence of a Slack owner command is Slack's own copy of the message, read back by the
// dashboard with the main bot token (src/web/slack-command-evidence.ts). Every check is exercised against a fake
// SlackCall; nothing reaches Slack.
import { describe, it, expect, beforeAll, beforeEach } from 'vitest'
import { initDatabase } from '../db.js'
import { SlackRateLimited, type SlackCall } from '../approval-slack.js'
import { checkSlackWriteEvidence, slackStoredCommandText, normalizeDispatchedText, liveSlackCommandCaller, SLACK_WRITE_EVIDENCE_REPLY, type SlackEvidenceRequest,
  checkSlackOwnerDm, clearSlackOwnerDmCacheForTest, isSingleLineSlackCommand } from '../web/slack-command-evidence.js'

const OWNER = 'U0OWNER01'
const DM = 'D0OWNERDM1'
const NOW = 1765450000_000
const TS = '1765449990.000100' // 10 s before NOW

beforeAll(() => { initDatabase(':memory:') })

type Msg = Record<string, unknown>
function world(o: { im?: Msg; info?: Msg; history?: Msg; message?: Msg | null; user?: Msg; users?: Msg; throwOn?: string; err?: Error } = {}) {
  const calls: Array<[string, Record<string, unknown>]> = []
  const call: SlackCall = async (method, body) => {
    calls.push([method, body])
    if (o.throwOn === method) throw o.err ?? new Error('boom')
    if (method === 'conversations.info') return o.info ?? { ok: true, channel: o.im ?? { id: DM, is_im: true, user: OWNER } }
    if (method === 'conversations.history') return o.history ?? { ok: true, messages: o.message === null ? [] : [o.message ?? { ts: TS, user: OWNER, type: 'message', text: '!model opus 2h' }] }
    if (method === 'users.info') return o.users ?? { ok: true, user: o.user ?? { id: OWNER, is_bot: false, is_app_user: false, deleted: false } }
    return { ok: false, error: 'unknown_method' }
  }
  return { call, calls }
}
const req = (over: Partial<SlackEvidenceRequest> = {}): SlackEvidenceRequest => ({ chatId: DM, ts: TS, text: '/model opus 2h', ownerUserId: OWNER, now: NOW, ...over })
/** A claim that records and always grants, so a test can see it was (not) reached. */
function claimSpy(grant = true) {
  const seen: unknown[] = []
  return { seen, claim: (c: string, m: string, n: number) => { seen.push([c, m, n]); return grant } }
}

describe('checkSlackWriteEvidence', () => {
  it('a fresh, unedited, plain owner message in the owner\'s IM with the same text: ok, claimed once with (chat, ts, now)', async () => {
    const w = world()
    const c = claimSpy()
    expect(await checkSlackWriteEvidence(req(), w.call, c.claim)).toEqual({ ok: true })
    expect(c.seen).toEqual([[DM, TS, NOW]])
    expect(w.calls.map(([m]) => m)).toEqual(['conversations.info', 'conversations.history', 'users.info'])
    expect(w.calls[1][1]).toEqual({ channel: DM, latest: TS, oldest: TS, inclusive: true, limit: 1 })
  })

  it.each([
    ['no ts', req({ ts: null }), {}, 'no-message-id'],
    ['a ts that is not a Slack ts', req({ ts: '7' }), {}, 'no-message-id'],
    ['a channel id', req({ chatId: 'C0CHANNEL1' }), {}, 'not-dm'],
    ['a group DM id', req({ chatId: 'G0GROUPDM1' }), {}, 'not-dm'],
    ['older than 10 minutes', req({ now: NOW + 11 * 60_000 }), {}, 'too-old'],
    ['from the future', req({ now: NOW - 5 * 60_000 }), {}, 'too-old'],
    ['conversations.info fails (e.g. missing_scope)', req(), { info: { ok: false, error: 'missing_scope' } }, 'slack-error'],
    ['not an IM', req(), { im: { id: DM, is_im: false, user: OWNER } }, 'not-owner-dm'],
    ['the IM of another user', req(), { im: { id: DM, is_im: true, user: 'U0SOMEONE' } }, 'not-owner-dm'],
    ['history fails', req(), { history: { ok: false, error: 'not_in_channel' } }, 'slack-error'],
    ['no such message (a thread reply is not in the history)', req(), { message: null }, 'not-found'],
    ['another message came back', req(), { message: { ts: '1765449991.000100', user: OWNER, text: '!model opus 2h' } }, 'not-found'],
    ['another user wrote it', req(), { message: { ts: TS, user: 'U0SOMEONE', text: '!model opus 2h' } }, 'not-owner'],
    ['a bot posted it as the owner id', req(), { message: { ts: TS, user: OWNER, bot_id: 'B01', text: '!model opus 2h' } }, 'not-owner'],
    ['an app posted it', req(), { message: { ts: TS, user: OWNER, app_id: 'A01', text: '!model opus 2h' } }, 'not-owner'],
    ['a subtype (e.g. a thread broadcast)', req(), { message: { ts: TS, user: OWNER, subtype: 'thread_broadcast', text: '!model opus 2h' } }, 'not-owner'],
    ['edited', req(), { message: { ts: TS, user: OWNER, text: '!model opus 2h', edited: { user: OWNER, ts: '1765449995.000000' } } }, 'edited'],
    ['other text', req(), { message: { ts: TS, user: OWNER, text: '!model opus keep' } }, 'text-mismatch'],
    ['no text', req(), { message: { ts: TS, user: OWNER } }, 'text-mismatch'],
    ['users.info fails', req(), { users: { ok: false, error: 'user_not_found' } }, 'slack-error'],
    ['the owner is a bot', req(), { user: { id: OWNER, is_bot: true } }, 'owner-not-human'],
    ['the owner is an app user', req(), { user: { id: OWNER, is_app_user: true } }, 'owner-not-human'],
    ['the owner account is deleted', req(), { user: { id: OWNER, deleted: true } }, 'owner-not-human'],
    ['a rate limit', req(), { throwOn: 'conversations.history', err: new SlackRateLimited(30) }, 'rate-limited'],
    ['a network error', req(), { throwOn: 'conversations.info', err: new TypeError('fetch failed') }, 'slack-error'],
  ])('refused, and the message is not claimed: %s', async (_label, r, w, reason) => {
    const c = claimSpy()
    expect(await checkSlackWriteEvidence(r, world(w as Parameters<typeof world>[0]).call, c.claim)).toEqual({ ok: false, reason })
    expect(c.seen).toEqual([])
  })

  // Review F2: the hook passes only a single-line "!word" (or "/word") as a command; the read-back holds the stored
  // message to the same rule, so a multi-line owner message cannot be run by posting the dispatch with its text.
  it.each([
    ['a second line', '!stop\nnem, csak kérdezem'],
    ['a carriage return', '!stop\rnem'],
    ['a Unicode line separator', '!stop\u2028nem'],
    ['a paragraph separator', '!stop a\u2029b'],
    ['no command prefix', 'stop now'],
    ['a bot suffix the hook does not take', '!stop@marveen now'],
    ['"! word" with a space', '! stop now'],
  ])('the stored message is not a single-line command: not-a-command, not claimed (%s)', async (_label, stored) => {
    const c = claimSpy()
    const dispatched = stored.startsWith('!') ? `/${stored.slice(1)}` : stored
    const r = await checkSlackWriteEvidence(req({ text: dispatched }), world({ message: { ts: TS, user: OWNER, text: stored } }).call, c.claim)
    expect(r).toEqual({ ok: false, reason: 'not-a-command' })
    expect(c.seen).toEqual([])
  })

  it('a single line passes the shape check, with or without arguments, "!" or a literal "/"', () => {
    for (const t of ['/stop', '/stop a b', '/model opus 2h', '/stop\ta']) expect(isSingleLineSlackCommand(t), t).toBe(true)
    for (const t of ['/stop\n', 'x/stop', '/1stop', '/']) expect(isSingleLineSlackCommand(t), JSON.stringify(t)).toBe(false)
    expect(isSingleLineSlackCommand(slackStoredCommandText('  !stop a &amp; b  '))).toBe(true)
  })

  it('without a bot token there is nothing to read back with: no-token', async () => {
    expect(await checkSlackWriteEvidence(req(), null, claimSpy().claim)).toEqual({ ok: false, reason: 'no-token' })
  })

  it('single use against the real table: the second check of the same message is already-used', async () => {
    const w = world()
    const ts = '1765449991.000300'
    const m = { ts, user: OWNER, text: '!model opus 2h' }
    expect(await checkSlackWriteEvidence(req({ ts }), world({ message: m }).call)).toEqual({ ok: true })
    expect(await checkSlackWriteEvidence(req({ ts }), world({ message: m }).call)).toEqual({ ok: false, reason: 'already-used' })
    expect(w.calls).toEqual([])
  })

  it('the text is compared unescaped, with "!" read as "/" (Slack stores & < > escaped)', async () => {
    expect(slackStoredCommandText('  !stop a &amp; b &lt;x&gt;  ')).toBe('/stop a & b <x>')
    expect(normalizeDispatchedText('/stop a &amp;amp; b &lt;x&gt;')).toBe('/stop a & b <x>')
    expect(slackStoredCommandText('/status')).toBe('/status')
    const m = { ts: TS, user: OWNER, text: '!stop a &amp; b' }
    expect(await checkSlackWriteEvidence(req({ text: '/stop a & b', ts: '1765449992.000100' }), world({ message: { ...m, ts: '1765449992.000100' } }).call, claimSpy().claim)).toEqual({ ok: true })
  })

  it('the refusal lines: one line each, naming the reason', () => {
    expect(SLACK_WRITE_EVIDENCE_REPLY('model', 'too-old')).toMatch(/^!model: ez az üzenet már túl régi/)
    expect(SLACK_WRITE_EVIDENCE_REPLY('model', 'already-used')).toMatch(/already-used/)
    expect(SLACK_WRITE_EVIDENCE_REPLY('stop', 'not-owner')).toMatch(/^!stop: nem futtatom, mert a Slack nem igazolta vissza .*\(not-owner\)/)
    for (const r of ['too-old', 'already-used', 'edited'] as const) expect(SLACK_WRITE_EVIDENCE_REPLY('model', r)).not.toContain('\n')
  })
})

// Review F1: the IM check alone binds every command (reads too) to the owner's IM, cached per (owner, chat).
describe('checkSlackOwnerDm', () => {
  beforeEach(() => { clearSlackOwnerDmCacheForTest() })
  const asked = (w: ReturnType<typeof world>) => w.calls.map(([m, b]) => [m, b])

  it('the owner\'s IM: ok, and remembered (the second check makes no call and needs no token)', async () => {
    const w = world()
    let gets = 0
    const get = () => { gets++; return w.call }
    expect(await checkSlackOwnerDm(DM, OWNER, get)).toEqual({ ok: true })
    expect(await checkSlackOwnerDm(DM, OWNER, () => null)).toEqual({ ok: true })
    expect(asked(w)).toEqual([['conversations.info', { channel: DM }]])
    expect(gets).toBe(1)
  })

  it.each([
    ['the IM of another user', { im: { id: DM, is_im: true, user: 'U0SOMEONE' } }],
    ['not an IM', { im: { id: DM, is_im: false, user: OWNER } }],
    ['another channel came back', { im: { id: 'D0ELSEWHR1', is_im: true, user: OWNER } }],
    ['no user named', { im: { id: DM, is_im: true } }],
  ])('refused as not-owner-dm, and remembered: %s', async (_label, w) => {
    const ww = world(w as Parameters<typeof world>[0])
    expect(await checkSlackOwnerDm(DM, OWNER, () => ww.call)).toEqual({ ok: false, reason: 'not-owner-dm' })
    expect(await checkSlackOwnerDm(DM, OWNER, () => ww.call)).toEqual({ ok: false, reason: 'not-owner-dm' })
    expect(ww.calls).toHaveLength(1)
  })

  it.each([
    ['Slack says not ok', { info: { ok: false, error: 'missing_scope' } }, 'slack-error'],
    ['a network error', { throwOn: 'conversations.info', err: new TypeError('fetch failed') }, 'slack-error'],
    ['a rate limit', { throwOn: 'conversations.info', err: new SlackRateLimited(30) }, 'rate-limited'],
  ])('refused and NOT remembered (asked again next time): %s', async (_label, w, reason) => {
    const ww = world(w as Parameters<typeof world>[0])
    expect(await checkSlackOwnerDm(DM, OWNER, () => ww.call)).toEqual({ ok: false, reason })
    expect(await checkSlackOwnerDm(DM, OWNER, () => world().call)).toEqual({ ok: true })
  })

  it('no token: no-token; not a 1:1 DM id: not-dm without asking Slack', async () => {
    expect(await checkSlackOwnerDm(DM, OWNER, () => null)).toEqual({ ok: false, reason: 'no-token' })
    const w = world()
    for (const chat of ['C0CHANNEL1', 'G0GROUPDM1', '42', '']) expect(await checkSlackOwnerDm(chat, OWNER, () => w.call)).toEqual({ ok: false, reason: 'not-dm' })
    expect(w.calls).toEqual([])
  })

  it('remembered per owner: a changed SLACK_OWNER_USER_ID is asked again', async () => {
    const w = world()
    expect(await checkSlackOwnerDm(DM, OWNER, () => w.call)).toEqual({ ok: true })
    expect(await checkSlackOwnerDm(DM, 'U0NEWOWNER', () => w.call)).toEqual({ ok: false, reason: 'not-owner-dm' })
    expect(w.calls).toHaveLength(2)
  })
})

describe('liveSlackCommandCaller', () => {
  it('no token -> no caller; with one, the read methods go form-encoded with the token only in the header', async () => {
    expect(liveSlackCommandCaller(null)).toBeNull()
    const seen: Array<{ url: string; init: RequestInit }> = []
    const orig = globalThis.fetch
    globalThis.fetch = (async (url: string, init: RequestInit) => { seen.push({ url, init }); return new Response(JSON.stringify({ ok: true }), { status: 200 }) }) as typeof fetch
    try {
      const call = liveSlackCommandCaller('xoxb-secret-1')!
      expect(await call('conversations.history', { channel: DM, latest: TS, inclusive: true, limit: 1 })).toEqual({ ok: true })
    } finally { globalThis.fetch = orig }
    expect(seen).toHaveLength(1)
    expect(seen[0].url).toBe('https://slack.com/api/conversations.history')
    expect(new Headers(seen[0].init.headers).get('authorization')).toBe('Bearer xoxb-secret-1')
    expect(new Headers(seen[0].init.headers).get('content-type')).toMatch(/^application\/x-www-form-urlencoded/)
    expect(String(seen[0].init.body)).toBe(`channel=${DM}&latest=${TS}&inclusive=true&limit=1`)
    expect(seen[0].url + String(seen[0].init.body)).not.toContain('xoxb-secret-1')
    expect(seen[0].init.signal).toBeInstanceOf(AbortSignal)
  })
})
