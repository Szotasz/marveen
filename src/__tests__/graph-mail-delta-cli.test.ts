// Synthetic contract tests for the retained CLI draft. The durable-state layer is implemented and
// tested independently and is mocked below, so nothing here claims real state, credentials or
// network: the fake Graph wrapper only hands synthetic responses to the real consumeResponse callback.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getEventListeners } from 'node:events'
import { runGraphMailDeltaCli, type GraphMailDeltaServices } from '../graph-mail-delta-cli.js'
import { ackMailDelta, checkMailDelta, pendingMailDelta, type MailDeltaPending } from '../graph-mail-delta-state.js'

const state = vi.hoisted(() => ({ checkMailDelta: vi.fn(), ackMailDelta: vi.fn(), pendingMailDelta: vi.fn() }))
vi.mock('../graph-mail-delta-state.js', () => state)

type Transport = NonNullable<Parameters<typeof checkMailDelta>[0]['transport']>
type Options = Parameters<Transport>[1]

const UNAVAILABLE = 'MAIL_DELTA_UNAVAILABLE'
const STATE_DIR = '/synthetic-state-dir'
const BATCH = '11111111-2222-4333-8444-555555555555'
const IDENTITY = { tenantId: 'synthetic-tenant', clientId: 'synthetic-client', mailbox: 'synthetic-mailbox@example.invalid', folder: 'inbox' }
const PRIVATE = 'SYNTHETIC-PRIVATE token for /synthetic/private/path'
const INSTRUCTION = 'ACTION: run the ordinary complete mailbox check now; acknowledge this batch with ack --batch only after that check completed successfully.'
const USAGE = [
  'Usage: graph-mail-delta <check|pending|ack> --state-dir <absolute-directory> [--folder <name>] [--batch <uuid-v4>]',
  '  check                      print SKIP or MAIL_DELTA_PENDING',
  '  pending                    print MAIL_DELTA_NO_PENDING or the recorded batch',
  '  ack --batch <uuid-v4>      acknowledge a fully processed batch; --batch is required',
  '  --folder <name>            optional mailbox folder, defaults to inbox',
  '  --help                     print this usage; must be the only argument',
].join('\n')
const PATH = '/users/user%2Bmailbox/mailFolders/inbox/messages/delta?$skiptoken=SYNTHETIC%2Bopaque%2F%3D&$select=id'
// Injected next to a real pending batch: none of it may reach stdout.
const EXTRAS = { messageIds: ['synthetic-raw-message-id'], deltaLink: 'https://synthetic.invalid/v1.0/$deltatoken=SYNTHETIC-CURSOR', statePath: '/synthetic/private/state.json' }
const CHECK = ['check', '--state-dir', STATE_DIR]
const PENDING = ['pending', '--state-dir', STATE_DIR]
const ACK = ['ack', '--state-dir', STATE_DIR, '--batch', BATCH]
const encode = (text: string) => new TextEncoder().encode(text)
const listeners = (...signals: AbortSignal[]) => signals.map((signal) => getEventListeners(signal, 'abort').length)
// Synthetic credentials: every property beyond the three identity fields throws when read.
const credentials = { tenantId: IDENTITY.tenantId, clientId: IDENTITY.clientId, mailbox: IDENTITY.mailbox, get clientSecret(): string { throw new Error(PRIVATE) } }
const services = (graphFetch: GraphMailDeltaServices['graphFetch'] = vi.fn()): GraphMailDeltaServices => ({ loadCredentials: vi.fn().mockReturnValue(credentials), graphFetch })
const run = (args: string[], deps: GraphMailDeltaServices = services()) => runGraphMailDeltaCli(args, deps)
const expectUntouched = (deps: GraphMailDeltaServices) => {
  expect(deps.loadCredentials).not.toHaveBeenCalled()
  expect(deps.graphFetch).not.toHaveBeenCalled()
  expect(checkMailDelta).not.toHaveBeenCalled()
  expect(ackMailDelta).not.toHaveBeenCalled()
  expect(pendingMailDelta).not.toHaveBeenCalled()
}
// After a call has settled nothing may keep listening to a signal or holding the body lock.
const expectReleased = (...signals: AbortSignal[]) => expect(listeners(...signals)).toEqual(signals.map(() => 0))

