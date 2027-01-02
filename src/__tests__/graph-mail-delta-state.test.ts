// Synthetic tests for the durable mail-delta state module. The real state module and the real bounded
// client run unchanged: only the Graph transport and a few exact filesystem calls are injected. No
// credentials, network, schedules, packages, dependencies or environment overrides are involved.
import { afterEach, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import { ackMailDelta, checkMailDelta, pendingMailDelta } from '../graph-mail-delta-state.js'
import type { MailDeltaCheckOptions, MailDeltaCheckResult } from '../graph-mail-delta-state.js'
import type { MailDeltaFetchOptions, MailDeltaPage, MailDeltaTransport } from '../graph-mail-delta-client.js'

// Disabled by default, restored after every test, and delegating to the real call unless raised. Nothing else about the
// filesystem is mocked: three calls are merely observed, so a test can follow the descriptor of a lock through the module.
const fault = vi.hoisted(() => ({ rename: false, directoryFsync: false, lockStat: false, lock: undefined as number | undefined, closed: [] as number[] }))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      const fd = actual.openSync(...args)
      if (String(args[0]).endsWith(`${sep}state.lock`)) fault.lock = fd // The descriptor the module just created its lock with.
      return fd
    },
    fstatSync: (...args: Parameters<typeof actual.fstatSync>) => {
      if (fault.lockStat && args[0] === fault.lock) throw new Error(`${SECRET} lock fstat`)
      return actual.fstatSync(...args)
    },
    closeSync: (...args: Parameters<typeof actual.closeSync>) => { fault.closed.push(args[0]); return actual.closeSync(...args) },
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (fault.rename) throw new Error(`${SECRET} rename`)
      return actual.renameSync(...args)
    },
    fsyncSync: (fd: number) => {
      // save() fsyncs the temporary file before the rename and the directory after it.
      if (fault.directoryFsync && actual.fstatSync(fd).isDirectory()) throw new Error(`${SECRET} directory fsync`)
      return actual.fsyncSync(fd)
    },
  }
})

const UNAVAILABLE = 'MAIL_DELTA_UNAVAILABLE'
const MISMATCH = 'MAIL_DELTA_ACK_MISMATCH'
const SECRET = 'SYNTHETIC-SECRET'
const BATCH_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const STRANGER_BATCH = '00000000-0000-4000-8000-000000000000'
const IDENTITY = { tenantId: 'tenant', clientId: 'client', mailbox: 'user', folder: 'inbox' }
// Canonical Graph v1.0 delta links of the synthetic mailbox, each with an opaque token.
const PATH = '/users/user/mailFolders/inbox/messages/delta'
const BASE = `https://graph.microsoft.com/v1.0${PATH}`
const FIRST = `${PATH}?changeType=created&$select=id,receivedDateTime&$top=200`
const delta = (token: string): string => `${BASE}?$deltatoken=${token}`
const request = (token: string): string => `${PATH}?$deltatoken=${token}`
type Json = ReturnType<typeof JSON.parse>
interface Stored { version: number; identityHash: string; committed: { cursor: string; knownIds: string[] } | null; pending: Record<string, unknown> | null }

// Mailbox items and the raw Graph page objects that the client's transport contract delivers.
const item = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ id, receivedDateTime: '2026-01-02T03:04:05Z', ...extra })
const removed = (id: string): Record<string, unknown> => ({ id, '@removed': { reason: 'deleted' } })
const read = (id: string): Record<string, unknown> => ({ id, isRead: true })
const page = (body: unknown, status = 200): MailDeltaPage => ({ status, body, bytes: status === 200 ? Buffer.byteLength(JSON.stringify(body)) : 0 })
const last = (token: string, value: unknown[] = []): MailDeltaPage => page({ value, '@odata.deltaLink': delta(token) })
const next = page({ value: [item('C')], '@odata.nextLink': `${BASE}?$skiptoken=s1` })
const expired = (): MailDeltaPage => page(null, 410)
const failing = (): MailDeltaPage => page(null, 503)
const scripted = (...pages: MailDeltaPage[]): Mock<MailDeltaTransport> => pages.reduce((mock, entry) => mock.mockResolvedValueOnce(entry), vi.fn<MailDeltaTransport>())
const paths = (transport: Mock<MailDeltaTransport>): string[] => transport.mock.calls.map((call) => call[0])

