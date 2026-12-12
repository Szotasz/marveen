// SLACKCMD1211: POST /api/commands/dispatch with provider "slack" -- the owner's "!word" from the MAIN bot's Slack DM,
// handed over by the command hook as "/word". Reads run once SLACK_OWNER_USER_ID is set; a write runs only with the
// owner's SLACK_OWNER_COMMAND_WRITES switch on AND the dashboard's own read-back of the exact message from Slack.
// Slack is never called for real: the read-back goes through a fake fetch.
// Review F1: every Slack command, a read too, runs only in a chat Slack says is the owner's IM (conversations.info,
// cached per chat). The unit tests below inject that check (ownerDmOk); the HTTP tests run the live one on the fake.
import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from 'vitest'
import { Readable } from 'node:stream'
import { initDatabase } from '../db.js'
import { registerCommand, clearCommandsForTest, type CommandContext } from '../web/commands.js'
import { dispatchForChat, dispatchForSlack as dispatchForSlackRaw, tryHandleCommands, SLACK_WRITES_OFF_REPLY, SLACK_CUSTOM_REPLY, SLACK_HELP_NOTE } from '../web/routes/commands.js'
import { clearSlackOwnerDmCacheForTest, type SlackOwnerDmCheck } from '../web/slack-command-evidence.js'
import type { RouteContext } from '../web/routes/types.js'

const OWNER = 'U0OWNER01'
const DM = 'D0OWNERDM1'
const OTHER_DM = 'D0OTHERDM9' // the main bot's DM with someone else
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

/** The owner-IM check as Slack would answer it for DM, recording what it was asked. */
let dmAsked: Array<[string, string]> = []
const ownerDmOk: SlackOwnerDmCheck = async (chatId, owner) => {
  dmAsked.push([chatId, owner])
  return chatId === DM && owner === OWNER ? { ok: true } : { ok: false, reason: 'not-owner-dm' }
}
/** dispatchForSlack with the owner-IM check injected (the HTTP tests below run the live one). */
const dispatchForSlack = (...[text, userId, chatId, owner, opts]: Parameters<typeof dispatchForSlackRaw>) =>
  dispatchForSlackRaw(text, userId, chatId, owner, { ownerDm: ownerDmOk, ...opts })

let runs = 0
let writes = 0
let seenChannel: CommandContext['channel'] | undefined

