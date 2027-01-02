// GSETTINGGROMZO1220: the owner's work folder (OWNER_DRIVE_FOLDER) set or cleared, or one agent put on
// AGENT_TOKENS_FOR or taken off it (AGENTTOKENS1104), or NOTIFY_GROMZO between off, fallback and on
// (NOTIFYGROMZOPROPOSE1224, SLACKNOTIFYON1228), or SCHEDULED_DELIVERY_CHANNEL to the owner's Gromzo DM and back (SCHEDGROMZO1224),
// or DRIVE_WORK_WITHOUT_ASKING between off, on and subfolders (DRIVEALTALANOS1229),
// or one web login's program and lock (VAULT_PROGRAM_LOGIN, web-login-change.ts), or the secrets one agent may read
// (VAULT_ACL, vault-readers-change.ts), or named agents' own note memory (AGENT_MEMORY_ISOLATION,
// memory-isolation-change.ts), on a Gromzo approval card, and written by the server. The
// schedule_change pattern (schedule-change-approval.ts), with the voice_action Gromzo post:
//   1. fileSettingChange: only on an install with Gromzo; validates the key and the change, stores the canonical
//      {key, from, to, requested_by} (AGENT_TOKENS_FOR: {key, op, agent, requested_by}) and opens a
//      setting_change approval bound to its sha256, with the owner's text
//      rendered from it; posts it to the owner's Gromzo app. One open proposal per key.
//   2. consumeSettingChange (registerApprovalConsumer): after an approved decision committed (only a Gromzo decision can
//      approve this category: db.ts GROMZO_ONLY_APPROVAL_CATEGORIES), in ONE transaction it consumes the approval (the
//      stored hash, once, within 24 hours of the approval), stamps the spec row, re-hashes the stored JSON, re-checks
//      its content, refuses an unreadable overrides file and a value changed since the filing. Then it writes.
//      An AGENT_TOKENS_FOR change is worked out here from the list as it is now, with the filing's checks run again:
//      a name added or taken off in the meantime is kept. A SCHEDULED_DELIVERY_CHANNEL change is worked out again too
//      (planScheduledDelivery), and written only when it is still the one the owner was shown.
//   3. sweepSettingChangeOnStart: an approval decided while the consumer could not run goes through the same step now;
//      one consumed without an outcome is alerted (saying whether the write happened), never re-run.
// The write deliberately skips the Settings route's loosens/owner-credential check (routes/settings.ts): a hash-bound
// request that only the owner's Gromzo decision can approve stands in for it.
import { createHash, randomUUID } from 'node:crypto'
import { getDb, createApproval, consumeApproval, registerApprovalConsumer, createAgentMessage, logConfigChange, type Approval } from '../db.js'
import { MAIN_AGENT_ID } from '../config.js'
import { logger } from '../logger.js'
import { getEffectiveSettingValue, getOverridesFileState, setOverride, clearOverride } from '../settings-store.js'
import { setStoreWriteActor } from '../store-watcher.js'
import { canonicalJson } from './agent-create-spec.js'
import { postApprovalToGromzo } from './agent-create-gromzo.js'
import { AGENT_TOKENS_KEY, DRIVE_WORK_KEY, NOTIFY_GROMZO_KEY, SCHEDULED_DELIVERY_KEY, SETTING_CHANGE_CATEGORY, SETTING_CHANGE_KEY, driveWorkValueNow, isDriveWorkValue, isNotifyGromzoValue, settingChangeSpecProblem, renderSettingChange, type AgentTokensChangeSpec, type ScheduledDeliveryOp, type SettingChangeSpec } from './setting-change-spec.js'
import { GROMZO_OWNER_DELIVERY } from './scheduled-delivery-gromzo.js'
import { countGromzoDelivery, parseDeliveryDefault } from './schedule-runner.js'
import { mainGromzoPrimaryReady } from './main-gromzo-launch.js'
import { isOnAgentTokensFor, planAgentTokensChange } from './agent-tokens-for.js'
import { isRequesterName } from './permission-change-spec.js'
import type { ApprovalLang } from './approval-texts.js'
import { normalizeLoginProgram } from './vault-program-login.js'
import { PROGRAM_LOGIN_KEY, applyWebLoginChange, isWebLoginChangeDone, planWebLoginChange, replanWebLoginChange, webLoginChangeAppliedMessage, webLoginChangeLog } from './web-login-change.js'
import { VAULT_READERS_KEY, applyVaultReaders, isVaultReadersDone, planVaultReaders, replanVaultReaders, vaultReadersAppliedMessage, vaultReadersLog } from './vault-readers-change.js'
import { MEMORY_ISOLATION_KEY, applyMemoryIsolation, memoryIsolationAppliedMessage, memoryIsolationLog, memoryIsolationMissing, planMemoryIsolation, replanMemoryIsolation } from './memory-isolation-change.js'