// Every test works inside a fresh private 0700 directory that is removed afterwards. The temporary directory is taken
// by its canonical path: macOS reports it through a symlink, which the state module rightly refuses as an ancestor.
const directories: string[] = []
const sandbox = (): string => { const directory = mkdtempSync(join(realpathSync(tmpdir()), 'mail-delta-state-')); directories.push(directory); return directory }
const stateFile = (directory: string): string => join(directory, 'state.json')
const bytes = (directory: string): Buffer => readFileSync(stateFile(directory))
const stored = (directory: string): Stored => JSON.parse(bytes(directory).toString('utf8')) as Stored
const committed = (directory: string): Stored['committed'] => stored(directory).committed
const entries = (directory: string): string[] => readdirSync(directory).sort()
const mode = (path: string): number => lstatSync(path).mode & 0o7777
const state = (directory: string, transport: MailDeltaTransport): MailDeltaCheckOptions => ({ stateDir: directory, identity: IDENTITY, transport })
const batch = (result: MailDeltaCheckResult): string => {
  if (result.action !== 'wake') throw new Error('expected a pending batch')
  return result.batchId
}
// One check through the public API, acknowledging any batch it reports.
const settle = async (options: MailDeltaCheckOptions): Promise<MailDeltaCheckResult> => {
  const result = await checkMailDelta(options)
  if (result.action === 'wake') await ackMailDelta(options, result.batchId)
  return result
}
// The only failures the module may surface: a fresh plain Error holding exactly the fixed code.
const failure = async (run: () => Promise<unknown>, code: string, label?: string): Promise<void> => {
  const error: unknown = await run().then(() => undefined, (reason: unknown) => reason)
  expect(error, label).toBeInstanceOf(Error)
  expect(String(error), label).toBe(`Error: ${code}`)
  expect(Object.keys(error as object), label).toStrictEqual([])
  expect([(error as { cause?: unknown }).cause, `${(error as Error).stack}`], label).toEqual([undefined, expect.not.stringContaining(SECRET)])
}
// The state file still holds exactly `saved`, and the directory nothing but it: no temporary file or lock left behind.
const untouched = (directory: string, saved: Buffer, label?: string): void => {
  expect([bytes(directory).equals(saved), entries(directory)], label).toEqual([true, ['state.json']])
}
afterEach(() => {
  fault.rename = false
  fault.directoryFsync = false
  fault.lockStat = false
  fault.lock = undefined
  fault.closed = []
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

it('bootstraps an empty feed into one pending batch that repeats byte for byte, without another request, until its exact acknowledgement', async () => {
  const directory = sandbox()
  const transport = scripted(last('t1'))
  const options = state(directory, transport)
  const first = await checkMailDelta(options)
  expect(first).toEqual({ action: 'wake', batchId: expect.stringMatching(BATCH_V4), kind: 'bootstrap', count: 0 })
  expect([paths(transport), mode(directory), mode(stateFile(directory))]).toEqual([[FIRST], 0o700, 0o600])
  const saved = bytes(directory)
  expect(await checkMailDelta(options)).toEqual(first)
  expect(await pendingMailDelta(options)).toEqual({ batchId: batch(first), kind: 'bootstrap', count: 0 })
  await failure(() => ackMailDelta(options, STRANGER_BATCH), MISMATCH)
  await failure(() => ackMailDelta(options, 'not-a-batch'), MISMATCH)
  expect(transport).toHaveBeenCalledTimes(1)
  untouched(directory, saved)
  await ackMailDelta(options, batch(first))
  expect([stored(directory), await pendingMailDelta(options), entries(directory)]).toEqual([{ version: 1, identityHash: expect.any(String), committed: { cursor: delta('t1'), knownIds: [] }, pending: null }, null, ['state.json']])
  await failure(() => ackMailDelta(options, batch(first)), MISMATCH) // a replayed acknowledgement is stale too
})

it('refuses the acknowledgement of an older batch while a newer batch is pending, and lets pending win over any fetch', async () => {
  const directory = sandbox()
  const options = state(directory, scripted(last('t1', [item('A')]), last('t2', [item('B')])))
  const older = batch(await settle(options))
  const newer = await checkMailDelta(options)
  expect(newer).toMatchObject({ action: 'wake', kind: 'mail', count: 1 })
  const saved = bytes(directory)
  const broken = vi.fn<MailDeltaTransport>().mockRejectedValue(new Error(`${SECRET} offline`))
  await failure(() => ackMailDelta(options, older), MISMATCH)
  expect(await checkMailDelta(state(directory, broken))).toEqual(newer)
  expect(await pendingMailDelta(options)).toEqual({ batchId: batch(newer), kind: 'mail', count: 1 })
  expect([vi.mocked(options.transport).mock.calls.length, broken.mock.calls.length]).toEqual([2, 0])
  untouched(directory, saved)
  await ackMailDelta(options, batch(newer))
  expect(committed(directory)).toEqual({ cursor: delta('t2'), knownIds: ['A', 'B'] })
})

it('wakes only for an unknown candidate, skips known candidate updates and known read events, and resyncs on an unknown read event', async () => {
  const directory = sandbox()
  const transport = scripted(last('t1', [item('A'), item('B')]), last('t2', [item('C')]), last('t3', [item('A', { receivedDateTime: '2027-01-02T03:04:05Z' })]), last('t4', [read('B')]), last('t5', [read('D')]))
  const options = state(directory, transport)
  expect(await settle(options)).toMatchObject({ kind: 'bootstrap', count: 2 })
  const candidate = await checkMailDelta(options)
  expect(candidate).toMatchObject({ action: 'wake', kind: 'mail', count: 1 })
  expect(stored(directory)).toMatchObject({ committed: { cursor: delta('t1'), knownIds: ['A', 'B'] }, pending: { kind: 'mail', count: 1, candidateCursor: delta('t2'), nextKnownIds: ['A', 'B', 'C'] } })
  await ackMailDelta(options, batch(candidate))
  expect(committed(directory)).toEqual({ cursor: delta('t2'), knownIds: ['A', 'B', 'C'] })
  expect(await checkMailDelta(options)).toEqual({ action: 'skip' }) // known candidate update
  expect(committed(directory)).toEqual({ cursor: delta('t3'), knownIds: ['A', 'B', 'C'] })
  expect(await checkMailDelta(options)).toEqual({ action: 'skip' }) // known read event
  expect(committed(directory)).toEqual({ cursor: delta('t4'), knownIds: ['A', 'B', 'C'] })
  const resync = await checkMailDelta(options)
  expect(resync).toMatchObject({ action: 'wake', kind: 'resync', count: 1 }) // counts the unknown read events
  await ackMailDelta(options, batch(resync))
  expect([committed(directory), paths(transport)]).toEqual([{ cursor: delta('t5'), knownIds: ['A', 'B', 'C', 'D'] }, [FIRST, request('t1'), request('t2'), request('t3'), request('t4')]])
})

it('observes a deletion followed by recreation in order, advances ids and cursor only on acknowledgement, and persists no message content', async () => {
  const directory = sandbox()
  const content = { subject: `${SECRET} subject`, body: { content: `${SECRET} body` }, receivedDateTime: '2026-05-06T07:08:09.1234567Z' }
  const options = state(directory, scripted(last('t1', [item('A', content), item('B')]), last('t2', [removed('A'), item('A', content)]), last('t3', [removed('A')]), last('t4', [item('A', content)])))
  expect(await settle(options)).toMatchObject({ kind: 'bootstrap', count: 2 })
  const recreation = await checkMailDelta(options)
  expect(recreation).toMatchObject({ action: 'wake', kind: 'mail', count: 1 })
  expect(stored(directory)).toMatchObject({ committed: { cursor: delta('t1'), knownIds: ['A', 'B'] }, pending: { candidateCursor: delta('t2'), nextKnownIds: ['B', 'A'] } })
  await ackMailDelta(options, batch(recreation))
  expect(committed(directory)).toEqual({ cursor: delta('t2'), knownIds: ['B', 'A'] })
  expect(await checkMailDelta(options)).toEqual({ action: 'skip' }) // deletion only
  expect(committed(directory)).toEqual({ cursor: delta('t3'), knownIds: ['B'] })
  expect(await checkMailDelta(options)).toMatchObject({ action: 'wake', kind: 'mail', count: 1 }) // recreation in a later round
  const record = stored(directory)
  for (const forbidden of [SECRET, 'subject', 'body', 'receivedDateTime', 'isRead', 'removed', '2026-05-06']) expect(JSON.stringify(record)).not.toContain(forbidden)
  expect([Object.keys(record), Object.keys(record.pending ?? {})].map((keys) => keys.sort())).toEqual([['committed', 'identityHash', 'pending', 'version'], ['batchId', 'candidateCursor', 'count', 'kind', 'nextKnownIds']])
})

it('follows next links verbatim across pages and commits the entries of the whole round with the final delta link', async () => {
  const directory = sandbox()
  const transport = scripted(page({ value: [item('A')], '@odata.nextLink': `${BASE}?$skiptoken=abc%2Fdef%3D` }), last('t1', [removed('A'), item('B')]))
  const options = state(directory, transport)
  const bootstrap = await checkMailDelta(options)
  expect(bootstrap).toMatchObject({ action: 'wake', kind: 'bootstrap', count: 1 })
  await ackMailDelta(options, batch(bootstrap))
  expect([paths(transport), committed(directory)]).toEqual([[FIRST, `${PATH}?$skiptoken=abc%2Fdef%3D`], { cursor: delta('t1'), knownIds: ['B'] }])
})

it('treats 410 on the committed cursor as expiry: the fresh snapshot becomes a resync batch and the committed cursor survives until acknowledgement', async () => {
  const directory = sandbox()
  await settle(state(directory, scripted(last('t1', [item('A')]))))
  const transport = scripted(expired(), last('t3', [item('B')]))
  const options = state(directory, transport)
  const resync = await checkMailDelta(options)
  expect(resync).toMatchObject({ action: 'wake', kind: 'resync', count: 1 })
  expect(paths(transport)).toEqual([request('t1'), FIRST])
  expect(stored(directory)).toMatchObject({ committed: { cursor: delta('t1'), knownIds: ['A'] }, pending: { kind: 'resync', count: 1, candidateCursor: delta('t3'), nextKnownIds: ['B'] } })
  await ackMailDelta(options, batch(resync))
  expect(stored(directory)).toEqual({ version: 1, identityHash: expect.any(String), committed: { cursor: delta('t3'), knownIds: ['B'] }, pending: null })
})

it('keeps the committed state byte for byte when the expiry fallback, a later page or the transport itself fails', async () => {
  const directory = sandbox()
  await settle(state(directory, scripted(last('t1', [item('A')]))))
  const saved = bytes(directory)
  const attempts: Array<[Mock<MailDeltaTransport>, number]> = [
    [scripted(expired(), failing()), 2], // fallback snapshot unavailable
    [scripted(expired(), expired()), 2], // repeated expiry must not surface MAIL_DELTA_CURSOR_EXPIRED
    [scripted(next, failing()), 2], // later page unavailable after an earlier page already listed a candidate
    [scripted(next, page({ value: [item('D', { receivedDateTime: 'yesterday' })], '@odata.deltaLink': delta('t9') })), 2], // malformed later page
    [vi.fn<MailDeltaTransport>().mockRejectedValue(new Error(`${SECRET} bearer token`)), 1],
  ]
  for (const [transport, calls] of attempts) {
    await failure(() => checkMailDelta(state(directory, transport)), UNAVAILABLE)
    expect(transport).toHaveBeenCalledTimes(calls)
    untouched(directory, saved)
  }
})

it('keeps the committed state when a delivered page violates the page contract', async () => {
  const directory = sandbox()
  await settle(state(directory, scripted(last('t1'))))
  const saved = bytes(directory)
  const malformed: unknown[] = [
    undefined, // transport returned nothing
    { status: '200', body: { value: [] }, bytes: 2 },
    { status: 200, body: { value: [] }, bytes: 2 }, // fewer bytes than the body serialises to
    { status: 200, body: { value: [] }, bytes: 16777216 }, // above the byte budget
    { status: 200, body: [], bytes: 2 },
    page({ value: [{ id: 'A' }] }), // neither a date nor a read marker
    page({ value: [{ id: 'A', '@removed': { reason: 'changed' } }] }),
    page({ value: [item('A')], '@odata.nextLink': `${BASE}?$skiptoken=s1`, '@odata.deltaLink': delta('t2') }), // both links
    page({ value: [item('A')], '@odata.nextLink': delta('t1').replace('graph.microsoft.com/', 'example.invalid/') }), // foreign next link
    page({ value: [], '@odata.deltaLink': `${BASE}?%24deltatoken=t2` }), // encoded token alias
    page({ value: [], '@odata.deltaLink': `${BASE}?$deltatoken=t2&$skiptoken=x` }), // both tokens
    page({ value: [], '@odata.deltaLink': `${BASE}?$deltatoken=` }), // empty token
  ]
  for (const bad of malformed) {
    const transport = vi.fn<MailDeltaTransport>().mockResolvedValue(bad as MailDeltaPage)
    await failure(() => checkMailDelta(state(directory, transport)), UNAVAILABLE)
    expect(transport).toHaveBeenCalledTimes(1)
    untouched(directory, saved)
  }
  // A next link that repeats itself stops at the second identical request instead of looping.
  const loop = vi.fn<MailDeltaTransport>().mockResolvedValue(page({ value: [], '@odata.nextLink': `${BASE}?$skiptoken=s1` }))
  await failure(() => checkMailDelta(state(directory, loop)), UNAVAILABLE)
  expect(loop).toHaveBeenCalledTimes(2)
  untouched(directory, saved)
})

it('validates caller limits before the first request and enforces the page budget without writing state', async () => {
  const directory = sandbox()
  await settle(state(directory, scripted(last('t1'))))
  const saved = bytes(directory)
  for (const limits of [{ timeoutMs: 0 }, { timeoutMs: 60001 }, { timeoutMs: 1.5 }, { maxItems: 0 }, { maxBytes: 16777217 }, { maxPages: 257 }, { unknown: 1 }, 'x']) {
    const transport = scripted(last('t2'))
    await failure(() => checkMailDelta({ ...state(directory, transport), limits: limits as MailDeltaCheckOptions['limits'] }), UNAVAILABLE)
    expect(transport).not.toHaveBeenCalled()
    untouched(directory, saved)
  }
  const transport = scripted(next, last('t2'))
  await failure(() => checkMailDelta({ ...state(directory, transport), limits: { maxPages: 1 } }), UNAVAILABLE)
  expect(transport).toHaveBeenCalledTimes(1)
  untouched(directory, saved)
})

it('bounds every request of a round by one monotonic budget: a stalled transport is aborted, the lock is released and nothing is written', async () => {
  const directory = sandbox()
  await settle(state(directory, scripted(last('t1'))))
  const saved = bytes(directory)
  let aborted = false
  const stall = (_path: string, options: MailDeltaFetchOptions): Promise<MailDeltaPage> => new Promise<MailDeltaPage>((_resolve, reject) => {
    options.signal.addEventListener('abort', () => { aborted = true; reject(new Error(`${SECRET} aborted`)) }, { once: true })
  })
  // 600 ms of the 1000 ms budget are gone when the cursor expires: the fallback inherits only the remaining 400 ms.
  const transport = vi.fn<MailDeltaTransport>(async (path, options) => {
    if (path !== request('t1')) return stall(path, options)
    await new Promise((resolve) => setTimeout(resolve, 600))
    return expired()
  })
  const started = performance.now()
  await failure(() => checkMailDelta({ ...state(directory, transport), limits: { timeoutMs: 1000 } }), UNAVAILABLE)
  const elapsed = performance.now() - started
  expect([paths(transport), aborted]).toEqual([[request('t1'), FIRST], true])
  expect(elapsed).toBeGreaterThanOrEqual(995)
  expect(elapsed).toBeLessThan(1300) // a fresh budget for the fallback would end near 1600 ms
  untouched(directory, saved)
  // A first request that never answers is cut off at the budget too, leaving neither state nor lock behind.
  const fresh = join(directory, 'fresh')
  await failure(() => checkMailDelta({ ...state(fresh, stall), limits: { timeoutMs: 100 } }), UNAVAILABLE)
  expect(entries(fresh)).toEqual([])
})

it('holds one exclusive lock across a network round: a simultaneous check, pending and ack all fail without a second request or any write', async () => {
  const directory = sandbox()
  await settle(state(directory, scripted(last('t1'))))
  const saved = bytes(directory)
  let release!: (page: MailDeltaPage) => void
  let entered!: () => void
  const held = new Promise<void>((resolve) => { entered = resolve })
  const transport = vi.fn<MailDeltaTransport>(() => new Promise<MailDeltaPage>((resolve) => { release = resolve; entered() }))
  const options = state(directory, transport)
  const first = checkMailDelta(options)
  try {
    await held
    expect(entries(directory)).toEqual(['state.json', 'state.lock'])
    await failure(() => checkMailDelta(options), UNAVAILABLE)
    await failure(() => pendingMailDelta(options), UNAVAILABLE)
    await failure(() => ackMailDelta(options, STRANGER_BATCH), UNAVAILABLE)
    expect(transport).toHaveBeenCalledTimes(1)
    expect(bytes(directory).equals(saved)).toBe(true)
  } finally {
    release(last('t2')) // Always settle the held request so its lock is released whatever happened above.
  }
  expect(await first).toEqual({ action: 'skip' })
  expect([entries(directory), committed(directory)?.cursor]).toEqual([['state.json'], delta('t2')])
})

it('never steals or rewrites a lock left behind by another holder', async () => {
  const directory = sandbox()
  const transport = scripted(last('t1'), last('t2'))
  const options = state(directory, transport)
  await settle(options)
  const saved = bytes(directory)
  const lock = join(directory, 'state.lock')
  writeFileSync(lock, `${SECRET} stale lock`, { mode: 0o600 })
  await failure(() => checkMailDelta(options), UNAVAILABLE)
  await failure(() => pendingMailDelta(options), UNAVAILABLE)
  await failure(() => ackMailDelta(options, STRANGER_BATCH), UNAVAILABLE)
  expect([transport.mock.calls.length, readFileSync(lock, 'utf8'), mode(lock), bytes(directory).equals(saved), entries(directory)]).toEqual([1, `${SECRET} stale lock`, 0o600, true, ['state.json', 'state.lock']])
  rmSync(lock)
  expect(await checkMailDelta(options)).toEqual({ action: 'skip' }) // the same call succeeds once the owner removed it
  expect(entries(directory)).toEqual(['state.json'])
})

it('fails an operation whose own lock was replaced or removed while it held it, even after its round committed, never removes what is at the path now, and closes the lock exactly once', async () => {
  const directory = sandbox()
  await settle(state(directory, scripted(last('t1'))))
  const lock = join(directory, 'state.lock')
  const displaced = join(directory, 'displaced.lock')
  // What happens to the lock while the round is in flight, what the check then reports, and what its directory keeps;
  // `reported` is the content of the replacement where there is one.
  const intrusions = [
    ['undisturbed', () => undefined, { action: 'skip' }, ['state.json']],
    ['replaced by another file', () => { renameSync(lock, displaced); writeFileSync(lock, `${SECRET} replacement`, { mode: 0o600 }) }, `${SECRET} replacement`, ['displaced.lock', 'state.json', 'state.lock']],
    ['removed', () => { rmSync(lock) }, `Error: ${UNAVAILABLE}`, ['state.json']],
  ] as const
  for (const [label, intrude, reported, kept] of intrusions) {
    const retainsLock = (kept as readonly string[]).includes('state.lock')
    rmSync(displaced, { force: true }); rmSync(lock, { force: true })
    fault.closed = []
    let release!: (page: MailDeltaPage) => void
    const transport = vi.fn<MailDeltaTransport>(() => new Promise<MailDeltaPage>((resolve) => { release = resolve }))
    // The outcome is observed from the start, so nothing below can leave a rejected promise unhandled.
    const outcome = checkMailDelta(state(directory, transport)).then((value) => value, (reason: unknown) => reason)
    let descriptor = 0
    let acquired = 0
    try {
      await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1))
      ;[descriptor, acquired] = [fault.lock!, lstatSync(lock).ino]
      intrude()
      release(last('t2'))
      // Releasing the lock is what turns a committed round into a failure; the commit itself is never rolled back.
      const result: unknown = await outcome
      expect([result instanceof Error ? String(result) : result, committed(directory)?.cursor], label).toEqual([retainsLock ? `Error: ${UNAVAILABLE}` : reported, delta('t2')])
      // Closed once, and the path removed only while it still names the acquired inode.
      expect([fault.closed.filter((fd) => fd === descriptor), entries(directory)], label).toEqual([[descriptor], [...kept]])
      if (retainsLock) expect([readFileSync(lock, 'utf8'), lstatSync(lock).ino !== acquired, lstatSync(displaced).ino], label).toEqual([reported, true, acquired]) // A distinct inode under the lock's name; the acquired one lives on beside it.
    } finally { release(last('t2')) } // Always settle the held request so its lock is released whatever happened above.
  }
})

