// AGENTEFFORT1211 review round (the repros race.ts, race2.ts, offbusy.ts, corrupt.ts, throw.ts, made into tests): the
// ultracode state file under overlapping operations, an off nobody typed, an unreadable file, an entry whose send
// throws, a respawn that keeps the tmux session, and an entry of an agent that no longer exists. Each of these failed on
// 5c80da38 and passes after the fix. Fake sessions with real (scaled-down) timers: the overlaps are real interleavings.
import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ultracodeOn, ultracodeOff, sweepUltracode, readUltracodeState, writeUltracodeState, ultracodeStatusLine, ultracodeView,
  _resetUltracodeForTest, type UltracodeDeps, type UltracodeEntry,
} from '../web/agent-ultracode.js'

const tmp = mkdtempSync(join(tmpdir(), 'uc-concurrency-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))
let n = 0
const freshFile = () => join(tmp, `uc-${++n}.json`)
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

interface Session {
  busy: string | null
  running: boolean
  /** ms before the CLI's answer line shows in the pane (0 = at once) */
  ackDelay: number
  /** the pane process identity (pane pid + start); a respawn changes it, the tmux session stays */
  id: string
  throws?: boolean
  pane: string
}

function world(file: string, names: string[], start = 1_000_000_000_000) {
  const clock = { now: start }
  const typed: string[] = []
  const notes: string[] = []
  const arms: Array<number | null> = []
  const sessions: Record<string, Session> = {}
  for (const a of names) sessions[a] = { busy: null, running: true, ackDelay: 0, id: `${a}-1`, pane: '❯ ' }
  const existing = new Set(names)
  const deps: UltracodeDeps & { runningSince: (a: string) => number } = {
    now: () => clock.now,
    file,
    runState: (a) => (sessions[a]?.running ? 'running' : 'stopped'),
    sessionId: (a) => sessions[a]?.id ?? null,
    // the tmux session's creation time: unchanged by `respawn-pane -k` (kept for the pre-fix code path)
    runningSince: () => 1,
    exists: (a) => existing.has(a),
    quiet: (a) => (sessions[a]?.busy ? { quiet: false, reason: sessions[a].busy as string } : { quiet: true }),
    send: async (a, cmd) => {
      const s = sessions[a]
      if (s.throws) throw new Error(`tmux send-keys: can't find session agent-${a}`)
      typed.push(`${a}: ${cmd}`)
      const line = cmd.endsWith(' on') ? '\nUltracode on (this session only): x. Effort stays high.\n' : '\nUltracode off. Effort stays high.\n'
      if (s.ackDelay > 0) setTimeout(() => { s.pane += line }, s.ackDelay)
      else s.pane += line
    },
    pane: (a) => sessions[a]?.pane ?? null,
    sleep: (ms) => realSleep(ms / 10),
    notify: async (t) => { notes.push(t); return true },
    humanBusy: (r) => `foglalt (${r})`,
    scheduleExpiry: (u) => { arms.push(u) },
    scheduledTasksFor: () => [],
  }
  return { deps, clock, typed, notes, arms, sessions, existing }
}

const entry = (over: Partial<UltracodeEntry>): UltracodeEntry => ({
  on: true, until: null, set_at: 1, applied_at: null, applied_session: null, owner_off: false, expired: false,
  blocked_since: null, block_alert_at: null, ...over,
})

beforeEach(() => _resetUltracodeForTest())

describe('one writer at a time (race.ts, race2.ts)', () => {
  it('an owner on that lands while a sweep is mid-flight survives the sweep, and expires', async () => {
    const f = freshFile()
    const w = world(f, ['y', 'x'])
    w.sessions.y.ackDelay = 60 // y's answer is slow: the sweep sits in applyLive(y)
    writeUltracodeState({ y: entry({ until: w.clock.now + 3600_000, set_at: w.clock.now }) }, f)
    const sweep = sweepUltracode(w.clock.now, w.deps)
    await realSleep(10)
    const r = await ultracodeOn('x', 30, w.deps)
    expect(r.ok).toBe(true)
    await sweep
    expect(Object.keys(readUltracodeState(f).state).sort()).toEqual(['x', 'y'])
    expect(readUltracodeState(f).state.x).toMatchObject({ on: true, until: w.clock.now + 30 * 60_000 })
    w.clock.now += 31 * 60_000
    await sweepUltracode(w.clock.now, w.deps)
    expect(w.typed.filter((t) => t.startsWith('x:'))).toEqual(['x: /effort ultracode on', 'x: /effort ultracode off'])
    expect(readUltracodeState(f).state.x).toBeUndefined()
  })

  it('two overlapping ons for two agents keep both entries, and both expire', async () => {
    const f = freshFile()
    const w = world(f, ['a', 'b'])
    w.sessions.a.ackDelay = 90
    w.sessions.b.ackDelay = 10
    const pa = ultracodeOn('a', 30, w.deps)
    await realSleep(5)
    const pb = ultracodeOn('b', 30, w.deps)
    expect([(await pa).kind, (await pb).kind]).toEqual(['applied', 'applied'])
    expect(Object.keys(readUltracodeState(f).state).sort()).toEqual(['a', 'b'])
    w.clock.now += 31 * 60_000
    await sweepUltracode(w.clock.now, w.deps)
    expect(w.typed.sort()).toEqual(['a: /effort ultracode off', 'a: /effort ultracode on', 'b: /effort ultracode off', 'b: /effort ultracode on'])
    expect(readUltracodeState(f).state).toEqual({})
  })
})

describe('an owner off always ends typed (offbusy.ts)', () => {
  it('off with no entry (turned on by hand) on a busy session: typed once idle, and the owner is told', async () => {
    const f = freshFile()
    const w = world(f, ['x'])
    w.sessions.x.busy = 'pane-busy'
    const r = await ultracodeOff('x', w.deps)
    expect(r.kind).toBe('busy')
    expect(w.typed).toEqual([])
    w.sessions.x.busy = null
    w.clock.now += 60_000
    await sweepUltracode(w.clock.now, w.deps)
    expect(w.typed).toEqual(['x: /effort ultracode off'])
    expect(w.notes).toEqual([expect.stringMatching(/^Ultracode kikapcsolva: x/)])
    expect(readUltracodeState(f).state.x).toBeUndefined()
  })

  it('off after a restart dropped the applied mark: still typed (the owner asked for it)', async () => {
    const f = freshFile()
    const w = world(f, ['x'])
    await ultracodeOn('x', 60, w.deps)
    w.sessions.x.id = 'x-2' // respawned
    w.sessions.x.busy = 'pane-busy'
    await ultracodeOff('x', w.deps)
    w.sessions.x.busy = null
    await sweepUltracode(w.clock.now, w.deps)
    expect(w.typed).toEqual(['x: /effort ultracode on', 'x: /effort ultracode off'])
  })
})

describe('an unreadable state file (corrupt.ts)', () => {
  it('the owner off is still typed; status and view say unknown, not off; the sweep tells the owner once', async () => {
    const f = freshFile()
    const w = world(f, ['v'])
    await ultracodeOn('v', 30, w.deps)
    writeFileSync(f, '{"v": {"on": true, "until": ') // torn: a crash mid-write by any writer, or a hand edit
    const off = await ultracodeOff('v', w.deps)
    expect(off.ok).toBe(true)
    expect(w.typed).toEqual(['v: /effort ultracode on', 'v: /effort ultracode off'])
    expect(off.text).toMatch(/olvashatatlan/)
    expect(ultracodeStatusLine('v', w.clock.now, f)).toMatch(/^ismeretlen/)
    expect(ultracodeView('v', w.clock.now, f)).toMatchObject({ unknown: true })
    w.clock.now += 31 * 60_000
    await sweepUltracode(w.clock.now, w.deps)
    await sweepUltracode(w.clock.now + 60_000, w.deps)
    expect(w.notes.filter((t) => /agent-ultracode\.json olvashatatlan/.test(t))).toHaveLength(1)
    // an on with no file to keep its end in is refused: it could never expire
    const on = await ultracodeOn('v', 30, w.deps)
    expect(on).toMatchObject({ ok: false, kind: 'unreadable' })
  })

  it('a busy off on an unreadable file is kept in memory and typed by the sweep once idle', async () => {
    const f = freshFile()
    const w = world(f, ['v'])
    writeFileSync(f, '{not json')
    w.sessions.v.busy = 'pane-busy'
    expect((await ultracodeOff('v', w.deps)).kind).toBe('busy')
    expect(ultracodeView('v', w.clock.now, f)).toMatchObject({ unknown: true, offPending: true })
    w.sessions.v.busy = null
    await sweepUltracode(w.clock.now, w.deps)
    expect(w.typed).toEqual(['v: /effort ultracode off'])
    expect(w.notes).toContainEqual(expect.stringMatching(/^Ultracode kikapcsolva: v/))
  })
})

describe('one bad entry does not stop the others (throw.ts)', () => {
  it('a send that throws for one agent: the other still expires, the sweep does not throw, the timer is re-armed', async () => {
    const f = freshFile()
    const w = world(f, ['a', 'b', 'c'])
    w.sessions.a.throws = true
    writeUltracodeState({
      a: entry({ until: null, applied_at: null }), // pending on, its send fails
      b: entry({ until: w.clock.now - 1, applied_at: 5, applied_session: 'b-1' }), // b's window is over
      c: entry({ until: w.clock.now + 3600_000, applied_at: 5, applied_session: 'c-1' }), // c stays, its end re-armed
    }, f)
    for (let i = 0; i < 2; i++) {
      w.arms.length = 0
      await expect(sweepUltracode(w.clock.now, w.deps)).resolves.toBeUndefined()
      expect(w.arms.at(-1)).toBe(w.clock.now + 3600_000)
    }
    expect(w.typed).toEqual(['b: /effort ultracode off'])
    expect(readUltracodeState(f).state.b).toBeUndefined()
    expect(readUltracodeState(f).state.a).toMatchObject({ on: true, applied_at: null })
  })
})

describe('a respawn that keeps the tmux session (main agent: respawn-pane -k)', () => {
  it('the pane process changes, the session creation time does not: the sweep types the on again', async () => {
    const f = freshFile()
    const w = world(f, ['main'])
    await ultracodeOn('main', 60, w.deps)
    await sweepUltracode(w.clock.now, w.deps)
    expect(w.typed).toEqual(['main: /effort ultracode on'])
    w.sessions.main.id = 'main-2'
    w.clock.now += 5 * 60_000
    await sweepUltracode(w.clock.now, w.deps)
    expect(w.typed).toEqual(['main: /effort ultracode on', 'main: /effort ultracode on'])
    expect(readUltracodeState(f).state.main).toMatchObject({ applied_session: 'main-2' })
    expect(ultracodeView('main', w.clock.now, f)).toMatchObject({ on: true, applied: true })
  })
})

describe('an agent that no longer exists', () => {
  it('its entry (a keep one too) is dropped by the sweep; nothing typed when no session runs', async () => {
    const f = freshFile()
    const w = world(f, ['gone'])
    await ultracodeOn('gone', 'keep', w.deps)
    w.existing.delete('gone')
    w.sessions.gone.running = false
    w.typed.length = 0
    await sweepUltracode(w.clock.now, w.deps)
    expect(readUltracodeState(f).state.gone).toBeUndefined()
    expect(w.typed).toEqual([])
  })

  it('a session that still runs gets the off typed before the entry goes (review round 2)', async () => {
    const f = freshFile()
    const w = world(f, ['gone'])
    await ultracodeOn('gone', 'keep', w.deps)
    w.existing.delete('gone')
    w.typed.length = 0
    await sweepUltracode(w.clock.now, w.deps)
    expect(w.typed).toEqual(['gone: /effort ultracode off'])
    expect(readUltracodeState(f).state.gone).toBeUndefined()
  })
})
