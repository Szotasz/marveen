// GAVATARPUSH1223: a new agent picture saved on the dashboard goes to Gromzo by itself. The save route is driven for
// real (its folder is a temp one); mxd is a script of answers, with its own words: one picture per agent per minute,
// then rate_limited (marveen-mxd main.rs avatar, agents_store.rs take_avatar). Never the real dash.sock.
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest'
import type http from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

const root = mkdtempSync(join(tmpdir(), 'gavatarpush-'))

const logged: string[] = []
vi.mock('../logger.js', () => {
  const rec = (...args: unknown[]) => { logged.push(JSON.stringify(args)) }
  const l: Record<string, unknown> = { info: rec, warn: rec, error: rec, debug: rec, trace: rec, fatal: rec }
  l.child = () => l
  return { logger: l }
})
vi.mock('../web/agent-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/agent-config.js')>()),
  agentDir: (name: string) => join(root, 'agents', name),
}))
vi.mock('../web/telegram.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/telegram.js')>()),
  sendAvatarChangeMessage: vi.fn(async () => {}),
}))

const { initDatabase } = await import('../db.js')
const { MAIN_AGENT_ID } = await import('../config.js')
const { tryHandleAgents } = await import('../web/routes/agents.js')
const { pushAvatarAfterAdd, pushSavedAvatar, setGromzoAgentDepsForTest } = await import('../web/routes/gromzo.js')
const { MxdDashError } = await import('../web/mxd-dash.js')

const png = (mark: string) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(mark)])
const OWNER = { kind: 'session', user: 'owner' }
const REQ = { headers: {}, method: 'POST', url: '/x' } as unknown as http.IncomingMessage
const file = (slug: string) => join(root, 'agents', slug, 'avatar.png')

const calls: Array<{ verb: string, slug: string, image: string }> = []
const flags = new Map<string, boolean>()
let answer: (n: number) => Record<string, unknown> | Promise<Record<string, unknown>> = () => ({ ok: true, applied: true })
const sent = () => calls.map((c) => Buffer.from(c.image, 'base64').subarray(8).toString())

beforeAll(() => {
  initDatabase(':memory:')
  mkdirSync(join(root, 'web', 'avatars'), { recursive: true })
  writeFileSync(join(root, 'web', 'avatars', '01_robot.png'), png('GALLERY'))
})
beforeEach(() => {
  calls.length = 0; logged.length = 0; flags.clear()
  answer = () => ({ ok: true, applied: true })
  for (const slug of ['zara', MAIN_AGENT_ID]) {
    rmSync(join(root, 'agents', slug), { recursive: true, force: true })
    mkdirSync(join(root, 'agents', slug), { recursive: true })
  }
  setGromzoAgentDepsForTest({
    call: async (r) => { calls.push(r as never); return answer(calls.length) },
    agents: () => ['zara'],
    readFlag: (s) => flags.get(s) ?? false,
    readAvatar: () => { throw new Error('the file must not be read for a saved picture') },
  })
})
afterAll(() => { setGromzoAgentDepsForTest(null); rmSync(root, { recursive: true, force: true }) })

async function save(slug: string, type: string, body: Buffer, auth: unknown = OWNER): Promise<{ status: number, body: string }> {
  const req = Readable.from([body]) as unknown as http.IncomingMessage
  const path = `/api/agents/${slug}/avatar`
  Object.assign(req, { headers: { 'content-type': type }, method: 'POST', url: path })
  const out = { status: 0, body: '' }
  const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end(b?: string) { out.body = b ?? '' } }
  await tryHandleAgents({ req, res, path, method: 'POST', url: new URL('http://127.0.0.1' + path), auth } as never, join(root, 'web'))
  await new Promise((r) => setTimeout(r, 20))
  return out
}
const upload = (slug: string, image: Buffer, auth?: unknown, name = 'me.png') => save(slug, 'multipart/form-data; boundary=BB',
  Buffer.concat([Buffer.from(`--BB\r\nContent-Disposition: form-data; name="avatar"; filename="${name}"\r\nContent-Type: image/png\r\n\r\n`), image, Buffer.from('\r\n--BB--\r\n')]), auth)
const gallery = (slug: string, auth?: unknown) => save(slug, 'application/json', Buffer.from('{"galleryAvatar":"01_robot.png"}'), auth)
const push = (mark: string, limitedMs = 5, appliedMs = 5) => pushSavedAvatar('zara', OWNER as never, REQ, () => png(mark), 0, limitedMs, appliedMs)
const until = (what: string) => vi.waitFor(() => expect(logged.join('\n')).toContain(what), { timeout: 3000, interval: 5 })
const SENT = 'saved picture sent to Gromzo'

