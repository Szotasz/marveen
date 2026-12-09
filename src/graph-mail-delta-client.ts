// Bounded client for the Microsoft Graph mail "delta" feed. Synthetic only: no credentials, no
// network, no stored state. Every page arrives through the injected transport and every cursor,
// link, page and item is treated as untrusted input.
//
// The only failures this module can surface are the fixed errors MAIL_DELTA_UNAVAILABLE and
// MAIL_DELTA_CURSOR_EXPIRED. A "candidate" entry is a feed event, not proof of new mail, and a
// returned deltaLink is not an acknowledgement: both belong to the durable-state layer.
import { performance } from 'node:perf_hooks'

export interface MailDeltaTarget { mailbox: string; folder: string }
export interface MailDeltaPage { status: number; body: unknown; bytes: number }
export interface MailDeltaFetchOptions { method: 'GET'; redirect: 'error'; signal: AbortSignal; maxBytes: number }
export type MailDeltaTransport = (path: string, options: MailDeltaFetchOptions) => Promise<MailDeltaPage>
export interface MailDeltaEntry { id: string; kind: 'candidate' | 'removed' | 'read-state' }
export interface MailDeltaRound { entries: MailDeltaEntry[]; deltaLink: string }
export interface MailDeltaLimits { maxPages: number; maxItems: number; maxBytes: number; timeoutMs: number }
export type MailDeltaResourceBudget = Readonly<object>

const UNAVAILABLE = 'MAIL_DELTA_UNAVAILABLE'
const CURSOR_EXPIRED = 'MAIL_DELTA_CURSOR_EXPIRED'
type MailDeltaErrorCode = typeof UNAVAILABLE | typeof CURSOR_EXPIRED

// Exact ASCII prefix every link must carry; anything the platform would merely normalise into
// this shape (case, a trailing dot, a port, userinfo) fails the raw comparison below.
const GRAPH_ORIGIN = 'https://graph.microsoft.com/'
const GRAPH_CLIENT_ROOT = 'https://graph.microsoft.com/v1.0'
const INITIAL_QUERY = '?changeType=created&$select=id,receivedDateTime&$top=200'
const SKIP_TOKEN = '$skiptoken'
const DELTA_TOKEN = '$deltatoken'

const MAX_SEGMENT_LENGTH = 1024
const MAX_ID_LENGTH = 2048
const MAX_LINK_LENGTH = 65536

// Conservative on purpose: a folder too large for these budgets fails the round, and the caller
// falls back to ordinary mail checking instead of learning "nothing changed".
const DEFAULT_LIMITS: Readonly<MailDeltaLimits> = { maxPages: 64, maxItems: 10000, maxBytes: 4194304, timeoutMs: 10000 }
const HARD_LIMITS: Readonly<MailDeltaLimits> = { maxPages: 256, maxItems: 50000, maxBytes: 16777216, timeoutMs: 60000 }
const LIMIT_KEYS: ReadonlyArray<keyof MailDeltaLimits> = ['maxPages', 'maxItems', 'maxBytes', 'timeoutMs']

// C0/C1 control characters and unpaired surrogates: text that cannot be a trustworthy identifier.
const UNSAFE_TEXT = /[\u0000-\u001F\u007F-\u009F]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/
// Printable ASCII only, minus "#" (starts a fragment) and the backslash some URL parsers turn
// into a path separator. This excludes raw whitespace, controls and non-ASCII as well.
const URL_SAFE_TEXT = /^[\x21\x22\x24-\x5B\x5D-\x7E]*$/
const HEX_PAIR = /^[0-9a-fA-F]{2}$/
const ISO_UTC_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?Z$/
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

// Internal control-flow signal. It never leaves this module and carries no detail about the input.
class DeltaFailure {
  constructor(readonly code: MailDeltaErrorCode) {}
}

function fail(): never { throw new DeltaFailure(UNAVAILABLE) }

// A round is over once its controller was aborted or its one absolute monotonic deadline has been reached. The timer
// alone cannot see this: synchronous work and promise microtasks run before its callback ever gets a turn.
const lapsed = (signal: AbortSignal, expires: number): boolean => signal.aborted || performance.now() >= expires

const isPlainJsonObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === null || prototype === Object.prototype
}

const utf8Length = (text: string): number => Buffer.byteLength(text, 'utf8')

