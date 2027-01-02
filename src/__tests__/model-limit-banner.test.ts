import { describe, it, expect, vi } from 'vitest'

vi.mock('../web/agent-process.js', () => ({ agentRunState: () => 'running', agentSessionName: (n: string) => 'agent-' + n, capturePane: () => null }))
vi.mock('../web/claude-plan-fleet-wiring.js', () => ({ usesFleetToken: () => true }))
vi.mock('../web/model-fallback-runner.js', () => ({ readModelFor: () => 'claude-fable-5-2' }))
vi.mock('../web/channel-intake-monitor.js', () => ({ transcriptDirsFor: () => [] }))

import { findModelLimitBanner, parseModelLimitLine, resetsAtFrom } from '../model-limit-banner.js'
import { normaliseExpired } from '../web/model-limit-store.js'
import { sweepModelLimits, planForAgent, bannerFitsModel, limitsFromTranscriptLines, liveModelLimits, EMPTY_MODEL_LIMITS, UNKNOWN_RESET_KEEP_MS } from '../web/model-limit-watch.js'

const ZONE = 'Europe/Budapest'
// 2026-12-02 16:50 local
const NOW = new Date(2026, 11, 2, 16, 50).getTime()

describe('parseModelLimitLine', () => {
  it('reads the measured banner', () => {
    expect(parseModelLimitLine("  ⎿  You've hit your Fable limit · resets 10pm")).toEqual({
      model: 'Fable', resetsText: '10pm', line: "You've hit your Fable limit · resets 10pm", source: 'banner',
    })
  })
  it('takes the curly apostrophe, a two-word model and a zone tail', () => {
    const b = parseModelLimitLine('You’ve hit your Sonnet 5 limit · resets Dec 3, 6am (Europe/Budapest)')
    expect(b?.model).toBe('Sonnet 5')
    expect(b?.resetsText).toBe('Dec 3, 6am (Europe/Budapest)')
  })
  it('accepts a banner without a reset tail', () => {
    expect(parseModelLimitLine("You've hit your Opus limit")?.resetsText).toBeNull()
  })
  it('ignores the plan-wide wordings (session/usage), they are not a model', () => {
    expect(parseModelLimitLine("You've hit your session limit · resets 6am")).toBeNull()
    expect(parseModelLimitLine("You've hit your usage limit")).toBeNull()
  })
  it('ignores a sentence that quotes the banner mid-line or continues past it', () => {
    expect(parseModelLimitLine("Revizor said: You've hit your Fable limit · resets 10pm")).toBeNull()
    expect(parseModelLimitLine("You've hit your Fable limit, so I switched")).toBeNull()
  })
})

describe('findModelLimitBanner', () => {
  it('only reads the live bottom region, newest first', () => {
    const old = "You've hit your Opus limit · resets 6am\n" + 'x\n'.repeat(30)
    expect(findModelLimitBanner(old)).toBeNull()
    const pane = "You've hit your Opus limit · resets 6am\nfoo\nYou've hit your Fable limit · resets 10pm\n❯ \n"
    expect(findModelLimitBanner(pane)?.model).toBe('Fable')
  })
  it('null on an empty pane', () => {
    expect(findModelLimitBanner('')).toBeNull()
    expect(findModelLimitBanner(null)).toBeNull()
  })
})