it('never leaks the descriptor of a lock it created but could not validate, and removes that file only where its own inode proves it', async () => {
  const directory = sandbox()
  const options = state(directory, scripted(last('t1')))
  await settle(options)
  const lock = join(directory, 'state.lock')
  // Created, but not even fstat could identify it: left exactly as created, because no path match could prove anything.
  fault.lockStat = true
  fault.closed = []
  await failure(() => pendingMailDelta(options), UNAVAILABLE)
  fault.lockStat = false
  const created = fault.lock!
  const left = lstatSync(lock).ino
  expect([fault.closed.filter((fd) => fd === created), mode(lock)]).toEqual([[created], 0o600])
  await failure(() => pendingMailDelta(options), UNAVAILABLE) // As far as anyone can tell, it is another holder's lock.
  expect([lstatSync(lock).ino, entries(directory)]).toEqual([left, ['state.json', 'state.lock']])
  rmSync(lock) // The operator's verified recovery.
  expect(await pendingMailDelta(options)).toBeNull()
  // Created with a mode other than the 0600 this process asked for: identified by its own inode, and so removed again.
  const mask = process.umask(0o200)
  fault.closed = []
  try { await failure(() => pendingMailDelta(options), UNAVAILABLE) } finally { process.umask(mask) }
  const wrong = fault.lock!
  expect([fault.closed.filter((fd) => fd === wrong), entries(directory)]).toEqual([[wrong], ['state.json']])
  expect(await pendingMailDelta(options)).toBeNull()
})