function resolveLimits(overrides: Partial<MailDeltaLimits> | undefined): MailDeltaLimits {
  const limits: MailDeltaLimits = { ...DEFAULT_LIMITS }
  if (overrides === undefined) return limits
  if (typeof overrides !== 'object' || overrides === null) fail()
  for (const key of Reflect.ownKeys(overrides)) {
    const name = LIMIT_KEYS.find((candidate) => candidate === key)
    if (name === undefined) fail()
    const value: unknown = (overrides as Record<string, unknown>)[name]
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > HARD_LIMITS[name]) fail()
    limits[name] = value
  }
  return limits
}

interface ResourceCounters { limits: MailDeltaLimits; pages: number; items: number; bytes: number }
const resourceBudgets = new WeakMap<MailDeltaResourceBudget, ResourceCounters>()

// Only this module can create or inspect the counters. Reuse one token across a cursor-expiry
// fallback so work already performed still consumes the original resource allowance.
export function createMailDeltaResourceBudget(limits?: Partial<MailDeltaLimits>): MailDeltaResourceBudget {
  try {
    const resolved = resolveLimits(limits)
    const token = Object.freeze({})
    resourceBudgets.set(token, { limits: resolved, pages: 0, items: 0, bytes: 0 })
    return token
  } catch { throw new Error(UNAVAILABLE) }
}

function encodeSegment(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_SEGMENT_LENGTH || UNSAFE_TEXT.test(value)) fail()
  // encodeURIComponent leaves a segment that is exactly "." or ".." as is, and building the request
  // URL from it would resolve that segment to another resource path. A dot followed by any other
  // character is an ordinary name and stays allowed.
  if (value === '.' || value === '..') fail()
  // Throws URIError on unpaired surrogates, which the caller normalises like any other bad input.
  return encodeURIComponent(value)
}

// Strict decode of application/x-www-form style text: every "%" needs two hex digits and the
// decoded bytes must be well-formed UTF-8. A byte order mark is kept, never silently dropped.
function decodePercentEncoded(text: string): string {
  for (let at = text.indexOf('%'); at !== -1; at = text.indexOf('%', at + 3)) {
    if (!HEX_PAIR.test(text.slice(at + 1, at + 3))) fail()
  }
  try { return decodeURIComponent(text) } catch { return fail() }
}

function carriesSingleToken(search: string, wanted: string, forbidden: string): boolean {
  let matches = 0
  for (const part of search === '' ? [] : search.split('&')) {
    const separator = part.indexOf('=')
    const rawName = separator === -1 ? part : part.slice(0, separator)
    const value = separator === -1 ? '' : part.slice(separator + 1)
    // Names are compared decoded and case-folded, so an encoded or upper-case alias counts as
    // the same token and can never smuggle a second one past this check.
    const name = decodePercentEncoded(rawName).toLowerCase()
    decodePercentEncoded(value)
    if (name === forbidden) fail()
    if (name === wanted) {
      // ...but only the literal spelling is accepted as the token itself.
      if (rawName !== wanted || value === '') fail()
      matches += 1
    }
  }
  return matches === 1
}

// The exact paths that name the configured resource: the canonical one first, then the only other spellings the
// mailbox owner measured Graph returning for that very same resource, the mailbox at-sign left literal and the folder
// written as a quoted OData key. Each is built from the validated configured target alone and compared raw below, so
// nothing is learned from a returned link: no URL normalisation, percent-decoding equivalence, case folding, GUID,
// other mailbox, other folder or quoted user key can match. None of them is a prefix of another.
function pathAlternatives(mailbox: unknown, folder: unknown): string[] {
  const user = encodeSegment(mailbox)
  const key = encodeSegment(folder)
  // Only the at-sign differs; every other escape stays exactly as encoded. Without one the two spellings are the
  // same path, which is therefore listed once.
  const users = user.includes('%40') ? [user, user.replace(/%40/g, '@')] : [user]
  // A string literal escapes an embedded apostrophe by doubling it. The segment encoding leaves an apostrophe, the
  // quotes and the parentheses as they are, so the literal needs no encoding of its own.
  const keys = [`/${key}`, `('${key.replace(/'/g, "''")}')`]
  return users.flatMap((name) => keys.map((mailFolder) => `/v1.0/users/${name}/mailFolders${mailFolder}/messages/delta`))
}

