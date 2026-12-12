// AGENTEFFORT1211: per-agent effort (xhigh, one AGENT_EFFORT_LEVEL entry), the `/model <agent> ...` grammar, the
// dashboard PUT's decision, and the ultracode window (session-only switch typed into a quiet pane, read back, expiry).
// Everything here runs on injected deps: no tmux, no settings store, no notification leaves the test.
import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EFFORT_LEVELS, withAgentEffortLevel, ownEffortLevelFor, effortLevelFor } from '../config-registry.js'
import { writeAgentEffort, agentEffortPut, type AgentEffortDeps } from '../web/agent-effort.js'
import { agentTarget, parseAgentModelArgs } from '../web/agent-model-commands.js'
import {
  ultracodeOn, ultracodeOff, sweepUltracode, readUltracodeState, writeUltracodeState, ultracodeStatusLine, applyLive,
  _resetUltracodeForTest, ULTRACODE_DEFAULT_MINUTES, type UltracodeDeps,
} from '../web/agent-ultracode.js'

const tmp = mkdtempSync(join(tmpdir(), 'agent-ultracode-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

describe('effort levels and the AGENT_EFFORT_LEVEL map', () => {
  it('xhigh is a level, between high and max (Claude Code 2.1.332 order); ultracode is not one', () => {
    expect([...EFFORT_LEVELS]).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(EFFORT_LEVELS as readonly string[]).not.toContain('ultracode')
  })

  it('withAgentEffortLevel sets / removes one entry and keeps every other one in order', () => {
    expect(withAgentEffortLevel('', 'vince', 'xhigh')).toBe('vince=xhigh')
    expect(withAgentEffortLevel('medium', 'vince', 'xhigh')).toBe('*=medium,vince=xhigh')
    expect(withAgentEffortLevel('*=medium,a=low', 'a', 'max')).toBe('*=medium,a=max')
    expect(withAgentEffortLevel('*=medium,a=low,b=high', 'a', null)).toBe('*=medium,b=high')
    // back to the bare form when only '*' is left, and '' when nothing is
    expect(withAgentEffortLevel('*=medium,a=low', 'a', null)).toBe('medium')
    expect(withAgentEffortLevel('a=low', 'a', null)).toBe('')
    expect(withAgentEffortLevel('', 'a', null)).toBe('')
    // refused: an invalid current value, a bad name, a bad level
    expect(withAgentEffortLevel('lots', 'a', 'high')).toBeNull()
    expect(withAgentEffortLevel('', '../x', 'high')).toBeNull()
    expect(withAgentEffortLevel('', 'a', 'ultracode')).toBeNull()
    const v = withAgentEffortLevel('*=low', 'a', 'xhigh') as string
    expect(ownEffortLevelFor(v, 'a')).toBe('xhigh')
    expect(ownEffortLevelFor(v, 'b')).toBeNull()
    expect(effortLevelFor(v, 'b')).toBe('low')
  })
})

describe('writeAgentEffort', () => {
  function deps(initial: string, over: Partial<AgentEffortDeps> = {}) {
    const box = { value: initial, writes: [] as string[], audits: [] as string[] }
    const d: AgentEffortDeps = {
      read: () => box.value,
      write: (v) => { box.value = v; box.writes.push(v); return { ok: true } },
      overridesUnreadable: () => null,
      audit: (o, n, a) => { box.audits.push(`${o} -> ${n} by ${a}`) },
      ...over,
    }
    return { box, d }
  }

  it('writes one entry, audits it, and reports before/after', () => {
    const { box, d } = deps('*=medium,other=high')
    const w = writeAgentEffort('vince', 'xhigh', 'owner-command', d)
    expect(w).toMatchObject({ ok: true, changed: true, previous: { own: null, effective: 'medium' }, now: { own: 'xhigh', effective: 'xhigh' } })
    expect(box.value).toBe('*=medium,other=high,vince=xhigh')
    expect(box.audits).toEqual(['*=medium,other=high -> *=medium,other=high,vince=xhigh by owner-command'])
  })

  it('the same level again writes nothing', () => {
    const { box, d } = deps('vince=xhigh')
    expect(writeAgentEffort('vince', 'xhigh', 'x', d)).toMatchObject({ ok: true, changed: false })
    expect(box.writes).toEqual([])
  })

  it('refuses without writing: unreadable overrides file, invalid current value, bad level or name', () => {
    const a = deps('', { overridesUnreadable: () => 'invalid-json' })
    expect(writeAgentEffort('vince', 'high', 'x', a.d)).toMatchObject({ ok: false, error: expect.stringMatching(/nem olvasható \(invalid-json\)/) })
    const b = deps('lots')
    expect(writeAgentEffort('vince', 'high', 'x', b.d)).toMatchObject({ ok: false, error: expect.stringMatching(/érvénytelen/) })
    const c = deps('')
    expect(writeAgentEffort('vince', 'ultracode', 'x', c.d).ok).toBe(false)
    expect(writeAgentEffort('../etc', 'high', 'x', c.d).ok).toBe(false)
    expect([a.box.writes, b.box.writes, c.box.writes]).toEqual([[], [], []])
  })
})

describe('PUT /api/agents/:name/effort decision', () => {
  const d = (box: { value: string }): AgentEffortDeps => ({
    read: () => box.value, write: (v) => { box.value = v; return { ok: true } }, overridesUnreadable: () => null, audit: () => {},
  })

  it('accepts exactly {level}; null and "" remove the own entry', () => {
    const box = { value: '*=low' }
    expect(agentEffortPut('vince', { level: 'xhigh' }, true, d(box))).toMatchObject({ status: 200, body: { ok: true, effortLevel: 'xhigh', appliesAt: 'next-start' } })
    expect(box.value).toBe('*=low,vince=xhigh')
    expect(agentEffortPut('vince', { level: null }, true, d(box))).toMatchObject({ status: 200, body: { effortLevel: null, effortLevelEffective: 'low' } })
    expect(box.value).toBe('low')
    expect(agentEffortPut('vince', { level: '' }, true, d(box)).status).toBe(200)
  })

  it('refuses unknown keys, a missing level and a non-level (400), and an unwritable value (409)', () => {
    const box = { value: '' }
    expect(agentEffortPut('vince', { level: 'high', extra: 1 }, true, d(box))).toMatchObject({ status: 400, body: { rejected: ['extra'] } })
    expect(agentEffortPut('vince', {}, true, d(box)).status).toBe(400)
    expect(agentEffortPut('vince', { level: 'ultracode' }, true, d(box)).status).toBe(400)
    expect(agentEffortPut('vince', [], true, d(box)).status).toBe(400)
    expect(agentEffortPut('vince', { level: 'high' }, true, d({ value: 'lots' })).status).toBe(409)
    expect(box.value).toBe('')
  })
})

describe('/model <agent> grammar', () => {
  const agents = ['vince', 'Kata', 'marveen']
  const choices = ['opus', 'claude-opus-5', 'sonnet']

  it('claims only a first word that is an agent and nothing the plain /model reads', () => {
    expect(agentTarget('vince', choices, agents)).toBe('vince')
    expect(agentTarget('kata', choices, agents)).toBe('Kata')
    expect(agentTarget('marveen', choices, agents)).toBe('marveen')
    for (const w of ['opus', 'OPUS', 'claude-opus-5', 'xhigh', 'high', '30m', '2h', '90', 'keep', 'default', 'back', 'details', 'set', 'effort', 'ultracode', 'nobody', '', undefined]) {
      expect(agentTarget(w, choices, agents), String(w)).toBeNull()
    }
    // an agent that shares a model-choice name stays a model choice (the plain form wins)
    expect(agentTarget('opus', choices, [...agents, 'opus'])).toBeNull()
  })

  it('parses effort, default, ultracode on/off with an optional time', () => {
    expect(parseAgentModelArgs('vince', [])).toEqual({ kind: 'show', agent: 'vince' })
    expect(parseAgentModelArgs('vince', ['xhigh'])).toEqual({ kind: 'effort', agent: 'vince', level: 'xhigh' })
    expect(parseAgentModelArgs('vince', ['effort', 'MAX'])).toEqual({ kind: 'effort', agent: 'vince', level: 'max' })
    expect(parseAgentModelArgs('vince', ['default'])).toEqual({ kind: 'effort', agent: 'vince', level: null })
    expect(parseAgentModelArgs('vince', ['ultracode', 'on'])).toEqual({ kind: 'ultracode-on', agent: 'vince', minutes: undefined })
    expect(parseAgentModelArgs('vince', ['ultracode', 'on', '2h'])).toEqual({ kind: 'ultracode-on', agent: 'vince', minutes: 120 })
    expect(parseAgentModelArgs('vince', ['ultracode', 'on', '30m'])).toEqual({ kind: 'ultracode-on', agent: 'vince', minutes: 30 })
    expect(parseAgentModelArgs('vince', ['ultracode', 'on', 'keep'])).toEqual({ kind: 'ultracode-on', agent: 'vince', minutes: 'keep' })
    expect(parseAgentModelArgs('vince', ['ultracode', 'off'])).toEqual({ kind: 'ultracode-off', agent: 'vince' })
  })

  it('refuses with a usage line: no bare "ultracode", no time on effort, no model switch, junk', () => {
    expect(parseAgentModelArgs('vince', ['ultracode'])).toMatch(/ultracode on .* ultracode off/)
    expect(parseAgentModelArgs('vince', ['ultracode', 'maybe'])).toMatch(/ultracode on/)
    expect(parseAgentModelArgs('vince', ['ultracode', 'on', 'soon'])).toMatch(/Nem értem az időt/)
    expect(parseAgentModelArgs('vince', ['ultracode', 'off', '2h'])).toMatch(/után nem jár semmi/)
    expect(parseAgentModelArgs('vince', ['xhigh', '2h'])).toMatch(/effort tartós, időt nem kap/)
    expect(parseAgentModelArgs('vince', ['opus'])).toMatch(/modellje a dashboardon/)
    expect(parseAgentModelArgs('vince', ['high', 'low'])).toMatch(/Használat/)
  })
})

// ---- ultracode ------------------------------------------------------------------------------------------------------

interface FakeSession {
  running: boolean
  remote?: boolean
  since: number | null
  busy: string | null
  /** How the CLI answers our /effort ultracode on. */
  answer: 'ok' | 'refuse' | 'silent'
  pane: string
}

function fake(file: string, sessions: Record<string, FakeSession>, startMs = 1_000_000_000_000) {
  const clock = { now: startMs }
  const sent: Array<[string, string]> = []
  const notes: string[] = []
  const timers: Array<number | null> = []
  const deps: UltracodeDeps = {
    now: () => clock.now,
    file,
    runState: (a) => (sessions[a]?.remote ? 'remote' : sessions[a]?.running ? 'running' : 'stopped'),
    // the pane process identity: these tests model a restart by a new start time
    sessionId: (a) => (sessions[a]?.since == null ? null : `pane-${sessions[a].since}`),
    exists: () => true,
    quiet: (a) => (sessions[a]?.busy ? { quiet: false, reason: sessions[a].busy as string } : { quiet: true }),
    send: async (a, cmd) => {
      sent.push([a, cmd])
      const s = sessions[a]
      if (s.answer === 'silent') return
      if (cmd.endsWith(' on')) {
        s.pane += s.answer === 'ok'
          ? '\n  ⎿  Ultracode on (this session only): dynamic workflows on every task. Effort stays xhigh.\n'
          : '\n  ⎿  Ultracode needs dynamic workflows turned on (see /config). Options: low, medium\n'
      } else {
        s.pane += '\n  ⎿  Ultracode off. Effort stays xhigh.\n'
      }
    },
    pane: (a) => sessions[a]?.pane ?? null,
    sleep: async () => {},
    notify: async (t) => { notes.push(t); return true },
    humanBusy: (r) => `foglalt (${r})`,
    scheduleExpiry: (u) => { timers.push(u) },
    scheduledTasksFor: (a) => (a === 'vince' ? ['vince-heartbeat', 'vince-reggeli'] : []),
  }
  return { deps, clock, sent, notes, timers }
}

let n = 0
const freshFile = () => join(tmp, `uc-${++n}.json`)
const session = (over: Partial<FakeSession> = {}): FakeSession => ({ running: true, since: 1, busy: null, answer: 'ok', pane: '❯ ', ...over })

beforeEach(() => _resetUltracodeForTest())

describe('ultracode on/off', () => {
  it('on: typed into the quiet session, read back, 2 h window by default, scheduled tasks named', async () => {
    const f = freshFile()
    const s = { vince: session() }
    const { deps, sent, timers, clock } = fake(f, s)
    const r = await ultracodeOn('vince', undefined, deps)
    expect(r.ok).toBe(true)
    expect(sent).toEqual([['vince', '/effort ultracode on']])
    expect(r.text).toMatch(/Ultracode bekapcsolva: vince/)
    expect(r.text).toMatch(/2 ütemezett feladat ébreszti \(vince-heartbeat, vince-reggeli\)/)
    const e = readUltracodeState(f).state.vince
    expect(e).toMatchObject({ on: true, until: clock.now + ULTRACODE_DEFAULT_MINUTES * 60_000, applied_at: clock.now })
    expect(timers.at(-1)).toBe(e.until)
    expect(ultracodeStatusLine('vince', clock.now, f)).toMatch(/^be, \d\d:\d\d-ig$/)
  })

  it('a window that ends on another day names the day too', async () => {
    const f = freshFile()
    const { deps, clock } = fake(f, { vince: session() })
    expect((await ultracodeOn('vince', 3 * 24 * 60, deps)).text).toMatch(/Ultracode bekapcsolva: vince, \d\d\. \d\d\. \d\d:\d\d-ig\./)
    expect(ultracodeStatusLine('vince', clock.now, f)).toMatch(/^be, \d\d\. \d\d\. \d\d:\d\d-ig$/)
  })

  it('keep: no expiry, no timer; a second on in the same session does not type again', async () => {
    const f = freshFile()
    const { deps, sent, timers } = fake(f, { vince: session() })
    expect((await ultracodeOn('vince', 'keep', deps)).text).toMatch(/kikapcsolásig \(keep\)/)
    expect(readUltracodeState(f).state.vince.until).toBeNull()
    expect(timers.at(-1)).toBeNull()
    expect((await ultracodeOn('vince', 30, deps)).text).toMatch(/Ultracode marad: vince/)
    expect(sent).toHaveLength(1)
  })

  it('refused by the CLI (no dynamic workflows): nothing stays on, the CLI words reach the owner', async () => {
    const f = freshFile()
    const { deps } = fake(f, { vince: session({ answer: 'refuse' }) })
    const r = await ultracodeOn('vince', 60, deps)
    expect(r.ok).toBe(false)
    expect(r.text).toMatch(/Ultracode needs dynamic workflows turned on/)
    expect(readUltracodeState(f).state.vince).toBeUndefined()
  })

  it('a remote agent is never typed into', async () => {
    const f = freshFile()
    const { deps, sent } = fake(f, { vince: session({ remote: true }) })
    expect((await ultracodeOn('vince', 60, deps)).ok).toBe(false)
    expect(sent).toEqual([])
    expect(readUltracodeState(f).state.vince).toBeUndefined()
  })

  it('busy: saved, not typed; the sweep types it once quiet and tells the owner', async () => {
    const f = freshFile()
    const s = { vince: session({ busy: 'pane-busy' }) }
    const { deps, sent, notes, clock } = fake(f, s)
    const r = await ultracodeOn('vince', 60, deps)
    expect(r.text).toMatch(/Elmentve: vince foglalt/)
    expect(sent).toEqual([])
    expect(readUltracodeState(f).state.vince.applied_at).toBeNull()
    await sweepUltracode(clock.now, deps)
    expect(sent).toEqual([])
    s.vince.busy = null
    clock.now += 60_000
    await sweepUltracode(clock.now, deps)
    expect(sent).toEqual([['vince', '/effort ultracode on']])
    expect(notes).toEqual([expect.stringMatching(/^Ultracode bekapcsolva: vince/)])
    expect(readUltracodeState(f).state.vince.applied_at).toBe(clock.now)
  })

  it('not running: saved; typed after the agent starts', async () => {
    const f = freshFile()
    const s = { vince: session({ running: false, since: null }) }
    const { deps, sent, clock } = fake(f, s)
    expect((await ultracodeOn('vince', 60, deps)).text).toMatch(/most nem fut; amikor elindul, bekapcsolom/)
    s.vince.running = true
    s.vince.since = clock.now + 1
    clock.now += 2
    await sweepUltracode(clock.now, deps)
    expect(sent).toEqual([['vince', '/effort ultracode on']])
  })

  it('a restart inside the window drops the session-only mode: the sweep types it again', async () => {
    const f = freshFile()
    const s = { vince: session() }
    const { deps, sent, clock, notes } = fake(f, s)
    await ultracodeOn('vince', 60, deps)
    await sweepUltracode(clock.now, deps) // same session: nothing to do
    expect(sent).toHaveLength(1)
    clock.now += 10 * 60_000
    s.vince.since = clock.now - 1000 // restarted after the apply
    await sweepUltracode(clock.now, deps)
    expect(sent).toEqual([['vince', '/effort ultracode on'], ['vince', '/effort ultracode on']])
    expect(notes).toEqual([]) // a re-apply is logged, not sent to the owner
  })

  it('expiry: the sweep types off and tells the owner; the entry is gone', async () => {
    const f = freshFile()
    const s = { vince: session() }
    const { deps, sent, notes, clock } = fake(f, s)
    await ultracodeOn('vince', 30, deps)
    clock.now += 29 * 60_000
    await sweepUltracode(clock.now, deps)
    expect(sent).toHaveLength(1)
    clock.now += 2 * 60_000
    await sweepUltracode(clock.now, deps)
    expect(sent.at(-1)).toEqual(['vince', '/effort ultracode off'])
    expect(notes).toEqual([expect.stringMatching(/^Ultracode lejárt: vince, kikapcsolva/)])
    expect(readUltracodeState(f).state.vince).toBeUndefined()
  })

  it('expiry while busy: waits, alerts once after 30 min, turns off when quiet', async () => {
    const f = freshFile()
    const s = { vince: session() }
    const { deps, sent, notes, clock } = fake(f, s)
    await ultracodeOn('vince', 30, deps)
    s.vince.busy = 'pane-busy'
    clock.now += 31 * 60_000
    await sweepUltracode(clock.now, deps)
    expect(readUltracodeState(f).state.vince).toMatchObject({ on: false, expired: true })
    expect(ultracodeStatusLine('vince', clock.now, f)).toMatch(/kikapcsolás folyamatban/)
    clock.now += 31 * 60_000
    await sweepUltracode(clock.now, deps)
    clock.now += 5 * 60_000
    await sweepUltracode(clock.now, deps)
    expect(notes).toEqual([expect.stringMatching(/kikapcsolása 31 perce vár/)])
    s.vince.busy = null
    await sweepUltracode(clock.now, deps)
    expect(sent.at(-1)).toEqual(['vince', '/effort ultracode off'])
    expect(notes.at(-1)).toMatch(/^Ultracode lejárt: vince, kikapcsolva/)
    expect(readUltracodeState(f).state.vince).toBeUndefined()
  })

  it('expiry after a restart that already dropped it: nothing typed, owner told, entry gone', async () => {
    const f = freshFile()
    const s = { vince: session() }
    const { deps, sent, notes, clock } = fake(f, s)
    await ultracodeOn('vince', 30, deps)
    clock.now += 31 * 60_000
    s.vince.since = clock.now - 1000
    await sweepUltracode(clock.now, deps)
    expect(sent).toHaveLength(1)
    expect(notes).toEqual([expect.stringMatching(/lejárt: vince, kikapcsolva \(a munkamenet közben újraindult vagy nem fut\)/)])
    expect(readUltracodeState(f).state.vince).toBeUndefined()
  })

  it('off: typed even without an entry (turned on by hand); busy off waits for the sweep', async () => {
    const f = freshFile()
    const s = { vince: session() }
    const { deps, sent, clock } = fake(f, s)
    expect((await ultracodeOff('vince', deps)).text).toMatch(/Ultracode kikapcsolva: vince/)
    expect(sent).toEqual([['vince', '/effort ultracode off']])
    expect(existsSync(f) ? readUltracodeState(f).state.vince : undefined).toBeUndefined()
    await ultracodeOn('vince', 60, deps)
    s.vince.busy = 'pane-busy'
    expect((await ultracodeOff('vince', deps)).text).toMatch(/Kikapcsolás elmentve/)
    expect(readUltracodeState(f).state.vince).toMatchObject({ on: false })
    s.vince.busy = null
    await sweepUltracode(clock.now, deps)
    expect(sent.at(-1)).toEqual(['vince', '/effort ultracode off'])
    expect(readUltracodeState(f).state.vince).toBeUndefined()
  })

  it('an unconfirmed send (no answer line within the wait) is reported as sent, not as done', async () => {
    const f = freshFile()
    const { deps } = fake(f, { vince: session({ answer: 'silent' }) })
    expect((await ultracodeOn('vince', 60, deps)).text).toMatch(/elküldve: vince.*még nem igazolta vissza/)
    expect(await applyLive('vince', false, deps)).toEqual({ kind: 'unconfirmed' })
  })

  it('the state file: hand-edited junk is dropped on read, never typed (names reach a tmux target)', () => {
    const f = freshFile()
    writeUltracodeState({ vince: { on: true, until: null, set_at: 1, applied_at: null, applied_session: null, owner_off: false, expired: false, blocked_since: null, block_alert_at: null } }, f)
    const raw = JSON.parse(readFileSync(f, 'utf-8'))
    raw['../x'] = raw.vince
    raw['bad'] = { on: 'yes' }
    writeFileSync(f, JSON.stringify(raw))
    expect(Object.keys(readUltracodeState(f).state)).toEqual(['vince'])
    writeFileSync(f, '{not json')
    expect(readUltracodeState(f).error).toBeTruthy()
  })
})