describe('saving an agent picture on the dashboard', () => {
  it('an upload goes to Gromzo: the saved bytes, once', async () => {
    flags.set('zara', true)
    expect(await upload('zara', png('UPLOAD'))).toEqual({ status: 200, body: '{"ok":true}' })
    expect(readFileSync(file('zara'))).toEqual(png('UPLOAD'))
    expect(calls).toEqual([{ verb: 'agent_avatar', slug: 'zara', image: png('UPLOAD').toString('base64') }])
    expect(logged.join('\n')).toContain(SENT)
    for (const leak of ['UPLOAD', png('UPLOAD').toString('base64'), '"Buffer"']) expect(logged.join('\n')).not.toContain(leak)
  })

  it('a gallery picture goes too', async () => {
    flags.set('zara', true)
    expect((await gallery('zara')).status).toBe(200)
    expect(sent()).toEqual(['GALLERY'])
  })

  it('the switch is off: saved, nothing sent', async () => {
    expect((await upload('zara', png('A'))).status).toBe(200)
    expect((await gallery('zara')).status).toBe(200)
    expect(existsSync(file('zara'))).toBe(true)
    expect(calls).toEqual([])
    expect(logged.join('\n')).not.toContain('gromzo agents')
  })

  it('the main agent: nothing sent, even with its switch on', async () => {
    flags.set(MAIN_AGENT_ID, true)
    expect((await upload(MAIN_AGENT_ID, png('A'))).status).toBe(200)
    expect(calls).toEqual([])
    expect(logged.join('\n')).not.toContain('gromzo agents')
  })

  it('only the owner session sends (Dani 64587): the shared token and a sub-agent save as before, nothing goes', async () => {
    flags.set('zara', true)
    for (const auth of [{ kind: 'token' }, { kind: 'token', tokenAgent: 'zara', agent: 'zara' }, { kind: 'device', device: 'p', deviceId: 1, scope: 'operator' }]) {
      expect((await upload('zara', png('A'), auth)).status).toBe(200)
      expect((await gallery('zara', auth)).status).toBe(200)
    }
    expect(calls).toEqual([])
    expect(logged.join('\n')).toContain("only the owner's dashboard session sends it")
  })

  it('a refused, a thrown and an unusable send: the save still answers ok, the log says it', async () => {
    flags.set('zara', true)
    answer = () => ({ ok: false, error: 'unknown_agent' })
    expect((await upload('zara', png('A'))).status).toBe(200)
    expect(logged.join('\n')).toMatch(/"code":"unknown_agent"[\s\S]*saved picture NOT sent to Gromzo \(the save stands\)/)

    logged.length = 0
    answer = () => { throw new MxdDashError('bad_reply' as never) }
    expect((await upload('zara', png('B'))).status).toBe(200)
    expect(logged.join('\n')).toContain('saved picture NOT sent to Gromzo (the save stands)')

    logged.length = 0
    calls.length = 0
    expect((await upload('zara', Buffer.from('RIFF....WEBP'), OWNER, 'me.webp')).status).toBe(200)
    expect(existsSync(join(root, 'agents', 'zara', 'avatar.webp'))).toBe(true)
    expect(calls).toEqual([])
    expect(logged.join('\n')).toContain('avatar_format')

    logged.length = 0
    expect((await upload('zara', Buffer.concat([png(''), Buffer.alloc(2 * 1024 * 1024)]))).status).toBe(200)
    expect(calls).toEqual([])
    expect(logged.join('\n')).toContain('avatar_too_large')
  })

  it('a switch that cannot be read never fails the save', async () => {
    setGromzoAgentDepsForTest({ readFlag: () => { throw new Error('EACCES') } })
    expect((await upload('zara', png('A'))).status).toBe(200)
    expect(logged.join('\n')).toContain('the save stands')
  })
})