// Validates an absolute Graph link against the exact paths of this round's configured resource and
// returns it unchanged. A "next" link must carry exactly one $skiptoken and no $deltatoken; a cursor
// or final link exactly one $deltatoken and no $skiptoken. Other query options are left untouched.
function validateLink(link: unknown, paths: ReadonlyArray<string>, kind: 'next' | 'delta'): string {
  if (typeof link !== 'string' || link.length < 1 || link.length > MAX_LINK_LENGTH) fail()
  if (!link.startsWith(GRAPH_ORIGIN) || !URL_SAFE_TEXT.test(link)) fail()
  const tail = link.slice(GRAPH_ORIGIN.length)
  let search: string | undefined
  for (const path of paths) {
    const resource = path.slice(1)
    if (!tail.startsWith(resource)) continue
    search = tail.slice(resource.length)
    break
  }
  if (search === undefined) fail()
  if (search !== '' && search.charCodeAt(0) !== 0x3F /* ? */) fail()
  const query = search.slice(1)
  const acceptable = kind === 'next'
    ? carriesSingleToken(query, SKIP_TOKEN, DELTA_TOKEN)
    : carriesSingleToken(query, DELTA_TOKEN, SKIP_TOKEN)
  if (!acceptable) fail()
  return link
}

// The request a validated link turns into: its raw path without /v1.0 plus its raw query.
// Nothing is regenerated, so opaque token bytes reach the transport exactly as received.
const toClientRequest = (link: string): string => link.slice(GRAPH_CLIENT_ROOT.length)

interface RoundPlan { limits: MailDeltaLimits; paths: ReadonlyArray<string>; firstRequest: string }

function planRound(target: MailDeltaTarget, cursor: string | null, limits: Partial<MailDeltaLimits> | undefined): RoundPlan {
  if (typeof target !== 'object' || target === null) fail()
  const resolved = resolveLimits(limits)
  const paths = pathAlternatives(target.mailbox, target.folder)
  // An initial round is always requested in the canonical spelling, whatever Graph may return.
  const firstRequest = cursor === null
    ? paths[0].slice('/v1.0'.length) + INITIAL_QUERY
    : toClientRequest(validateLink(cursor, paths, 'delta'))
  return { limits: resolved, paths, firstRequest }
}

const isMailboxItemId = (value: unknown): value is string =>
  typeof value === 'string' && value.length >= 1 && value.length <= MAX_ID_LENGTH && !UNSAFE_TEXT.test(value)

// Full ISO 8601 UTC date/time with optional fraction. The calendar is checked by hand because
// platform parsers accept impossible dates such as February the 30th.
function isIsoUtcDateTime(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const match = ISO_UTC_DATE_TIME.exec(value)
  if (match === null) return false
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number)
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  return day >= 1 && day <= DAYS_IN_MONTH[month - 1] + (month === 2 && leap ? 1 : 0)
}

// Reduces one provider item to its identifier and explicit kind. Anything ambiguous, such as a
// bare id or a malformed date or removal marker, fails the round; subjects, bodies and raw dates
// are never copied out.
function classifyItem(item: unknown): MailDeltaEntry {
  if (!isPlainJsonObject(item)) fail()
  const id: unknown = item.id
  if (!isMailboxItemId(id)) fail()
  const removed: unknown = item['@removed']
  if (removed !== undefined) {
    if (!isPlainJsonObject(removed) || removed.reason !== 'deleted') fail()
    return { id, kind: 'removed' }
  }
  if (item.receivedDateTime !== undefined) {
    if (!isIsoUtcDateTime(item.receivedDateTime)) fail()
    return { id, kind: 'candidate' }
  }
  if (item.isRead === true || item.isRead === false) return { id, kind: 'read-state' }
  return fail()
}

function readStatus(page: unknown): number {
  if (typeof page !== 'object' || page === null) fail()
  const status: unknown = (page as MailDeltaPage).status
  if (typeof status !== 'number' || !Number.isInteger(status)) fail()
  return status
}

