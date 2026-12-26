// SCHEDPROPOSAL1126: a change to an existing scheduled task, owner fields (preCheck, command, ...) included, proposed by
// any agent and applied by the server only after the owner's approval, or on his standing INTERNAL_APPROVALS setting for
// the fields it covers (applyWithoutOwnerButton). The agent_create pattern (agent-create-approval.ts):
//   1. fileScheduleChange: validates the change with the PUT's own checks, stores the canonical {task, base_hash,
//      changes} and opens a schedule_change approval bound to its sha256, with the owner's text rendered from it; posts it
//      to the owner's Gromzo app (GSCHEDCHGKIND1223, agent-create-gromzo.ts) when mxd can take decisions.
//   2. consumeScheduleChange (registerApprovalConsumer): after the decision committed, in ONE transaction it consumes the
//      approval (the stored hash, once), stamps the spec row, re-hashes the stored JSON and refuses a task edited since
//      the filing (base_hash). Then it applies through applyScheduleUpdate, the PUT's write path.
//   3. sweepScheduleChangeOnStart: an approval decided while the consumer could not run is consumed now; one consumed
//      without an outcome is alerted, never re-run.
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getDb, createApproval, consumeApproval, decideApproval, approvalResolvedBy, registerApprovalConsumer, createAgentMessage, type Approval } from '../db.js'
import { internalApprovalsLogOnly, scheduleFieldsNeedingOwner } from './internal-approvals.js'
import { MAIN_AGENT_ID } from '../config.js'
import { logger } from '../logger.js'
import { canonicalJson } from './agent-create-spec.js'
import { sanitizeScheduleName } from './sanitize.js'
import { readScheduledTask, parseChannelProvider, SCHEDULED_TASKS_DIR, type ScheduledTask } from './scheduled-tasks-io.js'
import { preCheckScriptPath } from './precheck-path.js'
import { scheduleUpdateProblem, applyScheduleUpdate, foreignTaskBody, type ScheduleUpdate } from './routes/schedules.js'
import { unregisterScheduledTask } from './schedule-registry.js'
import { GROMZO_KINDS, MXD_ROW_MAX_BYTES, gromzoRowBytes, postApprovalToGromzo } from './agent-create-gromzo.js'
import { SCHEDULE_CHANGE_CATEGORY, scheduleChangeCardBody } from './schedule-change-spec.js'
import type { ApprovalLang } from './approval-texts.js'
import { oneLine } from '../approval-envelope.js'
import { SERVER_MARK, changedLines, quoted, quotedLines, textChange } from './text-change-lines.js'
import { detailBytes, type ScheduleChangeDetail } from './schedule-change-detail.js'

export { SCHEDULE_CHANGE_CATEGORY, verifiedScheduleChangeText } from './schedule-change-spec.js'
/** The owner decides at his own pace: the approvals' default timeout (DEFAULT_TIMEOUT_MINUTES). */
export const SCHEDULE_CHANGE_TIMEOUT_S = 24 * 3600
export const SCHEDULE_CHANGE_CONSUME_WINDOW_S = 7 * 86400
/** As agent_create: a looping agent must not bury the owner in proposals. */
export const SCHEDULE_CHANGE_MAX_OPEN_PER_REQUESTER = 3
export const SCHEDULE_CHANGE_MAX_OPEN = 20

/** Every field writeScheduledTask writes; anything else is refused, so the owner never sees a field that is not applied. */
const FIELDS: ReadonlyArray<keyof ScheduleUpdate> = [
  'description', 'prompt', 'schedule', 'agent', 'enabled', 'type', 'skipIfBusy', 'forceSend', 'targetSession', 'command',
  'timeoutMs', 'failThreshold', 'preCheck', 'preCheckTimeoutSeconds', 'catchUpMaxAgeMinutes', 'stuckAfterMinutes',
  'injectMetrics', 'sendDigestDirect', 'telegramChatId', 'channelProvider', 'once', 'essential',
]

/** Each field's JSON type as writeScheduledTask stores it; null only where it clears the field. */
const BOOL_FIELDS = new Set(['enabled', 'skipIfBusy', 'forceSend', 'injectMetrics', 'sendDigestDirect', 'once', 'essential'])
const NUMBER_FIELDS = new Set(['timeoutMs', 'failThreshold', 'preCheckTimeoutSeconds', 'catchUpMaxAgeMinutes', 'stuckAfterMinutes'])
const NULLABLE_FIELDS = new Set(['preCheck', 'channelProvider'])
const NON_EMPTY_FIELDS = new Set(['prompt', 'schedule', 'agent', 'preCheck'])