describe("mxd's one picture per minute", () => {
  beforeEach(() => { flags.set('zara', true) })

  it('two saves within the minute: the second goes as soon as mxd takes it', async () => {
    push('FIRST')
    await until(SENT)
    logged.length = 0
    answer = (n) => (n < 5 ? { ok: false, error: 'rate_limited' } : { ok: true, applied: true })
    push('SECOND')
    await until(SENT)
    expect(sent()).toEqual(['FIRST', 'SECOND', 'SECOND', 'SECOND', 'SECOND'])
  })

  it('several saves while one waits: one send runs, and the newest picture is the one that ends up there', async () => {
    let open = false
    answer = () => (open ? { ok: true, applied: true } : { ok: false, error: 'rate_limited' })
    push('ONE', 30)
    push('TWO', 30)
    push('THREE', 30)
    await vi.waitFor(() => expect(calls.length).toBeGreaterThan(1), { interval: 5 })
    open = true
    await until(SENT)
    await new Promise((r) => setTimeout(r, 80))
    expect(sent().at(-1)).toBe('THREE')
    expect(sent().filter((m) => m === 'TWO')).toEqual([])
    expect(logged.filter((l) => l.includes(SENT))).toHaveLength(1)
  })

  it('a save while the previous picture is on its way is sent after it', async () => {
    let release = (_: Record<string, unknown>) => {}
    answer = (n) => (n === 1 ? new Promise((r) => { release = r }) : { ok: true, applied: true })
    push('OLD')
    await vi.waitFor(() => expect(calls).toHaveLength(1), { interval: 5 })
    push('NEW')
    release({ ok: true, applied: true })
    await until(SENT)
    expect(sent()).toEqual(['OLD', 'NEW'])
  })

  it('a refusal of the previous picture does not drop the newer one', async () => {
    let release = (_: Record<string, unknown>) => {}
    answer = (n) => (n === 1 ? new Promise((r) => { release = r }) : { ok: true, applied: true })
    push('OLD')
    await vi.waitFor(() => expect(calls).toHaveLength(1), { interval: 5 })
    push('NEW')
    release({ ok: false, error: 'bad_image' })
    await until(SENT)
    expect(sent()).toEqual(['OLD', 'NEW'])
  })

  it('what waits is the saved picture, not the file: the agent rewriting its own file changes nothing', async () => {
    answer = (n) => (n < 3 ? { ok: false, error: 'rate_limited' } : { ok: true, applied: true })
    push('OWNERS', 20)
    writeFileSync(file('zara'), png('AGENTS'))
    await until(SENT)
    expect(sent()).toEqual(['OWNERS', 'OWNERS', 'OWNERS'])
  })

  it('the switch goes off while it waits: it stops', async () => {
    answer = () => ({ ok: false, error: 'rate_limited' })
    push('A', 20)
    await vi.waitFor(() => expect(calls).toHaveLength(1), { interval: 5 })
    flags.set('zara', false)
    await until('the switch went off')
    expect(calls).toHaveLength(1)
  })

  it('always refused: it ends after 15 tries, more than two of the minutes, and the next save starts again', async () => {
    const { AVATAR_LIMITED_RETRY_MS } = await import('../web/routes/gromzo.js')
    expect(14 * AVATAR_LIMITED_RETRY_MS).toBeGreaterThan(120_000)
    answer = () => ({ ok: false, error: 'rate_limited' })
    push('A', 1)
    await until('"code":"rate_limited"')
    expect(calls).toHaveLength(15)
    answer = () => ({ ok: true, applied: true })
    push('B')
    await until(SENT)
    expect(sent().at(-1)).toBe('B')
  })

  it('stored but not set on the agent: again, 3 sends at most; pending needs no try again', async () => {
    answer = () => ({ ok: true, applied: false })
    push('A')
    await until('stored by mxd but NOT set on the agent')
    expect(calls).toHaveLength(3)
    calls.length = 0
    answer = () => ({ ok: true, applied: false, pending: true })
    push('B')
    await until(SENT)
    expect(calls).toHaveLength(1)
  })
})