describe('resetsAtFrom', () => {
  it('a bare time later today', () => {
    expect(resetsAtFrom('10pm', NOW, ZONE)).toBe(new Date(2026, 11, 2, 22, 0).getTime())
  })
  it('a bare time already past means tomorrow', () => {
    expect(resetsAtFrom('6:30am', NOW, ZONE)).toBe(new Date(2026, 11, 3, 6, 30).getTime())
  })
  it('12am and 12pm', () => {
    expect(resetsAtFrom('12pm', NOW, ZONE)).toBe(new Date(2026, 11, 3, 12, 0).getTime())
    expect(resetsAtFrom('12am', NOW, ZONE)).toBe(new Date(2026, 11, 3, 0, 0).getTime())
  })
  it('a dated tail, with the local zone', () => {
    expect(resetsAtFrom('Dec 3, 6am (Europe/Budapest)', NOW, ZONE)).toBe(new Date(2026, 11, 3, 6, 0).getTime())
  })
  it('a dated tail across the year end', () => {
    expect(resetsAtFrom('Jan 2, 9am', NOW, ZONE)).toBe(new Date(2027, 0, 2, 9, 0).getTime())
  })
  it('refuses a foreign zone and junk instead of guessing', () => {
    expect(resetsAtFrom('10pm (America/New_York)', NOW, ZONE)).toBeNull()
    expect(resetsAtFrom('soon', NOW, ZONE)).toBeNull()
    expect(resetsAtFrom(null, NOW, ZONE)).toBeNull()
  })
})

const FABLE = { model: 'Fable', resetsText: '10pm', line: "You've hit your Fable limit · resets 10pm" }

describe('sweepModelLimits', () => {
  it('records a new banner with its plan and the reset read at first sight', () => {
    const f = sweepModelLimits(EMPTY_MODEL_LIMITS, [{ agent: 'revizor', banner: FABLE, planId: 'team' }], NOW, ZONE)
    expect(f.entries).toHaveLength(1)
    expect(f.entries[0]).toMatchObject({ agent: 'revizor', model: 'Fable', planId: 'team', firstSeenAt: NOW,
      resetsAt: new Date(2026, 11, 2, 22, 0).getTime() })
  })
  it('keeps the entry after the banner left the pane (agent moved to another model)', () => {
    let f = sweepModelLimits(EMPTY_MODEL_LIMITS, [{ agent: 'revizor', banner: FABLE, planId: 'team' }], NOW, ZONE)
    f = sweepModelLimits(f, [{ agent: 'revizor', banner: null, planId: 'team' }], NOW + 600_000, ZONE)
    expect(f.entries).toHaveLength(1)
  })
  it('does not re-read "10pm" as tomorrow when the stale banner is still there after the reset', () => {
    let f = sweepModelLimits(EMPTY_MODEL_LIMITS, [{ agent: 'revizor', banner: FABLE, planId: 'team' }], NOW, ZONE)
    const after = new Date(2026, 11, 2, 22, 30).getTime()
    f = sweepModelLimits(f, [{ agent: 'revizor', banner: FABLE, planId: 'team' }], after, ZONE)
    expect(f.entries).toHaveLength(0)
    f = sweepModelLimits(f, [{ agent: 'revizor', banner: FABLE, planId: 'team' }], after + 120_000, ZONE)
    expect(f.entries).toHaveLength(0)
    // the banner left the pane, then a NEW one comes the next day
    f = sweepModelLimits(f, [{ agent: 'revizor', banner: null, planId: 'team' }], after + 240_000, ZONE)
    const nextDay = new Date(2026, 11, 3, 15, 0).getTime()
    f = sweepModelLimits(f, [{ agent: 'revizor', banner: FABLE, planId: 'team' }], nextDay, ZONE)
    expect(f.entries[0].resetsAt).toBe(new Date(2026, 11, 3, 22, 0).getTime())
  })
  it('an unreadable reset is kept while seen, then UNKNOWN_RESET_KEEP_MS after the last sighting', () => {
    const b = { ...FABLE, resetsText: 'soon', line: "You've hit your Fable limit · resets soon" }
    let f = sweepModelLimits(EMPTY_MODEL_LIMITS, [{ agent: 'a', banner: b, planId: null }], NOW, ZONE)
    expect(f.entries[0].resetsAt).toBeNull()
    f = sweepModelLimits(f, [{ agent: 'a', banner: null, planId: null }], NOW + UNKNOWN_RESET_KEEP_MS - 1000, ZONE)
    expect(f.entries).toHaveLength(1)
    f = sweepModelLimits(f, [{ agent: 'a', banner: null, planId: null }], NOW + UNKNOWN_RESET_KEEP_MS + 1000, ZONE)
    expect(f.entries).toHaveLength(0)
  })
  it('an agent not read this round keeps its entry untouched', () => {
    let f = sweepModelLimits(EMPTY_MODEL_LIMITS, [{ agent: 'a', banner: FABLE, planId: 'p' }], NOW, ZONE)
    f = sweepModelLimits(f, [{ agent: 'a', banner: undefined, planId: null }], NOW + 1000, ZONE)
    expect(f.entries[0]).toMatchObject({ planId: 'p', lastSeenAt: NOW })
  })
  it('liveModelLimits hides an expired entry before the next sweep', () => {
    const f = sweepModelLimits(EMPTY_MODEL_LIMITS, [{ agent: 'a', banner: FABLE, planId: 'p' }], NOW, ZONE)
    expect(liveModelLimits(f, NOW)).toHaveLength(1)
    expect(liveModelLimits(f, new Date(2026, 11, 2, 22, 1).getTime())).toHaveLength(0)
  })
})

