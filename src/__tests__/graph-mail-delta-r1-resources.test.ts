// R1: one resource budget covers a resumed round and its cursor-expiry fallback, and only a genuine, frozen
// budget created for exactly these limits may be handed to a round. Real state, client, pages and 0700 directory only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ackMailDelta, checkMailDelta, pendingMailDelta } from '../graph-mail-delta-state.js'
import { createMailDeltaResourceBudget, fetchMailDeltaRound } from '../graph-mail-delta-client.js'
import type { MailDeltaLimits, MailDeltaPage, MailDeltaRound, MailDeltaTransport } from '../graph-mail-delta-client.js'

const identity = { tenantId: 'tenant', clientId: 'client', mailbox: 'user', folder: 'inbox' }
const CANONICAL = 'https://graph.microsoft.com/v1.0/users/user/mailFolders/inbox/messages/delta'
const OLD = `${CANONICAL}?$deltatoken=opaque`, NEXT = `${CANONICAL}?$skiptoken=opaque`, FRESH = `${CANONICAL}?$deltatoken=opaque-resync`
// The request a validated link becomes: its raw path without /v1.0 plus its raw query.
const request = (link: string): string => link.slice('https://graph.microsoft.com/v1.0'.length)
const CACHED = request(OLD), FOLLOW_UP = request(NEXT), FROM_SCRATCH = request(`${CANONICAL}?changeType=created&$select=id,receivedDateTime&$top=200`)
const ok = (body: unknown): MailDeltaPage => ({ status: 200, body, bytes: Buffer.byteLength(JSON.stringify(body)) })
const item = (id: string) => ({ id, receivedDateTime: '2026-01-01T00:00:00Z' })
const FIRST = ok({ value: [item('one')], '@odata.nextLink': NEXT }), SNAPSHOT = ok({ value: [item('two')], '@odata.deltaLink': FRESH })
const EXPIRED: MailDeltaPage = { status: 410, body: null, bytes: 0 }
const UNAVAILABLE = /^MAIL_DELTA_UNAVAILABLE$/
const ROUND: MailDeltaRound = { entries: [{ id: 'one', kind: 'candidate' }, { id: 'two', kind: 'candidate' }], deltaLink: FRESH }
// Delivers each scripted page by request path whatever allowance was offered, so only the round's own
// accounting can decide that a page is too much. The mock is used for counting and delivery only.
const scripted = (pages: Record<string, MailDeltaPage>) => vi.fn<MailDeltaTransport>(async (path) => {
  const page = Object.hasOwn(pages, path) ? pages[path] : undefined
  if (page === undefined) throw new Error(`unsolicited request: ${path}`)
  return page
})
const requests = (transport: ReturnType<typeof scripted>): string[] => transport.mock.calls.map(([path]) => path)
const allowances = (transport: ReturnType<typeof scripted>): number[] => transport.mock.calls.map(([, options]) => options.maxBytes)
// The committed cursor expired after one candidate; the fallback snapshot holds one other candidate.
const EXPIRY = (): ReturnType<typeof scripted> => scripted({ [CACHED]: FIRST, [FOLLOW_UP]: EXPIRED, [FROM_SCRATCH]: SNAPSHOT })

