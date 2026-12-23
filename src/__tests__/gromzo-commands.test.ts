// GSLASHCMD1222: the owner's slash commands from Gromzo (src/web/gromzo-commands.ts), the queue of busy writes that
// answers there (pending-write.ts), and that nothing of it can be reached over HTTP or from this user's own socket.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import net from 'node:net'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  answerGromzo, gromzoPauseMs, readGromzoCommand, replyText, runGromzoCommand, serveGromzoRound, setGromzoCommandsStateForTest,
  socketTrust, startGromzoCommands, CUT_LINE, REPLY_MAX_BYTES, TOO_OLD_REPLY, WAITED_REPLY, WRITE_MAX_AGE_MS, WRITE_START_WITHIN_MS,
  type GromzoCommand, type GromzoCommandDeps, type TrustProbe,
} from '../web/gromzo-commands.js'
import { clearCommandsForTest, commandNames, dispatchCommand, registerCommand, renderHelp, type CommandContext } from '../web/commands.js'
import { registerBuiltinCommands } from '../web/builtin-commands.js'
import { registerTopicCommands } from '../web/topic-commands.js'
import { loadCustomCommands, promptNotFromGromzo, type RunDeps } from '../web/custom-commands.js'
import { MxdDashError, mxdDashCall, type MxdDashReply, type MxdDashRequest } from '../web/mxd-dash.js'
import { answerQueued, queuePendingWrite, readPendingWrite, runPendingWrite, setGromzoAnswer, PENDING_WRITE_TTL_MS, type PendingOrigin } from '../web/pending-write.js'
import { withRetry } from '../web/main-model.js'
import { gromzoChannelBlock, liveBlockSpecs } from '../web/system-status.js'
import type { CustomCommandRow } from '../db.js'

const telegram = vi.hoisted(() => vi.fn(async (_text: string) => true))
vi.mock('../notify.js', async (orig) => ({ ...(await orig<object>()), notifyChannel: telegram }))

const NOW = 1_800_000_000_000
const ID = 'a'.repeat(32)
const NEXT = 'b'.repeat(32)
const cmd = (text: string, over: Partial<GromzoCommand> = {}): GromzoCommand =>
  ({ id: ID, name: text.slice(1).split(' ')[0].toLowerCase(), text, originMs: NOW, receivedMs: NOW, ...over })
const wire = (c: GromzoCommand) => ({ id: c.id, name: c.name, text: c.text, origin_ms: c.originMs, received_ms: c.receivedMs })
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }

interface Rig extends GromzoCommandDeps {
  sent: MxdDashRequest[]
  queued: Array<{ text: string, continuation: string | null }>
  clock: { now: number }
}
function rig(over: Partial<GromzoCommandDeps> = {}, reply: (r: MxdDashRequest) => MxdDashReply | Promise<MxdDashReply> = (r) => ({ ok: true, sent: true, ...(r.more ? { next: { id: NEXT, expires_in: 900 } } : {}) })): Rig {
  const sent: MxdDashRequest[] = []
  const queued: Rig['queued'] = []
  const clock = { now: NOW }
  return {
    sent, queued, clock,
    socket: () => '/run/m/d.sock',
    trust: () => 'ok',
    call: async (_socket, r) => { sent.push(r); return reply(r) },
    now: () => clock.now,
    sleep: async () => {},
    quota: async () => 'KERET',
    queue: (text, continuation) => { queued.push({ text, continuation }) },
    ...over,
  }
}
/** The loop's own line for the writes. */
function lane() {
  let line: Promise<void> = Promise.resolve()
  return (job: () => Promise<void>) => (line = line.then(job, job))
}
const direct = (job: () => Promise<void>) => job()

beforeEach(() => { clearCommandsForTest(); telegram.mockClear() })
afterEach(() => { setGromzoAnswer(null); setGromzoCommandsStateForTest(null); clearCommandsForTest() })