it('rejects a stored record that is corrupt, foreign or out of schema without network access or repair, and accepts the original bytes again', async () => {
  const directory = sandbox()
  const options = state(directory, scripted(last('t1', [item('A')]), last('t2', [item('A')])))
  const bootstrap = await checkMailDelta(options) // leaves a valid pending record on disk first
  if (bootstrap.action !== 'wake') throw new Error('expected a pending batch')
  const pending = bytes(directory).toString('utf8')
  await ackMailDelta(options, bootstrap.batchId)
  const committedRecord = bytes(directory).toString('utf8')
  const edit = (source: string, change: (record: Json) => Json): string => JSON.stringify(change(JSON.parse(source)))
  const settled = (change: (record: Json) => Json): string => edit(committedRecord, change)
  const cursorTo = (link: string): string => settled((record) => ({ ...record, committed: { ...record.committed, cursor: link } }))
  const cases: Array<[string, string | Buffer]> = [
    ['truncated JSON', committedRecord.slice(0, 80)],
    ['empty file', ''],
    ['JSON array', '[]'],
    ['invalid UTF-8', Buffer.concat([Buffer.from(committedRecord), Buffer.from([0xff])])],
    ['unexpected top-level key', settled((record) => ({ ...record, extra: 1 }))],
    ['unknown version', settled((record) => ({ ...record, version: 2 }))],
    ['extra committed key', settled((record) => ({ ...record, committed: { ...record.committed, extra: 1 } }))],
    ['non-string cursor', settled((record) => ({ ...record, committed: { ...record.committed, cursor: 7 } }))],
    ['duplicate known ids', settled((record) => ({ ...record, committed: { ...record.committed, knownIds: ['A', 'A'] } }))],
    ['known ids above the 10000 cap', settled((record) => ({ ...record, committed: { ...record.committed, knownIds: Array.from({ length: 10001 }, (_, index) => `id-${index}`) } }))],
    ['oversized 4 MiB record', committedRecord.padEnd(4 * 1024 * 1024 + 1, ' ')],
    ['record of another identity', settled((record) => ({ ...record, identityHash: 'f'.repeat(64) }))],
    ['cursor of another mailbox', cursorTo(delta('t1').replace('/users/user/', '/users/someone/'))],
    ['cursor of another folder', cursorTo(delta('t1').replace('/mailFolders/inbox/', '/mailFolders/archive/'))],
    ['skip token in cursor position', cursorTo(`${BASE}?$skiptoken=t1`)],
    ['look-alike origin', cursorTo(delta('t1').replace('graph.microsoft.com/', 'graph.microsoft.com.example/'))],
    ['encoded token alias', cursorTo(`${BASE}?%24deltatoken=t1`)],
    ['pending batch without committed record', edit(pending, (record) => ({ ...record, committed: null, pending: { ...record.pending, kind: 'mail' } }))],
    ['pending count out of range', edit(pending, (record) => ({ ...record, pending: { ...record.pending, count: -1 } }))],
    ['pending kind unknown', edit(pending, (record) => ({ ...record, pending: { ...record.pending, kind: 'other' } }))],
    ['pending batch id not a version 4 uuid', edit(pending, (record) => ({ ...record, pending: { ...record.pending, batchId: SECRET } }))],
  ]
  for (const [label, corrupt] of cases) {
    writeFileSync(stateFile(directory), corrupt)
    const transport = scripted(last('t9'))
    await failure(() => checkMailDelta(state(directory, transport)), UNAVAILABLE, label)
    await failure(() => pendingMailDelta(options), UNAVAILABLE, label)
    await failure(() => ackMailDelta(options, STRANGER_BATCH), UNAVAILABLE, label)
    expect([transport.mock.calls.length, bytes(directory).equals(Buffer.from(corrupt)), entries(directory)], label).toEqual([0, true, ['state.json']])
  }
  // A record with unsafe permissions is rejected as found, never chmodded back.
  writeFileSync(stateFile(directory), committedRecord)
  chmodSync(stateFile(directory), 0o644)
  await failure(() => pendingMailDelta(options), UNAVAILABLE)
  expect(mode(stateFile(directory))).toBe(0o644)
  chmodSync(stateFile(directory), 0o600)
  // Another mailbox identity can neither extend nor acknowledge this record.
  const stranger = state(directory, scripted(last('t2')))
  stranger.identity = { ...IDENTITY, mailbox: 'someone' }
  await failure(() => checkMailDelta(stranger), UNAVAILABLE)
  await failure(() => ackMailDelta(stranger, STRANGER_BATCH), UNAVAILABLE)
  expect([vi.mocked(stranger.transport).mock.calls.length, bytes(directory).toString('utf8')]).toEqual([0, committedRecord])
  expect(await checkMailDelta(options)).toEqual({ action: 'skip' })
})