describe('resuming from an acknowledged bootstrap', () => {
  let stateDir: string
  const saved = (): Buffer => readFileSync(join(stateDir, 'state.json'))
  // Exact bytes and the lone file: no lock or temporary record outlived the rejected call.
  const untouched = (before: Buffer): void => { expect(saved().equals(before)).toBe(true); expect(readdirSync(stateDir)).toEqual(['state.json']) }
  beforeEach(async () => {
    stateDir = mkdtempSync(join(realpathSync(tmpdir()), 'mail-delta-r1-')); expect(statSync(stateDir).mode & 0o777).toBe(0o700)
    // An empty bootstrap acknowledged with its exact batch id leaves one committed cursor, nothing pending.
    const options = { stateDir, identity, transport: scripted({ [FROM_SCRATCH]: ok({ value: [], '@odata.deltaLink': OLD }) }) }
    const bootstrap = await checkMailDelta(options)
    if (bootstrap.action !== 'wake') throw new Error('missing bootstrap batch')
    await ackMailDelta(options, bootstrap.batchId)
    expect(await pendingMailDelta(options)).toBeNull()
  })
  afterEach(() => { rmSync(stateDir, { recursive: true, force: true }) })
  it('spends its only page on the expired cursor and refuses instead of resuming', async () => {
    const transport = scripted({ [CACHED]: EXPIRED, [FROM_SCRATCH]: ok({ value: [], '@odata.deltaLink': FRESH }) }), before = saved()
    await expect(checkMailDelta({ stateDir, identity, transport, limits: { maxPages: 1 } })).rejects.toThrow(UNAVAILABLE)
    expect(requests(transport)).toEqual([CACHED]); untouched(before)
  })
  it('counts the item read before the expiry against the fallback snapshot', async () => {
    const transport = EXPIRY(), before = saved()
    await expect(checkMailDelta({ stateDir, identity, transport, limits: { maxItems: 1 } })).rejects.toThrow(UNAVAILABLE)
    expect(requests(transport)).toEqual([CACHED, FOLLOW_UP, FROM_SCRATCH]); untouched(before)
  })
  it('carries the bytes already read into the fallback instead of resetting the allowance', async () => {
    const transport = EXPIRY(), before = saved(), maxBytes = Math.max(FIRST.bytes, SNAPSHOT.bytes) + 5
    await expect(checkMailDelta({ stateDir, identity, transport, limits: { maxBytes } })).rejects.toThrow(UNAVAILABLE)
    expect(requests(transport)).toEqual([CACHED, FOLLOW_UP, FROM_SCRATCH])
    expect(allowances(transport)).toEqual([maxBytes, maxBytes - FIRST.bytes, maxBytes - FIRST.bytes]); untouched(before)
  })
  it('resumes inside one combined budget and commits the new cursor only on the exact ack', async () => {
    const transport = EXPIRY(), options = { stateDir, identity, transport }
    const limits = { maxPages: 3, maxItems: 2, maxBytes: FIRST.bytes + SNAPSHOT.bytes }
    const resync = await checkMailDelta({ ...options, limits })
    expect(resync).toEqual({ action: 'wake', batchId: expect.any(String), kind: 'resync', count: 1 })
    expect(requests(transport)).toEqual([CACHED, FOLLOW_UP, FROM_SCRATCH])
    if (resync.action !== 'wake') throw new Error('missing resync batch')
    // The old cursor stays committed while the batch is pending; asking again costs no request.
    const settled = saved(), stored = JSON.parse(settled.toString('utf8'))
    expect(stored.committed.cursor).toBe(OLD); expect(stored.pending.candidateCursor).toBe(FRESH)
    const pending = { batchId: resync.batchId, kind: 'resync', count: 1 }
    expect(await pendingMailDelta(options)).toEqual(pending); expect(await pendingMailDelta(options)).toEqual(pending)
    expect(await checkMailDelta(options)).toEqual(resync); expect(transport).toHaveBeenCalledTimes(3)
    // Neither a foreign batch id nor the repeated reads above moved a byte.
    await expect(ackMailDelta(options, '00000000-0000-4000-8000-000000000000')).rejects.toThrow(/^MAIL_DELTA_ACK_MISMATCH$/)
    untouched(settled)
    await ackMailDelta(options, resync.batchId)
    expect(await pendingMailDelta(options)).toBeNull(); expect(readdirSync(stateDir)).toEqual(['state.json'])
    // Only now is the resync cursor committed: the next round resumes from it and skips.
    const next = scripted({ [request(FRESH)]: ok({ value: [], '@odata.deltaLink': FRESH }) })
    expect(await checkMailDelta({ ...options, transport: next, limits: { maxPages: 1 } })).toEqual({ action: 'skip' })
    expect(requests(next)).toEqual([request(FRESH)])
  })
  it.each([
    ['null', null], ['an array', []], ['a string', 'maxPages=2'], ['an explicitly undefined field', { maxPages: undefined }]
  ] as ReadonlyArray<[string, unknown]>)('refuses limits given as %s before any request and preserves the saved state', async (_case, limits) => {
    const transport = scripted({ [CACHED]: ok({ value: [], '@odata.deltaLink': FRESH }) }), before = saved()
    await expect(checkMailDelta({ stateDir, identity, transport, limits: limits as Partial<MailDeltaLimits> })).rejects.toThrow(UNAVAILABLE)
    expect(transport).not.toHaveBeenCalled(); untouched(before)
    // The committed bootstrap cursor survived: a valid check resumes from it and skips.
    expect(await checkMailDelta({ stateDir, identity, transport, limits: { maxPages: 1 } })).toEqual({ action: 'skip' })
    expect(requests(transport)).toEqual([CACHED])
  })
})