// Revizor P1 (measured 2026-12-02 16:58): an Opus agent's Fable sub-agent ran out; the parent session got a
// task notification. Built from parts so no full banner sits on one source line of this file.
const W = ['You', "'ve hit your ", 'Fable', ' limit'].join('')
const NOTE = 'Agent "x" failed: Agent terminated early due to an API error: ' + W +
  ' · resets 10pm (Europe/Budapest) (error type rate_limit, HTTP 429, request id req_x, model sent to the API: claude-fable-5-2)'

describe('sub-agent limit (Revizor P1)', () => {
  it('A1: the notification line is read, with reset and model id', () => {
    const b = findModelLimitBanner(NOTE)
    expect(b).toMatchObject({ model: 'Fable', resetsText: '10pm (Europe/Budapest)', source: 'subagent', modelId: 'claude-fable-5-2' })
  })
  it('A2: at the bottom of a pane', () => {
    expect(findModelLimitBanner('x\n' + NOTE + '\n> ')?.source).toBe('subagent')
  })
  it('wrapped over three indented pane lines', () => {
    const wrapped = '  ⎿  Agent "x" failed: Agent terminated early due to an API error:\n     ' + W + ' · resets\n     10pm (Europe/Budapest) (error type rate_limit, HTTP 429)\n❯ '
    expect(findModelLimitBanner(wrapped)).toMatchObject({ model: 'Fable', resetsText: '10pm (Europe/Budapest)', source: 'subagent' })
  })
  it('A3: own line with the error trailer: the reset time is still read', () => {
    const b = parseModelLimitLine(W + ' · resets 10pm (Europe/Budapest) (error type rate_limit, HTTP 429)')
    expect(b?.resetsText).toBe('10pm (Europe/Budapest)')
    expect(resetsAtFrom(b!.resetsText, NOW, ZONE)).toBe(new Date(2026, 11, 2, 22, 0).getTime())
  })
  it('the sweep records a sub-agent limit in an Opus agent, but still drops a bare quoted banner there', () => {
    const sub = findModelLimitBanner(NOTE)!
    const bare = parseModelLimitLine(W + ' · resets 10pm (Europe/Budapest)')!
    const f = sweepModelLimits(EMPTY_MODEL_LIMITS, [
      { agent: 'revizor', banner: sub, planId: null, model: 'claude-opus-5-5' },
      { agent: 'marveen', banner: bare, planId: 'max', model: 'claude-opus-5-5' },
    ], NOW, ZONE)
    expect(f.entries.map((e) => [e.agent, e.model])).toEqual([['revizor', 'Fable']])
    expect(f.entries[0].resetsAt).toBe(new Date(2026, 11, 2, 22, 0).getTime())
  })
  it('P2: a quoted notification does not count (inter-agent message, grep line, finding)', () => {
    expect(findModelLimitBanner('❯ [Uzenet @revizor-tol]: az al-ügynök leállt: ' + NOTE + '\n')).toBeNull()
    expect(findModelLimitBanner('store/channels.log:812: ' + NOTE + '\n❯ ')).toBeNull()
    expect(findModelLimitBanner('- A1/A2: az értesítés („' + NOTE + '”) a szülőbe megy\n')).toBeNull()
  })
  it('P2: the sweep gives no entry for a quoted notification in an Opus agent', () => {
    const quoted = findModelLimitBanner('❯ [Uzenet @revizor-tol]: ' + NOTE)
    const f = sweepModelLimits(EMPTY_MODEL_LIMITS, [{ agent: 'marveen', banner: quoted, planId: 'max', model: 'claude-opus-5-5' }], NOW, ZONE)
    expect(f.entries).toHaveLength(0)
  })
  it('P2: the notification without the Agent "x" failed: prefix, opening its line, counts (Revizor round-3 shape)', () => {
    const bare = NOTE.slice(NOTE.indexOf('Agent terminated'))
    expect(findModelLimitBanner('x\n' + bare + '\n> ')).toMatchObject({ model: 'Fable', source: 'subagent' })
    expect(findModelLimitBanner('x\n' + (bare.match(/.{1,60}/g) as string[]).join('\n') + '\n> ')?.resetsText).toBe('10pm (Europe/Budapest)')
    expect(findModelLimitBanner('- A1: „' + bare + '” -> null\n')).toBeNull()
  })
  it('P2/A2: wrapped every 60 characters with indented continuation lines (Revizor round-3 probe)', () => {
    const bare = NOTE.slice(NOTE.indexOf('Agent terminated'))
    const wrapped = (bare.match(/.{1,60}/g) as string[]).map((l, i) => (i ? '     ' : '  ') + l).join('\n')
    expect(findModelLimitBanner('x\n' + wrapped + '\n> ')).toMatchObject({ model: 'Fable', source: 'subagent', resetsText: '10pm (Europe/Budapest)', modelId: 'claude-fable-5-2' })
    const dated = bare.replace('10pm (Europe/Budapest)', 'Dec 3, 6am (Europe/Budapest)')
    const w2 = (dated.match(/.{1,37}/g) as string[]).map((l, i) => (i ? '     ' : '  ') + l).join('\n')
    const b2 = findModelLimitBanner('x\n' + w2 + '\n> ')
    expect(b2?.resetsText).toBe('Dec 3, 6am (Europe/Budapest)')
  })
  it('P2: a model id that does not fit the named model is refused', () => {
    expect(findModelLimitBanner(NOTE.replace('claude-fable-5-2', 'claude-opus-5-5'))).toBeNull()
  })
  it('P2: wrapped mid-word every 60 characters from the notification start still counts', () => {
    const one = '⏺ ' + NOTE
    const wrapped = (one.match(/.{1,60}/g) as string[]).join('\n') + '\n❯ '
    expect(findModelLimitBanner(wrapped)).toMatchObject({ model: 'Fable', source: 'subagent', resetsText: '10pm (Europe/Budapest)' })
  })
  it('a plan-wide wording in a notification is not a model', () => {
    expect(findModelLimitBanner('Agent terminated early due to an API error: You have hit your session limit · resets 6am')).toBeNull()
  })
})

