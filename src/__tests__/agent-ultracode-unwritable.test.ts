// AGENTEFFORT1211 review round 2 (repros v2/unwritable.ts, v2/unwritable-off.ts, and the identity / gone-agent nits):
//   - a store the dashboard cannot write (read-only dir, full disk, permission drift): the owner's off and the expiry's
//     off are still typed (kept in memory until the file can be written), an on is refused (it could not expire), the
//     expiry timer is never re-armed in the past (a ~1/s sweep loop) but backs off, and the owner is told once;
//   - a pane identity whose start time could not be read ("<pid>:?") is the same session as "<pid>:<ticks>";
//   - the entry of an agent that no longer exists, whose session still runs, gets its off typed before it is dropped.
// Each failed on 503c8ae2.
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ultracodeOn, ultracodeOff, sweepUltracode, readUltracodeState, writeUltracodeState, ultracodeView,
  _resetUltracodeForTest, ULTRACODE_RETRY_MS, type UltracodeDeps, type UltracodeEntry,
} from '../web/agent-ultracode.js'

const tmp = mkdtempSync(join(tmpdir(), 'uc-unwritable-'))
const readOnly: string[] = []
afterEach(() => { for (const d of readOnly.splice(0)) chmodSync(d, 0o755) })
afterAll(() => rmSync(tmp, { recursive: true, force: true }))
let n = 0
function freshDir(): { dir: string; file: string } {
  const dir = join(tmp, `d${++n}`)
  mkdirSync(dir)
  return { dir, file: join(dir, 'agent-ultracode.json') }
}
const lock = (dir: string) => { chmodSync(dir, 0o555); readOnly.push(dir) }
const unlock = (dir: string) => { chmodSync(dir, 0o755); readOnly.splice(readOnly.indexOf(dir), 1) }

const entry = (over: Partial<UltracodeEntry>): UltracodeEntry => ({
  on: true, until: null, set_at: 1, applied_at: 5, applied_session: 's1', owner_off: false, expired: false,
  blocked_since: null, block_alert_at: null, ...over,
})

function world(file: string) {
  const clock = { now: 1_000_000_000_000 }
  const typed: string[] = []
  const notes: string[] = []
  const armed: Array<number | null> = []
  const s = { id: 's1' as string | null, running: true, busy: false, exists: true }
  const deps: UltracodeDeps = {
    now: () => clock.now, file,
    runState: () => (s.running ? 'running' : 'stopped'),
    sessionId: () => s.id,
    exists: () => s.exists,
    quiet: () => (s.busy ? { quiet: false, reason: 'pane-busy' } : { quiet: true }),
    send: async (a, cmd) => { typed.push(`${a}: ${cmd}`) },
    pane: () => null, // no answer read: every send is "unconfirmed", which is enough here
    sleep: async () => {},
    notify: async (t) => { notes.push(t); return true },
    humanBusy: (r) => r,
    scheduleExpiry: (u) => { armed.push(u) },
    scheduledTasksFor: () => [],
  }
  return { deps, clock, typed, notes, armed, s }
}

beforeEach(() => _resetUltracodeForTest())

