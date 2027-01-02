import type http from 'node:http'
import { getDb } from '../../db.js'
import { MAIN_AGENT_ID } from '../../config.js'
import { closePromise, createPromise, listPromises, MAX_OPEN_PROMISES_PER_AGENT, PromiseLimitError, type PromiseCloseStatus, type PromiseFilters, type PromiseRow, type PromiseStatus } from '../../promises.js'
import { identityDenialBody } from '../auth-gate.js'
import { json, methodNotAllowed, readBodyOrRefuse } from '../http-helpers.js'
import { logger } from '../../logger.js'
import type { RouteContext } from './types.js'

// Promise log v1 -- the HTTP half (domain: src/promises.ts).
//
//   POST /api/promises                      record a promise         -> 201 {promise}
//                                                                    (429 at the caller's open-promise cap)
//   GET  /api/promises[?agent=&status=]     list                    -> 200 PromiseRow[]
//   PUT  /api/promises/:id                  close (done|withdrawn)  -> 200 {promise}
//
// There is no single-promise GET, no edit, no reopen and no DELETE: a promise is
// written once and closed once. Nothing is ever inferred from text; the only way
// a promise exists is an explicit POST.
//
// WHO a promise belongs to is the AUTHENTICATED caller, never something the
// request says:
//   - a per-agent credential (ctx.auth.tokenAgent) is the promiser, and the only
//     agent that may close its promise. It overrides ctx.auth.agent and any
//     X-Agent-Id header; the body's agent / agent_id / from are ignored.
//   - the shared dashboard credential acts as MAIN_AGENT_ID. On this lane a
//     non-empty X-Agent-Id that names anything else is refused (403). That
//     refusal only stops an honest caller: X-Agent-Id is self-declared, so a
//     nonmain agent holding the shared token can still act as the main agent by
//     naming it or by sending no header. On an install without AGENT_TOKENS a
//     nonmain agent cannot file promises under its own name at all.
//   - a browser session (the owner's dashboard) is read-only, and so is every
//     other principal kind.
// The gate (auth-gate.ts) confines a per-agent token to these three (method,
// path) pairs. Ownership itself is decided HERE and, for a close, atomically in
// closePromise -- so a missing row is a 404 and a foreign row a 403.
//
// Order of the checks: principal, then identity, then the id and the body (or the
// query), and only then the lookup and the write. Nothing is written on any error.

const COLLECTION_PATH = '/api/promises'
// One raw segment, undecoded: a malformed id is this route's 400, not the gate's 403.
const ITEM_PATH_RE = /^\/api\/promises\/([^/]+)$/
const PROMISE_ID_RE = /^[0-9a-f]{8}$/
const AGENT_FILTER_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
const CARD_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

const STATUSES: readonly PromiseStatus[] = ['open', 'done', 'withdrawn']
const CLOSE_STATUSES: readonly PromiseCloseStatus[] = ['done', 'withdrawn']

// Text limits, in UTF-8 bytes, measured AFTER the trim.
const MAX_TO_WHOM_BYTES = 256
const MAX_WHAT_BYTES = 8192
const MAX_CLOSE_REASON_BYTES = 2000
// 9999-12-31T23:59:59Z. A deadline is a JSON number of UTC Unix SECONDS; a
// millisecond timestamp lies past this and is refused, never re-scaled.
const MAX_DUE_AT = 253402300799
// A newly filed promise may not already be overdue: the smallest accepted due_at
// is the server clock minus this grace, which absorbs ordinary clock skew and
// request delay. An inclusive margin: now-60 is accepted, now-61 is not.
const DUE_AT_PAST_GRACE_SECONDS = 60
const MAX_BODY_BYTES = 65536
// A caller-supplied name echoed in a 403 reason is cut to this, whatever its length.
const REASON_NAME_MAX = 64

// Ignored on purpose: callers that name themselves send them, but they are never
// an attribution or an authorization input. Any other unknown member is a 400.
const IGNORED_IDENTITY_FIELDS: readonly string[] = ['agent', 'agent_id', 'from']
const POST_FIELDS: readonly string[] = ['to_whom', 'what', 'due_at', 'card_id', ...IGNORED_IDENTITY_FIELDS]
const PUT_FIELDS: readonly string[] = ['status', 'close_reason', ...IGNORED_IDENTITY_FIELDS]
const QUERY_KEYS: readonly string[] = ['agent', 'status']

type Body = Record<string, unknown>
type Principal = NonNullable<RouteContext['auth']>

const invalid = (res: http.ServerResponse, field: string): void =>
  json(res, { error: 'Invalid promise request', field }, 400)

const principalDenied = (res: http.ServerResponse): void =>
  json(res, { error: 'Promise access is not allowed for this principal', rule: 'promise-principal' }, 403)

const clip = (name: string): string => (name.length > REASON_NAME_MAX ? `${name.slice(0, REASON_NAME_MAX)}…` : name)

