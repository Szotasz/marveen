import { isAbsolute } from 'node:path'
import type { MailDeltaPage, MailDeltaTransport } from './graph-mail-delta-client.js'
import { ackMailDelta, checkMailDelta, pendingMailDelta } from './graph-mail-delta-state.js'
import type { MailDeltaIdentity, MailDeltaPending } from './graph-mail-delta-state.js'
export interface GraphMailDeltaServices {
  loadCredentials: () => { tenantId: string; clientId: string; mailbox: string }
  graphFetch: (path: string, init: { method: 'GET'; redirect: 'error'; signal: AbortSignal; prefix: string; consumeResponse: (response: Response, signal: AbortSignal) => Promise<MailDeltaPage> }) => Promise<MailDeltaPage>
}
export interface GraphMailDeltaCliResult { code: number; stdout: string; stderr: string }

const UNAVAILABLE = 'MAIL_DELTA_UNAVAILABLE'
const ACK_MISMATCH = 'MAIL_DELTA_ACK_MISMATCH'
const GRAPH_PREFIX = 'graph-mail-delta'
// Deliberately below the existing scheduler's default ten-second kill, leaving time for state lock cleanup.
const CHECK_TIMEOUT_MS = 5000
const DEFAULT_FOLDER = 'inbox'
const MAX_FOLDER_LENGTH = 256
const MAX_IDENTITY_LENGTH = 512
const MAX_STATE_DIR_LENGTH = 4096
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u{2028}\u{2029}]/u
// Lone UTF-16 surrogates: the same two clauses as the client and state validators use.
const UNSAFE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/
const UTF8 = new TextDecoder('utf-8', { fatal: true })
const USAGE = [
  'Usage: graph-mail-delta <check|pending|ack> --state-dir <absolute-directory> [--folder <name>] [--batch <uuid-v4>]',
  '  check                      print SKIP or MAIL_DELTA_PENDING',
  '  pending                    print MAIL_DELTA_NO_PENDING or the recorded batch',
  '  ack --batch <uuid-v4>      acknowledge a fully processed batch; --batch is required',
  '  --folder <name>            optional mailbox folder, defaults to inbox',
  '  --help                     print this usage; must be the only argument'
].join('\n')
const PENDING_INSTRUCTION = 'ACTION: run the ordinary complete mailbox check now; acknowledge this batch with ack --batch only after that check completed successfully.'

type ParsedArguments = { command: 'check' | 'pending'; stateDir: string; folder: string } | { command: 'ack'; stateDir: string; folder: string; batchId: string }
type Usage = { help: true } | ParsedArguments | null

// Fresh error each time: the fixed message is the only thing any caller can observe.
const unavailable = (): Error => new Error(UNAVAILABLE)
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null
const isAbortSignal = (value: unknown): value is AbortSignal => isRecord(value) && typeof value.aborted === 'boolean' && typeof value.addEventListener === 'function' && typeof value.removeEventListener === 'function'
const isUuidV4 = (value: unknown): value is string => typeof value === 'string' && UUID_V4.test(value)
const isKind = (value: unknown): value is MailDeltaPending['kind'] => value === 'bootstrap' || value === 'mail' || value === 'resync'
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const isText = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max && value === value.trim() && !CONTROL_CHARACTERS.test(value)
const isStateDir = (value: string): boolean => value.length <= MAX_STATE_DIR_LENGTH && isAbsolute(value) && !CONTROL_CHARACTERS.test(value) && !UNSAFE_SURROGATE.test(value)
// '.' and '..' are refused here, as the state validator refuses them, so they never reach identity or credential code.
const isFolder = (value: string): boolean => isText(value, MAX_FOLDER_LENGTH) && value !== '.' && value !== '..' && !value.startsWith('-') && !UNSAFE_SURROGATE.test(value)

