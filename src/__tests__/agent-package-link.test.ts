// INSTALLER20-1229: linking this machine to marveen.io with an approval in the browser, and the public agent list.
// Through tryHandleAgentPackages over the in-memory fake server, like agent-package-routes.test.ts.
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const tmpRoot = mkdtempSync(join(tmpdir(), 'marveen-agent-package-link-'))
const STORE = join(tmpRoot, 'store')
mkdirSync(STORE, { recursive: true })
vi.mock('../config.js', async (importOriginal) => ({ ...(await importOriginal<object>()), PROJECT_ROOT: tmpRoot, STORE_DIR: join(tmpRoot, 'store') }))

const logged: unknown[][] = []
vi.mock('../logger.js', () => {
  const rec = (...args: unknown[]) => { logged.push(args) }
  const l: any = { info: rec, warn: rec, error: rec, debug: rec, trace: rec, fatal: rec }
  l.child = () => l
  return { logger: l }
})

const { initDatabase, getDb, createDashboardUser } = await import('../db.js')
const { tryHandleAgentPackages, machineLabel } = await import('../web/routes/agent-packages.js')
const { makeRemote } = await import('../web/agent-package/remote.js')
import { TEST_ORIGIN, TEST_TOKEN, callRoute, makeFakeServer, stringsIn, type CallOut, type FakeServer } from './helpers/agent-package-fake-server.js'
import type { PackageDeps } from '../web/routes/agent-packages.js'
import type { RouteContext } from '../web/routes/types.js'

const CRED = join(STORE, 'agent-package-credential.json')
const LINK = '/api/agent-packages/link'
const POLL = '/api/agent-packages/link/poll'
const PUBLIC = '/api/agent-packages/public'
const SESSION: RouteContext['auth'] = { kind: 'session', user: 'owner' }
const REQ_ID = '11111111-2222-4333-8444-555555555555'
const REQ_ID2 = '66666666-7777-4888-9999-aaaaaaaaaaaa'
const DEVICE_ID = '9e8d7c6b-5a49-4382-a1b0-c9d8e7f6a5b4'
const SECRET = 'mdr_' + 'Ab3-_x7'.repeat(7).slice(0, 43)
const START_OK = { request_id: REQ_ID, poll_secret: SECRET, user_code: '7KQ2-M9XT', expires_in: 600, interval: 3 }
const APPROVED = { status: 'approved', token: TEST_TOKEN, device_token_id: DEVICE_ID, label: 'Home Mac', idle_expiry_days: 90 }
const ok = (body: unknown) => ({ status: 200, body: JSON.stringify(body) })

let fake: FakeServer
let deps: PackageDeps
let nowMs = 0
const outs: CallOut[] = []
const call = async (method: string, path: string, auth: RouteContext['auth'] = SESSION) => {
  const r = await callRoute((ctx) => tryHandleAgentPackages(ctx, deps), method, path, auth)
  expect(r.handled).toBe(true)
  outs.push(r.out)
  return r.out
}
const sent = (i: number) => JSON.parse(fake.requests[i]!.body!)
const start = async (answer: unknown = START_OK) => { fake.answer(ok(answer)); return call('POST', LINK) }
const poll = async (answer: unknown) => { nowMs += 3000; fake.answer(ok(answer)); return call('POST', POLL) }

beforeAll(() => {
  initDatabase(':memory:')
  getDb().exec('DELETE FROM dashboard_users')
  createDashboardUser('owner', 'x'.repeat(60))
})
beforeEach(() => {
  for (const f of readdirSync(STORE)) rmSync(join(STORE, f), { recursive: true, force: true })
  logged.length = 0
  outs.length = 0
  nowMs = Date.parse('2026-12-29T22:00:00.000Z')
  fake = makeFakeServer()
  deps = { keys: [], fetchImpl: fake.fetchImpl, now: () => new Date(nowMs), remote: makeRemote(TEST_ORIGIN) }
})
afterAll(() => { rmSync(tmpRoot, { recursive: true, force: true }) })

describe('who may ask', () => {
  it.each([['POST', LINK], ['DELETE', LINK], ['POST', POLL], ['GET', PUBLIC]])('%s %s: not the owner is refused before any request', async (method, path) => {
    for (const auth of [{ kind: 'token' }, { kind: 'token', tokenAgent: 'samu', agent: 'samu' }, { kind: 'device', scope: 'full', device: 'Bridge' }] as Array<RouteContext['auth']>) {
      const out = await call(method, path, auth)
      expect([out.status, out.body.code]).toEqual([403, 'owner_session_required'])
    }
    expect(fake.requests).toHaveLength(0)
  })

  it('other methods answer 405', async () => {
    expect((await call('GET', LINK)).status).toBe(405)
    expect((await call('GET', POLL)).status).toBe(405)
    expect((await call('POST', PUBLIC)).status).toBe(405)
  })
})

