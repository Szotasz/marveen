// SLACKCMD1211: POST /api/commands/dispatch with provider "slack" -- the owner's "!word" from the MAIN bot's Slack DM,
// handed over by the command hook as "/word". Reads run once SLACK_OWNER_USER_ID is set; a write runs only with the
// owner's SLACK_OWNER_COMMAND_WRITES switch on AND the dashboard's own read-back of the exact message from Slack.
// Slack is never called for real: the read-back goes through a fake fetch.
import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from 'vitest'
import { Readable } from 'node:stream'
import { initDatabase } from '../db.js'
import { registerCommand, clearCommandsForTest, type CommandContext } from '../web/commands.js'
import { dispatchForChat, dispatchForSlack, tryHandleCommands, SLACK_WRITES_OFF_REPLY, SLACK_CUSTOM_REPLY, SLACK_HELP_NOTE } from '../web/routes/commands.js'
import type { RouteContext } from '../web/routes/types.js'

const OWNER = 'U0OWNER01'
const DM = 'D0OWNERDM1'
const BOT_TOKEN = 'xoxb-rt7Qz9' // below the secret-gate's token shape on purpose

const ident = vi.hoisted(() => ({ slackOwner: 'U0OWNER01' as string | null, writes: false, token: null as string | null }))
vi.mock('../owner-identity.js', async (orig) => ({
  ...(await orig<typeof import('../owner-identity.js')>()),
  resolveOwnerIdentity: () => ({ chatId: '42', source: 'setting' }),
  readSlackOwnerSetting: () => ident.slackOwner,
  readSlackCommandWritesSetting: () => ident.writes,
}))
vi.mock('../slack-notify.js', async (orig) => ({ ...(await orig<typeof import('../slack-notify.js')>()), mainBotToken: () => ident.token }))

beforeAll(() => { initDatabase(':memory:') })

let runs = 0
let writes = 0
let seenChannel: CommandContext['channel'] | undefined

beforeEach(() => {
  clearCommandsForTest()
  runs = 0
  writes = 0
  seenChannel = undefined
  ident.slackOwner = OWNER
  ident.writes = false
  ident.token = null
  registerCommand({ name: 'status', kind: 'read', description: 'állapot', run: async (ctx) => { runs++; seenChannel = ctx.channel; await ctx.reply('minden rendben') } })
  registerCommand({ name: 'help', kind: 'read', description: 'súgó', run: async (ctx) => { await ctx.reply('LISTA') } })
  registerCommand({ name: 'model', kind: 'read', description: 'mi fut', help: () => 'MODEL SÚGÓ', run: async (ctx) => { runs++; await ctx.reply('opus fut') } })
  registerCommand({ name: 'model', kind: 'write', usage: '/model <x>', description: 'vált', matches: a => a.length > 0, run: async (ctx, a) => { writes++; await ctx.reply(`átváltva: ${a.join(' ')}`) } })
  registerCommand({ name: 'runs', kind: 'write', description: 'leállítás', usage: '/runs stop <nonce>', planned: true, matches: a => a[0] === 'stop' })
  registerCommand({ name: 'osszefoglalo', kind: 'write', source: 'custom', description: 'saját [prompt]', run: async () => { writes++ } })
})

const nowS = () => Date.now() / 1000
const freshTs = (agoS = 5) => `${Math.floor(nowS() - agoS)}.000100`

describe('dispatchForSlack: reads', () => {
  it('the owner\'s read in the DM runs through the same registry, with channel "slack"; parity with Telegram', async () => {
    const tg = await dispatchForChat('/status', '42', '42')
    const sl = await dispatchForSlack('/status', OWNER, DM, OWNER)
    expect(sl).toEqual(tg)
    expect(runs).toBe(2)
    expect(seenChannel).toBe('slack')
  })

  it('reads need no switch and no read-back', async () => {
    let asked = 0
    const r = await dispatchForSlack('/status', OWNER, DM, OWNER, { writesOn: false, evidence: async () => { asked++; return { ok: false, reason: 'not-found' } } })
    expect(r.outcome).toBe('ran')
    expect(asked).toBe(0)
  })

  it('!help carries the Slack note in front of the generated list', async () => {
    const r = await dispatchForSlack('/help', OWNER, DM, OWNER)
    expect(r.replies).toEqual([`${SLACK_HELP_NOTE}\n\nLISTA`])
  })

  it('a write command\'s ? is answered as a read, even with the switch off', async () => {
    const r = await dispatchForSlack('/model opus ?', OWNER, DM, OWNER, { writesOn: false })
    expect(r).toEqual({ handled: true, outcome: 'ran', replies: ['MODEL SÚGÓ'] })
    expect(writes).toBe(0)
  })
})