beforeEach(() => {
  clearCommandsForTest()
  runs = 0
  writes = 0
  seenChannel = undefined
  dmAsked = []
  clearSlackOwnerDmCacheForTest()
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

// Review F3: Slack's entities are decoded once, server-side, before the command runs.
describe('dispatchForSlack: Slack\'s HTML escaping in the arguments', () => {
  let seenArgs: string[][] = []
  beforeEach(() => {
    seenArgs = []
    registerCommand({ name: 'echo', kind: 'read', description: 'visszhang', run: async (ctx, a) => { seenArgs.push(a); await ctx.reply(a.join(' ')) } })
  })

  it('&amp; &lt; &gt; reach the command decoded, once or twice escaped; Telegram keeps the text as typed', async () => {
    expect((await dispatchForSlack('/echo a &amp; b &lt;x&gt;', OWNER, DM, OWNER)).replies).toEqual(['a & b <x>'])
    expect((await dispatchForSlack('/echo a &amp;amp; b', OWNER, DM, OWNER)).replies).toEqual(['a & b'])
    expect(seenArgs).toEqual([['a', '&', 'b', '<x>'], ['a', '&', 'b']])
    expect((await dispatchForChat('/echo a &amp; b', '42', '42')).replies).toEqual(['a &amp; b'])
  })

  it('a write: the read-back is asked with the decoded text, and the command runs on that same text', async () => {
    registerCommand({ name: 'stop', kind: 'write', description: 'fagyasztás', run: async (ctx, a) => { writes++; await ctx.reply(`ok: ${a.join(' ')}`) } })
    const seen: string[] = []
    const r = await dispatchForSlack('/stop a &amp; b', OWNER, DM, OWNER, { writesOn: true, messageTs: freshTs(), evidence: async (q) => { seen.push(q.text); return { ok: true } } })
    expect(r).toEqual({ handled: true, outcome: 'ran', replies: ['ok: a & b'] })
    expect(seen).toEqual(['/stop a & b'])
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

  // Review F1: a forged block (the owner's user_id, another user's DM id) must not get a read's output posted there.
  it('a DM that Slack does not confirm as the owner\'s IM: not handled, nothing runs, no reply line (it would go there)', async () => {
    for (const writesOn of [false, true]) {
      for (const text of ['/status', '/model', '/model opus ?', '/help', '/model opus 2h', '/osszefoglalo', '/runs stop abc']) {
        const r = await dispatchForSlack(text, OWNER, OTHER_DM, OWNER, { writesOn, deferWrites: false, messageTs: freshTs(), evidence: async () => ({ ok: true }) })
        expect(r, `${text} writes=${writesOn}`).toEqual({ handled: false, outcome: 'not-owner-dm', replies: [] })
      }
    }
    expect(runs).toBe(0)
    expect(writes).toBe(0)
    expect(dmAsked.every(([c, o]) => c === OTHER_DM && o === OWNER)).toBe(true)
  })

  it('Slack cannot confirm the IM (no token, an error, a rate limit): fail closed, not handled, no reply', async () => {
    for (const reason of ['no-token', 'slack-error', 'rate-limited'] as const) {
      const r = await dispatchForSlackRaw('/status', OWNER, DM, OWNER, { ownerDm: async () => ({ ok: false, reason }) })
      expect(r, reason).toEqual({ handled: false, outcome: 'owner-dm-unverified', replies: [] })
    }
    expect(runs).toBe(0)
  })

  it('the cheap gates come first: a non-owner, a channel or a sub-agent never costs a Slack call', async () => {
    await dispatchForSlack('/status', 'U0SOMEONE', DM, OWNER)
    await dispatchForSlack('/status', OWNER, 'C0CHANNEL1', OWNER)
    await dispatchForSlack('/status', OWNER, DM, OWNER, { mainSession: false })
    await dispatchForSlack('szia', OWNER, DM, OWNER)
    expect(dmAsked).toEqual([])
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

  // Review F4: the registry's framing lines name the command as typed on Slack; Telegram keeps "/".
  it('the framing lines say "!word" on Slack and "/word" on Telegram (planned, error)', async () => {
    expect((await dispatchForSlack('/runs stop abc', OWNER, DM, OWNER)).replies)
      .toEqual(['Tervezett, még nem elérhető: !runs stop <nonce>\nNem futtattam semmit. Lásd !help.'])
    expect((await dispatchForChat('/runs stop abc', '42', '42')).replies)
      .toEqual(['Tervezett, még nem elérhető: /runs stop <nonce>\nNem futtattam semmit. Lásd /help.'])
    registerCommand({ name: 'broken', kind: 'read', description: 'hibás', run: async () => { throw new Error('nincs adat') } })
    expect((await dispatchForSlack('/broken', OWNER, DM, OWNER)).replies).toEqual(['Hiba a(z) !broken futtatásakor: nincs adat'])
    expect((await dispatchForChat('/broken', '42', '42')).replies).toEqual(['Hiba a(z) /broken futtatásakor: nincs adat'])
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
function slackWorld(o: { message?: Msg | null; im?: Msg; info?: Msg; user?: Msg } = {}) {
  const calls: Array<{ method: string; params: Record<string, string>; auth: string | null; url: string }> = []
  const fetchFake = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url)
    const method = u.replace('https://slack.com/api/', '')
    const params = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')))
    calls.push({ method, params, auth: new Headers(init?.headers).get('authorization'), url: u })
    const answer =
      method === 'conversations.info' ? (o.info ?? { ok: true, channel: o.im ?? { id: DM, is_im: true, user: OWNER } })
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
  it('a read from the owner in the owner\'s IM: ran; a bad or missing Slack user id is a 400', async () => {
    ident.token = BOT_TOKEN
    const calls = slackWorld()
    const ok = await post({ text: '/status', chatId: DM, provider: 'slack', userId: OWNER, messageId: freshTs() })
    expect(ok.body).toEqual({ handled: true, outcome: 'ran', replies: ['minden rendben'] })
    expect(calls.map(c => [c.method, c.params])).toEqual([['conversations.info', { channel: DM }]])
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

  it('a write with the switch off: refused; the message is never read back (only the IM check, once)', async () => {
    const calls = slackWorld()
    ident.token = BOT_TOKEN
    const r = await post({ text: '/model opus 2h', chatId: DM, provider: 'slack', userId: OWNER, messageId: freshTs() })
    expect(r.body.outcome).toBe('slack-writes-off')
    expect(calls.map(c => c.method)).toEqual(['conversations.info'])
    expect(writes).toBe(0)
  })

  it('switch on, the shared token and a well-formed body, but no bot token to ask Slack with: not handled, nothing runs', async () => {
    ident.writes = true
    const calls = slackWorld()
    const r = await post({ text: '/model opus 2h', chatId: DM, provider: 'slack', userId: OWNER, messageId: freshTs() })
    expect(r.body).toEqual({ handled: false, outcome: 'owner-dm-unverified', replies: [] })
    expect(calls).toEqual([])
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
    // the IM check of the dispatch (then cached), and the write evidence's own uncached read-back
    expect(calls.map(c => c.method)).toEqual(['conversations.info', 'conversations.info', 'conversations.history', 'users.info'])
    expect(calls[2].params).toEqual({ channel: DM, latest: ts, oldest: ts, inclusive: 'true', limit: '1' })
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

  // Review F1: the forged-block case end to end through the route and the live (cached) IM check.
  it('a read naming another user\'s DM of the main bot: not handled, nothing runs, no reply; Slack asked once per chat', async () => {
    ident.token = BOT_TOKEN
    const calls = slackWorld({ im: { id: OTHER_DM, is_im: true, user: 'U0SOMEONE' } })
    for (let i = 0; i < 2; i++) {
      const r = await post({ text: '/status', chatId: OTHER_DM, provider: 'slack', userId: OWNER, messageId: freshTs() })
      expect(r.body).toEqual({ handled: false, outcome: 'not-owner-dm', replies: [] })
    }
    expect(runs).toBe(0)
    expect(calls.map(c => [c.method, c.params])).toEqual([['conversations.info', { channel: OTHER_DM }]])
  })

  it('a write naming another user\'s DM, switch on: not handled, no reply, the message never read back', async () => {
    ident.writes = true
    ident.token = BOT_TOKEN
    const ts = freshTs()
    const calls = slackWorld({ message: { ts, user: OWNER, text: '!model opus 2h' }, im: { id: OTHER_DM, is_im: true, user: 'U0SOMEONE' } })
    for (const deferWrites of [true, false]) {
      const r = await post({ text: '/model opus 2h', chatId: OTHER_DM, provider: 'slack', userId: OWNER, messageId: ts, deferWrites })
      expect(r.body).toEqual({ handled: false, outcome: 'not-owner-dm', replies: [] })
    }
    expect(calls.map(c => c.method)).toEqual(['conversations.info'])
    expect(writes).toBe(0)
  })

  it('the owner\'s IM is asked once and remembered; a failed ask is not remembered (fail closed, asked again)', async () => {
    ident.token = BOT_TOKEN
    let calls = slackWorld({ info: { ok: false, error: 'missing_scope' } })
    for (let i = 0; i < 2; i++) {
      expect((await post({ text: '/status', chatId: DM, provider: 'slack', userId: OWNER })).body)
        .toEqual({ handled: false, outcome: 'owner-dm-unverified', replies: [] })
    }
    expect(calls.map(c => c.method)).toEqual(['conversations.info', 'conversations.info'])
    expect(runs).toBe(0)
    calls = slackWorld()
    for (let i = 0; i < 3; i++) expect((await post({ text: '/status', chatId: DM, provider: 'slack', userId: OWNER })).body.outcome).toBe('ran')
    expect(calls.map(c => c.method)).toEqual(['conversations.info'])
    expect(runs).toBe(3)
  })

  // Review F2: the owner wrote a two-line message (the hook passed it to the model, nothing ran); an agent holding the
  // dashboard token posts the dispatch itself with that message's ts and text.
  it('a multi-line owner message dispatched directly with the same text: refused (not-a-command), nothing runs', async () => {
    registerCommand({ name: 'stop', kind: 'write', description: 'fagyasztás', run: async () => { writes++ } })
    ident.writes = true
    ident.token = BOT_TOKEN
    const ts = freshTs()
    slackWorld({ message: { ts, user: OWNER, type: 'message', text: '!stop\nnem, csak kérdezem' } })
    const r = await post({ text: '/stop\nnem, csak kérdezem', chatId: DM, provider: 'slack', userId: OWNER, messageId: ts })
    expect(r.body.outcome).toBe('write-evidence-refused')
    expect(r.body.replies).toEqual([expect.stringContaining('(not-a-command)')])
    expect(writes).toBe(0)
  })

  it('over HTTP, with Slack\'s own copy: "!stop a & b" stored escaped, verified and run as "a & b"', async () => {
    let reason = ''
    registerCommand({ name: 'stop', kind: 'write', description: 'fagyasztás', run: async (_ctx, a) => { writes++; reason = a.join(' ') } })
    ident.writes = true
    ident.token = BOT_TOKEN
    const ts = `${Math.floor(nowS() - 5)}.000303` // its own ts: the single-use table outlives a test
    slackWorld({ message: { ts, user: OWNER, type: 'message', text: '!stop a &amp; b' } })
    const r = await post({ text: '/stop a &amp; b', chatId: DM, provider: 'slack', userId: OWNER, messageId: ts })
    expect(r.body.outcome).toBe('ran')
    expect(writes).toBe(1)
    expect(reason).toBe('a & b')
  })

  it('the Telegram path is unchanged: no provider -> the Telegram owner chat decides, the Slack fields are ignored', async () => {
    const r = await post({ text: '/status', chatId: '42', userId: OWNER })
    expect(r.body).toEqual({ handled: true, outcome: 'ran', replies: ['minden rendben'] })
    const notOwner = await post({ text: '/status', chatId: DM, userId: OWNER })
    expect(notOwner.body).toEqual({ handled: false, outcome: 'not-owner', replies: [] })
  })
})
