// Who may take which card: the work kind and the project of a card, checked against the owner's role table.
//
// store/szereptabla.json is the owner's file; the dashboard loads it into kanban_role_permissions. The RULE is the triggers
// below, so it holds for every writer of kanban_cards (the API, the card script, a raw sqlite3 line). Nothing else
// repeats it: the API and the script run their write, and turn the trigger's refusal into an answer that names who may
// take the card.
//
// An empty kanban_role_permissions stops nothing: an install without the file works as before. A name with no row at all (a
// person, an outside author) is free; an AGENT the file does not list gets a row that permits nothing, so a forgotten
// agent is told apart from a person.
import { readFileSync, unwatchFile, watchFile } from 'node:fs'
import type Database from 'better-sqlite3'
import { logger } from './logger.js'

type Db = Database.Database

/** Every refusal and warning starts with one of these; the API, the script and the list of warnings look for them. */
export const ROLE_REFUSAL_PREFIX = '[SZEREP-KAPU]'
export const ROLE_WARNING_PREFIX = '[SZEREP-FIGYELMEZTETÉS]'
export const ROLE_COMMENT_AUTHOR = 'szerep-kapu (trigger)'

// RAISE takes a constant text only (an expression needs a newer SQLite than the oldest one that opens this database),
// so the names are added by the writer that catches it.
const HOW = 'A munkafajta és a projekt ugyanabban a lépésben megadható: az API-n work_kind és project, a kártya-szkriptben --work-kind és --project.'
const REASONS = {
  unlisted: `Ennek az ügynöknek nincs sora a szereptáblában, ezért nem kaphat lapot.`,
  no_kind: `A lapon nincs munkafajta, enélkül ügynök nem kaphatja meg. ${HOW}`,
  not_permitted: `A szereptábla szerint a felelős ezt a munkafajtát ezen a projekten nem végezheti. ${HOW}`,
} as const
export type RoleReason = keyof typeof REASONS
// A refused new card must not be lost (a customer's letter behind it): said on every refusal of an insert.
const NEW_CARD = ' Új lap felelős nélkül így is létrehozható: az API-n assignee nélkül, a kártya-szkriptben --nincs-felelos kapcsolóval.'

// The one spelling of a name, a kind and a project: without the spaces and line breaks around it (SQLite's trim() alone
// leaves a tab or a line break, and "agent-a\n" would then be a stranger), ASCII letters lower-cased.
const norm = (x: string): string => `lower(trim(COALESCE(${x}, ''), char(9, 10, 11, 12, 13, 32, 160)))`
/** norm() for a value on this side. */
export function normRoleName(v: string): string {
  return v.normalize('NFC').replace(/^[\t-\r \u00a0]+|[\t-\r \u00a0]+$/g, '').replace(/[A-Z]/g, (c) => c.toLowerCase())
}

const AGENT = norm('NEW.assignee')
const KIND = norm('NEW.work_kind')
const PROJECT = norm('NEW.project')

const OPEN = `NEW.status != 'done' AND NEW.archived_at IS NULL`
// An agent of the table, no permission for this kind and project, no living exception for exactly this content.
const BREAKS = `EXISTS (SELECT 1 FROM kanban_role_permissions WHERE agent = ${AGENT})
      AND NOT EXISTS (SELECT 1 FROM kanban_role_permissions WHERE agent = ${AGENT} AND kind = ${KIND} AND kind != ''
                      AND (project = '*' OR (project = ${PROJECT} AND project != '')))
      AND NOT EXISTS (SELECT 1 FROM kanban_role_exceptions WHERE card_id = NEW.id AND ended_at IS NULL
                      AND agent = ${AGENT} AND work_kind = ${KIND} AND project = ${PROJECT})`
// The moments: a new owner, a start, a card opened again, another kind or project. A title, a comment, a close or a
// move inside the queue is none of them, so running work is never touched.
const MOMENT = `(${norm('OLD.assignee')} != ${AGENT}
      OR ${norm('OLD.work_kind')} != ${KIND}
      OR ${norm('OLD.project')} != ${PROJECT}
      OR (NEW.status = 'in_progress' AND OLD.status != 'in_progress')
      OR OLD.status = 'done'
      OR OLD.archived_at IS NOT NULL)`
const WATCHED = 'assignee, work_kind, project, status, archived_at'

const UNLISTED = `EXISTS (SELECT 1 FROM kanban_role_permissions WHERE agent = ${AGENT} AND kind = '' AND project = 'unlisted')`
const pick = (f: (reason: RoleReason) => string): string =>
  `CASE WHEN ${UNLISTED} THEN ${f('unlisted')} WHEN ${KIND} = '' THEN ${f('no_kind')} ELSE ${f('not_permitted')} END`
