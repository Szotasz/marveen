// EGRESSDOMAINAPPROVE1206: an agent asks for one or more domains to be opened for direct fetches (WebFetch and Bash
// curl); only the owner's approval writes them, by the server, into both lists. Before this the owner ran a local
// script in a terminal; the agents may not write the lists themselves (permission_change, locked level 1), and they
// still may not: the decision is the owner's, only the place where it is taken changes. The schedule_change pattern
// (schedule-change-approval.ts):
//   1. fileEgressDomainRequest: validates every domain (no wildcard, no bare or public-suffix-like TLD, no IP), stores
//      the canonical {domains, reason, requested_by} and opens an egress_domain approval bound to its sha256, with the
//      owner's text rendered from it. The category is reserved for the server (POST /api/approvals refuses it), so a
//      row can be neither filed with a caller's own text nor born approved.
//   2. consumeEgressDomain (registerApprovalConsumer): after an approved decision committed, in ONE transaction it
//      consumes the approval (the stored hash, once), stamps the spec row, re-hashes and re-validates the stored JSON.
//      Then it writes store/egress-allowlist.json (WebFetch) and store/egress-vendor-hosts.json "domains" (Bash curl)
//      the way the owner's script did: the domain in "domains", and an "_approved_<YYYY_MM_DD>_<domain>" note naming
//      the owner, the time, the channel and the reason.
//   3. The allowlist baseline (egress-allowlist-baseline.ts) reports every change of the allowlist to the main agent as
//      an alarm. A change this consumer wrote is recorded by its before and after sha256 on the spec row BEFORE the
//      write; the baseline treats exactly that transition (the last recorded bytes -> the bytes written here) as the
//      approved change and raises no alarm, once: the match uses the pair up, so a later repeat of the same transition
//      alarms. Any other byte, before or after, still alarms. Pending unrecorded changes are flushed (recorded and alarmed) before the read, so an approval never launders a change made in between.
//   4. sweepEgressDomainOnStart: an approval decided while the consumer could not run is consumed now; one consumed
//      without an outcome is alerted, never re-run.
// Who decides: the owner only. The approval bot's button (approval-telegram-bot.ts) or the dashboard with the owner's
// session and the hash shown; a delegated approver never (the category is not delegable, approver-access.ts).
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { getDb, createApproval, consumeApproval, registerApprovalConsumer, createAgentMessage, type Approval } from '../db.js'
import { MAIN_AGENT_ID, OWNER_NAME, STORE_DIR } from '../config.js'
import { logger } from '../logger.js'
import { canonicalJson } from './agent-create-spec.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { checkEgressAllowlistBaseline, queueAllowlistReport } from './egress-allowlist-baseline.js'
import type { ApprovalLang } from './approval-texts.js'

export const EGRESS_DOMAIN_CATEGORY = 'egress_domain'
/** A pending request expires after a day; an approval is consumed once, by the server, right after the decision. */
export const EGRESS_DOMAIN_TIMEOUT_S = 24 * 3600
export const EGRESS_DOMAIN_CONSUME_WINDOW_S = 7 * 86400
/** Marveen 6080: the first request is a ~20-domain pre-approved list (github, pypi, npm, mdn, ...). */
export const EGRESS_DOMAIN_MAX_DOMAINS = 25
export const EGRESS_DOMAIN_REASON_MAX = 300
/** As the other proposals: a looping agent must not bury the owner in requests. */
export const EGRESS_DOMAIN_MAX_OPEN_PER_REQUESTER = 3
export const EGRESS_DOMAIN_MAX_OPEN = 20

