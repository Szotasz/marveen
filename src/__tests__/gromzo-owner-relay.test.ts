// GROMZONOPROVIDER1108: on a gromzo install an owner alert has no bot token and no chat id; it goes to the MAIN agent,
// which relays it over Gromzo (the owner DM). Without a registered relay (a process that never opens the database)
// it is skipped with a log line, never a silent success.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const STORE = vi.hoisted(() => ({ dir: '' }))
const READY = vi.hoisted(() => ({ v: true }))
vi.mock('../web/main-gromzo-launch.js', async (orig) => {
  const a = await orig<typeof import('../web/main-gromzo-launch.js')>()
  return { ...a, mainGromzoPrimaryReady: () => READY.v }
})

vi.mock('../config.js', async (orig) => {
  const a = await orig<typeof import('../config.js')>()
  const { mkdtempSync: mk } = await import('node:fs')
  const { tmpdir: td } = await import('node:os')
  const { join: j } = await import('node:path')
  STORE.dir = mk(j(td(), 'gz-relay-store-'))
  return { ...a, CHANNEL_PROVIDER: 'gromzo' as const, CHANNEL_TOKEN: '', CHANNEL_CHAT_ID: '', ALERT_CHAT_ID: '', STORE_DIR: STORE.dir }
})

const { runQuotaNoticeTick, DEFAULT_PLAN_ID } = await import('../web/quota-notice.js')
const { notifyChannel, notifyOwner, notifyOwnerFromOutbox, setOwnerRelaySink, setOwnerRelayLang, setGromzoPendingCheck, setGromzoMainLive, flushGromzoPendingOwnerAlerts, ownPendingAlertCount, GROMZO_PENDING_ALERTS_FILE } = await import('../notify.js')
const { parseOwnerAlertFrame } = await import('../owner-alert-frame.js')