const modeIs = (mode: RoleMode): string => `(SELECT mode FROM kanban_role_rule_state WHERE id = 1) = '${mode}'`

const shown = (x: string): string => `COALESCE(NULLIF(trim(${x}), ''), 'nincs megadva')`
const WARN_TEXT = `'${ROLE_WARNING_PREFIX} ' || ${pick((r) => `'${REASONS[r]}'`)}
      || ' Felelős: ' || trim(NEW.assignee) || ', munkafajta: ' || ${shown('NEW.work_kind')} || ', projekt: ' || ${shown('NEW.project')} || '.'`

export type RoleMode = 'warn' | 'stop'

const TRIGGERS: Record<string, string> = {
  kanban_cards_role_stop_insert: `BEFORE INSERT ON kanban_cards FOR EACH ROW
    WHEN ${modeIs('stop')} AND ${OPEN} AND ${BREAKS}
    BEGIN SELECT ${pick((r) => `RAISE(ABORT, '${ROLE_REFUSAL_PREFIX} ${REASONS[r]}${NEW_CARD}')`)}; END`,
  kanban_cards_role_stop_update: `BEFORE UPDATE OF ${WATCHED} ON kanban_cards FOR EACH ROW
    WHEN ${modeIs('stop')} AND ${OPEN} AND ${MOMENT} AND ${BREAKS}
    BEGIN SELECT ${pick((r) => `RAISE(ABORT, '${ROLE_REFUSAL_PREFIX} ${REASONS[r]}')`)}; END`,
  // A warning is written once per card and text: a card moved back and forth does not fill up with it. automated = 1,
  // so the stuck-card check does not take it for work.
  ...Object.fromEntries([['insert', 'INSERT', ''], ['update', `UPDATE OF ${WATCHED}`, `AND ${MOMENT}`]].map(([name, event, moment]) => [
    `kanban_cards_role_warn_${name}`,
    `AFTER ${event} ON kanban_cards FOR EACH ROW
    WHEN ${modeIs('warn')} AND ${OPEN} ${moment} AND ${BREAKS}
    BEGIN
      INSERT INTO kanban_comments (card_id, author, content, created_at, automated)
      SELECT NEW.id, '${ROLE_COMMENT_AUTHOR}', w.content, CAST(strftime('%s','now') AS INTEGER), 1
        FROM (SELECT ${WARN_TEXT} AS content) w
       WHERE NOT EXISTS (SELECT 1 FROM kanban_comments c WHERE c.card_id = NEW.id AND c.content = w.content);
    END`,
  ])),
  // An exception is for one spell of work: it ends with the card, and a card opened again needs a new one. A deleted
  // card takes it along, or a new card with the same id would inherit it.
  kanban_cards_role_exception_ends: `AFTER UPDATE OF status, archived_at ON kanban_cards FOR EACH ROW
    WHEN NEW.status = 'done' OR NEW.archived_at IS NOT NULL
    BEGIN UPDATE kanban_role_exceptions SET ended_at = CAST(strftime('%s','now') AS INTEGER) WHERE card_id = NEW.id AND ended_at IS NULL; END`,
  kanban_cards_role_exception_deleted: `AFTER DELETE ON kanban_cards FOR EACH ROW
    BEGIN UPDATE kanban_role_exceptions SET ended_at = CAST(strftime('%s','now') AS INTEGER) WHERE card_id = OLD.id AND ended_at IS NULL; END`,
}
export const ROLE_TRIGGER_NAMES: readonly string[] = Object.keys(TRIGGERS)

/** The column, the tables and the triggers. After the 'testing' rebuild of kanban_cards (it copies a fixed column list)
 *  and after kanban_comments has its `automated` column. A trigger naming a missing column would make every card write
 *  fail, so without the columns there is no trigger. */
