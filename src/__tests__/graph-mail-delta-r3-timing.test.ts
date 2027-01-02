// R3 timing regressions: the real CLI, state and client on real temporary 0700 directories with synthetic identity and
// page JSON. Only the performance.now clock is replaced by a deterministic one, and only node:crypto randomUUID is
// wrapped as a pass-through that moves that clock for a single armed call; both are restored after every test.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { performance } from 'node:perf_hooks'
import { join } from 'node:path'
import { fetchMailDeltaRound, type MailDeltaPage, type MailDeltaTransport } from '../graph-mail-delta-client.js'
import { runGraphMailDeltaCli, type GraphMailDeltaServices } from '../graph-mail-delta-cli.js'
import { ackMailDelta, checkMailDelta } from '../graph-mail-delta-state.js'

const timing = vi.hoisted(() => ({ now: 0, advanceOnNextUuid: 0 }))
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>()
  const { randomUUID } = actual
  return {
    ...actual,
    // Pass-through: only the one armed call, the next one, moves the clock; the result is the real one regardless.
    randomUUID: (options?: { disableEntropyCache?: boolean }) => { timing.now += timing.advanceOnNextUuid; timing.advanceOnNextUuid = 0; return randomUUID(options) }
  }
})

const UNAVAILABLE = 'MAIL_DELTA_UNAVAILABLE'
const IDENTITY = { tenantId: 'tenant', clientId: 'client', mailbox: 'user', folder: 'inbox' }
const BASE = 'https://graph.microsoft.com/v1.0/users/user/mailFolders/inbox/messages/delta'
const INITIAL = '/users/user/mailFolders/inbox/messages/delta?changeType=created&$select=id,receivedDateTime&$top=200'
const ITEM = { id: 'synthetic-1', receivedDateTime: '2026-01-01T00:00:00Z' }
const NEXT_ITEM = { id: 'synthetic-2', receivedDateTime: '2026-01-02T00:00:00Z' }
const final = (items: object[], token: string) => ({ value: items, '@odata.deltaLink': `${BASE}?$deltatoken=${token}` })
const page = (body: unknown): MailDeltaPage => ({ status: 200, body, bytes: Buffer.byteLength(JSON.stringify(body)) })
const EXPIRED: MailDeltaPage = { status: 410, body: null, bytes: 0 }
const REJECTED = { code: 1, stdout: '', stderr: UNAVAILABLE }
const ACCEPTED = { code: 0, stdout: expect.stringMatching(/^MAIL_DELTA_PENDING batch=[0-9a-f-]{36} kind=bootstrap count=1\nACTION: /), stderr: '' }
const created: string[] = []
const temp = (): string => { const path = mkdtempSync(join(realpathSync(tmpdir()), 'mail-delta-r3-')); created.push(path); chmodSync(path, 0o700); return path }
// The deterministic clock: performance.now() reports exactly what a test moved it to, never real time.
const clock = (): void => { timing.now = 0; vi.spyOn(performance, 'now').mockImplementation(() => timing.now) }
afterEach(() => {
  vi.restoreAllMocks()
  timing.now = 0
  timing.advanceOnNextUuid = 0
  for (const path of created.splice(0)) rmSync(path, { recursive: true, force: true })
})

// A fake Graph wrapper around a real Response over a real stream: the COMPLETE page is enqueued and the stream closed
// inside start(), so every read is already fulfilled; the independently owned request signal aborts exactly three nested
// microtasks after the read was started, which is after the closing "done" has won its race but before it is accepted.
const serving = (abort: boolean): { deps: GraphMailDeltaServices; body: ReadableStream<Uint8Array> } => {
  const bytes = new TextEncoder().encode(JSON.stringify(final([ITEM], 'opaque')))
  const response = new Response(new ReadableStream<Uint8Array>({ start: (controller) => { controller.enqueue(bytes); controller.close() } }))
  const independentRequest = new AbortController()
  const graphFetch: GraphMailDeltaServices['graphFetch'] = async (_path, init) => {
    const pending = init.consumeResponse(response, independentRequest.signal)
    queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => { if (abort) independentRequest.abort() })))
    return pending
  }
  return { body: response.body!, deps: { loadCredentials: vi.fn().mockReturnValue(IDENTITY), graphFetch: vi.fn(graphFetch) } }
}