describe('the link approved in the browser', () => {
  it('start: a request with the machine name only; the page gets the code and the public id, never the secret', async () => {
    const out = await start()
    expect(out.body).toEqual({ status: 'pending', requestId: REQ_ID, userCode: '7KQ2-M9XT', expiresAt: '2026-12-29T22:10:00.000Z' })
    expect(fake.requests[0]!.url).toBe(`${TEST_ORIGIN}/functions/v1/device-link-request`)
    expect(fake.requests[0]!.headers.authorization).toBeUndefined()
    expect(Object.keys(sent(0))).toEqual(['label'])
    expect(sent(0).label.length).toBeGreaterThan(0)
    expect(sent(0).label.length).toBeLessThanOrEqual(60)
  })

  it('a second start while the code is valid gives the same code without a new request', async () => {
    const first = await start()
    nowMs += 60_000
    expect((await call('POST', LINK)).body).toEqual(first.body)
    expect(fake.requests).toHaveLength(1)
  })

  it('approved: the token goes into the credential file (0600) and nowhere else', async () => {
    await start()
    expect((await poll({ status: 'pending', interval: 3 })).body.status).toBe('pending')
    const out = await poll(APPROVED)
    expect(out.body).toMatchObject({ status: 'connected', view: { connected: true, label: 'Home Mac', deviceTokenId: DEVICE_ID } })
    expect(sent(2)).toEqual({ request_id: REQ_ID, poll_secret: SECRET })
    expect(JSON.parse(readFileSync(CRED, 'utf8'))).toMatchObject({ token: TEST_TOKEN, deviceTokenId: DEVICE_ID, label: 'Home Mac' })
    if (process.platform !== 'win32') expect(statSync(CRED).mode & 0o777).toBe(0o600)
    // connected: a new start is refused, and nothing is open to poll
    expect(await call('POST', LINK)).toMatchObject({ status: 409, body: { error: 'already_connected' } })
    expect((await call('POST', POLL)).body).toEqual({ status: 'none' })
  })

  it('neither the poll secret nor the token is in any response or log argument, whatever is answered', async () => {
    const answers: unknown[] = [
      { status: 'pending', poll_secret: SECRET }, { status: SECRET }, { status: 'approved', token: SECRET },
      { ...APPROVED, device_token_id: SECRET }, { status: 'denied', token: TEST_TOKEN }, APPROVED,
    ]
    for (const a of answers) {
      rmSync(CRED, { force: true })
      await call('DELETE', LINK)
      await start()
      await poll(a)
    }
    fake.fail(new TypeError(`fetch failed ${SECRET}`))
    rmSync(CRED, { force: true })
    await call('POST', LINK)
    const all = [...outs.flatMap((o) => [o.raw, ...o.headers]), ...logged.flatMap((a) => stringsIn(a))].join('\n')
    expect(all).not.toContain(SECRET.slice(4, 20))
    expect(all).not.toContain(TEST_TOKEN.slice(4, 20))
  })

  it('expired: the next start renews the same request with its own secret; one that is gone gives way to a new one', async () => {
    await start()
    expect((await poll({ status: 'expired' })).body).toEqual({ status: 'expired' })
    const renewed = await start({ ...START_OK, user_code: 'AAAA-2222' })
    expect(sent(2)).toEqual({ request_id: REQ_ID, poll_secret: SECRET })
    expect(renewed.body).toMatchObject({ requestId: REQ_ID, userCode: 'AAAA-2222' })

    await poll({ status: 'expired' })
    fake.answer((r) => (r.body!.includes('poll_secret') ? { status: 404, body: '{"error":"invalid_request"}' } : ok({ ...START_OK, request_id: REQ_ID2 })))
    expect((await call('POST', LINK)).body).toMatchObject({ status: 'pending', requestId: REQ_ID2 })
    expect(Object.keys(sent(5))).toEqual(['label'])
  })

  it('an approval in the last seconds is still collected: our clock passing the end does not drop the request', async () => {
    const first = await start()
    nowMs += 610_000
    expect((await call('POST', LINK)).body).toEqual(first.body)
    expect((await poll(APPROVED)).body.status).toBe('connected')
  })

  it('denied and cancelled requests are forgotten', async () => {
    await start()
    expect((await poll({ status: 'denied' })).body).toEqual({ status: 'denied' })
    expect((await call('POST', POLL)).body).toEqual({ status: 'none' })
    await start()
    expect((await call('DELETE', LINK)).body).toEqual({ status: 'none' })
    expect((await call('POST', POLL)).body).toEqual({ status: 'none' })
  })

  it('two open pages do not ask faster than the publishing side allows, nor start two requests', async () => {
    fake.answer(ok(START_OK))
    const both = await Promise.all([call('POST', LINK), call('POST', LINK)])
    expect(both[0]!.body).toEqual(both[1]!.body)
    expect(fake.requests).toHaveLength(1)
    nowMs += 3000
    fake.answer(ok({ status: 'pending' }))
    await Promise.all([call('POST', POLL), call('POST', POLL)])
    await call('POST', POLL)
    expect(fake.requests).toHaveLength(2)
  })

  it.each([
    [404, { error: 'not_found' }, 404, 'link_not_available'],
    [409, { error: 'token_limit' }, 409, 'token_limit'],
    [500, { error: 'x' }, 502, 'link_failed'],
  ])('start answered %s: %o', async (status, body, outStatus, error) => {
    fake.answer({ status, body: JSON.stringify(body) })
    expect(await call('POST', LINK)).toMatchObject({ status: outStatus, body: { error } })
  })

  it('a lost poll keeps the request; the next one connects', async () => {
    await start()
    nowMs += 3000
    fake.fail(new TypeError('fetch failed'))
    expect((await call('POST', POLL)).body.error).toBe('link_failed')
    expect((await poll(APPROVED)).body.status).toBe('connected')
  })

  it.each([
    ['an id that is not a uuid', { request_id: '../x' }], ['a secret of another shape', { poll_secret: 'mdt_x' }],
    ['markup as the code', { user_code: '<b>1</b>' }], ['no end', { expires_in: null }], ['an interval of zero', { interval: 0 }],
  ])('a malformed start answer is refused: %s', async (_n, bad) => {
    expect(await start({ ...START_OK, ...bad })).toMatchObject({ status: 502, body: { error: 'link_failed' } })
    expect((await call('POST', POLL)).body).toEqual({ status: 'none' })
  })

  it('a label that repeats the token or the poll secret is masked in the file, in the answer and in the credential view', async () => {
    await start()
    const out = await poll({ ...APPROVED, label: `Mac ${TEST_TOKEN} ${SECRET}` })
    expect(out.body.view.label).toBe('Mac *** ***')
    expect(JSON.parse(readFileSync(CRED, 'utf8')).label).toBe('Mac *** ***')
    const view = await call('GET', '/api/agent-packages/credential')
    expect(view.body.label).toBe('Mac *** ***')
    expect(view.raw).not.toContain(TEST_TOKEN)
  })

  it('a file from an earlier version with the token in its label: masked in the credential view', async () => {
    writeFileSync(CRED, JSON.stringify({ schema: 1, token: TEST_TOKEN, deviceTokenId: DEVICE_ID, label: `Mac ${TEST_TOKEN}`, connectedAt: '2026-12-01T08:00:00.000Z' }), { mode: 0o600 })
    const view = await call('GET', '/api/agent-packages/credential')
    expect(view.body).toMatchObject({ connected: true, label: 'Mac ***' })
    expect(view.raw).not.toContain(TEST_TOKEN)
  })

  /** A poll whose answer is an approval, and what happens while that answer is on its way. */
  const approvedWhile = async (meanwhile: () => unknown) => {
    await start()
    nowMs += 3000
    const late: PackageDeps = {
      ...deps,
      fetchImpl: (async (...a: Parameters<typeof fetch>) => {
        fake.answer(ok(APPROVED))
        const res = await fake.fetchImpl(...a)
        await meanwhile()
        return res
      }) as typeof fetch,
    }
    return (await callRoute((ctx) => tryHandleAgentPackages(ctx, late), 'POST', POLL, SESSION)).out
  }
  const OTHER = { schema: 1, token: TEST_TOKEN.slice(0, -4) + 'zzzz', deviceTokenId: REQ_ID2, label: 'Other', connectedAt: '2026-12-29T22:00:01.000Z' }
  const connectOther = () => writeFileSync(CRED, JSON.stringify(OTHER), { mode: 0o600 })

  it('a late approval does not replace an account connected in the meantime', async () => {
    const out = await approvedWhile(connectOther)
    expect(out.body).toMatchObject({ status: 'connected', view: { label: 'Other', deviceTokenId: REQ_ID2 } })
    expect(JSON.parse(readFileSync(CRED, 'utf8'))).toEqual(OTHER)
    expect(JSON.stringify(logged)).toContain(DEVICE_ID) // the token to revoke is named
    expect(JSON.stringify(logged)).not.toContain(TEST_TOKEN)
    expect((await call('POST', POLL)).body).toEqual({ status: 'none' })
  })

  it('an approval that arrives after the cancel is not stored', async () => {
    const out = await approvedWhile(() => call('DELETE', LINK))
    expect(out.body).toEqual({ status: 'none' })
    expect(existsSync(CRED)).toBe(false)
    expect(JSON.stringify(logged)).toContain(DEVICE_ID)
  })

  it('once an account is connected, the open request is not asked about any more', async () => {
    await start()
    connectOther()
    nowMs += 3000
    expect((await call('POST', POLL)).body).toMatchObject({ status: 'connected', view: { label: 'Other' } })
    expect(fake.requests).toHaveLength(1)
  })

  it('"pending" without an end is over two minutes after the code is, and the next start renews it', async () => {
    await start()
    nowMs = Date.parse('2026-12-29T22:11:55.000Z')
    expect((await poll({ status: 'pending' })).body.status).toBe('pending')
    expect((await poll({ status: 'pending' })).body).toEqual({ status: 'expired' })
    expect((await start({ ...START_OK, user_code: 'AAAA-2222' })).body).toMatchObject({ status: 'pending', userCode: 'AAAA-2222' })
  })

  it('an approval without a usable token stores nothing', async () => {
    await start()
    expect((await poll({ ...APPROVED, token: 'nope' })).body.error).toBe('link_failed')
    expect(existsSync(CRED)).toBe(false)
  })
})