export function ensureKanbanRoleSchema(db: Db): boolean {
  const has = (table: string, column: string): boolean =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === column)
  if (!has('kanban_cards', 'work_kind')) db.exec('ALTER TABLE kanban_cards ADD COLUMN work_kind TEXT')
  db.exec(`
    CREATE TABLE IF NOT EXISTS kanban_role_permissions (
      agent TEXT NOT NULL, kind TEXT NOT NULL, project TEXT NOT NULL, PRIMARY KEY (agent, kind, project)
    );
    CREATE TABLE IF NOT EXISTS kanban_role_rule_state (
      id INTEGER PRIMARY KEY CHECK (id = 1), mode TEXT NOT NULL CHECK (mode IN ('warn', 'stop')), loaded_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS kanban_role_exceptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, card_id TEXT NOT NULL, agent TEXT NOT NULL, work_kind TEXT NOT NULL,
      project TEXT NOT NULL, owner_words TEXT NOT NULL, approval_id TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL, ended_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_kanban_role_exceptions_card ON kanban_role_exceptions(card_id);
  `)
  const ready = has('kanban_comments', 'automated')
  if (!ready) logger.error('kanban_comments has no automated column -- the role rule is NOT in force')
  // One immediate transaction, as for the version trigger in db.ts: no write slips in between a drop and its create.
  db.transaction(() => {
    for (const [name, body] of Object.entries(TRIGGERS)) {
      db.exec(`DROP TRIGGER IF EXISTS ${name}`)
      if (ready) db.exec(`CREATE TRIGGER ${name} ${body}`)
    }
  }).immediate()
  return ready
}

// --- the owner's file ---

export interface RoleTable { mode: RoleMode; rows: Array<[agent: string, kind: string, project: string]> }

const MODES: Record<string, RoleMode> = { figyelmeztet: 'warn', 'megállít': 'stop' }
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** The file's rows, or an error that says what is wrong. All or nothing: a half-read table would refuse good cards or
 *  let bad ones through. `agents`: every agent of this install; one the file does not name gets an 'unlisted' row.
 *  `mainAliases`: the main agent's names, any of which may stand on a card or in the file. */
export function parseRoleTable(text: string, agents: readonly string[], mainAliases: readonly string[] = []): RoleTable {
  const file: unknown = JSON.parse(text)
  if (!isObj(file)) throw new Error('the file is not a JSON object')
  const modeWord = file.mod ?? 'figyelmeztet'
  const mode = typeof modeWord === 'string' && Object.hasOwn(MODES, modeWord.normalize('NFC')) ? MODES[modeWord.normalize('NFC')] : undefined
  if (!mode) throw new Error(`mod: ${JSON.stringify(modeWord)}; one of ${Object.keys(MODES).join(', ')}`)
  const list = (key: string): Set<string> => {
    const v = file[key]
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !normRoleName(x) || normRoleName(x) === '*')) throw new Error(`${key}: a list of names is needed`)
    return new Set(v.map((x: string) => normRoleName(x)))
  }
  const kinds = list('munkafajtak')
  const projects = list('projektek')
  if (!isObj(file.ugynokok)) throw new Error('ugynokok: an object is needed')

  const main = new Set(mainAliases.map(normRoleName).filter(Boolean))
  const byAgent = new Map<string, Array<[string, string]>>()
  for (const [rawName, entry] of Object.entries(file.ugynokok)) {
    const name = normRoleName(rawName)
    if (!name) throw new Error('ugynokok: an empty name')
    if (!isObj(entry)) throw new Error(`${rawName}: an object is needed`)
    const unknown = Object.keys(entry).filter((k) => k !== 'munka' && k !== 'megjegyzes')
    if (unknown.length) throw new Error(`${rawName}: unknown key ${unknown.join(', ')} (projects are given under munka, per kind)`)
    if (!isObj(entry.munka)) throw new Error(`${rawName}: munka must give the projects of each kind`)
    const rows: Array<[string, string]> = []
    for (const [rawKind, given] of Object.entries(entry.munka)) {
      const kind = normRoleName(rawKind)
      if (!kinds.has(kind)) throw new Error(`${rawName}: ${rawKind} is not in munkafajtak`)
      if (!Array.isArray(given) || given.length === 0) throw new Error(`${rawName}, ${rawKind}: a list of projects is needed`)
      for (const p of given) {
        const project = typeof p === 'string' ? normRoleName(p) : ''
        if (project !== '*' && !projects.has(project)) throw new Error(`${rawName}, ${rawKind}: ${JSON.stringify(p)} is not in projektek`)
        rows.push([kind, project])
      }
    }
    for (const n of main.has(name) ? main : [name]) {
      if (byAgent.has(n)) throw new Error(`${rawName}: listed twice`)
      byAgent.set(n, rows)
    }
  }
  // No agent at all in the file: the rule is off, and the install's agents get no row either.
  if (byAgent.size === 0) return { mode, rows: [] }
  const out = new Map<string, [string, string, string]>()
  const add = (agent: string, kind: string, project: string): void => { out.set(JSON.stringify([agent, kind, project]), [agent, kind, project]) }
  for (const [agent, rows] of byAgent) {
    if (rows.length === 0) add(agent, '', 'none')
    for (const [kind, project] of rows) add(agent, kind, project)
  }
  for (const agent of [...agents.map(normRoleName), ...main]) if (agent && !byAgent.has(agent)) add(agent, '', 'unlisted')
  return { mode, rows: [...out.values()] }
}