it('caps known ids at 10000 and rejects an overflowing delta instead of evicting ids', async () => {
  const directory = sandbox()
  const ids = Array.from({ length: 10000 }, (_, index) => `id-${index}`)
  const options = state(directory, scripted(last('t1', ids.map((id) => item(id))), last('t2', [item('overflow')])))
  const full = await checkMailDelta(options)
  expect(full).toMatchObject({ action: 'wake', kind: 'bootstrap', count: 10000 })
  await ackMailDelta(options, batch(full))
  const saved = bytes(directory)
  expect(committed(directory)).toEqual({ cursor: delta('t1'), knownIds: ids })
  await failure(() => checkMailDelta(options), UNAVAILABLE)
  expect(options.transport).toHaveBeenCalledTimes(2)
  untouched(directory, saved)
})

it('remembers exactly 10000 distinct ids: a larger bootstrap never initializes, and a full set regains room only through removal events or a resync', async () => {
  const ids = (count: number): string[] => Array.from({ length: count }, (_, index) => `id-${index}`)
  const directory = sandbox()
  const transport = scripted(last('t1', ids(10001).map((id) => item(id))), last('t1', ids(10001).map((id) => item(id))), last('t1', ids(10000).map((id) => item(id))), last('t3', [removed('id-0'), item('id-10000')]), expired(), last('t4', [item('a'), item('b')]))
  const options = state(directory, transport)
  // More than 10000 ids at once exceed the round's item budget, and what a record may hold even when that budget is raised.
  await failure(() => checkMailDelta(options), UNAVAILABLE)
  await failure(() => checkMailDelta({ ...options, limits: { maxItems: 10001 } }), UNAVAILABLE)
  expect([transport.mock.calls.length, entries(directory)]).toEqual([2, []]) // Nothing initialized: neither record nor lock.
  // Exactly 10000 is the maximum, and initializes.
  const full = await checkMailDelta(options)
  expect(full).toMatchObject({ action: 'wake', kind: 'bootstrap', count: 10000 })
  await ackMailDelta(options, batch(full))
  expect(committed(directory)).toEqual({ cursor: delta('t1'), knownIds: ids(10000) })
  // The set stays as it is until the feed removes an id, which alone makes room for another one.
  const swap = await checkMailDelta(options)
  expect(swap).toMatchObject({ action: 'wake', kind: 'mail', count: 1 })
  await ackMailDelta(options, batch(swap))
  expect([committed(directory)?.cursor, committed(directory)?.knownIds.length, committed(directory)?.knownIds.includes('id-0')]).toEqual([delta('t3'), 10000, false])
  // An expired cursor starts the remembered set over from the fresh snapshot.
  const resync = await checkMailDelta(options)
  expect(resync).toMatchObject({ action: 'wake', kind: 'resync', count: 2 })
  await ackMailDelta(options, batch(resync))
  expect(committed(directory)).toEqual({ cursor: delta('t4'), knownIds: ['a', 'b'] })
  expect(await pendingMailDelta(options)).toBeNull()
})