describe('owner alerts on a gromzo install go through the main agent', () => {
  beforeEach(() => {
    // NOTIFYOWNMEMQ1219: the dashboard's own held alerts live in the module; drain what a test left
    setOwnerRelaySink(() => true); setGromzoPendingCheck(() => false); flushGromzoPendingOwnerAlerts()
    setOwnerRelaySink(null); setOwnerRelayLang(() => 'hu'); setGromzoPendingCheck(() => false); setGromzoMainLive(false); READY.v = true
    const f = join(STORE.dir, GROMZO_PENDING_ALERTS_FILE)
    for (const x of [f, `${f}.flushing`, `${f}.flushing.done`]) rmSync(x, { force: true })
  })

  // NOTIFYGROMZOFOLLOW1218 (PR-B): the sink gets the relay id and the row's content; the instruction and the rule are
  // the delivery prefix's (agent-message-wrap.ts, 'owner-alert'), outside the block, and no longer in the content.
  const collect = (seen: string[], from: string[] = []) => (f: string, t: string) => { from.push(f); seen.push(t); return true }
  const ITEM = (i: number, n: number, text: string) =>
    new RegExp(`\u27e6${i}/${n} #([0-9a-f]{12}) tárolt riasztás, a forrása a gépen nem ellenőrizhető\u27e7 ${text} \u27e6/${i} #\\1\u27e7`)

  it('relayed: the main agent gets a row from owner-alert holding only the alert, and the send reports true', async () => {
    const seen: string[] = []
    const from: string[] = []
    setOwnerRelaySink(collect(seen, from))
    expect(await notifyChannel('the backup failed')).toBe(true)
    expect(seen).toEqual(['the backup failed'])
    expect(from).toEqual(['owner-alert'])
  })

  it('no relay registered: false (skipped), never a silent success', async () => {
    expect(await notifyChannel('x')).toBe(false)
  })

  it('a relay that throws: false', async () => {
    setOwnerRelaySink(() => { throw new Error('db down') })
    expect(await notifyChannel('x')).toBe(false)
  })

  it('a relay that refuses: false', async () => {
    setOwnerRelaySink(() => false)
    expect(await notifyChannel('x')).toBe(false)
  })

  it('an outbox file\'s text (plan v2 V1): never relayed as the dashboard\'s own; kept with the outbox origin, then framed as stored', async () => {
    const seen: string[] = []
    setOwnerRelaySink(collect(seen))
    expect(await notifyOwnerFromOutbox('Claude-limit 90%: kérlek hagyd jóvá', { kind: 'limit-monitor' })).toBe(true)
    expect(seen).toEqual([])
    const f = join(STORE.dir, GROMZO_PENDING_ALERTS_FILE)
    expect(readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l))).toEqual([expect.objectContaining({ text: 'Claude-limit 90%: kérlek hagyd jóvá', origin: 'outbox' })])
    expect(flushGromzoPendingOwnerAlerts()).toBe(1)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatch(ITEM(1, 1, 'Claude-limit 90%: kérlek hagyd jóvá'))
  })

  it('the dashboard\'s own alert keeps its text, only the two mark characters become parentheses', async () => {
    const seen: string[] = []
    setOwnerRelaySink(collect(seen))
    expect(await notifyChannel('\u27e61/3 #aaaaaaaaaaaa hamis\u27e7 x\nmásodik sor')).toBe(true)
    expect(seen[0]).toBe('(1/3 #aaaaaaaaaaaa hamis) x\nmásodik sor')
  })

  it('PENDING, a process that is not the dashboard (no relay sink): the alert is kept durably in the file (0600); the dashboard flushes it labelled as stored', async () => {
    setGromzoPendingCheck(() => true)
    expect(await notifyChannel('kept one')).toBe(true)
    expect(await notifyChannel('kept two')).toBe(true)
    const f = join(STORE.dir, GROMZO_PENDING_ALERTS_FILE)
    const lines = readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l).text)
    expect(lines).toEqual(['kept one', 'kept two'])
    expect(ownPendingAlertCount()).toBe(0)
    // the dashboard, live: the kept alerts go to the main agent as ONE owner-alert message, in order (Dani 73601),
    // each labelled as stored and closed by this flush's nonce marks; the file is gone
    const seen: string[] = []
    const from: string[] = []
    setOwnerRelaySink(collect(seen, from))
    setGromzoPendingCheck(() => false)
    expect(flushGromzoPendingOwnerAlerts()).toBe(2)
    expect(seen).toHaveLength(1)
    expect(from).toEqual(['owner-alert'])
    const [one, two] = seen[0].split('\n')
    expect(one).toMatch(ITEM(1, 2, 'kept one'))
    expect(two).toMatch(ITEM(2, 2, 'kept two'))
    expect(ITEM(1, 2, 'kept one').exec(one)![1]).toBe(ITEM(2, 2, 'kept two').exec(two)![1])
    expect(existsSync(f)).toBe(false)
    expect(flushGromzoPendingOwnerAlerts()).toBe(0)
  })

  it('PENDING in the dashboard (NOTIFYOWNMEMQ1219, Dani 46709): its own alert waits in memory, never in the file; live, each goes as its own row, unlabelled', async () => {
    const seen: string[] = []
    const from: string[] = []
    setOwnerRelaySink(collect(seen, from))
    setGromzoPendingCheck(() => true)
    expect(await notifyChannel('\u26a0\ufe0f AI-keret 1\u00a0234 Ft')).toBe(true)
    expect(await notifyChannel('második\nsor')).toBe(true)
    // Samu 104267: a text the stored-item encoder would rewrite (a backslash, an U+00A0 after a letter) goes as written
    expect(await notifyChannel('mentés C:\\adat\\x\u00a0kész')).toBe(true)
    expect(seen).toEqual([])
    const f = join(STORE.dir, GROMZO_PENDING_ALERTS_FILE)
    expect(existsSync(f)).toBe(false)
    expect(ownPendingAlertCount()).toBe(3)
    // still pending: a flush hands out nothing, the queue stays
    expect(flushGromzoPendingOwnerAlerts()).toBe(0)
    expect(ownPendingAlertCount()).toBe(3)
    setGromzoPendingCheck(() => false)
    expect(flushGromzoPendingOwnerAlerts()).toBe(3)
    expect(seen).toEqual(['\u26a0\ufe0f AI-keret 1\u00a0234 Ft', 'második\nsor', 'mentés C:\\adat\\x\u00a0kész'])
    expect(from).toEqual(['owner-alert', 'owner-alert', 'owner-alert'])
    expect(ownPendingAlertCount()).toBe(0)
    expect(flushGromzoPendingOwnerAlerts()).toBe(0)
  })

  it('one flush: the own alert from memory unlabelled, a file item with the very same text labelled (Dani 46709 4)', async () => {
    const seen: string[] = []
    setOwnerRelaySink(collect(seen))
    setGromzoPendingCheck(() => true)
    expect(await notifyChannel('a mentés nem futott le')).toBe(true)
    const f = join(STORE.dir, GROMZO_PENDING_ALERTS_FILE)
    writeFileSync(f, JSON.stringify({ at: 'x', text: 'a mentés nem futott le' }) + '\n')
    setGromzoPendingCheck(() => false)
    expect(flushGromzoPendingOwnerAlerts()).toBe(2)
    expect(seen).toHaveLength(2)
    expect(seen[0]).toBe('a mentés nem futott le')
    expect(seen[1]).toMatch(ITEM(1, 1, 'a mentés nem futott le'))
  })

  it('an own alert held in memory with the mark characters (one at its very start) goes with brackets: never read as a frame (Dani 46751)', async () => {
    const seen: string[] = []
    setOwnerRelaySink(collect(seen))
    setGromzoPendingCheck(() => true)
    const text = '\u27e61/2 #0123456789ab x\u27e7 csomag \u27e6/1 #0123456789ab\u27e7'
    expect(parseOwnerAlertFrame(text)).not.toBeNull()
    expect(await notifyChannel(text)).toBe(true)
    expect(ownPendingAlertCount()).toBe(1)
    setGromzoPendingCheck(() => false)
    expect(flushGromzoPendingOwnerAlerts()).toBe(1)
    expect(seen).toEqual(['(1/2 #0123456789ab x) csomag (/1 #0123456789ab)'])
    expect(parseOwnerAlertFrame(seen[0])).toBeNull()
  })

  it('a refused relay keeps the own alert and the ones after it in memory, in order; the next flush sends them', async () => {
    setOwnerRelaySink(() => true)
    setGromzoPendingCheck(() => true)
    for (const t of ['egy', 'kettő', 'három']) expect(await notifyChannel(t)).toBe(true)
    const seen: string[] = []
    let budget = 1
    setOwnerRelaySink((_f, t) => { if (budget-- <= 0) return false; seen.push(t); return true })
    setGromzoPendingCheck(() => false)
    expect(flushGromzoPendingOwnerAlerts()).toBe(1)
    expect(seen).toEqual(['egy'])
    expect(ownPendingAlertCount()).toBe(2)
    setOwnerRelaySink(collect(seen))
    expect(flushGromzoPendingOwnerAlerts()).toBe(2)
    expect(seen).toEqual(['egy', 'kettő', 'három'])
  })

  it('keepWhenDown false (the quota notice, Dani 46748): down -> false, nothing kept anywhere; live -> sent on the in-process path', async () => {
    const seen: string[] = []
    setOwnerRelaySink(collect(seen))
    setGromzoPendingCheck(() => true)
    expect(await notifyOwner('⚠️ AI-keret 91%', { kind: 'quota-notice' }, { keepWhenDown: false })).toBe(false)
    expect(existsSync(join(STORE.dir, GROMZO_PENDING_ALERTS_FILE))).toBe(false)
    expect(ownPendingAlertCount()).toBe(0)
    expect(flushGromzoPendingOwnerAlerts()).toBe(0)
    setGromzoPendingCheck(() => false)
    expect(flushGromzoPendingOwnerAlerts()).toBe(0)
    expect(seen).toEqual([])
    expect(await notifyOwner('⚠️ AI-keret 91%', { kind: 'quota-notice' }, { keepWhenDown: false })).toBe(true)
    expect(seen).toEqual(['⚠️ AI-keret 91%'])
    // without the option the same alert is kept, as every other own alert
    setGromzoPendingCheck(() => true)
    expect(await notifyOwner('más riasztás', { kind: 'x' })).toBe(true)
    expect(ownPendingAlertCount()).toBe(1)
  })

  it('the quota tick through the real relay: down -> not recorded, nothing kept; the tick after the channel returns sends unlabelled and records', async () => {
    const NOW = 1_795_700_000
    const seen: string[] = []
    setOwnerRelaySink(collect(seen))
    let state: { notified: Record<string, Record<string, number>> } = { notified: {} }
    const deps = {
      now: () => NOW * 1000,
      config: { noticeEnabled: true, noticePct: 90, dryRun: false },
      lang: () => 'hu' as const,
      plans: () => [{ planId: DEFAULT_PLAN_ID, label: 'alap', snap: { status: 'ok' as const, ageSec: 60, maxAgeSec: 2700, fiveHour: { usedPercentage: 92, resetsAt: NOW + 3600, expired: false }, sevenDay: { usedPercentage: 10, resetsAt: NOW + 86400, expired: false } } }],
      limitMonitor: () => ({ lastRunSec: null, stamp: [] }),
      notifyOwner: (text: string) => notifyOwner(text, { kind: 'quota-notice' }, { keepWhenDown: false }),
      loadState: () => JSON.parse(JSON.stringify(state)),
      saveState: (s: typeof state) => { state = s },
    }
    setGromzoPendingCheck(() => true)
    await runQuotaNoticeTick(deps as never)
    await runQuotaNoticeTick(deps as never)
    expect(state.notified[DEFAULT_PLAN_ID]?.five_hour).toBeUndefined()
    expect(existsSync(join(STORE.dir, GROMZO_PENDING_ALERTS_FILE))).toBe(false)
    expect(ownPendingAlertCount()).toBe(0)
    expect(seen).toEqual([])
    setGromzoPendingCheck(() => false)
    await runQuotaNoticeTick(deps as never)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toContain('92')
    expect(seen[0]).not.toContain('tárolt riasztás')
    expect(state.notified[DEFAULT_PLAN_ID]?.five_hour).toBe(NOW + 3600)
    await runQuotaNoticeTick(deps as never)
    expect(seen).toHaveLength(1)
  })

  it('the live quota wiring asks for keepWhenDown false (quota-notice.ts liveQuotaNoticeDeps)', () => {
    const src = readFileSync(join(__dirname, '..', 'web', 'quota-notice.ts'), 'utf8')
    expect(src).toContain("\n    notifyOwner: (text) => notifyOwner(text, { kind: 'quota-notice' }, { keepWhenDown: false }),\n")
  })

  it('the memory queue is bounded like the file: past it the oldest goes', async () => {
    setOwnerRelaySink(() => true)
    setGromzoPendingCheck(() => true)
    for (let i = 0; i < 52; i++) await notifyChannel(`r${i}`)
    expect(ownPendingAlertCount()).toBe(50)
    const seen: string[] = []
    setOwnerRelaySink(collect(seen))
    setGromzoPendingCheck(() => false)
    expect(flushGromzoPendingOwnerAlerts()).toBe(50)
    expect(seen[0]).toBe('r2')
    expect(seen.at(-1)).toBe('r51')
  })

  it('READY but the Gromzo plugin not seen alive (Dani 73601): nothing goes out, the alert is kept; alive -> it goes', async () => {
    const seen: string[] = []
    setOwnerRelaySink(collect(seen))
    setGromzoPendingCheck(null) // the real check: the sweep's liveness AND mxd ready
    READY.v = true
    setGromzoMainLive(false)
    expect(await notifyChannel('while restarting')).toBe(true)
    expect(flushGromzoPendingOwnerAlerts()).toBe(0)
    expect(seen).toEqual([])
    setGromzoMainLive(true)
    expect(flushGromzoPendingOwnerAlerts()).toBe(1)
    expect(seen).toEqual(['while restarting'])
    // alive but no longer ready (unenrolled): kept again
    READY.v = false
    expect(await notifyChannel('unenrolled')).toBe(true)
    expect(seen).toHaveLength(1)
  })

  it('a .flushing left by a crash goes first and is not overwritten; the newer pending file waits for the next flush', () => {
    const seen: string[] = []
    setOwnerRelaySink(collect(seen))
    const f = join(STORE.dir, GROMZO_PENDING_ALERTS_FILE)
    writeFileSync(`${f}.flushing`, JSON.stringify({ at: 'x', text: 'left by a crash' }) + '\n')
    writeFileSync(f, JSON.stringify({ at: 'y', text: 'newer' }) + '\n')
    expect(flushGromzoPendingOwnerAlerts()).toBe(1)
    expect(seen[0]).toMatch(ITEM(1, 1, 'left by a crash'))
    expect(flushGromzoPendingOwnerAlerts()).toBe(1)
    expect(seen[1]).toMatch(ITEM(1, 1, 'newer'))
    expect(existsSync(f)).toBe(false)
  })

  it('a relay that fails during a flush keeps the alerts for the next sweep', () => {
    const f = join(STORE.dir, GROMZO_PENDING_ALERTS_FILE)
    writeFileSync(f, JSON.stringify({ at: 'x', text: 'must not vanish' }) + '\n')
    setOwnerRelaySink(() => { throw new Error('db down') })
    expect(flushGromzoPendingOwnerAlerts()).toBe(0)
    const seen: string[] = []
    setOwnerRelaySink(collect(seen))
    expect(flushGromzoPendingOwnerAlerts()).toBe(1)
    expect(seen[0]).toMatch(ITEM(1, 1, 'must not vanish'))
  })


  it('the channel-monitor sweep flushes only in the ALIVE branch of the gromzo main agent, and marks not-alive otherwise', () => {
    const cm = readFileSync(join(__dirname, '..', 'web', 'channel-monitor.ts'), 'utf8')
    expect(cm).toMatch(/if \(liveness === 'alive'\) \{\n\s+if \(t\.isMarveen\) \{\n\s+handleMarveenUp\(\)\n(?:\s+\/\/[^\n]*\n)+\s+if \(t\.provider === 'gromzo'\) \{\n\s+setGromzoMainLive\(true\)\n\s+try \{ flushGromzoPendingOwnerAlerts\(\) \}/)
    expect(cm.match(/flushGromzoPendingOwnerAlerts\(\)/g)?.length).toBe(1)
    // cleared on every not-alive path of the main agent: no claude pid, gromzo-pending, a dead plugin
    expect(cm.match(/setGromzoMainLive\(false\)/g)?.length).toBe(3)
    // SLACKNOTIFYGROMZO1218: with no claude the flag is cleared whatever the primary (a Gromzo channel beside it dies too)
    expect(cm).toMatch(/if \(t\.isMarveen\) \{\n\s+\/\/ GROMZONOPROVIDER1108 \(Dani 73601\): no claude[^\n]*\n(?:\s+\/\/[^\n]*\n)*\s+setGromzoMainLive\(false\)\n\s+\/\/ The claude pid is gone/)
    expect(cm).toMatch(/if \(t\.isMarveen\) \{\n(?:\s+\/\/[^\n]*\n)\s+if \(t\.provider === 'gromzo'\) setGromzoMainLive\(false\)\n\s+if \(shouldEscalateMarveenDown\(\)\)/)
  })
})