/** The 403 for a caller acting as someone it is not. Logs the agent and the rule: never a header value or a token. */
function identityRefused(ctx: RouteContext, agent: string, reason: string): void {
  logger.warn({ agent, rule: 'agent-identity-binding', method: ctx.method, path: ctx.path }, 'promise log: identity mismatch refused (403)')
  json(ctx.res, identityDenialBody(agent, MAIN_AGENT_ID, reason), 403)
}

/**
 * A required text field: a string that is non-empty once trimmed, carries no NUL,
 * and is at most `maxBytes` of UTF-8 once trimmed. Interior newlines and every
 * other character are kept as sent. Null when it fails.
 */
function textField(value: unknown, maxBytes: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.includes('\u0000')) return null
  return Buffer.byteLength(trimmed, 'utf8') > maxBytes ? null : trimmed
}

/** The first body member that is neither a known field nor an ignored identity field. */
function firstUnknownKey(body: Body, accepted: readonly string[]): string | undefined {
  return Object.keys(body).find((key) => !accepted.includes(key))
}

/** The first raw X-Agent-Id header value, trimmed; '' when there is none. */
function claimedAgentHeader(req: http.IncomingMessage): string {
  const raw = req.headers['x-agent-id']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? first.trim() : ''
}

/**
 * The body as a JSON object. 413 and an interrupted body keep readBodyOrRefuse's
 * own answers; JSON that is empty, invalid, or not an object is this route's 400
 * with field "body". Null once a response has been written.
 */
async function readObjectBody(ctx: RouteContext): Promise<Body | null> {
  const raw = await readBodyOrRefuse(ctx.req, ctx.res, { maxBytes: MAX_BODY_BYTES })
  if (raw === null) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.toString('utf8'))
  } catch {
    invalid(ctx.res, 'body')
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    invalid(ctx.res, 'body')
    return null
  }
  return parsed as Body
}

/** GET /api/promises -- the one read operation. */
function handleList(ctx: RouteContext, auth: Principal): boolean {
  const { res, url } = ctx
  if (auth.kind !== 'token' && auth.kind !== 'session') {
    principalDenied(res)
    return true
  }

  // A per-agent credential sees its own promises only: `agent` may name itself or
  // be left out. The shared credential and an owner session see every agent, and
  // may narrow with `agent`. A session's username is never an agent identity.
  const agentRaw = url.searchParams.get('agent')
  const filters: PromiseFilters = { status: 'open' }
  const ownName = auth.kind === 'token' ? auth.tokenAgent : undefined
  if (ownName) {
    if (agentRaw !== null && agentRaw !== ownName) {
      identityRefused(ctx, ownName, `the calling agent may list only its own promises, not agent '${clip(agentRaw)}'s`)
      return true
    }
    // The authenticated name, whatever its spelling: it is not request input.
    filters.agent = ownName
  }

  // A filter this route does not read is not a harmless extra: an unknown key
  // would return every promise with a 200. Unknown, repeated and empty are each
  // a 400 that names the key.
  const unknownKey = [...url.searchParams.keys()].find((key) => !QUERY_KEYS.includes(key))
  if (unknownKey !== undefined) {
    invalid(res, unknownKey)
    return true
  }
  for (const key of QUERY_KEYS) {
    const values = url.searchParams.getAll(key)
    if (values.length > 1 || (values.length === 1 && values[0] === '')) {
      invalid(res, key)
      return true
    }
  }
  const statusRaw = url.searchParams.get('status')
  if (statusRaw !== null && !STATUSES.includes(statusRaw as PromiseStatus)) {
    invalid(res, 'status')
    return true
  }
  // For everyone else `agent` is free-form input, so it has to look like an agent id.
  if (!ownName && agentRaw !== null) {
    if (!AGENT_FILTER_RE.test(agentRaw)) {
      invalid(res, 'agent')
      return true
    }
    filters.agent = agentRaw
  }
  if (statusRaw !== null) filters.status = statusRaw as PromiseStatus

  json(res, listPromises(getDb(), filters))
  return true
}

