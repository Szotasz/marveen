import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// GTYPINGAUTOCODEX1214 (owner decision 12-14 19:23): a Codex agent's Gromzo typing notice is the bridge's
// job (src/web/gromzo-codex-bridge.ts): on when the owner's message is handed on, refreshed, off when the reply goes
// out, at most TYPING_MAX_MS, gone when the bridge stops, never while the fleet is frozen. The agent's own typing tool
// stays. Every clock here is a fake one.

const root = mkdtempSync(join(tmpdir(), 'gz-typing-'))
vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), get PROJECT_ROOT() { return root } }))

const frozen = { value: false }
vi.mock('../web/fleet-freeze.js', async (orig) => ({
  ...(await orig<typeof import('../web/fleet-freeze.js')>()),
  isFleetFrozen: () => frozen.value,
}))

const bridge = await import('../web/gromzo-codex-bridge.js')
const { TypingKeeper, TYPING_REFRESH_MS, TYPING_MAX_MS } = bridge

mkdirSync(join(root, 'store'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** A fake clock for the keeper: `advance` runs every live timer once per elapsed interval. */
function fakeClock() {
  let t = 0
  let next = 0
  const live = new Map<number, { fn: () => void; ms: number; due: number }>()
  return {
    timers: {
      every: (fn: () => void, ms: number) => { next += 1; live.set(next, { fn, ms, due: t + ms }); return next },
      cancel: (h: unknown) => { live.delete(h as number) },
      now: () => t,
    },
    get live() { return live.size },
    advance(ms: number) {
      const end = t + ms
      for (;;) {
        let first: [number, { fn: () => void; ms: number; due: number }] | null = null
        for (const e of live) if (e[1].due <= end && (first === null || e[1].due < first[1].due)) first = e
        if (first === null) break
        t = first[1].due
        first[1].due += first[1].ms
        first[1].fn()
      }
      t = end
    },
  }
}

const flush = () => new Promise(r => setTimeout(r, 0))

describe('TypingKeeper', () => {
  function keeper(send?: (on: boolean) => Promise<void>) {
    const clock = fakeClock()
    const sent: boolean[] = []
    const logs: string[] = []
    const k = new TypingKeeper(send ?? (async (on) => { sent.push(on) }), (m) => logs.push(m), clock.timers)
    return { k, clock, sent, logs }
  }

  it('the plugin\'s values: refresh just after 3 s, at most 10 minutes', () => {
    expect([TYPING_REFRESH_MS, TYPING_MAX_MS]).toEqual([3_200, 600_000])
  })

  it('start: on at once, then refreshed on every interval', () => {
    const { k, clock, sent } = keeper()
    k.start()
    expect(sent).toEqual([true])
    clock.advance(TYPING_REFRESH_MS * 3)
    expect(sent).toEqual([true, true, true, true])
    expect(k.active).toBe(true)
  })

  it('stop: one off, the timer gone; a second stop and a stop without a start send nothing', () => {
    const { k, clock, sent } = keeper()
    k.stop()
    expect(sent).toEqual([])
    k.start()
    k.stop()
    k.stop()
    expect(sent).toEqual([true, false])
    expect(clock.live).toBe(0)
    clock.advance(TYPING_REFRESH_MS * 5)
    expect(sent).toEqual([true, false])
  })

  it('the time limit: with no reply the notice goes off by itself and stays off', () => {
    const { k, clock, sent } = keeper()
    k.start()
    clock.advance(TYPING_MAX_MS + TYPING_REFRESH_MS)
    expect(sent.at(-1)).toBe(false)
    expect(sent.filter(on => !on)).toHaveLength(1)
    expect(k.active).toBe(false)
    expect(clock.live).toBe(0)
    const n = sent.length
    clock.advance(TYPING_REFRESH_MS * 10)
    expect(sent).toHaveLength(n)
  })

  it('several messages: one timer, and the limit counts from the last one', () => {
    const { k, clock, sent } = keeper()
    k.start()
    clock.advance(TYPING_MAX_MS - TYPING_REFRESH_MS)
    k.start()
    k.start()
    expect(clock.live).toBe(1)
    expect(sent.filter(on => on).length).toBe(Math.floor((TYPING_MAX_MS - TYPING_REFRESH_MS) / TYPING_REFRESH_MS) + 1)
    clock.advance(TYPING_MAX_MS - TYPING_REFRESH_MS)
    expect(k.active).toBe(true)
    clock.advance(2 * TYPING_REFRESH_MS)
    expect(k.active).toBe(false)
  })

  it('a reply turns it off, unless an owner message arrived after the reply began', () => {
    const { k, sent } = keeper()
    k.start()
    const mark = k.mark
    k.start()
    k.stopUnlessStartedSince(mark)
    expect(k.active).toBe(true)
    k.stopUnlessStartedSince(k.mark)
    expect(k.active).toBe(false)
    expect(sent).toEqual([true, false])
  })

  it('halt: the timer goes and nothing is sent', () => {
    const { k, clock, sent } = keeper()
    k.start()
    expect(k.halt()).toBe(true)
    expect(k.halt()).toBe(false)
    clock.advance(TYPING_REFRESH_MS * 3)
    expect(sent).toEqual([true])
    expect(clock.live).toBe(0)
  })

  it('a failing notice never throws out of start or stop, and a failing refresh is logged once per on period', async () => {
    let calls = 0
    const { k, clock, logs } = keeper(async () => { calls += 1; throw new Error('mxd_down') })
    expect(() => k.start()).not.toThrow()
    clock.advance(TYPING_REFRESH_MS * 4)
    await flush()
    expect(calls).toBe(5)
    expect(logs).toEqual(['typing on failed: mxd_down'])
    k.stop()
    await flush()
    expect(logs).toEqual(['typing on failed: mxd_down', 'typing off failed: mxd_down'])
  })

  it('a send that throws synchronously is caught the same way', async () => {
    const { k, logs } = keeper(() => { throw new Error('sync') })
    expect(() => k.start()).not.toThrow()
    await flush()
    expect(logs).toEqual(['typing on failed: sync'])
  })
})

/** A fake mxd agent.sock: hello with the token, recv from a queue, typing answered `typingReply`. */
function fakeMxd(token: string) {
  const sockDir = mkdtempSync(join(tmpdir(), 'gzt-'))
  const sock = join(sockDir, 'agent.sock')
  mkdirSync(join(sockDir, 'tokens'))
  const inbox: unknown[] = []
  const calls: Array<Record<string, unknown>> = []
  const state = { typingReply: { ok: true } as Record<string, unknown>, sendReply: { ok: true } as Record<string, unknown>, holdHello: false }
  const conns: net.Socket[] = []
  const held: Array<() => void> = []
  const server = net.createServer(c => {
    conns.push(c)
    let buf = ''
    // A stopped bridge destroys its end while an answer is on the way: that EPIPE belongs to the fake, not the test.
    c.on('error', () => {})
    c.setEncoding('utf8')
    c.on('data', (d: string) => {
      buf += d
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        const req = JSON.parse(buf.slice(0, i)) as Record<string, unknown>
        buf = buf.slice(i + 1)
        calls.push(req)
        let reply: Record<string, unknown> = { ok: true }
        if (req.verb === 'hello' && req.token !== token) reply = { ok: false, error: 'bad_token' }
        if (req.verb === 'recv') reply = inbox.length ? { ok: true, message: inbox.shift() } : { ok: true, empty: true }
        if (req.verb === 'typing') reply = state.typingReply
        if (req.verb === 'send') reply = state.sendReply
        const answer = JSON.stringify(reply) + '\n'
        if (req.verb === 'hello' && state.holdHello) { held.push(() => c.write(answer)); continue }
        c.write(answer)
      }
    })
  })
  return {
    sock, sockDir, inbox, calls, state,
    /** mxd drops every connection (the bridge reconnects). */
    dropAll: () => { for (const c of conns.splice(0)) c.destroy() },
    releaseHello: () => { for (const w of held.splice(0)) w() },
    held: () => held.length,
    typing: () => calls.filter(c => c.verb === 'typing').map(c => c.on),
    listen: () => new Promise<void>(r => server.listen(sock, () => r())),
    close: () => new Promise<void>(r => server.close(() => { rmSync(sockDir, { recursive: true, force: true }); r() })),
  }
}

async function waitFor<T>(probe: () => T | null | undefined | false, ms = 10_000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = probe()
    if (v) return v
    if (Date.now() > end) throw new Error('waitFor timed out')
    await new Promise(r => setTimeout(r, 25))
  }
}