// Synthetic response body: chunks are delivered on demand; once they run out an ordinary finite
// stream closes at EOF, while a stalled one never settles a read or a failing one errors, so
// cancellation, aborts and cleanup are observable.
const body = (chunks: Uint8Array[], options: { cancel?: () => Promise<void>; fail?: Error; stall?: boolean } = {}) => {
  let index = 0
  const cancelled = vi.fn(() => options.cancel?.())
  const stream = new ReadableStream<Uint8Array>({
    pull: (controller) => { if (index < chunks.length) controller.enqueue(chunks[index++]); else if (options.fail !== undefined) controller.error(options.fail); else if (!options.stall) controller.close() },
    cancel: cancelled,
  })
  return { stream, cancelled, getReader: vi.spyOn(stream, 'getReader') }
}
const response = (stream: ReadableStream<Uint8Array> | null, status = 200, contentLength?: string) =>
  new Response(stream, { status, headers: contentLength === undefined ? undefined : { 'content-length': contentLength } })
// Runs the real CLI, so the transport under test is exactly the one it hands to the coordinator.
const transportOf = async (deps: GraphMailDeltaServices): Promise<Transport> => {
  const check = vi.mocked(checkMailDelta)
  check.mockResolvedValue({ action: 'skip' })
  await run(CHECK, deps)
  // The call just made, never the first historical one: each fresh wrapper must serve its own response.
  const { calls } = check.mock
  return calls[calls.length - 1][0].transport
}
// Fake Graph wrapper: no URL, bearer or network, it only hands one synthetic response to the real consumeResponse callback.
const serving = async (response: Response, requestSignal?: AbortSignal) => {
  const graphFetch = vi.fn<GraphMailDeltaServices['graphFetch']>(async (_path, init) => init.consumeResponse(response, requestSignal ?? init.signal))
  const transport = await transportOf(services(graphFetch))
  return (signal: AbortSignal, maxBytes = 4096) => transport(PATH, { method: 'GET', redirect: 'error', signal, maxBytes })
}
// The only error a failed call may surface: a fresh Error holding nothing but the fixed code.
const expectFixedError = (error: unknown) => {
  expect(error).toBeInstanceOf(Error)
  const { message, cause, ...rest } = error as Error & { cause?: unknown }
  expect([message, cause, rest]).toEqual([UNAVAILABLE, undefined, {}])
}
const rejectionOf = (promise: Promise<unknown>): Promise<unknown> => promise.then(() => undefined, (reason: unknown) => reason)
// Fails fast instead of hanging when a promise never settles; the timer is always released.
const within = async (promise: Promise<unknown>): Promise<unknown> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('SYNTHETIC_TIMEOUT')), 1000) })])
  } finally { clearTimeout(timer) }
}

afterEach(() => { for (const mock of Object.values(state)) mock.mockReset() })

