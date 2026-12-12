import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type http from 'node:http'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// The route tests pin the local part so they measure the ROUTE contract; the
// pure helpers below use the real module.
const sysMock = vi.hoisted(() => ({ fn: null as null | ((...a: unknown[]) => Promise<unknown>) }))
vi.mock('../web/system-status.js', async (orig) => {
  const m = await orig<typeof import('../web/system-status.js')>()
  return {
    ...m,
    getSystemStatus: (...a: Parameters<typeof m.getSystemStatus>) => (sysMock.fn ? sysMock.fn(...a) : m.getSystemStatus(...a)),
  }
})

import {
  runCollectors,
  formatSystemStatus,
  summarizeTaskRuns,
  formatQuota,
  normalizeModelId,
  modelsDiffer,
  cacheHitRatio,
  getSystemStatus,
  liveBlockSpecs,
  telegramPluginPatchStatus,
  discordPluginPatchStatus,
  discordBotIdFromToken,
  _resetSystemStatusCacheForTest,
  type SystemStatus,
} from '../web/system-status.js'
import { clearCommandsForTest, dispatchCommand } from '../web/commands.js'
import { registerBuiltinCommands } from '../web/builtin-commands.js'
import { dispatchForChat, dispatchForDiscord, dispatchForSlack } from '../web/routes/commands.js'
import { tryHandleStatus } from '../web/routes/status.js'
import { initDatabase } from '../db.js'

// ---- CMD920 test 11: one throwing collector, the rest still render ----------

describe('/status collectors', () => {
  // Owner-measured on the test bot: the getMe cache stores "@name", and the
  // row prefixed another @ -> "@@marveenkitttestbot".
  it('the pairing row never doubles the @ of the bot name', () => {
    const at = (u: string) => `@${u.replace(/^@+/, '')}`
    expect(at('@marveenkitttestbot')).toBe('@marveenkitttestbot')
    expect(at('marveenkitttestbot')).toBe('@marveenkitttestbot')
  })

  it('a throwing collector gets an error, every other row still appears', async () => {
    const s = await runCollectors([
      { title: 'A', rows: [
        { label: 'jó', source: 's1', collect: () => 'érték' },
        { label: 'rossz', source: 's2', collect: () => { throw new Error('elszállt') } },
        { label: 'async', source: 's3', collect: async () => 'később' },
      ] },
      { title: 'B', rows: [{ label: 'rossz async', source: 's4', collect: async () => { throw new Error('timeout') } }] },
    ])
    expect(s.blocks[0].rows).toEqual([
      { label: 'jó', value: 'érték', source: 's1' },
      { label: 'rossz', value: null, source: 's2', error: 'elszállt' },
      { label: 'async', value: 'később', source: 's3' },
    ])
    const text = formatSystemStatus(s)
    expect(text).toBe('A\njó: érték\nrossz: hiba (elszállt)\nasync: később\n\nB\nrossz async: hiba (timeout)')
  })

  // ELSOKOR922 Phase 7 A-smoke, tulajdonosi visszajelzés: a KERET blokk egy
  // headless (env_file token) telepítésen mindhárom sorára "nem mérhető"-t
  // ad, mindig -- itt ez zaj, nem jel, ezért a blokk `hideIfAllUnmeasurable`
  // esetén EGÉSZBEN kimarad. Egy VALÓDI hiba (null value) viszont nem
  // "nem mérhető" -- az a rendes elv szerint marad, mert az tényleg jel.
  it('hideIfAllUnmeasurable: a block where every row is "nem mérhető(" is dropped entirely', async () => {
    const s = await runCollectors([
      { title: 'A', rows: [{ label: 'x', source: 's', collect: () => 'érték' }] },
      { title: 'KERET', hideIfAllUnmeasurable: true, rows: [
        { label: '5 órás', source: 's', collect: () => 'nem mérhető (nincs adat)' },
        { label: 'Heti', source: 's', collect: () => 'nem mérhető (nincs adat)' },
      ] },
    ])
    expect(formatSystemStatus(s)).toBe('A\nx: érték')
  })
  it('hideIfAllUnmeasurable: stays if even one row has real data or a thrown error', async () => {
    const withData = await runCollectors([
      { title: 'KERET', hideIfAllUnmeasurable: true, rows: [
        { label: '5 órás', source: 's', collect: () => '70% van hátra' },
        { label: 'Heti', source: 's', collect: () => 'nem mérhető (nincs adat)' },
      ] },
    ])
    expect(formatSystemStatus(withData)).toContain('KERET')
    const withError = await runCollectors([
      { title: 'KERET', hideIfAllUnmeasurable: true, rows: [
        { label: '5 órás', source: 's', collect: () => { throw new Error('boom') } },
      ] },
    ])
    expect(formatSystemStatus(withError)).toContain('KERET')
  })

  it('the live collectors never throw as a whole; every row has a value or an error', async () => {
    initDatabase(':memory:')
    const s = await getSystemStatus({ noCache: true, specs: liveBlockSpecs() })
    expect(s.blocks.map(b => b.title)).toEqual(['MARVEEN', 'KERET', 'ÜTEMEZŐ (24 óra)', 'CSATORNA', 'RENDSZER'])
    for (const b of s.blocks) for (const r of b.rows) {
      expect(r.value !== null || typeof r.error === 'string').toBe(true)
      expect(r.source.length).toBeGreaterThan(0)
    }
  }, 20_000)
})