describe('dispatchForSlack: who and where (handled:false = the model gets the message untouched)', () => {
  it('another Slack user, or no SLACK_OWNER_USER_ID: nothing runs', async () => {
    expect(await dispatchForSlack('/status', 'U0SOMEONE', DM, OWNER)).toEqual({ handled: false, outcome: 'not-owner', replies: [] })
    expect(await dispatchForSlack('/status', OWNER, DM, null)).toEqual({ handled: false, outcome: 'not-owner', replies: [] })
    expect(runs).toBe(0)
  })

  it('a channel or a group DM: nothing runs, nothing is answered', async () => {
    for (const chat of ['C0CHANNEL1', 'G0GROUPDM1', '42', '']) {
      expect(await dispatchForSlack('/status', OWNER, chat, OWNER), chat).toEqual({ handled: false, outcome: 'not-dm', replies: [] })
    }
    expect(runs).toBe(0)
  })

  it('a sub-agent session (mainSession false): unchanged in v1, passed through', async () => {
    expect(await dispatchForSlack('/status', OWNER, DM, OWNER, { mainSession: false })).toEqual({ handled: false, outcome: 'not-main-session', replies: [] })
    expect(runs).toBe(0)
  })

  it('plain text and an unknown word are not handled', async () => {
    expect((await dispatchForSlack('szia', OWNER, DM, OWNER)).handled).toBe(false)
    expect(await dispatchForSlack('/kanban', OWNER, DM, OWNER)).toEqual({ handled: false, outcome: 'unknown', replies: [] })
  })

  it('a Discord-only command is not a command on Slack', async () => {
    registerCommand({ name: 'options', kind: 'read', description: 'k', channels: ['discord'], run: () => {} })
    expect((await dispatchForSlack('/options', OWNER, DM, OWNER)).handled).toBe(false)
  })
})

describe('dispatchForSlack: writes', () => {
  it('the switch off (the default): one line, nothing runs, the read-back is never asked', async () => {
    let asked = 0
    const ev = async () => { asked++; return { ok: true as const } }
    for (const deferWrites of [true, false]) {
      const r = await dispatchForSlack('/model opus 2h', OWNER, DM, OWNER, { writesOn: false, deferWrites, messageTs: freshTs(), evidence: ev })
      expect(r).toEqual({ handled: true, outcome: 'slack-writes-off', replies: [SLACK_WRITES_OFF_REPLY('model')] })
    }
    expect(SLACK_WRITES_OFF_REPLY('model')).toContain('SLACK_OWNER_COMMAND_WRITES')
    expect(asked).toBe(0)
    expect(writes).toBe(0)
  })

  it('switch on, the hook\'s first call: deferred, the read-back not used up yet', async () => {
    let asked = 0
    const r = await dispatchForSlack('/model opus 2h', OWNER, DM, OWNER, { writesOn: true, deferWrites: true, messageTs: freshTs(), evidence: async () => { asked++; return { ok: true } } })
    expect(r).toEqual({ handled: true, outcome: 'deferred', replies: [] })
    expect(asked).toBe(0)
    expect(writes).toBe(0)
  })

  it('switch on, no read-back proof: one line with the reason, nothing runs', async () => {
    const r = await dispatchForSlack('/model opus 2h', OWNER, DM, OWNER, { writesOn: true, messageTs: freshTs(), evidence: async () => ({ ok: false, reason: 'not-found' }) })
    expect(r.outcome).toBe('write-evidence-refused')
    expect(r.replies).toHaveLength(1)
    expect(r.replies[0]).toMatch(/^!model: nem futtatom, mert a Slack nem igazolta vissza az üzenetet, amiből jött \(not-found\)/)
    expect(writes).toBe(0)
  })

  it('switch on, with proof: runs once; the proof is asked with this dispatch\'s chat, ts, text and owner', async () => {
    const seen: unknown[] = []
    const ts = freshTs()
    const r = await dispatchForSlack('/model opus 2h', OWNER, DM, OWNER, { writesOn: true, messageTs: ts, now: 1234, evidence: async (q) => { seen.push(q); return { ok: true } } })
    expect(r).toEqual({ handled: true, outcome: 'ran', replies: ['átváltva: opus 2h'] })
    expect(writes).toBe(1)
    expect(seen).toEqual([{ chatId: DM, ts, text: '/model opus 2h', ownerUserId: OWNER, now: 1234 }])
  })

  it('a custom command does not run from Slack (v1), switch or no switch; one line', async () => {
    for (const writesOn of [false, true]) {
      expect(await dispatchForSlack('/osszefoglalo', OWNER, DM, OWNER, { writesOn, evidence: async () => ({ ok: true }) }))
        .toEqual({ handled: true, outcome: 'slack-custom-refused', replies: [SLACK_CUSTOM_REPLY('osszefoglalo')] })
    }
    expect(writes).toBe(0)
  })

  it('a planned write answers "planned" (nothing to run, nothing to prove)', async () => {
    const r = await dispatchForSlack('/runs stop abc', OWNER, DM, OWNER, { writesOn: false })
    expect(r.outcome).toBe('planned')
  })
})

