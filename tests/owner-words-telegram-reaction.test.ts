import { describe, expect, it, vi } from 'vitest'
import ts from 'typescript'
import { readFileSync } from 'node:fs'

const ownerSource = readFileSync(new URL('../plugins/owner-words/hooks/register.ts', import.meta.url), 'utf8')
const reactionSource = readFileSync(new URL('../plugins/telegram-reaction/hooks/register.ts', import.meta.url), 'utf8')

// Integration of the two real plugins (unmodified) on a fake event dispatcher:
//
//   plugins/owner-words/hooks/register.ts
//   plugins/telegram-reaction/hooks/register.ts
//
// What is faked: the dispatcher (registration in either order, each handler's next chain, the events
// session.start / prompt.submit / turn.complete), the optimistic-versioned store, env, files, process and http.
// Only the two source files are read from disk. No test operation reaches a network or a real credential:
// the token and owner ID are synthetic, and every request goes to the captured fake fetch.

const OWNER = '42'
const SERVER = 'plugin:telegram:telegram'
const TOKEN = 'synthetic-token'
const STATE_DIR = '/fake/telegram-state'
const API = `https://api.telegram.org/bot${TOKEN}/setMessageReaction`

type Handler = ($: any, e: any, next: (e: any) => any) => any
type Order = 'owner-words first' | 'telegram-reaction first'
type Timing = 'mid-turn' | 'idle'

/** The owner's own, forwarded-from-nowhere message in their private chat with the bot (chat_id is the owner's id). */
const message = (id: number, text: string) =>
  `<channel source="${SERVER}" chat_id="${OWNER}" message_id="${id}" user_id="${OWNER}" ts="x">\n${text}\n</channel>`

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0))