export function writeRoleTable(db: Db, table: RoleTable, now = Math.floor(Date.now() / 1000)): void {
  db.transaction(() => {
    db.prepare('DELETE FROM kanban_role_permissions').run()
    const insert = db.prepare('INSERT INTO kanban_role_permissions (agent, kind, project) VALUES (?, ?, ?)')
    for (const row of table.rows) insert.run(...row)
    db.prepare('INSERT INTO kanban_role_rule_state (id, mode, loaded_at) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET mode = excluded.mode, loaded_at = excluded.loaded_at').run(table.mode, now)
  }).immediate()
}

/** With the old table kept (the file is missing or wrong), an agent added since still gets its 'unlisted' row. */
export function addUnlistedAgents(db: Db, agents: readonly string[]): void {
  if (!db.prepare('SELECT 1 FROM kanban_role_permissions LIMIT 1').get()) return
  const insert = db.prepare(`INSERT INTO kanban_role_permissions (agent, kind, project) SELECT @a, '', 'unlisted' WHERE NOT EXISTS (SELECT 1 FROM kanban_role_permissions WHERE agent = @a)`)
  for (const a of agents.map(normRoleName)) if (a) insert.run({ a })
}

/** What the last load found, for GET /api/kanban/roles: the owner edits the file by hand, and a wrong one keeps the old
 *  table, which nobody would notice from the board. */
let lastProblem: string | null = null
export function roleFileProblem(): string | null { return lastProblem }

/** Loads the owner's file. A missing or wrong file leaves the loaded table as it is: a slip of the hand must not switch
 *  the rule off. Never throws; true when the file was taken. */
export function loadRoleFile(db: Db, file: string, agents: readonly string[], mainAliases: readonly string[] = []): boolean {
  try {
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      const loaded = !!db.prepare('SELECT 1 FROM kanban_role_permissions LIMIT 1').get()
      lastProblem = loaded ? 'the file is missing; the table loaded before stays in force' : null
      if (loaded) logger.warn({ file }, 'role table: the file is missing, the table loaded before stays in force')
      addUnlistedAgents(db, agents)
      return false
    }
    const table = parseRoleTable(text, agents, mainAliases)
    writeRoleTable(db, table)
    lastProblem = null
    logger.info({ mode: table.mode, rows: table.rows.length }, 'role table loaded')
    return true
  } catch (err) {
    let state = 'the table loaded before stays in force'
    try {
      if (!db.prepare('SELECT 1 FROM kanban_role_permissions LIMIT 1').get()) state = 'no table was loaded before, so the rule is switched off'
    } catch { /* the database itself is the trouble, logged below */ }
    lastProblem = `${(err as Error).message}; ${state}`
    logger.error({ err, file }, `role table: the file was NOT taken, ${state}`)
    try { addUnlistedAgents(db, agents) } catch { /* the database itself is the trouble, logged above */ }
    return false
  }
}

/** Loads the file now and whenever it changes (mtime polling, as the egress list: an editor may replace the file). The
 *  poll never keeps the process alive. Returns the stop. */
export function watchRoleFile(load: () => void, file: string, intervalMs = 5000): () => void {
  load()
  watchFile(file, { interval: intervalMs, persistent: false }, load)
  return () => unwatchFile(file, load)
}

// --- an exception, on the owner's approval (src/web/role-exception-approval.ts) ---

/** What a card's exception is bound to, spelled as the triggers spell it: the exception they look for holds these very
 *  values. `created_at` tells a deleted card from a new one with the same id. */
export interface RoleCard { title: string; assignee: string; work_kind: string; project: string; created_at: number; open: boolean }

export function roleCard(db: Db, id: string): RoleCard | null {
  const row = db.prepare(`SELECT title, ${norm('assignee')} AS assignee, ${norm('work_kind')} AS work_kind, ${norm('project')} AS project,
    created_at, (status != 'done' AND archived_at IS NULL) AS open FROM kanban_cards WHERE id = ?`).get(id) as (Omit<RoleCard, 'open'> & { open: number }) | undefined
  return row ? { ...row, open: row.open === 1 } : null
}

/** What the rule says of this card in this agent's hands: 'free' (no row in the table: a person, or the rule is off),
 *  'permitted', 'excepted' (a living exception) or 'blocked'. BREAKS above, asked before the agent has the card. */