// Complete argument validation happens here, before any credential, state or network access.
const parseArguments = (args: readonly string[]): Usage => {
  if (args.length === 1 && args[0] === '--help') return { help: true }
  const [command, ...rest] = args
  if (command !== 'check' && command !== 'pending' && command !== 'ack') return null
  const given = new Map<string, string>()
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]
    if (typeof token !== 'string' || !token.startsWith('--')) return null
    const body = token.slice(2)
    const equals = body.indexOf('=')
    const name = equals === -1 ? body : body.slice(0, equals)
    if (name !== 'state-dir' && name !== 'folder' && name !== 'batch') return null
    if (given.has(name)) return null
    if (equals !== -1) { given.set(name, body.slice(equals + 1)); continue }
    const value = rest[index + 1]
    if (typeof value !== 'string' || value.startsWith('-')) return null
    given.set(name, value)
    index += 1
  }
  const stateDir = given.get('state-dir')
  const folder = given.get('folder') ?? DEFAULT_FOLDER
  const batchId = given.get('batch')
  if (stateDir === undefined || !isStateDir(stateDir) || !isFolder(folder)) return null
  if (command === 'ack') return batchId !== undefined && isUuidV4(batchId) ? { command, stateDir, folder, batchId } : null
  return batchId === undefined ? { command, stateDir, folder } : null
}

// Only the three identity fields are read; every other credential property is left untouched.
const loadIdentity = (services: GraphMailDeltaServices, folder: string): MailDeltaIdentity => {
  const { tenantId, clientId, mailbox } = services.loadCredentials()
  if (!isText(tenantId, MAX_IDENTITY_LENGTH) || !isText(clientId, MAX_IDENTITY_LENGTH) || !isText(mailbox, MAX_IDENTITY_LENGTH)) throw unavailable()
  return { tenantId, clientId, mailbox, folder }
}

// Metadata is validated before anything is rendered, so only a UUID, a known kind and an integer can reach stdout.
const renderPending = (pending: unknown): string => {
  if (!isRecord(pending)) throw unavailable()
  const { batchId, kind, count } = pending
  if (!isUuidV4(batchId) || !isKind(kind) || !isCount(count)) throw unavailable()
  return `MAIL_DELTA_PENDING batch=${batchId} kind=${kind} count=${count}\n${PENDING_INSTRUCTION}`
}
const renderCheck = (result: unknown): string => {
  if (!isRecord(result)) throw unavailable()
  if (result.action === 'skip') return 'SKIP'
  if (result.action !== 'wake') throw unavailable()
  return renderPending(result)
}

// Never awaited: a stream is free to leave its cancel promise unsettled.
const cancelQuietly = (target: unknown): void => {
  try {
    if (!isRecord(target) || typeof target.cancel !== 'function') return
    const cancellation: unknown = target.cancel()
    if (isRecord(cancellation) && typeof cancellation.then === 'function') void Promise.resolve(cancellation).catch(() => {})
  } catch { /* the body is being discarded; cancellation failures carry nothing actionable */ }
}