it('creates only a missing selected leaf, as 0700 with a 0600 state file, and never a missing ancestor', async () => {
  const root = sandbox()
  const leaf = join(root, 'leaf')
  const transport = scripted(last('t1'))
  expect((await checkMailDelta(state(leaf, transport))).action).toBe('wake')
  expect([mode(leaf), mode(stateFile(leaf)), entries(leaf)]).toEqual([0o700, 0o600, ['state.json']])
  const deep = state(join(root, 'missing', 'leaf'), transport)
  await failure(() => checkMailDelta(deep), UNAVAILABLE)
  await failure(() => pendingMailDelta(deep), UNAVAILABLE)
  await failure(() => ackMailDelta(deep, STRANGER_BATCH), UNAVAILABLE)
  expect([transport.mock.calls.length, entries(root)]).toEqual([1, ['leaf']])
})

it('rejects an existing selected directory unless it is exactly 0700, without chmod or repair, and preserves foreign files', async () => {
  const root = sandbox()
  const directory = join(root, 'selected')
  const foreign = [join(directory, 'notes.txt'), join(directory, 'state-11111111-2222-4333-8444-555555555555.tmp')]
  mkdirSync(directory, { mode: 0o700 })
  writeFileSync(foreign[0], `${SECRET} note`, { mode: 0o640 })
  writeFileSync(foreign[1], 'foreign temporary file', { mode: 0o600 })
  const transport = scripted(last('t1'))
  const options = state(directory, transport)
  for (const unsafe of [0o755, 0o750, 0o711, 0o1777]) {
    chmodSync(directory, unsafe)
    await failure(() => checkMailDelta(options), UNAVAILABLE)
    await failure(() => pendingMailDelta(options), UNAVAILABLE)
    expect(mode(directory)).toBe(unsafe)
  }
  expect([transport.mock.calls.length, entries(directory)]).toEqual([0, ['notes.txt', 'state-11111111-2222-4333-8444-555555555555.tmp']])
  chmodSync(directory, 0o700)
  await settle(options)
  expect([entries(directory), readFileSync(foreign[0], 'utf8'), mode(foreign[0]), mode(foreign[1])]).toEqual([['notes.txt', 'state-11111111-2222-4333-8444-555555555555.tmp', 'state.json'], `${SECRET} note`, 0o640, 0o600])
})