export function roleStanding(db: Db, cardId: string, agent: string, card: Pick<RoleCard, 'work_kind' | 'project'>): 'free' | 'permitted' | 'excepted' | 'blocked' {
  const p = { id: cardId, agent, kind: card.work_kind, project: card.project }
  const holds = (sql: string): boolean => !!db.prepare(sql).get(p)
  if (!holds('SELECT 1 FROM kanban_role_permissions WHERE agent = @agent')) return 'free'
  if (holds(`SELECT 1 FROM kanban_role_permissions WHERE agent = @agent AND kind = @kind AND kind != ''
    AND (project = '*' OR (project = @project AND project != ''))`)) return 'permitted'
  return holds(`SELECT 1 FROM kanban_role_exceptions WHERE card_id = @id AND ended_at IS NULL
    AND agent = @agent AND work_kind = @kind AND project = @project`) ? 'excepted' : 'blocked'
}

/** Called only by the consumer of the owner's approval. approval_id is UNIQUE: one approval, one exception. */
export function addRoleException(db: Db, e: { card_id: string; agent: string; work_kind: string; project: string; owner_words: string; approval_id: string }): void {
  db.prepare(`INSERT INTO kanban_role_exceptions (card_id, agent, work_kind, project, owner_words, approval_id, created_at)
    VALUES (@card_id, @agent, @work_kind, @project, @owner_words, @approval_id, CAST(strftime('%s','now') AS INTEGER))`).run(e)
}

// --- a refusal, for the writers on this side ---

/** Who may take a card of this kind and project. Empty for a kind nobody has, or no kind. */
export function rolesAllowedFor(db: Db, kind: string | null | undefined, project: string | null | undefined): string[] {
  return (db.prepare(`SELECT DISTINCT agent FROM kanban_role_permissions
    WHERE kind = @kind AND kind != '' AND (project = '*' OR (project = @project AND project != '')) ORDER BY agent`)
    .all({ kind: normRoleName(kind ?? ''), project: normRoleName(project ?? '') }) as { agent: string }[]).map((r) => r.agent)
}

/** The kinds and projects somebody may work on, for the dashboard's form. Empty lists: the rule is off. */
export function roleChoices(db: Db): { mode: RoleMode | null; kinds: string[]; projects: string[] } {
  const names = (sql: string): string[] => (db.prepare(sql).all() as { v: string }[]).map((r) => r.v)
  const kinds = names(`SELECT DISTINCT kind AS v FROM kanban_role_permissions WHERE kind != '' ORDER BY v`)
  const state = db.prepare('SELECT mode FROM kanban_role_rule_state WHERE id = 1').get() as { mode: RoleMode } | undefined
  return {
    mode: db.prepare('SELECT 1 FROM kanban_role_permissions LIMIT 1').get() ? state?.mode ?? null : null,
    kinds,
    projects: names(`SELECT DISTINCT project AS v FROM kanban_role_permissions WHERE kind != '' AND project != '*' ORDER BY v`),
  }
}

/** The rule refused the write; nothing was written. */
export class KanbanRoleError extends Error {
  constructor(message: string, readonly allowed: string[], readonly kinds: string[]) {
    super(message)
    this.name = 'KanbanRoleError'
  }
}

/** The body of the 409. A colleague's board shows only the owner's chosen part of the cards: the agents who may take the
 *  card are not named there. */
export function roleRefusalAnswer(err: KanbanRoleError, path: string): Record<string, unknown> {
  return path.startsWith('/api/board')
    ? { error: 'A szereptábla szerint ez a felelős ezt a munkafajtát ezen a projekten nem kaphatja meg.', reason: 'role_refused' }
    : { error: err.message, reason: 'role_refused', allowed: err.allowed, kinds: err.kinds }
}

/** Runs a card write; the rule's refusal comes out as a KanbanRoleError that names who may take the card. `card` gives
 *  the kind and project the write would have left on it. */
export function withRoleRefusal<T>(db: Db, card: () => { work_kind?: string | null; project?: string | null }, write: () => T): T {
  try {
    return write()
  } catch (err) {
    const message = (err as { message?: unknown })?.message
    if (typeof message !== 'string' || !message.startsWith(ROLE_REFUSAL_PREFIX) || err instanceof KanbanRoleError) throw err
    const { work_kind, project } = card()
    const allowed = rolesAllowedFor(db, work_kind, project)
    const kinds = roleChoices(db).kinds
    const names = normRoleName(work_kind ?? '')
      ? `Ezt a lapot most megkaphatja: ${allowed.join(', ') || 'egyetlen ügynök sem'}.`
      : `Munkafajták: ${kinds.join(', ')}.`
    throw new KanbanRoleError(`${message} ${names}`, allowed, kinds)
  }
}
