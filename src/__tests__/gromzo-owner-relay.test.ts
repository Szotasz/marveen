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

const { notifyChannel, notifyOwnerFromOutbox, setOwnerRelaySink, setOwnerRelayLang, setGromzoPendingCheck, setGromzoMainLive, flushGromzoPendingOwnerAlerts, GROMZO_PENDING_ALERTS_FILE } = await import('../notify.js')

describe('owner alerts on a gromzo install go through the main agent', () => {
  beforeEach(() => {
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

  it('PENDING (Samu 73588): the alert is kept durably (0600), not relayed to a main agent that has no Gromzo channel yet', async () => {
    const seen: string[] = []
    const from: string[] = []
    setOwnerRelaySink(collect(seen, from))
    setGromzoPendingCheck(() => true)
    expect(await notifyChannel('kept one')).toBe(true)
    expect(await notifyChannel('kept two')).toBe(true)
    expect(seen).toEqual([])
    const f = join(STORE.dir, GROMZO_PENDING_ALERTS_FILE)
    const lines = readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l).text)
    expect(lines).toEqual(['kept one', 'kept two'])
    // still pending: a flush hands out nothing
    expect(flushGromzoPendingOwnerAlerts()).toBe(0)
    // live: the kept alerts go to the main agent as ONE owner-alert message, in order (Dani 73601), each labelled as
    // stored and closed by this flush's nonce marks; the file is gone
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
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatch(ITEM(1, 1, 'while restarting'))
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
