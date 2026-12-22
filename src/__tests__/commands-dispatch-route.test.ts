// POST /api/commands/dispatch (ELSOKOR922 spec D-4): the endpoint the main
// session's command hook calls. A registry command from the owner chat runs
// and its reply comes back; anything else is `handled:false` with nothing run
// and nothing replied, so the hook lets the prompt through to the model.
import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { readFileSync } from 'node:fs'
import { initDatabase } from '../db.js'
import { join } from 'node:path'
import { registerCommand, clearCommandsForTest } from '../web/commands.js'
import { dispatchForChat, dispatchForDiscord, DISCORD_WRITE_REPLY, tryHandleCommands, mainSessionFromBody } from '../web/routes/commands.js'
import { requiresAuth, resolveAuth } from '../web/auth-gate.js'
import type { RouteContext } from '../web/routes/types.js'

// The owner chat the route resolves, and the channel state dir the evidence
// is read from: both pinned, so the HTTP cases below never see a live install.
// OWNERAUTHGUESS1106: the route asks the strict identity resolver who the owner is
const ident = vi.hoisted(() => ({ current: { chatId: '42', source: 'setting' } as Record<string, unknown>, discord: '290903699524550656' as string | null }))
vi.mock('../owner-identity.js', async (orig) => ({ ...(await orig<typeof import('../owner-identity.js')>()), resolveOwnerIdentity: () => ident.current, readDiscordOwnerSetting: () => ident.discord }))
const STATE = mkdtempSync(join(tmpdir(), 'cmd-evidence-'))
const prevStateDir = process.env.TELEGRAM_STATE_DIR
beforeAll(() => { initDatabase(':memory:'); process.env.TELEGRAM_STATE_DIR = STATE })
afterAll(() => {
  if (prevStateDir === undefined) delete process.env.TELEGRAM_STATE_DIR
  else process.env.TELEGRAM_STATE_DIR = prevStateDir
  rmSync(STATE, { recursive: true, force: true })
})
const EVIDENCE_OK = () => ({ ok: true as const })

let runs = 0

beforeEach(() => {
  clearCommandsForTest()
  runs = 0
  registerCommand({ name: 'status', kind: 'read', description: 'állapot', run: async (ctx) => { runs++; await ctx.reply('minden rendben') } })
  registerCommand({ name: 'runs', kind: 'write', description: 'leállítás', usage: '/runs stop <nonce>', planned: true, matches: a => a[0] === 'stop' })
})

function fakeCtx(body: unknown, headers: Record<string, string> = {}, method = 'POST', path = '/api/commands/dispatch', auth: RouteContext['auth'] = { kind: 'token' } as RouteContext['auth']) {
  const out: { status: number; body: any } = { status: 0, body: null }
  const res: any = {
    setHeader() { return res },
    writeHead(status: number) { out.status = status; return res },
    end(chunk?: string) { if (chunk) out.body = JSON.parse(chunk) },
  }
  const req: any = Readable.from([Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))])
  req.headers = headers
  const url = new URL(`http://localhost:3420${path}`)
  const ctx = { req, res, path, method, url, auth } as RouteContext
  return { ctx, out }
}

