import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { constants as osConstants } from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute, join, parse, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createMailDeltaResourceBudget, fetchMailDeltaRound, validateMailDeltaCursor } from './graph-mail-delta-client.js'
import type { MailDeltaLimits, MailDeltaRound, MailDeltaTransport } from './graph-mail-delta-client.js'
export interface MailDeltaIdentity { tenantId: string; clientId: string; mailbox: string; folder: string }
export interface MailDeltaStateOptions { stateDir: string; identity: MailDeltaIdentity }
export interface MailDeltaCheckOptions extends MailDeltaStateOptions { transport: MailDeltaTransport; limits?: Partial<MailDeltaLimits> }
export interface MailDeltaPending { batchId: string; kind: 'bootstrap' | 'mail' | 'resync'; count: number }
export type MailDeltaCheckResult = { action: 'skip' } | ({ action: 'wake' } & MailDeltaPending)
interface Committed { cursor: string; knownIds: string[] }
interface Pending extends MailDeltaPending { candidateCursor: string; nextKnownIds: string[] }
interface Stored { version: 1; identityHash: string; committed: Committed | null; pending: Pending | null }
interface Context { directory: string; identity: MailDeltaIdentity; hash: string }
const UNAVAILABLE = 'MAIL_DELTA_UNAVAILABLE'
const MISMATCH = 'MAIL_DELTA_ACK_MISMATCH'
const CAP = 4 * 1024 * 1024
const ID_CAP = 10000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/
class StateFailure extends Error { constructor(readonly code: string) { super(code) } }
function fail(): never { throw new StateFailure(UNAVAILABLE) }
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}
function keys(value: Record<string, unknown>, expected: string[]): void {
  const actual = Reflect.ownKeys(value)
  if (actual.length !== expected.length || actual.some(key => typeof key !== 'string' || !expected.includes(key))) fail()
}
function text(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum && !UNSAFE.test(value)
}
function prepare(options: MailDeltaStateOptions): Context {
  if (!record(options) || !record(options.identity)) fail()
  const { tenantId, clientId, mailbox, folder } = options.identity
  if (!text(tenantId, 2048) || !text(clientId, 2048) || !text(mailbox, 1024) || !text(folder, 1024)) fail()
  if ([mailbox, folder].some(value => value === '.' || value === '..')) fail()
  // Match the client's rejection of malformed URI segments before creating any directory.
  encodeURIComponent(mailbox); encodeURIComponent(folder)
  if (!text(options.stateDir, 4096) || !isAbsolute(options.stateDir)) fail()
  const identity = { tenantId, clientId, mailbox, folder }
  const hash = createHash('sha256').update(JSON.stringify([tenantId, clientId, mailbox, folder])).digest('hex')
  return { directory: resolve(options.stateDir), identity, hash }
}
function ensureDirectory(directory: string): void {
  const root = parse(directory).root
  let current = root
  const components = directory.slice(root.length).split(sep).filter(Boolean)
  for (let index = -1; index < components.length; index += 1) {
    if (index >= 0) current = join(current, components[index])
    let stat
    try { stat = lstatSync(current) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || current !== directory) throw error
      mkdirSync(current, { mode: 0o700 }); stat = lstatSync(current)
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail()
    if (current === directory) {
      if (stat.uid !== process.getuid!() || (stat.mode & 0o7777) !== 0o700) fail()
    } else if ((stat.uid !== 0 && stat.uid !== process.getuid!()) || ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0)) fail() // An ancestor is root's or ours, never another nonroot account's.
  }
}
function ids(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > ID_CAP) fail()
  const seen = new Set<string>()
  for (const id of value) { if (!text(id, 2048) || seen.has(id)) fail(); seen.add(id) }
  return [...seen]
}
function cursor(value: unknown, context: Context): string {
  if (typeof value !== 'string') fail()
  validateMailDeltaCursor(context.identity, value)
  return value
}
function decode(serialized: string, context: Context): Stored {
  if (Buffer.byteLength(serialized) > CAP) fail()
  const value: unknown = JSON.parse(serialized)
  if (!record(value)) fail()
  keys(value, ['version', 'identityHash', 'committed', 'pending'])
  if (value.version !== 1 || value.identityHash !== context.hash) fail()
  let committed: Committed | null = null
  let pending: Pending | null = null
  if (value.committed !== null) {
    if (!record(value.committed)) fail()
    keys(value.committed, ['cursor', 'knownIds'])
    committed = { cursor: cursor(value.committed.cursor, context), knownIds: ids(value.committed.knownIds) }
  }
  if (value.pending !== null) {
    const candidate = value.pending
    if (!record(candidate)) fail()
    keys(candidate, ['batchId', 'kind', 'candidateCursor', 'nextKnownIds', 'count'])
    if (typeof candidate.batchId !== 'string' || !UUID.test(candidate.batchId)) fail()
    if (candidate.kind !== 'bootstrap' && candidate.kind !== 'mail' && candidate.kind !== 'resync') fail()
    if (typeof candidate.count !== 'number' || !Number.isSafeInteger(candidate.count) || candidate.count < 0 || candidate.count > 50000) fail()
    if (candidate.kind === 'mail' && committed === null) fail()
    pending = { batchId: candidate.batchId, kind: candidate.kind, count: candidate.count,
      candidateCursor: cursor(candidate.candidateCursor, context), nextKnownIds: ids(candidate.nextKnownIds) }
  }
  return { version: 1, identityHash: context.hash, committed, pending }
}
function load(context: Context): Stored {
  let fd: number
  try { fd = openSync(join(context.directory, 'state.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, identityHash: context.hash, committed: null, pending: null }
    throw error
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.getuid!() || (stat.mode & 0o7777) !== 0o600 || stat.size > CAP) fail()
    const bytes = Buffer.alloc(CAP + 1)
    let count = 0
    while (count < bytes.length) { const received = readSync(fd, bytes, count, bytes.length - count, null); if (received === 0) break; count += received }
    if (count > CAP) fail()
    return decode(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count)), context)
  } finally { closeSync(fd) }
}
function save(context: Context, value: Stored): void {
  const serialized = JSON.stringify(value)
  decode(serialized, context) // Validate both cursors, all IDs and the byte cap before touching disk.
  const data = Buffer.from(serialized)
  const temporary = join(context.directory, `state-${randomUUID()}.tmp`)
  let fd: number | undefined
  let created = false
  try {
    fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    created = true
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.getuid!() || (stat.mode & 0o7777) !== 0o600) fail()
    let offset = 0
    while (offset < data.length) { const written = writeSync(fd, data, offset, data.length - offset); if (written === 0) fail(); offset += written }
    fsyncSync(fd); closeSync(fd); fd = undefined
    renameSync(temporary, join(context.directory, 'state.json'))
    // Rename is the commit point. A subsequent directory-fsync failure returns an error;
    // the complete new record remains valid and is never rolled back.
    const directory = openSync(context.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try { fsyncSync(directory) } finally { closeSync(directory) }
  } finally {
    try { if (fd !== undefined) closeSync(fd) } finally {
      if (created) { try { unlinkSync(temporary) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error } }
    }
  }
}
// Every lock this process owns right now, with exactly one listener per catchable termination signal shared by all
// of them: a signal releases each owned lock before the process leaves, instead of exiting from the first listener.
// SIGKILL and a crash cannot be caught and still leave the lock for verified manual recovery.
interface Identity { dev: number; ino: number }
const owned = new Set<Owned>()
let terminated = false // A termination signal was handled: nothing further starts, saves or reports.
const errno = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code
const listeners = ([['SIGTERM', osConstants.signals.SIGTERM], ['SIGINT', osConstants.signals.SIGINT]] as const).map(([signal, code]) => {
  const listener = (): void => {
    terminated = true
    for (const lock of [...owned]) { try { lock.release() } catch { /* The remaining locks are released regardless. */ } }
    process.exit(128 + code) // 143 or 130. The interrupted action never continues to save, acknowledge or report.
  }
  return [signal, listener] as const
})
function watch(on: boolean): void {
  for (const [signal, listener] of listeners) { if (on) process.on(signal, listener); else process.removeListener(signal, listener) } // Only ever our own listener.
}
// Closes the descriptor and removes `path` when, and only when, it still names the acquired file. A path that is gone
// was already cleaned. A replaced, unsafe or unverifiable one is never unlinked. Failures are returned, never thrown.
function discard(fd: number, path: string, acquired: Identity | undefined): Error | undefined {
  let failure: Error | undefined
  try { closeSync(fd) } catch (error) { failure = error as Error }
  if (acquired === undefined) return failure // Without the acquired inode no path match could prove anything.
  let current: Stats
  try { current = lstatSync(path) } catch (error) { return failure ?? (error as Error) }
  if (!current.isFile() || current.dev !== acquired.dev || current.ino !== acquired.ino) return failure ?? new StateFailure(UNAVAILABLE)
  try { unlinkSync(path) } catch (error) { if (errno(error) !== 'ENOENT') failure ??= error as Error }
  return failure
}
// One state.lock this process created and validated. It stays registered, and so protected by the listeners, until
// release() has run.
class Owned {
  private outcome: Error | undefined | null = null
  private constructor(readonly path: string, readonly fd: number, readonly acquired: Identity) {}
  static acquire(path: string): Owned {
    // An existing lock fails here before anything is held: it is never stolen or recovered.
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    let acquired: Stats | undefined
    let lock: Owned | undefined
    try {
      acquired = fstatSync(fd)
      if (!acquired.isFile() || acquired.uid !== process.getuid!() || (acquired.mode & 0o7777) !== 0o600) fail()
      lock = new Owned(path, fd, acquired)
      owned.add(lock)
      if (owned.size === 1) watch(true)
      return lock
    } catch (error) {
      // Created but never validated or never held: the descriptor must not leak, and the file is removed only as far as its own inode proves it.
      if (lock !== undefined) owned.delete(lock)
      discard(fd, path, acquired)
      throw error
    }
  }
  // Synchronous and idempotent: a later call repeats nothing and returns the first outcome.
  release(): Error | undefined {
    if (this.outcome === null) {
      owned.delete(this)
      try { this.outcome = discard(this.fd, this.path, this.acquired) } finally { if (owned.size === 0) watch(false) }
    }
    return this.outcome
  }
}
const alive = (): void => { if (terminated) fail() }
async function locked<T>(options: MailDeltaStateOptions, action: (context: Context, value: Stored) => Promise<T> | T): Promise<T> {
  try {
    alive()
    const context = prepare(options)
    ensureDirectory(context.directory)
    const lock = Owned.acquire(join(context.directory, 'state.lock'))
    try {
      const result = await action(context, load(context))
      alive()
      return result
    } finally {
      const failure = lock.release()
      if (failure) throw failure // Inode checked as before: an operation whose own lock is gone or replaced has failed.
    }
  } catch (error) { throw new Error(error instanceof StateFailure ? error.code : UNAVAILABLE) }
}
function metadata(pending: Pending): MailDeltaPending {
  return { batchId: pending.batchId, kind: pending.kind, count: pending.count }
}
function reduce(value: Stored, round: MailDeltaRound, resync: boolean): Stored {
  const initial = value.committed === null
  const known = new Set(initial || resync ? [] : value.committed!.knownIds)
  const candidates = new Set<string>()
  const unknownReads = new Set<string>()
  for (const entry of round.entries) {
    if (entry.kind === 'removed') known.delete(entry.id)
    else {
      if (!known.has(entry.id)) {
        if (entry.kind === 'candidate') candidates.add(entry.id)
        else unknownReads.add(entry.id)
      }
      known.add(entry.id)
      if (known.size > ID_CAP) fail()
    }
  }
  const nextKnownIds = [...known]
  if (initial || resync || candidates.size || unknownReads.size) {
    const kind = resync || (!initial && unknownReads.size > 0) ? 'resync' : initial ? 'bootstrap' : 'mail'
    const count = initial || resync ? known.size : unknownReads.size || candidates.size
    return { ...value, pending: { batchId: randomUUID(), kind, count, candidateCursor: round.deltaLink, nextKnownIds } }
  }
  return { ...value, committed: { cursor: round.deltaLink, knownIds: nextKnownIds }, pending: null }
}
export async function checkMailDelta(options: MailDeltaCheckOptions): Promise<MailDeltaCheckResult> {
  return locked(options, async (context, value) => {
    if (value.pending) return { action: 'wake', ...metadata(value.pending) }
    const resources = createMailDeltaResourceBudget(options.limits)
    const budget = options.limits?.timeoutMs ?? 10000
    if (!Number.isSafeInteger(budget) || budget < 1 || budget > 60000) fail()
    const started = performance.now()
    const fetch = (position: string | null) => {
      const remaining = Math.ceil(budget - (performance.now() - started))
      if (remaining < 1) fail()
      return fetchMailDeltaRound(context.identity, position, options.transport, { ...options.limits, timeoutMs: remaining }, resources)
    }
    let round: MailDeltaRound
    let resync = false
    try { round = await fetch(value.committed?.cursor ?? null) } catch (error) {
      if (!(error instanceof Error) || error.message !== 'MAIL_DELTA_CURSOR_EXPIRED') throw error
      resync = true; round = await fetch(null)
    }
    const next = reduce(value, round, resync)
    // Reducing the accepted round is charged to the same budget as fetching it: the same remaining-time rule
    // as above, applied once more before anything is written.
    if (Math.ceil(budget - (performance.now() - started)) < 1) fail()
    alive() // A handled signal ends the round here, before anything is written.
    save(context, next)
    return next.pending ? { action: 'wake', ...metadata(next.pending) } : { action: 'skip' }
  })
}
export async function ackMailDelta(options: MailDeltaStateOptions, batchId: string): Promise<void> {
  return locked(options, (context, value) => {
    if (!value.pending || typeof batchId !== 'string' || !UUID.test(batchId) || value.pending.batchId !== batchId) throw new StateFailure(MISMATCH)
    save(context, { ...value, committed: { cursor: value.pending.candidateCursor, knownIds: value.pending.nextKnownIds }, pending: null })
  })
}
export async function pendingMailDelta(options: MailDeltaStateOptions): Promise<MailDeltaPending | null> {
  return locked(options, (_context, value) => value.pending ? metadata(value.pending) : null)
}