export { AGENT_TOKENS_KEY, DRIVE_WORK_KEY, NOTIFY_GROMZO_KEY, SCHEDULED_DELIVERY_KEY, SETTING_CHANGE_CATEGORY, SETTING_CHANGE_KEY, renderSettingChange, type SettingChangeSpec } from './setting-change-spec.js'
/** The owner decides at his own pace, as voice_action. */
export const SETTING_CHANGE_TIMEOUT_S = 24 * 3600
/** Samu F4: an approval is applied within 24 hours of the APPROVAL (consumeApproval counts from resolved_at). */
export const SETTING_CHANGE_CONSUME_WINDOW_S = 24 * 3600

const sha256 = (v: string): string => createHash('sha256').update(v, 'utf8').digest('hex')
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

type GromzoPost = (approval: Approval, lang: ApprovalLang) => Promise<unknown>
const defaultPost: GromzoPost = (approval, lang) => postApprovalToGromzo(approval, lang)

/** The effective value as the filing and the consumer compare it: '' when unset (Samu F6; an overrides-only key's
 *  .env line never counts, settings-store.ts envLayer). NOTIFY_GROMZO: trimmed, and an empty one is off, as notify.ts
 *  and the registry read it. SCHEDULED_DELIVERY_CHANNEL: trimmed, as its parser reads it. DRIVE_WORK_WITHOUT_ASKING:
 *  as the gate reads it (calendar-invite-gate.py _override_is), anything but on and subfolders is off. */
export function currentSettingValue(key: string): string {
  const value = String(getEffectiveSettingValue(key))
  if (key === DRIVE_WORK_KEY) return driveWorkValueNow(value)
  if (key === SCHEDULED_DELIVERY_KEY) return value.trim()
  return key === NOTIFY_GROMZO_KEY ? value.trim() || 'off' : value
}

/** The value SCHEDULED_DELIVERY_CHANNEL had before the last applied move to Gromzo; null when that move is not the
 *  setting's last logged change (or its log row is gone), so a later decision of the owner is never undone. */
function deliveryBeforeGromzo(): string | null {
  const last = getDb().prepare('SELECT new_value, actor FROM config_change_log WHERE key = ? ORDER BY created_at DESC, id DESC LIMIT 1').get(SCHEDULED_DELIVERY_KEY) as { new_value: string | null; actor: string } | undefined
  const id = /^approval:([0-9a-f-]{36}):/.exec(last?.actor ?? '')?.[1]
  if (!id || last?.new_value !== GROMZO_OWNER_DELIVERY) return null
  const row = getDb().prepare("SELECT spec_json, content_hash FROM setting_change_specs WHERE approval_id = ? AND outcome = 'applied'").get(id) as SpecRow | undefined
  if (!row || sha256(row.spec_json) !== row.content_hash) return null
  const spec = JSON.parse(row.spec_json) as SettingChangeSpec
  return settingChangeSpecProblem(spec) === null && spec.key === SCHEDULED_DELIVERY_KEY && spec.op === 'gromzo' ? spec.from : null
}

/** Where a gromzo or a restore goes from and to, from the settings as they are now; run at the filing and again at the
 *  approval. The values come from here alone, never from the requester. */
function planScheduledDelivery(op: ScheduledDeliveryOp): { ok: true; from: string; to: string } | { ok: false; code: string; message: string } {
  if ((process.env[SCHEDULED_DELIVERY_KEY] ?? '').trim() !== '') return { ok: false, code: 'env_overrides', message: `${SCHEDULED_DELIVERY_KEY} is set in the dashboard's own environment, which wins over the setting: a change here would have no effect.` }
  const from = currentSettingValue(SCHEDULED_DELIVERY_KEY)
  if (op === 'gromzo') {
    if (from === GROMZO_OWNER_DELIVERY) return { ok: false, code: 'no_change', message: 'The scheduled results go to the Gromzo owner DM already.' }
    if (from !== '' && parseDeliveryDefault(from) === null) return { ok: false, code: 'owner_session_only', message: `${SCHEDULED_DELIVERY_KEY} holds a value the scheduler does not know; only the owner changes that, on the Settings page.` }
    if (!mainGromzoPrimaryReady(MAIN_AGENT_ID)) return { ok: false, code: 'main_gromzo_not_ready', message: 'The main agent has no working Gromzo channel, so the results would not arrive there.' }
    return { ok: true, from, to: GROMZO_OWNER_DELIVERY }
  }
  if (from !== GROMZO_OWNER_DELIVERY) return { ok: false, code: 'no_change', message: 'The scheduled results do not go to the Gromzo owner DM now.' }
  const to = deliveryBeforeGromzo()
  if (to === null) return { ok: false, code: 'no_restore_point', message: 'The setting was changed by something else since the last approved move to Gromzo (or its log row is gone); only the owner changes it, on the Settings page.' }
  return { ok: true, from, to }
}