it('rejects a symlinked selected directory, a symlinked ancestor and a symlinked state file, leaving every target untouched', async () => {
  const root = sandbox()
  const transport = scripted(last('t1'), last('t2'))
  const target = join(root, 'target')
  const link = join(root, 'link')
  mkdirSync(target, { mode: 0o700 })
  symlinkSync(target, link)
  await failure(() => checkMailDelta(state(link, transport)), UNAVAILABLE)
  const nested = join(target, 'leaf')
  mkdirSync(nested, { mode: 0o700 })
  await failure(() => pendingMailDelta(state(join(link, 'leaf'), transport)), UNAVAILABLE)
  expect(entries(nested)).toEqual([])
  const directory = join(root, 'own')
  const options = state(directory, transport)
  await settle(options)
  const original = bytes(directory)
  const elsewhere = join(root, 'elsewhere.json')
  renameSync(stateFile(directory), elsewhere)
  symlinkSync(elsewhere, stateFile(directory))
  await failure(() => checkMailDelta(options), UNAVAILABLE)
  await failure(() => pendingMailDelta(options), UNAVAILABLE)
  await failure(() => ackMailDelta(options, STRANGER_BATCH), UNAVAILABLE)
  expect([transport.mock.calls.length, lstatSync(stateFile(directory)).isSymbolicLink(), readFileSync(elsewhere).equals(original), entries(directory)]).toEqual([1, true, true, ['state.json']])
})