// Revizor P3 (measured 17:53): the real notification leaves the 15-line pane region within seconds, so the
// agent's own transcript is the durable source. The record shape (origin.kind) measured on a live transcript.
const REAL_SUMMARY = 'Agent "Fable limit shape probe 2" failed: Agent terminated early due to an API error: ' + W +
  ' · resets 10pm (Europe/Budapest) (error type rate_limit, HTTP 429, request id req_x, model sent to the API: claude-fable-5-2)'
const rec = (o: Record<string, unknown>) => JSON.stringify({
  type: 'user', timestamp: '2026-12-02T15:58:00.000Z', origin: { kind: 'task-notification', producer: 'session-task' },
  message: { role: 'user', content: '<task-notification>\n<task-id>t1</task-id>\n<status>failed</status>\n<summary>' + REAL_SUMMARY + '</summary>\n</task-notification>' },
  ...o,
})

describe('transcript source (Revizor P3)', () => {
  // Absolute instants: the records carry UTC timestamps, so a local-time Date here made the suite pass only in
  // Europe/Budapest (CI runs in UTC). 15:40Z is 16:40 in Budapest.
  const since = Date.parse('2026-12-02T15:40:00.000Z')
  it('a harness task notification with the limit is an event at its own time', () => {
    const ev = limitsFromTranscriptLines([rec({})], since)
    expect(ev).toHaveLength(1)
    expect(ev[0].banner).toMatchObject({ model: 'Fable', source: 'subagent', modelId: 'claude-fable-5-2' })
    expect(ev[0].atMs).toBe(Date.parse('2026-12-02T15:58:00.000Z'))
  })
  it('the same text without the harness origin (a peer message, a quote) is not an event', () => {
    expect(limitsFromTranscriptLines([rec({ origin: undefined })], since)).toHaveLength(0)
    expect(limitsFromTranscriptLines([rec({ origin: { kind: 'peer' } })], since)).toHaveLength(0)
    expect(limitsFromTranscriptLines([rec({ type: 'assistant' })], since)).toHaveLength(0)
  })
  it('an event older than the lookback, or junk lines, are skipped', () => {
    expect(limitsFromTranscriptLines([rec({ timestamp: '2026-12-02T10:00:00.000Z' })], since)).toHaveLength(0)
    expect(limitsFromTranscriptLines(['not json task-notification Agent terminated early', ''], since)).toHaveLength(0)
  })
  it('the sweep keeps the event with the reset read from its own time, also when the pane no longer shows it', () => {
    const ev = limitsFromTranscriptLines([rec({})], since)
    const later = Date.parse('2026-12-02T16:30:00.000Z')                  // 17:30 in Budapest
    const f = sweepModelLimits(EMPTY_MODEL_LIMITS, [{ agent: 'revizor', banner: null, planId: null, model: 'claude-opus-5-5', events: ev }], later, ZONE)
    expect(f.entries).toHaveLength(1)
    // The reset tail is read in the server's own zone (resetsAtFrom): the next local 22:00 after the event. In
    // Europe/Budapest, where the fleet runs, that is 21:00Z; CI runs in UTC, so the expectation is built locally.
    const at = new Date(ev[0].atMs)
    const tenPm = new Date(at.getFullYear(), at.getMonth(), at.getDate(), 22, 0)
    if (tenPm.getTime() <= ev[0].atMs) tenPm.setDate(tenPm.getDate() + 1)
    expect(f.entries[0]).toMatchObject({ agent: 'revizor', model: 'Fable', firstSeenAt: ev[0].atMs, resetsAt: tenPm.getTime() })
    if (Intl.DateTimeFormat().resolvedOptions().timeZone === ZONE) expect(f.entries[0].resetsAt).toBe(Date.parse('2026-12-02T21:00:00.000Z'))
    const again = sweepModelLimits(f, [{ agent: 'revizor', banner: null, planId: null, model: 'claude-opus-5-5', events: ev }], later + 120_000, ZONE)
    expect(again.entries).toHaveLength(1)
  })
  it('an event first read after its reset makes no entry (no "10pm" turned into tomorrow)', () => {
    const ev = [{ banner: findModelLimitBanner(REAL_SUMMARY)!, atMs: new Date(2026, 11, 2, 21, 50).getTime() }]
    const f = sweepModelLimits(EMPTY_MODEL_LIMITS, [{ agent: 'revizor', banner: null, planId: null, events: ev }], new Date(2026, 11, 2, 22, 5).getTime(), ZONE)
    expect(f.entries).toHaveLength(0)
  })
  it('the harness API error record in a sub-agent transcript (measured shape) is a sub-agent event', () => {
    const api = (o: Record<string, unknown>) => JSON.stringify({
      type: 'assistant', timestamp: '2026-12-02T16:52:26.665Z', isSidechain: true, isApiErrorMessage: true, error: 'rate_limit',
      apiErrorStatus: 429, agentId: 'a5', message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: W + ' · resets 10pm (Europe/Budapest)' }] },
      ...o,
    })
    const ev = limitsFromTranscriptLines([api({})], since)
    expect(ev).toHaveLength(1)
    expect(ev[0]).toMatchObject({ atMs: Date.parse('2026-12-02T16:52:26.665Z') })
    expect(ev[0].banner).toMatchObject({ model: 'Fable', source: 'subagent', resetsText: '10pm (Europe/Budapest)' })
    expect(limitsFromTranscriptLines([api({ isSidechain: false })], since)[0].banner.source).toBe('banner')
    // the same text in an ordinary record (a reply quoting it) is not an event
    expect(limitsFromTranscriptLines([api({ isApiErrorMessage: undefined })], since)).toHaveLength(0)
    expect(limitsFromTranscriptLines([api({ type: 'user' })], since)).toHaveLength(0)
    expect(limitsFromTranscriptLines([api({ error: 'overloaded', apiErrorStatus: 529 })], since)).toHaveLength(0)
  })
  it('the measured real pane block (4 lines, word-wrapped, two-space indent) is read', () => {
    const block = '⏺ Agent "Fable limit shape probe 2" failed: Agent terminated early due to an API\n  error: ' + W +
      ' · resets 10pm (Europe/Budapest) (error\n  type rate_limit, HTTP 429, request id req_<id>, model sent\n  to the API: claude-fable-5-2)\n'
    expect(findModelLimitBanner(block)).toMatchObject({ model: 'Fable', source: 'subagent', resetsText: '10pm (Europe/Budapest)', modelId: 'claude-fable-5-2' })
  })
})

