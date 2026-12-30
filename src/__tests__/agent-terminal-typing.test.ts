// TERMTYPING1223: typing in the dashboard terminal. The picture came every 700 ms only, so a typed letter showed up
// 0.35 s later on average (measured; the key itself reaches the pane in 15 ms). A key now refreshes the open streams of
// that agent at once, and the browser sends its keys one request at a time, in the order they were typed.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { Readable, Writable } from 'node:stream'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

// A tmux whose pane is a file: send-keys -l appends its last argument, capture-pane prints it.
const dir = mkdtempSync(join(tmpdir(), 'term-typing-'))
const PANE = join(dir, 'pane'), LOG = join(dir, 'log'), PATH0 = process.env.PATH
writeFileSync(join(dir, 'tmux'), `#!/bin/sh
echo "$1" >> '${LOG}'
case "$1" in
  capture-pane) cat '${PANE}' ;;
  send-keys) for a; do :; done; printf %s "$a" >> '${PANE}' ;;
esac
exit 0
`)
chmodSync(join(dir, 'tmux'), 0o755)
process.env.PATH = `${dir}:${PATH0}`
afterAll(() => { process.env.PATH = PATH0; rmSync(dir, { recursive: true, force: true }) })

vi.mock('../web/terminal-input-store.js', () => ({ readTerminalInputEnabled: () => true, writeTerminalInputEnabled: () => {} }))
const { tryHandleAgentTerminal, typingListenersForTest, TYPING_REFRESH_WINDOW_MS } = await import('../web/routes/agent-terminal.js')
const { MAIN_AGENT_ID } = await import('../config.js')

const captures = () => readFileSync(LOG, 'utf-8').split('\n').filter((l) => l === 'capture-pane').length
const open: EventEmitter[] = []
afterEach(() => { for (const r of open.splice(0)) r.emit('close') })
beforeEach(() => { writeFileSync(PANE, '> '); writeFileSync(LOG, '') })

async function stream(): Promise<{ req: EventEmitter; frames: string[]; until: (text: string) => Promise<number> }> {
  const req = Object.assign(new EventEmitter(), { headers: {}, socket: {} })
  const frames: string[] = []
  const res: any = new Writable({ write(c, _e, cb) { frames.push(JSON.parse(String(c).slice(6)).pane); cb() } })
  res.writeHead = () => res
  const url = new URL(`http://x/api/agents/${encodeURIComponent(MAIN_AGENT_ID)}/pane/stream`)
  await tryHandleAgentTerminal({ req, res, path: url.pathname, method: 'GET', url } as any)
  open.push(req)
  const until = async (text: string) => {
    const t0 = performance.now()
    while (!frames.some((f) => f.includes(text)) && performance.now() - t0 < 3000) await sleep(5)
    return performance.now() - t0
  }
  await until('> ')
  return { req, frames, until }
}

async function key(body: unknown): Promise<any> {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: {}, socket: {} })
  let out: any = null
  const res: any = { writeHead: () => res, setHeader() {}, end(c?: string) { if (c) out = JSON.parse(c) } }
  const url = new URL(`http://x/api/agents/${encodeURIComponent(MAIN_AGENT_ID)}/keys`)
  await tryHandleAgentTerminal({ req, res, path: url.pathname, method: 'POST', url, auth: { kind: 'session' } } as any)
  return out
}

describe('the picture after a key', () => {
  it('comes at once, not with the next 700 ms refresh', async () => {
    const s = await stream()
    await sleep(60) // right after a refresh: the next regular one is over 600 ms away
    const echo = s.until('> a')
    expect(await key({ keys: 'a' })).toEqual({ ok: true })
    expect(await echo).toBeLessThan(450)
  })

  it('keys coming faster than the first refresh do not put the picture off', async () => {
    const s = await stream()
    await sleep(60)
    const t0 = performance.now()
    let shown = 0
    while (performance.now() - t0 < 450 && !shown) {
      await key({ keys: 'k' })
      if (s.frames.some((f) => f.includes('> k'))) shown = performance.now() - t0
    }
    expect(shown).toBeGreaterThan(0)
  })

  it('every open window of the agent gets it', async () => {
    const [a, b] = [await stream(), await stream()]
    await key({ keys: 'x' })
    expect(Math.max(...await Promise.all([a.until('> x'), b.until('> x')]))).toBeLessThan(450)
  })

  it('an unchanged picture is not sent again and again while it watches for the echo', async () => {
    const s = await stream()
    await key({ special: 'Left' }) // the fake pane prints the key name once
    await s.until('Left')
    const n = s.frames.length
    await sleep(500)
    expect(s.frames.length - n).toBeLessThanOrEqual(1) // at most one regular refresh
    expect(captures()).toBeGreaterThan(4)
  })

  it('the quick refresh ends by itself, and at once when the window closes', async () => {
    const s = await stream()
    await key({ keys: 'a' })
    await sleep(TYPING_REFRESH_WINDOW_MS + 200)
    let n = captures()
    await sleep(500)
    expect(captures() - n).toBeLessThanOrEqual(1)
    await key({ keys: 'b' })
    s.req.emit('close')
    await sleep(100)
    n = captures()
    await sleep(300)
    expect(captures()).toBe(n)
  })
})