// Dani 52063: mxd stored the picture sent after an add but did not set it, so that send goes again a minute later and
// reads the agent's folder. Once the owner saved a picture, only that one may go: the agent can write its folder.
describe('the send after an add stops once the owner saved a picture', () => {
  const STOPPED = 'the owner saved a picture meanwhile'
  const settle = (ms: number) => new Promise((r) => setTimeout(r, ms))
  beforeEach(() => {
    flags.set('zara', true)
    flags.set('mira', true)
    setGromzoAgentDepsForTest({
      call: async (r) => { calls.push(r as never); return answer(calls.length) },
      agents: () => ['zara', 'mira'],
      readFlag: (s) => flags.get(s) ?? false,
      readAvatar: () => ({ ok: true, bytes: png('FOLDER') }),
    })
  })

  it('saved while the next try waits: only the owner\'s picture goes', async () => {
    answer = (n) => ({ ok: true, applied: n > 1 })
    await pushAvatarAfterAdd('zara', 0, 60)
    push('OWNER')
    await until(STOPPED)
    await settle(80)
    expect(sent()).toEqual(['FOLDER', 'OWNER'])
  })

  it('no save: the send goes again as before', async () => {
    answer = (n) => ({ ok: true, applied: n > 1 })
    await pushAvatarAfterAdd('zara', 0, 20)
    await until('picture set on the agent')
    expect(sent()).toEqual(['FOLDER', 'FOLDER'])
    expect(logged.join('\n')).not.toContain(STOPPED)
  })

  it('saved while the first send waits for mxd to settle: the folder is not read again', async () => {
    answer = (n) => (n === 1 ? { ok: false, error: 'unavailable' } : { ok: true, applied: true })
    const add = pushAvatarAfterAdd('zara', 60, 5)
    await settle(10)
    push('OWNER')
    await add
    expect(sent()).toEqual(['FOLDER', 'OWNER'])
    expect(logged.join('\n')).toContain(STOPPED)
    expect(logged.join('\n')).not.toContain('NOT sent after the add')
  })

  it('saved while the first send is on its way: no try again after it', async () => {
    let release = () => {}
    answer = (n) => (n === 1 ? new Promise((r) => { release = () => r({ ok: true, applied: false }) }) : { ok: true, applied: true })
    const add = pushAvatarAfterAdd('zara', 0, 5)
    push('OWNER')
    await until(SENT)
    release()
    await add
    await settle(40)
    expect(sent()).toEqual(['FOLDER', 'OWNER'])
  })

  it('saved while a later try waits for mxd to settle: it stops there', async () => {
    answer = (n) => (n === 1 ? { ok: true, applied: false } : n === 2 ? { ok: false, error: 'unavailable' } : { ok: true, applied: true })
    await pushAvatarAfterAdd('zara', 60, 5)
    await vi.waitFor(() => expect(calls).toHaveLength(2), { interval: 2 })
    push('OWNER')
    await until(STOPPED)
    await settle(80)
    expect(sent()).toEqual(['FOLDER', 'FOLDER', 'OWNER'])
    expect(logged.join('\n')).not.toContain('NOT sent on the retry')
  })

  it('a save that is not the owner\'s, and one for another agent, stop nothing', async () => {
    answer = (n) => ({ ok: true, applied: n > 1 })
    await pushAvatarAfterAdd('zara', 0, 30)
    pushSavedAvatar('zara', { kind: 'token', tokenAgent: 'zara', agent: 'zara' } as never, REQ, () => png('AGENT'), 0, 5, 5)
    pushSavedAvatar('mira', OWNER as never, REQ, () => png('MIRA'), 0, 5, 5)
    await until('picture set on the agent')
    expect(sent()).toEqual(['FOLDER', 'MIRA', 'FOLDER'])
  })

  it('an add after the save sends the folder\'s picture again, as every add does', async () => {
    push('OWNER')
    await until(SENT)
    answer = (n) => ({ ok: true, applied: n > 2 })
    await pushAvatarAfterAdd('zara', 0, 5)
    await until('picture set on the agent')
    expect(sent()).toEqual(['OWNER', 'FOLDER', 'FOLDER'])
  })
})

describe('the save\'s answer says when Gromzo cannot take the picture', () => {
  const webp = Buffer.from('RIFF....WEBP')
  it('a WebP of a switched-on agent, saved by the owner', async () => {
    flags.set('zara', true)
    expect(JSON.parse((await upload('zara', webp, OWNER, 'me.webp')).body)).toEqual({ ok: true, gromzo: 'avatar_format' })
    expect(readFileSync(join(root, 'agents', 'zara', 'avatar.webp'))).toEqual(webp)
  })

  it('nothing when no picture would go anyway: the switch is off, or not the owner\'s session', async () => {
    expect((await upload('zara', webp, OWNER, 'me.webp')).body).toBe('{"ok":true}')
    flags.set('zara', true)
    expect((await upload('zara', webp, { kind: 'token' }, 'me.webp')).body).toBe('{"ok":true}')
  })

  it('the dashboard then says so instead of the plain success; an unreadable answer is a success', async () => {
    const app = readFileSync(join(process.cwd(), 'web', 'app.js'), 'utf8')
    const from = app.indexOf('  async function uploadAvatarFile(file) {')
    const src = app.slice(from, app.indexOf('\n  }\n', from) + 4)
    const toasts = async (answerJson: () => Promise<unknown>) => {
      const shown: unknown[][] = []
      const names = ['currentAgent', 'fetch', 'FormData', 'showToast', 't', 'bumpAvatarEpoch', 'avatarBust', 'avatarSrcAttr', 'document', 'resetAvatarUpload', 'loadAgents']
      const values = [{ name: 'zara' }, async () => ({ ok: true, json: answerJson }), class { append() {} }, (...a: unknown[]) => { shown.push(a) },
        (k: string) => k, () => {}, () => '', () => '', { getElementById: () => ({}) }, () => {}, () => {}]
      await new Function(...names, `${src}\nreturn uploadAvatarFile`)(...values)({ name: 'me.webp' })
      return shown
    }
    expect(await toasts(async () => ({ ok: true, gromzo: 'avatar_format' }))).toEqual([['agents.toast.avatar_not_on_gromzo', 'warn']])
    expect(await toasts(async () => ({ ok: true }))).toEqual([['agents.toast.avatar_uploaded', 'success']])
    expect(await toasts(async () => { throw new Error('no json') })).toEqual([['agents.toast.avatar_uploaded', 'success']])
  })
})