// Reads the whole 200 body inside the Graph wrapper callback, counting raw bytes before buffering any of them.
const readBoundedPage = async (response: Response, requestSignal: AbortSignal, clientSignal: AbortSignal, maxBytes: number): Promise<MailDeltaPage> => {
  const signals = isAbortSignal(requestSignal) && requestSignal !== clientSignal ? [clientSignal, requestSignal] : [clientSignal]
  const removeListeners: Array<() => void> = []
  const detach = (): void => { while (removeListeners.length > 0) removeListeners.pop()?.() }
  const interruption = new Promise<never>((_resolve, reject) => {
    const onAbort = (): void => { detach(); reject(unavailable()) }
    for (const signal of signals) {
      if (signal.aborted) { onAbort(); return }
      signal.addEventListener('abort', onAbort, { once: true })
      removeListeners.push(() => signal.removeEventListener('abort', onAbort))
    }
  })
  interruption.catch(() => {})
  let body: ReadableStream<Uint8Array> | null = null
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let finished = false
  try {
    // An aborted signal is rejected before any status or body processing and before every read: a fully prebuffered
    // body yields already-fulfilled read promises, which would otherwise win a race against an abort that already happened.
    if (signals.some((signal) => signal.aborted)) {
      cancelQuietly(response.body) // Never read, but still discarded like every other rejected body.
      throw unavailable()
    }
    const { status } = response
    body = response.body
    if (!Number.isInteger(status)) throw unavailable()
    if (status !== 200) {
      if (signals.some((signal) => signal.aborted)) throw unavailable()
      cancelQuietly(body)
      return { status, body: null, bytes: 0 }
    }
    if (body === null || body === undefined) throw unavailable()
    reader = body.getReader()
    const chunks: Uint8Array[] = []
    let received = 0
    for (;;) {
      if (signals.some((signal) => signal.aborted)) throw unavailable()
      // Interruption is listed first so an already-rejected abort outranks an already-fulfilled read.
      const { done, value } = await Promise.race([interruption, reader.read()])
      // An abort that landed after this read had already won the race outranks its result: no chunk and not even the
      // closing "done" is accepted while either signal is aborted.
      if (signals.some((signal) => signal.aborted)) throw unavailable()
      if (done === true) { finished = true; break }
      if (!(value instanceof Uint8Array)) throw unavailable()
      if (value.byteLength > maxBytes - received) throw unavailable()
      received += value.byteLength
      chunks.push(new Uint8Array(value))
    }
    const bytes = new Uint8Array(received)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
    return { status, body: JSON.parse(UTF8.decode(bytes)), bytes: received }
  } catch {
    if (!finished) cancelQuietly(reader ?? body)
    throw unavailable()
  } finally {
    detach()
    try { reader?.releaseLock() } catch { /* the lock is already gone */ }
  }
}

const createTransport = (services: GraphMailDeltaServices): MailDeltaTransport => async (path, options) => {
  try {
    if (typeof path !== 'string' || path === '' || !isRecord(options) || options.method !== 'GET' || options.redirect !== 'error' || typeof options.maxBytes !== 'number' || !Number.isSafeInteger(options.maxBytes) || options.maxBytes <= 0 || !isAbortSignal(options.signal)) throw unavailable()
    const { signal, maxBytes } = options
    // The path is opaque here: the bounded client validated it and the Graph wrapper owns URL, bearer, cache and timeout.
    return await services.graphFetch(path, { method: 'GET', redirect: 'error', signal, prefix: GRAPH_PREFIX, consumeResponse: (response, requestSignal) => readBoundedPage(response, requestSignal, signal, maxBytes) })
  } catch {
    throw unavailable()
  }
}

export async function runGraphMailDeltaCli(args: string[], services: GraphMailDeltaServices): Promise<GraphMailDeltaCliResult> {
  let usage: Usage
  try { usage = parseArguments(args) } catch { usage = null }
  if (usage === null) return { code: 2, stdout: '', stderr: UNAVAILABLE }
  if ('help' in usage) return { code: 0, stdout: USAGE, stderr: '' }
  try {
    const identity = loadIdentity(services, usage.folder)
    const state = { stateDir: usage.stateDir, identity }
    if (usage.command === 'ack') {
      await ackMailDelta(state, usage.batchId)
      return { code: 0, stdout: 'MAIL_DELTA_ACKNOWLEDGED', stderr: '' }
    }
    if (usage.command === 'pending') {
      const pending = await pendingMailDelta(state)
      return { code: 0, stdout: pending === null ? 'MAIL_DELTA_NO_PENDING' : renderPending(pending), stderr: '' }
    }
    const result = await checkMailDelta({ ...state, transport: createTransport(services), limits: { timeoutMs: CHECK_TIMEOUT_MS } })
    return { code: 0, stdout: renderCheck(result), stderr: '' }
  } catch (error) {
    if (error instanceof Error && error.message === ACK_MISMATCH) return { code: 1, stdout: '', stderr: ACK_MISMATCH }
    return { code: 1, stdout: '', stderr: UNAVAILABLE }
  }
}