/** Long enough for any call the bridge made to reach the fake mxd and be counted. */
const settle = () => new Promise(r => setTimeout(r, 150))

const ownerText = (body: string) => ({ sender_role: 'owner', verified: true, kind: 'text', body, chat: 'gz0123456789abcdef0123', msg: 'gzabcdef0123456789abcd', ts_ms: 1797200000000 })
const colleagueText = { sender_role: 'colleague', verified: true, kind: 'text', body: 'Szia', chat: 'gz0123456789abcdef0123', msg: 'gzabcdef0123456789abce' }

describe('the bridge keeps the typing notice', () => {
  const token = 'T'.repeat(43)
  let mxd: ReturnType<typeof fakeMxd>
  let clock: ReturnType<typeof fakeClock>
  let queued: Array<[string, string, string]>
  beforeEach(async () => {
    mxd = fakeMxd(token)
    await mxd.listen()
    writeFileSync(join(mxd.sockDir, 'tokens', 'codext.token'), `${token}\n`)
    clock = fakeClock()
    queued = []
    frozen.value = false
  })
  afterEach(async () => { bridge.stopGromzoCodexBridge('codext'); await mxd.close() })
  const start = (enqueue?: (f: string, t: string, c: string) => void) => bridge.startGromzoCodexBridge('codext', mxd.sock, {
    enqueue: enqueue ?? ((f, t, c) => { queued.push([f, t, c]) }), alreadyQueued: () => false, ledgerIn: () => {}, typingTimers: clock.timers,
  })

  it('on when the owner\'s message is handed on, refreshed, off when the reply goes out', async () => {
    mxd.inbox.push(ownerText('Szia'))
    let typingAtEnqueue = -1
    start((f, t, c) => { typingAtEnqueue = mxd.typing().length; queued.push([f, t, c]) })
    await waitFor(() => queued.length === 1 && mxd.typing().length === 1)
    expect(mxd.typing()).toEqual([true])
    // The delivery came first: the row was queued before any notice was asked for, and the notice came after the hello.
    expect(typingAtEnqueue).toBe(0)
    expect(mxd.calls[0].verb).toBe('hello')
    clock.advance(TYPING_REFRESH_MS * 2)
    await waitFor(() => mxd.typing().length === 3)
    expect(await bridge.gromzoCodexSend('codext', 'Kész.')).toMatchObject({ error: null })
    await waitFor(() => mxd.typing().length === 4)
    expect(mxd.typing()).toEqual([true, true, true, false])
    expect(clock.live).toBe(0)
    clock.advance(TYPING_REFRESH_MS * 5)
    await settle()
    expect(mxd.typing()).toEqual([true, true, true, false])
  })

  it('off by itself at the time limit when no reply goes out', async () => {
    mxd.inbox.push(ownerText('Szia'))
    start()
    await waitFor(() => mxd.typing().length === 1)
    clock.advance(TYPING_MAX_MS + TYPING_REFRESH_MS)
    await waitFor(() => mxd.typing().at(-1) === false)
    expect(mxd.typing().filter(on => !on)).toHaveLength(1)
    expect(clock.live).toBe(0)
  })

  it('off with the bridge: stopping it ends the timer and sends nothing more', async () => {
    mxd.inbox.push(ownerText('Szia'))
    start()
    await waitFor(() => mxd.typing().length === 1)
    bridge.stopGromzoCodexBridge('codext')
    expect(clock.live).toBe(0)
    clock.advance(TYPING_REFRESH_MS * 5)
    await settle()
    expect(mxd.typing()).toEqual([true])
  })

  it('several owner messages keep one timer', async () => {
    mxd.inbox.push(ownerText('egy'), ownerText('kettő'), ownerText('három'))
    start()
    await waitFor(() => queued.length === 3)
    await settle()
    expect(clock.live).toBe(1)
    expect(mxd.typing()).toEqual([true])
  })

  it('a message that is not the owner\'s plain text starts nothing', async () => {
    mxd.inbox.push(colleagueText)
    start()
    await waitFor(() => queued.length === 1)
    await settle()
    expect(mxd.typing()).toEqual([])
    expect(clock.live).toBe(0)
  })

  it('a refused notice holds up neither the delivery nor the reply', async () => {
    mxd.state.typingReply = { ok: false, error: 'typing_refused' }
    mxd.inbox.push(ownerText('egy'))
    start()
    await waitFor(() => queued.length === 1 && mxd.typing().length === 1)
    mxd.inbox.push(ownerText('kettő'))
    await waitFor(() => queued.length === 2)
    expect(await bridge.gromzoCodexSend('codext', 'Kész.')).toMatchObject({ error: null })
  })

  it('a delivery whose notice throws still goes on to the next message', async () => {
    let n = 0
    mxd.state.typingReply = { ok: false, error: 'typing_refused' }
    mxd.inbox.push(ownerText('egy'), ownerText('kettő'))
    start(() => { n += 1 })
    await waitFor(() => n === 2)
  })

  it('never while the fleet is frozen: the message is delivered, no notice goes out', async () => {
    frozen.value = true
    mxd.inbox.push(ownerText('Szia'))
    start()
    await waitFor(() => queued.length === 1)
    clock.advance(TYPING_REFRESH_MS * 3)
    await settle()
    expect(mxd.typing()).toEqual([])
  })

  it('the agent\'s own off ends the refresh; its own on leaves the bridge\'s notice alone', async () => {
    mxd.inbox.push(ownerText('Szia'))
    start()
    await waitFor(() => mxd.typing().length === 1)
    expect(await bridge.gromzoCodexTyping('codext', true)).toBeNull()
    expect(clock.live).toBe(1)
    expect(await bridge.gromzoCodexTyping('codext', false)).toBeNull()
    expect(clock.live).toBe(0)
    clock.advance(TYPING_REFRESH_MS * 3)
    await settle()
    expect(mxd.typing()).toEqual([true, true, false])
  })

  it('the agent\'s own on without an owner message starts no refresh, and a reply then sends no extra off', async () => {
    start()
    await waitFor(() => mxd.calls.some(c => c.verb === 'recv'))
    expect(await bridge.gromzoCodexTyping('codext', true)).toBeNull()
    expect(clock.live).toBe(0)
    expect(await bridge.gromzoCodexSend('codext', 'Kész.')).toMatchObject({ error: null })
    await settle()
    expect(mxd.typing()).toEqual([true])
  })

  it('a reply that mxd refuses leaves the notice on', async () => {
    mxd.inbox.push(ownerText('Szia'))
    start()
    await waitFor(() => mxd.typing().length === 1)
    mxd.state.sendReply = { ok: false, error: 'send_refused' }
    expect(await bridge.gromzoCodexSend('codext', 'Kész.')).toMatchObject({ error: 'send_refused' })
    await settle()
    expect(clock.live).toBe(1)
    expect(mxd.typing()).toEqual([true])
  })

  it('after a reconnect no notice goes out before mxd accepted the new hello', async () => {
    mxd.inbox.push(ownerText('Szia'))
    start()
    await waitFor(() => mxd.typing().length === 1)
    mxd.state.holdHello = true
    mxd.dropAll()
    await waitFor(() => mxd.held() === 1)
    const at = mxd.calls.length
    clock.advance(TYPING_REFRESH_MS * 2)
    await settle()
    expect(mxd.calls.slice(at).filter(c => c.verb === 'typing')).toEqual([])
    mxd.state.holdHello = false
    mxd.releaseHello()
    await waitFor(() => mxd.calls.slice(at).some(c => c.verb === 'recv'))
    clock.advance(TYPING_REFRESH_MS)
    await waitFor(() => mxd.calls.slice(at).some(c => c.verb === 'typing'))
    expect(clock.live).toBe(1)
  })
})