describe('dispatchForChat', () => {
  it('runs a registry command from the owner chat and returns its reply', async () => {
    const r = await dispatchForChat('/status', '42', '42')
    expect(r).toEqual({ handled: true, outcome: 'ran', replies: ['minden rendben'] })
    expect(runs).toBe(1)
  })
  it('a planned entry is handled (answers "planned", runs nothing)', async () => {
    const r = await dispatchForChat('/runs stop abc', '42', '42')
    expect(r.handled).toBe(true)
    expect(r.outcome).toBe('planned')
  })
  it('an unknown slash word is not handled and nothing is replied', async () => {
    const r = await dispatchForChat('/kanban', '42', '42')
    expect(r).toEqual({ handled: false, outcome: 'unknown', replies: [] })
  })
  it('a FORWARDED registry command is refused, nothing runs; a forwarded unknown word still goes to the model', async () => {
    const r = await dispatchForChat('/status', '42', '42', Date.now(), true, false, true)
    expect(r).toEqual({ handled: true, outcome: 'forwarded-refused', replies: ['Továbbított üzenetből nem futtatok parancsot: /status. Ha kell, írd be magad.'] })
    expect(runs).toBe(0)
    expect((await dispatchForChat('/kanban', '42', '42', Date.now(), true, false, true)).handled).toBe(false)
  })
  it('a write command\'s ? is answered as a read: no deferral, even for a sub-agent', async () => {
    registerCommand({ name: 'irasos', kind: 'write', description: 'ír', help: () => 'SÚGÓ', run: async () => { runs++ } })
    const r = await dispatchForChat('/irasos ?', '42', '42', Date.now(), false, true)
    expect(r).toEqual({ handled: true, outcome: 'ran', replies: ['SÚGÓ'] })
    expect(runs).toBe(0)
  })
  it('plain text is not handled', async () => {
    expect((await dispatchForChat('szia, mi a helyzet?', '42', '42')).handled).toBe(false)
  })
  it('a foreign chat or a missing owner chat runs nothing', async () => {
    expect(await dispatchForChat('/status', '43', '42')).toEqual({ handled: false, outcome: 'not-owner', replies: [] })
    expect((await dispatchForChat('/status', '42', null)).handled).toBe(false)
    expect(runs).toBe(0)
  })
  // ELSOKOR922 fix-forward (3): a sub-agent's READ still dispatches (0 model
  // tokens either way); a WRITE from a sub-agent is refused HERE, one line,
  // without running -- the old gate lived in the Python hook and blocked
  // every non-/usage command for a sub-agent, reads included.
  it('a sub-agent READ dispatches and runs normally', async () => {
    const r = await dispatchForChat('/status', '42', '42', Date.now(), false)
    expect(r).toEqual({ handled: true, outcome: 'ran', replies: ['minden rendben'] })
    expect(runs).toBe(1)
  })
  it('a sub-agent WRITE is refused, one line, and never runs', async () => {
    registerCommand({ name: 'model', kind: 'write', description: 'valt', run: async () => { throw new Error('should not run') } })
    const r = await dispatchForChat('/model opus', '42', '42', Date.now(), false)
    expect(r.handled).toBe(true)
    expect(r.outcome).toBe('sub-agent-write-refused')
    expect(r.replies).toHaveLength(1)
    expect(r.replies[0]).toMatch(/^\/model csak a fő chatből írható/)
  })
  it('deferWrites: a runnable WRITE is answered `deferred` and not run; a READ runs as usual', async () => {
    registerCommand({ name: 'model', kind: 'write', description: 'valt', run: async () => { throw new Error('should not run') } })
    expect(await dispatchForChat('/model opus', '42', '42', Date.now(), true, true)).toEqual({ handled: true, outcome: 'deferred', replies: [] })
    const read = await dispatchForChat('/status', '42', '42', Date.now(), true, true)
    expect(read.outcome).toBe('ran')
    expect(runs).toBe(1)
  })
  it('deferWrites: a planned write still answers "planned" at once (nothing to defer)', async () => {
    const r = await dispatchForChat('/runs stop abc', '42', '42', Date.now(), true, true)
    expect(r.outcome).toBe('planned')
  })
  it('deferWrites: a sub-agent write is still refused, not deferred', async () => {
    registerCommand({ name: 'model', kind: 'write', description: 'valt', run: async () => {} })
    const r = await dispatchForChat('/model opus', '42', '42', Date.now(), false, true)
    expect(r.outcome).toBe('sub-agent-write-refused')
  })
  it('the main session runs the same WRITE normally', async () => {
    let ran = 0
    registerCommand({ name: 'model', kind: 'write', description: 'valt', run: async () => { ran++ } })
    const r = await dispatchForChat('/model opus', '42', '42', Date.now(), true, false, false, '777', EVIDENCE_OK)
    expect(r.outcome).not.toBe('sub-agent-write-refused')
    expect(ran).toBe(1)
  })
  // #1530 review: a write needs evidence that the owner's chat sent it, not
  // just the absence of an agent identity.
  it('a WRITE without inbound evidence is refused with the reason, and never runs', async () => {
    let ran = 0
    registerCommand({ name: 'model', kind: 'write', description: 'valt', run: async () => { ran++ } })
    const r = await dispatchForChat('/model opus', '42', '42', Date.now(), true, false, false, '777',
      () => ({ ok: false, reason: 'not-found' }))
    expect(r.outcome).toBe('write-evidence-refused')
    expect(r.replies[0]).toContain('not-found')
    expect(ran).toBe(0)
  })
  it('the evidence is checked with the chat, message id and text of THIS dispatch', async () => {
    registerCommand({ name: 'model', kind: 'write', description: 'valt', run: async () => {} })
    const seen: unknown[] = []
    await dispatchForChat('/model opus', '42', '42', 1234, true, false, false, '777', (r) => { seen.push(r); return { ok: true } })
    expect(seen).toEqual([{ chatId: '42', messageId: '777', text: '/model opus', now: 1234 }])
  })
  it('the deferred first call does not consult (or use up) the evidence; reads and planned writes never need it', async () => {
    registerCommand({ name: 'model', kind: 'write', description: 'valt', run: async () => {} })
    let asked = 0
    const ev = () => { asked++; return { ok: false as const, reason: 'not-found' as const } }
    expect((await dispatchForChat('/model opus', '42', '42', Date.now(), true, true, false, '777', ev)).outcome).toBe('deferred')
    expect((await dispatchForChat('/status', '42', '42', Date.now(), true, false, false, null, ev)).outcome).toBe('ran')
    expect((await dispatchForChat('/runs stop abc', '42', '42', Date.now(), true, false, false, null, ev)).handled).toBe(true)
    expect(asked).toBe(0)
  })
})