describe('an unwritable store (v2/unwritable.ts, v2/unwritable-off.ts)', () => {
  it('expiry: the off is typed, the timer backs off instead of re-arming in the past, the owner is told once', async () => {
    const { dir, file } = freshDir()
    const w = world(file)
    writeUltracodeState({ v: entry({ until: w.clock.now - 1 }) }, file)
    lock(dir)
    await sweepUltracode(w.clock.now, w.deps)
    expect(w.typed).toEqual(['v: /effort ultracode off'])
    expect(w.armed.length).toBeGreaterThan(0)
    for (const u of w.armed) if (u !== null) expect(u).toBeGreaterThanOrEqual(w.clock.now + ULTRACODE_RETRY_MS)
    w.clock.now += ULTRACODE_RETRY_MS
    await sweepUltracode(w.clock.now, w.deps)
    expect(w.typed).toEqual(['v: /effort ultracode off']) // not typed again
    expect(w.notes.filter((t) => /nem írható/.test(t))).toHaveLength(1)
    expect(w.notes.filter((t) => /^Ultracode lejárt: v/.test(t))).toHaveLength(1)
    // writable again: the file catches up, the in-memory off is done
    unlock(dir)
    w.clock.now += ULTRACODE_RETRY_MS
    await sweepUltracode(w.clock.now, w.deps)
    expect(readUltracodeState(file).state.v).toBeUndefined()
    expect(w.typed).toEqual(['v: /effort ultracode off'])
  })

  it('owner off: typed although the file cannot be written; a restart later does not bring the on back', async () => {
    const { dir, file } = freshDir()
    const w = world(file)
    writeUltracodeState({ v: entry({}) }, file)
    lock(dir)
    const r = await ultracodeOff('v', w.deps)
    expect(r.ok).toBe(true)
    expect(r.text).toMatch(/nem írható/)
    expect(w.typed).toEqual(['v: /effort ultracode off'])
    expect(ultracodeView('v', w.clock.now, file)).toMatchObject({ on: false })
    w.s.id = 's2' // restarted: the file still says on, the owner's off must win
    await sweepUltracode(w.clock.now, w.deps)
    expect(w.typed).toEqual(['v: /effort ultracode off'])
    unlock(dir)
    await sweepUltracode(w.clock.now, w.deps)
    expect(readUltracodeState(file).state.v).toBeUndefined()
  })

  it('owner off on a busy session with an unwritable file: kept in memory, typed once idle', async () => {
    const { dir, file } = freshDir()
    const w = world(file)
    writeUltracodeState({ v: entry({}) }, file)
    lock(dir)
    w.s.busy = true
    expect((await ultracodeOff('v', w.deps)).kind).toBe('busy')
    expect(w.typed).toEqual([])
    w.s.busy = false
    await sweepUltracode(w.clock.now, w.deps)
    expect(w.typed).toEqual(['v: /effort ultracode off'])
    expect(w.notes).toContainEqual(expect.stringMatching(/^Ultracode kikapcsolva: v/))
  })

  it('an on that cannot be written is refused and not typed (it could never expire)', async () => {
    const { dir, file } = freshDir()
    const w = world(file)
    writeUltracodeState({}, file)
    lock(dir)
    const r = await ultracodeOn('v', 30, w.deps)
    expect(r).toMatchObject({ ok: false, kind: 'unwritable' })
    expect(w.typed).toEqual([])
  })
})

describe('the pane identity without a start time (a ps timeout)', () => {
  it('"<pid>:?" and "<pid>:<ticks>" are the same session: no re-apply, and the expiry types the off', async () => {
    const { file } = freshDir()
    const w = world(file)
    w.s.id = '4242:8507'
    await ultracodeOn('v', 30, w.deps)
    expect(w.typed).toEqual(['v: /effort ultracode on'])
    w.s.id = '4242:?'
    await sweepUltracode(w.clock.now, w.deps)
    expect(w.typed).toEqual(['v: /effort ultracode on'])
    w.clock.now += 31 * 60_000
    await sweepUltracode(w.clock.now, w.deps)
    expect(w.typed).toEqual(['v: /effort ultracode on', 'v: /effort ultracode off'])
    // another pid is another session, start time or not
    await ultracodeOn('v', 30, w.deps)
    w.s.id = '5555:?'
    w.typed.length = 0
    await sweepUltracode(w.clock.now, w.deps)
    expect(w.typed).toEqual(['v: /effort ultracode on'])
  })
})

describe('an agent that no longer exists, its session still running', () => {
  it('the off is typed before the entry is dropped; a busy session keeps the entry for the next sweep', async () => {
    const { file } = freshDir()
    const w = world(file)
    await ultracodeOn('gone', 'keep', w.deps)
    w.s.exists = false
    w.s.busy = true
    w.typed.length = 0
    await sweepUltracode(w.clock.now, w.deps)
    expect(w.typed).toEqual([])
    expect(readUltracodeState(file).state.gone).toBeDefined()
    w.s.busy = false
    await sweepUltracode(w.clock.now, w.deps)
    expect(w.typed).toEqual(['gone: /effort ultracode off'])
    expect(readUltracodeState(file).state.gone).toBeUndefined()
  })
})