describe('readBoundedPage against an abort landing after the closing read won its race', () => {
  it('an intact request signal yields the page: bootstrap, code 0 and a state write', async () => {
    const stateDir = temp()
    const { deps, body } = serving(false)
    expect(await runGraphMailDeltaCli(['check', '--state-dir', stateDir], deps)).toEqual(ACCEPTED)
    expect(deps.graphFetch).toHaveBeenCalledTimes(1)
    expect(body.locked).toBe(false)
    expect(readdirSync(stateDir)).toEqual(['state.json'])
  })

  it('the exact late abort yields code 1, the fixed error and no state write', async () => {
    const stateDir = temp()
    const { deps, body } = serving(true)
    expect(await runGraphMailDeltaCli(['check', '--state-dir', stateDir], deps)).toEqual(REJECTED)
    expect(deps.graphFetch).toHaveBeenCalledTimes(1)
    expect(body.locked).toBe(false)
    expect(readdirSync(stateDir)).toEqual([])
  })
})

describe('round deadline against work the round timer never sees', () => {
  it('a valid completed page that settles after its budget was spent synchronously is refused unread', async () => {
    clock()
    let read = 0
    const late = Object.defineProperty(page(final([ITEM], 'end')), 'status', { enumerable: true, get: () => { read += 1; return 200 } })
    const transport = vi.fn<MailDeltaTransport>(async () => { timing.now += 30; return late })
    await expect(fetchMailDeltaRound(IDENTITY, null, transport, { timeoutMs: 1 })).rejects.toThrow(UNAVAILABLE)
    expect(read).toBe(0) // Nothing of a late page is looked at, whatever it would have said: a late 410 is not an expiry.
  })

  it('a completed page whose body validation outlasts its budget is refused before the round is accepted', async () => {
    clock()
    const late = Object.defineProperty(page(final([ITEM], 'end')), 'body', { enumerable: true, get: () => { timing.now += 30; return final([ITEM], 'end') } })
    await expect(fetchMailDeltaRound(IDENTITY, null, async () => late, { timeoutMs: 1 })).rejects.toThrow(UNAVAILABLE)
  })

  it('a valid completed page that settles within its budget is returned', async () => {
    clock()
    const transport = vi.fn<MailDeltaTransport>(async () => { timing.now += 1; return page(final([ITEM], 'end')) })
    expect(await fetchMailDeltaRound(IDENTITY, null, transport, { timeoutMs: 30 })).toEqual({ entries: [{ id: ITEM.id, kind: 'candidate' }], deltaLink: `${BASE}?$deltatoken=end` })
  })
})

describe('complete-check deadline', () => {
  // A real 0700 directory holding a bootstrap pending, acknowledged with its exact batch id: a committed cursor, nothing pending.
  const committed = async (): Promise<{ stateDir: string; state: Buffer }> => {
    const stateDir = temp()
    const options = { stateDir, identity: IDENTITY, transport: async () => page(final([ITEM], 'opaque')) }
    const first = await checkMailDelta(options)
    if (first.action !== 'wake') throw new Error('missing batch')
    await ackMailDelta(options, first.batchId)
    return { stateDir, state: readFileSync(join(stateDir, 'state.json')) }
  }

  it('a round reduced after the budget is not saved: exact prior state bytes, only state.json, no lock or temp', async () => {
    const { stateDir, state } = await committed()
    const transport = vi.fn<MailDeltaTransport>(async () => page(final([NEXT_ITEM], 'next')))
    clock()
    timing.advanceOnNextUuid = 1000 // Armed for the single randomUUID call made while reducing the new pending.
    await expect(checkMailDelta({ stateDir, identity: IDENTITY, transport, limits: { timeoutMs: 100 } })).rejects.toThrow(UNAVAILABLE)
    expect(transport).toHaveBeenCalledTimes(1)
    expect(readFileSync(join(stateDir, 'state.json'))).toEqual(state)
    expect(readdirSync(stateDir)).toEqual(['state.json'])
  })

  it('a cursor-expiry resync that fits a sufficient budget is still saved', async () => {
    const { stateDir } = await committed()
    const transport = vi.fn<MailDeltaTransport>()
      .mockImplementationOnce(async () => { timing.now += 30; return EXPIRED })
      .mockImplementationOnce(async () => { timing.now += 30; return page(final([NEXT_ITEM], 'fresh')) })
    clock()
    expect(await checkMailDelta({ stateDir, identity: IDENTITY, transport, limits: { timeoutMs: 1000 } })).toMatchObject({ action: 'wake', kind: 'resync', count: 1 })
    expect(transport.mock.calls.map(([path]) => path)).toEqual(['/users/user/mailFolders/inbox/messages/delta?$deltatoken=opaque', INITIAL])
    expect(readdirSync(stateDir)).toEqual(['state.json'])
  })

  // Runs last: a leaked clock spy would still report the frozen 0, and a still-armed uuid hook would have
  // failed the resync above.
  it('leaves the real clock and the real randomUUID behind once a test is over', () => {
    expect(performance.now()).toBeGreaterThan(0)
    expect(Object.hasOwn(performance, 'now')).toBe(false)
  })
})