describe('mainSessionFromBody', () => {
  it('reads an explicit boolean', () => {
    expect(mainSessionFromBody({ mainSession: false })).toBe(false)
    expect(mainSessionFromBody({ mainSession: true })).toBe(true)
  })
  it('defaults to true when missing or non-boolean', () => {
    expect(mainSessionFromBody({})).toBe(true)
    expect(mainSessionFromBody({ mainSession: 'false' })).toBe(true)
    expect(mainSessionFromBody({ mainSession: 0 })).toBe(true)
  })
})

describe('POST /api/commands/dispatch', () => {
  it('is gated: without a credential the auth gate answers 401', () => {
    expect(requiresAuth('/api/commands/dispatch', 'POST')).toBe(true)
    const req: any = { headers: {} }
    const url = new URL('http://localhost:3420/api/commands/dispatch')
    expect(resolveAuth(req, url, url.pathname, 'POST', 'secret-token').kind).toBe('none')
  })
  it('refuses a call carrying an agent identity (403), runs nothing', async () => {
    const { ctx, out } = fakeCtx({ text: '/status', chatId: '42' }, { 'x-agent-id': 'nova' })
    expect(await tryHandleCommands(ctx)).toBe(true)
    expect(out.status).toBe(403)
    expect(runs).toBe(0)
  })
  it('OWNERAUTHGUESS1106: several DMs and no owner id -> the generic answer, the command does not run', async () => {
    ident.current = { chatId: null, source: null, ambiguous: true, reason: 'access.json has 2 DM entries, refusing to guess' }
    try {
      const before = runs
      const { ctx, out } = fakeCtx({ text: '/status', chatId: '42' })
      expect(await tryHandleCommands(ctx)).toBe(true)
      expect(out.status).toBe(200)
      expect(out.body).toEqual({ handled: true, outcome: 'owner-unset', replies: ['Ez a parancs most nem futtatható; a gazda a dashboardon tudja beállítani.'] })
      expect(runs).toBe(before)
      const plain = fakeCtx({ text: 'szia', chatId: '42' })
      await tryHandleCommands(plain.ctx)
      expect(plain.out.body.outcome).not.toBe('owner-unset')
    } finally {
      ident.current = { chatId: '42', source: 'setting' }
    }
  })
  // GSLASHCMD1222 (A2, A3): the Gromzo way runs writes without the Telegram evidence, so HTTP must not reach it.
  it('provider gromzo, and any provider the route does not know, is refused: nothing runs, not even a read', async () => {
    const before = runs
    for (const provider of ['gromzo', 'Gromzo', 'slack', '', 1, {}]) {
      const { ctx, out } = fakeCtx({ text: '/status', chatId: '42', provider })
      expect(await tryHandleCommands(ctx)).toBe(true)
      expect(out.status, JSON.stringify(provider)).toBe(400)
    }
    expect(runs).toBe(before)
    const known = fakeCtx({ text: '/status', chatId: '42', provider: 'telegram' })
    await tryHandleCommands(known.ctx)
    expect(known.out.status).toBe(200)
    expect(runs).toBe(before + 1)
  })
  it('no route module reaches the Gromzo command runner', () => {
    const dir = join(import.meta.dirname, '..', 'web', 'routes')
    for (const f of readdirSync(dir)) expect(readFileSync(join(dir, f), 'utf-8'), f).not.toMatch(/(from|import\() *'[^']*gromzo-commands/)
  })
  it('missing text/chatId -> 400; bad JSON -> 400; GET -> 405', async () => {
    let c = fakeCtx({ text: '/status' })
    await tryHandleCommands(c.ctx)
    expect(c.out.status).toBe(400)
    c = fakeCtx('{nope')
    await tryHandleCommands(c.ctx)
    expect(c.out.status).toBe(400)
    c = fakeCtx({}, {}, 'GET')
    await tryHandleCommands(c.ctx)
    expect(c.out.status).toBe(405)
  })
  // The reviewer's case, over HTTP: the shared token, no identity header, no
  // mainSession field -- and no message the plugin recorded. Refused.
  it('a WRITE posted without mainSession and without recorded evidence is refused, nothing runs', async () => {
    let ran = 0
    registerCommand({ name: 'model', kind: 'write', description: 'valt', run: async () => { ran++ } })
    for (const body of [{ text: '/model opus', chatId: '42' }, { text: '/model opus', chatId: '42', messageId: '31337' }]) {
      const { ctx, out } = fakeCtx(body)
      await tryHandleCommands(ctx)
      expect(out.body.outcome).toBe('write-evidence-refused')
    }
    expect(ran).toBe(0)
  })
  it('a WRITE whose message the plugin recorded runs once; the same message id a second time is refused', async () => {
    let ran = 0
    registerCommand({ name: 'model', kind: 'write', description: 'valt', run: async () => { ran++ } })
    writeFileSync(join(STATE, 'inbound-evidence.jsonl'),
      JSON.stringify({ chat_id: '42', message_id: '901', text: '/model opus', at: Date.now() }) + '\n')
    const first = fakeCtx({ text: '/model opus', chatId: '42', messageId: '901' })
    await tryHandleCommands(first.ctx)
    expect(first.out.body.outcome).not.toBe('write-evidence-refused')
    expect(ran).toBe(1)
    const again = fakeCtx({ text: '/model opus', chatId: '42', messageId: '901' })
    await tryHandleCommands(again.ctx)
    expect(again.out.body.outcome).toBe('write-evidence-refused')
    expect(again.out.body.replies[0]).toContain('already-used')
    expect(ran).toBe(1)
  })
  it('GET /api/commands/menu lists the runnable names, planned-only left out', async () => {
    const { ctx, out } = fakeCtx({}, {}, 'GET', '/api/commands/menu')
    await tryHandleCommands(ctx)
    expect(out.body.commands.map((c: { command: string }) => c.command)).toEqual(['status'])
  })
  it('GET /api/commands/menu?channel=discord: the Discord slash list; a Discord-only entry only there; a bad channel is a 400', async () => {
    clearCommandsForTest()
    registerCommand({ name: 'status', kind: 'read', description: 'á', run: () => {} })
    registerCommand({ name: 'options', kind: 'read', description: 'k', channels: ['discord'], run: () => {} })
    const names = async (q: string) => {
      const { ctx, out } = fakeCtx({}, {}, 'GET', '/api/commands/menu')
      ctx.url = new URL(`http://localhost:3420/api/commands/menu${q}`)
      await tryHandleCommands(ctx)
      return out
    }
    expect((await names('')).body.commands.map((c: { command: string }) => c.command)).toEqual(['status'])
    expect((await names('?channel=telegram')).body.commands.map((c: { command: string }) => c.command)).toEqual(['status'])
    expect((await names('?channel=discord')).body.commands.map((c: { command: string }) => c.command)).toEqual(['status', 'options'])
    expect((await names('?channel=slack')).status).toBe(400)
  })
  it('other paths are not ours', async () => {
    const { ctx } = fakeCtx({}, {}, 'GET', '/api/status')
    expect(await tryHandleCommands(ctx)).toBe(false)
  })
})