describe('Revizor P4: a limit recorded shortly before its reset stays gone after it', () => {
  const at = (h: number, m = 0, s = 0) => new Date(2026, 11, 2, h, m, s).getTime()
  const OWN = parseModelLimitLine(W + ' · resets 10pm (Europe/Budapest)')!
  const PANE = 'x\n  ⎿  ' + W + ' · resets 10pm (Europe/Budapest)\n> '
  function rounds(events: { at: number; sub?: boolean }[], times: number[], model: string, pane: string | null) {
    let f = EMPTY_MODEL_LIMITS
    const out: number[] = []
    for (const t of times) {
      const ev = events.filter((e) => e.at <= t && t - e.at <= 20 * 60_000)
        .map((e) => ({ banner: { ...OWN, source: (e.sub ? 'subagent' : 'banner') as 'subagent' | 'banner' }, atMs: e.at }))
      f = sweepModelLimits(f, [{ agent: 'revizor', banner: pane === null ? null : findModelLimitBanner(pane), planId: null, model, events: ev }], t, ZONE)
      out.push(liveModelLimits(f, t).length)
    }
    return out
  }
  const T = [at(21, 52), at(22, 0, 30), at(22, 2, 30), at(22, 4, 30), at(22, 10, 30)]
  it('E4: own error 21:50 in the transcript, banner still on the pane: 0 after 22:00', () => {
    expect(rounds([{ at: at(21, 50) }], T, 'claude-fable-5-2', PANE)).toEqual([1, 0, 0, 0, 0])
  })
  it('E6: sub-agent event 21:55 (Opus agent), notification on the pane: 0 after 22:00', () => {
    expect(rounds([{ at: at(21, 55), sub: true }], T, 'claude-opus-5-5', 'x\n' + NOTE + '\n> ')).toEqual([1, 0, 0, 0, 0])
  })
  it('E7: two events (21:45, 21:55), banner on the pane: 0 after 22:00', () => {
    expect(rounds([{ at: at(21, 45) }, { at: at(21, 55) }], T, 'claude-fable-5-2', PANE)).toEqual([1, 0, 0, 0, 0])
  })
  it('a new limit the next day still counts', () => {
    expect(rounds([{ at: at(21, 50) }, { at: new Date(2026, 11, 3, 15, 0).getTime() }],
      [at(21, 52), at(22, 1), new Date(2026, 11, 3, 15, 2).getTime()], 'claude-fable-5-2', null)).toEqual([1, 0, 1])
  })
  it('an older one-string expiredLines file is read as a list', () => {
    expect(normaliseExpired({ a: 'line', b: ['x', 'y'], c: 3 })).toEqual({ a: ['line'], b: ['x', 'y'] })
  })
})