/** The proposal a body with one of the four keys asks for, checked against the settings now; else the answer to refuse it with. */
function proposedSpec(requestedBy: string, body: Record<string, unknown>): { spec: SettingChangeSpec } | { status: number; error: string; message?: string } {
  if (body.key === PROGRAM_LOGIN_KEY) {
    const { op, entry } = body
    if ((op !== 'on' && op !== 'off' && op !== 'unlock') || typeof entry !== 'string' || (op === 'on') !== (body.program !== undefined)) return { status: 400, error: `${PROGRAM_LOGIN_KEY} takes op on (with a program), off or unlock, and the entry` }
    const program = op === 'on' ? normalizeLoginProgram(body.program) : null
    if (op === 'on' && !program) return { status: 400, error: 'program must have exactly path (a full path), sha256, args, wrongCode and notSentCode (two different exit codes, 1 to 125, notSentCode not 1 or 2)' }
    const plan = planWebLoginChange(op, entry, program, requestedBy)
    if (!plan.ok) return { status: plan.code === 'unknown_entry' ? 404 : 409, error: plan.code, message: plan.message }
    const problem = settingChangeSpecProblem(plan.spec)
    return problem ? { status: 400, error: problem } : { spec: plan.spec }
  }
  if (body.key === VAULT_READERS_KEY) {
    const { agent, secrets } = body
    if (typeof agent !== 'string' || !Array.isArray(secrets) || !secrets.every((s) => typeof s === 'string')) return { status: 400, error: `${VAULT_READERS_KEY} takes agent and secrets, the whole new list of secret names (empty for none)` }
    const plan = planVaultReaders(agent, secrets, requestedBy)
    if (!plan.ok) return { status: plan.code === 'unknown_agent' || plan.code === 'unknown_secret' ? 404 : 409, error: plan.code, message: plan.message }
    const problem = settingChangeSpecProblem(plan.spec)
    return problem ? { status: 400, error: problem } : { spec: plan.spec }
  }
  if (body.key === MEMORY_ISOLATION_KEY) {
    const { op, agents } = body
    if ((op !== 'on' && op !== 'off') || !Array.isArray(agents) || !agents.every((a) => typeof a === 'string')) return { status: 400, error: `${MEMORY_ISOLATION_KEY} takes op on or off, and agents, the list of agent names` }
    const plan = planMemoryIsolation(op, agents, requestedBy)
    if (!plan.ok) return { status: plan.code === 'unknown_agent' ? 404 : 409, error: plan.code, message: plan.message }
    const problem = settingChangeSpecProblem(plan.spec)
    return problem ? { status: 400, error: problem } : { spec: plan.spec }
  }
  if (body.key === AGENT_TOKENS_KEY) {
    const spec = { key: AGENT_TOKENS_KEY, op: body.op, agent: typeof body.agent === 'string' ? body.agent.trim().toLowerCase() : body.agent, requested_by: requestedBy } as AgentTokensChangeSpec
    const problem = settingChangeSpecProblem(spec)
    if (problem) return { status: 400, error: problem }
    const plan = planAgentTokensChange(spec.op, spec.agent)
    return plan.ok ? { spec } : { status: plan.code === 'agent_refused' || plan.code === 'unknown_agent' ? 400 : 409, error: plan.code, message: plan.message }
  }
  if (body.key === NOTIFY_GROMZO_KEY) {
    const to = typeof body.value === 'string' ? body.value.trim() : ''
    if (!isNotifyGromzoValue(to)) return { status: 400, error: `${NOTIFY_GROMZO_KEY} can be proposed as off, fallback or on only` }
    const from = currentSettingValue(NOTIFY_GROMZO_KEY)
    // a value the registry does not know is not overwritten
    if (!isNotifyGromzoValue(from)) return { status: 409, error: 'owner_session_only', message: `${NOTIFY_GROMZO_KEY} is neither off, fallback nor on now; only the owner changes that, on the Settings page.` }
    if (to === from) return { status: 409, error: 'no_change', message: 'The proposed value is the current one.' }
    const spec: SettingChangeSpec = { key: NOTIFY_GROMZO_KEY, from, to, requested_by: requestedBy }
    const problem = settingChangeSpecProblem(spec)
    return problem ? { status: 400, error: problem } : { spec }
  }
  if (body.key === DRIVE_WORK_KEY) {
    const to = typeof body.value === 'string' ? body.value.trim() : ''
    if (!isDriveWorkValue(to)) return { status: 400, error: `${DRIVE_WORK_KEY} can be proposed as off, on or subfolders only` }
    const from = driveWorkValueNow(currentSettingValue(DRIVE_WORK_KEY))
    if (to === from) return { status: 409, error: 'no_change', message: 'The proposed value is the current one.' }
    return { spec: { key: DRIVE_WORK_KEY, from, to, requested_by: requestedBy } }
  }
  if (body.key === SCHEDULED_DELIVERY_KEY) {
    if ((body.op !== 'gromzo' && body.op !== 'restore') || body.value !== undefined) return { status: 400, error: `${SCHEDULED_DELIVERY_KEY} takes op gromzo or restore, and no value` }
    const plan = planScheduledDelivery(body.op)
    if (!plan.ok) return { status: 409, error: plan.code, message: plan.message }
    const count = countGromzoDelivery(parseDeliveryDefault(body.op === 'gromzo' ? plan.from : plan.to))
    const spec: SettingChangeSpec = { key: SCHEDULED_DELIVERY_KEY, op: body.op, from: plan.from, to: plan.to, ...count, requested_by: requestedBy }
    const problem = settingChangeSpecProblem(spec)
    return problem ? { status: 400, error: problem } : { spec }
  }
  if (typeof body.value !== 'string') return { status: 400, error: 'value must be a folder id, or empty to clear' }
  const to = body.value.trim()
  const from = currentSettingValue(SETTING_CHANGE_KEY)
  if (to === from) return { status: 409, error: 'no_change', message: 'The proposed value is the current one.' }
  const spec: SettingChangeSpec = { key: SETTING_CHANGE_KEY, from, to, requested_by: requestedBy }
  const problem = settingChangeSpecProblem(spec)
  return problem ? { status: 400, error: problem } : { spec }
}