describe('the socket (A1)', () => {
  const probe = (dir: object, sock: object, over: Partial<TrustProbe> = {}): TrustProbe => {
    const base = { uid: 200, isSymbolicLink: () => false, isSocket: () => false, isDirectory: () => false }
    return {
      uid: 501, writable: () => false,
      lstat: (p) => (p === '/run/m/d.sock' ? { ...base, isSocket: () => true, ...sock } : { ...base, isDirectory: () => true, ...dir }),
      ...over,
    }
  }
  const trust = (dir: object, sock: object, over: Partial<TrustProbe> = {}) => socketTrust('/run/m/d.sock', probe(dir, sock, over))
  const link = { isSymbolicLink: () => true }

  it('only another user\'s real socket in another user\'s folder counts', () => {
    expect(trust({}, {})).toBe('ok')
    expect(trust({ uid: 501 }, {})).toBe('untrusted')
    expect(trust({}, { uid: 501 })).toBe('untrusted')
    expect(trust({ ...link, isDirectory: () => false }, {})).toBe('untrusted')
    expect(trust(link, {})).toBe('untrusted')
    expect(trust({ isDirectory: () => false }, {})).toBe('untrusted')
    expect(trust({}, { ...link, isSocket: () => false })).toBe('untrusted')
    expect(trust({}, link)).toBe('untrusted')
    expect(trust({}, { isSocket: () => false })).toBe('untrusted')
    expect(trust({}, {}, { writable: () => true })).toBe('untrusted')
    expect(trust({}, {}, { uid: -1 })).toBe('untrusted')
  })

  it('a root dashboard can write anywhere: the owner decides alone', () => {
    expect(trust({}, {}, { uid: 0, writable: () => true })).toBe('ok')
    expect(trust({ uid: 0 }, {}, { uid: 0 })).toBe('untrusted')
  })

  it('no socket is "missing", an unreadable one is not trusted', () => {
    const fail = (code: string) => ({ lstat: () => { throw Object.assign(new Error(code), { code }) } })
    expect(trust({}, {}, fail('ENOENT'))).toBe('missing')
    expect(trust({}, {}, fail('EACCES'))).toBe('untrusted')
  })

  it('a fake mxd of this user is never asked: its /stop does not run', async () => {
    const ran = vi.fn()
    registerCommand({ name: 'stop', kind: 'write', description: 'x', run: ran })
    // Short: a unix socket path has about 100 characters.
    const dir = mkdtempSync(join(tmpdir(), 'gzc-'))
    const path = join(dir, 'd.sock')
    let connections = 0
    const server = net.createServer((s) => {
      connections++
      s.on('error', () => {})
      s.on('data', () => s.write(JSON.stringify({ ok: true, command: wire(cmd('/stop most')) }) + '\n'))
    })
    await new Promise<void>((r) => server.listen(path, r))
    try {
      const d = rig({ socket: () => path, call: (socketPath, r, timeoutMs) => mxdDashCall(r, { socketPath, timeoutMs }) })
      const start = vi.fn()
      expect(await serveGromzoRound({ ...d, trust: (s) => socketTrust(s) }, start)).toBe('untrusted')
      const viaLink = join(dir, 'l.sock')
      symlinkSync(path, viaLink)
      expect(socketTrust(viaLink)).toBe('untrusted')
      expect(connections).toBe(0)
      expect(start).not.toHaveBeenCalled()
      // The control: without the check this socket would hand the command over.
      expect(await serveGromzoRound(d, start)).toBe('taken')
      expect(start).toHaveBeenCalledTimes(1)
      expect(ran).not.toHaveBeenCalled()
    } finally {
      await new Promise((r) => { server.close(r) })
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('an answer is not handed to an untrusted socket either', async () => {
    const d = rig({ trust: () => 'untrusted' })
    expect(await answerGromzo(ID, 'x', false, d)).toEqual({ sent: false, next: null })
    expect(d.sent).toEqual([])
  })

  it('the socket that was checked is the one that is asked, also when .env changes in between', async () => {
    let n = 0
    const seen: string[] = []
    const d = rig({
      socket: () => `/s${++n}`,
      trust: (s) => { seen.push(`check ${s}`); return 'ok' },
      call: async (s, r) => { seen.push(`${String(r.verb)} ${s}`); return r.verb === 'command_wait' ? { ok: true, command: null } : { ok: false, error: n < 3 ? 'send_failed' : 'expired' } },
    })
    await serveGromzoRound(d, () => {})
    await answerGromzo(ID, 'x', false, d)
    expect(seen).toEqual(['check /s1', 'command_wait /s1', 'check /s2', 'command_reply /s2', 'check /s3', 'command_reply /s3'])
  })
})

describe('one round', () => {
  beforeEach(() => { registerCommand({ name: 'status', kind: 'read', description: 'x', run: () => {} }) })
  const round = (reply: MxdDashReply | Error) => {
    const start = vi.fn()
    const d = rig({ call: async () => { if (reply instanceof Error) throw reply; return reply } })
    return serveGromzoRound(d, start).then((r) => ({ r, start }))
  }

  it('asks with the names of the registry, and names what came back', async () => {
    const d = rig({}, () => ({ ok: true, command: null }))
    registerCommand({ name: 'options', kind: 'read', description: 'x', channels: ['discord'], run: () => {} })
    expect(await serveGromzoRound(d, () => {})).toBe('idle')
    expect(d.sent).toEqual([{ verb: 'command_wait', names: ['status'] }])
    expect((await round({ ok: false, error: 'already_waiting' })).r).toBe('busy')
    expect((await round({ ok: false, error: 'contended' })).r).toBe('busy')
    expect((await round({ ok: false, error: 'unknown_verb' })).r).toBe('unsupported')
    expect((await round({ ok: false, error: 'auth_required' })).r).toBe('no_token')
    expect((await round({ ok: false, error: 'forbidden' })).r).toBe('bad_reply')
    expect((await round(new MxdDashError('not_running'))).r).toBe('mxd_down')
    expect((await round(new MxdDashError('malformed'))).r).toBe('bad_reply')
  })

  it('a command in another shape than mxd\'s is not started', async () => {
    const good = wire(cmd('/status'))
    const ok = await round({ ok: true, command: good })
    expect([ok.r, ok.start.mock.calls.length]).toEqual(['taken', 1])
    for (const bad of [{ id: 'x' }, { id: ID.toUpperCase() }, { name: 'stop' }, { text: '/stop x' }, { text: 'status' }, { origin_ms: '5' }, { origin_ms: 0 }, { received_ms: 1.5 }, { received_ms: undefined }]) {
      const b = await round({ ok: true, command: { ...good, ...bad } })
      expect([b.r, b.start.mock.calls.length], JSON.stringify(bad)).toEqual(['bad_reply', 0])
    }
    // Listed is what was asked for.
    expect(readGromzoCommand(wire(cmd('/stop x')), ['status'])).toBeNull()
  })

  it('waits below mxd\'s 8 s patience where the next round may work, and longer where it cannot', () => {
    expect((['idle', 'taken'] as const).map(gromzoPauseMs)).toEqual([0, 0])
    expect((['busy', 'mxd_down', 'no_token', 'bad_reply'] as const).map(gromzoPauseMs)).toEqual([5000, 5000, 5000, 5000])
    expect((['unsupported', 'untrusted'] as const).map(gromzoPauseMs)).toEqual([60_000, 60_000])
  })
})

describe('running a command', () => {
  it('the registry runs it as a Gromzo command and the answer goes back under its id', async () => {
    let ctx: CommandContext | null = null
    registerCommand({ name: 'status', kind: 'read', description: 'x', run: async (c) => { ctx = c; await c.reply('egy'); await c.reply('kettő') } })
    const d = rig()
    await runGromzoCommand(cmd('/status'), d, direct)
    expect(d.sent).toEqual([{ verb: 'command_reply', id: ID, text: 'egy\n\nkettő' }])
    expect(ctx!.channel).toBe('gromzo')
    expect(d.queued).toEqual([])
  })

  it('a write older than 10 minutes by either clock does not run, a read does', async () => {
    const ran = vi.fn(async (c: CommandContext) => c.reply('fut'))
    registerCommand({ name: 'stop', kind: 'write', description: 'x', run: ran })
    registerCommand({ name: 'status', kind: 'read', description: 'x', run: ran })
    const old = NOW - WRITE_MAX_AGE_MS - 1
    const d = rig()
    await runGromzoCommand(cmd('/stop ok', { originMs: old }), d, direct)
    await runGromzoCommand(cmd('/stop ok', { receivedMs: old }), d, direct)
    expect(ran).not.toHaveBeenCalled()
    expect(d.sent.map((r) => r.text)).toEqual([TOO_OLD_REPLY('stop'), TOO_OLD_REPLY('stop')])
    await runGromzoCommand(cmd('/stop ok', { originMs: old + 1, receivedMs: old + 1 }), d, direct)
    await runGromzoCommand(cmd('/status', { originMs: old }), d, direct)
    expect(ran).toHaveBeenCalledTimes(2)
  })

  it('/stop runs while another write is still running; the other writes wait for each other', async () => {
    const order: string[] = []
    let release = () => {}
    registerCommand({ name: 'new', kind: 'write', source: 'custom', description: 'x', run: async () => { order.push('new'); await new Promise<void>((r) => { release = r }); order.push('new vége') } })
    registerCommand({ name: 'model', kind: 'write', description: 'x', run: () => { order.push('model') } })
    registerCommand({ name: 'stop', kind: 'write', description: 'x', run: () => { order.push('stop') } })
    registerCommand({ name: 'status', kind: 'read', description: 'x', run: () => { order.push('status') } })
    // The whole loop: four commands come one after the other, then nothing.
    const lines = ['/new', '/model opus', '/stop baj', '/status']
    let loop: { stop: () => void } | null = null
    const d = rig({}, async (r) => {
      if (r.verb !== 'command_wait') return { ok: true, sent: true }
      const line = lines.shift()
      if (line) return { ok: true, command: wire(cmd(line)) }
      loop?.stop()
      return new Promise<MxdDashReply>(() => {})
    })
    loop = startGromzoCommands(d)
    await vi.waitFor(() => expect(order).toContain('status'))
    expect(order).toEqual(['new', 'stop', 'status'])
    release()
    await vi.waitFor(() => expect(order).toContain('model'))
    expect(order).toEqual(['new', 'stop', 'status', 'new vége', 'model'])
  })

  it('a write that waited behind another one past mxd\'s limit does not start', async () => {
    const ran = vi.fn()
    let release = () => {}
    registerCommand({ name: 'new', kind: 'write', description: 'x', run: () => new Promise<void>((r) => { release = r }) })
    registerCommand({ name: 'model', kind: 'write', description: 'x', run: ran })
    const d = rig()
    const turn = lane()
    const a = runGromzoCommand(cmd('/new'), d, turn)
    const b = runGromzoCommand(cmd('/model opus'), d, turn)
    await flush()
    d.clock.now += WRITE_START_WITHIN_MS + 1
    release()
    await Promise.all([a, b])
    expect(ran).not.toHaveBeenCalled()
    expect(d.sent[1].text).toBe(WAITED_REPLY('model'))
  })

  it('/usage has the quota lines in front, its help does not', async () => {
    registerCommand({ name: 'usage', kind: 'read', description: 'x', help: () => 'SÚGÓ', run: (c) => c.reply('tokenek') })
    const d = rig()
    await runGromzoCommand(cmd('/usage'), d, direct)
    await runGromzoCommand(cmd('/usage ?'), d, direct)
    expect(d.sent.map((r) => r.text)).toEqual(['KERET\n\ntokenek', 'SÚGÓ'])
  })

  it('a command that breaks is answered without the error\'s bytes', async () => {
    registerCommand({ name: 'usage', kind: 'read', description: 'x', run: () => {} })
    const d = rig({ quota: async () => { throw new Error('titkos részlet') } })
    await runGromzoCommand(cmd('/usage'), d, direct)
    expect(d.sent).toHaveLength(1)
    expect(String(d.sent[0].text)).not.toContain('titkos')
  })
})

describe('the answer', () => {
  it('is what mxd takes: no control character, never empty, within its limit', () => {
    expect(replyText('a\r\nb\u0007\tc\u009b')).toBe('a\nb\tc')
    expect(replyText('a\rb\u001b[1mc\u000c')).toBe('a\nb[1mc')
    expect(replyText(' \u0000 ')).toBe('Kész.')
    const long = replyText(Array.from({ length: 3000 }, (_, i) => `${i}. árvíztűrő`).join('\n'))
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(16 * 1024)
    expect(long.endsWith(`árvíztűrő\n${CUT_LINE}`)).toBe(true)
    const one = replyText('x' + 'ű'.repeat(REPLY_MAX_BYTES))
    expect(Buffer.byteLength(one)).toBeLessThanOrEqual(16 * 1024)
    expect(one).not.toContain('\ufffd')
  })

  it('is tried again only where nothing went out, three times at most', async () => {
    let n = 0
    const flaky = rig({}, () => (++n < 3 ? { ok: false, error: 'send_failed' } : { ok: true, sent: true }))
    expect(await answerGromzo(ID, 'x', false, flaky)).toEqual({ sent: true, next: null })
    expect(flaky.sent).toHaveLength(3)
    const dead = rig({ call: async () => { n++; throw new MxdDashError('closed') } })
    n = 0
    expect((await answerGromzo(ID, 'x', false, dead)).sent).toBe(false)
    expect(n).toBe(3)
    for (const final of ['expired', 'unknown_command', 'room_changed', 'no_more']) {
      const d = rig({}, () => ({ ok: false, error: final }))
      expect((await answerGromzo(ID, 'x', false, d)).sent).toBe(false)
      expect(d.sent, final).toHaveLength(1)
    }
  })
})

describe('a busy write (A5)', () => {
  let dir = ''
  let file = ''
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'gzq-')); file = join(dir, 'pending.json') })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })
  const busy = () => registerCommand({ name: 'model', kind: 'write', description: 'x', touches: ['model'], run: (c, a) => c.reply(withRetry(`/model ${a.join(' ')}`, { ok: false, busy: true, text: 'foglalt.' }, c, file)) })

  it('is queued only after the owner was told, with mxd\'s id for the later answer', async () => {
    busy()
    const d = rig()
    await runGromzoCommand(cmd('/model opus'), d, direct)
    expect(d.sent[0].more).toBe(true)
    expect(String(d.sent[0].text)).toContain('A kör végén megpróbálom')
    expect(d.queued).toEqual([{ text: '/model opus', continuation: NEXT }])
    expect(readPendingWrite(file)).toBeNull()
    // The answer did not go out: mxd tells the owner "not run again", so it must not be.
    const lost = rig({}, () => ({ ok: false, error: 'expired' }))
    await runGromzoCommand(cmd('/model opus'), lost, direct)
    expect(lost.queued).toEqual([])
  })

  it('answers where it was typed: Gromzo under its id, a row without a channel on Telegram', async () => {
    const from: PendingOrigin = { ownerId: 0, channel: 'gromzo', continuation: NEXT }
    registerCommand({ name: 'model', kind: 'write', description: 'x', run: (c) => c.reply('Átváltva.') })
    const told: Array<[string, PendingOrigin]> = []
    const deps = { notify: async (t: string, to: PendingOrigin) => { told.push([t, to]) }, dispatch: dispatchCommand, file }
    queuePendingWrite('/model opus', from, NOW, file)
    expect(await runPendingWrite(NOW + 5000, deps)).toBe('ran')
    expect(told[0][0]).toContain('Átváltva.')
    expect(told[0][1]).toMatchObject({ channel: 'gromzo', continuation: NEXT })
    writeFileSync(file, JSON.stringify({ text: '/model opus', ownerId: 42, queuedAt: NOW, deadline: NOW + 9000 }))
    expect(await runPendingWrite(NOW + 5000, deps)).toBe('ran')
    expect(told[1][1]).toMatchObject({ ownerId: 42 })
    expect(told[1][1].channel).toBeUndefined()
    queuePendingWrite('/model opus', from, NOW, file)
    expect(await runPendingWrite(NOW + PENDING_WRITE_TTL_MS + 1, deps)).toBe('expired')
    expect(told[2][1]).toMatchObject({ channel: 'gromzo', continuation: NEXT })
  })

  it('still busy: queued again with the same id and deadline, nothing said', async () => {
    busy()
    queuePendingWrite('/model opus', { ownerId: 0, channel: 'gromzo', continuation: NEXT }, NOW, file)
    const notify = vi.fn(async () => {})
    expect(await runPendingWrite(NOW + 5000, { notify, dispatch: dispatchCommand, file })).toBe('still-busy')
    expect(readPendingWrite(file)).toMatchObject({ channel: 'gromzo', continuation: NEXT, deadline: NOW + PENDING_WRITE_TTL_MS })
    expect(notify).not.toHaveBeenCalled()
  })

  it('one that a later write replaces or overrides says so under its own id', async () => {
    const answers: Array<[string, string]> = []
    setGromzoAnswer(async (id, text) => { answers.push([id, text]); return true })
    const from: PendingOrigin = { ownerId: 0, channel: 'gromzo', continuation: NEXT }
    queuePendingWrite('/model opus', from, NOW, file)
    queuePendingWrite('/new', 42, NOW, file)
    await flush()
    expect(answers).toEqual([[NEXT, 'Nem futott le: /model opus. Egy későbbi parancs (/new) felülírta.']])
    // A replaced Telegram one is dropped without a word, as before.
    queuePendingWrite('/model opus', from, NOW, file)
    await flush()
    expect(answers).toHaveLength(1)
    expect(telegram).not.toHaveBeenCalled()
    registerCommand({ name: 'model', kind: 'write', description: 'x', touches: ['model'], run: () => {} })
    withRetry('/model default', { ok: true, text: 'kész' }, { ownerId: 42, now: NOW }, file)
    await flush()
    expect(answers).toHaveLength(2)
    expect(readPendingWrite(file)).toBeNull()
  })

  it('an outcome that cannot be delivered to Gromzo goes to no other channel', async () => {
    const send = vi.fn(async () => false)
    setGromzoAnswer(send)
    await answerQueued('x', { ownerId: 0, channel: 'gromzo', continuation: NEXT })
    await answerQueued('x', { ownerId: 0, channel: 'gromzo' })
    expect(send).toHaveBeenCalledTimes(1)
    expect(telegram).not.toHaveBeenCalled()
    await answerQueued('egy régi sor', { ownerId: 42 })
    expect(send).toHaveBeenCalledTimes(1)
    expect(telegram.mock.calls).toEqual([['egy régi sor']])
  })
})