describe('wiring (review #1529, point 1)', () => {
  it('a federation peer is refused (403) even with a clean body and no agent headers, runs nothing', async () => {
    const auth = { kind: 'federation', peer: 'peer-a' } as RouteContext['auth']
    const { ctx, out } = fakeCtx({ text: '/status', chatId: '42' }, {}, 'POST', '/api/commands/dispatch', auth)
    expect(await tryHandleCommands(ctx)).toBe(true)
    expect(out.status).toBe(403)
    expect(out.body.error).toMatch(/federation peer peer-a/)
    expect(runs).toBe(0)
  })

  it('web.ts registers the builtins and routes /api/commands/* through tryHandleCommands', () => {
    // Source pin: the dispatcher lives inside startWebServer, which a unit test
    // cannot drive. Without these two lines every test above stays green while
    // the hook gets a dashboard error on every command.
    const web = readFileSync(join(__dirname, '..', 'web.ts'), 'utf-8')
    const code = web.split('\n').filter(l => !l.trim().startsWith('//')).join('\n')
    expect(code).toMatch(/^\s*if \(await tryHandleCommands\(routeCtx\)\) return$/m)
    expect(code).toMatch(/^\s*registerBuiltinCommands\(\)$/m)
    // inside the authenticated route chain, i.e. after the auth gate resolved routeCtx
    expect(code.indexOf('if (await tryHandleCommands(routeCtx)) return')).toBeGreaterThan(code.indexOf('if (await tryHandleStatus(routeCtx)) return'))
  })
})