/** The first field whose value has the wrong type for the task file, as an error text; null when all fit. */
export function changeTypeProblem(changes: Record<string, unknown>): string | null {
  for (const [k, v] of Object.entries(changes)) {
    if (v === null) { if (NULLABLE_FIELDS.has(k)) continue; return `${k} cannot be null` }
    if (BOOL_FIELDS.has(k)) { if (typeof v !== 'boolean') return `${k} must be true or false`; continue }
    if (NUMBER_FIELDS.has(k)) { if (typeof v !== 'number' || !Number.isFinite(v)) return `${k} must be a finite number`; continue }
    if (typeof v !== 'string') return `${k} must be a string`
    if (NON_EMPTY_FIELDS.has(k) && !v.trim()) return `${k} cannot be empty`
    // description goes raw into the SKILL.md frontmatter: a line break would add frontmatter keys.
    if (k === 'description' && /[\r\n]/.test(v)) return 'description must be one line'
    if (k === 'channelProvider' && !parseChannelProvider(v)) return 'channelProvider is not a known channel'
  }
  return null
}

/** preCheckSha256: the bytes of the proposed preCheck script at filing; the owner approves those, not just a path.
 *  summary: the agent's words on the card, absent when it wrote none; it changes nothing on the task. */
export interface ScheduleChangeSpec { task: string; base_hash: string; changes: Record<string, string | number | boolean | null>; preCheckSha256?: string; summary?: string }

/** SCHEDBATCH1222: several changes behind ONE approval. The hash binds the whole list; the consumer checks every task
 *  before it writes the first, so an edit of any one of them since the filing stops them all. A batch of one is stored
 *  and shown as the single change. */
export interface ScheduleBatchSpec { batch: ScheduleChangeSpec[] }
export const SCHEDULE_BATCH_MAX = 40
/** A longer text would not fit one Telegram message (approval-telegram-bot.ts TELEGRAM_TEXT_LIMIT, less its own title and
 *  footer), and the approval bot would post it without its buttons. */
export const SCHEDULE_BATCH_TEXT_MAX = 3600
const specsOf = (spec: ScheduleChangeSpec | ScheduleBatchSpec): ScheduleChangeSpec[] => 'batch' in spec ? spec.batch : [spec]
const taskNamesOf = (specs: ScheduleChangeSpec[]): string => specs.map((x) => x.task).join(', ')
const baseOf = (specs: ScheduleChangeSpec[]): string => specs.length === 1 ? specs[0].base_hash : sha256(specs.map((x) => x.base_hash).join('\n'))

/** The approval text carries the whole preCheck script (the owner approves code they saw); above this, no proposal. */
export const PRECHECK_TEXT_MAX_BYTES = 16 * 1024
const sha256 = (v: string): string => createHash('sha256').update(v, 'utf8').digest('hex')
const sha256Bytes = (b: Buffer): string => createHash('sha256').update(b).digest('hex')
/** The proposed preCheck script's bytes, or null when it cannot be read. */
function preCheckBytes(task: string, preCheck: string): Buffer | null {
  const p = preCheckScriptPath(join(SCHEDULED_TASKS_DIR, task), preCheck)
  try { return p ? readFileSync(p) : null } catch { return null }
}
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** GAPPROVALSUMMARY1223: each field as the owner reads it; the technical name stands next to it on the card. */
const FIELD_LABELS: Record<string, { hu: string; en: string }> = {
  description: { hu: 'Leírás', en: 'Description' },
  prompt: { hu: 'Feladatleírás', en: 'Prompt' },
  schedule: { hu: 'Időzítés', en: 'Schedule' },
  agent: { hu: 'Ügynök', en: 'Agent' },
  enabled: { hu: 'Bekapcsolva', en: 'Enabled' },
  type: { hu: 'Típus', en: 'Type' },
  skipIfBusy: { hu: 'Kimarad, ha az ügynök dolgozik', en: 'Skip if the agent is busy' },
  forceSend: { hu: 'Akkor is elküldi, ha az ügynök dolgozik', en: 'Send even if the agent is busy' },
  targetSession: { hu: 'Cél-munkamenet', en: 'Target session' },
  command: { hu: 'Parancs', en: 'Command' },
  timeoutMs: { hu: 'Időkorlát, ezredmásodperc', en: 'Time limit, milliseconds' },
  failThreshold: { hu: 'Hibaküszöb', en: 'Failure threshold' },
  preCheck: { hu: 'Futás előtti ellenőrző szkript', en: 'Script run before the task' },
  preCheckTimeoutSeconds: { hu: 'Az ellenőrző szkript időkorlátja, másodperc', en: 'Time limit of that script, seconds' },
  catchUpMaxAgeMinutes: { hu: 'Kimaradt futás pótlása eddig, perc', en: 'Catch up a missed run within, minutes' },
  stuckAfterMinutes: { hu: 'Elakadtnak számít ennyi idő után, perc', en: 'Counts as stuck after, minutes' },
  injectMetrics: { hu: 'Mérőszámok a feladatleírásban', en: 'Metrics added to the prompt' },
  sendDigestDirect: { hu: 'Összefoglaló közvetlen küldése', en: 'Digest sent directly' },
  telegramChatId: { hu: 'Telegram-csevegés azonosítója', en: 'Telegram chat ID' },
  channelProvider: { hu: 'Csatorna', en: 'Channel' },
  once: { hu: 'Egyszer fut', en: 'Runs once' },
}
const fieldName = (k: string, lang: ApprovalLang): string => `${FIELD_LABELS[k]?.[lang] ?? k} (${k})`