describe('which commands exist from Gromzo', () => {
  it('the builtins of the plan, without the Telegram topics and the Discord switches', () => {
    registerBuiltinCommands()
    registerTopicCommands()
    expect(commandNames('gromzo')).toEqual(['approvals', 'board', 'commands', 'context', 'help', 'jobs', 'model', 'queue', 'resume', 'runs', 'status', 'stop', 'usage'])
    for (const c of ['telegram', 'discord'] as const) expect(commandNames(c), c).toContain('topic')
    expect(renderHelp('gromzo')).not.toContain('/topic')
    expect(renderHelp()).toContain('/topic')
  })

  it('/help and its own help list what works from here', async () => {
    registerBuiltinCommands()
    registerTopicCommands()
    const d = rig()
    await runGromzoCommand(cmd('/help'), d, direct)
    await runGromzoCommand(cmd('/help ?'), d, direct)
    expect(d.sent.map((r) => r.text)).toEqual([replyText(renderHelp('gromzo')), replyText(renderHelp('gromzo'))])
  })

  it('an actions command runs, a prompt command says that it is not available from here (A4)', async () => {
    const row = (name: string, kind: string, body: string): CustomCommandRow =>
      ({ name, description: '', kind, body, enabled: 1, updated_by: 'shipped-default', updated_at: 1, last_run_definition_at: null }) as unknown as CustomCommandRow
    const rows = [row('new', 'actions', JSON.stringify([{ action: 'context clear' }])), row('napi', 'prompt', 'mondd el a napot')]
    const clear = vi.fn(async () => ({ ok: true, text: 'törölve' }))
    const sendPrompt = vi.fn(() => 1)
    loadCustomCommands({ clear, sendPrompt, getRow: (n: string) => rows.find((r) => r.name === n), markRun: () => {} } as unknown as RunDeps, rows)
    const d = rig()
    await runGromzoCommand(cmd('/new'), d, direct)
    await runGromzoCommand(cmd('/napi'), d, direct)
    expect(clear).toHaveBeenCalledTimes(1)
    expect(sendPrompt).not.toHaveBeenCalled()
    expect(d.sent[1].text).toBe(promptNotFromGromzo('napi'))
    loadCustomCommands({} as RunDeps, [])
  })

  it('/status shows the state of this way, not the Telegram pairing', async () => {
    const rows = gromzoChannelBlock(NOW).rows
    const label = (c?: 'telegram' | 'discord' | 'gromzo') => liveBlockSpecs(NOW, c).filter((b) => b.title === 'CSATORNA').map((b) => b.rows.map((r) => r.label).join())
    expect(label('gromzo')).toEqual([rows.map((r) => r.label).join()])
    expect(label('telegram')).not.toEqual(label('gromzo'))
    expect(rows.map((r) => r.label)).toEqual(['Kapcsolat', 'Chat-parancsok', 'Hiba-napló (24 óra)'])
    setGromzoCommandsStateForTest('taken')
    expect(await rows[1].collect()).toContain('engedélyezve')
    setGromzoCommandsStateForTest('untrusted')
    expect(await rows[1].collect()).toContain('kikapcsolva')
  })
})