// DCEXT1111 F1s: the owner's Discord slash command, answered by the same registry as on Telegram.
describe('dispatchForDiscord (DCEXT1111 F1s)', () => {
  const DOWNER = '290903699524550656'
  const OTHER = '111111111111111111'

  it('parity: a read command gives exactly the Telegram answer, through the same registry run', async () => {
    const tg = await dispatchForChat('/status', '42', '42')
    const dc = await dispatchForDiscord('/status', DOWNER, DOWNER)
    expect(dc).toEqual(tg)
    expect(runs).toBe(2)
  })

  it('another user, or no DISCORD_OWNER_USER_ID: nothing runs, passed to the model', async () => {
    expect(await dispatchForDiscord('/status', OTHER, DOWNER)).toEqual({ handled: false, outcome: 'not-owner', replies: [] })
    expect(await dispatchForDiscord('/status', DOWNER, null)).toEqual({ handled: false, outcome: 'not-owner', replies: [] })
    expect(runs).toBe(0)
  })

  it('a write (and a custom command, a planned one) is refused with one line, never run; its ? is still answered', async () => {
    registerCommand({ name: 'irasos', kind: 'write', description: 'ír', help: () => 'SÚGÓ', run: async () => { runs++ } })
    expect(await dispatchForDiscord('/irasos', DOWNER, DOWNER)).toEqual({ handled: true, outcome: 'discord-write-refused', replies: [DISCORD_WRITE_REPLY('irasos')] })
    expect(await dispatchForDiscord('/runs stop abc', DOWNER, DOWNER)).toMatchObject({ handled: true, outcome: 'discord-write-refused' })
    expect(await dispatchForDiscord('/irasos ?', DOWNER, DOWNER)).toEqual({ handled: true, outcome: 'ran', replies: ['SÚGÓ'] })
    expect(runs).toBe(0)
    expect(DISCORD_WRITE_REPLY('model')).toContain('Telegramon')
  })

  it('a forwarded one is refused; plain text and an unknown /word are not handled', async () => {
    expect(await dispatchForDiscord('/status', DOWNER, DOWNER, Date.now(), true)).toMatchObject({ handled: true, outcome: 'forwarded-refused' })
    expect((await dispatchForDiscord('szia', DOWNER, DOWNER)).handled).toBe(false)
    expect(await dispatchForDiscord('/kanban', DOWNER, DOWNER)).toEqual({ handled: false, outcome: 'unknown', replies: [] })
    expect(runs).toBe(0)
  })

  it('HTTP: provider discord takes the Discord owner, not the Telegram chat; a bad userId is 400', async () => {
    ident.discord = DOWNER
    const ok = fakeCtx({ text: '/status', chatId: '1438000000000000500', provider: 'discord', userId: DOWNER })
    await tryHandleCommands(ok.ctx)
    expect(ok.out.body).toEqual({ handled: true, outcome: 'ran', replies: ['minden rendben'] })
    // the Telegram owner chat id is not a Discord owner
    const tgId = fakeCtx({ text: '/status', chatId: '42', provider: 'discord', userId: OTHER })
    await tryHandleCommands(tgId.ctx)
    expect(tgId.out.body.handled).toBe(false)
    for (const userId of [undefined, '42', 'zoli', 290903699524550656]) {
      const bad = fakeCtx({ text: '/status', chatId: '1', provider: 'discord', userId })
      await tryHandleCommands(bad.ctx)
      expect(bad.out.status, String(userId)).toBe(400)
    }
    ident.discord = null
    const unset = fakeCtx({ text: '/status', chatId: '1', provider: 'discord', userId: DOWNER })
    await tryHandleCommands(unset.ctx)
    expect(unset.out.body.handled).toBe(false)
    ident.discord = DOWNER
    expect(runs).toBe(1)
  })

  it('HTTP: without provider the Telegram path is unchanged (the Discord user id field is ignored there)', async () => {
    const r = fakeCtx({ text: '/status', chatId: '42', userId: OTHER })
    await tryHandleCommands(r.ctx)
    expect(r.out.body).toEqual({ handled: true, outcome: 'ran', replies: ['minden rendben'] })
  })
})