// ---- CMD920 test 12: task_runs by outcome -----------------------------------

describe('scheduler row (task_runs, by outcome)', () => {
  it('skipped-precheck stays apart from skipped; done/lost counted by outcome', () => {
    const t = summarizeTaskRuns([
      { status: 'fired', outcome: 'done', completed_at: 1 },
      { status: 'fired', outcome: 'done', completed_at: 1 },
      { status: 'fired', outcome: 'lost', completed_at: 1 },
      { status: 'fired', outcome: null, completed_at: null },
      { status: 'skipped-precheck', outcome: null, completed_at: 1 },
      { status: 'skipped-precheck', outcome: null, completed_at: 1 },
      { status: 'skipped', outcome: null, completed_at: 1 },
      { status: 'lost-giveup', outcome: null, completed_at: 1 },
    ])
    expect(t).toBe('lefutott 2 · skipped-precheck 2 · nyitott 1 · skipped 1 · elveszett 2')
  })

  it('empty window -> "nincs adat", never "0 hiba"', () => {
    expect(summarizeTaskRuns([])).toBe('nincs adat (üres ablak)')
  })
})

// ---- CMD920 test 13: quota not measurable, no estimate ----------------------

describe('quota rows', () => {
  it('missing / stale reading -> "nem mérhető", never a number', () => {
    const miss = formatQuota({ status: 'missing', reason: 'no-file', ageSec: null, maxAgeSec: 1, fiveHour: null, sevenDay: null })
    expect(miss.fiveHour).toMatch(/^nem mérhető/)
    expect(miss.sevenDay).toMatch(/^nem mérhető/)
    const stale = formatQuota({ status: 'stale', ageSec: 7 * 3600, maxAgeSec: 21600, fiveHour: { usedPercentage: 40, resetsAt: null, expired: false }, sevenDay: null })
    expect(stale.fiveHour).toMatch(/^nem mérhető \(elavult/)
    expect(stale.fiveHour).not.toMatch(/40/)
  })

  it('fresh reading shows the measured percentage; an expired window is not shown as current', () => {
    const q = formatQuota({ status: 'ok', ageSec: 5, maxAgeSec: 21600, fiveHour: { usedPercentage: 23.4, resetsAt: null, expired: false }, sevenDay: { usedPercentage: 74, resetsAt: 1, expired: true } })
    expect(q.fiveHour).toBe('23%')
    expect(q.sevenDay).toMatch(/^nem mérhető \(az ablak lejárt/)
  })
})

// ---- CMD920 test 4: raw print, normalized compare --------------------------

describe('model id comparison', () => {
  it('normalizes [1m] and a trailing date, nothing else', () => {
    expect(modelsDiffer('claude-opus-5', 'claude-opus-5')).toBe(false)
    expect(modelsDiffer('claude-opus-5[1m]', 'claude-opus-5')).toBe(false)
    expect(modelsDiffer('claude-haiku-4-5', 'claude-haiku-4-5-20251001')).toBe(false)
    expect(modelsDiffer('claude-sonnet-5', 'claude-sonnet-4-6')).toBe(true)
    expect(normalizeModelId('claude-opus-5[1m]')).toBe('claude-opus-5')
  })
})

describe('cache hit ratio (24 h window)', () => {
  it('cache_read over all input, only inside the window', () => {
    const at = (iso: string, u: object) => JSON.stringify({ timestamp: iso, message: { usage: u } })
    const lines = [
      at('2026-09-20T00:00:00Z', { input_tokens: 1000, cache_read_input_tokens: 0 }),
      at('2026-09-22T00:00:00Z', { input_tokens: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 0 }),
      'nem json "usage"',
    ]
    expect(cacheHitRatio(lines, Date.parse('2026-09-21T00:00:00Z'))).toBeCloseTo(0.9)
    expect(cacheHitRatio(lines, Date.parse('2026-09-23T00:00:00Z'))).toBeNull()
  })
})

// ---- CMD920 tests 14, 15: /api/status ---------------------------------------

const SYSTEM: SystemStatus = { generatedAt: 1, blocks: [{ title: 'MARVEEN', rows: [{ label: 'Verzió', value: '1.0', source: 'package.json' }] }] }

function fakeReqRes(query = '') {
  const res = {
    status: 0,
    headers: {} as Record<string, string>,
    body: '',
    writeHead(status: number, headers: Record<string, string>) { this.status = status; this.headers = headers; return this },
    setHeader() {},
    end(b?: string | Buffer) { this.body = b ? b.toString() : '' },
  }
  const req = { headers: {} } as unknown as http.IncomingMessage
  const url = new URL(`http://x/api/status${query}`)
  return { res, ctx: { req, res: res as unknown as http.ServerResponse, path: '/api/status', method: 'GET', url } }
}

const RSS = '<rss><item><title>Elevated errors</title><description>Resolved - fixed</description><pubDate>Mon</pubDate><link>l</link></item></rss>'

describe('/api/status', () => {
  let fetchMock: ReturnType<typeof vi.fn>
  beforeEach(() => {
    sysMock.fn = async () => SYSTEM
    fetchMock = vi.fn(async (url: string) => {
      if (url.includes('history.rss')) return { ok: true, status: 200, text: async () => RSS }
      return { ok: true, status: 200, json: async () => ({ components: [{ name: 'API', status: 'operational' }, { name: 'grp', status: 'x', group: true }] }) }
    })
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => {
    sysMock.fn = null
    vi.unstubAllGlobals()
  })

  it('the legacy fields keep their exact shape and order; system is added after them', async () => {
    const { res, ctx } = fakeReqRes()
    expect(await tryHandleStatus(ctx as never)).toBe(true)
    const body = JSON.parse(res.body)
    expect(Object.keys(body)).toEqual(['overall', 'components', 'incidents', 'fetchedAt', 'system'])
    expect(body.overall).toBe('operational')
    expect(body.components).toEqual([{ name: 'API', status: 'operational' }])
    expect(body.incidents).toEqual([{ title: 'Elevated errors', description: 'Resolved - fixed', pubDate: 'Mon', link: 'l', status: 'resolved' }])
    expect(typeof body.fetchedAt).toBe('number')
    expect(body.system).toEqual(SYSTEM)
  })

  it('?only=system makes no network call', async () => {
    const { res, ctx } = fakeReqRes('?only=system')
    await tryHandleStatus(ctx as never)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(JSON.parse(res.body)).toEqual({ system: SYSTEM })
  })

  it('?only=anthropic is the legacy response, byte for byte (no system key)', async () => {
    const { res, ctx } = fakeReqRes('?only=anthropic')
    await tryHandleStatus(ctx as never)
    expect(Object.keys(JSON.parse(res.body))).toEqual(['overall', 'components', 'incidents', 'fetchedAt'])
  })

  it('an invalid ?only= is a 400, not a silent default', async () => {
    const { res, ctx } = fakeReqRes('?only=mind')
    await tryHandleStatus(ctx as never)
    expect(res.status).toBe(400)
  })

  it('Anthropic timeout -> overall unknown with the legacy error shape, system still complete', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('The operation was aborted due to timeout') }))
    const { res, ctx } = fakeReqRes()
    await tryHandleStatus(ctx as never)
    const body = JSON.parse(res.body)
    expect(body).toMatchObject({ overall: 'unknown', components: [], incidents: [], error: 'Failed to fetch status' })
    expect(Object.keys(body)).toEqual(['overall', 'components', 'incidents', 'fetchedAt', 'error', 'system'])
    expect(body.system).toEqual(SYSTEM)
  })

  it('a crashing system collection does not take the Anthropic fields down', async () => {
    sysMock.fn = async () => { throw new Error('db gone') }
    const { res, ctx } = fakeReqRes()
    await tryHandleStatus(ctx as never)
    const body = JSON.parse(res.body)
    expect(body.overall).toBe('operational')
    expect(body.system).toEqual({ error: 'db gone' })
  })

  it('the local part does not wait for a slow Anthropic fetch in ?only=system', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => { /* never resolves */ })))
    const { res, ctx } = fakeReqRes('?only=system')
    await tryHandleStatus(ctx as never)
    expect(JSON.parse(res.body).system).toEqual(SYSTEM)
  })
})