describe('direct fetchMailDeltaRound', () => {
  it('still runs a legacy four-argument round and still reports the expired cursor', async () => {
    const limits = { maxPages: 2, maxItems: 2, maxBytes: FIRST.bytes + SNAPSHOT.bytes }
    const transport = scripted({ [CACHED]: FIRST, [FOLLOW_UP]: SNAPSHOT }), expired = scripted({ [CACHED]: EXPIRED })
    await expect(fetchMailDeltaRound(identity, OLD, transport, limits)).resolves.toEqual(ROUND)
    expect(requests(transport)).toEqual([CACHED, FOLLOW_UP])
    await expect(fetchMailDeltaRound(identity, OLD, expired, limits)).rejects.toThrow(/^MAIL_DELTA_CURSOR_EXPIRED$/)
    expect(requests(expired)).toEqual([CACHED])
  })
  it('rejects a forged fifth argument before reaching the transport', async () => {
    const transport = scripted({ [CACHED]: FIRST, [FOLLOW_UP]: SNAPSHOT })
    // Looks exactly like a genuine token, was never registered, or is a copy of a genuine one.
    const forgeries = [Object.freeze({}), Object.create(null), { ...createMailDeltaResourceBudget() }]
    for (const token of forgeries) await expect(fetchMailDeltaRound(identity, OLD, transport, undefined, token)).rejects.toThrow(UNAVAILABLE)
    expect(transport).not.toHaveBeenCalled()
  })
  it('lets a genuine token differ only in timeoutMs, keeps its counts cumulative and stays frozen', async () => {
    // Two pages per round: identical limits fit twice; what is left grants a single further page.
    const limits = { maxPages: 5, maxItems: 5, maxBytes: 3 * FIRST.bytes + 2 * SNAPSHOT.bytes, timeoutMs: 1000 }
    const token = createMailDeltaResourceBudget(limits), transport = scripted({ [CACHED]: FIRST, [FOLLOW_UP]: SNAPSHOT })
    expect(Object.isFrozen(token)).toBe(true)
    for (const changed of [{ maxPages: 4 }, { maxItems: 4 }, { maxBytes: limits.maxBytes + 1 }]) {
      await expect(fetchMailDeltaRound(identity, OLD, transport, { ...limits, ...changed }, token)).rejects.toThrow(UNAVAILABLE)
    }
    expect(transport).not.toHaveBeenCalled() // Every changed resource limit was refused before any request.
    await expect(fetchMailDeltaRound(identity, OLD, transport, limits, token)).resolves.toEqual(ROUND)
    await expect(fetchMailDeltaRound(identity, OLD, transport, { ...limits, timeoutMs: 999 }, token)).resolves.toEqual(ROUND)
    // Only the timeout differs, so the round starts, but the four pages already drained are still spent.
    await expect(fetchMailDeltaRound(identity, OLD, transport, { ...limits, timeoutMs: 998 }, token)).rejects.toThrow(UNAVAILABLE)
    expect(requests(transport)).toEqual([CACHED, FOLLOW_UP, CACHED, FOLLOW_UP, CACHED])
    await expect(fetchMailDeltaRound(identity, OLD, transport, { ...limits, timeoutMs: 997 }, token)).rejects.toThrow(UNAVAILABLE)
    expect(transport).toHaveBeenCalledTimes(5)
  })
})