/** A value on one line. A string stands in quotes and its own quotes are escaped, so it cannot look like a second value.
 *  exact: every run of spaces that could be misread as its number. */
function shownValue(v: unknown, lang: ApprovalLang, exact = false): string {
  if (v === null || v === undefined) return lang === 'hu' ? '(nincs)' : '(none)'
  // Not a string: a number or a switch, or whatever else a hand-edited task file holds.
  return typeof v === 'string' ? `"${v === '' ? '' : quoted(v, lang, exact).replace(/"/g, '\\"')}"` : quoted(String(v), lang, exact)
}

/** The same value in the attachment, where it stands alone: without the quotes, unless it could be read as something else
 *  (no value, a quoted one, two values with an arrow between them, or the value without its first space). */
function plainValue(v: unknown, lang: ApprovalLang): string {
  return typeof v === 'string' && !/^$|^[( ]|["→]|->/.test(v) ? quoted(v, lang, true) : shownValue(v, lang, true)
}

const lineCount = (text: string): number => text.split('\n').length - (text.endsWith('\n') ? 1 : 0)

/** The owner's text (GAPPROVALSUMMARY1223): the server's facts, the agent's own summary marked as such, then the change as
 *  the server works it out, and the check code last. Of the prompt only the changed lines, never cut; a command always
 *  whole, an unchanged one too: it is what will run.
 *  script: the very bytes preCheckSha256 was taken from; never re-read here, or the file could be swapped in between.
 *  detail (GAPPRDETSRV1223): the same in parts, and the whole old and new prompt, for the Gromzo app's own layout of the
 *  card; made in the same walk as the text, so the two cannot differ. deadline: seconds, only in the detail. */
export function renderScheduleChange(spec: ScheduleChangeSpec, current: Record<string, unknown>, requestedBy: string, hash: string, lang: ApprovalLang, script: Buffer | null, deadline: number): { text: string; detail: ScheduleChangeDetail } {
  const hu = lang === 'hu'
  const { changes } = spec
  const keys = Object.keys(changes).sort()
  const text = (v: unknown): string => (typeof v === 'string' ? v : '')
  const head = (k: string, rest: string): string => `${SERVER_MARK}${fieldName(k, lang)}${rest}`
  const same = hu ? 'nem változik' : 'does not change'
  const label = (k: string): string => FIELD_LABELS[k]?.[lang] ?? k
  const marked = <M extends string>(value: string, mark: M): Array<[M, string]> => value.split('\n').map((l) => [mark, quoted(l, lang)])
  const whole = (value: string): { chars: number; lines: string[] } => ({ chars: [...value].length, lines: value.split('\n').map((l) => quoted(l, lang)) })
  const detail: ScheduleChangeDetail = {
    v: 1,
    lang,
    facts: [
      { label: hu ? 'Feladat' : 'Task', value: spec.task },
      { label: hu ? 'Ügynök' : 'Agent', value: plainValue(current.agent, lang) },
      { label: hu ? 'Kérte' : 'Requested by', value: plainValue(requestedBy, lang) },
      { label: hu ? 'Ezt írja át' : 'Rewrites', value: keys.map(label).join(', ') },
    ],
    summary: spec.summary === undefined ? null : { by: plainValue(requestedBy, lang), text: quoted(spec.summary, lang) },
    changes: [],
    runs: [],
    texts: [],
    deadline,
    code: hash.slice(0, 8),
  }
  const out = [
    `${hu ? 'Ütemezett feladat módosítása' : 'Scheduled task change'}: ${spec.task}`,
    `${hu ? 'Ügynök' : 'Agent'}: ${shownValue(current.agent, lang)}`,
    `${hu ? 'Kérte' : 'Requested by'}: ${shownValue(requestedBy, lang)}`,
    `${hu ? 'A szerver pontosan ezeket a mezőket írja át' : 'The server writes exactly these fields'}: ${keys.map((k) => fieldName(k, lang)).join(', ')}`,
    spec.summary === undefined
      ? (hu ? 'Az ügynök nem írt összefoglalót.' : 'The agent wrote no summary.')
      : `${hu ? 'Az ügynök összefoglalója (nem ellenőrzött)' : "The agent's summary (not checked)"}: ${shownValue(spec.summary, lang)}`,
    '',
  ]
  for (const k of keys) {
    if (k === 'prompt' || k === 'command') continue
    const [was, will] = [shownValue(current[k], lang), shownValue(changes[k], lang)]
    out.push(head(k, was === will ? `: ${was}, ${same}` : `: ${was} -> ${will}`))
    detail.changes.push({ field: k, label: label(k), before: plainValue(current[k], lang), after: plainValue(changes[k], lang) })
  }
  const [command, nextCommand] = [text(current.command), text(changes.command ?? current.command)]
  if (command !== nextCommand) {
    out.push(head('command', hu ? ', a mostani (-) és az új (+), teljes egészében:' : ', the present (-) and the new one (+), in full:'))
    out.push(quotedLines(command, '-', lang).join('\n'), quotedLines(nextCommand, '+', lang).join('\n'))
    detail.runs.push({ field: 'command', label: label('command'), lines: [...marked(command, '-'), ...marked(nextCommand, '+')] })
  } else if ((changes.type ?? current.type) === 'command' || 'command' in changes) {
    out.push(head('command', `, ${same}:`), quotedLines(command, '=', lang).join('\n'))
    detail.runs.push({ field: 'command', label: label('command'), lines: marked(command, '=') })
  }
  const [prompt, nextPrompt] = [text(current.prompt), text(changes.prompt ?? current.prompt)]
  if (prompt !== nextPrompt) {
    out.push(head('prompt', hu ? ', a törölt (-) és az új (+) sorok; a sorszám a mostani szövegé:' : ', the removed (-) and the new (+) lines; the numbers are of the present text:'))
    const change = textChange(prompt, nextPrompt, lang)
    out.push(changedLines(change, lang).join('\n'))
    detail.changes.push({ field: 'prompt', label: label('prompt'), unchanged: change.unchanged, blocks: change.blocks })
    detail.texts.push({ field: 'prompt', label: label('prompt'), before: whole(prompt), after: whole(nextPrompt) })
  } else if (prompt || 'prompt' in changes) {
    out.push(head('prompt', `: ${same}, ${lineCount(prompt)} ${hu ? 'sor' : lineCount(prompt) === 1 ? 'line' : 'lines'}`))
    detail.changes.push({ field: 'prompt', label: label('prompt'), unchanged: lineCount(prompt), blocks: [] })
  }
  if (spec.preCheckSha256) {
    const sha = spec.preCheckSha256.slice(0, 16)
    out.push(`${SERVER_MARK}${hu
      ? `A preCheck-szkript tartalma kötve (sha256 ${sha}), ha eltér, nem fut le. A szkript:`
      : `The preCheck script's bytes are bound (sha256 ${sha}); if they differ, nothing is applied. Script:`}`)
    if (script) {
      out.push(quotedLines(script.toString('utf8'), '|', lang).join('\n'))
      detail.runs.push({ field: 'preCheck', label: label('preCheck'), lines: marked(script.toString('utf8'), '|') })
    }
  }
  return { text: [...out, '', `${hu ? 'Ellenőrző kód' : 'Check code'}: ${detail.code}`].join('\n'), detail }
}

/** GAPPROVALSUMMARY1223: the agent's own words on the card. */
export const SUMMARY_MAX_CHARS = 300
// shortcut: a bare address is known by the usual endings only, so a file name (SKILL.md) stays allowed; upgrade by adding an ending.
const WEB_ADDRESS = /:\/\/|\bwww\.|[\p{L}\d-]\.(?:com|hu|io|net|org|eu|dev|app|ai|info|me|co)(?![\p{L}\d])/iu

/** Why the summary is refused, or null. A hidden character is refused here, not shown as a code. */
export function summaryProblem(v: unknown): string | null {
  if (typeof v !== 'string' || !v.trim()) return 'summary must be a non-empty text'
  if ([...v].length > SUMMARY_MAX_CHARS) return `summary must be at most ${SUMMARY_MAX_CHARS} characters`
  const plain = v.replace(/\\/g, '')
  if (oneLine(plain) !== plain) return 'summary must be one line without control, invisible or special space characters'
  return WEB_ADDRESS.test(v) ? 'summary must not contain a web address' : null
}

interface Draft { spec: ScheduleChangeSpec; current: ScheduledTask; bytes: Buffer | null }
type Answer = { status: number; body: Record<string, unknown> }

/** SCHEDBATCH1222: the owner reads of every task what a single change shows: each task's card comes from
 *  renderScheduleChange, its title gives way to the task's number and name, its check code to the batch's. No attachment:
 *  its v1 form is one task's (one summary, one entry per field), and the card is whole without it. */
function renderScheduleBatch(drafts: Draft[], requestedBy: string, hash: string, lang: ApprovalLang, deadline: number): string {
  const hu = lang === 'hu'
  const cards = drafts.map((d) => renderScheduleChange(d.spec, d.current as unknown as Record<string, unknown>, requestedBy, hash, lang, d.bytes, deadline))
  return [
    hu ? `Ütemezett feladatok módosítása egyben: ${drafts.length} feladat` : `Scheduled task changes in one batch: ${drafts.length} tasks`,
    hu ? 'Egy döntés mindre. Ha addig bármelyik feladat megváltozik, egyiket sem írja át a szerver.' : 'One decision for all. If any of the tasks changes before that, the server writes none.',
    ...cards.flatMap((c, i) => ['', `${i + 1}. ${drafts[i].spec.task}`, ...c.text.split('\n').slice(1, -2)]),
    '',
    `${hu ? 'Ellenőrző kód' : 'Check code'}: ${hash.slice(0, 8)}`,
  ].join('\n')
}

type GromzoPost = (approval: Approval, lang: ApprovalLang) => Promise<unknown>
const defaultPost: GromzoPost = (approval, lang) => postApprovalToGromzo(approval, lang)

/** One proposed change, validated with the PUT's own checks and bound to the task and the script as they are now. */
function draftChange(body: unknown, requestedBy: string): Draft | Answer {
  if (!isObj(body) || typeof body.task !== 'string' || !isObj(body.changes)) return { status: 400, body: { error: 'body must be {"task": "<name>", "changes": {<field>: <value>, ...}, "summary": "<one line, optional>"}' } }
  const task = body.task
  if (!task || sanitizeScheduleName(task) !== task) return { status: 400, body: { error: 'task must be an existing task name' } }
  const current = readScheduledTask(task)
  if (!current?.contentHash) return { status: 404, body: { error: 'Schedule not found (a proposal changes an existing task only)' } }
  // Own tasks only (Marveen 19025): an injected agent must not put another agent's schedule before the owner.
  if (requestedBy !== MAIN_AGENT_ID && current.agent !== requestedBy) {
    return { status: 403, body: { error: `A sub-agent proposes changes to its own tasks only; ${task} belongs to ${current.agent}` } }
  }
  const keys = Object.keys(body.changes)
  if (keys.length === 0) return { status: 400, body: { error: 'changes is empty' } }
  const unknown = keys.filter((k) => !(FIELDS as readonly string[]).includes(k))
  if (unknown.length) return { status: 400, body: { error: `Not a task field: ${unknown.join(', ')}`, fields: unknown } }
  const changes = body.changes as ScheduleChangeSpec['changes']
  if (Object.values(changes).some((v) => v !== null && !['string', 'number', 'boolean'].includes(typeof v))) {
    return { status: 400, body: { error: 'every value must be a string, number, boolean or null' } }
  }
  const typeProblem = changeTypeProblem(changes)
  if (typeProblem) return { status: 400, body: { error: typeProblem } }
  const problem = scheduleUpdateProblem(changes as ScheduleUpdate)
  if (problem) return { status: problem.status, body: { error: problem.error } }
  const spec: ScheduleChangeSpec = { task, base_hash: current.contentHash, changes: { ...changes } }
  if (body.summary !== undefined) {
    const wrong = summaryProblem(body.summary)
    if (wrong) return { status: 400, body: { error: wrong } }
    spec.summary = body.summary as string
  }
  let bytes: Buffer | null = null
  if (typeof changes.preCheck === 'string') {
    bytes = preCheckBytes(task, changes.preCheck)
    if (!bytes) return { status: 400, body: { error: 'preCheck script not found or not readable; create it first, then propose' } }
    if (bytes.length > PRECHECK_TEXT_MAX_BYTES) return { status: 400, body: { error: `preCheck script is over ${PRECHECK_TEXT_MAX_BYTES} bytes; the owner must see all of it, so it is not proposed` } }
    spec.preCheckSha256 = sha256Bytes(bytes)
  }
  return { spec, current, bytes }
}

/** body: {"task", "changes", "summary"?}, or {"batch": [{"task", "changes", "summary"?}, ...]} for several tasks under one
 *  decision. gromzoSource: which switch says this install has Gromzo, null for none (a proposal is filed either way).
 *  post: the Gromzo post (a seam for the tests); it never blocks the filing, and its outcome goes back with it.
 *  mainSession: calledFromMainSession, as in applyWithoutOwnerButton. */
export function fileScheduleChange(body: unknown, requestedBy: string, lang: ApprovalLang, gromzoSource: string | null = null, post: GromzoPost = defaultPost, mainSession = false): Answer & { gromzoPost?: Promise<unknown> } {
  const batch = isObj(body) && 'batch' in body ? body.batch : null
  if (batch !== null && (!Array.isArray(batch) || batch.length < 1 || batch.length > SCHEDULE_BATCH_MAX || Object.keys(body as object).length !== 1)) {
    return { status: 400, body: { error: `batch must be the only key and hold 1 to ${SCHEDULE_BATCH_MAX} {"task", "changes"} items` } }
  }
  const drafts: Draft[] = []
  for (const item of batch ?? [body]) {
    const d = draftChange(item, requestedBy)
    if ('status' in d) return batch ? { status: d.status, body: { ...d.body, item: isObj(item) ? item.task : null } } : d
    // The write refuses files the registry does not know, one task at a time: a batch is told before the owner is asked.
    const foreign = batch ? foreignTaskBody(d.spec.task) : null
    if (foreign) return { status: 409, body: { ...foreign, item: d.spec.task } }
    drafts.push(d)
  }
  const specs = drafts.map((d) => d.spec)
  if (new Set(specs.map((x) => x.task)).size !== specs.length) return { status: 400, body: { error: 'a task may stand in a batch only once' } }
  // INTERNALAPPROVALS1222: on 'log' a sub-agent has no button to ask for: what it may not change itself is the main
  // agent's to review and file.
  if (requestedBy !== MAIN_AGENT_ID && internalApprovalsLogOnly()) {
    const fields = [...new Set(drafts.flatMap((d) => scheduleFieldsNeedingOwner(d.spec, d.current, false)))]
    if (fields.length) return { status: 403, body: { error: `A sub-agent cannot change ${fields.join(', ')}: send the change to ${MAIN_AGENT_ID}, who reviews it and files it under its own name`, fields } }
  }
  const json = canonicalJson(specs.length === 1 ? specs[0] : { batch: specs })
  const hash = sha256(json)
  const id = randomUUID()
  const now = Math.floor(Date.now() / 1000)
  const timeoutAt = now + SCHEDULE_CHANGE_TIMEOUT_S
  const { text: description, detail } = drafts.length === 1
    ? renderScheduleChange(specs[0], drafts[0].current as unknown as Record<string, unknown>, requestedBy, hash, lang, drafts[0].bytes, timeoutAt)
    : { text: renderScheduleBatch(drafts, requestedBy, hash, lang, timeoutAt), detail: null }
  const attachment = detail && detailBytes(detail)
  if (detail && !attachment) logger.warn({ approvalId: id, task: taskNamesOf(specs) }, 'schedule_change: the card goes out without its attachment (too large)')
  // GSCHEDCHGKIND1223 (Samu 51564): with Gromzo, a proposal whose card mxd would refuse as too large is refused here. It
  // is never cut: the owner approves only what is shown in full. A change that needs nobody has no card to fit.
  const asked = !internalApprovalsLogOnly() || drafts.some((d) => scheduleFieldsNeedingOwner(d.spec, d.current, mainSession).length > 0)
  if (asked && drafts.length > 1 && description.length > SCHEDULE_BATCH_TEXT_MAX) {
    return { status: 400, body: { error: `The owner must see all of a batch: its text is ${description.length} characters, the limit is ${SCHEDULE_BATCH_TEXT_MAX}. Split it.` } }
  }
  if (asked && gromzoSource !== null) {
    const size = gromzoRowBytes({ title: GROMZO_KINDS[SCHEDULE_CHANGE_CATEGORY].title[lang], body: scheduleChangeCardBody(description, timeoutAt, lang), spec_hash: hash })
    if (size > MXD_ROW_MAX_BYTES) {
      return { status: 400, body: { error: `The proposal is ${size} bytes on the owner's Gromzo card, over its ${MXD_ROW_MAX_BYTES} byte limit; the owner must see all of it (the changed lines, the command and the preCheck script), so it is not proposed`, size, limit: MXD_ROW_MAX_BYTES } }
    }
  }
  // The count and the insert in one synchronous transaction (the agent_create lesson, Dani 81221).
  const filed = getDb().transaction((): boolean => {
    const open = getDb().prepare(`
      SELECT agent_id FROM approvals WHERE category = ? AND status = 'pending' AND (timeout_at IS NULL OR timeout_at > ?)
    `).all(SCHEDULE_CHANGE_CATEGORY, now) as Array<{ agent_id: string }>
    if (open.length >= SCHEDULE_CHANGE_MAX_OPEN || open.filter((o) => o.agent_id === requestedBy).length >= SCHEDULE_CHANGE_MAX_OPEN_PER_REQUESTER) return false
    createApproval({ id, agent_id: requestedBy, category: SCHEDULE_CHANGE_CATEGORY, action_description: description, action_payload: null, timeout_at: timeoutAt, content_hash: hash })
    getDb().prepare(`
      INSERT INTO schedule_change_specs (approval_id, task_name, spec_json, content_hash, base_hash, requested_by, created_at, detail_json, detail_sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, taskNamesOf(specs), json, hash, baseOf(specs), requestedBy, now, attachment?.toString('utf8') ?? null, attachment && sha256Bytes(attachment))
    return true
  })()
  if (!filed) return { status: 429, body: { error: 'Too many open schedule_change proposals; wait for the owner to decide the open ones.' } }
  logger.info({ approvalId: id, requestedBy, task: taskNamesOf(specs), fields: specs.flatMap((x) => Object.keys(x.changes)) }, 'schedule_change proposal filed; waiting for the owner')
  // As voice_action (GCALGROMZOKIND1219): a post that throws or fails is the outcome 'error', never a lost notice.
  // No card for a change INTERNAL_APPROVALS applies at once: nobody is asked.
  let gromzoPost: Promise<unknown> = Promise.resolve('error')
  try {
    const approval = asked ? getDb().prepare('SELECT * FROM approvals WHERE id = ?').get(id) as Approval | undefined : undefined
    if (approval) gromzoPost = post(approval, lang).catch((err) => { logger.error({ approvalId: id, err: err instanceof Error ? err.message : String(err) }, 'schedule_change: the Gromzo post failed'); return 'error' })
  } catch (err) {
    logger.error({ approvalId: id, err: err instanceof Error ? err.message : String(err) }, 'schedule_change: the Gromzo post failed')
  }
  return { status: 201, body: { ok: true, approvalId: id, contentHash: hash }, gromzoPost }
}

const BY_SETTING = { channel: 'setting', mode: 'internal_approvals' } as const

/** INTERNALAPPROVALS1222: with the owner's INTERNAL_APPROVALS on 'log', a just-filed proposal that needs no button is
 *  decided here through the same core and consumer as his click (hash, base and script re-checks included); the approval
 *  row names the setting as the decider. mainSession: calledFromMainSession, the requester's name is no proof of it.
 *  Null: the owner decides, notify him. Else the stored outcome. */
export function applyWithoutOwnerButton(approval: Approval, mainSession: boolean): string | null {
  if (!internalApprovalsLogOnly() || !approval.content_hash) return null
  const row = getDb().prepare('SELECT spec_json FROM schedule_change_specs WHERE approval_id = ?').get(approval.id) as { spec_json: string } | undefined
  if (!row) return null
  const needOwner = specsOf(JSON.parse(row.spec_json)).flatMap((x) => scheduleFieldsNeedingOwner(x, readScheduledTask(x.task), mainSession))
  if (needOwner.length) {
    logger.info({ approvalId: approval.id, fields: needOwner }, 'schedule_change still needs the owner: fields outside INTERNAL_APPROVALS')
    return null
  }
  const d = decideApproval({ approvalId: approval.id, status: 'approved', evidence: BY_SETTING, expectedContentHash: approval.content_hash })
  return d.outcome === 'decided' ? (scheduleChangeOutcome(approval.id) ?? 'unknown') : null
}

/** The stored outcome of a proposal (applied, refused:..., failed:...), null while none is recorded. */
export function scheduleChangeOutcome(approvalId: string): string | null {
  const row = getDb().prepare('SELECT outcome FROM schedule_change_specs WHERE approval_id = ?').get(approvalId) as { outcome: string | null } | undefined
  return row?.outcome ?? null
}

function setOutcome(approvalId: string, outcome: string): void {
  getDb().prepare('UPDATE schedule_change_specs SET outcome = ?, outcome_at = ? WHERE approval_id = ?').run(outcome, Math.floor(Date.now() / 1000), approvalId)
}

function alertMain(text: string): void {
  try { createAgentMessage('system', MAIN_AGENT_ID, text) } catch (err) { logger.error({ err }, 'schedule_change alert to the main agent failed') }
}

interface SpecRow { spec_json: string; content_hash: string; base_hash: string }
export type ConsumeStep = { go: true; specs: ScheduleChangeSpec[] } | { go: false; reason: string }

/** The transaction: consume, stamp, re-check the stored JSON and every task's base. Exported for the tests. */
export function consumeScheduleChangeStep(approvalId: string): ConsumeStep {
  const db = getDb()
  return db.transaction((): ConsumeStep => {
    const row = db.prepare('SELECT spec_json, content_hash, base_hash FROM schedule_change_specs WHERE approval_id = ?').get(approvalId) as SpecRow | undefined
    if (!row) return { go: false, reason: 'no_spec' }
    const c = consumeApproval({ id: approvalId, contentHash: row.content_hash, consumer: SCHEDULE_CHANGE_CATEGORY, messageId: approvalId, windowSeconds: SCHEDULE_CHANGE_CONSUME_WINDOW_S, category: SCHEDULE_CHANGE_CATEGORY })
    if (!c.ok) return { go: false, reason: `consume_refused:${c.reason}` }
    const stamped = db.prepare('UPDATE schedule_change_specs SET consumed_at = ? WHERE approval_id = ? AND consumed_at IS NULL').run(Math.floor(Date.now() / 1000), approvalId).changes
    if (stamped !== 1) throw new Error('schedule_change spec already consumed while its approval was not')
    const refuse = (reason: string): ConsumeStep => { setOutcome(approvalId, `refused:${reason}`); return { go: false, reason } }
    if (sha256(row.spec_json) !== row.content_hash) return refuse('spec_changed')
    const specs = specsOf(JSON.parse(row.spec_json))
    if (baseOf(specs) !== row.base_hash) return refuse('spec_changed')
    for (const spec of specs) {
      const which = specs.length > 1 ? `:${spec.task}` : ''
      // The owner approved a change of the task as it was; an edit since then would be overwritten unseen.
      if (readScheduledTask(spec.task)?.contentHash !== spec.base_hash) return refuse(`task_changed_since_proposal${which}`)
      if (which && foreignTaskBody(spec.task)) return refuse(`task_not_registered${which}`)
      if (spec.preCheckSha256) {
        const bytes = typeof spec.changes.preCheck === 'string' ? preCheckBytes(spec.task, spec.changes.preCheck) : null
        if (!bytes || sha256Bytes(bytes) !== spec.preCheckSha256) return refuse(`precheck_script_changed${which}`)
      }
    }
    return { go: true, specs }
  })()
}

/** The schedule_change consumer: called by the decision core after an approval of this category committed. */
export function consumeScheduleChange(approval: Approval): void {
  const step = consumeScheduleChangeStep(approval.id)
  if (!step.go) {
    if (!step.reason.startsWith('consume_refused:already_consumed')) {
      alertMain(`Az ütemezés-módosítás jóváhagyott kérése (${approval.id}) nem futott le: ${step.reason}. Semmi nem változott.`)
    }
    return
  }
  const done: string[] = []
  for (const spec of step.specs) {
    if (!applyOne(approval, spec, done)) return
    done.push(spec.task)
  }
  setOutcome(approval.id, 'applied')
  logger.info({ approvalId: approval.id, task: done.join(', ') }, 'schedule_change applied from an approved proposal')
}

/** One checked change through the PUT's write path. False: it stopped here, with the outcome and the alert written; done
 *  names the tasks of the same batch that are changed already (nothing takes them back). */
function applyOne(approval: Approval, spec: ScheduleChangeSpec, done: string[]): boolean {
  const stop = (outcome: string, alert: string): false => {
    setOutcome(approval.id, done.length ? `${outcome} (applied before it: ${done.join(', ')})` : outcome)
    alertMain(alert + (done.length ? ` A köteg itt megállt; előtte már átíródott: ${done.join(', ')}.` : ''))
    return false
  }
  try {
    // The registration re-checks the approved preCheck bytes on the very read it registers (the step's check is earlier).
    // Applied on the INTERNAL_APPROVALS setting: the action-log row names the setting and who asked, and comes first.
    const setting = approvalResolvedBy(BY_SETTING)
    const bySetting = approval.resolved_by === setting
    const by = bySetting ? { source: `approval:schedule_change:${setting}`, actor: approval.agent_id } : { source: 'approval:schedule_change', actor: null }
    const r = applyScheduleUpdate(spec.task, spec.changes as ScheduleUpdate, by.source, { preCheckSha256: spec.preCheckSha256, actor: by.actor, logFirst: bySetting })
    if (r.status === 200) return true
    return stop(`failed:${r.status}:${String(r.body.error ?? '')}`, `Az ütemezés-módosítás jóváhagyott kérése (${approval.id}, ${spec.task}) nem ment át: ${r.status} ${String(r.body.error ?? '')}.`)
  } catch (err) {
    if ((err as { code?: unknown }).code === 'precheck_script_changed') {
      // The files are written but must not run: no registry entry, so the runner skips the task.
      try { unregisterScheduledTask(spec.task) } catch (e) { logger.error({ err: e, task: spec.task }, 'schedule_change: unregister after a refused registration failed') }
      return stop('refused:precheck_script_changed', `Az ütemezés-módosítás jóváhagyott kérése (${approval.id}, ${spec.task}) nem lett regisztrálva: precheck_script_changed (a preCheck-szkript a jóváhagyás után megváltozott). A feladat fájljai átíródtak, de regisztráció nélkül a futtató kihagyja: nézd meg.`)
    }
    const why = err instanceof Error ? err.message : String(err)
    return stop(`failed:exception:${why}`, `Az ütemezés-módosítás jóváhagyott kérése (${approval.id}, ${spec.task}) hibával megállt: ${why}. Nézd meg a feladatot.`)
  }
}

let registered = false
export function registerScheduleChangeConsumer(): void {
  if (registered) return
  registerApprovalConsumer(SCHEDULE_CHANGE_CATEGORY, consumeScheduleChange)
  registered = true
}

export function sweepScheduleChangeOnStart(): { consumed: number; interrupted: number } {
  const db = getDb()
  const pending = db.prepare(`
    SELECT a.* FROM approvals a JOIN schedule_change_specs s ON s.approval_id = a.id
    WHERE a.category = ? AND a.status = 'approved' AND a.consumed_at IS NULL AND s.consumed_at IS NULL
  `).all(SCHEDULE_CHANGE_CATEGORY) as Approval[]
  const interrupted = db.prepare('SELECT approval_id FROM schedule_change_specs WHERE consumed_at IS NOT NULL AND outcome IS NULL').all() as Array<{ approval_id: string }>
  for (const r of interrupted) {
    setOutcome(r.approval_id, 'interrupted')
    alertMain(`Az ütemezés-módosítás jóváhagyott kérése (${r.approval_id}) a fogyasztás után megszakadt (újraindulás). Nem futtatom újra: nézd meg a feladatot, és ha kell, kérd újra.`)
  }
  for (const a of pending) consumeScheduleChange(a)
  return { consumed: pending.length, interrupted: interrupted.length }
}