// ---- review #1529 point 4c: the Telegram plugin patch is visible ------------

describe('Telegram plugin-patch row', () => {
  let dir = ''
  let state = ''
  const server = (v: string, text: string) => {
    const d = join(dir, 'cache', 'claude-plugins-official', 'telegram', v)
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 'server.ts'), text)
  }
  const writeState = (files: Array<{ version: string; status: string }>) =>
    writeFileSync(state, JSON.stringify({ at: 0, root: join(dir, 'cache'), files }))
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'plugin-patch-row-')); state = join(dir, 'state.json') })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('patched: "rendben" with the version', () => {
    server('0.0.7', '// MARVEEN-PATCH(permapprovers-1130): a\n// MARVEEN-PATCH(elsokor922-d4): x\n// MARVEEN-PATCH(elsokor922-fwd): y\n// MARVEEN-PATCH(cmd920-evid): z\n// MARVEEN-PATCH(quote1101): q\n// MARVEEN-PATCH(tgsilent): s\n// MARVEEN-PATCH(c67f5f34-kbd): w\n// MARVEEN-PATCH(pairtext): p\n// MARVEEN-PATCH(invis1024): v\n// MARVEEN-PATCH(invitetext): i')
    writeState([{ version: '0.0.7', status: 'patched' }])
    expect(telegramPluginPatchStatus(state)).toBe('rendben (0.0.7)')
  })

  it('the forward patch is measured on its own: d4 in place, fwd missing says what that costs', () => {
    server('0.0.8', '// MARVEEN-PATCH(permapprovers-1130): a\n// MARVEEN-PATCH(elsokor922-d4): x\n// MARVEEN-PATCH(cmd920-evid): z\n// MARVEEN-PATCH(quote1101): q\n// MARVEEN-PATCH(tgsilent): s\n// MARVEEN-PATCH(c67f5f34-kbd): w\n// MARVEEN-PATCH(pairtext): p\n// MARVEEN-PATCH(invis1024): v\n// MARVEEN-PATCH(invitetext): i')
    writeFileSync(state, JSON.stringify({ at: 0, root: join(dir, 'cache'), files: [
      { version: '0.0.8', status: 'patched', patches: { d4: 'patched', fwd: 'anchor-missing:inbound meta user_id', evid: 'patched', quote: 'patched', silent: 'patched', kbd: 'patched', invis: 'patched', pairtext: 'patched' } },
    ] }))
    expect(telegramPluginPatchStatus(state)).toBe('HIÁNYZIK (továbbítás-jelölő): 0.0.8 (anchor-missing:inbound meta user_id) · egy továbbított parancs úgy fut, mint a begépelt')
  })

  it('topics: not expected while the switch is off, measured like the others while it is on', () => {
    const fixed = '// MARVEEN-PATCH(permapprovers-1130): a\n// MARVEEN-PATCH(elsokor922-d4): x\n// MARVEEN-PATCH(elsokor922-fwd): y\n// MARVEEN-PATCH(cmd920-evid): z\n// MARVEEN-PATCH(quote1101): q\n// MARVEEN-PATCH(tgsilent): s\n// MARVEEN-PATCH(c67f5f34-kbd): w\n// MARVEEN-PATCH(pairtext): p\n// MARVEEN-PATCH(invis1024): v\n// MARVEEN-PATCH(invitetext): i'
    server('0.0.7', fixed)
    const withTopics = (topics: string, patches: Record<string, string>) =>
      writeFileSync(state, JSON.stringify({ at: 0, root: join(dir, 'cache'), topics, files: [{ version: '0.0.7', status: 'patched', patches }] }))
    withTopics('off', { d4: 'already', fwd: 'already', evid: 'already', quote: 'already', kbd: 'already', silent: 'already' })
    expect(telegramPluginPatchStatus(state)).toBe('rendben (0.0.7)')
    withTopics('on', { d4: 'already', fwd: 'already', evid: 'already', quote: 'already', kbd: 'already', silent: 'already', topics: 'anchor-missing:reply args' })
    expect(telegramPluginPatchStatus(state)).toBe('HIÁNYZIK (témák): 0.0.7 (anchor-missing:reply args) · a válasz és a gépelés-jelzés nem a témába megy, hanem a témán kívülre')
    server('0.0.7', fixed + '\n  x // MARVEEN-PATCH(tgtopics)')
    withTopics('on', { d4: 'already', fwd: 'already', evid: 'already', quote: 'already', kbd: 'already', silent: 'already', topics: 'patched' })
    expect(telegramPluginPatchStatus(state)).toBe('rendben (0.0.7)')
  })

  it('anchor-missing / unwritable at start: one line naming the version, the reason and the fallback', () => {
    server('0.0.8', 'plugin code\n// MARVEEN-PATCH(permapprovers-1130): a\n// MARVEEN-PATCH(elsokor922-fwd): y\n// MARVEEN-PATCH(cmd920-evid): z\n// MARVEEN-PATCH(quote1101): q\n// MARVEEN-PATCH(tgsilent): s\n// MARVEEN-PATCH(c67f5f34-kbd): w\n// MARVEEN-PATCH(pairtext): p\n// MARVEEN-PATCH(invis1024): v\n// MARVEEN-PATCH(invitetext): i')
    writeState([{ version: '0.0.8', status: 'anchor-missing:status handler' }])
    expect(telegramPluginPatchStatus(state)).toBe('HIÁNYZIK: 0.0.8 (anchor-missing:status handler) · a /status és a /help a plugin saját válasza')
    writeState([{ version: '0.0.8', status: 'unwritable' }])
    expect(telegramPluginPatchStatus(state)).toMatch(/^HIÁNYZIK: 0\.0\.8 \(unwritable\)/)
  })

  // #1530 review: without the inbound log no owner write command can run, so
  // a missing `evid` patch must say exactly that.
  it('the evidence patch is measured on its own: missing says the write commands will not run', () => {
    server('0.0.8', '// MARVEEN-PATCH(permapprovers-1130): a\n// MARVEEN-PATCH(elsokor922-d4): x\n// MARVEEN-PATCH(elsokor922-fwd): y\n// MARVEEN-PATCH(quote1101): q\n// MARVEEN-PATCH(tgsilent): s\n// MARVEEN-PATCH(c67f5f34-kbd): w\n// MARVEEN-PATCH(pairtext): p\n// MARVEEN-PATCH(invis1024): v\n// MARVEEN-PATCH(invitetext): i')
    writeFileSync(state, JSON.stringify({ at: 0, root: join(dir, 'cache'), files: [
      { version: '0.0.8', status: 'patched', patches: { d4: 'patched', fwd: 'patched', evid: 'anchor-missing:channel notification', quote: 'patched', silent: 'patched', kbd: 'patched', invis: 'patched', pairtext: 'patched' } },
    ] }))
    expect(telegramPluginPatchStatus(state)).toBe('HIÁNYZIK (bejövő-napló): 0.0.8 (anchor-missing:channel notification) · az író parancsok (/model, /context clear, saját parancsok) nem futnak, nincs mihez ellenőrizni őket')
  })

  // quote1101: without the quote patch a reply still arrives, only without the quoted excerpt.
  it('the quote patch is measured on its own: missing says the quoted excerpt does not reach the agent', () => {
    server('0.0.8', '// MARVEEN-PATCH(permapprovers-1130): a\n// MARVEEN-PATCH(elsokor922-d4): x\n// MARVEEN-PATCH(elsokor922-fwd): y\n// MARVEEN-PATCH(cmd920-evid): z\n// MARVEEN-PATCH(tgsilent): s\n// MARVEEN-PATCH(c67f5f34-kbd): w\n// MARVEEN-PATCH(pairtext): p\n// MARVEEN-PATCH(invis1024): v\n// MARVEEN-PATCH(invitetext): i')
    writeFileSync(state, JSON.stringify({ at: 0, root: join(dir, 'cache'), files: [
      { version: '0.0.8', status: 'patched', patches: { d4: 'patched', fwd: 'patched', evid: 'patched', quote: 'anchor-missing:inbound meta ts', silent: 'patched', kbd: 'patched', invis: 'patched', pairtext: 'patched' } },
    ] }))
    expect(telegramPluginPatchStatus(state)).toBe('HIÁNYZIK (idézet-részlet): 0.0.8 (anchor-missing:inbound meta ts) · egy idézett válasznál az idézett részlet nem jut el az ágenshez')
  })

  // c67f5f34: without the reply-keyboard patch the staff questions still go out, only without buttons.
  it('the reply-keyboard patch is measured on its own: missing says the questions go out without buttons', () => {
    // the silent patch shares the send-options anchor, so it is missing with kbd
    server('0.0.8', '// MARVEEN-PATCH(permapprovers-1130): a\n// MARVEEN-PATCH(elsokor922-d4): x\n// MARVEEN-PATCH(elsokor922-fwd): y\n// MARVEEN-PATCH(cmd920-evid): z\n// MARVEEN-PATCH(quote1101): q\n// MARVEEN-PATCH(pairtext): p\n// MARVEEN-PATCH(invis1024): v\n// MARVEEN-PATCH(invitetext): i')
    writeFileSync(state, JSON.stringify({ at: 0, root: join(dir, 'cache'), files: [
      { version: '0.0.8', status: 'patched', patches: { d4: 'patched', fwd: 'patched', evid: 'patched', quote: 'patched', silent: 'anchor-missing:reply send options', kbd: 'anchor-missing:reply send options', invis: 'patched', pairtext: 'patched' } },
    ] }))
    expect(telegramPluginPatchStatus(state)).toBe('HIÁNYZIK (hangtalan válasz): 0.0.8 (anchor-missing:reply send options) · minden válasz hanggal érkezik, a státuszüzenetek is; HIÁNYZIK (válaszgombok): 0.0.8 (anchor-missing:reply send options) · a kérdések gomb nélkül mennek ki, a válasz betűvel jön')
  })

  // Without the silent-reply patch every reply still goes out, only with the notification sound.
  it('the silent-reply patch is measured on its own: missing says every reply rings', () => {
    server('0.0.8', '// MARVEEN-PATCH(permapprovers-1130): a\n// MARVEEN-PATCH(elsokor922-d4): x\n// MARVEEN-PATCH(elsokor922-fwd): y\n// MARVEEN-PATCH(cmd920-evid): z\n// MARVEEN-PATCH(quote1101): q\n// MARVEEN-PATCH(c67f5f34-kbd): w\n// MARVEEN-PATCH(pairtext): p\n// MARVEEN-PATCH(invis1024): v\n// MARVEEN-PATCH(invitetext): i')
    writeFileSync(state, JSON.stringify({ at: 0, root: join(dir, 'cache'), files: [
      { version: '0.0.8', status: 'patched', patches: { d4: 'patched', fwd: 'patched', evid: 'patched', quote: 'patched', silent: 'anchor-missing:reply file branch', kbd: 'patched', invis: 'patched', pairtext: 'patched' } },
    ] }))
    expect(telegramPluginPatchStatus(state)).toBe('HIÁNYZIK (hangtalan válasz): 0.0.8 (anchor-missing:reply file branch) · minden válasz hanggal érkezik, a státuszüzenetek is')
  })

  it('the pairtext patch is measured on its own: missing says the bot names Claude Code (TGPAIRTEXT1108)', () => {
    // A plugin update moved its pairing wording: the patcher left pairtext out (all-or-nothing), the others are in.
    server('0.0.8', '// MARVEEN-PATCH(permapprovers-1130): a\n// MARVEEN-PATCH(elsokor922-d4): x\n// MARVEEN-PATCH(elsokor922-fwd): y\n// MARVEEN-PATCH(cmd920-evid): z\n// MARVEEN-PATCH(quote1101): q\n// MARVEEN-PATCH(tgsilent): s\n// MARVEEN-PATCH(c67f5f34-kbd): w\n// MARVEEN-PATCH(invis1024): v\n// MARVEEN-PATCH(invitetext): i')
    writeFileSync(state, JSON.stringify({ at: 0, root: join(dir, 'cache'), files: [
      { version: '0.0.8', status: 'patched', patches: { d4: 'patched', fwd: 'patched', evid: 'patched', quote: 'patched', silent: 'patched', kbd: 'patched', invis: 'patched', pairtext: 'anchor-missing:pair reply' } },
    ] }))
    expect(telegramPluginPatchStatus(state)).toBe('HIÁNYZIK (párosítás-szöveg): 0.0.8 (anchor-missing:pair reply) · a párosításnál a bot Claude Code-ot mond, a jóváhagyás viszont a dashboardon van')
  })

  it('the invitetext patch is measured on its own: missing says an invitee gets a code the invite makes useless (INVITEPAIRCODE1120)', () => {
    server('0.0.8', '// MARVEEN-PATCH(permapprovers-1130): a\n// MARVEEN-PATCH(elsokor922-d4): x\n// MARVEEN-PATCH(elsokor922-fwd): y\n// MARVEEN-PATCH(cmd920-evid): z\n// MARVEEN-PATCH(quote1101): q\n// MARVEEN-PATCH(tgsilent): s\n// MARVEEN-PATCH(c67f5f34-kbd): w\n// MARVEEN-PATCH(pairtext): p\n// MARVEEN-PATCH(invis1024): v')
    writeFileSync(state, JSON.stringify({ at: 0, root: join(dir, 'cache'), files: [
      { version: '0.0.8', status: 'patched', patches: { d4: 'patched', fwd: 'patched', evid: 'patched', quote: 'patched', silent: 'patched', kbd: 'patched', invis: 'patched', pairtext: 'patched', invitetext: 'anchor-missing:approvals function' } },
    ] }))
    expect(telegramPluginPatchStatus(state)).toBe('HIÁNYZIK (meghívó-szöveg): 0.0.8 (anchor-missing:approvals function) · a meghívó link senkit nem enged be (a monitor csak a saját tokennel érkezőt hagyja jóvá), marad a dashboardos párosító kód')
  })

  it('a plugin version that arrived after the start is measured now, not taken from the state file', () => {
    server('0.0.7', '// MARVEEN-PATCH(permapprovers-1130): a\n// MARVEEN-PATCH(elsokor922-d4): x\n// MARVEEN-PATCH(elsokor922-fwd): y\n// MARVEEN-PATCH(cmd920-evid): z\n// MARVEEN-PATCH(quote1101): q\n// MARVEEN-PATCH(tgsilent): s\n// MARVEEN-PATCH(c67f5f34-kbd): w\n// MARVEEN-PATCH(pairtext): p\n// MARVEEN-PATCH(invis1024): v\n// MARVEEN-PATCH(invitetext): i')
    server('0.0.9', 'fresh plugin code')
    writeState([{ version: '0.0.7', status: 'already' }])
    expect(telegramPluginPatchStatus(state)).toMatch(/^HIÁNYZIK: 0\.0\.9 \(új verzió/)
  })

  // Own marker-only fixtures: no third-party plugin implementation is needed.
  const pairedPermissionFallback = 'minden párosított felhasználó megkapja és megválaszolhatja az engedélykéréseket'
  const permissionMarkers = [
    'elsokor922-d4', 'elsokor922-fwd', 'cmd920-evid', 'quote1101',
    'tgsilent', 'c67f5f34-kbd', 'pairtext', 'invitetext', 'invis1024',
  ].map(marker => `// MARVEEN-PATCH(${marker})`).join('\n')
  const permissionComplete = `${permissionMarkers}\n// MARVEEN-PATCH(permapprovers-1130)`

  it('missing approver patch reports its recorded anchor failure and permission fallback', () => {
    server('synthetic', permissionMarkers)
    writeFileSync(state, JSON.stringify({ root: join(dir, 'cache'), files: [
      { version: 'synthetic', status: 'patched', patches: { permapprovers: 'anchor-missing:permission callback guard' } },
    ] }))
    expect(telegramPluginPatchStatus(state)).toBe(`HIÁNYZIK (jóváhagyók): synthetic (anchor-missing:permission callback guard) · ${pairedPermissionFallback}`)
  })

  it.each(['patched', 'already'])('a recorded approver %s cannot hide a missing live marker', recorded => {
    server('synthetic', permissionMarkers)
    writeFileSync(state, JSON.stringify({ root: join(dir, 'cache'), files: [
      { version: 'synthetic', status: 'patched', patches: { permapprovers: recorded } },
    ] }))
    expect(telegramPluginPatchStatus(state)).toBe(`HIÁNYZIK (jóváhagyók): synthetic (a fájl az indítás óta cserélődött) · ${pairedPermissionFallback}`)
  })

  it('a new version missing only approvers warns while the recorded version stays healthy', () => {
    server('recorded', permissionComplete)
    server('new-version', permissionMarkers)
    writeState([{ version: 'recorded', status: 'patched' }])
    expect(telegramPluginPatchStatus(state)).toBe(`HIÁNYZIK (jóváhagyók): new-version (új verzió, a következő csatorna-indításkor kerül rá) · ${pairedPermissionFallback}`)
  })

  it('rereads the approver marker after a healthy cached plugin is replaced', () => {
    server('synthetic', permissionComplete)
    writeState([{ version: 'synthetic', status: 'patched' }])
    expect(telegramPluginPatchStatus(state)).toBe('rendben (synthetic)')
    server('synthetic', permissionMarkers)
    expect(telegramPluginPatchStatus(state)).toBe(`HIÁNYZIK (jóváhagyók): synthetic (a fájl az indítás óta cserélődött) · ${pairedPermissionFallback}`)
    server('synthetic', permissionComplete)
    expect(telegramPluginPatchStatus(state)).toBe('rendben (synthetic)')
  })

  it('the actual approver marker wins over an obsolete failure record', () => {
    server('synthetic', permissionComplete)
    writeFileSync(state, JSON.stringify({ root: join(dir, 'cache'), files: [
      { version: 'synthetic', status: 'anchor-missing:old', patches: { permapprovers: 'anchor-missing:old' } },
    ] }))
    expect(telegramPluginPatchStatus(state)).toBe('rendben (synthetic)')
  })

  it('no state file: says so instead of vanishing', () => {
    expect(telegramPluginPatchStatus(state)).toMatch(/^nincs adat/)
  })

  it('is a CSATORNA row of the live /status', () => {
    const csatorna = liveBlockSpecs().find(b => b.title === 'CSATORNA')!
    expect(csatorna.rows.map(r => r.label)).toContain('Telegram plugin-patch')
  })
})