describe('a closed window', () => {
  it('leaves nothing behind, and the other open one is still served', async () => {
    const [a, b] = [await stream(), await stream()]
    a.req.emit('close')
    expect(typingListenersForTest.get(MAIN_AGENT_ID)?.size).toBe(1)
    await key({ keys: 'x' })
    expect(await b.until('> x')).toBeLessThan(450)
    b.req.emit('close')
    expect(typingListenersForTest.size).toBe(0)
  })
})

describe('typed text and pasted text', () => {
  it('letters typed in one go keep their spaces; a paste is still trimmed', async () => {
    await key({ keys: ' az ', typed: true })
    expect(readFileSync(PANE, 'utf-8')).toBe('>  az ')
    await key({ keys: ' kod\n', typed: 'yes' })
    await key({ keys: ' link \r\n' })
    expect(readFileSync(PANE, 'utf-8')).toBe('>  az kodlink')
  })
})

describe('the browser sends the keys in order', () => {
  const APP = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')
  const i = APP.indexOf('function createTerminalKeySender(')
  const SRC = i < 0 ? '' : APP.slice(i, APP.indexOf('\n}\n', i) + 2)
  const make = () => {
    const sent: any[] = []
    const answer: Array<(ok: boolean | Error) => void> = []
    const refused: unknown[] = []
    const post = (body: unknown) => new Promise((res, rej) => {
      sent.push(JSON.parse(JSON.stringify(body)))
      answer.push((ok) => (ok instanceof Error ? rej(ok) : res({ ok })))
    })
    const send = new Function(`${SRC}\nreturn createTerminalKeySender`)()(post, (r: unknown) => { refused.push(r) }) as (b: unknown) => void
    return { sent, refused, send, next: async (ok: boolean | Error = true) => { answer.shift()!(ok); await sleep(0) } }
  }
  const type = (send: (b: unknown) => void, text: string) => { for (const c of text) send({ keys: c, typed: true }) }

  it('the first letter goes at once, the ones typed meanwhile follow together', async () => {
    const k = make()
    type(k.send, 'a bc')
    expect(k.sent).toEqual([{ keys: 'a', typed: true }])
    await k.next()
    expect(k.sent[1]).toEqual({ keys: ' bc', typed: true })
    await k.next()
    type(k.send, 'd')
    expect(k.sent[2]).toEqual({ keys: 'd', typed: true })
  })

  it('Enter waits for the text before it, and a paste stays a paste', async () => {
    const k = make()
    type(k.send, 'ab'); k.send({ special: 'Enter' }); type(k.send, 'c'); k.send({ keys: ' link ' }); type(k.send, 'd')
    for (let n = 0; n < 6; n++) await k.next()
    expect(k.sent).toEqual([
      { keys: 'a', typed: true }, { keys: 'b', typed: true }, { special: 'Enter' },
      { keys: 'c', typed: true }, { keys: ' link ' }, { keys: 'd', typed: true },
    ])
  })

  it('after a refused or a lost key the rest is dropped, so half a line is never submitted; new keys go again', async () => {
    for (const failure of [false, new Error('network')]) {
      const k = make()
      type(k.send, 'ab'); k.send({ special: 'Enter' })
      await k.next(failure)
      expect(k.sent).toHaveLength(1)
      expect(k.refused).toHaveLength(failure === false ? 1 : 0)
      type(k.send, 'z')
      expect(k.sent[1]).toEqual({ keys: 'z', typed: true })
    }
  })

  it('the terminal marks single letters as typed and sends everything through it', () => {
    const OPEN = APP.slice(APP.indexOf('function openTerminalModal('), APP.indexOf("document.getElementById('terminalClose')"))
    expect(OPEN).toContain("sendKeys(special ? { special } : data.length === 1 ? { keys: data, typed: true } : { keys: data })")
    expect(OPEN.split('/keys`').length - 1).toBe(1)
  })
})