/** One isolated world: its own module registry (the plugins keep state at module level), dispatcher and fakes. */
async function world(order: Order, load: { owners: boolean; reaction: boolean }) {
  vi.resetModules()

  const logs: string[] = []
  const files = new Map<string, string>()
  const runs: string[][] = []
  const cells = new Map<string, { version: number; value: unknown }>()
  const storeWrites: unknown[] = []
  const http: { url: string; body: any }[] = []
  /** What the end of the prompt.submit chain delivered: only the engine is beneath the plugins. */
  const delivered: any[] = []
  /** $.prompt.submit calls made by the plugins. */
  const submitted: { text: string; asUser: boolean | undefined }[] = []
  /** Turn ends and plugin submissions in the order the fakes saw them. */
  const timeline: string[] = []

  // No real network from anywhere in the process under test.
  const realFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
    throw new Error('real network access in the integration test')
  })

  const handlers = new Map<string, Handler[]>()
  const on = (name: string, handler: Handler) => {
    handlers.set(name, [...(handlers.get(name) ?? []), handler])
  }
  /** The handlers of one event in registration order; beneath the last one, the engine's own sink. */
  const dispatch = (name: string, event: any, sink: (e: any) => unknown = () => ({})) => {
    const list = handlers.get(name) ?? []
    const run = (i: number, e: any): any => (i < list.length ? list[i]!($, e, (n: any) => run(i + 1, n)) : sink(e))
    return run(0, event)
  }

  const $: any = {
    ui: { log: (line: string) => void logs.push(line) },
    env: {
      get: async (name: string) =>
        ({
          MARVEEN_TELEGRAM_REACTION: '1',
          MARVEEN_TELEGRAM_REACTION_EMOJIS: 'working=,writing=,after=', // only `received` is active
          TELEGRAM_STATE_DIR: STATE_DIR,
        })[name],
    },
    fs: {
      read: async (path: string) => {
        const content = files.get(path)
        if (content === undefined) throw new Error(`ENOENT: ${path}`)
        return content
      },
      write: async (path: string, content: string) => void files.set(path, content),
    },
    process: {
      run: async (argv: string[]) => {
        runs.push(argv)
        if (argv[0] === '/bin/mv' && files.has(argv[2]!)) {
          files.set(argv[3]!, files.get(argv[2]!)!)
          files.delete(argv[2]!)
          return { exitCode: 0, stdout: '', stderr: '' }
        }
        return { exitCode: 1, stdout: '', stderr: 'fake process: not done' }
      },
    },
    session: { id: async () => 'session-0001' },
    http: {
      fetch: async (url: string, init: any) => {
        http.push({ url, body: JSON.parse(init.body) })
        return { status: 200 }
      },
    },
    store: {
      get: async (name: string, options?: { isVersioned?: boolean }) => {
        const cell = cells.get(name)
        const value = cell?.value
        return options?.isVersioned ? { value, version: cell?.version ?? 0 } : value
      },
      set: async (name: string, value: unknown, options?: { ifVersion?: number }) => {
        const cell = cells.get(name)
        // optimistic: a write against a version that is no longer current is refused
        if (cell && options && 'ifVersion' in options && options.ifVersion !== cell.version) return { isSet: false }
        cells.set(name, { version: (cell?.version ?? 0) + 1, value })
        storeWrites.push({ name, value })
        return { isSet: true }
      },
    },
    prompt: {
      // The engine takes the text as the user's and starts a new turn of it: that turn runs through the
      // prompt.submit chain once more, as a user's prompt, and resolves when the turn has started.
      submit: async (input: { text: string; asUser?: boolean }) => {
    submitted.push({ text: input.text, asUser: input.asUser })
    timeline.push('submit')
        const n = submitted.length
        await dispatch('prompt.submit', { text: input.text, origin: { kind: 'plugin', asUser: input.asUser }, turnId: `turn-replay-${n}` }, e => (delivered.push(e), {}))
        return {}
      },
    },
  }

  files.set(`${STATE_DIR}/.env`, `TELEGRAM_BOT_TOKEN=${TOKEN}\n`)

  // The two actual implementations, loaded in the order under test.
  const mods: Record<string, { register: (on: any, options?: any) => void }> = {}
  for (const name of order === 'owner-words first' ? ['owner-words', 'telegram-reaction'] : ['telegram-reaction', 'owner-words']) {
    const source = name === 'owner-words' ? ownerSource : reactionSource
    const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
    mods[name] = await import(/* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(js).toString('base64')}#${Math.random()}`)
    if ((name === 'owner-words' && load.owners) || (name === 'telegram-reaction' && load.reaction)) mods[name]!.register(on, { ownerId: OWNER, server: SERVER })
  }

  /** Lets the plugins' fire-and-forget chains drain: waits until every fake has been quiet for a while. */
  const settle = async () => {
    const size = () => [logs.length, files.size, runs.length, storeWrites.length, http.length, delivered.length, submitted.length].join()
    let last = size()
    for (let quiet = 0; quiet < 15; quiet++) {
      await tick()
      const now = size()
      quiet = now === last ? quiet : -1
      last = now
    }
  }
  const start = async () => {
    await dispatch('session.start', { sessionId: 'session-0001' })
    await settle()
  }
  const receive = async (event: any) => {
    await dispatch('prompt.submit', event, e => (delivered.push(e), { accepted: true }))
    await settle()
  }
  const turnEnds = async (turnId: string) => {
    const event = { turnId } // no agentId: a main turn
    timeline.push(`end ${turnId}`) // the dispatch that follows returns only once every handler has run
    await dispatch('turn.complete', event)
    await settle()
  }

  const originals = {
    busy: message(501, 'Busy: expand the note about retry limits.'),
    idle: message(502, 'Idle: summarise the release notes.'),
  }
  const record = { timeline, logs, files, runs, storeWrites, http, delivered, submitted, originals, realFetch }
  return { start, receive, turnEnds, originals, record }
}

/** One scenario from a clean world: session start, the message (mid-turn or idle), the turn end, the replay's own turn end. */
async function scenario(order: Order, timing: Timing, load = { owners: true, reaction: true }) {
  const w = await world(order, load)
  await w.start()
  const text = timing === 'mid-turn' ? w.originals.busy : w.originals.idle
  const mid = timing === 'mid-turn'
  await w.receive({ text, origin: { kind: 'channel', server: SERVER }, turnId: mid ? 'turn-1' : undefined })
  await w.turnEnds('turn-1')
  await w.turnEnds('turn-replay-1') // the replay's turn ends too: nothing more may come of it
  return w.record
}

const emojiRequests = (r: Awaited<ReturnType<typeof scenario>>, emoji: string) =>
  r.http.filter(x => x.body.reaction.some((y: any) => y.emoji === emoji))
const clears = (r: Awaited<ReturnType<typeof scenario>>) => r.http.filter(x => x.body.reaction.length === 0)

/** The original delivery passes through the chain once, untouched, and its answer comes back up. */
function expectPassThrough(r: Awaited<ReturnType<typeof scenario>>, text: string) {
  const own = r.delivered.filter(e => e.origin.kind === 'channel')
  expect(own).toHaveLength(1)
  expect(own[0]!.text).toBe(text)
  expect(r.delivered.filter(e => e.text === text)).toHaveLength(1)
}

/** Mid-turn: the owner's text is given back once, as the user, after the turn ended. Idle: never. */
function expectReplay(r: Awaited<ReturnType<typeof scenario>>, timing: Timing) {
  const text = timing === 'mid-turn' ? r.originals.busy : r.originals.idle
  const replays = r.submitted.filter(s => s.asUser === true)
  if (timing === 'idle') {
    expect(r.submitted).toHaveLength(0)
    expect(r.delivered.filter(e => e.text === text)).toHaveLength(1)
    return
  }
  expect(replays).toHaveLength(1)
  // once the turn that was running had completed, and before the replay's own turn ended
  const at = r.timeline.indexOf('submit')
  expect(at).toBeGreaterThan(r.timeline.indexOf('end turn-1'))
  expect(at).toBeLessThan(r.timeline.indexOf('end turn-replay-1'))
  expect(replays[0]!.text).toMatch(new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\n\\[owner-words mod\\] `))
  expect(r.delivered.filter(e => e.text === text)).toHaveLength(1) // the replay carries the note, so it is not a second copy
}

/** Each original message got exactly one `received` reaction, and nothing reacted to the replay. */
function expectReactions(r: Awaited<ReturnType<typeof scenario>>) {
  expect(r.realFetch).not.toHaveBeenCalled()
  for (const x of r.http) expect(x.url).toBe(API)
  expect(emojiRequests(r, '👀')).toHaveLength(1)
  expect(r.http.filter(x => x.body.reaction.length > 0)).toHaveLength(1) // no other step is active
  const set = emojiRequests(r, '👀')[0]!.body
  const tag = /<channel[^>]*>/.exec(r.delivered.find(e => e.origin.kind === 'channel')!.text)![0]!
  const m = /\bmessage_id="(\d+)"/.exec(tag)![1]!
  const chat_id = /\bchat_id="([^"]+)"/.exec(tag)![1]!
  expect(set).toMatchObject({ chat_id, message_id: m === '501' ? 501 : 502 })
  expect(set.reaction).toEqual([{ type: 'emoji', emoji: '👀' }])
  // only the received step and its clear at the turn end: no request is made after the replay (counted on the
  // capture, so a request for the replay's copy of the same tag would show)
  // the received step of the original and its clear at the turn end -- two requests, whichever message came
  expect(r.http).toHaveLength(2)
  expect(clears(r)).toHaveLength(1)
}

const ORDERS: Order[] = ['owner-words first', 'telegram-reaction first']
const TIMINGS: Timing[] = ['mid-turn', 'idle']
const cases = ORDERS.flatMap(order => TIMINGS.map(timing => [order, timing] as const))

describe('owner-words + telegram-reaction (received step only)', () => {
  for (const [order, timing] of cases) {
    it(`${order}; message ${timing}`, async () => {
      const r = await scenario(order, timing)
      const text = timing === 'mid-turn' ? r.originals.busy : r.originals.idle
      expectPassThrough(r, text)
      expectReplay(r, timing)
      expectReactions(r)
    })
  }
})

// Negative controls: the same scenarios with one plugin's handlers left out of the dispatcher. The assertion that
// belongs to the missing plugin must fail, and the other plugins' assertions still hold -- so a pass above is not
// an assertion that cannot fail.
// Negative controls: the same scenarios with one plugin's handlers left out of the dispatcher (a local toggle; the
// production files are untouched). The assertion that belongs to the missing plugin fails, and the others still hold --
// so a pass above is not an assertion that cannot fail. An idle message is never replayed with or without owner-words,
// so owner-words is only removable with an effect on the mid-turn path.
describe('negative controls', () => {
  for (const [order, timing] of cases) {
    it(`${order}; message ${timing}: without telegram-reaction, only the reaction assertion fails`, async () => {
      const r = await scenario(order, timing, { owners: true, reaction: false })
      expect(() => expectReactions(r)).toThrow()
      expect(() => expectReplay(r, timing)).not.toThrow()
      expectPassThrough(r, timing === 'mid-turn' ? r.originals.busy : r.originals.idle)
    })
  }
  for (const order of ORDERS) {
    it(`${order}; message mid-turn: without owner-words, only the replay assertion fails`, async () => {
      const r = await scenario(order, 'mid-turn', { owners: false, reaction: true })
      expect(r.submitted).toHaveLength(0)
      expect(() => expectReplay(r, 'mid-turn')).toThrow()
      expect(() => expectReactions(r)).not.toThrow()
      expectPassThrough(r, r.originals.busy)
    })
  }
})