/**
 * Files a proposal. requestedBy: who asked, as the route resolved it (self-declared on the shared token: the owner's
 * text says it is not verified). gromzoSource: which switch says this install has Gromzo, null for none (D2: no
 * Gromzo, no proposal). post: the Gromzo post (a seam for the tests); it never blocks the filing.
 */
export function fileSettingChange(requestedBy: string, body: unknown, gromzoSource: string | null, lang: ApprovalLang = 'hu', post: GromzoPost = defaultPost): { status: number; body: Record<string, unknown>; gromzoPost?: Promise<unknown> } {
  if (!isObj(body) || typeof body.key !== 'string') {
    return { status: 400, body: { error: 'body must be {"key": "OWNER_DRIVE_FOLDER", "value": "<folder id, or empty to clear>", "requested_by": "<agent>"}, {"key": "NOTIFY_GROMZO", "value": "off", "fallback" or "on", "requested_by": "<agent>"}, {"key": "DRIVE_WORK_WITHOUT_ASKING", "value": "off", "on" or "subfolders", "requested_by": "<agent>"}, {"key": "SCHEDULED_DELIVERY_CHANNEL", "op": "gromzo" or "restore", "requested_by": "<agent>"}, {"key": "VAULT_PROGRAM_LOGIN", "op": "on", "off" or "unlock", "entry": "<web login id>", "program": {...} (with on only), "requested_by": "<agent>"}, {"key": "VAULT_ACL", "agent": "<name>", "secrets": ["<secret id>", ...], "requested_by": "<agent>"}, {"key": "AGENT_MEMORY_ISOLATION", "op": "on" or "off", "agents": ["<name>", ...], "requested_by": "<agent>"} or {"key": "AGENT_TOKENS_FOR", "op": "add" or "remove", "agent": "<name>", "requested_by": "<agent>"}' } }
  }
  if (body.key !== SETTING_CHANGE_KEY && body.key !== AGENT_TOKENS_KEY && body.key !== NOTIFY_GROMZO_KEY && body.key !== DRIVE_WORK_KEY && body.key !== SCHEDULED_DELIVERY_KEY && body.key !== PROGRAM_LOGIN_KEY && body.key !== VAULT_READERS_KEY && body.key !== MEMORY_ISOLATION_KEY) return { status: 400, body: { error: `only ${SETTING_CHANGE_KEY}, ${AGENT_TOKENS_KEY}, ${NOTIFY_GROMZO_KEY}, ${DRIVE_WORK_KEY}, ${SCHEDULED_DELIVERY_KEY}, ${PROGRAM_LOGIN_KEY}, ${VAULT_READERS_KEY} and ${MEMORY_ISOLATION_KEY} can be proposed` } }
  if (!isRequesterName(requestedBy)) return { status: 400, body: { error: 'the requester is not a valid agent name' } }
  if (gromzoSource === null) return { status: 409, body: { error: 'gromzo_required', message: 'A setting_change is approved only in the Gromzo app, and this install has no Gromzo.' } }
  const file = getOverridesFileState()
  if (file.state === 'unreadable') return { status: 409, body: { error: 'overrides_unreadable', message: `config-overrides.json is not readable (${file.cause ?? 'unknown'}); nothing can be proposed until it is fixed.` } }
  const proposed = proposedSpec(requestedBy, body)
  if (!('spec' in proposed)) return { status: proposed.status, body: { error: proposed.error, ...(proposed.message ? { message: proposed.message } : {}) } }
  const { spec } = proposed
  const key = spec.key
  const json = canonicalJson(spec)
  const hash = sha256(json)
  const id = randomUUID()
  const now = Math.floor(Date.now() / 1000)
  // The open check and the insert in one synchronous transaction (the agent_create lesson, Dani 81221). Samu F5: a
  // pending request still in its time is open, and so is an approved one not applied yet that can still be applied;
  // an expired, a rejected or an applied one is not.
  const open = getDb().transaction((): string | null => {
    const row = getDb().prepare(`
      SELECT a.id FROM approvals a JOIN setting_change_specs s ON s.approval_id = a.id
      WHERE a.category = ? AND s.setting_key = ? AND (
        (a.status = 'pending' AND (a.timeout_at IS NULL OR a.timeout_at > ?))
        OR (a.status = 'approved' AND a.consumed_at IS NULL AND a.resolved_at >= ?)
      )
      LIMIT 1
    `).get(SETTING_CHANGE_CATEGORY, key, now, now - SETTING_CHANGE_CONSUME_WINDOW_S) as { id: string } | undefined
    if (row) return row.id
    createApproval({ id, agent_id: requestedBy, category: SETTING_CHANGE_CATEGORY, action_description: renderSettingChange(spec, hash, lang), action_payload: null, timeout_at: now + SETTING_CHANGE_TIMEOUT_S, content_hash: hash })
    getDb().prepare(`
      INSERT INTO setting_change_specs (approval_id, setting_key, spec_json, content_hash, requested_by, created_at) VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, key, json, hash, requestedBy, now)
    return null
  })()
  if (open) return { status: 409, body: { error: 'open_proposal_exists', approvalId: open, message: 'There is an open proposal for this setting; wait for the owner to decide it.' } }
  logger.info({ approvalId: id, requestedBy, key }, 'setting_change proposal filed; waiting for the owner')
  let gromzoPost: Promise<unknown> = Promise.resolve('error')
  try {
    const approval = getDb().prepare('SELECT * FROM approvals WHERE id = ?').get(id) as Approval | undefined
    if (approval) gromzoPost = post(approval, lang).catch((err) => { logger.error({ approvalId: id, err: err instanceof Error ? err.message : String(err) }, 'setting_change: the Gromzo post failed'); return 'error' })
  } catch (err) {
    logger.error({ approvalId: id, err: err instanceof Error ? err.message : String(err) }, 'setting_change: the Gromzo post failed')
  }
  return { status: 201, body: { ok: true, approvalId: id, contentHash: hash }, gromzoPost }
}

/** The stored outcome of a proposal (applied, refused:..., failed:..., interrupted), null while none. */
export function settingChangeOutcome(approvalId: string): string | null {
  const row = getDb().prepare('SELECT outcome FROM setting_change_specs WHERE approval_id = ?').get(approvalId) as { outcome: string | null } | undefined
  return row?.outcome ?? null
}

function setOutcome(approvalId: string, outcome: string): void {
  getDb().prepare('UPDATE setting_change_specs SET outcome = ?, outcome_at = ? WHERE approval_id = ?').run(outcome, Math.floor(Date.now() / 1000), approvalId)
}

function alertMain(text: string): void {
  try { createAgentMessage('system', MAIN_AGENT_ID, text) } catch (err) { logger.error({ err }, 'setting_change alert to the main agent failed') }
}

/** The one message the main agent gets for an applied change: a fixed shape (id, key), no value; for AGENT_TOKENS_FOR
 *  the agent's name, because its restart is the main agent's next step. The place of the decision is fixed text: a
 *  setting_change is decided on the Gromzo app only (GROMZO_ONLY_APPROVAL_CATEGORIES). */
export function settingChangeAppliedMessage(approval: Pick<Approval, 'id'>, spec: SettingChangeSpec, failed: string[] = []): string {
  if (spec.key === MEMORY_ISOLATION_KEY) return memoryIsolationAppliedMessage(approval.id, spec, failed)
  if (spec.key === PROGRAM_LOGIN_KEY) return webLoginChangeAppliedMessage(approval.id, spec)
  if (spec.key === VAULT_READERS_KEY) return vaultReadersAppliedMessage(approval.id, spec)
  if (spec.key === AGENT_TOKENS_KEY) {
    return [
      `[setting_change alkalmazva] id:${approval.id} kulcs:${spec.key}`,
      spec.op === 'add'
        ? `A gazda egy ellenőrzött Gromzo-eszközén jóváhagyta, hogy ${spec.agent} saját dashboard-tokent kapjon, és a szerver felvette a listára. A következő indulásáig a közös tokennel megy tovább.`
        : `A gazda egy ellenőrzött Gromzo-eszközén jóváhagyta, hogy ${spec.agent} visszakapja a közös tokent, és a szerver levette a listáról. A következő indulásáig a saját tokenjével megy tovább.`,
    ].join('\n')
  }
  if (spec.key === NOTIFY_GROMZO_KEY) {
    return [
      `[setting_change alkalmazva] id:${approval.id} kulcs:${spec.key}`,
      spec.to === 'on'
        ? 'A gazda egy ellenőrzött Gromzo-eszközén jóváhagyta, hogy a riasztások elsőként a Gromzóra menjenek, és a szerver beállította. Azonnal él: ha a Gromzo nem él, a riasztás sorban vár, a Slackre nem megy.'
        : spec.to === 'fallback'
        ? 'A gazda egy ellenőrzött Gromzo-eszközén jóváhagyta a riasztások Gromzo-tartalékát, és a szerver bekapcsolta. Azonnal él: ha a Slack nem viszi ki a riasztást, a Gromzón megy ki.'
        : 'A gazda egy ellenőrzött Gromzo-eszközén jóváhagyta a riasztások Gromzo-tartalékának kikapcsolását, és a szerver kikapcsolta. Azonnal él: amit a Slack nem visz ki, az a Gromzón sem megy ki.',
    ].join('\n')
  }
  if (spec.key === DRIVE_WORK_KEY) {
    return [
      `[setting_change alkalmazva] id:${approval.id} kulcs:${spec.key}`,
      spec.to === 'subfolders'
        ? 'A gazda egy ellenőrzött Gromzo-eszközén jóváhagyta, hogy az ügynökök a munkamappájában, az engedett Drive-mappákban és ezek almappáiban fájlonkénti kérdés nélkül dolgozzanak, és a szerver bekapcsolta. Azonnal él, minden ügynöknek. Az a mappa, amelyet nem pontosan azok érnek el, akik a fölötte lévő engedett mappát, továbbra is a gazda gombját kéri, ahogy a megosztás, a felülírás, a lomtár és minden más mappa is.'
        : spec.to === 'on'
        ? 'A gazda egy ellenőrzött Gromzo-eszközén jóváhagyta, hogy az ügynökök a munkamappájában és az engedett Drive-mappákban fájlonkénti kérdés nélkül dolgozzanak, és a szerver bekapcsolta. Azonnal él, minden ügynöknek. Megosztás, felülírás, lomtár és minden más mappa (az almappák is) továbbra is a gazda gombját kéri.'
        : 'A gazda egy ellenőrzött Gromzo-eszközén jóváhagyta, hogy az ügynökök újra kérdezzenek minden Drive-feltöltés előtt, és a szerver kikapcsolta az általános engedélyt. Azonnal él.',
    ].join('\n')
  }
  if (spec.key === SCHEDULED_DELIVERY_KEY) {
    return [
      `[setting_change alkalmazva] id:${approval.id} kulcs:${spec.key}`,
      spec.op === 'gromzo'
        ? 'A gazda egy ellenőrzött Gromzo-eszközén jóváhagyta, hogy az ütemezett feladataid eredménye a Gromzo gazda-DM-be menjen, és a szerver beállította. Minden feladatra a következő futásától él.'
        : 'A gazda egy ellenőrzött Gromzo-eszközén jóváhagyta, hogy az ütemezett feladataid eredménye visszaköltözzön a Gromzóból a korábbi helyére, és a szerver beállította. Minden feladatra a következő futásától él.',
    ].join('\n')
  }
  return [
    `[setting_change alkalmazva] id:${approval.id} kulcs:${spec.key}`,
    spec.to === ''
      ? 'A gazda egy ellenőrzött Gromzo-eszközén jóváhagyta a munkamappa-beállítás törlését, és a szerver törölte. A futó ügynökök CLAUDE.md-je az újraindulásukig még a régi mappát nevezi meg.'
      : 'A gazda egy ellenőrzött Gromzo-eszközén jóváhagyta a munkamappa beállítását, és a szerver beírta. Az új érték a Beállítások oldalon olvasható. A futó ügynökök CLAUDE.md-je az újraindulásukig még a régi mappát nevezi meg.',
  ].join('\n')
}

interface SpecRow { spec_json: string; content_hash: string }
/** from and to: the setting now and the value to write. */
export type SettingConsumeStep = { go: true; spec: SettingChangeSpec; from: string; to: string } | { go: false; reason: string }

/** The transaction: consume, stamp, re-check the stored JSON, its content and the setting now. Exported for the tests. */
export function consumeSettingChangeStep(approvalId: string): SettingConsumeStep {
  const db = getDb()
  return db.transaction((): SettingConsumeStep => {
    const row = db.prepare('SELECT spec_json, content_hash FROM setting_change_specs WHERE approval_id = ?').get(approvalId) as SpecRow | undefined
    if (!row) return { go: false, reason: 'no_spec' }
    const c = consumeApproval({ id: approvalId, contentHash: row.content_hash, consumer: SETTING_CHANGE_CATEGORY, messageId: approvalId, windowSeconds: SETTING_CHANGE_CONSUME_WINDOW_S, category: SETTING_CHANGE_CATEGORY })
    if (!c.ok) {
      // Samu 6430191578 (1): a refusal is the request's outcome (an approval past its window is never applied), so the
      // start-up sweep does not take it again; already_consumed belongs to the run that consumed it, never overwritten
      if (c.reason !== 'already_consumed') {
        db.prepare('UPDATE setting_change_specs SET outcome = ?, outcome_at = ? WHERE approval_id = ? AND outcome IS NULL').run(`refused:consume_${c.reason}`, Math.floor(Date.now() / 1000), approvalId)
      }
      return { go: false, reason: `consume_refused:${c.reason}` }
    }
    const stamped = db.prepare('UPDATE setting_change_specs SET consumed_at = ? WHERE approval_id = ? AND consumed_at IS NULL').run(Math.floor(Date.now() / 1000), approvalId).changes
    if (stamped !== 1) throw new Error('setting_change spec already consumed while its approval was not')
    const refuse = (reason: string): SettingConsumeStep => { setOutcome(approvalId, `refused:${reason}`); return { go: false, reason } }
    if (sha256(row.spec_json) !== row.content_hash) return refuse('spec_changed')
    let spec: unknown
    try { spec = JSON.parse(row.spec_json) } catch { return refuse('spec_changed') }
    // Samu F1: a row with a valid hash still changes only one of the four keys, each in its own way
    if (settingChangeSpecProblem(spec) !== null) return refuse('spec_invalid')
    const s = spec as SettingChangeSpec
    if (getOverridesFileState().state === 'unreadable') return refuse('overrides_unreadable')
    if (s.key === AGENT_TOKENS_KEY) {
      // AGENTTOKENS1104: the owner approved one agent, not a list: from the list now, with the filing's checks again
      const plan = planAgentTokensChange(s.op, s.agent)
      return plan.ok ? { go: true, spec: s, from: plan.from, to: plan.to } : refuse(plan.code)
    }
    if (s.key === PROGRAM_LOGIN_KEY) {
      const plan = replanWebLoginChange(s)
      return plan.ok ? { go: true, spec: s, ...webLoginChangeLog(s) } : refuse(plan.code)
    }
    if (s.key === VAULT_READERS_KEY) {
      const plan = replanVaultReaders(s)
      return plan.ok ? { go: true, spec: s, ...vaultReadersLog(s) } : refuse(plan.code)
    }
    if (s.key === MEMORY_ISOLATION_KEY) {
      const plan = replanMemoryIsolation(s)
      return plan.ok ? { go: true, spec: s, ...memoryIsolationLog(s) } : refuse(plan.code)
    }
    if (s.key === SCHEDULED_DELIVERY_KEY) {
      // SCHEDGROMZO1224: worked out again; another start, another way back or a Gromzo channel gone since is refused
      const plan = planScheduledDelivery(s.op)
      if (!plan.ok) return refuse(plan.code)
      return plan.from === s.from && plan.to === s.to ? { go: true, spec: s, from: s.from, to: s.to } : refuse('changed_since_filing')
    }
    // The owner approved a change from the value shown; one changed since then would be overwritten unseen.
    if (currentSettingValue(s.key) !== s.from) return refuse('changed_since_filing')
    return { go: true, spec: s, from: s.from, to: s.to }
  })()
}

/** A key's own write as the consumer below reads it: when it throws, nothing was written. */
function written(write: () => void): { ok: boolean; error?: string } {
  try { write(); return { ok: true } } catch (err) { return { ok: false, error: err instanceof Error ? err.message : String(err) } }
}

/** The setting_change consumer: called after an approved decision of this category committed. */
export function consumeSettingChange(approval: Approval): void {
  if (approval.category !== SETTING_CHANGE_CATEGORY || approval.status !== 'approved') return
  const step = consumeSettingChangeStep(approval.id)
  if (!step.go) {
    if (!step.reason.startsWith('consume_refused:already_consumed')) {
      alertMain(`A setting_change jóváhagyott kérése (${approval.id}) nem futott le: ${step.reason}. A beállítás nem változott; ha még kell, a kérést újra be kell adni.`)
    }
    return
  }
  const { spec, from, to } = step
  const actor = `approval:${approval.id}:${approval.resolved_by ?? ''}`
  // AGENT_MEMORY_ISOLATION only: one file per agent, so some may be written and some not
  let failed: string[] = []
  try {
    setStoreWriteActor(actor)
    const r: { ok: boolean; error?: string; failed?: string[] } = spec.key === MEMORY_ISOLATION_KEY ? applyMemoryIsolation(spec) : spec.key === PROGRAM_LOGIN_KEY ? written(() => applyWebLoginChange(spec)) : spec.key === VAULT_READERS_KEY ? written(() => applyVaultReaders(spec)) : to === '' ? clearOverride(spec.key) : setOverride(spec.key, to)
    if (!r.ok) {
      setOutcome(approval.id, `failed:set_override:${r.error ?? ''}`)
      alertMain(`A setting_change jóváhagyott kérése (${approval.id}) nem íródott be: ${r.error ?? 'ismeretlen hiba'}. A beállítás nem változott.`)
      return
    }
    failed = r.failed ?? []
  } catch (err) {
    setOutcome(approval.id, `failed:exception:${err instanceof Error ? err.message : String(err)}`)
    alertMain(`A setting_change jóváhagyott kérése (${approval.id}) hibával megállt: ${err instanceof Error ? err.message : String(err)}. Nézd meg a Beállítások oldalon, változott-e a beállítás (${spec.key}).`)
    return
  }
  // applied means the write succeeded (Samu's note): a failing audit row is told apart, never turned into failed
  setOutcome(approval.id, failed.length > 0 ? `applied_partly:not_written:${failed.join(',')}` : 'applied')
  logger.info({ approvalId: approval.id, key: spec.key, clear: to === '' }, 'setting_change applied from an approved proposal')
  try {
    if (spec.key === MEMORY_ISOLATION_KEY) {
      const log = memoryIsolationLog(spec, failed)
      logConfigChange(spec.key, log.from, log.to, actor)
    } else logConfigChange(spec.key, from, spec.key === PROGRAM_LOGIN_KEY || spec.key === VAULT_READERS_KEY ? to : currentSettingValue(spec.key), actor)
  } catch (err) {
    logger.error({ approvalId: approval.id, err: err instanceof Error ? err.message : String(err) }, 'setting_change: applied, but the config change log row failed')
    alertMain(`A setting_change kérése (${approval.id}) beíródott, de a változás-napló sora nem: ${err instanceof Error ? err.message : String(err)}.`)
  }
  alertMain(settingChangeAppliedMessage(approval, spec, failed))
}

let registered = false
export function registerSettingChangeConsumer(): void {
  if (registered) return
  registerApprovalConsumer(SETTING_CHANGE_CATEGORY, consumeSettingChange)
  registered = true
}

export function sweepSettingChangeOnStart(): { consumed: number; interrupted: number } {
  const db = getDb()
  const pending = db.prepare(`
    SELECT a.* FROM approvals a JOIN setting_change_specs s ON s.approval_id = a.id
    WHERE a.category = ? AND a.status = 'approved' AND a.consumed_at IS NULL AND s.consumed_at IS NULL AND s.outcome IS NULL
  `).all(SETTING_CHANGE_CATEGORY) as Approval[]
  const interrupted = db.prepare('SELECT approval_id, spec_json FROM setting_change_specs WHERE consumed_at IS NOT NULL AND outcome IS NULL').all() as Array<{ approval_id: string; spec_json: string }>
  for (const r of interrupted) {
    setOutcome(r.approval_id, 'interrupted')
    let wrote = 'nem állapítható meg, megtörtént-e az írás'
    try {
      const spec = JSON.parse(r.spec_json) as SettingChangeSpec
      const missing = spec.key === MEMORY_ISOLATION_KEY ? memoryIsolationMissing(spec) : []
      const asAsked = spec.key === MEMORY_ISOLATION_KEY ? missing.length === 0 : spec.key === PROGRAM_LOGIN_KEY ? isWebLoginChangeDone(spec) : spec.key === VAULT_READERS_KEY ? isVaultReadersDone(spec) : spec.key === AGENT_TOKENS_KEY ? isOnAgentTokensFor(spec.agent) === (spec.op === 'add') : currentSettingValue(spec.key) === spec.to
      wrote = asAsked ? 'a mostani érték a kért érték, tehát az írás megtörtént' : 'a mostani érték NEM a kért érték, tehát az írás nem történt meg'
      if (spec.key === MEMORY_ISOLATION_KEY && missing.length > 0) wrote += ` (náluk: ${missing.join(', ')})`
    } catch { /* the stored JSON is not readable: said as such */ }
    alertMain(`A setting_change jóváhagyott kérése (${r.approval_id}) a fogyasztás után megszakadt (újraindulás): ${wrote}. Nem futtatom újra; ha kell, a kérést újra be kell adni.`)
  }
  // the same consumer and step as the live path (Samu F4); an approval past its window is refused by the consume
  for (const a of pending) consumeSettingChange(a)
  return { consumed: pending.length, interrupted: interrupted.length }
}