// ---- over HTTP, with a fake Slack behind the live read-back ----

function fakeCtx(body: unknown, headers: Record<string, string> = {}) {
  const out: { status: number; body: any } = { status: 0, body: null }
  const res: any = { setHeader() { return res }, writeHead(status: number) { out.status = status; return res }, end(chunk?: string) { if (chunk) out.body = JSON.parse(chunk) } }
  const req: any = Readable.from([Buffer.from(JSON.stringify(body))])
  req.headers = headers
  const path = '/api/commands/dispatch'
  return { ctx: { req, res, path, method: 'POST', url: new URL(`http://localhost:3420${path}`), auth: { kind: 'token' } } as unknown as RouteContext, out }
}
const post = async (body: Record<string, unknown>) => {
  const c = fakeCtx(body)
  expect(await tryHandleCommands(c.ctx)).toBe(true)
  return c.out
}

type Msg = Record<string, unknown>
/** A Slack stand-in: what conversations.info / history / users.info answer, and every call recorded. */
function slackWorld(o: { message?: Msg | null; im?: Msg; user?: Msg } = {}) {
  const calls: Array<{ method: string; params: Record<string, string>; auth: string | null; url: string }> = []
  const fetchFake = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url)
    const method = u.replace('https://slack.com/api/', '')
    const params = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')))
    calls.push({ method, params, auth: new Headers(init?.headers).get('authorization'), url: u })
    const answer =
      method === 'conversations.info' ? { ok: true, channel: o.im ?? { id: DM, is_im: true, user: OWNER } }
        : method === 'conversations.history' ? { ok: true, messages: o.message === null ? [] : [o.message] }
          : method === 'users.info' ? { ok: true, user: o.user ?? { id: OWNER, is_bot: false, is_app_user: false, deleted: false } }
            : { ok: false, error: 'unknown_method' }
    return new Response(JSON.stringify(answer), { status: 200, headers: { 'Content-Type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fetchFake)
  return calls
}
afterAll(() => { vi.unstubAllGlobals() })

describe('POST /api/commands/dispatch, provider slack', () => {
  it('a read from the owner: ran; a bad or missing Slack user id is a 400', async () => {
    const ok = await post({ text: '/status', chatId: DM, provider: 'slack', userId: OWNER, messageId: freshTs() })
    expect(ok.body).toEqual({ handled: true, outcome: 'ran', replies: ['minden rendben'] })
    for (const userId of [undefined, '42', 'péter', 'u0owner01']) {
      expect((await post({ text: '/status', chatId: DM, provider: 'slack', userId })).status, String(userId)).toBe(400)
    }
  })

  it('the Slack owner comes from SLACK_OWNER_USER_ID only: unset -> not handled; the Telegram owner chat is no Slack owner', async () => {
    ident.slackOwner = null
    expect((await post({ text: '/status', chatId: DM, provider: 'slack', userId: OWNER })).body.handled).toBe(false)
    ident.slackOwner = OWNER
    expect((await post({ text: '/status', chatId: '42', provider: 'slack', userId: OWNER })).body).toEqual({ handled: false, outcome: 'not-dm', replies: [] })
    expect(runs).toBe(0)
  })

  it('a write with the switch off: refused, Slack never asked', async () => {
    const calls = slackWorld()
    ident.token = BOT_TOKEN
    const r = await post({ text: '/model opus 2h', chatId: DM, provider: 'slack', userId: OWNER, messageId: freshTs() })
    expect(r.body.outcome).toBe('slack-writes-off')
    expect(calls).toEqual([])
    expect(writes).toBe(0)
  })

  it('switch on, the shared token and a well-formed body, but no bot token to read back with: refused (no-token)', async () => {
    ident.writes = true
    const r = await post({ text: '/model opus 2h', chatId: DM, provider: 'slack', userId: OWNER, messageId: freshTs() })
    expect(r.body.outcome).toBe('write-evidence-refused')
    expect(r.body.replies[0]).toContain('no-token')
    expect(writes).toBe(0)
  })

  it('switch on, read back from Slack: runs ONCE; the same message a second time is refused (already-used)', async () => {
    ident.writes = true
    ident.token = BOT_TOKEN
    const ts = freshTs()
    const calls = slackWorld({ message: { ts, user: OWNER, type: 'message', text: '!model opus 2h' } })
    const first = await post({ text: '/model opus 2h', chatId: DM, provider: 'slack', userId: OWNER, messageId: ts })
    expect(first.body).toEqual({ handled: true, outcome: 'ran', replies: ['átváltva: opus 2h'] })
    expect(writes).toBe(1)
    expect(calls.map(c => c.method)).toEqual(['conversations.info', 'conversations.history', 'users.info'])
    expect(calls[1].params).toEqual({ channel: DM, latest: ts, oldest: ts, inclusive: 'true', limit: '1' })
    // the token only ever in the Authorization header, never in the URL or the body
    for (const c of calls) {
      expect(c.auth).toBe(`Bearer ${BOT_TOKEN}`)
      expect(c.url + JSON.stringify(c.params)).not.toContain(BOT_TOKEN)
    }
    const again = await post({ text: '/model opus 2h', chatId: DM, provider: 'slack', userId: OWNER, messageId: ts })
    expect(again.body.outcome).toBe('write-evidence-refused')
    expect(again.body.replies[0]).toContain('already-used')
    expect(writes).toBe(1)
  })

  it.each([
    ['a bot wrote it (bot_id)', { message: { user: OWNER, bot_id: 'B01', text: '!model opus 2h' } }, 'not-owner'],
    ['someone else wrote it', { message: { user: 'U0SOMEONE', text: '!model opus 2h' } }, 'not-owner'],
    ['an edited message', { message: { user: OWNER, text: '!model opus 2h', edited: { user: OWNER, ts: '1.0' } } }, 'edited'],
    ['other text than dispatched', { message: { user: OWNER, text: '!model haiku 2h' } }, 'text-mismatch'],
    ['no such message (e.g. a thread reply)', { message: null }, 'not-found'],
    ['not the owner\'s IM', { message: { user: OWNER, text: '!model opus 2h' }, im: { id: DM, is_im: true, user: 'U0SOMEONE' } }, 'not-owner-dm'],
    ['the owner account is a bot user', { message: { user: OWNER, text: '!model opus 2h' }, user: { id: OWNER, is_bot: true } }, 'owner-not-human'],
  ])('switch on, refused with one line and nothing run: %s', async (_label, world, reason) => {
    ident.writes = true
    ident.token = BOT_TOKEN
    const ts = freshTs()
    const w = world as { message?: Msg | null; im?: Msg; user?: Msg }
    slackWorld({ ...w, message: w.message === null ? null : { ts, ...w.message } })
    const r = await post({ text: '/model opus 2h', chatId: DM, provider: 'slack', userId: OWNER, messageId: ts })
    expect(r.body.outcome).toBe('write-evidence-refused')
    expect(r.body.replies).toHaveLength(1)
    expect(r.body.replies[0]).toContain(`(${reason})`)
    expect(writes).toBe(0)
  })

  it('the Telegram path is unchanged: no provider -> the Telegram owner chat decides, the Slack fields are ignored', async () => {
    const r = await post({ text: '/status', chatId: '42', userId: OWNER })
    expect(r.body).toEqual({ handled: true, outcome: 'ran', replies: ['minden rendben'] })
    const notOwner = await post({ text: '/status', chatId: DM, userId: OWNER })
    expect(notOwner.body).toEqual({ handled: false, outcome: 'not-owner', replies: [] })
  })
})