/** The owner's script's rule: lowercase labels, at least two of them, an alphabetic TLD (so no IP, no bare TLD). */
const DOMAIN_RX = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
/** A generic second level under a country code (co.uk, com.au, org.hu): opening it opens a whole registry. */
const GENERIC_SLD = new Set(['ac', 'co', 'com', 'edu', 'gov', 'net', 'org', 'or', 'ne', 'go', 'gob', 'mil', 'nic'])
/**
 * Shared-hosting suffixes (the private part of the Public Suffix List, the common ones): every tenant's site sits under
 * them, so opening the suffix opens all of them. A host under one (user.github.io) is a domain of its own and may be
 * asked for. A curated list, not the whole PSL (the install carries no PSL package): an unlisted multi-tenant suffix
 * still reaches the owner, who sees the exact name. Only suffixes whose bare name is no site worth reading on its own
 * (medium.com or wordpress.com are, so they are left to the owner's judgement).
 */
export const SHARED_HOSTING_SUFFIXES: ReadonlySet<string> = new Set([
  'github.io', 'githubusercontent.com', 'gitlab.io', 'bitbucket.io', 'codeberg.page',
  'workers.dev', 'pages.dev', 'r2.dev', 'vercel.app', 'now.sh', 'netlify.app', 'herokuapp.com',
  'appspot.com', 'web.app', 'firebaseapp.com', 'cloudfunctions.net', 'run.app', 'blogspot.com',
  'wixsite.com', 'notion.site', 'glitch.me',
  'replit.app', 'repl.co', 'onrender.com', 'fly.dev', 'railway.app', 'deno.dev', 'surge.sh', 'neocities.org',
  'ngrok.io', 'ngrok-free.app', 'ngrok.app', 'trycloudflare.com', 'loca.lt', 'serveo.net',
  'amazonaws.com', 's3.amazonaws.com', 'cloudfront.net', 'elasticbeanstalk.com', 'azurewebsites.net',
  'azureedge.net', 'blob.core.windows.net', 'cloudapp.net', 'web.core.windows.net', 'storage.googleapis.com',
  'googleusercontent.com', 'digitaloceanspaces.com', 'ondigitalocean.app', 'myshopify.com',
  'webflow.io', 'framer.app', 'carrd.co', 'readthedocs.io', 'gitbook.io', 'dyndns.org', 'duckdns.org', 'no-ip.org',
])
export const REQUESTER_RX = /^[a-z0-9_-]{1,64}$/i

export interface EgressDomainSpec { domains: string[]; reason: string; requested_by: string }