/** POST /api/promises (rawId null) and PUT /api/promises/:id. */
async function handleWrite(ctx: RouteContext, auth: Principal, rawId: string | null): Promise<boolean> {
  const { res } = ctx
  if (auth.kind !== 'token') {
    principalDenied(res)
    return true
  }

  // Who the caller is. A per-agent credential is final: no header renames or
  // blocks it. The shared credential is the main agent -- unless the advisory
  // header claims a nonmain agent: that is a sub-agent on the shared token, which
  // is refused rather than filed under the main agent's name. The refusal only
  // stops an honest caller: X-Agent-Id is self-declared.
  let caller: string
  if (auth.tokenAgent) {
    caller = auth.tokenAgent
  } else {
    const claimed = claimedAgentHeader(ctx.req)
    if (claimed && claimed !== MAIN_AGENT_ID) {
      identityRefused(ctx, MAIN_AGENT_ID, `the shared dashboard token acts only as '${MAIN_AGENT_ID}' here and its X-Agent-Id names '${clip(claimed)}'; a nonmain agent must use its own per-agent credential`)
      return true
    }
    caller = MAIN_AGENT_ID
  }

  // PUT: the id in the path, judged before the body is read. A well-formed id
  // that does not exist is a 404 once the request is otherwise valid.
  let id: string | null = null
  if (rawId !== null) {
    if (!PROMISE_ID_RE.test(rawId)) {
      invalid(res, 'id')
      return true
    }
    id = rawId
  }

  const body = await readObjectBody(ctx)
  if (body === null) return true
  const unknownKey = firstUnknownKey(body, id === null ? POST_FIELDS : PUT_FIELDS)
  if (unknownKey !== undefined) {
    invalid(res, unknownKey)
    return true
  }

  // One clock reading per successful mutation: created_at and updated_at of a new
  // promise, updated_at of a close. Never a timestamp from the request.
  const now = Math.floor(Date.now() / 1000)

  if (id === null) {
    const toWhom = textField(body.to_whom, MAX_TO_WHOM_BYTES)
    if (toWhom === null) { invalid(res, 'to_whom'); return true }
    const what = textField(body.what, MAX_WHAT_BYTES)
    if (what === null) { invalid(res, 'what'); return true }
    // A JSON number only. A string, a fraction, a negative, an unsafe integer and
    // anything past 9999 are not. No unit is guessed and no date text is parsed.
    // A newly filed promise may not already be overdue: a valid safe integer must
    // also be at least now minus the grace, so an ancient or zero deadline is a
    // 400 here (older rows and fixtures in the table are untouched).
    const dueAt = body.due_at
    if (
      typeof dueAt !== 'number' || !Number.isSafeInteger(dueAt) || dueAt < 0 || dueAt > MAX_DUE_AT ||
      dueAt < now - DUE_AT_PAST_GRACE_SECONDS
    ) {
      invalid(res, 'due_at')
      return true
    }
    // Absent or null: no reference. Anything else is an exact id, with no trim, no
    // case change and no check that the card exists (a loose reference).
    const rawCard = body.card_id
    let cardId: string | null = null
    if (rawCard !== undefined && rawCard !== null) {
      if (typeof rawCard !== 'string' || !CARD_ID_RE.test(rawCard)) {
        invalid(res, 'card_id')
        return true
      }
      cardId = rawCard
    }
    // At the per-agent open-promise cap: a 429 with a fixed body, nothing written.
    // Only the cap is caught here -- every other failure is storage's, and is thrown
    // to the server handler. The cap belongs to `caller`, the authenticated agent:
    // nothing in the request can move it to another agent. No Retry-After: the
    // capacity frees up when a promise closes, not at any known time.
    let promise: PromiseRow
    try {
      promise = createPromise(getDb(), { agent: caller, to_whom: toWhom, what, due_at: dueAt, card_id: cardId }, now)
    } catch (err) {
      if (!(err instanceof PromiseLimitError)) throw err
      json(res, { error: 'Open promise limit reached', rule: 'promise-open-limit', limit: MAX_OPEN_PROMISES_PER_AGENT }, 429)
      return true
    }
    json(res, { promise }, 201)
    return true
  }

  const status = body.status
  if (typeof status !== 'string' || !CLOSE_STATUSES.includes(status as PromiseCloseStatus)) { invalid(res, 'status'); return true }
  const closeReason = textField(body.close_reason, MAX_CLOSE_REASON_BYTES)
  if (closeReason === null) { invalid(res, 'close_reason'); return true }

  const result = closePromise(getDb(), id, caller, status as PromiseCloseStatus, closeReason, now)
  switch (result.kind) {
    case 'closed':
    case 'unchanged':
      // An exact repeat answers 200 with the row as it is: closing is idempotent.
      json(res, { promise: result.promise })
      return true
    case 'not_found':
      json(res, { error: 'Promise not found' }, 404)
      return true
    case 'forbidden':
      // No main-agent override: only the agent that made the promise closes it.
      identityRefused(ctx, caller, `only the agent that made promise '${id}' may close it, and the calling agent is '${caller}'`)
      return true
    case 'conflict':
      json(res, { error: 'Promise already closed' }, 409)
      return true
  }
}

export async function tryHandlePromises(ctx: RouteContext): Promise<boolean> {
  const { res, path, method } = ctx

  const isCollection = path === COLLECTION_PATH
  const item = isCollection ? null : ITEM_PATH_RE.exec(path)
  // Not ours: /api/promisesx, or more (or no) segments after /api/promises/.
  if (!isCollection && item === null) return false

  // Authenticate before the method is dispatched (normally the gate's own 401).
  const auth = ctx.auth
  if (!auth) {
    json(res, { error: 'Unauthorized' }, 401)
    return true
  }
  // An authenticated caller with an unsupported method gets the 405 first, before
  // any check on whether its kind may use the supported ones.
  if (isCollection ? method !== 'GET' && method !== 'POST' : method !== 'PUT') {
    methodNotAllowed(res, method, isCollection ? ['GET', 'POST'] : ['PUT'])
    return true
  }

  if (isCollection && method === 'GET') return handleList(ctx, auth)
  return handleWrite(ctx, auth, item === null ? null : item[1]!)
}