it('refuses a directory that os.tmpdir() names through a symlink, as on macOS, and accepts the same directory by its canonical path', async () => {
  const root = sandbox()
  const canonical = join(root, 'private')
  mkdirSync(canonical, { mode: 0o700 })
  symlinkSync(canonical, join(root, 'var'))
  // The macOS situation reproduced here: a temporary directory whose reported path leads through a symlink.
  const previous = process.env.TMPDIR
  process.env.TMPDIR = join(root, 'var')
  try {
    expect([tmpdir(), realpathSync(tmpdir())]).toEqual([join(root, 'var'), canonical])
    const linked = mkdtempSync(join(tmpdir(), 'mail-delta-linked-'))
    directories.push(linked)
    await failure(() => pendingMailDelta(state(linked, scripted(last('t1')))), UNAVAILABLE) // Positive control: still refused, nothing created.
    expect(entries(linked)).toEqual([])
    // The canonical spelling is the one every fixture of this suite uses, and it is accepted.
    const direct = mkdtempSync(join(realpathSync(tmpdir()), 'mail-delta-direct-'))
    directories.push(direct)
    expect([direct.startsWith(`${canonical}${sep}`), await pendingMailDelta(state(direct, scripted(last('t1')))), entries(direct)]).toEqual([true, null, []])
  } finally { if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous }
})

it('rejects a writable ancestor that is not sticky but accepts a sticky one', async () => {
  const root = sandbox()
  const shared = join(root, 'shared')
  mkdirSync(shared, { mode: 0o700 })
  const transport = scripted(last('t1'))
  const options = state(join(shared, 'leaf'), transport)
  for (const unsafe of [0o775, 0o777, 0o730]) {
    chmodSync(shared, unsafe)
    await failure(() => checkMailDelta(options), UNAVAILABLE)
  }
  expect([transport.mock.calls.length, entries(shared)]).toEqual([0, []])
  chmodSync(shared, 0o1777) // like the system temporary directory itself
  expect((await checkMailDelta(options)).action).toBe('wake')
  expect(mode(join(shared, 'leaf'))).toBe(0o700)
})

it('rejects a malformed identity, a relative state directory or a dot target before any filesystem or network side effect', async () => {
  const root = sandbox()
  const leaf = join(root, 'leaf')
  const transport = scripted(last('t1'))
  const invalid: unknown[] = [
    { stateDir: leaf, identity: { ...IDENTITY, mailbox: '.' } },
    { stateDir: leaf, identity: { ...IDENTITY, folder: '..' } },
    { stateDir: leaf, identity: { ...IDENTITY, mailbox: '' } },
    { stateDir: leaf, identity: { ...IDENTITY, mailbox: 'x'.repeat(1025) } },
    { stateDir: leaf, identity: { ...IDENTITY, tenantId: `tenant\n${SECRET}` } },
    { stateDir: leaf, identity: { ...IDENTITY, clientId: '\ud800' } },
    { stateDir: leaf, identity: { ...IDENTITY, folder: undefined } },
    { stateDir: relative(process.cwd(), leaf), identity: IDENTITY },
    { stateDir: '', identity: IDENTITY },
    { identity: IDENTITY },
    null,
    'x',
  ]
  for (const input of invalid) {
    const options = { ...(input as object), transport } as unknown as MailDeltaCheckOptions
    await failure(() => checkMailDelta(options), UNAVAILABLE)
    await failure(() => pendingMailDelta(options), UNAVAILABLE)
    await failure(() => ackMailDelta(options, STRANGER_BATCH), UNAVAILABLE)
  }
  expect([transport.mock.calls.length, entries(root)]).toEqual([0, []])
})

it('keeps the previous state bytes and removes its own temporary file and lock when the rename before the commit point fails', async () => {
  const directory = join(sandbox(), 'leaf')
  const transport = scripted(last('t1'), last('t1', [item('A')]), last('t2', [item('B')]), last('t3'))
  const options = state(directory, transport)
  fault.rename = true
  await failure(() => checkMailDelta(options), UNAVAILABLE) // a failed bootstrap commits nothing
  expect(entries(directory)).toEqual([])
  fault.rename = false
  await settle(options)
  const unacknowledged = batch(await checkMailDelta(options))
  const pending = bytes(directory)
  fault.rename = true
  await failure(() => ackMailDelta(options, unacknowledged), UNAVAILABLE)
  untouched(directory, pending)
  fault.rename = false
  await ackMailDelta(options, unacknowledged)
  const acknowledged = bytes(directory)
  fault.rename = true
  await failure(() => checkMailDelta(options), UNAVAILABLE) // a skip that cannot commit leaves the acknowledged record
  untouched(directory, acknowledged)
  fault.rename = false
  expect(await pendingMailDelta(options)).toBeNull()
  expect(committed(directory)).toEqual({ cursor: delta('t2'), knownIds: ['A', 'B'] })
})

it('reports UNAVAILABLE when the directory fsync fails after the rename commit point, leaving a complete valid record that later calls resume from', async () => {
  const directory = sandbox()
  const options = state(directory, scripted(last('t1', [item('A')]), last('t2', [item('A')]), last('t3', [item('B')])))
  await settle(options)
  const previous = bytes(directory).toString('utf8')
  const renewed = JSON.stringify({ ...JSON.parse(previous), committed: { cursor: delta('t2'), knownIds: ['A'] } })
  fault.directoryFsync = true
  await failure(() => checkMailDelta(options), UNAVAILABLE)
  fault.directoryFsync = false
  // Rollback cannot be demanded past the commit point: the file is the whole previous or the whole new record, never a partial one.
  expect([previous, renewed]).toContain(bytes(directory).toString('utf8'))
  expect([mode(stateFile(directory)), entries(directory)]).toEqual([0o600, ['state.json']])
  const unacknowledged = batch(await checkMailDelta(options)) // the record on disk is valid and resumes seamlessly
  fault.directoryFsync = true
  await failure(() => ackMailDelta(options, unacknowledged), UNAVAILABLE)
  fault.directoryFsync = false
  expect([await pendingMailDelta(options), committed(directory), entries(directory)]).toEqual([null, { cursor: delta('t3'), knownIds: ['A', 'B'] }, ['state.json']])
})