const sha256 = (v: string | Buffer): string => createHash('sha256').update(v).digest('hex')
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Why a domain cannot be opened, or null when it can. The input is taken as given: no trimming, no case folding. */
export function egressDomainProblem(d: unknown): string | null {
  if (typeof d !== 'string' || !d) return 'a domain must be a non-empty string'
  if (d.includes('*')) return `${d}: a wildcard is not allowed (a domain opens its subdomains already)`
  if (d.length > 253) return `${d.slice(0, 40)}...: longer than 253 characters`
  if (/^[0-9.]+$/.test(d) || d.includes(':') || d.startsWith('[')) return `${d}: an IP address is not allowed`
  if (/[/?#@\s]/.test(d)) return `${d}: a domain only, no scheme, path, port or user`
  if (d !== d.toLowerCase()) return `${d}: lowercase only`
  if (!DOMAIN_RX.test(d)) return `${d}: not a domain name (at least two labels, letters/digits/-, an alphabetic TLD)`
  const labels = d.split('.')
  if (labels.length === 2 && labels[1]!.length === 2 && GENERIC_SLD.has(labels[0]!)) return `${d}: a registry suffix, not a domain`
  if (SHARED_HOSTING_SUFFIXES.has(d)) return `${d}: a shared-hosting suffix (every tenant's site is under it); ask for the exact host, e.g. name.${d}`
  return null
}

/** Why the reason cannot be shown to the owner, or null. */
export function egressReasonProblem(r: unknown): string | null {
  if (typeof r !== 'string' || !r.trim()) return 'reason is required'
  if (r.trim().length > EGRESS_DOMAIN_REASON_MAX) return `reason is over ${EGRESS_DOMAIN_REASON_MAX} characters`
  // Cc control, Cf format (bidi controls, zero-width characters), Zl/Zp separators: the owner must see what was written.
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(r.trim())) return 'reason must be one line of text (no line break, control or invisible character)'
  return null
}

/** The validated, canonical domain list (sorted, deduplicated), or the first problem. */
export function egressDomainList(v: unknown): { ok: true; domains: string[] } | { ok: false; error: string } {
  if (!Array.isArray(v) || v.length === 0) return { ok: false, error: 'domains must be a non-empty array of domain names' }
  if (v.length > EGRESS_DOMAIN_MAX_DOMAINS) return { ok: false, error: `at most ${EGRESS_DOMAIN_MAX_DOMAINS} domains in one request` }
  for (const d of v) {
    const p = egressDomainProblem(d)
    if (p) return { ok: false, error: p }
  }
  return { ok: true, domains: [...new Set(v as string[])].sort() }
}

/** The owner's text: what is opened, for which lists, who asks and why (the requester's words, verbatim). */
export function renderEgressDomain(spec: EgressDomainSpec, hash: string, lang: ApprovalLang): string {
  const list = spec.domains.map((d) => `- ${d}`)
  return lang === 'hu'
    ? ['Kimenő domain engedélyezése (WebFetch és Bash-curl, az aldomainekkel együtt):', ...list,
        `Kérő ügynök: ${spec.requested_by}`, `Indok (a kérő szavai): ${spec.reason}`, `Ellenőrző kód: ${hash.slice(0, 8)}`].join('\n')
    : ['Open outbound domains (WebFetch and Bash curl, subdomains included):', ...list,
        `Requesting agent: ${spec.requested_by}`, `Reason (the requester's words): ${spec.reason}`, `Check code: ${hash.slice(0, 8)}`].join('\n')
}

export interface EgressPaths { storeDir: string }
const defaultPaths = (): EgressPaths => ({ storeDir: STORE_DIR })
const allowlistPath = (p: EgressPaths) => join(p.storeDir, 'egress-allowlist.json')
const vendorPath = (p: EgressPaths) => join(p.storeDir, 'egress-vendor-hosts.json')

/** The domains already in BOTH lists (the owner has nothing to decide for them). */
function alreadyOpen(domains: string[], paths: EgressPaths): Set<string> {
  const read = (f: string): Set<string> => {
    try {
      const j = JSON.parse(readFileSync(f, 'utf-8')) as unknown
      return new Set(isObj(j) && Array.isArray(j.domains) ? j.domains.filter((x): x is string => typeof x === 'string') : [])
    } catch { return new Set() }
  }
  const a = read(allowlistPath(paths)); const v = read(vendorPath(paths))
  return new Set(domains.filter((d) => a.has(d) && v.has(d)))
}

export function fileEgressDomainRequest(requestedBy: string, body: unknown, lang: ApprovalLang = 'hu', paths: EgressPaths = defaultPaths()): { status: number; body: Record<string, unknown> } {
  if (!isObj(body)) return { status: 400, body: { error: 'body must be {"domains": ["example.com", ...], "reason": "<one line>"}' } }
  if (!REQUESTER_RX.test(requestedBy)) return { status: 400, body: { error: 'the requester is not a valid agent name' } }
  const list = egressDomainList(body.domains)
  if (!list.ok) return { status: 400, body: { error: list.error } }
  const rp = egressReasonProblem(body.reason)
  if (rp) return { status: 400, body: { error: rp } }
  const open = alreadyOpen(list.domains, paths)
  if (open.size === list.domains.length) return { status: 409, body: { error: 'every domain is already open in both lists; nothing to approve', domains: list.domains } }
  const spec: EgressDomainSpec = { domains: list.domains, reason: (body.reason as string).trim(), requested_by: requestedBy }
  const json = canonicalJson(spec)
  const hash = sha256(json)
  const id = randomUUID()
  const now = Math.floor(Date.now() / 1000)
  // The count and the insert in one synchronous transaction (the agent_create lesson, Dani 81221).
  const filed = getDb().transaction((): boolean => {
    const rows = getDb().prepare(`
      SELECT agent_id FROM approvals WHERE category = ? AND status = 'pending' AND (timeout_at IS NULL OR timeout_at > ?)
    `).all(EGRESS_DOMAIN_CATEGORY, now) as Array<{ agent_id: string }>
    if (rows.length >= EGRESS_DOMAIN_MAX_OPEN || rows.filter((o) => o.agent_id === requestedBy).length >= EGRESS_DOMAIN_MAX_OPEN_PER_REQUESTER) return false
    createApproval({ id, agent_id: requestedBy, category: EGRESS_DOMAIN_CATEGORY, action_description: renderEgressDomain(spec, hash, lang), action_payload: null, timeout_at: now + EGRESS_DOMAIN_TIMEOUT_S, content_hash: hash })
    getDb().prepare(`
      INSERT INTO egress_domain_specs (approval_id, spec_json, content_hash, requested_by, created_at) VALUES (?, ?, ?, ?, ?)
    `).run(id, json, hash, requestedBy, now)
    return true
  })()
  if (!filed) return { status: 429, body: { error: 'Too many open egress_domain requests; wait for the owner to decide the open ones.' } }
  logger.info({ approvalId: id, requestedBy, domains: spec.domains }, 'egress_domain request filed; waiting for the owner')
  return { status: 201, body: { ok: true, approvalId: id, contentHash: hash, domains: spec.domains } }
}

/** The stored spec of a request, only while it still hashes to the approval's content hash (the post's text source). */
export function verifiedEgressDomainSpec(approval: Pick<Approval, 'id' | 'category' | 'content_hash'>): EgressDomainSpec | null {
  if (approval.category !== EGRESS_DOMAIN_CATEGORY || !approval.content_hash) return null
  const row = getDb().prepare('SELECT spec_json, content_hash FROM egress_domain_specs WHERE approval_id = ?').get(approval.id) as SpecRow | undefined
  if (!row || row.content_hash !== approval.content_hash || sha256(row.spec_json) !== row.content_hash) return null
  const spec = parseSpec(row.spec_json)
  return spec && canonicalJson(spec) === row.spec_json ? spec : null
}

function parseSpec(json: string): EgressDomainSpec | null {
  let v: unknown
  try { v = JSON.parse(json) } catch { return null }
  if (!isObj(v) || typeof v.requested_by !== 'string' || !REQUESTER_RX.test(v.requested_by)) return null
  const list = egressDomainList(v.domains)
  if (!list.ok || egressReasonProblem(v.reason)) return null
  return { domains: list.domains, reason: v.reason as string, requested_by: v.requested_by }
}

/** The stored outcome (applied, refused:..., failed:..., interrupted), null while none is recorded. */
export function egressDomainOutcome(approvalId: string): string | null {
  const row = getDb().prepare('SELECT outcome FROM egress_domain_specs WHERE approval_id = ?').get(approvalId) as { outcome: string | null } | undefined
  return row?.outcome ?? null
}

function setOutcome(approvalId: string, outcome: string): void {
  getDb().prepare('UPDATE egress_domain_specs SET outcome = ?, outcome_at = ? WHERE approval_id = ?').run(outcome, Math.floor(Date.now() / 1000), approvalId)
}

function alertMain(text: string): void {
  try { createAgentMessage('system', MAIN_AGENT_ID, text) } catch (err) { logger.error({ err }, 'egress_domain alert to the main agent failed') }
}

interface SpecRow { spec_json: string; content_hash: string }
export type EgressConsumeStep = { go: true; spec: EgressDomainSpec } | { go: false; reason: string }

/** The transaction: consume, stamp, re-check the stored JSON. Exported for the tests. */
export function consumeEgressDomainStep(approvalId: string): EgressConsumeStep {
  const db = getDb()
  return db.transaction((): EgressConsumeStep => {
    const row = db.prepare('SELECT spec_json, content_hash FROM egress_domain_specs WHERE approval_id = ?').get(approvalId) as SpecRow | undefined
    if (!row) return { go: false, reason: 'no_spec' }
    const c = consumeApproval({ id: approvalId, contentHash: row.content_hash, consumer: EGRESS_DOMAIN_CATEGORY, messageId: approvalId, windowSeconds: EGRESS_DOMAIN_CONSUME_WINDOW_S, category: EGRESS_DOMAIN_CATEGORY })
    if (!c.ok) return { go: false, reason: `consume_refused:${c.reason}` }
    const stamped = db.prepare('UPDATE egress_domain_specs SET consumed_at = ? WHERE approval_id = ? AND consumed_at IS NULL').run(Math.floor(Date.now() / 1000), approvalId).changes
    if (stamped !== 1) throw new Error('egress_domain spec already consumed while its approval was not')
    const refuse = (reason: string): EgressConsumeStep => { setOutcome(approvalId, `refused:${reason}`); return { go: false, reason } }
    if (sha256(row.spec_json) !== row.content_hash) return refuse('spec_changed')
    const spec = parseSpec(row.spec_json)
    if (!spec || canonicalJson(spec) !== row.spec_json) return refuse('spec_changed')
    return { go: true, spec }
  })()
}

/** Where the owner decided, from the decision's audit value (resolved_by: "<channel>_<mode>[:trail]"). */
export function decidedChannel(resolvedBy: string | null, lang: ApprovalLang = 'hu'): string {
  const channel = (resolvedBy ?? '').split(/[_:]/)[0] || 'dashboard'
  if (channel === 'telegram') return lang === 'hu' ? 'Telegram-jóváhagyás' : 'Telegram approval'
  if (channel === 'dashboard') return lang === 'hu' ? 'dashboard-jóváhagyás' : 'dashboard approval'
  return lang === 'hu' ? `${channel}-jóváhagyás` : `${channel} approval`
}

const pad = (n: number) => String(n).padStart(2, '0')
/** The note key and text, as the owner's script wrote them (local time). */
export function approvalNote(domain: string, now: Date, owner: string, channelWord: string, reason: string): { key: string; note: string } {
  const day = `${now.getFullYear()}_${pad(now.getMonth() + 1)}_${pad(now.getDate())}`
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`
  return { key: `_approved_${day}_${domain.replace(/[^a-z0-9]/g, '_')}`, note: `${owner} ${stamp}, ${channelWord}: ${reason}` }
}

type ListFile = Record<string, unknown> & { domains: unknown[] }
/** The list file's JSON with a "domains" array, a fresh one when the file is missing; null when it cannot be read. */
function readList(path: string, fresh: () => ListFile): { obj: ListFile; bytes: Buffer | null; mode: number | undefined } | null {
  if (!existsSync(path)) return { obj: fresh(), bytes: null, mode: undefined }
  let bytes: Buffer
  try { bytes = readFileSync(path) } catch { return null }
  let obj: unknown
  try { obj = JSON.parse(bytes.toString('utf-8')) } catch { return null }
  if (!isObj(obj)) return null
  if (obj.domains === undefined) obj.domains = []
  if (!Array.isArray(obj.domains)) return null
  let mode: number | undefined
  try { mode = statSync(path).mode & 0o777 } catch { mode = undefined }
  return { obj: obj as ListFile, bytes, mode }
}

/** The script's layout: two-space JSON, non-ASCII as is, one trailing newline. */
const listText = (obj: ListFile): string => `${JSON.stringify(obj, null, 2)}\n`

function addTo(obj: ListFile, domains: string[], notes: Array<{ key: string; note: string }>): void {
  for (const d of domains) if (!obj.domains.includes(d)) obj.domains.push(d)
  for (const n of notes) obj[n.key] = n.note
}

export interface ApplyDeps { paths: EgressPaths; now: () => Date; owner: () => string; report: (text: string) => void }
const defaultApplyDeps = (): ApplyDeps => ({ paths: defaultPaths(), now: () => new Date(), owner: () => OWNER_NAME, report: queueAllowlistReport })

/**
 * The end of the approved write: the baseline records the new bytes now (no alarm: the transition is on the spec row),
 * and the pair is used up whether or not it matched, so a write that never landed leaves nothing to match later.
 */
function settleAllowlistWrite(approvalId: string, deps: Pick<ApplyDeps, 'paths' | 'report'>): void {
  try {
    checkEgressAllowlistBaseline(deps.paths.storeDir, deps.report, new Date(), approvedAllowlistChange)
  } catch (err) {
    logger.error({ approvalId, err: err instanceof Error ? err.message : String(err) }, 'egress_domain: the allowlist baseline check failed; the watcher will report the change')
  } finally {
    getDb().prepare('UPDATE egress_domain_specs SET allowlist_used_at = ? WHERE approval_id = ? AND allowlist_used_at IS NULL')
      .run(Math.floor(Date.now() / 1000), approvalId)
  }
}

/** Writes the approved domains into both lists. Exported for the tests; the consumer is the production caller. */
export function applyEgressDomains(approvalId: string, spec: EgressDomainSpec, resolvedBy: string | null, deps: ApplyDeps = defaultApplyDeps()): string {
  const now = deps.now()
  const word = decidedChannel(resolvedBy, 'hu')
  const notes = spec.domains.map((d) => approvalNote(d, now, deps.owner(), word, spec.reason))
  // A change nobody recorded yet is recorded and alarmed FIRST, so the "before" bytes below are the recorded ones.
  checkEgressAllowlistBaseline(deps.paths.storeDir, deps.report, new Date(), approvedAllowlistChange)
  const allow = readList(allowlistPath(deps.paths), () => ({ domains: [] }))
  if (!allow) return 'failed:allowlist_unreadable'
  const vendor = readList(vendorPath(deps.paths), () => ({ hosts: [], domains: [] }))
  if (!vendor) return 'failed:vendor_hosts_unreadable'
  addTo(allow.obj, spec.domains, notes)
  addTo(vendor.obj, spec.domains, notes)
  const allowText = listText(allow.obj)
  const beforeSha = allow.bytes ? sha256(allow.bytes) : 'missing'
  // Recorded before the write: the baseline check that sees the new bytes must find them here.
  getDb().prepare('UPDATE egress_domain_specs SET allowlist_before_sha = ?, allowlist_after_sha = ? WHERE approval_id = ?')
    .run(beforeSha, sha256(Buffer.from(allowText, 'utf-8')), approvalId)
  try {
    atomicWriteFileSync(allowlistPath(deps.paths), allowText, allow.mode !== undefined ? { mode: allow.mode } : {})
  } finally {
    settleAllowlistWrite(approvalId, deps)
  }
  try {
    atomicWriteFileSync(vendorPath(deps.paths), listText(vendor.obj), vendor.mode !== undefined ? { mode: vendor.mode } : {})
  } catch (err) {
    logger.error({ approvalId, err: err instanceof Error ? err.message : String(err) }, 'egress_domain: the WebFetch list is written, the Bash list is NOT')
    return 'failed:vendor_hosts_write'
  }
  return 'applied'
}

/**
 * The approved transition of the allowlist the baseline saw (previous recorded sha -> current sha), or null. Only a
 * row this consumer stamped matches, and only the exact pair: any other byte before or after is no approved change.
 * One use: the lookup IS the use (one UPDATE), so the same pair a second time (the approved bytes put back after a
 * restore, say) finds nothing and alarms.
 */
export function approvedAllowlistChange(previousSha: string, currentSha: string): { approvalId: string; domains: string[] } | null {
  const row = getDb().prepare(`
    UPDATE egress_domain_specs SET allowlist_used_at = ?
    WHERE approval_id = (
      SELECT approval_id FROM egress_domain_specs
      WHERE consumed_at IS NOT NULL AND allowlist_used_at IS NULL AND allowlist_before_sha = ? AND allowlist_after_sha = ?
      ORDER BY consumed_at DESC LIMIT 1
    )
    RETURNING approval_id, spec_json
  `).get(Math.floor(Date.now() / 1000), previousSha, currentSha) as { approval_id: string; spec_json: string } | undefined
  if (!row) return null
  const spec = parseSpec(row.spec_json)
  return spec ? { approvalId: row.approval_id, domains: spec.domains } : null
}

/** The fixed-shape notice for an applied request: the validated domains only, never the requester's words. */
export function egressAppliedMessage(approvalId: string, domains: string[]): string {
  return `[egress_domain jóváhagyva] id:${approvalId} A gazda jóváhagyta, a szerver beírta mindkét listába (WebFetch és Bash-curl): ${domains.join(', ')}`
}

/** The egress_domain consumer: called after an approved decision of this category committed. */
export function consumeEgressDomain(approval: Approval, deps?: ApplyDeps): void {
  if (approval.category !== EGRESS_DOMAIN_CATEGORY || approval.status !== 'approved') return
  const step = consumeEgressDomainStep(approval.id)
  if (!step.go) {
    if (!step.reason.startsWith('consume_refused:already_consumed')) {
      alertMain(`Az egress_domain jóváhagyott kérése (${approval.id}) nem futott le: ${step.reason}. Egyik lista sem változott.`)
    }
    return
  }
  let outcome: string
  try {
    outcome = applyEgressDomains(approval.id, step.spec, approval.resolved_by, deps)
  } catch (err) {
    outcome = `failed:exception:${err instanceof Error ? err.message : String(err)}`
  }
  setOutcome(approval.id, outcome)
  if (outcome === 'applied') {
    logger.info({ approvalId: approval.id, domains: step.spec.domains }, 'egress_domain applied from an approved request')
    alertMain(egressAppliedMessage(approval.id, step.spec.domains))
    if (step.spec.requested_by !== MAIN_AGENT_ID && step.spec.requested_by !== 'unknown') {
      try { createAgentMessage('system', step.spec.requested_by, egressAppliedMessage(approval.id, step.spec.domains)) } catch (err) {
        logger.error({ err, approvalId: approval.id }, 'egress_domain: the requester could not be told')
      }
    }
    return
  }
  logger.error({ approvalId: approval.id, outcome }, 'egress_domain: approved, but NOT applied')
  alertMain(`Az egress_domain jóváhagyott kérése (${approval.id}: ${step.spec.domains.join(', ')}) nem íródott be: ${outcome}. Nézd meg a store/egress-allowlist.json és a store/egress-vendor-hosts.json fájlt.`)
}

let registered = false
export function registerEgressDomainConsumer(): void {
  if (registered) return
  registerApprovalConsumer(EGRESS_DOMAIN_CATEGORY, (a) => consumeEgressDomain(a))
  registered = true
}

export function sweepEgressDomainOnStart(): { consumed: number; interrupted: number } {
  const db = getDb()
  const pending = db.prepare(`
    SELECT a.* FROM approvals a JOIN egress_domain_specs s ON s.approval_id = a.id
    WHERE a.category = ? AND a.status = 'approved' AND a.consumed_at IS NULL AND s.consumed_at IS NULL
  `).all(EGRESS_DOMAIN_CATEGORY) as Approval[]
  const interrupted = db.prepare('SELECT approval_id FROM egress_domain_specs WHERE consumed_at IS NOT NULL AND outcome IS NULL').all() as Array<{ approval_id: string }>
  for (const r of interrupted) {
    settleAllowlistWrite(r.approval_id, defaultApplyDeps())
    setOutcome(r.approval_id, 'interrupted')
    alertMain(`Az egress_domain jóváhagyott kérése (${r.approval_id}) a fogyasztás után megszakadt (újraindulás). Nem futtatom újra: nézd meg a két listát, és ha kell, kérd újra.`)
  }
  for (const a of pending) consumeEgressDomain(a)
  return { consumed: pending.length, interrupted: interrupted.length }
}