describe('bannerFitsModel', () => {
  it('a banner counts only for an agent on that model (the measured quoted-banner case)', () => {
    expect(bannerFitsModel('Fable', 'claude-fable-5-2')).toBe(true)
    expect(bannerFitsModel('Fable', 'claude-opus-5-5')).toBe(false)
    expect(bannerFitsModel('Sonnet 5', 'claude-sonnet-5-5')).toBe(true)
    expect(bannerFitsModel('Fable', null)).toBe(true)
  })
  it('the sweep drops a banner quoted in another agent\'s pane', () => {
    const quoted = { model: 'Fable', resetsText: '10pm (Europe/Budapest)', line: "You've hit your Fable limit · resets 10pm (Europe/Budapest)" }
    const f = sweepModelLimits(EMPTY_MODEL_LIMITS, [
      { agent: 'marveen', banner: quoted, planId: 'max', model: 'claude-opus-5-5' },
      { agent: 'revizor', banner: quoted, planId: 'team', model: 'claude-fable-5-2' },
    ], NOW, ZONE)
    expect(f.entries.map((e) => e.agent)).toEqual(['revizor'])
    expect(f.entries[0].resetsAt).toBe(new Date(2026, 11, 2, 22, 0).getTime())
  })
})

describe('planForAgent by the plan\'s tokenFile (38bc426b)', () => {
  const empty = { activePlanByAgent: {}, plans: {} } as never
  const plans = [
    { id: 'team', tokenFile: '/x/store/.claude-oauth-token-team' },
    { id: 'max', tokenFile: '/x/store/.claude-oauth-token' },
    { id: 'none' },
  ]
  it('an agent\'s own token file, or the fleet file, picks the plan that names it', () => {
    expect(planForAgent('revizor', empty, false, '/x/store/.claude-oauth-token-team', plans)).toBe('team')
    expect(planForAgent('gyula', empty, true, '/x/store/.claude-oauth-token', plans)).toBe('max')
  })
  it('the recorded plan and the fleet rotation still win; no file, no match or two claimants: null', () => {
    expect(planForAgent('revizor', { activePlanByAgent: { revizor: 'other' }, plans: {} } as never, false, '/x/store/.claude-oauth-token-team', plans)).toBe('other')
    expect(planForAgent('gyula', { activePlanByAgent: {}, plans: {}, fleet: { fleetPlanId: 'rot' } } as never, true, '/x/store/.claude-oauth-token', plans)).toBe('rot')
    expect(planForAgent('a', empty, false, null, plans)).toBeNull()
    expect(planForAgent('a', empty, false, '/x/elsewhere', plans)).toBeNull()
    expect(planForAgent('a', empty, false, '/x/dup', [{ id: 'p1', tokenFile: '/x/dup' }, { id: 'p2', tokenFile: '/x/dup' }])).toBeNull()
  })
})

describe('planForAgent', () => {
  const state = { activePlanByAgent: { marveen: 'max' }, plans: {}, fleet: { fleetPlanId: 'team' } } as never
  it('the recorded plan first, then the fleet plan for a fleet-token agent, else null', () => {
    expect(planForAgent('marveen', state, false)).toBe('max')
    expect(planForAgent('revizor', state, true)).toBe('team')
    expect(planForAgent('own', state, false)).toBeNull()
    expect(planForAgent('revizor', { activePlanByAgent: {}, plans: {} }, true)).toBeNull()
  })
})