// Zoli 2026-11-15: a /status sent from Discord showed the Telegram bot and the Telegram plugin patch in CSATORNA.
// The block follows the channel the command came from; an unknown source keeps the Telegram block.
describe('/status CSATORNA follows the command\'s channel', () => {
  const labels = (channel?: 'telegram' | 'discord' | 'slack') => liveBlockSpecs(Date.now(), channel).find(b => b.title === 'CSATORNA')!.rows.map(r => r.label)

  it('from Discord: the Discord rows, none of the Telegram ones; default and Telegram: unchanged', () => {
    expect(labels('discord')).toEqual(['Párosítás', 'Chat-parancsok', 'Forgalom', 'Discord plugin-patch', 'Hiba-napló (24 óra)'])
    expect(labels('discord').join()).not.toContain('Telegram')
    expect(labels()).toEqual(['Párosítás', 'Chat-parancsok', 'Forgalom', 'Telegram plugin-patch', 'Hiba-napló (24 óra)'])
    expect(labels('telegram')).toEqual(labels())
    const discordPair = liveBlockSpecs(Date.now(), 'discord').find(b => b.title === 'CSATORNA')!.rows[0]!
    expect(discordPair.source).toContain('channels/discord/')
  })

  // SLACKCMD1211: a /status from the owner's Slack DM shows the Slack rows (bot token, owner, command switches)
  it('from Slack: the Slack rows, none of the Telegram or Discord ones', () => {
    expect(labels('slack')).toEqual(['Párosítás', 'Chat-parancsok', 'Forgalom', 'Hiba-napló (24 óra)'])
    const rows = liveBlockSpecs(Date.now(), 'slack').find(b => b.title === 'CSATORNA')!.rows
    expect(rows.map(r => r.source).join()).toContain('SLACK_OWNER_USER_ID')
    expect(rows.map(r => r.source).join()).toContain('SLACK_OWNER_COMMAND_WRITES')
    expect(rows.map(r => r.source).join()).not.toMatch(/telegram|discord/i)
  })

  it('the /status command asks for the channel it came from (Discord dispatch -> discord, Telegram -> unset)', async () => {
    const asked: unknown[] = []
    sysMock.fn = async (...a: unknown[]) => { asked.push(a[0]); return { blocks: [] } }
    try {
      clearCommandsForTest()
      registerBuiltinCommands()
      await dispatchForDiscord('/status', '290903699524550656', '290903699524550656')
      await dispatchForChat('/status', '42', '42')
      // Every Slack command runs only in the owner's IM as Slack confirms it (review F1); the check is injected here.
      await dispatchForSlack('/status', 'U0OWNER01', 'D0OWNERDM1', 'U0OWNER01', { ownerDm: async () => ({ ok: true }) })
      await dispatchCommand('/status', { reply: async () => {}, ownerId: 1, now: Date.now() })
    } finally {
      sysMock.fn = null
      clearCommandsForTest()
    }
    expect(asked).toEqual([{ channel: 'discord' }, { channel: undefined }, { channel: 'slack' }, { channel: undefined }])
  })

  it('one cache per channel: a Discord /status right after a Telegram one gets the Discord block', async () => {
    initDatabase(':memory:')
    _resetSystemStatusCacheForTest()
    const now = Date.now()
    const tg = await getSystemStatus({ now })
    const dc = await getSystemStatus({ now: now + 1000, channel: 'discord' })
    const rowsOf = (st: SystemStatus) => st.blocks.find(b => b.title === 'CSATORNA')!.rows.map(r => r.label)
    expect(rowsOf(tg)).toContain('Telegram plugin-patch')
    expect(rowsOf(dc)).toContain('Discord plugin-patch')
    expect(await getSystemStatus({ now: now + 2000 })).toBe(tg) // the Telegram cache is still its own
    _resetSystemStatusCacheForTest()
  }, 30_000)

  it('discordBotIdFromToken: the id from the token\'s first part, nothing for anything else', () => {
    const tok = `${Buffer.from('1438000000000000123').toString('base64')}.abc.def`
    expect(discordBotIdFromToken(tok)).toBe('1438000000000000123')
    expect(discordBotIdFromToken('nem-token')).toBeNull()
    expect(discordBotIdFromToken('')).toBeNull()
  })

  describe('discordPluginPatchStatus', () => {
    let dir = ''
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'dc-patch-status-')) })
    afterEach(() => rmSync(dir, { recursive: true, force: true }))
    const write = (state: unknown, server?: string) => {
      const srv = join(dir, 'server.ts')
      if (server !== undefined) writeFileSync(srv, server)
      const f = join(dir, 'state.json')
      writeFileSync(f, JSON.stringify(typeof state === 'function' ? (state as (p: string) => unknown)(srv) : state))
      return f
    }

    it('ours on disk -> rendben, with the slash count', () => {
      const f = write((srv: string) => ({ mode: 'on', slash_commands: 15, files: [{ version: '0.0.4', path: srv, status: 'upgraded' }] }), '// MARVEEN-EXT')
      expect(discordPluginPatchStatus(f)).toBe('rendben (0.0.4) · slash-parancsok: 15')
      const g = write((srv: string) => ({ mode: 'on', slash_commands: null, files: [{ version: '0.0.4', path: srv, status: 'already' }] }), '// MARVEEN-EXT')
      expect(discordPluginPatchStatus(g)).toBe('rendben (0.0.4) · slash-parancsok: nincs lista')
    })

    it('replaced since the start, an unknown plugin version, an unreadable file -> HIÁNYZIK with the reason', () => {
      const replaced = write((srv: string) => ({ mode: 'on', files: [{ version: '0.0.4', path: srv, status: 'upgraded' }] }), 'upstream')
      expect(discordPluginPatchStatus(replaced)).toMatch(/^HIÁNYZIK: 0\.0\.4 \(a fájl az indítás óta cserélődött\)/)
      const unknown = write((srv: string) => ({ mode: 'on', files: [{ version: '0.0.5', path: srv, status: 'unknown' }] }), 'upstream')
      expect(discordPluginPatchStatus(unknown)).toMatch(/^HIÁNYZIK: 0\.0\.5 \(ismeretlen plugin-verzió, a hivatalos fut\)/)
      const gone = write({ mode: 'on', files: [{ version: '0.0.4', path: join(dir, 'nincs.ts'), status: 'upgraded' }] })
      expect(discordPluginPatchStatus(gone)).toMatch(/^HIÁNYZIK: 0\.0\.4 \(a fájl nem olvasható\)/)
    })

    it('switched off, no file, no plugin', () => {
      expect(discordPluginPatchStatus(write({ mode: 'off', files: [] }))).toBe('kikapcsolva (DISCORD_PLUGIN_EXT=off): a hivatalos plugin fut')
      expect(discordPluginPatchStatus(join(dir, 'nincs.json'))).toMatch(/^nincs adat/)
      expect(discordPluginPatchStatus(write({ mode: 'on', files: [] }))).toBe('nincs Discord plugin a cache-ben')
    })
  })
})