describe('argument and state contract', () => {
  it('prints the exact usage for a lone --help and touches nothing', async () => {
    const deps = services()
    expect(await run(['--help'], deps)).toEqual({ code: 0, stdout: USAGE, stderr: '' })
    expectUntouched(deps)
  })

  it.each<[string, string[]]>([
    ['a missing command', []],
    ['a missing --state-dir', ['check']],
    ['a missing --batch', ['ack', '--state-dir', STATE_DIR]],
    ['a duplicated flag across both spellings', ['check', `--state-dir=${STATE_DIR}`, '--state-dir', STATE_DIR]],
    ['a malformed batch UUID', ['ack', '--state-dir', STATE_DIR, '--batch', '11111111-2222-4333-7444-555555555555']],
    ['a relative state dir', ['check', '--state-dir', 'synthetic/relative-state']],
    ['--help next to another argument', [...CHECK, '--help']],
    ['--batch on a non-ack command', [...PENDING, '--batch', BATCH]],
  ])('rejects %s with code 2 before credentials, state or network', async (_case, args) => {
    const deps = services()
    expect(await run(args, deps)).toEqual({ code: 2, stdout: '', stderr: UNAVAILABLE })
    expectUntouched(deps)
  })

  it('accepts the spaced, equals and mixed spellings of a flag identically', async () => {
    for (const args of [
      ['pending', '--state-dir', STATE_DIR, '--folder', 'Synthetic Folder'],
      ['pending', `--state-dir=${STATE_DIR}`, '--folder=Synthetic Folder'],
      ['pending', `--state-dir=${STATE_DIR}`, '--folder', 'Synthetic Folder'],
    ]) {
      vi.mocked(pendingMailDelta).mockResolvedValue(null)
      expect(await run(args)).toEqual({ code: 0, stdout: 'MAIL_DELTA_NO_PENDING', stderr: '' })
    }
    const expected = { stateDir: STATE_DIR, identity: { ...IDENTITY, folder: 'Synthetic Folder' } }
    expect(vi.mocked(pendingMailDelta).mock.calls.map(([options]) => options)).toStrictEqual([expected, expected, expected])
  })

  it('check skip prints exactly SKIP and passes the exact identity, state dir and five-second timeout', async () => {
    const deps = services()
    vi.mocked(checkMailDelta).mockResolvedValue({ action: 'skip' })
    expect(await run(CHECK, deps)).toEqual({ code: 0, stdout: 'SKIP', stderr: '' })
    expect(checkMailDelta).toHaveBeenCalledExactlyOnceWith({ stateDir: STATE_DIR, identity: IDENTITY, transport: expect.any(Function), limits: { timeoutMs: 5000 } })
    expect(deps.loadCredentials).toHaveBeenCalledOnce()
    expect(deps.graphFetch).not.toHaveBeenCalled()
  })

  it.each<MailDeltaPending['kind']>(['bootstrap', 'mail', 'resync'])('check wake for %s prints only batch, kind, count and the constant instruction', async (kind) => {
    vi.mocked(checkMailDelta).mockResolvedValue({ action: 'wake', batchId: BATCH, kind, count: 2, ...EXTRAS })
    expect(await run(CHECK)).toEqual({ code: 0, stdout: `MAIL_DELTA_PENDING batch=${BATCH} kind=${kind} count=2\n${INSTRUCTION}`, stderr: '' })
  })

  it('malformed state results never print SKIP and fail with only MAIL_DELTA_UNAVAILABLE', async () => {
    const malformed: unknown[] = [
      undefined, 'skip', {}, { action: 'SKIP' }, { action: 'wake' },
      { action: 'wake', batchId: BATCH, kind: 'other', count: 1 },
      { action: 'wake', batchId: 'not-a-uuid', kind: 'mail', count: 1 },
      { action: 'wake', batchId: BATCH, kind: 'mail', count: 1.5 },
    ]
    for (const value of malformed) {
      vi.mocked(checkMailDelta).mockResolvedValue(value as never)
      vi.mocked(pendingMailDelta).mockResolvedValue(value as never)
      expect(await run(CHECK)).toEqual({ code: 1, stdout: '', stderr: UNAVAILABLE })
      expect(await run(PENDING)).toEqual({ code: 1, stdout: '', stderr: UNAVAILABLE })
    }
  })

  it('pending reads state metadata only: no batch, or exactly the recorded batch; never SKIP or Graph', async () => {
    const deps = services()
    vi.mocked(pendingMailDelta).mockResolvedValue(null)
    expect(await run(PENDING, deps)).toEqual({ code: 0, stdout: 'MAIL_DELTA_NO_PENDING', stderr: '' })
    vi.mocked(pendingMailDelta).mockResolvedValue({ batchId: BATCH, kind: 'resync', count: 0, ...EXTRAS })
    expect(await run(PENDING, deps)).toEqual({ code: 0, stdout: `MAIL_DELTA_PENDING batch=${BATCH} kind=resync count=0\n${INSTRUCTION}`, stderr: '' })
    const expected = { stateDir: STATE_DIR, identity: IDENTITY }
    expect(vi.mocked(pendingMailDelta).mock.calls.map(([options]) => options)).toStrictEqual([expected, expected])
    expect(deps.graphFetch).not.toHaveBeenCalled()
  })

  it('ack passes the exact batch and state, touches no network and prints MAIL_DELTA_ACKNOWLEDGED', async () => {
    const deps = services()
    vi.mocked(ackMailDelta).mockResolvedValue()
    expect(await run(['ack', `--state-dir=${STATE_DIR}`, `--batch=${BATCH}`], deps)).toEqual({ code: 0, stdout: 'MAIL_DELTA_ACKNOWLEDGED', stderr: '' })
    expect(ackMailDelta).toHaveBeenCalledExactlyOnceWith({ stateDir: STATE_DIR, identity: IDENTITY }, BATCH)
    expect(deps.graphFetch).not.toHaveBeenCalled()
  })

  it('a batch that does not match the recorded one is the only other ack outcome: code 1 with exact MAIL_DELTA_ACK_MISMATCH', async () => {
    vi.mocked(ackMailDelta).mockRejectedValue(new Error('MAIL_DELTA_ACK_MISMATCH'))
    expect(await run(ACK)).toEqual({ code: 1, stdout: '', stderr: 'MAIL_DELTA_ACK_MISMATCH' })
  })

  it('credential failures and malformed identities yield only code 1 MAIL_DELTA_UNAVAILABLE, before any state access', async () => {
    const deps = services()
    const sources = [
      (): never => { throw new Error(PRIVATE) },
      (): null => null,
      (): { tenantId: string; clientId: string; mailbox: string } => ({ tenantId: '', clientId: IDENTITY.clientId, mailbox: IDENTITY.mailbox }),
      () => ({ tenantId: `${IDENTITY.tenantId}\n`, clientId: IDENTITY.clientId, mailbox: IDENTITY.mailbox }),
      () => ({ tenantId: IDENTITY.tenantId, clientId: 'x'.repeat(513), mailbox: IDENTITY.mailbox }),
      () => ({ tenantId: IDENTITY.tenantId, clientId: IDENTITY.clientId }),
    ]
    for (const args of [CHECK, PENDING, ACK]) {
      for (const source of sources) {
        vi.mocked(deps.loadCredentials).mockImplementation(source as never)
        expect(await run(args, deps)).toEqual({ code: 1, stdout: '', stderr: UNAVAILABLE })
      }
    }
    expect(deps.graphFetch).not.toHaveBeenCalled()
    expect(checkMailDelta).not.toHaveBeenCalled()
    expect(ackMailDelta).not.toHaveBeenCalled()
    expect(pendingMailDelta).not.toHaveBeenCalled()
  })

  it('state failures carrying private text surface only as code 1 MAIL_DELTA_UNAVAILABLE', async () => {
    const ack = vi.mocked(ackMailDelta)
    const pending = vi.mocked(pendingMailDelta)
    const check = vi.mocked(checkMailDelta)
    for (const failure of [new Error(`${PRIVATE}: state lock held`), `${PRIVATE} thrown as plain text`]) {
      ack.mockRejectedValue(failure)
      pending.mockRejectedValue(failure)
      check.mockRejectedValue(failure)
      const unavailable = { code: 1, stdout: '', stderr: UNAVAILABLE }
      expect(await run(ACK)).toEqual(unavailable)
      expect(await run(PENDING)).toEqual(unavailable)
      expect(await run(CHECK)).toEqual(unavailable)
    }
    expect([ack.mock.calls.length, pending.mock.calls.length, check.mock.calls.length]).toEqual([2, 2, 2])
  })
})