describe('the public list', () => {
  const P = { slug: 'meeting-memo', name: { hu: 'Meeting-memó', en: 'Meeting Notes' }, summary: { hu: 'Rövid.', en: 'Short.' }, image: null }
  const list = async (packages: unknown) => { fake.answer(ok({ packages })); return call('GET', PUBLIC) }

  it('needs no credential, sends none, and passes on the known fields only', async () => {
    writeFileSync(CRED, JSON.stringify({ schema: 1, token: TEST_TOKEN, deviceTokenId: DEVICE_ID, label: 'x', connectedAt: '2026-11-01T08:00:00.000Z' }), { mode: 0o600 })
    const out = await list([{ ...P, secret_field: 'x' }])
    expect(out.body).toEqual({ packages: [P] })
    expect(fake.requests[0]!.url).toBe(`${TEST_ORIGIN}/functions/v1/agent-packages-public`)
    expect(fake.requests[0]!.headers.authorization).toBeUndefined()
  })

  it('an entry with a bad slug or a missing language is left out, the rest stays', async () => {
    const out = await list([{ ...P, slug: '../x' }, { ...P, name: { hu: 'x' } }, { ...P, summary: { hu: 'x', en: 7 } }, null, P])
    expect(out.body.packages.map((p: { slug: string }) => p.slug)).toEqual(['meeting-memo'])
  })

  const Q = '/functions/v1/agent-package-avatar?slug=meeting-memo&exp=1&sig=ab'
  it.each([
    [Q, TEST_ORIGIN + Q], [`https://elsewhere.test${Q}`, null], [`//elsewhere.test${Q}`, null], ['/functions/v1/other?slug=a&exp=1&sig=b', null],
    [`${Q}&next=x`, null], [`${Q}#x`, null], ['/functions/v1/agent-package-avatar?/../../x', null], ['javascript:alert(1)', null], [7, null],
  ])('the picture %s -> %s', async (image, want) => {
    expect((await list([{ ...P, image }])).body.packages[0].image).toBe(want)
  })

  it('an answer that is not a list is refused', async () => {
    expect((await list('x')).status).toBe(502)
  })
})

describe('machineLabel', () => {
  it.each([
    ['Szabolcs-MacBook-Pro.local', 'Szabolcs-MacBook-Pro'], ['srv2127946', 'srv2127946'], ['3f2b8c1e5a4d', 'Marveen'], ['', 'Marveen'],
    ['<b>x</b>', 'bxb'], ['a'.repeat(90), 'a'.repeat(60)],
  ])('%s -> %s', (host, label) => { expect(machineLabel(host)).toBe(label) })
})