async function drainPages(transport: MailDeltaTransport, signal: AbortSignal, plan: RoundPlan, used: ResourceCounters, expires: number): Promise<MailDeltaRound> {
  const visited = new Set<string>()
  const entries: MailDeltaEntry[] = []
  let request = plan.firstRequest

  for (;;) {
    if (lapsed(signal, expires) || visited.has(request) || used.pages >= plan.limits.maxPages) fail()
    const remainingBytes = plan.limits.maxBytes - used.bytes
    if (remainingBytes < 1) fail()
    visited.add(request)
    used.pages += 1
    const page: unknown = await transport(request, { method: 'GET', redirect: 'error', signal, maxBytes: remainingBytes })
    // Resolving is not the same as being in time: whatever the transport did before it settled counts too.
    if (lapsed(signal, expires)) fail()

    const status = readStatus(page)
    if (status === 410) throw new DeltaFailure(CURSOR_EXPIRED)
    if (status !== 200) fail()

    const bytes: unknown = (page as MailDeltaPage).bytes
    if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) fail()
    used.bytes += bytes
    if (used.bytes > plan.limits.maxBytes) fail()

    const body: unknown = (page as MailDeltaPage).body
    if (!isPlainJsonObject(body)) fail()
    const serialized: unknown = JSON.stringify(body)
    if (typeof serialized !== 'string' || bytes < utf8Length(serialized)) fail()

    const value: unknown = body.value
    if (!Array.isArray(value)) fail()
    // Every element counts, duplicate ids included; the length is read once so the work below is
    // bounded by the budget that was just checked.
    const count: unknown = value.length
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) fail()
    used.items += count
    if (used.items > plan.limits.maxItems) fail()

    const nextLink: unknown = body['@odata.nextLink']
    const deltaLink: unknown = body['@odata.deltaLink']
    if (nextLink !== undefined && deltaLink !== undefined) fail()
    const nextRequest = nextLink === undefined ? undefined : toClientRequest(validateLink(nextLink, plan.paths, 'next'))
    const finalLink = deltaLink === undefined ? undefined : validateLink(deltaLink, plan.paths, 'delta')
    for (let index = 0; index < count; index += 1) entries.push(classifyItem(value[index]))
    if (nextRequest !== undefined) {
      request = nextRequest
      continue
    }
    // The body and item validation above is work like any other: it is charged to the same deadline
    // before the completed round is accepted.
    if (finalLink !== undefined) {
      if (lapsed(signal, expires)) fail()
      return { entries, deltaLink: finalLink }
    }
    fail()
  }
}

// One controller, one timer and one deadline bound every page of the round. The drain is raced against the
// deadline so that a transport which ignores its signal cannot hold the round open.
async function runRound(transport: MailDeltaTransport, plan: RoundPlan, used: ResourceCounters): Promise<MailDeltaRound> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  // Absolute and monotonic: every check in the round, this one included, compares against this single instant.
  const expires = performance.now() + plan.limits.timeoutMs
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new DeltaFailure(UNAVAILABLE))
    }, plan.limits.timeoutMs)
  })
  try {
    const round = await Promise.race([drainPages(transport, controller.signal, plan, used, expires), deadline])
    // A drain that settled after the deadline can still win the race, because microtasks run before timers.
    if (lapsed(controller.signal, expires)) fail()
    return round
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

export async function fetchMailDeltaRound(target: MailDeltaTarget, cursor: string | null, transport: MailDeltaTransport, limits?: Partial<MailDeltaLimits>, resourceBudget?: MailDeltaResourceBudget): Promise<MailDeltaRound> {
  try {
    if (typeof transport !== 'function') fail()
    const plan = planRound(target, cursor, limits)
    const token = resourceBudget === undefined ? createMailDeltaResourceBudget(plan.limits) : resourceBudget
    const used = resourceBudgets.get(token)
    if (!used || (['maxPages', 'maxItems', 'maxBytes'] as const).some((key) => used.limits[key] !== plan.limits[key])) fail()
    return await runRound(transport, plan, used)
  } catch (error) {
    // Whatever was thrown (ours, a getter, serialisation, the transport) becomes a fresh error
    // holding only one of our two codes: no cause, link, token, body or input value.
    throw new Error(error instanceof DeltaFailure ? error.code : UNAVAILABLE)
  }
}

// Pure validation for reloading a durable cursor. It applies exactly the canonical target and link
// checks a resumed round applies before its first request, and nothing else: synchronous, with no
// transport, timer, abort controller or acknowledgement.
export function validateMailDeltaCursor(target: MailDeltaTarget, cursor: string): void {
  try {
    // A resumed round is only ever started from a string; null would plan an initial round instead.
    if (typeof cursor !== 'string') fail()
    planRound(target, cursor, undefined)
  } catch {
    // Same fixed error as a round, for whatever was thrown: no cause, link, token or input value.
    throw new Error(UNAVAILABLE)
  }
}