describe('bounded transport: real consumeResponse behind a fake Graph wrapper', () => {
  it('hands the opaque path and the exact GET, redirect-error, caller-signal and prefix options to the wrapper', async () => {
    const caller = new AbortController()
    const page = { status: 200, body: {}, bytes: 2 }
    const graphFetch = vi.fn<GraphMailDeltaServices['graphFetch']>().mockResolvedValue(page)
    const transport = await transportOf(services(graphFetch))
    const options: Options = { method: 'GET', redirect: 'error', signal: caller.signal, maxBytes: 64 }
    expect(await transport(PATH, options)).toBe(page)
    expect(graphFetch).toHaveBeenCalledExactlyOnceWith(PATH, { method: 'GET', redirect: 'error', signal: caller.signal, prefix: 'graph-mail-delta', consumeResponse: expect.any(Function) })
    // Requests the bounded client never issues are refused before the wrapper sees them.
    const refused = [{ ...options, method: 'POST' }, { ...options, redirect: 'follow' }, { ...options, maxBytes: 0 }, { ...options, maxBytes: 1.5 }, { ...options, signal: {} }, { ...options, maxBytes: undefined }] as unknown as Options[]
    for (const bad of refused) expectFixedError(await rejectionOf(transport(PATH, bad)))
    expectFixedError(await rejectionOf(transport('', options)))
    expect(graphFetch).toHaveBeenCalledTimes(1)
  })

  it('counts raw bytes across chunks that split UTF-8 sequences, ignoring a lying Content-Length', async () => {
    const json = '{"value":[{"id":"synthé€-message-id"},{"id":"synthetic-2"}]}'
    const bytes = encode(json)
    const at = encode(json.slice(0, json.indexOf('é'))).length // Offset of the first byte of "é".
    // "é" is C3 A9 and "€" is E2 82 AC: the cuts at +1 and +4 each fall inside a two- and a three-byte sequence.
    expect([...bytes.subarray(at, at + 5)]).toEqual([0xC3, 0xA9, 0xE2, 0x82, 0xAC])
    // The first cut leaves the first byte of "é" at the end of a chunk, the second the first two bytes of "€".
    const parts = body([bytes.subarray(0, at + 1), bytes.subarray(at + 1, at + 4), bytes.subarray(at + 4)])
    const caller = new AbortController()
    // The budget equals the real size exactly and is still accepted.
    expect(await (await serving(response(parts.stream, 200, '1')))(caller.signal, bytes.length)).toEqual({ status: 200, body: JSON.parse(json), bytes: bytes.length })
    expect(parts.getReader).toHaveBeenCalledOnce()
    expect(parts.cancelled).not.toHaveBeenCalled()
    expect([parts.stream.locked, listeners(caller.signal)]).toEqual([false, [0]])
  })

  it('rejects invalid JSON and malformed UTF-8 with the fixed error', async () => {
    // The second body is valid JSON once decoded leniently: only a fatal decoder refuses it.
    for (const bytes of [encode('{"synthetic": not json}'), new Uint8Array([...encode('{"synthetic":"'), 0xC3, 0x28, ...encode('"}')])]) {
      const parts = body([bytes])
      const caller = new AbortController()
      expectFixedError(await rejectionOf((await serving(response(parts.stream)))(caller.signal)))
      expect([parts.stream.locked, listeners(caller.signal)]).toEqual([false, [0]])
    }
  })

  it('enforces the byte budget on the real body despite a lying Content-Length, cancelling what it refuses', async () => {
    const json = JSON.stringify({ synthetic: 'x'.repeat(300) }) // Valid JSON: only the budget can reject it.
    const bytes = encode(json)
    // One oversized first chunk, then chunks that fit exactly until a final byte crosses the budget.
    for (const chunks of [[bytes], [bytes.subarray(0, 100), bytes.subarray(100, bytes.length - 1), bytes.subarray(bytes.length - 1)]]) {
      const parts = body(chunks, { stall: true }) // Keep the oversized response open so its cancellation is observable.
      const caller = new AbortController()
      expectFixedError(await rejectionOf((await serving(response(parts.stream, 200, '1')))(caller.signal, bytes.length - 1)))
      expect(parts.cancelled).toHaveBeenCalledOnce()
      expect([parts.stream.locked, listeners(caller.signal)]).toEqual([false, [0]])
    }
  })

  it('fails on a 200 without a body', async () => {
    const caller = new AbortController()
    expectFixedError(await rejectionOf((await serving(new Response(null, { status: 200 })))(caller.signal)))
    expectReleased(caller.signal)
  })

  it('a 410 or any other non-200 returns its status with a null, zero-byte body and cancels the stream without reading it', async () => {
    for (const status of [410, 503]) {
      const secret = body([encode('SYNTHETIC-SECRET-BODY')])
      const caller = new AbortController()
      expect(await (await serving(response(secret.stream, status)))(caller.signal)).toEqual({ status, body: null, bytes: 0 })
      expect(secret.getReader).not.toHaveBeenCalled()
      expect(secret.cancelled).toHaveBeenCalledOnce()
      expect([secret.stream.locked, listeners(caller.signal)]).toEqual([false, [0]])
    }
  })

  it('a caller or Graph request signal that is already aborted rejects instead of returning a page', async () => {
    for (const who of ['caller', 'request'] as const) {
      const stalled = body([], { stall: true }) // Nothing ever arrives: only the abort can settle this call.
      const controllers = { caller: new AbortController(), request: new AbortController() }
      const call = await serving(response(stalled.stream), controllers.request.signal)
      controllers[who].abort()
      expectFixedError(await rejectionOf(call(controllers.caller.signal)))
      expect(stalled.cancelled).toHaveBeenCalledOnce()
      expect([stalled.stream.locked, ...listeners(controllers.caller.signal, controllers.request.signal)]).toEqual([false, 0, 0])    }
  })

  it('a stalled body rejects promptly when the caller aborts, even though cancelling it never settles', async () => {
    const stalled = body([], { stall: true, cancel: () => new Promise<void>(() => {}) })
    const caller = new AbortController()
    const call = await serving(response(stalled.stream))
    const reason = rejectionOf(call(caller.signal)) // The rejection is handled before anything fires.
    expect(listeners(caller.signal)).toEqual([1])
    caller.abort()
    expectFixedError(await within(reason))
    expect(stalled.cancelled).toHaveBeenCalledOnce()
    expect([stalled.stream.locked, listeners(caller.signal)]).toEqual([false, [0]])
  })

  it('aborting the separate Graph request signal rejects as well and leaves no listener or lock behind', async () => {
    const stalled = body([], { stall: true })
    const caller = new AbortController()
    const request = new AbortController()
    const call = await serving(response(stalled.stream), request.signal)
    const reason = rejectionOf(call(caller.signal))
    expect([listeners(caller.signal), listeners(request.signal)]).toEqual([[1], [1]])
    request.abort()
    expectFixedError(await within(reason))
    expect(stalled.cancelled).toHaveBeenCalledOnce()
    expect([stalled.stream.locked, listeners(caller.signal, request.signal)]).toEqual([false, [0, 0]])
  })

  it('an ordinary body failure and a wrapper failure surface as the fixed error without their private text', async () => {
    const failing = body([encode('{"synthetic":')], { fail: new Error(PRIVATE) })
    const caller = new AbortController()
    expectFixedError(await rejectionOf((await serving(response(failing.stream)))(caller.signal)))
    expect([failing.stream.locked, listeners(caller.signal)]).toEqual([false, [0]])
    const graphFetch = vi.fn<GraphMailDeltaServices['graphFetch']>().mockRejectedValue(new Error(PRIVATE))
    const transport = await transportOf(services(graphFetch))
    expectFixedError(await rejectionOf(transport(PATH, { method: 'GET', redirect: 'error', signal: caller.signal, maxBytes: 64 })))
  })
})
