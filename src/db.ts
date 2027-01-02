import Database from 'better-sqlite3'
import { join } from 'node:path'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, chmodSync, openSync, closeSync, statSync } from 'node:fs'
import { STORE_DIR, DB_FILENAME, ALLOWED_CHAT_ID, OLLAMA_URL, APP_TZ, EMBED_URL, EMBED_API_KEY, EMBED_MODEL, EMBED_DIMS, MAIN_AGENT_ID, KANBAN_LABEL_COLORS } from './config.js'
import { stampDailyLogHeading } from './daily-log-heading.js'
import { isSearchStopword } from './memory-search-stopwords.js'
import { getEffectiveSettingValue } from './settings-store.js'
import { logger } from './logger.js'
import { TOOL_TIMEOUTS } from './tool-timeouts.js'
import { triggerLikeClause } from './homoglyph.js'
import type { KanbanWaitReason } from './board-text.js'
import type { LiveKanban } from './web/heartbeat-kanban-verify.js'
import { compareDeliveryOrder, deliveryRankSql, rankedSenders } from './delivery-order.js'
import { ensureInboundSigKey, rowSigOk, signRow } from './inbound-sig.js'
import { toBudapestTs, type TsRange } from './date-range.js'

let db: Database.Database
// The path the CURRENT handle was opened on (null for ':memory:'). Kept so
// size reporting measures the database actually being served, not a
// re-derived default path that an override would silently diverge from.
let openedDbPath: string | null = null

// Lock the DB file and its sidecars (WAL, SHM, rollback journal) down to
// owner-only. better-sqlite3 opens the main file with the process umask
// (typically 0o644), which leaves a TOCTOU window where any other local
// process -- malicious npm postinstall, rogue shell script, unrelated
// tool running under the operator's UID -- can open() it for read BEFORE
// we narrow the mode. The narrowed chmod would not revoke an already-
// opened fd. Defense in depth:
//   (1) Pre-create the main DB file via openSync('wx', 0o600) so better-
//       sqlite3 inherits the tight mode on fresh installs and the race
//       window is closed entirely.
//   (2) After Database() + PRAGMA wal, chmod the sidecars (WAL/SHM/
//       journal) -- they were created during the pragma call at umask.
//       This path also fixes older installs whose files sit at 0o644.
function tightenDbPermissions(dbPath: string): void {
  const sidecars = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`]
  for (const path of sidecars) {
    if (!existsSync(path)) continue
    try { chmodSync(path, 0o600) } catch (err) {
      logger.warn({ err, path }, 'Failed to tighten DB file permissions')
    }
  }
}

// The claim lock's schema -- three columns on kanban_cards and the
// triggers that release a claim. Exported (and handed the connection) so the
// failure path can be tested on a handle whose ALTER fails.
//
// Columns: NULL claimed_by = unclaimed; a claim whose claim_expires_at is in the
// past is treated as unclaimed by every reader and writer (TTL, so a crashed
// agent cannot hold a card forever). Each column is added only when PRAGMA
// table_info says it is missing (the conversation_log pattern), so the ALTER
// never fails "normally" and a REAL failure (disk, lock, corrupt schema) is not
// mistaken for "already exists": it is logged at error level. The triggers
// reference NEW.claimed_by, so they are created ONLY when all three columns are
// present -- a trigger over a missing column would break every later status
// UPDATE on the board, a far worse outcome than a claim API that answers 500.
//
// Triggers (every writer: API, dashboard drag, raw SQL). A claim is released when
//   - the card is done or archived (the work is over);
//   - the card moves INTO waiting or testing (the documented handoff: a blocked
//     agent reassigns the card and sets waiting; a review close sets testing --
//     the next agent must be able to claim it, not get 409 for up to the TTL);
//   - the assignee actually changes to someone other than the holder (a
//     handoff by reassignment).
// Kept on: in_progress <-> in_progress, renewals, sort reorders, and a whole-card
// PUT that echoes the same assignee/status back. The inner UPDATEs touch only
// the claim columns, so they cannot re-fire these or the updated_at triggers.
export const KANBAN_CLAIM_COLUMNS = ['claimed_by TEXT', 'claimed_at INTEGER', 'claim_expires_at INTEGER'] as const

export function ensureKanbanClaimSchema(d: Database.Database): boolean {
  // ONE immediate transaction for the whole step: two processes starting on the
  // same file (dashboard + a script) otherwise interleave DROP, DROP, CREATE,
  // CREATE and the second CREATE fails with "trigger ... already exists", taking
  // that startup down; the column check-then-ALTER races the same way. The
  // transaction also closes the window in which a card write would find no
  // release trigger in place.
  return d.transaction((): boolean => ensureKanbanClaimSchemaStep(d)).immediate()
}

function ensureKanbanClaimSchemaStep(d: Database.Database): boolean {
  const present = () => new Set(
    (d.prepare('PRAGMA table_info(kanban_cards)').all() as { name: string }[]).map((c) => c.name),
  )
  const have = present()
  for (const col of KANBAN_CLAIM_COLUMNS) {
    const name = col.split(' ')[0]
    if (have.has(name)) continue
    try {
      d.exec(`ALTER TABLE kanban_cards ADD COLUMN ${col}`)
    } catch (err) {
      logger.error({ err, column: name }, 'kanban_cards claim-column migration FAILED -- claim lock disabled')
    }
  }
  const after = present()
  const missing = KANBAN_CLAIM_COLUMNS.map((c) => c.split(' ')[0]).filter((n) => !after.has(n))
  if (missing.length > 0) {
    logger.error({ missing }, 'kanban_cards claim columns missing -- claim release triggers NOT created')
    return false
  }
  const clear = 'UPDATE kanban_cards SET claimed_by = NULL, claimed_at = NULL, claim_expires_at = NULL WHERE id = NEW.id;'
  // DROP + CREATE (not IF NOT EXISTS alone) so a changed definition reaches a DB
  // that already carries an older one.
  d.exec('DROP TRIGGER IF EXISTS kanban_cards_claim_clears_on_status')
  d.exec(`
    CREATE TRIGGER kanban_cards_claim_clears_on_status
    AFTER UPDATE OF status, archived_at ON kanban_cards
    FOR EACH ROW WHEN NEW.claimed_by IS NOT NULL AND (
      NEW.status = 'done'
      OR NEW.archived_at IS NOT NULL
      OR (NEW.status != OLD.status AND NEW.status IN ('waiting', 'testing'))
    )
    BEGIN
      ${clear}
    END
  `)
  d.exec('DROP TRIGGER IF EXISTS kanban_cards_claim_clears_on_reassign')
  d.exec(`
    CREATE TRIGGER kanban_cards_claim_clears_on_reassign
    AFTER UPDATE OF assignee ON kanban_cards
    FOR EACH ROW WHEN NEW.claimed_by IS NOT NULL
      AND lower(COALESCE(NEW.assignee, '')) != lower(COALESCE(OLD.assignee, ''))
      AND lower(COALESCE(NEW.assignee, '')) != lower(NEW.claimed_by)
    BEGIN
      ${clear}
    END
  `)
  return true
}

// Parsed-embedding cache for vectorSearch. vectorSearch used to SELECT * every embedded
// memory and JSON.parse each vector (~16 KB of JSON text) on EVERY call, synchronously:
// on a store with ~8400 vectors that held the event loop for 0.8-2.2 s per call, and
// memory recall runs it on every inbound message. The parsed vectors live
// here, keyed by memory id and fingerprinted by octet_length(embedding), which SQLite
// reads from the record header without loading the value. Every in-process write of an
// embedding also drops its entry (forgetCachedEmbedding), and initDatabase() and
// clearMemoryCache() empty the cache. A tool that rewrites vectors from OUTSIDE this
// process is caught by the fingerprint in the normal case (a different vector almost
// always has a different JSON byte length) and in every case by a restart. Declared
// above initDatabase so no code path can reach it inside its temporal dead zone.
// vec: the stored text parsed to an array of plain numbers (the normal case).
// Otherwise vec is null and `parsed` holds whatever JSON.parse returned, or `failed`
// says it threw; such a row is scored by the old code verbatim (see vectorSearch).
type CachedEmbedding = { len: number; vec: Float64Array | null; parsed: unknown; failed: boolean; normSq: number }
const embeddingCache = new Map<number, CachedEmbedding>()
const EMBEDDING_CACHE_MAX = 200_000
// What the embedding_model column records: the model, plus the truncation
// when EMBED_DIMS is set, so a change of either one marks old vectors as
// another model's (excluded from search, re-embedded by the backfill).
// Read at call time, not at import: many tests mock config.js without the
// EMBED_* settings, and a module-level read fails their import.
function embedIdentity(): string {
  return EMBED_DIMS > 0 ? `${EMBED_MODEL}@${EMBED_DIMS}` : EMBED_MODEL
}
export function forgetCachedEmbedding(id: number | bigint): void { embeddingCache.delete(Number(id)) }
/** Exposed for tests only. */
export function getEmbeddingCacheSize(): number { return embeddingCache.size }

// dbPathOverride is for tests: pass ':memory:' (or a temp file path) to open an
// isolated database instead of the real store/claudeclaw.db. ':memory:' has no
// path to chmod, so the file-precreate (openSync 'wx') and tightenDbPermissions
// steps are skipped for it. A real on-disk override path (e.g. a /tmp temp file)
// STILL gets pre-create + tighten -- this lets the permission tests exercise the
// tightening logic on a throwaway file instead of touching the prod DB. The
// STORE_DIR mkdir stays prod-only; a temp-file override owns its own directory.
/** Test seam (DELEGAPPROVER1123): runs inside the approval_events rebuild, after the old table is dropped and before
 *  the new one takes its name, so a test can fail the rebuild at its most dangerous point. */
let approvalEventsRebuildHookForTest: (() => void) | null = null
export function _setApprovalEventsRebuildHookForTest(fn: (() => void) | null): void { approvalEventsRebuildHookForTest = fn }

/**
 * DELEGAPPROVER1123: rebuilds approval_events so its CHECK accepts 'decided'. The whole rebuild (new table, copy, drop,
 * rename, index) is ONE transaction (BEGIN IMMEDIATE ... COMMIT, ROLLBACK on any error): a failure or a crash midway
 * leaves the original audit table and every row of it as they were, and the next start runs it again. Idempotent: a
 * table that already accepts 'decided' (or a fresh one) is left alone. Throws after the rollback.
 */
function migrateApprovalEventsDecided(): void {
  const aeSchema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='approval_events'").get() as { sql: string } | undefined
  if (!aeSchema?.sql || aeSchema.sql.includes("'decided'")) return
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(`
      CREATE TABLE approval_events_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        approval_id TEXT NOT NULL,
        event TEXT NOT NULL CHECK(event IN ('consumed','consume_refused','consumed_backfill','decided')),
        reason TEXT,
        actor TEXT,
        ref TEXT,
        created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
      )
    `)
    db.exec(`
      INSERT INTO approval_events_new (id, approval_id, event, reason, actor, ref, created_at)
        SELECT id, approval_id, event, reason, actor, ref, created_at FROM approval_events
    `)
    db.exec('DROP TABLE approval_events')
    approvalEventsRebuildHookForTest?.()
    db.exec('ALTER TABLE approval_events_new RENAME TO approval_events')
    db.exec('CREATE INDEX IF NOT EXISTS idx_approval_events_approval ON approval_events(approval_id, created_at)')
    db.exec('COMMIT')
  } catch (err) {
    if (db.inTransaction) db.exec('ROLLBACK')
    throw err
  }
}

export function initDatabase(dbPathOverride?: string): void {
  embeddingCache.clear() // ids are per database: a re-init (tests, ':memory:') must not reuse vectors
  const useOverride = dbPathOverride !== undefined
  const isMemory = dbPathOverride === ':memory:'
  if (!useOverride) mkdirSync(STORE_DIR, { recursive: true })
  // Idempotent re-init: close a previous handle before opening a new one
  // so repeated calls (tests, hot-reload, recovery paths) do not leak
  // the old better-sqlite3 fd.
  if (db) {
    try { db.close() } catch { /* already closed */ }
  }
  const dbPath = useOverride ? dbPathOverride! : join(STORE_DIR, DB_FILENAME)
  // Step 1: close the TOCTOU window on fresh installs. openSync with 'wx'
  // + 0o600 creates the file ONLY if it doesn't exist and sets the strict
  // mode atomically. better-sqlite3 then opens the existing file rather
  // than creating one at the default umask. Skipped only for ':memory:'.
  if (!isMemory && !existsSync(dbPath)) {
    try {
      closeSync(openSync(dbPath, 'wx', 0o600))
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      // EEXIST: a concurrent startup won the race and created it. The
      // tightenDbPermissions call below will correct its mode.
      if (code !== 'EEXIST') {
        logger.warn({ err, dbPath }, 'Pre-create of DB file failed, continuing; mode will be tightened post-open')
      }
    }
  }
  db = new Database(dbPath)
  openedDbPath = isMemory ? null : dbPath
  db.pragma('journal_mode = WAL')
  // Performance pragmas: safe with WAL, applied after journal_mode is set.
  // cache_size: negative value = kibibytes; -65536 → 64 MB page cache.
  // mmap_size: memory-mapped I/O in bytes; 256 MB. Skipped for :memory: (no file to map).
  // synchronous = NORMAL: safe under WAL (only full-fsync skipped, not the WAL checkpoint).
  db.pragma('cache_size = -65536')
  if (!isMemory) db.pragma('mmap_size = 268435456')
  db.pragma('synchronous = NORMAL')
  if (!isMemory) tightenDbPermissions(dbPath)

  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      chat_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      message_count INTEGER NOT NULL DEFAULT 0
    )
  `)

  // Migráció: message_count oszlop hozzáadása meglévő DB-hez
  try {
    db.exec('ALTER TABLE sessions ADD COLUMN message_count INTEGER NOT NULL DEFAULT 0')
  } catch {
    // már létezik, rendben
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id TEXT NOT NULL,
      topic_key TEXT,
      content TEXT NOT NULL,
      sector TEXT NOT NULL CHECK(sector IN ('semantic','episodic')),
      salience REAL NOT NULL DEFAULT 1.0,
      created_at INTEGER NOT NULL,
      accessed_at INTEGER NOT NULL
    )
  `)

  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
      content,
      content='memories',
      content_rowid='id'
    )
  `)

  db.exec(`
    CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
      INSERT INTO memories_fts(rowid, content) VALUES (new.id, new.content);
    END
  `)
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, content) VALUES('delete', old.id, old.content);
    END
  `)
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, content) VALUES('delete', old.id, old.content);
      INSERT INTO memories_fts(rowid, content) VALUES (new.id, new.content);
    END
  `)

  db.exec(`
    CREATE TABLE IF NOT EXISTS scheduled_tasks (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      prompt TEXT NOT NULL,
      schedule TEXT NOT NULL,
      next_run INTEGER NOT NULL,
      last_run INTEGER,
      last_result TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused')),
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_status_next ON scheduled_tasks(status, next_run)`)

  // --- Kanban ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS kanban_cards (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT,
      test_steps TEXT,
      status TEXT NOT NULL DEFAULT 'planned' CHECK(status IN ('planned','in_progress','testing','waiting','done')),
      assignee TEXT,
      priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('low','normal','high','urgent')),
      project TEXT,
      due_date INTEGER,
      sort_order REAL NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      archived_at INTEGER
    )
  `)
  // Migration: add project column to kanban_cards for installs created
  // before #89 (whose CREATE TABLE IF NOT EXISTS ran without `project`
  // and is a no-op on the next boot). Without this, createKanbanCard
  // and updateKanbanCard fail with `table kanban_cards has no column
  // named project` and no card can be saved.
  try {
    db.exec('ALTER TABLE kanban_cards ADD COLUMN project TEXT')
  } catch {
    // column already exists
  }
  try {
    db.exec('ALTER TABLE kanban_cards ADD COLUMN parent_id TEXT REFERENCES kanban_cards(id)')
  } catch {
    // column already exists
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_kanban_parent ON kanban_cards(parent_id)')
  // Migration: add dispatched_at to kanban_cards (kanban -> agent dispatch
  // once-only guard). Older installs created the table without it.
  try {
    db.exec('ALTER TABLE kanban_cards ADD COLUMN dispatched_at INTEGER')
  } catch {
    // column already exists
  }
  // Migration: add 'testing' status to kanban_cards CHECK constraint.
  // SQLite can't ALTER a CHECK constraint, so we recreate the table when the
  // current schema doesn't yet include 'testing'. Idempotent on fresh DBs.
  try {
    const kcSchema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='kanban_cards'").get() as { sql: string } | undefined
    if (kcSchema?.sql && !kcSchema.sql.includes("'testing'")) {
      db.exec(`
        CREATE TABLE kanban_cards_new (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          description TEXT,
          status TEXT NOT NULL DEFAULT 'planned' CHECK(status IN ('planned','in_progress','testing','waiting','done')),
          assignee TEXT,
          priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('low','normal','high','urgent')),
          project TEXT,
          due_date INTEGER,
          sort_order REAL NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          archived_at INTEGER,
          parent_id TEXT REFERENCES kanban_cards_new(id),
          dispatched_at INTEGER
        );
        INSERT INTO kanban_cards_new
          SELECT id, title, description, status, assignee, priority, project, due_date,
                 sort_order, created_at, updated_at, archived_at, parent_id, dispatched_at
          FROM kanban_cards;
        DROP TABLE kanban_cards;
        ALTER TABLE kanban_cards_new RENAME TO kanban_cards;
      `)
      db.exec(`CREATE INDEX IF NOT EXISTS idx_kanban_parent ON kanban_cards(parent_id)`)
      db.exec(`CREATE INDEX IF NOT EXISTS idx_kanban_status ON kanban_cards(status, archived_at)`)
    }
  } catch (err) {
    logger.warn({ err }, 'kanban_cards testing-status migration failed -- continuing')
  }
  // Kanban project summaries: a small, separate table for the one thing that
  // cannot be derived from kanban_cards -- the human-written project
  // description. Everything else the project-overview page needs (card
  // counts, last activity, who is on it) is computed live from kanban_cards
  // by GROUP BY project (see listKanbanProjectSummaries), so there is exactly
  // one source of truth for card state and the two tables can never drift out
  // of sync. `project` is the same free-text string already stored on
  // kanban_cards.project (no surrogate id, no foreign key -- a project can
  // exist here before any card is tagged with it, or vice versa).
  db.exec(`
    CREATE TABLE IF NOT EXISTS kanban_projects (
      project TEXT PRIMARY KEY,
      description TEXT,
      description_updated_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  // Migration: a pinned project stays in the project lists while it has no
  // live card, so a standing category does not vanish when it is emptied.
  try {
    db.exec('ALTER TABLE kanban_projects ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0')
  } catch {
    // column already exists
  }

  // Migration: add test_steps to kanban_cards (card 8fe51afd -- the testing
  // instructions get a field of their own instead of living in the comment
  // thread). Placed AFTER the testing-status rebuild above on purpose: that
  // rebuild copies an explicit column list, so a column added before it would
  // be dropped again on the very installs that still need it.
  try {
    db.exec('ALTER TABLE kanban_cards ADD COLUMN test_steps TEXT')
  } catch {
    // column already exists
  }
  // Migration: planned start of the work, for the timeline view. Without it a
  // bar ran from created_at, so a step planned for next week drew as if it had
  // started the day it was filed. Must stay AFTER the testing migration above:
  // that one recreates the table from a fixed column list, so a column added
  // before it would be dropped again on an old database.
  try {
    db.exec('ALTER TABLE kanban_cards ADD COLUMN start_date INTEGER')
  } catch {
    // column already exists
  }
  // Migration: row version for the PUT's lost-update check (see writeKanbanCard).
  // Not updated_at: that is seconds-granular, so two writers inside the same
  // second read the same value and the check would pass -- exactly the case it
  // exists for. NOT NULL DEFAULT 0 gives every existing row a defined value, so
  // there is no "version unknown" state to guess at. Same AFTER-the-rebuild rule
  // as the two columns above.
  try {
    db.exec('ALTER TABLE kanban_cards ADD COLUMN version INTEGER NOT NULL DEFAULT 0')
  } catch {
    // column already exists
  }
  // Claim lock columns + release triggers. Run AFTER the
  // 'testing' table rebuild above on purpose: that rebuild copies an explicit
  // column list, so a column added before it would be dropped on an old DB.
  ensureKanbanClaimSchema(db)
  // Migration: done_evidence -- what an agent says it checked when it closed
  // the card (test run, PR link, file read back). Same placement rule as
  // test_steps above: after the testing-status rebuild.
  try {
    db.exec('ALTER TABLE kanban_cards ADD COLUMN done_evidence TEXT')
  } catch {
    // column already exists
  }
  // Migration: why a waiting card waits (wait reason). Added AFTER the testing
  // migration above, which recreates the table from a fixed column list.
  try {
    db.exec('ALTER TABLE kanban_cards ADD COLUMN wait_kind TEXT')
  } catch {
    // column already exists
  }
  try {
    db.exec('ALTER TABLE kanban_cards ADD COLUMN wait_note TEXT')
  } catch {
    // column already exists
  }
  try {
    db.exec('ALTER TABLE kanban_cards ADD COLUMN wait_until INTEGER')
  } catch {
    // column already exists
  }
  // Migration: add agent_id, category, auto_generated columns to memories
  try {
    db.exec("ALTER TABLE memories ADD COLUMN agent_id TEXT NOT NULL DEFAULT 'marveen'")
  } catch {
    // column already exists
  }
  try {
    db.exec("ALTER TABLE memories ADD COLUMN category TEXT NOT NULL DEFAULT 'general' CHECK(category IN ('user_pref','project','feedback','learning','shared','general'))")
  } catch {
    // column already exists
  }
  try {
    db.exec('ALTER TABLE memories ADD COLUMN auto_generated INTEGER NOT NULL DEFAULT 0')
  } catch {
    // column already exists
  }

  db.exec(`CREATE INDEX IF NOT EXISTS idx_memories_agent ON memories(agent_id, category)`)
  // The date filter of GET /api/memories (card f90928e3) is a range on
  // created_at inside one agent's rows: this index makes it a range scan.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_memories_agent_created ON memories(agent_id, created_at)`)
  // Every agent's list also carries the shared rows (`agent_id = ? OR category
  // = 'shared'`). SQLite can serve an OR from indexes only when BOTH sides have
  // one, so without this the dated listing is a full scan.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_memories_category_created ON memories(category, created_at)`)

  // --- Conversation-continuity ledger (deterministic; P0 2026-06-02) ---
  // A durable ROLLING TRANSCRIPT of every channel turn -- inbound user messages
  // AND outbound replies -- per agent_id + chat_id. On a respawn (a fresh
  // --channels session with no memory of the live conversation) the SessionStart
  // replay hook injects the last ~20 turns of context PLUS highlights the open
  // question (the most recent inbound with no later outbound), so the fresh
  // session continues exactly where the connection dropped -- ZERO agent
  // discretion. Generic across all three channel agents (marveen/dia/erno-ba);
  // agent_id is derived from the session cwd so each session only sees its own
  // chat. Written by the settings.json hooks (UserPromptSubmit capture +
  // PostToolUse outbound). UNIQUE(...) makes inbound capture idempotent; outbound
  // rows carry message_id=NULL so they are never deduped against each other.
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      direction TEXT NOT NULL CHECK(direction IN ('in','out')),
      message_id TEXT,
      text TEXT,
      ts TEXT,
      created_at INTEGER NOT NULL,
      attachment_kind TEXT,
      attachment_file_id TEXT,
      reply_to_message_id TEXT,
      UNIQUE(agent_id, chat_id, direction, message_id)
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_convlog_agent ON conversation_log(agent_id, created_at)`)
  // Pure-created_at index for the daily retention prune -- idx_convlog_agent is
  // (agent_id, created_at), so its leading column makes it useless for an
  // agent-agnostic `WHERE created_at < ?` sweep.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_convlog_created ON conversation_log(created_at)`)
  // Migration for pre-existing DBs: transcript-less voice/video_note inbounds
  // keep their attachment identity so a respawned session can still download
  // and transcribe them; reply_to_message_id lets an inbound quote be
  // retraced after the fact (df3b48a7); source names the channel (PROVIDERVAK908,
  // it was missing here, so a DB only this path created had no source column);
  // sender_id / sender_name / sender_role say who sent an inbound and in what
  // role (LEDGERROLELABEL1104); attachments is the prompt's image/document list
  // from the UserPromptSubmit hook input, as JSON (PROMPTATTACH1221). Mirrors
  // _MIGRATION_COLUMNS in scripts/hooks/ledger_lib.py, locked by
  // conversation-ledger-schema.test.ts.
  for (const col of ['attachment_kind', 'attachment_file_id', 'reply_to_message_id', 'source', 'sender_id', 'sender_name', 'sender_role', 'attachments']) {
    const cols = db.prepare("PRAGMA table_info(conversation_log)").all() as { name: string }[]
    if (!cols.some(c => c.name === col)) {
      db.exec(`ALTER TABLE conversation_log ADD COLUMN ${col} TEXT`)
    }
  }

  // --- Fleet PR-throughput ledger (PRLEDGER907) ----------------------------
  // One row per CLOSED pull request across the owner's repos; the collector
  // (scripts/pr-ledger-collect.mjs) upserts daily and re-derives is_live,
  // because a release retroactively makes earlier develop merges live. The
  // schema is defined in TWO places on purpose (same dual-writer contract as
  // conversation_log / ledger_lib.py): the collector may run standalone before
  // the dashboard ever migrated. Kept in sync by pr-ledger-schema.test.ts.
  db.exec(`
    CREATE TABLE IF NOT EXISTS pr_ledger (
      repo TEXT NOT NULL,
      number INTEGER NOT NULL,
      closed_date TEXT NOT NULL,
      base_branch TEXT NOT NULL,
      author TEXT,
      additions INTEGER,
      deletions INTEGER,
      files INTEGER,
      state TEXT NOT NULL,
      title TEXT,
      is_live INTEGER NOT NULL DEFAULT 0,
      live_since TEXT,
      measured_at INTEGER NOT NULL,
      UNIQUE(repo, number)
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_pr_ledger_date ON pr_ledger(closed_date)`)

  // Migration: hot/warm/cold/shared tier system with an enforced CHECK.
  // Rebuilds the table whenever its current schema doesn't include the
  // canonical CHECK -- covers both the legacy ('user_pref'...) and the
  // post-refactor-no-check states, and is idempotent on fresh DBs.
  try {
    const current = db.prepare("SELECT sql FROM sqlite_master WHERE name='memories'").get() as { sql: string } | undefined
    const hasCanonicalCheck = !!current?.sql?.match(/CHECK\s*\(\s*category\s+IN\s*\(\s*'hot'\s*,\s*'warm'\s*,\s*'cold'\s*,\s*'shared'\s*\)\s*\)/i)
    if (current?.sql && !hasCanonicalCheck) {
      // Preserve keywords if the column exists; older DBs rebuilt this table
      // before the keywords ADD COLUMN ran, so NULL out in that case.
      const cols = db.prepare("PRAGMA table_info(memories)").all() as { name: string }[]
      const keywordsExpr = cols.some(c => c.name === 'keywords') ? 'keywords' : 'NULL'
      db.exec(`
        CREATE TABLE memories_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          chat_id TEXT NOT NULL,
          topic_key TEXT,
          content TEXT NOT NULL,
          sector TEXT NOT NULL CHECK(sector IN ('semantic','episodic')),
          salience REAL NOT NULL DEFAULT 1.0,
          created_at INTEGER NOT NULL,
          accessed_at INTEGER NOT NULL,
          agent_id TEXT NOT NULL DEFAULT 'marveen',
          category TEXT NOT NULL DEFAULT 'warm' CHECK(category IN ('hot','warm','cold','shared')),
          auto_generated INTEGER NOT NULL DEFAULT 0,
          keywords TEXT
        );
        INSERT INTO memories_new SELECT id, chat_id, topic_key, content, sector, salience, created_at, accessed_at, agent_id,
          CASE category
            WHEN 'hot' THEN 'hot'
            WHEN 'warm' THEN 'warm'
            WHEN 'cold' THEN 'cold'
            WHEN 'shared' THEN 'shared'
            WHEN 'user_pref' THEN 'warm'
            WHEN 'project' THEN 'warm'
            WHEN 'general' THEN 'warm'
            WHEN 'feedback' THEN 'cold'
            WHEN 'learning' THEN 'cold'
            ELSE 'warm'
          END,
          auto_generated,
          ${keywordsExpr}
        FROM memories;
        DROP TABLE memories;
        ALTER TABLE memories_new RENAME TO memories;
      `)
      // Recreate FTS and triggers for new schema (now includes keywords)
      db.exec(`DROP TABLE IF EXISTS memories_fts`)
      db.exec(`CREATE VIRTUAL TABLE memories_fts USING fts5(content, keywords, content='memories', content_rowid='id')`)
      db.exec(`DROP TRIGGER IF EXISTS memories_ai`)
      db.exec(`DROP TRIGGER IF EXISTS memories_ad`)
      db.exec(`DROP TRIGGER IF EXISTS memories_au`)
      db.exec(`CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN INSERT INTO memories_fts(rowid, content, keywords) VALUES (new.id, new.content, new.keywords); END`)
      db.exec(`CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN INSERT INTO memories_fts(memories_fts, rowid, content, keywords) VALUES('delete', old.id, old.content, old.keywords); END`)
      db.exec(`CREATE TRIGGER memories_au AFTER UPDATE ON memories BEGIN INSERT INTO memories_fts(memories_fts, rowid, content, keywords) VALUES('delete', old.id, old.content, old.keywords); INSERT INTO memories_fts(rowid, content, keywords) VALUES (new.id, new.content, new.keywords); END`)
      db.exec(`INSERT INTO memories_fts(memories_fts) VALUES('rebuild')`)
      db.exec(`CREATE INDEX IF NOT EXISTS idx_memories_agent ON memories(agent_id, category)`)
      db.exec(`CREATE INDEX IF NOT EXISTS idx_memories_agent_created ON memories(agent_id, created_at)`)
      db.exec(`CREATE INDEX IF NOT EXISTS idx_memories_category_created ON memories(category, created_at)`)
    }
  } catch (err) {
    // Previously this silently swallowed every error which masked the
    // CHECK-constraint drop that Bug #2 described. Log loudly instead so
    // a broken migration is obvious in the dashboard log.
    const msg = err instanceof Error ? err.message : String(err)
    if (!/already exists/i.test(msg)) {
      console.error('[db] memories migration failed:', msg)
    }
  }

  // If the table already has the new schema but no keywords column (edge case)
  try {
    db.exec('ALTER TABLE memories ADD COLUMN keywords TEXT')
  } catch {
    // column already exists
  }

  // Migration: embedding column for vector search
  try {
    db.exec('ALTER TABLE memories ADD COLUMN embedding TEXT')
  } catch {
    // column already exists
  }

  // Migration: which embedding model wrote the vector. When the column is
  // added, every vector already stored is stamped with the model configured
  // now. Assumption: those vectors were written by this model. A model switch
  // made earlier without re-embedding is misattributed here, as it was before
  // the column existed; the next switch re-embeds those rows like any other.
  let addedEmbeddingModel = false
  try {
    db.exec('ALTER TABLE memories ADD COLUMN embedding_model TEXT')
    addedEmbeddingModel = true
  } catch {
    // column already exists
  }
  if (addedEmbeddingModel) {
    db.prepare('UPDATE memories SET embedding_model = ? WHERE embedding IS NOT NULL').run(embedIdentity())
  }

  // MEMIRASNYOM915: write-trace columns. Every agent patches memories with
  // read-modify-write (read, append, write the WHOLE text back), so a lost
  // concurrent write is invisible after the fact -- the checker only sees
  // that its OWN text is present. These columns make the LOSS visible, they
  // do not remove the race. NULL updated_at = never content-updated since
  // this migration; NULL updated_by = the writer did not attribute itself.
  try {
    db.exec('ALTER TABLE memories ADD COLUMN updated_at INTEGER')
  } catch {
    // column already exists
  }
  try {
    db.exec('ALTER TABLE memories ADD COLUMN updated_by TEXT')
  } catch {
    // column already exists
  }
  // Withdrawal (retractMemory) and replacement (supersedeMemories). A retracted
  // row is kept -- who said what, and when they took it back, stays readable by
  // id -- but no recall, search or listing returns it any more. `supersedes`
  // records, on the replacing row, the ids it actually retracted.
  try {
    db.exec('ALTER TABLE memories ADD COLUMN retracted_at INTEGER')
  } catch {
    // column already exists
  }
  try {
    db.exec('ALTER TABLE memories ADD COLUMN supersedes TEXT')
  } catch {
    // column already exists
  }
  // Stamp updated_at on CONTENT-shaped updates only. Maintenance writes
  // (salience decay, accessed_at bumps, embedding backfills) must NOT stamp,
  // or updated_at would degrade into "last decay time". A separate trigger
  // rather than extending memories_au: that one is the FTS-sync contract and
  // fires on every update by design.
  // Recursion safety under PRAGMA recursive_triggers=ON: the inner UPDATE
  // changes updated_at, so the re-fired trigger fails the
  // `new.updated_at IS old.updated_at` guard and stops. A writer that sets
  // updated_at itself (updateMemory does) also fails the guard and keeps its
  // own values. updated_by is cleared when the write did not (re)attribute
  // itself, so a raw sqlite3 write never inherits the previous author --
  // NULL-at-a-fresh-updated_at reads as "unattributed write", never as a
  // false attribution. (Known edge, conservative direction: the same author
  // rewriting within the same second gets updated_by cleared.)
  // PORTABILITY (2026-09-21): the body used `unixepoch()`, which is SQLite 3.38+.
  // Ubuntu 22.04 LTS ships libsqlite3 3.37.2 and its repositories offer nothing
  // newer, so the system `python3` (and the `sqlite3` CLI) are on 3.37.2 while
  // Node's better-sqlite3 bundles 3.53. The trigger therefore fired only on the
  // Node side: every Python-side `UPDATE memories ...` died with
  // `no such function: unixepoch`, which silently took the scripted maintenance
  // path (tier-downs, dream-engine hygiene) out of service on those hosts while
  // the dashboard kept working. `strftime('%s','now')` returns TEXT and has been
  // present forever; the CAST keeps the column INTEGER, so the stored value is
  // identical to what unixepoch() wrote.
  // DROP before CREATE: `CREATE TRIGGER IF NOT EXISTS` is a no-op against the
  // already-installed old body, so an upgrade would keep the broken trigger.
  // The drop and the create are one immediate transaction, for the same reason
  // as kanban_cards_version_bump below: two processes starting together would
  // otherwise both drop, and an update in between would find no trigger.
  db.transaction(() => {
    db.exec('DROP TRIGGER IF EXISTS memories_touch')
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS memories_touch AFTER UPDATE ON memories
      WHEN (new.content IS NOT old.content
            OR new.keywords IS NOT old.keywords
            OR new.category IS NOT old.category
            OR new.agent_id IS NOT old.agent_id)
       AND new.updated_at IS old.updated_at
      BEGIN
        UPDATE memories SET
          updated_at = CAST(strftime('%s','now') AS INTEGER),
          updated_by = CASE WHEN new.updated_by IS old.updated_by THEN NULL ELSE new.updated_by END
        WHERE id = new.id;
      END
    `)
  }).immediate()

  // Memory version history (card 27ab6a18, 2026-09-14).
  //
  // WHY: PUT /api/memories/<id> overwrote `content` in place and answered
  // 200 {"ok":true}. On 2026-09-14 leanscout destroyed a 1900+ character cold
  // memory with {"content":"probe"} while only trying to find out whether the
  // endpoint EXISTED, and a DELETE the same morning took id=159 with it -- in
  // both cases the previous text was gone with nothing to restore from.
  //
  // This table is the poka-yoke leanscout asked for in preference to a gate: a
  // gate asks the agent not to make a mistake, a saved version removes the
  // CONSEQUENCE of making one. Every destructive write (PUT overwrite, DELETE)
  // writes the pre-image here FIRST, so the operation stays reversible and the
  // API can stay frictionless for the common case -- the repair loop, which is
  // measurably the normal use of this endpoint (7 of 8 logged calls).
  //
  // Nothing in the app UPDATES a row here, and exactly one path deletes: a
  // plain DELETE of the memory purges that memory's versions with it (PR #1357
  // fleet review, 2026-09-25). A secret saved by mistake and still readable
  // through /versions after the delete would be a security issue, not a
  // product choice. An overwrite (PUT/PATCH) keeps its pre-image as before.
  // The 'delete' operation value stays legal in the CHECK only so rows written
  // before the purge existed still satisfy it; new code never writes it.
  // The pre-image keeps the row's OWN agent_id/category, not the caller's,
  // because that is what a restore has to put back.
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      memory_id INTEGER NOT NULL,
      content TEXT NOT NULL,
      agent_id TEXT,
      category TEXT,
      keywords TEXT,
      operation TEXT NOT NULL CHECK(operation IN ('update','delete')),
      superseded_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_memory_versions_mid ON memory_versions(memory_id, superseded_at)`)
  // Card a9dfb378 (#573): a real "was it used" signal. accessed_at cannot be
  // it: every search hit stamps it, relaxed near-misses included, so on the
  // owner store (measured 2026-10-17) 658 of 703 cold rows and all 115 hot
  // rows read "accessed within 30 days". This table logs only the events that
  // mean an agent actually reached for the row: a read by id, a top hit of a
  // search that matched as asked, a partial FELULIRJA reference from another
  // row. A separate table rather than a column: no UPDATE on memories, so the
  // FTS-sync and updated_at triggers never fire for a use.
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_uses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      memory_id INTEGER NOT NULL,
      used_at INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('read','search','reference')),
      agent_id TEXT
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_memory_uses_mid ON memory_uses(memory_id, used_at)`)

  // Daily logs table
  db.exec(`
    CREATE TABLE IF NOT EXISTS daily_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL,
      date TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_daily_logs_date ON daily_logs(agent_id, date)`)

  // Link between a daily-log row and the searchable memories row that mirrors
  // it (card f90928e3). UNIQUE on both sides: one log row has at most one
  // mirror, and one memory is the mirror of at most one log row -- that is what
  // makes the backfill idempotent. No foreign key on purpose: when somebody
  // deletes a mirror row the link stays, so a later backfill does not quietly
  // resurrect a memory that was removed deliberately.
  db.exec(`
    CREATE TABLE IF NOT EXISTS daily_log_memory (
      daily_log_id INTEGER NOT NULL UNIQUE,
      memory_id INTEGER NOT NULL UNIQUE,
      created_at INTEGER NOT NULL
    )
  `)

  db.exec(`CREATE INDEX IF NOT EXISTS idx_kanban_status ON kanban_cards(status, archived_at)`)

  db.exec(`
    CREATE TABLE IF NOT EXISTS kanban_comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id TEXT NOT NULL,
      author TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_kanban_comments_card ON kanban_comments(card_id)`)
  // KANBANSTUCKURES916 (#1531 review): bulk and machine writers (migrations,
  // sweeps, audits) mark their own comments, so the stuck detector can tell a
  // work-trace from a sweep's footprint. Default 0: every existing writer keeps
  // working unchanged, and an unmarked comment is still judged by its author.
  try {
    db.exec('ALTER TABLE kanban_comments ADD COLUMN automated INTEGER NOT NULL DEFAULT 0')
  } catch {
    // column already exists
  }

  // Homoglyph journal (GATEHOMOGLIFSWEEP816): agents write kanban via sqlite3
  // directly, so an API-level check never sees those writes. These triggers
  // journal (never block, never modify) inserts whose text carries a measured
  // Cyrillic look-alike; /api/homoglyphs surfaces the journal. The fix is
  // always written by someone who read the word -- see src/homoglyph.ts.
  db.exec(`
    CREATE TABLE IF NOT EXISTS homoglyph_findings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      src_table TEXT NOT NULL,
      src_id TEXT NOT NULL,
      sample TEXT NOT NULL,
      found_at INTEGER NOT NULL,
      resolved_at INTEGER
    )
  `)
  // Drop + create as one immediate transaction (see kanban_cards_version_bump).
  db.transaction(() => {
    db.exec('DROP TRIGGER IF EXISTS homoglyph_kanban_comments_ai')
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS homoglyph_kanban_comments_ai AFTER INSERT ON kanban_comments
      WHEN ${triggerLikeClause('NEW.content')}
      BEGIN
        INSERT INTO homoglyph_findings (src_table, src_id, sample, found_at)
        VALUES ('kanban_comments', NEW.id, substr(NEW.content, 1, 120), CAST(strftime('%s','now') AS INTEGER));
      END
    `)
    db.exec('DROP TRIGGER IF EXISTS homoglyph_kanban_cards_ai')
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS homoglyph_kanban_cards_ai AFTER INSERT ON kanban_cards
      WHEN ${triggerLikeClause('NEW.title')}
      BEGIN
        INSERT INTO homoglyph_findings (src_table, src_id, sample, found_at)
        VALUES ('kanban_cards', NEW.id, substr(NEW.title, 1, 120), CAST(strftime('%s','now') AS INTEGER));
      END
    `)
  }).immediate()

  // Status-change audit trail: one row per real status transition so the board
  // can answer "who moved this card, when, from/to status". Written by
  // moveKanbanCard only when the status actually changes.
  db.exec(`
    CREATE TABLE IF NOT EXISTS kanban_card_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT NOT NULL,
      actor TEXT,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_kanban_events_card ON kanban_card_events(card_id, created_at)`)

  // Field-change audit trail (card f6fba9ec): one row per REAL change of a
  // KANBAN_AUDITED_FIELDS column, written by updateKanbanCard with the actor.
  // A table of its own, not more rows in kanban_card_events: every reader of
  // that one (the stuck detector, the status-age queries, fleet-transfer) takes
  // a row there as a STATUS transition, so a due-date row written into it would
  // silently read as a status change. Values are kept as text, NULL for an
  // empty field.
  db.exec(`
    CREATE TABLE IF NOT EXISTS kanban_card_field_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id TEXT NOT NULL,
      field TEXT NOT NULL,
      old_value TEXT,
      new_value TEXT,
      actor TEXT,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_kanban_field_events_card ON kanban_card_field_events(card_id, created_at)`)

  // listKanbanCards()'s auto-archive sweep (below) treats a card's updated_at
  // as "when did this card last change", and archives a done card once that
  // timestamp is older than KANBAN_ARCHIVE_DONE_DAYS. Both production status
  // writers (updateKanbanCard, moveKanbanCard) always bump updated_at in the
  // same statement as the status change -- but a raw SQL UPDATE that only
  // touches status (kanban 0664aadf: an ad hoc status fix) leaves the OLD
  // updated_at in place, so a card that just became 'done' looks like it has
  // been sitting untouched for weeks and gets archived on the very next page
  // load, before anyone sees it. Self-healing rather than a CHECK constraint,
  // same reasoning as agent_messages_delivered_needs_ts above: the point is
  // to keep updated_at honest for any writer, not to police the write path.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS kanban_cards_status_bumps_updated_at
    AFTER UPDATE OF status ON kanban_cards
    FOR EACH ROW WHEN NEW.status != OLD.status AND NEW.updated_at = OLD.updated_at
    BEGIN
      UPDATE kanban_cards SET updated_at = CAST(strftime('%s','now') AS INTEGER) WHERE id = NEW.id;
    END
  `)

  // KARTYAFRISSMEZO912: the bump above covered ONLY status, so a title edit
  // (or assignee/priority/description/project/due_date) left updated_at
  // untouched -- measured on MIOORSZEM831: title rewritten 2026-09-12, the
  // card still dated 2026-09-08. Audits and cleanups bucket on this column
  // ("fresh / 7-30d / 30d+"), so the half-maintained field lied in both
  // directions. Same self-healing shape as the status trigger.
  //
  // Deliberately NOT a blanket AFTER UPDATE: sort_order changes are drag
  // reordering (whole columns get renumbered at once -- bumping would make
  // every card look fresh), and archived_at is the archive sweep itself,
  // which MEASURES updated_at to pick its victims; bumping there would
  // reward the sweep with fake freshness. Column comparisons use IS NOT,
  // not !=: assignee/description/project/due_date are nullable, and
  // NULL != 'x' is NULL, which would silently skip every NULL<->value edit.
  //
  // No recursion: the bump's own UPDATE touches only updated_at, which is
  // not in the OF list. The title-gate truncation (an UPDATE OF title from
  // inside a trigger) can re-fire this one under PRAGMA recursive_triggers=ON,
  // but that truncation only ever follows a real title edit, so the extra
  // bump lands on an already-fresh timestamp -- same value, no loop.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS kanban_cards_fields_bump_updated_at
    AFTER UPDATE OF title, description, assignee, priority, project, due_date ON kanban_cards
    FOR EACH ROW WHEN (
      NEW.title IS NOT OLD.title OR
      NEW.description IS NOT OLD.description OR
      NEW.assignee IS NOT OLD.assignee OR
      NEW.priority IS NOT OLD.priority OR
      NEW.project IS NOT OLD.project OR
      NEW.due_date IS NOT OLD.due_date
    ) AND NEW.updated_at = OLD.updated_at
    BEGIN
      UPDATE kanban_cards SET updated_at = CAST(strftime('%s','now') AS INTEGER) WHERE id = NEW.id;
    END
  `)

  // The row version moves whenever a column the whole-card PUT writes back
  // changes (KANBAN_WRITABLE_FIELDS), whoever the writer is: updateKanbanCard,
  // /move, the archive sweep, or a script writing the table directly. A version
  // bumped only in the TypeScript write paths would miss those last ones, and a
  // stale PUT would then pass the check and overwrite them.
  //
  // Not the other columns on purpose: comments, dispatch and claim stamps and
  // updated_at do not travel back in a PUT body, so a change there cannot be
  // overwritten by one, and bumping on them would refuse writes that lose nothing.
  //
  // Dropped and recreated on every start rather than IF NOT EXISTS: the column
  // list comes from KANBAN_WRITABLE_FIELDS, and a field added there later must
  // reach the trigger on existing databases too. No recursion: the inner UPDATE
  // sets only `version`, which is not in the OF list.
  //
  // The drop and the create are ONE immediate transaction: between two separate
  // statements another process could write a card with no trigger in place (that
  // write would not move the version, and an older copy would then pass the
  // check), and two processes starting together could both drop and then collide
  // on the create.
  const versionedCols = [...KANBAN_WRITABLE_FIELDS]
  db.transaction(() => {
    db.exec('DROP TRIGGER IF EXISTS kanban_cards_version_bump')
    db.exec(`
      CREATE TRIGGER kanban_cards_version_bump
      AFTER UPDATE OF ${versionedCols.join(', ')} ON kanban_cards
      FOR EACH ROW WHEN ${versionedCols.map((c) => `NEW.${c} IS NOT OLD.${c}`).join(' OR ')}
      BEGIN
        UPDATE kanban_cards SET version = version + 1 WHERE id = NEW.id;
      END
    `)
  }).immediate()

  // KANBANCTXDEAD824 follow-up: paragraph-length card titles cost tokens in
  // every agent that reads the board, and the 2026-08-24 sweep moved ~1.3 MB
  // of accreted title text into comments by hand. These triggers automate that
  // exact transformation for future writes so the debt cannot re-accumulate.
  //
  // Deliberately NOT a CHECK constraint: agents write this table with raw
  // sqlite3 and rarely inspect exit codes, so a rejected INSERT would lose the
  // card silently -- worse than any long title. Self-healing instead, same
  // philosophy as kanban_cards_status_bumps_updated_at above: the full
  // original title is preserved as a comment on the same card (marked so the
  // reader knows a trigger wrote it), then the title is cut to fit.
  //
  // The truncated title is substr(...,1,299) || '…' = 300 chars, deliberately
  // NOT > 300: even with PRAGMA recursive_triggers=ON the re-fired WHEN
  // clause is false, so the trigger cannot loop. Existing long titles are
  // untouched (AFTER INSERT / AFTER UPDATE only) -- the 2026-08-24 sweep
  // already migrated the backlog, and re-running it is explicitly out of
  // scope here.
  //
  // The `OF title` restriction and the NEW.title != OLD.title guard are
  // deliberately REDUNDANT and both load-bearing: either alone keeps a plain
  // status flip from silently truncating one of the remaining legacy
  // long-titled cards. A regression pin covers the behavior (a non-title
  // UPDATE leaves a legacy long title byte-identical) and fails only when
  // BOTH are removed -- kanban-title-gate-trigger.test.ts.
  //
  // Second-order effect for writers: a strict write-readback comparing the
  // just-written title against the stored row sees a mismatch above 300
  // chars -- the trigger rewrote it. That divergence is the trigger WORKING,
  // not a lost write; readbacks must compare against the truncated form (or
  // look for the trigger comment) instead of raw equality.
  const titleGateBody = `
    BEGIN
      INSERT INTO kanban_comments (card_id, author, content, created_at)
      VALUES (
        NEW.id,
        'cim-kapu (trigger)',
        '[CIM-KAPU TRIGGER] A kartyara ' || length(NEW.title)
          || ' karakteres cim erkezett; a 300 feletti cimeket a tabla-olvasok'
          || ' token-koltsege miatt a trigger levagja (KANBANCTXDEAD824).'
          || ' A teljes eredeti cim valtozatlanul:' || char(10) || char(10)
          || NEW.title,
        CAST(strftime('%s','now') AS INTEGER)
      );
      UPDATE kanban_cards SET title = substr(NEW.title, 1, 299) || '…' WHERE id = NEW.id;
    END
  `
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS kanban_cards_title_gate_insert
    AFTER INSERT ON kanban_cards
    FOR EACH ROW WHEN length(NEW.title) > 300
    ${titleGateBody}
  `)
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS kanban_cards_title_gate_update
    AFTER UPDATE OF title ON kanban_cards
    FOR EACH ROW WHEN NEW.title != OLD.title AND length(NEW.title) > 300
    ${titleGateBody}
  `)

  // Timestamp TYPE gate. SQLite's INTEGER affinity converts a numeric string
  // ('1788721449') on the way in, so strftime('%s','now') lands as an integer
  // and nobody notices the difference -- but datetime('now') yields
  // '2026-08-29 18:29:48', which is not a well-formed integer, so it is stored
  // AS TEXT in a column declared INTEGER NOT NULL.
  //
  // Why that is not cosmetic: every sweep and every audit detector on this
  // table compares a timestamp with an integer (`updated_at < strftime(...)`),
  // and SQLite compares a TEXT value with an INTEGER by TYPE ORDER, not by
  // value -- text always sorts above numbers. So a TEXT row silently lands on
  // the same side of EVERY such comparison: it always looks fresh, never looks
  // stuck, and quietly drops out of the stale-card sweeps and the audit
  // instead of raising anything. The failure has no exception and no log line,
  // which is why it survived from 2026-08-29 to 2026-09-07 unnoticed.
  //
  // The write path cannot be fixed at a call site: the application writers all
  // pass Date.now()/1000, and the rows that went wrong were written by an
  // agent's own ad-hoc `sqlite3 ... INSERT` with datetime('now') -- measured
  // 2026-09-07, twelve cards and fifteen comments from one evening, all
  // carrying UTC datetime strings. The writer is "anyone with a shell", so the
  // guard belongs to the table.
  //
  // Self-healing rather than a CHECK constraint, for the reason already stated
  // above the title gate: agents write this table with raw sqlite3 and rarely
  // inspect exit codes, so a rejected INSERT would lose the card silently.
  // Normalising keeps the row AND makes it comparable.
  //
  // Loop safety, same argument as the title gate: the corrective UPDATE writes
  // integers, so the re-fired WHEN clause is false even with
  // PRAGMA recursive_triggers=ON.
  //
  // A REAL is cast, not parsed: strftime() would read a bare number as a
  // Julian day and turn 1788721449 into a date in the year 4.8 million. Text
  // that strftime cannot parse falls back to now() rather than to NULL, which
  // the NOT NULL column would reject -- losing the whole write to save a
  // timestamp.
  const tsNormalise = (col: string) => `
    CASE typeof(NEW.${col})
      WHEN 'integer' THEN NEW.${col}
      WHEN 'real' THEN CAST(NEW.${col} AS INTEGER)
      ELSE CAST(COALESCE(strftime('%s', NEW.${col}), strftime('%s','now')) AS INTEGER)
    END`
  const tsGateWhen = `typeof(NEW.created_at) != 'integer' OR typeof(NEW.updated_at) != 'integer'`
  const tsGateBody = `
    BEGIN
      UPDATE kanban_cards SET
        created_at = ${tsNormalise('created_at')},
        updated_at = ${tsNormalise('updated_at')}
      WHERE id = NEW.id;
    END
  `
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS kanban_cards_timestamp_type_gate_insert
    AFTER INSERT ON kanban_cards
    FOR EACH ROW WHEN ${tsGateWhen}
    ${tsGateBody}
  `)
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS kanban_cards_timestamp_type_gate_update
    AFTER UPDATE OF created_at, updated_at ON kanban_cards
    FOR EACH ROW WHEN ${tsGateWhen}
    ${tsGateBody}
  `)

  // Same defect, same evening, same writer: kanban_comments.created_at carried
  // fifteen TEXT rows next to the twelve card rows -- one agent's ad-hoc
  // sqlite3 session, not an application path. Gating only the cards would leave
  // the protection half-built against a hazard that is demonstrably table-wide,
  // and a comment timestamp is what orders a card's history and dates its
  // entries; a TEXT one sorts above every integer sibling, so the newest
  // comment on such a card is whichever one went in wrong.
  //
  // Comments have no updated_at, so the gate is single-column; everything else
  // (self-healing over CHECK, loop safety, CAST for REAL, now() fallback over
  // NULL) is the argument written above, unchanged.
  const commentTsGateBody = `
    BEGIN
      UPDATE kanban_comments SET created_at = ${tsNormalise('created_at')} WHERE id = NEW.id;
    END
  `
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS kanban_comments_timestamp_type_gate_insert
    AFTER INSERT ON kanban_comments
    FOR EACH ROW WHEN typeof(NEW.created_at) != 'integer'
    ${commentTsGateBody}
  `)
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS kanban_comments_timestamp_type_gate_update
    AFTER UPDATE OF created_at ON kanban_comments
    FOR EACH ROW WHEN typeof(NEW.created_at) != 'integer'
    ${commentTsGateBody}
  `)

  // Card-existence gate (KANBANCARDEXISTS3211, #3211): kanban_comments and
  // kanban_card_events carry no foreign key to kanban_cards, so a write with a
  // truncated or mistyped card_id was STORED, and the row belonged to no card.
  // The lists agents read print the first 8 characters of the id, and on the
  // reporting install 35 of 57 cards had a longer id (measured 2026-09-21 in
  // #3211), so the truncated form was wrong more often than right: the agent
  // believed its comment was on the card; it was nowhere.
  //
  // ABORT, not self-healing, against the habit of the gates above: there is no
  // row worth keeping. A 300-char title or a TEXT timestamp is real data a
  // repair can save; a comment on a card that does not exist is not data at
  // all, and storing it is exactly the failure being gated -- the writer keeps
  // believing the write landed. The abort message names the likely cause, so
  // even a raw `sqlite3` writer reads it off the failed command, and an
  // INSERT OR IGNORE does not soften it either (RAISE(ABORT) inside a trigger
  // wins over the statement's OR IGNORE -- verified on better-sqlite3).
  //
  // BEFORE INSERT, deliberately: the abort fires before the row and before the
  // AFTER INSERT triggers (the homoglyph journal, the timestamp normaliser),
  // so an aborted write journals nothing and normalises nothing, and a valid
  // write is untouched: the gates above still fire on every row that passes
  // this one (pinned in kanban-card-exists-gate.test.ts).
  //
  // No path here can orphan its own rows: deleteKanbanCard removes a card's
  // comments in the same transaction the card goes in. It keeps the card's
  // kanban_card_events rows (the audit trail outlives its card), so an honest
  // export can carry an event whose card the host never had -- the fleet
  // importer skips those rows instead of aborting the whole restore
  // (fleet-transfer.ts).
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS kanban_comments_card_exists_gate
    BEFORE INSERT ON kanban_comments
    FOR EACH ROW WHEN NOT EXISTS (SELECT 1 FROM kanban_cards WHERE id = NEW.card_id)
    BEGIN
      SELECT RAISE(ABORT, 'no kanban card with this id; the comment was not written (truncated or mistyped card_id?)');
    END
  `)
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS kanban_card_events_card_exists_gate
    BEFORE INSERT ON kanban_card_events
    FOR EACH ROW WHEN NOT EXISTS (SELECT 1 FROM kanban_cards WHERE id = NEW.card_id)
    BEGIN
      SELECT RAISE(ABORT, 'no kanban card with this id; the event was not written (truncated or mistyped card_id?)');
    END
  `)

  // --- Kanban labels (tags) -----------------------------------------------
  // Labels are a separate registry (not hardcoded per-card strings) so the
  // same label can be reused across many cards and recolored in one place.
  // The colour itself is validated against the configured palette
  // (KANBAN_LABEL_COLORS) at the route layer, not hardcoded here.
  db.exec(`
    CREATE TABLE IF NOT EXISTS labels (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      color TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS kanban_card_labels (
      card_id TEXT NOT NULL,
      label_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (card_id, label_id)
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_card_labels_label ON kanban_card_labels(label_id)`)

  // Blocker links: "this card is blocked by that card". A join table rather
  // than a single blocked_by column because a card genuinely waits on more
  // than one thing, and every schema change here costs a rebuild + a dashboard
  // restart the operator has to approve -- so the wider shape is paid for once.
  // Rows are deleted with either endpoint card (see deleteKanbanCard), so a
  // removed card cannot leave a dangling block on the board.
  db.exec(`
    CREATE TABLE IF NOT EXISTS kanban_card_blockers (
      card_id TEXT NOT NULL,
      blocker_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (card_id, blocker_id)
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_card_blockers_blocker ON kanban_card_blockers(blocker_id)`)

  // --- Agent Messages ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      from_agent TEXT NOT NULL,
      to_agent TEXT NOT NULL,
      content TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','delivered','done','failed')),
      result TEXT,
      created_at INTEGER NOT NULL,
      delivered_at INTEGER,
      completed_at INTEGER
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_agent_messages_status ON agent_messages(status, to_agent)`)
  // Composite index for thread-listing queries that filter on (from_agent, to_agent) without a status
  // predicate -- the status index above does not cover these and causes full table scans at scale.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_agent_messages_thread ON agent_messages(from_agent, to_agent, created_at)`)
  // getRecipientQueueState runs RECIPIENT_LATENCY_SQL on every POST /api/messages,
  // synchronously. Without this index it is a full scan plus a temp B-tree for
  // the ORDER BY (measured upstream: ~15-18 ms at 33k rows); with it, an index
  // lookup read newest-first.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_agent_messages_delivered ON agent_messages(to_agent, delivered_at)`)
  // Card 06f062e4: the bus has no sender authentication -- from_agent is
  // self-declared and every sub-agent spawned under a parent shares that
  // parent's from_agent string, invisibly to the parent session and its
  // siblings (the 2026-07-12 self-fill-sweep incident's root cause: a
  // uat sub-session's message was indistinguishable from any other uat
  // session's, producing an unpinnable ~15-message contradictory dispute).
  // This does NOT add authentication (that needs per-agent bus credentials,
  // a bigger cross-fleet rollout, tracked separately) -- it's the cheap
  // half: an OPTIONAL, caller-supplied free-text tag a sub-agent can set to
  // distinguish itself from siblings sharing its parent identity, carried
  // through to delivery so a human/agent reading the message has SOMETHING
  // to go on. Self-declared, so it's an attributability aid, not a trust
  // boundary -- do not treat a present origin_note as proof of anything.
  try {
    db.exec('ALTER TABLE agent_messages ADD COLUMN origin_note TEXT')
  } catch {
    // column already exists
  }
  // Card def5a189: distributed trace context propagated by message-router middleware.
  // trace_id: root trace identifier spanning an entire agent chain (e.g. morning-chain).
  // span_id: this message's own span identifier (nanoid).
  // parent_span_id: sender's span_id -- links child back to parent in the waterfall.
  try { db.exec('ALTER TABLE agent_messages ADD COLUMN trace_id TEXT') } catch { /* exists */ }
  try { db.exec('ALTER TABLE agent_messages ADD COLUMN span_id TEXT') } catch { /* exists */ }
  try { db.exec('ALTER TABLE agent_messages ADD COLUMN parent_span_id TEXT') } catch { /* exists */ }
  // F9: when the recipient was seen to have the message (message-seen-sweep.ts).
  try { db.exec('ALTER TABLE agent_messages ADD COLUMN seen_at INTEGER') } catch { /* exists */ }
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_agent_messages_unseen ON agent_messages(delivered_at) WHERE seen_at IS NULL') } catch { /* exists */ }
  // Card ad771121: delivery priority. 0 = normal: the default, and what every caller that sends no
  // priority gets, i.e. today's FIFO unchanged. 1 = high: delivered ahead of the recipient's normal
  // rows, FIFO among the high ones. Existing rows read as 0 (normal).
  try { db.exec('ALTER TABLE agent_messages ADD COLUMN priority INTEGER NOT NULL DEFAULT 0') } catch { /* exists */ }
  // Card 795d1f48 (a): an URGENT row, which the router types into a BUSY pane with the existing writer (the general form
  // of the 71263d15 STOP path). Only an in-process writer (createAgentMessage with urgent) or a POST on a device key the
  // install lists (MESSAGE_URGENT_DEVICE_IDS, routes/messages.ts) can set it; the shared dashboard token cannot, so a 1
  // here is authenticated by construction. 0 for every older row.
  try { db.exec('ALTER TABLE agent_messages ADD COLUMN urgent INTEGER NOT NULL DEFAULT 0') } catch { /* exists */ }
  // Card 71263d15 (C), 795d1f48: 1 = a STOP an authenticated writer created. A "[STOP]" row
  // reaches a BUSY pane (message-router-window.ts isStopMessage), so the privilege cannot rest on
  // the content prefix plus the self-declared from: the shared dashboard token lets any holder
  // POST from:"<main agent>". Only an in-process writer (createAgentMessage with stopAuthorized)
  // sets it; POST /api/messages never does, so a 1 here is authenticated by construction.
  // 0 for every older row.
  try { db.exec('ALTER TABLE agent_messages ADD COLUMN stop_authorized INTEGER NOT NULL DEFAULT 0') } catch { /* exists */ }
  // Federated inbound rows: the sending peer's message id (the inbox `ref`), stored so the
  // completion receipt sent back over the bridge names the message the PEER knows -- our local
  // id means nothing on the other system. Null for local rows and for federated rows from before.
  try { db.exec('ALTER TABLE agent_messages ADD COLUMN remote_ref TEXT') } catch { /* exists */ }
  try { db.exec('ALTER TABLE agent_messages ADD COLUMN requeued_at INTEGER') } catch { /* exists */ }
  try { db.exec('ALTER TABLE agent_messages ADD COLUMN requeue_skipped_at INTEGER') } catch { /* exists */ }
  // REPLAYNOENVELOPE1114: set (together with requeued_at) only by requeueDeliveredOpenForAgent, when a row that
  // was delivered before is put back to pending after the recipient's session was restarted. The envelope reads it
  // to say "this is a redelivery". It is the explicit flag on purpose: delivered_at cannot tell, because every
  // delivery writes it anew (markMessageDelivered; on the main agent's pull acknowledgeInboxForAgent, after the
  // wrap). A row reserved again after its lease lapsed is marked on the returned object only (reserveInboxForAgent),
  // not in this column. NULL for every other row.
  try { db.exec('ALTER TABLE agent_messages ADD COLUMN redelivered_at INTEGER') } catch { /* exists */ }
  // UNBLOCKS925: the one named case besides STOP/urgent that may reach a busy pane. NULL for every older row and for
  // every row whose sender did not ask; the only stored value is 'unblocks' (src/web/unblocks-interrupt.ts). Unlike
  // urgent, the flag is the main agent's own explicit field on POST /api/messages, never inferred from the text.
  try { db.exec('ALTER TABLE agent_messages ADD COLUMN affects_current_work TEXT') } catch { /* exists */ }
  // HMACINBOUND1125: the server's HMAC over the row's fields (src/inbound-sig.ts). NULL on every older row and on a
  // row written while the key was missing; such a row never gets the owner's voice or a STOP/urgent/priority effect.
  try { db.exec('ALTER TABLE agent_messages ADD COLUMN inbound_sig TEXT') } catch { /* exists */ }
  // HMACINBOUND1125 (Dani 85038, 1): the delivery log of signed rows that speak with the owner's voice or carry a
  // flag. A signed row verifies forever, so a delivered one put back to pending by a raw UPDATE would speak again;
  // `delivered` counts the deliveries and `allowed` the ones the server granted (1, plus one per server re-queue,
  // requeueDeliveredOpenForAgent). In SECURITY_TABLES (scripts/self-pace-gate.mjs), so no agent writes it.
  db.exec(`
    CREATE TABLE IF NOT EXISTS inbound_sig_log (
      msg_id INTEGER PRIMARY KEY,
      delivered INTEGER NOT NULL DEFAULT 0,
      allowed INTEGER NOT NULL DEFAULT 1
    )
  `)
  // Inbox delivery leases: a reservation of pending rows for one recipient, keyed by the SHA-256 of a
  // random receipt the recipient acknowledges with. reserveInboxForAgent writes them, acknowledgeInboxForAgent
  // consumes them. Only the lease lives here: the message row (payload, status, delivered_at, seen_at) is
  // written when the acknowledgement arrives, never when the rows are reserved.
  db.exec(`
    CREATE TABLE IF NOT EXISTS inbox_delivery_leases (
      message_id INTEGER PRIMARY KEY REFERENCES agent_messages(id) ON DELETE CASCADE,
      recipient TEXT NOT NULL,
      receipt_hash TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 1
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_inbox_delivery_leases_recipient ON inbox_delivery_leases(recipient, receipt_hash)`)

  // INVARIANT: a row that says 'delivered' must carry a delivered_at.
  //
  // On 2026-07-27 an operator bulk-closed a 28-row backlog with raw SQL that
  // set status without a timestamp. Nothing broke loudly -- but the queue,
  // which is the only signal we have for "what actually went out", started
  // claiming that messages had been delivered when they never left. It took an
  // hour of log archaeology to work out which of them the recipients had
  // genuinely received and which they had only read out of band, and the answer
  // was recoverable that day purely by luck.
  //
  // Enforced with a trigger rather than a CHECK constraint because SQLite
  // cannot add a CHECK to an existing table without rebuilding it, and this is
  // not worth a rebuild of the message log. Self-healing rather than ABORT:
  // aborting would turn a bookkeeping slip into a failed operation for the
  // caller, and the point is to keep the RECORD honest, not to police writers.
  // The row gets a timestamp AND -- if nothing else explains it -- a marker
  // saying it was closed without ever being delivered, so the distinction
  // survives in the data instead of in someone's memory.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS agent_messages_delivered_needs_ts
    AFTER UPDATE OF status ON agent_messages
    FOR EACH ROW WHEN NEW.status = 'delivered' AND NEW.delivered_at IS NULL
    BEGIN
      UPDATE agent_messages
         SET delivered_at = CAST(strftime('%s','now') AS INTEGER),
             result = COALESCE(result, 'closed-without-delivery')
       WHERE id = NEW.id;
    END
  `)

  // One-time L1 backfill: federation system ids are now stored lowercase, but
  // rows written by a pre-L1 build (an install that federated with a
  // display-cased id like "Teodor/agent") keep their old case. Left alone,
  // thread grouping and conversation history key on the exact string and
  // silently SPLIT such a peer into two threads once new lowercase rows
  // arrive. Fold the SYSTEM prefix of qualified rows in place (the agent
  // segment keeps its case -- it is the peer's namespace). Idempotent: an
  // already-lowercase prefix compares equal and is skipped, so this is a
  // safe no-op after the first run and on fresh installs.
  db.exec(`
    UPDATE agent_messages
       SET from_agent = lower(substr(from_agent, 1, instr(from_agent, '/') - 1)) || substr(from_agent, instr(from_agent, '/'))
     WHERE instr(from_agent, '/') > 0
       AND substr(from_agent, 1, instr(from_agent, '/') - 1) <> lower(substr(from_agent, 1, instr(from_agent, '/') - 1))
  `)
  db.exec(`
    UPDATE agent_messages
       SET to_agent = lower(substr(to_agent, 1, instr(to_agent, '/') - 1)) || substr(to_agent, instr(to_agent, '/'))
     WHERE instr(to_agent, '/') > 0
       AND substr(to_agent, 1, instr(to_agent, '/') - 1) <> lower(substr(to_agent, 1, instr(to_agent, '/') - 1))
  `)

  // --- Pending Channel Requests (Slack channel opt-in workflow) ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS pending_channel_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      channel_name TEXT,
      user_id TEXT,
      requested_at INTEGER NOT NULL,
      resolved_at INTEGER,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','denied'))
    )
  `)
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_pcr_agent_channel ON pending_channel_requests(agent, channel_id) WHERE status = 'pending'`)
  try { db.exec('ALTER TABLE pending_channel_requests ADD COLUMN resolved_at INTEGER') } catch { /* already exists */ }

  // --- Task Run History ---
  // Log every scheduled-task firing so the dashboard overview's "tasksToday"
  // survives dashboard restarts. Replaces the old store/task-run-history.json
  // which had a plain read-modify-write race under concurrent/restart.
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      agent TEXT NOT NULL,
      ts INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_task_runs_ts ON task_runs(ts)`)
  // Migration: add status column to task_runs (introduced 2026-06-13)
  try { db.exec(`ALTER TABLE task_runs ADD COLUMN status TEXT NOT NULL DEFAULT 'fired'`) } catch { /* already present */ }
  // Migration: completion bookkeeping (introduced 2026-08-26).
  //
  // `status` records how the DISPATCH went (fired / skipped / lost / ...) and is
  // stamped once, at injection time. It was the only column, so a run that had
  // been delivered and a run that had finished looked identical for ever --
  // 3269 'fired' rows on this install, zero completions. These two columns
  // record how the run ENDED, and are written by the post-fire watchdog sweep
  // that already computes exactly that and then threw the answer away.
  //
  // Deliberately additive: `status` keeps its meaning, so every existing query
  // and the historical rows stay valid. A NULL completed_at means "not closed",
  // which is the honest reading for every row written before this migration.
  try { db.exec(`ALTER TABLE task_runs ADD COLUMN completed_at INTEGER`) } catch { /* already present */ }
  try { db.exec(`ALTER TABLE task_runs ADD COLUMN outcome TEXT`) } catch { /* already present */ }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_task_runs_open ON task_runs(completed_at, ts)`)
  // Migration: delivery integrity (PROMPTCSONK923). What the session's own
  // transcript shows actually ARRIVED, compared with what was typed: 'intact',
  // 'intact-queued' (whole, but handed over inside a running turn, c8a6c2cc),
  // or how it broke ('head-lost', 'split', ...). NULL = not verified (remote
  // agent, command task, transcript not readable, or a row from before this
  // column). Separate from `status`, which says how the DISPATCH went and is
  // stamped before anything has arrived.
  try { db.exec(`ALTER TABLE task_runs ADD COLUMN delivery TEXT`) } catch { /* already present */ }
  // Backfill for SCHEDLOST915: terminal marker rows (lost, skipped, ...) were
  // inserted with completed_at NULL and so looked open for ever. A marker ends
  // when it is written. Idempotent: matches nothing once applied.
  db.exec(`UPDATE task_runs SET completed_at = ts
           WHERE completed_at IS NULL AND status NOT IN ('fired', 'fired_late', 'fired_busy')`)

  // --- Pending Scheduled Task Retries ---
  // Busy-skipped scheduled tasks used to live in an in-memory Map. On a
  // dashboard restart (or crash), the queue was lost -- even though the
  // operator had asked for the task to run, it silently disappeared.
  // This table persists each busy-retry across restarts so nothing is
  // dropped. When a row crosses the alert threshold, the alerting layer
  // stamps alert_sent_at before each Telegram send and clears it on
  // delivery failure, yielding at-least-once delivery with no double-
  // alerting on concurrent ticks. The scheduler itself never abandons:
  // it keeps retrying until the session frees up or the operator
  // cancels from the UI.
  db.exec(`
    CREATE TABLE IF NOT EXISTS pending_task_retries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_name TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      first_attempt INTEGER NOT NULL,
      last_attempt INTEGER NOT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 1,
      last_reason TEXT,
      alert_sent_at INTEGER,
      UNIQUE(task_name, agent_name)
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_pending_retries_first_attempt ON pending_task_retries(first_attempt)`)
  // Stage-2 escalation stamp (direct-to-owner channel alert), added
  // alongside the two-stage escalation redesign. Mirrors alert_sent_at
  // exactly (claim-before-send guard, cleared on delivery failure), just for
  // the later, bigger threshold.
  try { db.exec('ALTER TABLE pending_task_retries ADD COLUMN owner_alert_sent_at INTEGER') } catch { /* already exists */ }

  // Server-owned registry of scheduled tasks.
  // The task files live in ~/.claude/scheduled-tasks, which any same-user
  // process can write; the runner fires a task only if the sha256 of its
  // current files matches the hash recorded here when the server (API, seeder,
  // explicit operator CLI) last wrote/approved it. Kept in the DB on purpose,
  // NOT next to the files: a plant in the tasks dir cannot also plant its hash.
  db.exec(`
    CREATE TABLE IF NOT EXISTS scheduled_task_registry (
      name TEXT PRIMARY KEY,
      sha256 TEXT NOT NULL,
      source TEXT NOT NULL,
      registered_at INTEGER NOT NULL
    )
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS scheduled_task_registry_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `)

  db.exec(`
    CREATE TABLE IF NOT EXISTS background_tasks (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running','done','failed','timeout')),
      tmux_session TEXT,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      output TEXT
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_bg_tasks_agent ON background_tasks(agent_id, status)`)

  // --- Token Usage Monitoring ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS token_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent TEXT NOT NULL,
      session_id TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
      thinking_tokens INTEGER NOT NULL DEFAULT 0,
      model TEXT,
      content_preview TEXT,
      tool_name TEXT,
      task_title TEXT,
      project TEXT
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_token_usage_agent ON token_usage(agent)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_token_usage_ts ON token_usage(timestamp)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_token_usage_agent_ts ON token_usage(agent, timestamp)`)
  // Migrations for columns added after initial release
  try { db.exec('ALTER TABLE token_usage ADD COLUMN thinking_tokens INTEGER NOT NULL DEFAULT 0') } catch { /* already exists */ }
  try { db.exec('ALTER TABLE token_usage ADD COLUMN model TEXT') } catch { /* already exists */ }

  // Deduplicate existing rows before creating unique index
  try {
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_token_usage_dedup ON token_usage(agent, session_id, timestamp, input_tokens, output_tokens)`)
  } catch {
    db.exec(`
      DELETE FROM token_usage WHERE id NOT IN (
        SELECT MIN(id) FROM token_usage
        GROUP BY agent, session_id, timestamp, input_tokens, output_tokens
      )
    `)
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_token_usage_dedup ON token_usage(agent, session_id, timestamp, input_tokens, output_tokens)`)
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS token_usage_cursors (
      file_path TEXT PRIMARY KEY,
      last_line INTEGER NOT NULL DEFAULT 0,
      last_size INTEGER NOT NULL DEFAULT 0
    )
  `)

  // --- Idea Box ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS idea_box (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT,
      category TEXT NOT NULL DEFAULT 'Egyéb',
      scope TEXT NOT NULL DEFAULT 'munka',
      status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','reviewed','kanban','rejected')),
      source TEXT NOT NULL DEFAULT 'marveen',
      kanban_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_idea_box_status ON idea_box(status)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_idea_box_category ON idea_box(category)`)
  // impact/effort scoring -- added after initial release; safe ALTER on existing DBs
  try { db.exec('ALTER TABLE idea_box ADD COLUMN impact INTEGER') } catch { /* already exists */ }
  try { db.exec('ALTER TABLE idea_box ADD COLUMN effort INTEGER') } catch { /* already exists */ }
  // Migration: existing idea boxes predate the work/personal boundary.
  try { db.exec("ALTER TABLE idea_box ADD COLUMN scope TEXT NOT NULL DEFAULT 'munka'") } catch { /* column already exists */ }

  // --- Team notes ("Jegyzetek") ---
  // Small follow-ups ("I'll check it tomorrow") kept off the kanban board.
  // Deletion is soft: deleted_at/deleted_by/delete_reason keep the history
  // auditable, and the UI shows the last 7 days of deletions.
  db.exec(`
    CREATE TABLE IF NOT EXISTS team_notes (
      id TEXT PRIMARY KEY,
      assignee TEXT NOT NULL,
      content TEXT NOT NULL,
      due_date TEXT,
      created_at INTEGER NOT NULL,
      created_by TEXT NOT NULL,
      deleted_at INTEGER,
      deleted_by TEXT,
      delete_reason TEXT
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_team_notes_active ON team_notes(deleted_at, due_date)`)

  // --- Promises (promise log v1) ---
  // A promise an agent recorded EXPLICITLY through POST /api/promises (never one
  // inferred from a message). The reader and writer of these rows is
  // src/promises.ts; the schema lives here because initDatabase() is the one
  // place every table is created, with the same idempotent CREATE IF NOT EXISTS
  // as its neighbours: a restart, or a second startup on the same file, finds
  // the table and changes nothing (no ALTER, no backfill, no user_version bump).
  //
  //   agent       the promising agent (authenticated caller; the only one who may close the row)
  //   to_whom     an opaque label (a person, a group, an agent): never a delivery address
  //   what        the promised work
  //   due_at      deadline, UTC Unix seconds
  //   card_id     loose kanban reference; NULL when there is none. Deliberately
  //               NOT a foreign key: the promise must survive its card being
  //               archived or deleted, and may name a card that does not exist yet
  //   status      open -> done | withdrawn, once; a closed row is never reopened
  //   close_reason  required on closure
  //   nudged_at / escalated_at  the two internal reminder markers (sweepPromises):
  //               SQL NULL until that event has been queued, then the sweep's `now`
  //
  // idx_promises_status_due serves the once-a-minute sweep (status = 'open' AND due_at <= now).
  db.exec(`
    CREATE TABLE IF NOT EXISTS promises (
      id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      to_whom TEXT NOT NULL,
      what TEXT NOT NULL,
      due_at INTEGER NOT NULL,
      card_id TEXT,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','done','withdrawn')),
      close_reason TEXT,
      nudged_at INTEGER,
      escalated_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_promises_status_due ON promises(status, due_at)`)

  // --- Idea Comments ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS idea_comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      idea_id TEXT NOT NULL,
      author TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_idea_comments_idea ON idea_comments(idea_id)`)

  // --- Idea Attachments ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS idea_attachments (
      id TEXT PRIMARY KEY,
      idea_id TEXT NOT NULL,
      filename TEXT NOT NULL,
      stored_path TEXT NOT NULL,
      mime TEXT NOT NULL,
      size INTEGER NOT NULL,
      extracted_text TEXT,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_idea_attachments_idea ON idea_attachments(idea_id)`)

  // --- Idea Status Log ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS idea_status_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      idea_id TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT NOT NULL,
      actor TEXT NOT NULL DEFAULT 'system',
      note TEXT,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_idea_status_log_idea ON idea_status_log(idea_id, created_at)`)

  // --- Tool Call Log (auto-recorder) ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS tool_call_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      input_summary TEXT,
      success INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_tool_log_session ON tool_call_log(session_id, created_at)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_tool_log_ts ON tool_call_log(created_at)`)
  // Idempotent column additions -- guard with PRAGMA so second run does not error.
  const toolLogCols = (db.prepare('PRAGMA table_info(tool_call_log)').all() as { name: string }[]).map(r => r.name)
  if (!toolLogCols.includes('agent_id'))    db.exec('ALTER TABLE tool_call_log ADD COLUMN agent_id TEXT')
  if (!toolLogCols.includes('trace_id'))    db.exec('ALTER TABLE tool_call_log ADD COLUMN trace_id TEXT')
  if (!toolLogCols.includes('duration_ms')) db.exec('ALTER TABLE tool_call_log ADD COLUMN duration_ms INTEGER')

  // --- Skill Usage Log (persistent, no prune -- feeds dream-engine skill health) ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS skill_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL,
      skill_name TEXT NOT NULL,
      trigger_type TEXT NOT NULL CHECK(trigger_type IN ('tool_call', 'skill_read')),
      session_id TEXT,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_skill_usage_agent ON skill_usage(agent_id, created_at)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_skill_usage_skill ON skill_usage(skill_name, created_at)`)

  // --- Config Change Log (audit trail for /api/settings writes) ---
  // Background-only: no UI surfaces this table yet (product decision). For
  // secret settings, callers must pass null for old_value/new_value -- this
  // table only ever holds plaintext for non-secret registry entries.
  db.exec(`
    CREATE TABLE IF NOT EXISTS config_change_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key TEXT NOT NULL,
      old_value TEXT,
      new_value TEXT,
      actor TEXT NOT NULL DEFAULT 'unknown',
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_config_change_log_key ON config_change_log(key, created_at)`)

  // --- Action log (#2838) ---
  // Append-only, typed record of what was DONE (a schedule changed, main moved), written by the system of record
  // (the route that made the change, a reflog sweep), not by an agent's tool hook. No code path updates or deletes a
  // row and no purge touches it. keys is a JSON object of lookup keys (schedule, sha, ...). dedup is NULL for a live
  // write; a sweep that may see the same event twice sets it, and the unique index makes the second insert a no-op.
  // agent_id is attribution, not identity: for a schedule row it is actorOf() in routes/schedules.ts, i.e. the
  // SELF-ASSERTED X-Agent-Id on the shared token (routes/types.ts), else the session user, else the auth kind.
  // Coverage: for schedule changes, only the schedule routes (and the approval path through applyScheduleUpdate)
  // write rows, so a missing row does not prove nothing changed. Not recorded: the rotation heartbeat's own task
  // (claude-rotation-heartbeat.ts), default-task seeding and its decline (agent-scaffold.ts,
  // scripts/lib/seed-refresh.sh), a once task switching itself off (schedule-runner.ts), a fleet-transfer import,
  // schedule-registry-cli unregister, and hand edits.
  db.exec(`
    CREATE TABLE IF NOT EXISTS action_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at INTEGER NOT NULL,
      type TEXT NOT NULL,
      agent_id TEXT,
      keys TEXT NOT NULL DEFAULT '{}',
      summary TEXT NOT NULL,
      dedup TEXT
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_action_log_ts ON action_log(created_at)`)
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_action_log_dedup ON action_log(dedup)`)

  // --- Support access (SUPPORTKULCS1109, PR1b 2b-2) ---
  // One row per enabling of support standby (terv-v7 3.7). Never a token, a code
  // or an address: the grant id, the consent the owner gave, the key names.
  db.exec(`
    CREATE TABLE IF NOT EXISTS support_consents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      grant_id TEXT NOT NULL UNIQUE,
      consent_version INTEGER NOT NULL,
      consent_at TEXT NOT NULL,
      locale TEXT,
      key_names TEXT NOT NULL,
      created_via TEXT NOT NULL CHECK (created_via IN ('button', 'command')),
      actor TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      revoked_at INTEGER,
      revoked_via TEXT CHECK (revoked_via IS NULL OR revoked_via IN ('button', 'command', 'external', 'replaced', 'security_reset', 'password_change', 'user_delete', 'tampered'))
    )
  `)
  // Which text the owner agreed to: the sha256 of that version's approved text (RUFLOIDEAS1115, Samu 79440).
  // NULL on the rows written before this column, and for a version without an approved text.
  // And in which language the owner saw it ('hu' or 'en'; Mira 79456): the sha256 is of that language's text.
  const consentCols = (db.prepare('PRAGMA table_info(support_consents)').all() as { name: string }[]).map((c) => c.name)
  if (!consentCols.includes('consent_sha256')) db.exec('ALTER TABLE support_consents ADD COLUMN consent_sha256 TEXT')
  if (!consentCols.includes('consent_lang')) db.exec("ALTER TABLE support_consents ADD COLUMN consent_lang TEXT CHECK (consent_lang IS NULL OR consent_lang IN ('hu', 'en'))")
  // The support password bucket (Dani 78357, Q4): one row, the state as JSON, kept over a restart.
  db.exec(`
    CREATE TABLE IF NOT EXISTS support_password_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      state TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)

  // --- Store File Audit (fs-watch events on store/) ---
  // Records every write/rename in the store/ directory. Content is NEVER
  // stored -- only path, event type and file size. Sensitive files
  // (.dashboard-token, vault.json, .vault-key) are flagged so the UI can
  // render them without leaking values.
  db.exec(`
    CREATE TABLE IF NOT EXISTS store_file_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rel_path TEXT NOT NULL,
      event_type TEXT NOT NULL,
      is_sensitive INTEGER NOT NULL DEFAULT 0,
      file_size INTEGER,
      agent TEXT,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_store_file_audit_ts ON store_file_audit(created_at)`)
  // Migration: add agent column to installs that created the table before this column existed.
  try { db.exec(`ALTER TABLE store_file_audit ADD COLUMN agent TEXT`) } catch { /* column already exists */ }

  // --- CostOps (local cost ledger) ---
  // Read-mostly, FOCUS-inspired. cost_sources = provider/subscription origin,
  // cost_line_items = individual charge rows (estimate or provider-sourced).
  // No secrets/account IDs stored raw. Budgets are config-driven (costops/config.ts's
  // BudgetEntry, from store/costops-config.json) -- there is deliberately no separate
  // `budgets` DB table: an earlier draft of this schema had one, but it was never
  // read from or written to (config.budgets was always the actual source), so it was
  // a dead, unused second source of truth. Removed rather than wired up, since the
  // config file already covers this fully and a DB table would just be a sync burden
  // for no benefit.
  db.exec(`
    CREATE TABLE IF NOT EXISTS cost_sources (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      provider TEXT NOT NULL,
      source_type TEXT NOT NULL,
      account_ref TEXT,
      currency TEXT NOT NULL DEFAULT 'HUF',
      active INTEGER NOT NULL DEFAULT 1,
      notes TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS cost_line_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id TEXT NOT NULL REFERENCES cost_sources(id),
      charge_period_start INTEGER NOT NULL,
      charge_period_end INTEGER NOT NULL,
      charge_category TEXT NOT NULL,
      service_name TEXT,
      usage_type TEXT,
      consumed_quantity REAL,
      consumed_unit TEXT,
      billed_cost REAL NOT NULL,
      effective_cost REAL,
      currency TEXT NOT NULL DEFAULT 'HUF',
      confidence TEXT NOT NULL,
      data_freshness INTEGER NOT NULL,
      source_ref TEXT,
      dedup_key TEXT UNIQUE,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_cost_line_items_period ON cost_line_items(charge_period_start, charge_period_end)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_cost_line_items_source ON cost_line_items(source_id)`)

  // --- Vault SSH Keys (shared pool) ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS vault_ssh_keys (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      username TEXT NOT NULL,
      vault_key_id TEXT NOT NULL,
      public_key TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      key_type TEXT NOT NULL DEFAULT 'ed25519',
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_vault_ssh_keys_label ON vault_ssh_keys(label)`)

  // --- Vault SSH Servers ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS vault_ssh_servers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      host TEXT NOT NULL,
      port INTEGER NOT NULL DEFAULT 22,
      username TEXT NOT NULL,
      ssh_key_id TEXT REFERENCES vault_ssh_keys(id),
      description TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_vault_ssh_servers_name ON vault_ssh_servers(name)`)

  // --- Vault web logins (VAULTLOGIN1112) ---
  // The password lives in the AES-256-GCM vault as web-login-<id>; this row holds only what is not secret. An empty
  // allowed_agents list ('[]', the default) means no agent may log in with it. locked_at is set after a wrong password
  // or an unknown outcome after the submit, and cleared only by the owner (the unlock route).
  db.exec(`
    CREATE TABLE IF NOT EXISTS vault_web_logins (
      id TEXT PRIMARY KEY,
      origin TEXT NOT NULL,
      username TEXT NOT NULL,
      login_url TEXT,
      user_selector TEXT,
      pass_selector TEXT,
      allowed_agents TEXT NOT NULL DEFAULT '[]',
      locked_at INTEGER,
      last_result TEXT,
      last_attempt_at INTEGER,
      last_agent TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  // DESKTOPLEASE1206: remote desktops an agent leases for a limited time. The endpoint URL (a secret) lives in the
  // vault as desktop-endpoint-<id> only: there is NO endpoint column. An empty allowed_agents ('[]', the default)
  // means no agent may lease the desktop. At most one lease row per desktop has ended_at IS NULL (the partial unique
  // index); a lease is live while expires_at > now and is ended by the holder, the owner, the next lease call
  // (lazily) or the 60 s sweep. All times are unix seconds.
  db.exec(`
    CREATE TABLE IF NOT EXISTS desktops (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL DEFAULT '',
      allowed_agents TEXT NOT NULL DEFAULT '[]',
      disabled INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS desktop_leases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      desktop_id TEXT NOT NULL,
      agent TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      ended_at INTEGER,
      end_reason TEXT,
      key_hash TEXT
    )
  `)
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_desktop_leases_live ON desktop_leases(desktop_id) WHERE ended_at IS NULL')
  db.exec('CREATE INDEX IF NOT EXISTS idx_desktop_leases_open_expiry ON desktop_leases(expires_at) WHERE ended_at IS NULL')
  // Migrations for installs that ran earlier schema versions. MUST run before
  // the ssh_key_id index below: on an install where vault_ssh_servers already
  // existed (pre-dating this column), CREATE TABLE IF NOT EXISTS above is a
  // no-op and never adds ssh_key_id -- indexing it before this ALTER TABLE
  // runs throws "no such column: ssh_key_id" and crashes startup entirely
  // (2026-07-01 incident: dashboard 502'd, crash-looped on every restart).
  // Drop legacy per-server key columns that are no longer written or read.
  // On older installs these were added via ALTER TABLE; fresh installs never had them.
  // SQLite 3.35+ is required; try-catch makes this a no-op on either scenario.
  try { db.exec('ALTER TABLE vault_ssh_servers DROP COLUMN key_type') } catch { /* column absent or SQLite pre-3.35 */ }
  try { db.exec('ALTER TABLE vault_ssh_servers DROP COLUMN fingerprint') } catch { /* column absent or SQLite pre-3.35 */ }
  try { db.exec('ALTER TABLE vault_ssh_servers DROP COLUMN vault_key_id') } catch { /* column absent or SQLite pre-3.35 */ }
  try { db.exec('ALTER TABLE vault_ssh_servers DROP COLUMN key_expires_at') } catch { /* column absent or SQLite pre-3.35 */ }
  try { db.exec('ALTER TABLE vault_ssh_servers ADD COLUMN ssh_key_id TEXT REFERENCES vault_ssh_keys(id)') } catch { /* already exists */ }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_vault_ssh_servers_key ON vault_ssh_servers(ssh_key_id)`)
  // An optional third field of a web login (a company id, Partslink24): where to type it and a short label. The value
  // is a vault secret (web-login-<id>.extra), never a column. Added after the table shipped, so ALTER on old installs.
  try { db.exec('ALTER TABLE vault_web_logins ADD COLUMN extra_selector TEXT') } catch { /* already exists */ }
  try { db.exec('ALTER TABLE vault_web_logins ADD COLUMN extra_label TEXT') } catch { /* already exists */ }
  // VAULTSTARTURL1209: an optional start URL that may be on another origin (an OIDC login reached through the app's own
  // redirect). Only the filler's first navigation uses it; the password is still typed only on the entry's origin.
  try { db.exec('ALTER TABLE vault_web_logins ADD COLUMN start_url TEXT') } catch { /* already exists */ }
  // VAULTFALSESUCCESS1211: why the last submitted attempt was not a success (a short code the owner reads on a locked
  // entry). Never page text, a URL or a value.
  try { db.exec('ALTER TABLE vault_web_logins ADD COLUMN last_reason TEXT') } catch { /* already exists */ }
  // An optional program that does the login instead of the browser (vault-program-login.ts): JSON with its path, sha256,
  // arguments and exit codes. Written by the owner only; never a secret.
  try { db.exec('ALTER TABLE vault_web_logins ADD COLUMN program TEXT') } catch { /* already exists */ }

  // --- Approvals (HITL) ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      category TEXT NOT NULL,
      action_description TEXT NOT NULL,
      action_payload TEXT,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK(status IN ('pending','approved','rejected','timeout')),
      timeout_at INTEGER,
      telegram_message_id INTEGER,
      requested_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
      resolved_at INTEGER,
      resolved_by TEXT
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status, requested_at)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_approvals_agent ON approvals(agent_id, requested_at)`)
  // EMAILKAPU901 PR2: content-hash anchor + one-shot consumption. content_hash
  // pins an approval to the EXACT letter (sha256 over to+cc+subject+body,
  // computed by scripts/hooks/email-approval-gate.py); consumed_at is flipped
  // atomically by the gate on the first allowed send, so an approval can never
  // authorize two sends.
  try { db.exec('ALTER TABLE approvals ADD COLUMN content_hash TEXT') } catch { /* already exists */ }
  try { db.exec('ALTER TABLE approvals ADD COLUMN consumed_at INTEGER') } catch { /* already exists */ }
  // a PROVIDER-INDEPENDENT delivery marker. Until this column
  // existed the only record that an approval request had actually reached the
  // owner was a log line ('approval owner notification sent'), and the
  // telegram_message_id that stands in for it is filled on the Telegram branch
  // only. On any other channel a DELIVERED request, a FAILED one and an EXPIRED
  // one read the same from the row. notified_at is written by whichever channel
  // layer succeeded, so it stays true across providers.
  try { db.exec('ALTER TABLE approvals ADD COLUMN notified_at INTEGER') } catch { /* already exists */ }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_approvals_hash ON approvals(content_hash)`)
  // f2c5edb0: the gate only sees a send it can read in the command text, so a
  // letter sent by a script (ssh + a mailer run on another host) never flipped
  // consumed_at and one approved row could authorize a second send. Such a
  // sender now consumes on its own path (POST /api/approvals/:id/consume)
  // BEFORE the letter goes out. consumed_by names the consumer, consumed_ref
  // the Message-Id the sender generated up front, so the row says which letter
  // used it. Rows consumed by the gate leave both NULL.
  try { db.exec('ALTER TABLE approvals ADD COLUMN consumed_by TEXT') } catch { /* already exists */ }
  try { db.exec('ALTER TABLE approvals ADD COLUMN consumed_ref TEXT') } catch { /* already exists */ }
  // The sub-agent a row is GRANTED to (AGENT_TOKENS). A row the main agent
  // files (agent_id = main, often born approved via owner_approved_message_id)
  // may be acted on by a tool that runs under a sub-agent's OWN token; for_agent
  // names that sub-agent, and only it may consume the row with its token
  // (auth-gate.ts binding). Set once at creation, by a non-sub-agent principal
  // only; never updated. NULL (every older row) = no grant: the filer's own
  // token, and the main token, behave as before.
  try { db.exec('ALTER TABLE approvals ADD COLUMN for_agent TEXT') } catch { /* already exists */ }
  // APPROVALSLACK1030 (2): the request as it was posted into the owner's Slack DM, for the server's own reaction check.
  // The owner id is a SNAPSHOT taken at posting (a later change of SLACK_OWNER_USER_ID does not move an open request);
  // text_sha256 is over the exact posted text; decided_at closes the row once (a later reaction change only logs).
  // A security table: the db-write-gate denies an agent's write on it, like approvals.
  db.exec(`
    CREATE TABLE IF NOT EXISTS approval_slack_posts (
      approval_id TEXT PRIMARY KEY,
      channel TEXT NOT NULL,
      ts TEXT NOT NULL,
      text_sha256 TEXT NOT NULL,
      owner_user_id TEXT NOT NULL,
      bot_user_id TEXT NOT NULL,
      posted_at INTEGER NOT NULL,
      decided_at INTEGER,
      decision TEXT,
      last_checked_ms INTEGER
    )
  `)
  // Dani 66059: the sweeper rotates by the last check, so old unanswered requests cannot starve a newer one.
  try { db.exec('ALTER TABLE approval_slack_posts ADD COLUMN last_checked_ms INTEGER') } catch { /* already exists */ }
  // APPROVALSLACK1030 B (the owner's decision of 11-04): the owner's typed reply decides too, read by the server.
  // content_basis: what the DM showed (envelope / server_filed / description); the reaction decides only on the first
  // two (#2452's rule), the reply on all three. reaction_mode / reply_mode: which decision this post was offered (a row
  // from before this change was a reaction post). decided_by_ts: the owner message that decided, unique per channel, so
  // one owner message decides one request. binding: thread / next_message. notice_ts: the server's own thread notice,
  // the only non-owner message the thread may hold before the owner's reply.
  for (const col of [
    'content_basis TEXT', 'reaction_mode INTEGER NOT NULL DEFAULT 1', 'reply_mode INTEGER NOT NULL DEFAULT 0',
    'decided_by_ts TEXT', 'binding TEXT', 'notice_ts TEXT',
    // APPROVALTAGEN1108: the language the post was made in (its words decide); NULL = hu, as every older row.
    'lang TEXT',
    // AGENTCREATEPR3-1119: the content hash of a hash-bound request (agent_create) the post showed; the reply decides
    // against it. NULL for every other category and every older row (they bind the posted text only).
    'content_hash TEXT',
  ]) {
    try { db.exec(`ALTER TABLE approval_slack_posts ADD COLUMN ${col}`) } catch { /* already exists */ }
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_approval_slack_posts_decided_by ON approval_slack_posts(channel, decided_by_ts) WHERE decided_by_ts IS NOT NULL')
  // TEAMSAPPROVECARD1118: the Teams approval card the SERVER posted for one request (web/approval-teams-card.ts).
  // conversation_id + activity_id name the posted card, so a click counts only on that card; owner_aad is a snapshot of
  // TEAMS_OWNER_AAD_OBJECT_ID at posting; content_hash is the request's anchor the card showed; nonce_sha256 is the hash
  // of the one-time value only the card carries. decided_at closes the row once; decided_activity_id / decided_by_aad
  // are the audit of the click that decided (the request itself gets resolved_by = 'teams_card').
  // AGENTCREATEPR2-1119: the stored spec behind an agent_create approval. spec_json is the canonical JSON the owner was
  // shown (the text is rendered from it) and content_hash its sha256, equal to the approvals row's. The consumer stamps
  // consumed_at in the same transaction as the approval's consume, then the outcome. A security table.
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_create_specs (
      approval_id TEXT PRIMARY KEY,
      spec_json TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      requested_by TEXT NOT NULL,
      requested_at INTEGER NOT NULL,
      consumed_at INTEGER,
      created_agent TEXT,
      outcome TEXT,
      outcome_at INTEGER
    )
  `)
  // SCHEDPROPOSAL1126: the stored proposal behind a schedule_change approval (schedule-change-approval.ts). spec_json is
  // the canonical {task, base_hash, changes} the owner was shown, content_hash its sha256 (equal to the approvals row's),
  // base_hash the task's registry hash when it was filed. A security table, like agent_create_specs.
  // GAPPRDETSRV1223: detail_json is the Gromzo card's attachment as filed, detail_sha256 the sum of its bytes; null: none.
  db.exec(`
    CREATE TABLE IF NOT EXISTS schedule_change_specs (
      approval_id TEXT PRIMARY KEY,
      task_name TEXT NOT NULL,
      spec_json TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      base_hash TEXT NOT NULL,
      requested_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      consumed_at INTEGER,
      outcome TEXT,
      outcome_at INTEGER,
      detail_json TEXT,
      detail_sha256 TEXT
    )
  `)
  for (const col of ['detail_json TEXT', 'detail_sha256 TEXT']) {
    try { db.exec(`ALTER TABLE schedule_change_specs ADD COLUMN ${col}`) } catch { /* already exists */ }
  }
  // VOICEACTION1204: the stored text behind a voice_action approval (voice-action-approval.ts). spec_json is the
  // canonical {text, requested_by, conv_ref?} the owner was shown, content_hash its sha256 (equal to the approvals
  // row's). The consumer stamps consumed_at in the same transaction as the approval's consume, then the outcome. A
  // security table, like agent_create_specs.
  db.exec(`
    CREATE TABLE IF NOT EXISTS voice_action_specs (
      approval_id TEXT PRIMARY KEY,
      spec_json TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      requested_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      consumed_at INTEGER,
      outcome TEXT,
      outcome_at INTEGER
    )
  `)
  // GSETTINGGROMZO1220: the stored change behind a setting_change approval (setting-change-approval.ts). spec_json is
  // the canonical spec (setting-change-spec.ts SettingChangeSpec) the owner was shown, content_hash its sha256 (equal to the approvals
  // row's), setting_key the key (one open proposal per key). A security table, like agent_create_specs.
  db.exec(`
    CREATE TABLE IF NOT EXISTS setting_change_specs (
      approval_id TEXT PRIMARY KEY,
      setting_key TEXT NOT NULL,
      spec_json TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      requested_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      consumed_at INTEGER,
      outcome TEXT,
      outcome_at INTEGER
    )
  `)
  // SKILLAPPROVEGZ1221: the stored request behind a skill_approve approval (skill-approve-approval.ts). spec_json is
  // the canonical {id, name, hash, proposed_by, replaces, target} the owner was shown, content_hash its sha256 (equal to
  // the approvals row's), pending_id the quarantined skill's id. A security table, like setting_change_specs.
  db.exec(`
    CREATE TABLE IF NOT EXISTS skill_approve_specs (
      approval_id TEXT PRIMARY KEY,
      pending_id TEXT NOT NULL,
      spec_json TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      requested_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      consumed_at INTEGER,
      outcome TEXT,
      outcome_at INTEGER
    )
  `)
  // DRIVELISTGZ1221: the stored request behind a drive_folder_allow approval (drive-folder-allow-approval.ts). spec_json
  // is the canonical target {list, folders, requested_by} or source {list, path, name, requested_by} spec the owner was
  // shown, content_hash its sha256 (equal to the approvals row's). A security table, like setting_change_specs.
  db.exec(`
    CREATE TABLE IF NOT EXISTS drive_folder_allow_specs (
      approval_id TEXT PRIMARY KEY,
      list_kind TEXT NOT NULL,
      spec_json TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      requested_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      consumed_at INTEGER,
      outcome TEXT,
      outcome_at INTEGER
    )
  `)
  // A security table: the db-write-gate denies an agent's write on it, like approvals.
  db.exec(`
    CREATE TABLE IF NOT EXISTS approval_teams_cards (
      approval_id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      activity_id TEXT NOT NULL,
      owner_aad TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      nonce_sha256 TEXT NOT NULL,
      card_sha256 TEXT NOT NULL,
      lang TEXT NOT NULL,
      posted_at INTEGER NOT NULL,
      decided_at INTEGER,
      decision TEXT,
      decided_activity_id TEXT,
      decided_by_aad TEXT
    )
  `)
  // AGENTCREATEPR3-1119: an approval posted to the owner's Gromzo app through mxd's decisions verbs. mxd_hash is the hash
  // mxd computed over the posted row (the one its consume is spent against); spec_hash is the approval's content hash the
  // posted row showed (the core decides against it, never the approval's current hash). state: pending (waiting for the owner's
  // answer), consuming (the answer was approve and mxd's consume is under way), done, failed. last_checked_seq is the
  // watcher's rotation key (GROMZOWATCHROT1224): NULL = never checked. A security table.
  db.exec(`
    CREATE TABLE IF NOT EXISTS approval_gromzo_posts (
      approval_id TEXT PRIMARY KEY,
      mxd_hash TEXT NOT NULL,
      spec_hash TEXT NOT NULL,
      state TEXT NOT NULL,
      posted_at INTEGER NOT NULL,
      updated_at INTEGER,
      note TEXT,
      last_checked_seq INTEGER
    )
  `)
  try { db.exec('ALTER TABLE approval_gromzo_posts ADD COLUMN last_checked_seq INTEGER') } catch { /* already exists */ }
  // APPROVALTGBOT1128: an agent_create approval the server posted with the SEPARATE approval bot (not the main bot, whose
  // updates belong to the channel plugin) into the owner's private Telegram chat, with two inline buttons. chat_id and
  // message_id name the posted message, so a click counts only on it; owner_user_id is a snapshot of
  // APPROVAL_TELEGRAM_OWNER_ID at posting; bot_id the bot that posted it; text_sha256 is over the text Telegram returned
  // for the posted message (a click on an edited message is refused); content_hash is the approval's anchor the post
  // showed; approve_nonce_sha256 / reject_nonce_sha256 the hashes of the two buttons' one-time values (separate, so a
  // reject click never yields an approve value); markup_sha256 the hash of the inline keyboard Telegram returned (a
  // click on a message whose buttons were swapped is refused, edit_date or not). decided_at closes the row once;
  // decided_by_update is the Telegram update that decided (unique: one click, one decision). A security table.
  db.exec(`
    CREATE TABLE IF NOT EXISTS approval_telegram_posts (
      approval_id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      message_id INTEGER NOT NULL,
      bot_id TEXT NOT NULL,
      owner_user_id TEXT NOT NULL,
      text_sha256 TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      approve_nonce_sha256 TEXT NOT NULL,
      reject_nonce_sha256 TEXT NOT NULL,
      markup_sha256 TEXT NOT NULL,
      lang TEXT NOT NULL,
      posted_at INTEGER NOT NULL,
      decided_at INTEGER,
      decision TEXT,
      decided_by_update INTEGER
    )
  `)
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_approval_telegram_posts_message ON approval_telegram_posts(bot_id, chat_id, message_id)')
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_approval_telegram_posts_update ON approval_telegram_posts(bot_id, decided_by_update) WHERE decided_by_update IS NOT NULL')
  // APPROVALTGBOT1128: the approval bot's getUpdates offset, per bot (a token for another bot starts from its own
  // offset), so an update is read once across restarts. A security table with the posts.
  db.exec(`
    CREATE TABLE IF NOT EXISTS approval_telegram_state (
      bot_id TEXT PRIMARY KEY,
      next_offset INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  // Every consume call leaves a row here, the refused ones too: a second send
  // attempt on a used approval is exactly the event worth seeing afterwards.
  // consumed_backfill is for a one-off data fix of rows a past send never
  // consumed; it is written by an operator script, never by the API.
  db.exec(`
    CREATE TABLE IF NOT EXISTS approval_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      approval_id TEXT NOT NULL,
      event TEXT NOT NULL CHECK(event IN ('consumed','consume_refused','consumed_backfill','decided')),
      reason TEXT,
      actor TEXT,
      ref TEXT,
      created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
    )
  `)
  // DELEGAPPROVER1123: 'decided' is an approver's decision (who, on which scope, on which content hash). SQLite cannot
  // alter a CHECK, so a table created before it is rebuilt once, rows and ids kept (migrateApprovalEventsDecided).
  try {
    migrateApprovalEventsDecided()
  } catch (err) {
    logger.warn({ err }, 'approval_events decided-event migration failed and was rolled back -- continuing')
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_approval_events_approval ON approval_events(approval_id, created_at)`)

  // --- Control-bot custom commands (CMD920 3.12) ---
  // The owner's own slash commands. DB, not a file, so a later web admin writes
  // the same table; store/commands.json stays the import (into an EMPTY table)
  // and export path. The agent must not write this table: a sentence written
  // in one round would come back as an instruction in the next, bypassing the
  // envelope rule (routes/custom-commands.ts refuses agent-identified writes;
  // the bot shows updated_by/updated_at and asks once after a change).
  db.exec(`
    CREATE TABLE IF NOT EXISTS custom_commands (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL CHECK(kind IN ('actions','prompt')),
      body TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      updated_by TEXT NOT NULL,
      last_run_at INTEGER,
      last_run_definition_at INTEGER
    )
  `)

  // --- Owner write-command evidence, single use (#1530 review) ---
  // One row per Telegram message that has already authorised an owner WRITE
  // command (web/write-evidence.ts). The PRIMARY KEY is the single-use rule:
  // a second dispatch naming the same message is refused, across restarts.
  db.exec(`
    CREATE TABLE IF NOT EXISTS command_write_evidence (
      chat_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      used_at INTEGER NOT NULL,
      PRIMARY KEY (chat_id, message_id)
    )
  `)

  // --- Dashboard browser login (OPTIONAL; the bearer token stays primary) ---
  // Zero rows here = exactly the token-only behavior. A row is created only when
  // the operator opts in (Settings card or the dashboard-user CLI). No seeded
  // credentials -- the byte-copy-fresh-install rule forbids any default user.
  // password_hash is a PHC string (see web/password-hash.ts). username is
  // UNIQUE COLLATE NOCASE so logins are case-insensitive.
  db.exec(`
    CREATE TABLE IF NOT EXISTS dashboard_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      disabled INTEGER NOT NULL DEFAULT 0
    )
  `)
  // DOCKERHTTPS1119: whether the login's TOTP second factor is on. The secret lives in store/.dashboard-totp.json
  // (0600); this flag is the record that it EXISTS, in a table the agent DB-write gate protects, so deleting or
  // emptying that file cannot turn the second factor off: the login fails closed (503) instead.
  const dashUserCols = (db.prepare('PRAGMA table_info(dashboard_users)').all() as { name: string }[]).map((c) => c.name)
  if (!dashUserCols.includes('totp_enabled')) db.exec('ALTER TABLE dashboard_users ADD COLUMN totp_enabled INTEGER NOT NULL DEFAULT 0')
  // DELEGAPPROVER1123: the login's role. 'owner' is every login that existed before (the column's default), and every
  // login created the old ways (POST /api/auth/users, the dashboard-user CLI). 'approver' is a human the owner lets
  // decide approval requests within approver_scopes, and nothing else: it is never the owner (routes/auth.ts
  // mayActAsOwner refuses it), it signs in only with TOTP, and its session is fenced to the approval routes
  // (approver-gate.ts).
  if (!dashUserCols.includes('role')) {
    db.exec("ALTER TABLE dashboard_users ADD COLUMN role TEXT NOT NULL DEFAULT 'owner' CHECK(role IN ('owner','approver'))")
  }
  // DELEGAPPROVER1123: what an approver may decide: one row per (login, category, agent), agent '*' for every agent.
  // Only the owner writes it (routes/auth.ts /api/auth/approvers); a removed row is gone (the approver's sessions go
  // with it, auth-sessions.ts revokeAllForUser), so a live scope is simply an existing row.
  db.exec(`
    CREATE TABLE IF NOT EXISTS approver_scopes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      category TEXT NOT NULL,
      agent TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      created_by TEXT,
      UNIQUE(user_id, category, agent)
    )
  `)
  // Browser login sessions. NOT named `sessions` -- that table already maps
  // Telegram chats to Claude session ids. Only sha256(session_id) is stored, so
  // a DB leak does not hand out live sessions. Rows survive dashboard restarts;
  // the in-memory cache in web/auth-sessions.ts rehydrates from here lazily.
  db.exec(`
    CREATE TABLE IF NOT EXISTS auth_sessions (
      id_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      username TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      user_agent TEXT,
      remote_note TEXT
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id)`)

  // Per-device dashboard keys (AUTHPLAN1 #1). One row per enrolled device
  // (Bridge install, phone) so a single device can be revoked without rotating
  // the shared dashboard token. Only sha256(key) is stored -- the raw value is
  // shown once at mint time. expires_at is OPT-IN (null = lives until revoked;
  // a rarely used phone must not die silently). Zero rows = feature off; the
  // auth gate falls through exactly as before, so fresh installs see no change.
  db.exec(`
    CREATE TABLE IF NOT EXISTS device_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key_hash TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER,
      expires_at INTEGER,
      install_id TEXT
    )
  `)
  // Bridge pairing (AUTHPLAN1 #2): links a device key to the SSH enrollment's
  // marveen-remote:<uuid> so revoking the key can drop the authorized_keys
  // line in the same step. Null for keys minted outside the pairing flow.
  try { db.exec(`ALTER TABLE device_keys ADD COLUMN install_id TEXT`) } catch { /* column already exists */ }
  // DASHOPERATOR1005: what a key may reach. 'full' = every existing key and the
  // default, so this column changes nothing until an 'operator' key is minted.
  try { db.exec(`ALTER TABLE device_keys ADD COLUMN scope TEXT NOT NULL DEFAULT 'full'`) } catch { /* column already exists */ }
  // FIGURAKULCS1125: a 'companion' key's own limits. companion_recipients is a JSON array of agent ids the key may send
  // to (null = the main agent only); bound_ip the one source address it is accepted from (null = any, the default).
  // Null on every other key, so these change nothing until a companion key is minted.
  try { db.exec(`ALTER TABLE device_keys ADD COLUMN companion_recipients TEXT`) } catch { /* column already exists */ }
  try { db.exec(`ALTER TABLE device_keys ADD COLUMN bound_ip TEXT`) } catch { /* column already exists */ }
  // 1 = the key of a Bridge on this same machine: it has an install id but no SSH line, so its revoke must not report a
  // tunnel line that could not be removed.
  try { db.exec(`ALTER TABLE device_keys ADD COLUMN local INTEGER NOT NULL DEFAULT 0`) } catch { /* column already exists */ }

  // --- OTel Distributed Tracing (card def5a189) ---
  // SQLite-native span store. No external OTel SDK: spans are written via
  // /api/spans and the message-router middleware injects trace context into
  // agent_messages rows transparently (agents don't need to know about tracing).
  // trace_id: root identifier shared across the entire chain (generated once
  //   by the message-router for the root message, inherited by all children).
  // span_id: per-message unique id (nanoid).
  // parent_span_id: null for root; sender's span_id for downstream messages.
  // The tool_call_log.trace_id column (added by #274) holds the Claude Code
  // native tool_use_id (per-call span) -- a DIFFERENT, narrower concept. The
  // waterfall UI joins otel_spans (inter-agent latency) with tool_call_log
  // (intra-agent tool timing) via agent_id + time overlap.
  db.exec(`
    CREATE TABLE IF NOT EXISTS otel_spans (
      trace_id        TEXT NOT NULL,
      span_id         TEXT NOT NULL,
      parent_span_id  TEXT,
      agent_id        TEXT NOT NULL,
      operation       TEXT NOT NULL,
      start_ms        INTEGER NOT NULL,
      end_ms          INTEGER,
      status          TEXT NOT NULL DEFAULT 'ok' CHECK(status IN ('ok','error','timeout','running')),
      attributes      TEXT,
      PRIMARY KEY (trace_id, span_id)
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_otel_spans_trace ON otel_spans(trace_id, start_ms)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_otel_spans_agent ON otel_spans(agent_id, start_ms)`)
  // Same reason as idx_convlog_created: the retention sweep filters on start_ms
  // alone, which neither composite index above can serve.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_otel_spans_start ON otel_spans(start_ms)`)

  // One-shot migration from the old JSON file (which had a read-modify-write
  // race). Import rows if they exist, then rename the file so we don't keep
  // re-importing. Wrapped in a transaction so a crash mid-import is safe.
  migrateTaskRunsFromJson()
}

function migrateTaskRunsFromJson(): void {
  const legacyPath = join(STORE_DIR, 'task-run-history.json')
  if (!existsSync(legacyPath)) return
  const existingCount = (db.prepare('SELECT COUNT(*) as c FROM task_runs').get() as { c: number }).c
  if (existingCount > 0) {
    // Already migrated in a previous run. Rename the file out of the way if
    // still present so the migration doesn't keep re-running with zero effect.
    try { renameSync(legacyPath, `${legacyPath}.migrated`) } catch { /* fine */ }
    return
  }
  try {
    const raw = readFileSync(legacyPath, 'utf-8')
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) return
    const insert = db.prepare('INSERT INTO task_runs (name, agent, ts) VALUES (?, ?, ?)')
    const tx = db.transaction((rows: unknown[]) => {
      for (const e of rows) {
        if (!e || typeof e !== 'object') continue
        const { name, agent, ts } = e as { name?: unknown; agent?: unknown; ts?: unknown }
        if (typeof name !== 'string' || typeof agent !== 'string' || typeof ts !== 'number') continue
        insert.run(name, agent, ts)
      }
    })
    tx(arr)
    try { renameSync(legacyPath, `${legacyPath}.migrated`) } catch { /* fine */ }
  } catch { /* corrupt file, skip */ }
}

/** How long an inbox reservation (reserveInboxForAgent) holds its rows before they may be reserved again. */
export const INBOX_DELIVERY_LEASE_SECONDS = 30

/** A reserved inbox: the rows to hand to the recipient now, and the receipt it acknowledges with (null when
 *  nothing was reserved). The rows stay 'pending' until acknowledgeInboxForAgent. */
export interface InboxReservation {
  messages: AgentMessage[]
  receipt: string | null
}

const RECEIPT_HASH_RE = /^[0-9a-f]{64}$/

function inboxReceiptHash(receipt: string): string {
  return createHash('sha256').update(receipt, 'utf8').digest('hex')
}

export function getDb(): Database.Database {
  return db
}

// --- Scheduled-task registry ---

export interface ScheduledTaskRegistryRow {
  name: string
  sha256: string
  source: string
  registered_at: number
}

export function upsertScheduledTaskRegistry(name: string, sha256: string, source: string, nowSec = Math.floor(Date.now() / 1000)): void {
  db.prepare(`
    INSERT INTO scheduled_task_registry (name, sha256, source, registered_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET sha256 = excluded.sha256, source = excluded.source, registered_at = excluded.registered_at
  `).run(name, sha256, source, nowSec)
}

export function getScheduledTaskRegistryEntry(name: string): ScheduledTaskRegistryRow | undefined {
  return db.prepare('SELECT name, sha256, source, registered_at FROM scheduled_task_registry WHERE name = ?')
    .get(name) as ScheduledTaskRegistryRow | undefined
}

export function listScheduledTaskRegistry(): ScheduledTaskRegistryRow[] {
  return db.prepare('SELECT name, sha256, source, registered_at FROM scheduled_task_registry ORDER BY name')
    .all() as ScheduledTaskRegistryRow[]
}

export function deleteScheduledTaskRegistryEntry(name: string): boolean {
  return db.prepare('DELETE FROM scheduled_task_registry WHERE name = ?').run(name).changes > 0
}

export function getScheduledTaskRegistryState(key: string): string | undefined {
  const row = db.prepare('SELECT value FROM scheduled_task_registry_state WHERE key = ?').get(key) as { value: string } | undefined
  return row?.value
}

export function setScheduledTaskRegistryState(key: string, value: string): void {
  db.prepare(`
    INSERT INTO scheduled_task_registry_state (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, value)
}

// --- Munkamenetek ---

export function getSession(chatId: string): { sessionId: string; messageCount: number } | undefined {
  const row = db
    .prepare('SELECT session_id, message_count FROM sessions WHERE chat_id = ?')
    .get(chatId) as { session_id: string; message_count: number } | undefined
  if (!row) return undefined
  return { sessionId: row.session_id, messageCount: row.message_count }
}

export function setSession(chatId: string, sessionId: string, messageCount = 0): void {
  db.prepare(
    'INSERT OR REPLACE INTO sessions (chat_id, session_id, updated_at, message_count) VALUES (?, ?, ?, ?)'
  ).run(chatId, sessionId, Math.floor(Date.now() / 1000), messageCount)
}

export function incrementSessionCount(chatId: string): number {
  db.prepare('UPDATE sessions SET message_count = message_count + 1 WHERE chat_id = ?').run(chatId)
  const row = db.prepare('SELECT message_count FROM sessions WHERE chat_id = ?').get(chatId) as { message_count: number } | undefined
  return row?.message_count ?? 0
}

export function clearSession(chatId: string): void {
  db.prepare('DELETE FROM sessions WHERE chat_id = ?').run(chatId)
}

// --- Dashboard users (optional browser login) ---

export interface DashboardUser {
  id: number
  username: string
  password_hash: string
  created_at: number
  updated_at: number
  disabled: number
  /** DOCKERHTTPS1119: 1 while the TOTP second factor is on (the secret itself is in store/.dashboard-totp.json). */
  totp_enabled: number
  /** DELEGAPPROVER1123: 'owner' (every login before it, and the default) or 'approver'. */
  role: DashboardUserRole
}

export type DashboardUserRole = 'owner' | 'approver'

export type DashboardUserPublic = Omit<DashboardUser, 'password_hash' | 'totp_enabled'>

export function createDashboardUser(username: string, passwordHash: string, role: DashboardUserRole = 'owner'): DashboardUser {
  const now = Math.floor(Date.now() / 1000)
  const info = db
    .prepare('INSERT INTO dashboard_users (username, password_hash, created_at, updated_at, role) VALUES (?, ?, ?, ?, ?)')
    .run(username, passwordHash, now, now, role)
  return { id: Number(info.lastInsertRowid), username, password_hash: passwordHash, created_at: now, updated_at: now, disabled: 0, totp_enabled: 0, role }
}

export function getDashboardUser(username: string): DashboardUser | undefined {
  return db
    .prepare('SELECT * FROM dashboard_users WHERE username = ? COLLATE NOCASE')
    .get(username) as DashboardUser | undefined
}

export function listDashboardUsers(): DashboardUserPublic[] {
  return db
    .prepare('SELECT id, username, created_at, updated_at, disabled, role FROM dashboard_users ORDER BY username COLLATE NOCASE')
    .all() as DashboardUserPublic[]
}

// enabled-only count feeds `login_available`; total count feeds `setup_required`.
export function countDashboardUsers(includeDisabled = false): number {
  const sql = includeDisabled
    ? 'SELECT COUNT(*) AS c FROM dashboard_users'
    : 'SELECT COUNT(*) AS c FROM dashboard_users WHERE disabled = 0'
  return (db.prepare(sql).get() as { c: number }).c
}

export function updateDashboardUserPassword(userId: number, passwordHash: string): void {
  db.prepare('UPDATE dashboard_users SET password_hash = ?, updated_at = ? WHERE id = ?')
    .run(passwordHash, Math.floor(Date.now() / 1000), userId)
}

/** DOCKERHTTPS1119: the record that the TOTP second factor is on for this user (see dashboard-totp.ts). */
export function setDashboardUserTotpEnabled(userId: number, enabled: boolean): void {
  db.prepare('UPDATE dashboard_users SET totp_enabled = ?, updated_at = ? WHERE id = ?')
    .run(enabled ? 1 : 0, Math.floor(Date.now() / 1000), userId)
}

/** DELEGAPPROVER1123: the role of a session's login, read on every request that carries a session cookie (so a role or
 *  a disable takes effect at once). undefined when the login row is gone. */
export function getDashboardUserAccess(userId: number): Pick<DashboardUser, 'role' | 'disabled' | 'totp_enabled'> | undefined {
  return db.prepare('SELECT role, disabled, totp_enabled FROM dashboard_users WHERE id = ?').get(userId) as
    Pick<DashboardUser, 'role' | 'disabled' | 'totp_enabled'> | undefined
}

/** DELEGAPPROVER1123: turn an approver login off (the caller revokes its sessions in the same step). */
export function disableApproverUser(userId: number): boolean {
  return db.prepare("UPDATE dashboard_users SET disabled = 1, updated_at = ? WHERE id = ? AND role = 'approver'")
    .run(Math.floor(Date.now() / 1000), userId).changes > 0
}

export interface ApproverScope {
  id: number
  user_id: number
  category: string
  /** The requesting agent's id, or '*' for every agent. */
  agent: string
  created_at: number
  created_by: string | null
}

export function listApproverScopes(userId?: number): ApproverScope[] {
  return (userId === undefined
    ? db.prepare('SELECT * FROM approver_scopes ORDER BY user_id, category, agent').all()
    : db.prepare('SELECT * FROM approver_scopes WHERE user_id = ? ORDER BY category, agent').all(userId)) as ApproverScope[]
}

/** Adds a scope; false when the same (login, category, agent) row already exists. */
export function addApproverScope(userId: number, category: string, agent: string, createdBy: string | null): boolean {
  return db.prepare('INSERT OR IGNORE INTO approver_scopes (user_id, category, agent, created_at, created_by) VALUES (?, ?, ?, ?, ?)')
    .run(userId, category, agent, Math.floor(Date.now() / 1000), createdBy).changes > 0
}

export function removeApproverScope(userId: number, category: string, agent: string): boolean {
  return db.prepare('DELETE FROM approver_scopes WHERE user_id = ? AND category = ? AND agent = ?')
    .run(userId, category, agent).changes > 0
}

export function deleteDashboardUser(username: string): boolean {
  const info = db.prepare('DELETE FROM dashboard_users WHERE username = ? COLLATE NOCASE').run(username)
  return info.changes > 0
}

// --- Memória ---

export interface Memory {
  id: number
  chat_id: string
  topic_key: string | null
  content: string
  sector: 'semantic' | 'episodic'
  salience: number
  created_at: number
  accessed_at: number
  agent_id: string
  category: string  // 'hot' | 'warm' | 'cold' | 'shared'
  auto_generated: number
  keywords: string | null
  embedding: string | null
  /** Unix seconds when the author took it back; null while it stands. */
  retracted_at?: number | null
  /** Comma-separated ids this row replaced (and retracted); null when none. */
  supersedes?: string | null
}

export function saveMemory(
  chatId: string,
  content: string,
  sector: 'semantic' | 'episodic',
  topicKey?: string,
  // Owner of the row. The column default is the literal 'marveen', but every
  // per-agent reader filters on `agent_id = ?`, so on an install whose main
  // agent id is anything else a row that relied on the default was invisible
  // to that agent's views and search.
  agentId: string = MAIN_AGENT_ID
): void {
  const now = Math.floor(Date.now() / 1000)
  const info = db.prepare(
    'INSERT INTO memories (chat_id, topic_key, content, sector, salience, created_at, accessed_at, agent_id) VALUES (?, ?, ?, ?, 1.0, ?, ?, ?)'
  ).run(chatId, topicKey ?? null, content, sector, now, now, agentId)
  const id = Number(info.lastInsertRowid)
  // The row now lands in the owner's list, so a cached copy of that list is stale.
  memoryCacheInvalidate(agentId)

  // Fire-and-forget embedding, same as saveAgentMemory. Without this the rows
  // written through THIS path stayed unvectorised for good: the nightly daily
  // log digest (memory.ts, "[Napi naplo ...]") is saved here, so every night
  // one memory was missing from semantic search until the Dream Engine
  // backfilled it by hand.
  generateEmbedding(content).then(emb => {
    if (emb) {
      db.prepare('UPDATE memories SET embedding = ?, embedding_model = ? WHERE id = ? AND content = ? AND keywords IS ?').run(JSON.stringify(emb), embedIdentity(), id, content, null)
      forgetCachedEmbedding(id)
    }
  }).catch(() => {})
}

// Build a safe FTS5 MATCH expression from a free-form user query.
//
// FTS5 treats AND / OR / NOT / NEAR as reserved operators only when uppercase
// and unquoted -- so we lowercase everything, which turns them into ordinary
// search terms. We also cap the number and length of tokens to bound query
// cost (the sanitizer previously allowed an arbitrary-length prefix expansion
// that could make a single request scan the entire index).
function ftsQueryTokens(query: string): string[] {
  const MAX_TOKENS = 20
  const MAX_TOKEN_LEN = 64
  const sanitized = query
    .toLowerCase()
    // Replace punctuation with a space (not delete) so "rank-check" / "serper.dev"
    // tokenize the same way unicode61 indexed them (rank + check), instead of
    // fusing into a single unfindable token "rankcheck".
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .trim()
  if (!sanitized) return []
  return sanitized
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .slice(0, MAX_TOKENS)
    .map((t) => t.slice(0, MAX_TOKEN_LEN))
}

export function buildFtsMatchExpression(query: string, join: 'AND' | 'OR' = 'AND'): string {
  const tokens = ftsQueryTokens(query).map((t) => t + '*')
  // A space between FTS5 terms is an implicit AND, so the default keeps the
  // strict behaviour. 'OR' is the plain OR join; the relaxed pass itself uses
  // buildRelaxedFtsExpression, which also drops the filler words.
  return join === 'OR' ? tokens.join(' OR ') : tokens.join(' ')
}

/**
 * The OR expression the relaxed pass runs: the query's
 * tokens minus filler words and one-character tokens.
 *
 * Measured on the live store, 2026-09-23: `zebra a hogy nem` returned ~50 rows,
 * none about zebras -- `a*`, `hogy*` and `nem*` prefix-match nearly every
 * Hungarian memory. A one-character token is the same hazard in general form:
 * `x*` is every word starting with x. What is left is the query's content, and
 * only content may rescue a query the strict pass could not answer. Empty when
 * nothing but filler remains, and then no relaxed pass runs at all.
 *
 * A token of digits only (of two or more characters) IS content and stays:
 * searching by an amount or an ID is common (`mennyi 5000` must find the
 * "napi limit 5000" row). The cost is known: FTS5 splits every date
 * (`2026-09-23` -> `2026`, `09`, `23`), so a year in an otherwise unmatched
 * query rescues every memory dated that year. Those rows come back labelled
 * relaxed, and strict=1 still answers only on a real match.
 */
export function buildRelaxedFtsExpression(query: string): string {
  return ftsQueryTokens(query)
    .filter((t) => t.length > 1 && !isSearchStopword(t))
    .map((t) => t + '*')
    .join(' OR ')
}

/**
 * Run an FTS query strictly first, and only if that finds nothing, run it again
 * with the tokens ORed together.
 *
 * Why a fallback and not a plain OR: joining with a space makes every word of
 * the question mandatory, so a naturally phrased question returns zero rows
 * while its keywords return the right memory at rank 1 (GH #1025 measured
 * "meddig tart a felmondasi ido" -> 0 results, "felmondasi ido" -> the correct
 * memory, first place; the store contained the answer, and the word "meddig"
 * simply appears in no memory). Switching to OR outright would relax every
 * query that works today, including the ones AND already answers well. This
 * keeps AND's precision where AND has an answer and only relaxes where the
 * alternative is nothing at all, which is what the caller was getting.
 *
 * A single-token query has nothing to relax, so it runs once.
 */
/**
 * Strict AND first, then -- only when the caller allows it -- an OR pass.
 *
 * The OR pass is genuinely useful and genuinely dangerous, and which one it is
 * depends entirely on whether the caller is told it happened. Measured: a query
 * whose every real term matched nothing still returned a row, because dropping
 * the terms left two ordinary filler words that occur in unrelated memories.
 * A caller reading that answer sees a recall; there was none.
 *
 * So the relaxation STAYS ON by default, and the strictness is what a caller
 * opts into. That order matters and was measured the hard way: the relaxation
 * exists because a naturally phrased question ("meddig tart a felmondasi ido")
 * found nothing while the memory sat there, and turning it off by default
 * would bring that back -- a false negative on real knowledge, which is worse
 * than a generous answer that says it was generous.
 *
 * What was missing is not strictness, it is the LABEL: whether a relaxation
 * happened has to reach the caller, so "we have no memory of this" can be
 * distinguished from "the search worked hard to find something". Callers that
 * need the hard answer pass allowRelaxed=false and get silence when there is
 * no strict match.
 */
// ` AND <col> >= ? AND <col> <= ?` for an optional created_at window (card
// f90928e3), plus its bound parameters. Every memory read path appends this to
// its WHERE so the window is applied in SQL, ahead of any LIMIT.
function tsClause(col: string, range?: TsRange): { sql: string; params: number[] } {
  return range
    ? { sql: ` AND ${col} >= ? AND ${col} <= ?`, params: [range.fromTs, range.toTs] }
    : { sql: '', params: [] }
}

function ftsWithOrFallback<T>(
  query: string,
  run: (terms: string) => T[],
  allowRelaxed = true,
): { rows: T[]; relaxed: boolean } {
  const strict = buildFtsMatchExpression(query)
  if (!strict) return { rows: [], relaxed: false }
  const rows = run(strict)
  if (rows.length > 0) return { rows, relaxed: false }
  if (!allowRelaxed) return { rows, relaxed: false }
  // Filler words never reach this pass. With only filler
  // left there is nothing to relax to, and the honest answer is the strict one.
  const relaxedTerms = buildRelaxedFtsExpression(query)
  if (!relaxedTerms || relaxedTerms === strict) return { rows, relaxed: false }
  return { rows: run(relaxedTerms), relaxed: true }
}

// -- Recency-weighted retrieval (Roitman 17.4.2) --
//
// score = λ·relevance + (1−λ)·recency, where recency = exp(−age/τ). Pure
// keyword rank returns whichever memory FTS scores highest regardless of age,
// so a stale fact ("reply tool down") can outrank its own correction ("reply
// tool up"). The blend keeps relevance dominant (λ = 0.7) but breaks
// near-ties in favour of the newer memory.
//
// FTS5 `rank` is bm25: negative, more negative = better. Normalized to 0..1
// via −rank/(1−rank) (monotonic, no unbounded tail). The blend runs in JS on
// an oversampled candidate set rather than in SQL so it does not depend on
// SQLite being compiled with math functions, and stays unit-testable.
export const RECENCY_LAMBDA = 0.7
export const RECENCY_TAU_SEC = 7 * 86400
// Candidates fetched per requested row before re-ranking. Bounded so a broad
// query still touches at most 4x the requested rows.
const RECENCY_OVERSAMPLE = 4

export interface RecencyRankable {
  rank: number
  created_at: number
}

export function recencyWeightedScore(
  row: RecencyRankable,
  nowSec: number,
  lambda = RECENCY_LAMBDA,
  tauSec = RECENCY_TAU_SEC,
): number {
  const relevance = row.rank < 0 ? -row.rank / (1 - row.rank) : 0
  const ageSec = Math.max(0, nowSec - row.created_at)
  const recency = Math.exp(-ageSec / tauSec)
  return lambda * relevance + (1 - lambda) * recency
}

export function reRankByRecency<T extends RecencyRankable>(
  rows: T[],
  limit: number,
  nowSec: number = Math.floor(Date.now() / 1000),
): T[] {
  return rows
    .map((row) => ({ row, score: recencyWeightedScore(row, nowSec) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.row)
}

// Strip the FTS rank column the oversampled queries select for re-ranking, so
// the public return shape stays exactly Memory.
function withoutRank<T extends { rank: number }>(rows: T[]): Omit<T, 'rank'>[] {
  return rows.map(({ rank: _rank, ...rest }) => rest)
}

// MEMCHATID1123: no chat_id filter. One install has one owner and one memory store; the column carried whatever
// chat id the WRITER had (the API and the daily-log mirror ALLOWED_CHAT_ID, the nightly digest the resolved owner
// chat), so a filter on one of them hid the other's rows, and every row written before a change of ALLOWED_CHAT_ID.
// The writers and the column are unchanged.
export function searchMemories(
  query: string,
  limit = 3,
  allowRelaxed = true,
  category?: string,
  // Same label searchAgentMemories reports. Without it the no-agent branch of
  // the endpoint said `relaxed=false` whatever this function actually did.
  trace?: { relaxed: boolean },
  range?: TsRange,
): Memory[] {
  try {
    const dt = tsClause('m.created_at', range)
    const { rows, relaxed } = ftsWithOrFallback(query, (terms) =>
      db.prepare(
        `SELECT m.*, f.rank AS rank FROM memories m
         JOIN memories_fts f ON m.id = f.rowid
         WHERE f.memories_fts MATCH ?${category ? ' AND m.category = ?' : ''} AND m.retracted_at IS NULL${dt.sql}
         ORDER BY rank
         LIMIT ?`
      ).all(terms, ...(category ? [category] : []), ...dt.params, limit * RECENCY_OVERSAMPLE) as (Memory & { rank: number })[]
      , allowRelaxed)
    if (trace) trace.relaxed = relaxed
    return withoutRank(reRankByRecency(rows, limit)) as Memory[]
  } catch {
    return []
  }
}

export function recentMemories(chatId: string, limit = 5): Memory[] {
  return db
    .prepare('SELECT * FROM memories WHERE chat_id = ? AND retracted_at IS NULL ORDER BY accessed_at DESC LIMIT ?')
    .all(chatId, limit) as Memory[]
}

export function touchMemory(id: number): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'UPDATE memories SET accessed_at = ?, salience = MIN(salience + 0.1, 5.0) WHERE id = ?'
  ).run(now, id)
}

// Mark a batch of memories as just-recalled (bumps accessed_at only). Used by
// the agent-memory read endpoint so that accessed_at reflects real usage --
// without this, agent memories keep accessed_at == created_at forever and any
// "not accessed in N days" staleness check (e.g. the Dream Engine hygiene pass)
// treats even freshly-recalled memories as stale. Salience is intentionally
// left untouched here; this is a lightweight recency stamp, not a ranking bump.
export function touchMemoriesAccessed(ids: number[]): void {
  if (ids.length === 0) return
  const now = Math.floor(Date.now() / 1000)
  const placeholders = ids.map(() => '?').join(',')
  db.prepare(`UPDATE memories SET accessed_at = ? WHERE id IN (${placeholders})`).run(now, ...ids)
}

export type MemoryUseKind = 'read' | 'search' | 'reference'

// The same agent reaching for the same row the same way within this window is
// one use, not several: a hook that re-runs one search every turn would
// otherwise turn use_count into a poll counter.
const MEMORY_USE_DEDUP_SECONDS = 600

/** Card a9dfb378 (#573): log real uses (see the memory_uses table). Ids that
 *  no longer exist are skipped. Returns how many rows were logged. */
export function recordMemoryUse(ids: number[], kind: MemoryUseKind, agentId?: string | null): number {
  if (ids.length === 0) return 0
  const now = Math.floor(Date.now() / 1000)
  const agent = agentId || null
  const ins = db.prepare(
    `INSERT INTO memory_uses (memory_id, used_at, kind, agent_id)
     SELECT ?, ?, ?, ?
     WHERE EXISTS (SELECT 1 FROM memories WHERE id = ?)
       AND NOT EXISTS (SELECT 1 FROM memory_uses
                       WHERE memory_id = ? AND kind = ? AND agent_id IS ? AND used_at > ?)`,
  )
  let n = 0
  db.transaction(() => {
    for (const id of new Set(ids)) {
      n += ins.run(id, now, kind, agent, id, id, kind, agent, now - MEMORY_USE_DEDUP_SECONDS).changes
    }
  })()
  return n
}

export interface MemoryUseSummary { last_used_at: number; use_count: number }

/** Last use and use count per id, for the ids given. An id with no logged use
 *  is absent from the map. */
export function getMemoryUseSummaries(ids: number[]): Map<number, MemoryUseSummary> {
  const out = new Map<number, MemoryUseSummary>()
  if (ids.length === 0) return out
  const stmt = db.prepare(
    `SELECT memory_id, MAX(used_at) AS last_used_at, COUNT(*) AS use_count
     FROM memory_uses WHERE memory_id IN (SELECT value FROM json_each(?)) GROUP BY memory_id`,
  )
  for (const r of stmt.all(JSON.stringify([...new Set(ids)])) as { memory_id: number; last_used_at: number; use_count: number }[]) {
    out.set(r.memory_id, { last_used_at: r.last_used_at, use_count: r.use_count })
  }
  return out
}

/** When use logging began on this store: the first logged use, or null. The
 *  UI needs it to say "no use since <date>" instead of a bare "never". */
export function getMemoryUseTrackingStart(): number | null {
  const r = db.prepare('SELECT MIN(used_at) AS t FROM memory_uses').get() as { t: number | null }
  return r.t ?? null
}

export function decayMemories(): void {
  const oneWeekAgo = Math.floor(Date.now() / 1000) - 7 * 86400
  // Gentler decay: 0.5% per day, only for memories older than 1 week
  // Never delete -- salience just goes lower but memories persist
  db.prepare('UPDATE memories SET salience = MAX(salience * 0.995, 0.01) WHERE created_at < ?').run(oneWeekAgo)
}

// staleBefore (card ca046c9a, #570): only rows whose LAST WRITE
// (updated_at, or created_at when it was never updated) is older than this
// unix time -- the "hot for a week and nobody touched it" view.
// MEMCHATID1123: every row of the store, no chat_id filter (see searchMemories).
export function getMemoriesForChat(limit = 10, offset = 0, category?: string, range?: TsRange, staleBefore?: number): Memory[] {
  // id DESC tie-break (#947): accessed_at has 1-second granularity, so a bulk
  // import leaves hundreds of rows sharing one value; without a stable
  // secondary sort SQLite may order the ties differently between queries, and
  // LIMIT/OFFSET over them can repeat a row on one page and never return
  // another. id is the unique insertion order, so it makes paging total.
  //
  // The category goes INTO the query. It used to be a post-filter in the
  // route, applied after this function had already cut to `limit`: measured
  // 2026-10-17 on the owner store, the dashboard Hot tab (no agent filter,
  // limit 50) showed 6 of 115 hot memories.
  //
  // The date range (card f90928e3) and the stale cut-off (card ca046c9a) go
  // into the query for the same reason.
  const dt = tsClause('created_at', range)
  const stale = staleBefore !== undefined ? ' AND COALESCE(updated_at, created_at) < ?' : ''
  return db
    .prepare(`SELECT * FROM memories WHERE retracted_at IS NULL${category ? ' AND category = ?' : ''}${dt.sql}${stale} ORDER BY accessed_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...(category ? [category] : []), ...dt.params, ...(staleBefore !== undefined ? [staleBefore] : []), limit, offset) as Memory[]
}

// --- In-process memory cache (TTL-based) ---
//
// Avoids a SQLite round-trip on every context-fetch by keeping the most
// recently read agent memory lists in a Map for up to MEMORY_CACHE_TTL_MS.
// Writers are responsible for evicting what they invalidate: saveAgentMemory
// and updateMemory evict the affected agent(s), and a write touching a
// 'shared' memory clears everything, because a shared row appears in EVERY
// agent's list (see getAgentMemories). Miss an eviction and the listing serves
// pre-write data for up to a minute, with nothing in the response to show it.
// The cache is intentionally coarse-grained (per agentId+limit+category) to
// stay simple and safe under concurrent async paths.

const MEMORY_CACHE_TTL_MS = 60_000

interface MemoryCacheEntry {
  value: Memory[]
  expiresAt: number
}

const memoryCache = new Map<string, MemoryCacheEntry>()

function memoryCacheGet(key: string): Memory[] | null {
  const entry = memoryCache.get(key)
  if (!entry || Date.now() > entry.expiresAt) {
    memoryCache.delete(key)
    return null
  }
  return entry.value
}

function memoryCacheSet(key: string, value: Memory[]): void {
  memoryCache.set(key, { value, expiresAt: Date.now() + MEMORY_CACHE_TTL_MS })
}

function memoryCacheInvalidate(agentId: string): void {
  for (const key of memoryCache.keys()) {
    if (key.startsWith(`${agentId}:`)) memoryCache.delete(key)
  }
}

/** Exposed for tests and diagnostics only. */
export function clearMemoryCache(): void {
  memoryCache.clear()
  embeddingCache.clear()
}

/** Exposed for tests only. */
export function getMemoryCacheSize(): number {
  return memoryCache.size
}

export function saveAgentMemory(
  agentId: string,
  content: string,
  category: string,  // hot, warm, cold, shared
  keywords?: string,
  autoGenerated: boolean = false
): { id: number } {
  const id = insertMemoryRow(agentId, content, category, keywords, autoGenerated, 'semantic', Math.floor(Date.now() / 1000))

  // A new 'shared' row joins EVERY agent's list, not just the author's, so
  // evicting the author alone would leave every other agent serving a list
  // that is missing it. Same call the update path makes, for the same reason.
  if (category === 'shared') clearMemoryCache()
  else memoryCacheInvalidate(agentId)

  scheduleEmbedding(id, content, keywords)

  return { id }
}

// The bare INSERT shared by saveAgentMemory and the daily-log mirror. No cache
// eviction and no embedding here: the mirror runs this inside a transaction
// that may still roll back, so side effects wait for the commit.
function insertMemoryRow(
  agentId: string,
  content: string,
  category: string,
  keywords: string | undefined,
  autoGenerated: boolean,
  sector: 'semantic' | 'episodic',
  createdAt: number,
): number {
  const info = db.prepare(
    'INSERT INTO memories (chat_id, topic_key, content, sector, salience, created_at, accessed_at, agent_id, category, auto_generated, keywords) VALUES (?, ?, ?, ?, 1.0, ?, ?, ?, ?, ?, ?)'
  ).run(ALLOWED_CHAT_ID, null, content, sector, createdAt, createdAt, agentId, category, autoGenerated ? 1 : 0, keywords ?? null)
  return Number(info.lastInsertRowid)
}

// Fire-and-forget: generate the embedding asynchronously. A backend that is
// down leaves the column NULL and the existing backfill picks the row up later.
function scheduleEmbedding(id: number, content: string, keywords: string | undefined): void {
  generateEmbedding(content + (keywords ? ' ' + keywords : '')).then(emb => {
    if (emb) {
      db.prepare('UPDATE memories SET embedding = ?, embedding_model = ? WHERE id = ? AND content = ? AND keywords IS ?').run(JSON.stringify(emb), embedIdentity(), id, content, keywords ?? null)
      forgetCachedEmbedding(id)
    }
  }).catch(() => {})
}

// The category filter belongs in SQL, ahead of the LIMIT. Filtering the rows
// afterwards would answer "the <category> ones among the N most recently
// accessed memories" instead of "the N most recent <category> memories", so an
// older-but-still-active memory would drop out of the list with no truncation
// signal -- invisible to the caller, and worst right after a restart.
export function getAgentMemories(agentId: string, limit: number = 20, category?: string, offset: number = 0, range?: TsRange, staleBefore?: number): Memory[] {
  // offset is part of the cache key (#947): without it page 2 would be served
  // page 1's cached rows for up to MEMORY_CACHE_TTL_MS. id DESC tie-break for
  // the same reason getMemoriesForChat has one -- accessed_at ties are common
  // after a bulk import and make LIMIT/OFFSET non-total without it. The date
  // range (card f90928e3) and the stale cut-off (card ca046c9a) are part of
  // the key for the same reason, and go into the query ahead of the LIMIT,
  // never after it.
  const key = `${agentId}:${limit}:${category ?? ''}:${offset}${range ? `:${range.fromTs}-${range.toTs}` : ''}:${staleBefore ?? ''}`
  const cached = memoryCacheGet(key)
  if (cached) return cached
  const dt = tsClause('created_at', range)
  const stale = staleBefore !== undefined ? ' AND COALESCE(updated_at, created_at) < ?' : ''
  const result = db.prepare(
    `SELECT * FROM memories WHERE (agent_id = ? OR category = 'shared')${category ? ' AND category = ?' : ''} AND retracted_at IS NULL${dt.sql}${stale} ORDER BY accessed_at DESC, id DESC LIMIT ? OFFSET ?`
  ).all(agentId, ...(category ? [category] : []), ...dt.params, ...(staleBefore !== undefined ? [staleBefore] : []), limit, offset) as Memory[]
  memoryCacheSet(key, result)
  return result
}

// MEMKERESVAK917: `category` is a filter on the QUERY, not on the answer.
// It used to be applied by the route AFTER this function had already cut the
// result to `limit`, so a filtered search silently truncated: measured on the
// owner store, q=billingo&category=warm returned 9 rows at limit=50 and 39 at
// limit=200, while 38 warm rows contain the word. The caller was told
// `relaxed=false` -- "matched as asked" -- on an answer missing three quarters
// of its matches. Pushing it down makes the limit mean rows the caller asked
// for, and it is also less work: the oversample now fills with candidates that
// can survive the filter instead of being thrown away after ranking.
export function searchAgentMemories(
  agentId: string,
  query: string,
  limit: number = 10,
  trace?: { relaxed: boolean },
  allowRelaxed = true,
  category?: string,
  // Card f90928e3: a created_at window, pushed into every query below for the
  // same reason as `category` -- a window applied after the LIMIT would answer
  // "which of the N best matches fall in the window", not "the best matches
  // inside the window".
  range?: TsRange,
): Memory[] {
  const dt = tsClause('m.created_at', range)
  try {
    const { rows, relaxed } = ftsWithOrFallback(query, (terms) =>
      db.prepare(
        `SELECT m.*, f.rank AS rank FROM memories m
         JOIN memories_fts f ON m.id = f.rowid
         WHERE f.memories_fts MATCH ? AND (m.agent_id = ? OR m.category = 'shared')${category ? ' AND m.category = ?' : ''} AND m.retracted_at IS NULL${dt.sql}
         ORDER BY rank LIMIT ?`
      ).all(terms, agentId, ...(category ? [category] : []), ...dt.params, limit * RECENCY_OVERSAMPLE) as (Memory & { rank: number })[]
    , allowRelaxed)
    if (trace) trace.relaxed = relaxed
    return withoutRank(reRankByRecency(rows, limit)) as Memory[]
  } catch {
    const pattern = `%${escapeLike(query)}%`
    const ld = tsClause('created_at', range)
    return db.prepare(
      `SELECT * FROM memories WHERE (agent_id = ? OR category = 'shared')${category ? ' AND category = ?' : ''} AND retracted_at IS NULL${ld.sql} AND (content LIKE ? ESCAPE '\\' OR keywords LIKE ? ESCAPE '\\') ORDER BY accessed_at DESC LIMIT ?`
    ).all(agentId, ...(category ? [category] : []), ...ld.params, pattern, pattern, limit) as Memory[]
  }
}

export const HOT_STALE_DAYS = 7

export function getMemoryStats(): { total: number; byAgent: Record<string, number>; byTier: Record<string, number>; withEmbedding: number; staleHot: number; staleHotDays: number } {
  const total = (db.prepare('SELECT COUNT(*) as c FROM memories').get() as {c:number}).c
  const withEmbedding = (db.prepare('SELECT COUNT(*) as c FROM memories WHERE embedding IS NOT NULL').get() as {c:number}).c
  const agentRows = db.prepare('SELECT agent_id, COUNT(*) as c FROM memories GROUP BY agent_id').all() as {agent_id:string, c:number}[]
  const tierRows = db.prepare('SELECT category, COUNT(*) as c FROM memories GROUP BY category').all() as {category:string, c:number}[]
  const byAgent: Record<string, number> = {}
  const byTier: Record<string, number> = {}
  for (const r of agentRows) byAgent[r.agent_id] = r.c
  for (const r of tierRows) byTier[r.category] = r.c
  // Card ca046c9a (#570): hot rows with no write for HOT_STALE_DAYS. Nothing
  // moves a hot memory down on its own, so the count is the to-do list.
  // Retracted rows are left out, as the listing leaves them out.
  const staleHot = (db.prepare(
    "SELECT COUNT(*) as c FROM memories WHERE category = 'hot' AND retracted_at IS NULL AND COALESCE(updated_at, created_at) < ?"
  ).get(Math.floor(Date.now() / 1000) - HOT_STALE_DAYS * 86400) as {c:number}).c
  return { total, byAgent, byTier, withEmbedding, staleHot, staleHotDays: HOT_STALE_DAYS }
}

/** One stored memory row, as the destructive-write paths need to see it. */
export interface MemoryRow {
  id: number
  agent_id: string | null
  category: string | null
  keywords: string | null
  content: string
}

/**
 * Read one memory row by id, or undefined. The PUT/DELETE routes call this
 * BEFORE writing: the guard needs the old length, the owner and the tier, and
 * an error message that names them is what makes the agent's next step
 * checkable instead of guessed (card 27ab6a18).
 */
export function getMemoryById(id: number): MemoryRow | undefined {
  return db.prepare('SELECT id, agent_id, category, keywords, content FROM memories WHERE id = ?').get(id) as MemoryRow | undefined
}

/**
 * Copy a row's CURRENT state into memory_versions. Called inside the same
 * transaction as the destructive write, never on its own -- a pre-image written
 * outside the transaction can survive a write that then fails, and a restore
 * would put back something that was never superseded.
 */
function snapshotMemoryVersion(row: MemoryRow, operation: 'update', now: number): void {
  db.prepare(
    'INSERT INTO memory_versions (memory_id, content, agent_id, category, keywords, operation, superseded_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(row.id, row.content, row.agent_id, row.category, row.keywords, operation, now)
}

/** Pre-images for one memory, newest first. Empty when nothing overwrote it. */
export function getMemoryVersions(memoryId: number, limit: number = 20): Array<MemoryRow & { operation: string; superseded_at: number }> {
  return db.prepare(
    'SELECT id, memory_id, content, agent_id, category, keywords, operation, superseded_at FROM memory_versions WHERE memory_id = ? ORDER BY superseded_at DESC, id DESC LIMIT ?'
  ).all(memoryId, limit) as Array<MemoryRow & { operation: string; superseded_at: number }>
}

/**
 * Delete a memory AND every version of it, in one transaction.
 *
 * A delete must not leave the content readable (PR #1357 fleet review,
 * 2026-09-25): a memory deleted because it held something it should not -- a
 * pasted secret -- would otherwise stay readable through
 * GET /api/memories/<id>/versions and in every backup taken after. So a plain
 * delete is final, and it takes the update pre-images with it too, not only
 * the row: an earlier overwrite's pre-image can hold the very same secret.
 *
 * What protects against the ACCIDENTAL delete (the id=159 case, 2026-09-14) is
 * no longer the version table but the route's guard: a large shared/warm row
 * is refused with 409 unless the caller confirms with ?confirm_overwrite=1.
 */
export function deleteMemoryById(id: number): boolean {
  const before = getMemoryById(id)
  if (!before) return false
  db.transaction(() => {
    db.prepare('DELETE FROM memory_versions WHERE memory_id = ?').run(id)
    db.prepare('DELETE FROM memory_uses WHERE memory_id = ?').run(id)
    db.prepare('DELETE FROM memories WHERE id = ?').run(id)
  })()
  forgetCachedEmbedding(id)
  // A shared row is listed for every agent, so evicting one owner is not enough.
  if (before.category === 'shared') clearMemoryCache()
  else if (before.agent_id) memoryCacheInvalidate(before.agent_id)
  return true
}

export type RetractOutcome = 'retracted' | 'not_found' | 'not_owner' | 'already_retracted'

/**
 * Take back one's own memory without deleting it. The row stays readable by id
 * (who said what, and when it was taken back), but no recall, search or listing
 * returns it any more. Only the row's author (its agent_id) can retract it.
 *
 * Returns what actually happened, so a caller can tell "withdrawn" from "not
 * yours" from "already withdrawn" -- outcomes an `ok: true` would flatten.
 * ONE conditional UPDATE, not read-then-write: two callers racing on the same
 * id must not both be told `retracted`.
 */
export function retractMemory(id: number, agentId: string): RetractOutcome {
  const done = db.prepare(
    'UPDATE memories SET retracted_at = ? WHERE id = ? AND agent_id = ? AND retracted_at IS NULL'
  ).run(Math.floor(Date.now() / 1000), id, agentId)
  const row = db.prepare('SELECT agent_id, category, retracted_at FROM memories WHERE id = ?').get(id) as
    { agent_id: string; category: string; retracted_at: number | null } | undefined
  if (done.changes === 1) {
    // Listings are cached; a retracted row must leave them now, not after the TTL.
    if (row?.category === 'shared') clearMemoryCache()
    else memoryCacheInvalidate(agentId)
    return 'retracted'
  }
  if (!row) return 'not_found'
  if (row.agent_id !== agentId) return 'not_owner'
  return 'already_retracted'
}

export interface SupersedeResult {
  /** Ids this call retracted; recorded on the new row. */
  superseded: number[]
  /** Ids it left alone, and why. */
  skipped: Array<{ id: number; reason: Exclude<RetractOutcome, 'retracted'> | 'self' | 'duplicate' }>
}

/**
 * Save a memory that REPLACES older ones: the new row is saved, each listed id
 * is retracted through retractMemory (so only the author's own rows go, the
 * same rule as the retract endpoint), and the new row records, in `supersedes`,
 * the ids it actually retracted. One transaction, so a failure leaves neither a
 * half-applied replacement nor a new row claiming replacements that did not
 * happen.
 */
export function saveAgentMemorySuperseding(
  agentId: string,
  content: string,
  category: string,
  keywords: string | undefined,
  supersedes: number[],
): { id: number } & SupersedeResult {
  return db.transaction(() => {
    const { id } = saveAgentMemory(agentId, content, category, keywords, true)
    const superseded: number[] = []
    const skipped: SupersedeResult['skipped'] = []
    const seen = new Set<number>()
    for (const old of supersedes) {
      if (seen.has(old)) { skipped.push({ id: old, reason: 'duplicate' }); continue }
      seen.add(old)
      if (old === id) { skipped.push({ id: old, reason: 'self' }); continue }
      const outcome = retractMemory(old, agentId)
      if (outcome === 'retracted') superseded.push(old)
      else skipped.push({ id: old, reason: outcome })
    }
    if (superseded.length > 0) {
      db.prepare('UPDATE memories SET supersedes = ? WHERE id = ?').run(superseded.join(','), id)
    }
    return { id, superseded, skipped }
  })()
}

export function updateMemory(id: number, content: string, category?: string, agentId?: string, keywords?: string, updatedBy?: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  // Read the row's CURRENT owner and category before writing. The agentId
  // parameter is optional and means "reassign to this agent", so it is absent
  // on the ordinary edit -- it cannot be used to decide whose cache went
  // stale. Only the row itself knows that. content/keywords come along for the
  // staleness check below, for the same reason: the parameters alone cannot say
  // whether the embedded text changed. One read serves three readers: the
  // staleness check, the version snapshot (it needs the id, card 27ab6a18) and
  // the MEMVERSION930 stamp below (it needs updated_at). getMemoryById alone
  // does not carry updated_at, and without it the stamp would silently fall
  // back to `now` (PR #1357 merge with #1661).
  const before = db.prepare('SELECT id, agent_id, category, content, keywords, updated_at FROM memories WHERE id = ?').get(id) as
    (MemoryRow & { updated_at: number | null }) | undefined
  // MEMIRASNYOM915: attributed write-trace. updated_at is set explicitly here
  // (which keeps the memories_touch trigger from firing); updated_by is the
  // caller's self-reported identity, or explicit NULL -- never the previous
  // author left in place.
  //
  // MEMVERSION930: the stamp must DIFFER from the stored one, not merely be set.
  // memories_touch fires when `new.updated_at IS old.updated_at`, so a second
  // edit of the same row within the same second used to fire it; its nested
  // UPDATE re-ran memories_au, whose FTS 'delete' then targeted an index entry
  // that was not there yet, and SQLite aborted the write with "database disk
  // image is malformed". Two agents editing one shared row back to back hit
  // exactly this. Keeping the stamp strictly increasing (at most a second
  // ahead of the clock under a burst) keeps the trigger out of it.
  const stamp = Math.max(now, (before?.updated_at ?? 0) + 1)
  const sets: string[] = ['content = ?', 'accessed_at = ?', 'updated_at = ?', 'updated_by = ?']
  const params: unknown[] = [content, now, stamp, updatedBy ?? null]
  // The stored embedding was generated from the OLD text, so an edit silently
  // leaves the vector describing text that is no longer there. Nothing in the
  // schema records that mismatch (there is no embedding_generated_at column),
  // and neither search path errors: FTS and the LIKE fallback read `content`
  // live and stay correct, while hybridSearch keeps fusing the stale vector's
  // ranking in. Dropping it to NULL hands the row back to backfillEmbeddings,
  // which processes exactly `WHERE embedding IS NULL` and is therefore
  // idempotent and resumable. Deliberately NOT regenerating synchronously here:
  // that would put an Ollama call in the path of a DB write. The asynchronous
  // re-embed after the write (REEMBEDONUPDATE1117, below) fills it in.
  //
  // The trigger is the embedded TEXT changing, which is content AND keywords:
  // both saveAgentMemory and backfillEmbeddings embed `content + ' ' + keywords`,
  // so a keywords-only edit leaves exactly the same stale vector.
  //
  // Compare against the stored values rather than testing for the parameter's
  // presence -- `content` is required and every caller passes it (the PUT route
  // resends the unchanged body on a category-only edit), so presence alone says
  // nothing about a change.
  const keywordsChanged = keywords !== undefined && (before?.keywords ?? null) !== keywords
  const embeddedTextChanged = !!before && (before.content !== content || keywordsChanged)
  if (embeddedTextChanged) {
    sets.push('embedding = NULL')
    sets.push('embedding_model = NULL')
  }
  if (category) { sets.push('category = ?'); params.push(category) }
  if (agentId) { sets.push('agent_id = ?'); params.push(agentId) }
  if (keywords !== undefined) { sets.push('keywords = ?'); params.push(keywords) }
  params.push(id)
  // The pre-image and the overwrite are ONE transaction: a snapshot that
  // survives a failed write would offer a restore to a state that never ended,
  // and a write without its snapshot is the unrecoverable case this closes.
  const changed = db.transaction(() => {
    if (before) snapshotMemoryVersion(before, 'update', now)
    return db.prepare(`UPDATE memories SET ${sets.join(', ')} WHERE id = ?`).run(...params).changes > 0
  })()
  if (changed) {
    if (before?.category === 'shared' || category === 'shared') {
      // A shared row is listed for every agent, so evicting one owner is not
      // enough. Same blunt call the DELETE route makes, for the same reason.
      clearMemoryCache()
    } else {
      if (before?.agent_id) memoryCacheInvalidate(before.agent_id)
      if (agentId && agentId !== before?.agent_id) memoryCacheInvalidate(agentId)
    }
    // REEMBEDONUPDATE1117: re-embed the new text right away, fire-and-forget,
    // the same way saveAgentMemory does. Without this the row stayed NULL until
    // the next backfill (the nightly Dream Engine round), so for up to a day
    // the vector half of hybrid search could not see a freshly edited memory.
    // It stays off the write path: scheduleEmbedding never blocks, a backend
    // outage just leaves the NULL for backfill as before, and its UPDATE is
    // guarded by `content = ? AND keywords IS ?`, so a slow reply for text
    // that has been edited again in the meantime is discarded, not stored.
    if (embeddedTextChanged) {
      scheduleEmbedding(id, content, keywords !== undefined ? keywords : (before?.keywords ?? undefined))
    }
  }
  return changed
}

// --- Daily logs ---

/**
 * The install's calendar day (APP_TZ) as YYYY-MM-DD, for `at` (unix seconds) or
 * now. en-CA formats that way.
 */
export function dailyLogToday(at?: number): string {
  // Budapest calendar day, not UTC -- otherwise an entry written 00:00-02:00
  // local time lands on the previous day and the "ma" recall query misses it.
  const when = at === undefined ? new Date() : new Date(at * 1000)
  return when.toLocaleDateString('en-CA', { timeZone: APP_TZ })
}

/**
 * Validate a backfill date. Returns the date, or an error string.
 *
 * Rejecting is the point. The route used to take only `content` and
 * always stamped today, so a caller passing `date` for a past day got
 * `{"ok":true}` and an entry filed under the wrong day -- and every later
 * "is the log missing?" check still reported that day as empty. The content was
 * there; the measurement looked elsewhere. A silent fallback to today would
 * reproduce exactly that, so an unusable date is a 400, never a default.
 */
export function validateDailyLogDate(date: string): { date: string } | { error: string } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: 'date must be YYYY-MM-DD' }
  // Catches 2026-02-31 and friends: Date normalises them to another day, so a
  // round-trip that changes the string means the date never existed.
  const parsed = new Date(`${date}T00:00:00Z`)
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    return { error: `not a real date: ${date}` }
  }
  if (date > dailyLogToday()) return { error: `date is in the future: ${date}` }
  return { date }
}

// Tier of the searchable copy of a log entry: cold, so the hot list (the
// "what is in flight right now" list) does not fill up with diary lines that
// would read as open tasks.
const DAILY_LOG_MIRROR_CATEGORY = 'cold'

/**
 * Text and keywords of the memories row that mirrors one daily-log entry:
 * `[Napló ÉÉÉÉ-HH-NN ÓÓ:PP] <text>`. The date is the log row's own date; the
 * clock time is the entry's created_at in the install zone.
 *
 * With `backfilled` (an entry the caller filed under an earlier day than the
 * one it is written on) the label is `[Napló ÉÉÉÉ-HH-NN] <text>`, without a
 * clock time: the write time belongs to another day, and next to the filed day
 * it would claim a time the entry was never written at. It is an explicit flag,
 * not derived from date vs created_at, because older rows can differ there for
 * other reasons (a UTC-era date, a write across midnight) and their mirrors
 * carry the clock time.
 */
export function dailyLogMirrorText(
  date: string, createdAt: number, text: string, opts: { backfilled?: boolean } = {},
): { content: string; keywords: string } {
  const keywords = `napi-naplo, ${date}`
  if (opts.backfilled === true) return { content: `[Napló ${date}] ${text}`, keywords }
  return { content: `[Napló ${date} ${dailyLogClock(createdAt)}] ${text}`, keywords }
}

/** `HH:MM` of `at` (unix seconds) in the install zone. */
function dailyLogClock(at: number): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: APP_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(at * 1000))
  const get = (t: string) => parts.find(p => p.type === t)?.value ?? '00'
  return `${get('hour')}:${get('minute')}`
}

/**
 * Appends a daily-log entry. With `mirror: true` the same transaction also
 * inserts the searchable memories row and the link row, so the log entry is
 * findable by the memory search the moment this returns (FTS comes from the
 * memories_ai trigger; the embedding follows asynchronously). Any DB error
 * rolls BOTH rows back and throws. Content-filter decisions are the caller's:
 * a refused entry is simply appended with `mirror: false`. With `date` the
 * entry is filed under that day (validated by the caller with
 * validateDailyLogDate) instead of today. Returns the day it filed under.
 *
 * The mirror row's created_at is the write time, also for a backfilled entry,
 * so the memory search date filter (a created_at range) finds a backfilled
 * entry under the day it was written; the label and the keyword carry the
 * filed day.
 *
 * The heading of an entry for today gets the save time (marveen#3838,
 * stampDailyLogHeading); a backfilled entry keeps its own text, because the
 * write time belongs to another day.
 */
export function appendDailyLog(
  agentId: string,
  text: string,
  opts: { mirror?: boolean; date?: string } = {},
): { id: number; memoryId: number | null; date: string } {
  const now = Math.floor(Date.now() / 1000)
  // Today is taken from the same `now` as created_at, so an entry written at
  // midnight cannot be filed under one day and stamped on the next.
  const day = opts.date ?? dailyLogToday(now)
  const backfilled = day !== dailyLogToday(now)
  const content = backfilled ? text : stampDailyLogHeading(text, dailyLogClock(now))
  const mirror = opts.mirror === true ? dailyLogMirrorText(day, now, content, { backfilled }) : null
  const result = db.transaction((): { id: number; memoryId: number | null } => {
    const info = db.prepare('INSERT INTO daily_logs (agent_id, date, content, created_at) VALUES (?, ?, ?, ?)').run(agentId, day, content, now)
    const id = Number(info.lastInsertRowid)
    if (!mirror) return { id, memoryId: null }
    const memoryId = insertMemoryRow(agentId, mirror.content, DAILY_LOG_MIRROR_CATEGORY, mirror.keywords, true, 'episodic', now)
    db.prepare('INSERT INTO daily_log_memory (daily_log_id, memory_id, created_at) VALUES (?, ?, ?)').run(id, memoryId, now)
    return { id, memoryId }
  })()
  if (mirror && result.memoryId !== null) {
    memoryCacheInvalidate(agentId)
    scheduleEmbedding(result.memoryId, mirror.content, mirror.keywords)
  }
  return { ...result, date: day }
}

export interface DailyLogBackfillResult {
  /** daily_logs rows in the table */
  total: number
  /** rows that already had a mirror (link row present) */
  already: number
  /** mirrors written (apply) */
  created: number
  /** mirrors a --apply run would write (dry run) */
  wouldCreate: number
  /** log rows whose mirror memory already exists unlinked (fleet import): link row only */
  relinked: number
  /** relinks a --apply run would do (dry run) */
  wouldRelink: number
  /** refused by the content filter or empty: no mirror, log row untouched */
  skipped: number
  /** rows whose mirror insert threw (the others are unaffected) */
  failed: number
}

// Looks for a memory that already IS the mirror of this log row but has no link
// row: a fleet import brings daily_logs and the `[Napló ...]` memories without
// daily_log_memory. Same agent, exact mirror content, same created_at; memories
// in `taken` (claimed by an earlier identical row in this run) are skipped.
function findUnlinkedMirror(
  handle: Database.Database,
  row: { agent_id: string; date: string; content: string; created_at: number },
  taken: Set<number>,
  linkTable: boolean,
): number | null {
  // Either label form: a mirror written by the route for a backfilled entry
  // has no clock time (see dailyLogMirrorText), every other one has.
  const clocked = dailyLogMirrorText(row.date, row.created_at, row.content).content
  const bare = dailyLogMirrorText(row.date, row.created_at, row.content, { backfilled: true }).content
  const cands = handle.prepare(
    `SELECT id FROM memories WHERE agent_id = ? AND content IN (?, ?) AND created_at = ?${linkTable
      ? ' AND NOT EXISTS (SELECT 1 FROM daily_log_memory k WHERE k.memory_id = memories.id)'
      : ''} ORDER BY id`
  ).all(row.agent_id, clocked, bare, row.created_at) as { id: number }[]
  const hit = cands.find(c => !taken.has(c.id))
  return hit ? hit.id : null
}

/**
 * Mirrors every daily_logs row that has no link yet, with its own created_at.
 * Idempotent: the link table is the "done" marker, so a second run finds
 * nothing to do. A row whose mirror memory already exists without a link (fleet
 * import) is only re-linked, never mirrored twice. Dry run unless `apply`. Embeddings are left to the existing
 * backfill (the CLI process exits before an async embed could land).
 */
export function backfillDailyLogMemories(opts: { apply: boolean; reject?: (content: string) => boolean }): DailyLogBackfillResult {
  const total = (db.prepare('SELECT COUNT(*) AS n FROM daily_logs').get() as { n: number }).n
  const pending = db.prepare(
    `SELECT l.id, l.agent_id, l.date, l.content, l.created_at FROM daily_logs l
      LEFT JOIN daily_log_memory k ON k.daily_log_id = l.id
      WHERE k.daily_log_id IS NULL ORDER BY l.id`
  ).all() as { id: number; agent_id: string; date: string; content: string; created_at: number }[]
  const result: DailyLogBackfillResult = { total, already: total - pending.length, created: 0, wouldCreate: 0, relinked: 0, wouldRelink: 0, skipped: 0, failed: 0 }
  const link = db.prepare('INSERT INTO daily_log_memory (daily_log_id, memory_id, created_at) VALUES (?, ?, ?)')
  const taken = new Set<number>()
  for (const row of pending) {
    if (!row.content.trim() || opts.reject?.(row.content)) { result.skipped++; continue }
    const existing = findUnlinkedMirror(db, row, taken, true)
    if (existing !== null) {
      taken.add(existing)
      if (!opts.apply) { result.wouldRelink++; continue }
      try {
        link.run(row.id, existing, Math.floor(Date.now() / 1000))
        result.relinked++
      } catch (err) {
        result.failed++
        logger.warn({ err: (err as Error)?.message, dailyLogId: row.id }, 'daily-log backfill: relink failed')
      }
      continue
    }
    if (!opts.apply) { result.wouldCreate++; continue }
    try {
      const m = dailyLogMirrorText(row.date, row.created_at, row.content)
      db.transaction(() => {
        const memoryId = insertMemoryRow(row.agent_id, m.content, DAILY_LOG_MIRROR_CATEGORY, m.keywords, true, 'episodic', row.created_at)
        link.run(row.id, memoryId, Math.floor(Date.now() / 1000))
      })()
      result.created++
    } catch (err) {
      result.failed++
      logger.warn({ err: (err as Error)?.message, dailyLogId: row.id }, 'daily-log backfill: mirror insert failed')
    }
  }
  if (result.created > 0) clearMemoryCache()
  return result
}

/**
 * Dry run of the backfill against a handle the CALLER opened read-only, with
 * no migration: it must not write anything, not even the empty link table.
 * A database that never ran the mirror migration has no daily_log_memory
 * table; then every log row counts as pending and `linkTableMissing` says
 * that `--apply` would create the table first. A database without even a
 * daily_logs table reports zero rows.
 */
export function dryRunDailyLogBackfill(
  handle: Database.Database,
  opts: { reject?: (content: string) => boolean } = {},
): DailyLogBackfillResult & { linkTableMissing: boolean } {
  const has = (name: string) =>
    handle.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined
  const linkTableMissing = !has('daily_log_memory')
  if (!has('daily_logs')) {
    return { total: 0, already: 0, created: 0, wouldCreate: 0, relinked: 0, wouldRelink: 0, skipped: 0, failed: 0, linkTableMissing }
  }
  const total = (handle.prepare('SELECT COUNT(*) AS n FROM daily_logs').get() as { n: number }).n
  const pending = (linkTableMissing
    ? handle.prepare('SELECT id, agent_id, date, content, created_at FROM daily_logs ORDER BY id')
    : handle.prepare(
        `SELECT l.id, l.agent_id, l.date, l.content, l.created_at FROM daily_logs l
          LEFT JOIN daily_log_memory k ON k.daily_log_id = l.id
          WHERE k.daily_log_id IS NULL ORDER BY l.id`
      )).all() as { id: number; agent_id: string; date: string; content: string; created_at: number }[]
  const result = { total, already: total - pending.length, created: 0, wouldCreate: 0, relinked: 0, wouldRelink: 0, skipped: 0, failed: 0, linkTableMissing }
  const canRelink = has('memories')
  const taken = new Set<number>()
  for (const row of pending) {
    if (!row.content.trim() || opts.reject?.(row.content)) { result.skipped++; continue }
    const existing = canRelink ? findUnlinkedMirror(handle, row, taken, !linkTableMissing) : null
    if (existing !== null) { taken.add(existing); result.wouldRelink++ }
    else result.wouldCreate++
  }
  return result
}

export function getDailyLog(agentId: string, date: string): { id: number; content: string; created_at: number }[] {
  return db.prepare('SELECT id, content, created_at FROM daily_logs WHERE agent_id = ? AND date = ? ORDER BY created_at ASC').all(agentId, date) as { id: number; content: string; created_at: number }[]
}

export function getDailyLogDates(agentId: string, limit: number = 14): string[] {
  return (db.prepare('SELECT DISTINCT date FROM daily_logs WHERE agent_id = ? ORDER BY date DESC LIMIT ?').all(agentId, limit) as { date: string }[]).map(r => r.date)
}

// --- Session Recall ---

export interface RecallResult {
  logs: { id: number; agent_id: string; date: string; content: string; created_at: number }[]
  memories: Memory[]
  dateRange: { from: string; to: string }
}

// Escapes a user query for `LIKE ? ESCAPE '\\'`: without it `%` and `_` in the
// query are wildcards, so a search for q=% or q=_ matches every row.
export function escapeLike(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
}

// SQL fragments: the memory row is NOT the mirror of a daily-log entry. The
// mirror is already in `logs`, so recall leaves it out of `memories` and every
// entry shows once (card f90928e3).
const NOT_MIRROR = 'NOT EXISTS (SELECT 1 FROM daily_log_memory dlm WHERE dlm.memory_id = id)'
const NOT_MIRROR_M = 'NOT EXISTS (SELECT 1 FROM daily_log_memory dlm WHERE dlm.memory_id = m.id)'

export function recallByDateRange(from: string, to: string, agentId?: string): RecallResult {
  const logSql = agentId
    ? 'SELECT id, agent_id, date, content, created_at FROM daily_logs WHERE date >= ? AND date <= ? AND agent_id = ? ORDER BY date ASC, created_at ASC'
    : 'SELECT id, agent_id, date, content, created_at FROM daily_logs WHERE date >= ? AND date <= ? ORDER BY date ASC, created_at ASC'
  const logParams = agentId ? [from, to, agentId] : [from, to]
  const logs = db.prepare(logSql).all(...logParams) as RecallResult['logs']

  const fromTs = toBudapestTs(from, false)
  const toTs = toBudapestTs(to, true)
  const memSql = agentId
    ? `SELECT * FROM memories WHERE created_at >= ? AND created_at <= ? AND (agent_id = ? OR category = 'shared') AND retracted_at IS NULL AND ${NOT_MIRROR} ORDER BY created_at ASC`
    : `SELECT * FROM memories WHERE created_at >= ? AND created_at <= ? AND retracted_at IS NULL AND ${NOT_MIRROR} ORDER BY created_at ASC`
  const memParams = agentId ? [fromTs, toTs, agentId] : [fromTs, toTs]
  const memories = db.prepare(memSql).all(...memParams) as Memory[]

  return { logs, memories, dateRange: { from, to } }
}

export function recallSearch(query: string, agentId?: string, limit = 50): RecallResult {
  let memories: Memory[] = []
  const escaped = escapeLike(query)
  if (buildFtsMatchExpression(query)) {
    try {
      // Was ORDER BY created_at DESC (pure recency, relevance ignored); now the
      // same λ-blend as the other search paths, so a strongly matching older
      // memory can still surface above barely-matching fresh noise.
      const sql = agentId
        ? `SELECT m.*, f.rank AS rank FROM memories m JOIN memories_fts f ON m.id = f.rowid WHERE f.memories_fts MATCH ? AND (m.agent_id = ? OR m.category = 'shared') AND m.retracted_at IS NULL AND ${NOT_MIRROR_M} ORDER BY rank LIMIT ?`
        : `SELECT m.*, f.rank AS rank FROM memories m JOIN memories_fts f ON m.id = f.rowid WHERE f.memories_fts MATCH ? AND m.retracted_at IS NULL AND ${NOT_MIRROR_M} ORDER BY rank LIMIT ?`
      const { rows } = ftsWithOrFallback(query, (terms) =>
        agentId
          ? db.prepare(sql).all(terms, agentId, limit * RECENCY_OVERSAMPLE) as (Memory & { rank: number })[]
          : db.prepare(sql).all(terms, limit * RECENCY_OVERSAMPLE) as (Memory & { rank: number })[]
      )
      memories = withoutRank(reRankByRecency(rows, limit)) as Memory[]
    } catch {
      const sql = agentId
        ? `SELECT * FROM memories WHERE (agent_id = ? OR category = 'shared') AND retracted_at IS NULL AND (content LIKE ? ESCAPE '\\' OR keywords LIKE ? ESCAPE '\\') AND ${NOT_MIRROR} ORDER BY created_at DESC LIMIT ?`
        : `SELECT * FROM memories WHERE retracted_at IS NULL AND (content LIKE ? ESCAPE '\\' OR keywords LIKE ? ESCAPE '\\') AND ${NOT_MIRROR} ORDER BY created_at DESC LIMIT ?`
      const pat = `%${escaped}%`
      memories = agentId
        ? db.prepare(sql).all(agentId, pat, pat, limit) as Memory[]
        : db.prepare(sql).all(pat, pat, limit) as Memory[]
    }
  }

  const logSql = agentId
    ? "SELECT id, agent_id, date, content, created_at FROM daily_logs WHERE content LIKE ? ESCAPE '\\' AND agent_id = ? ORDER BY date DESC, created_at DESC LIMIT ?"
    : "SELECT id, agent_id, date, content, created_at FROM daily_logs WHERE content LIKE ? ESCAPE '\\' ORDER BY date DESC, created_at DESC LIMIT ?"
  const logPat = `%${escaped}%`
  const logs = agentId
    ? db.prepare(logSql).all(logPat, agentId, limit) as RecallResult['logs']
    : db.prepare(logSql).all(logPat, limit) as RecallResult['logs']

  const dates = logs.map(l => l.date)
  const from = dates.length ? dates[dates.length - 1] : ''
  const to = dates.length ? dates[0] : ''

  return { logs, memories, dateRange: { from, to } }
}

// --- Background tasks ---

export interface BackgroundTask {
  id: string
  agent_id: string
  prompt: string
  status: 'running' | 'done' | 'failed' | 'timeout'
  tmux_session: string | null
  started_at: number
  finished_at: number | null
  output: string | null
}

export function createBackgroundTaskAtomic(id: string, agentId: string, prompt: string, tmuxSession: string, maxConcurrent: number): BackgroundTask | null {
  const now = Math.floor(Date.now() / 1000)
  const result = db.transaction(() => {
    const running = (db.prepare("SELECT COUNT(*) as c FROM background_tasks WHERE agent_id = ? AND status = 'running'").get(agentId) as { c: number }).c
    if (running >= maxConcurrent) return null
    db.prepare('INSERT INTO background_tasks (id, agent_id, prompt, status, tmux_session, started_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, agentId, prompt, 'running', tmuxSession, now)
    return { id, agent_id: agentId, prompt, status: 'running' as const, tmux_session: tmuxSession, started_at: now, finished_at: null, output: null }
  })()
  return result
}

export function getRunningBackgroundTasks(): BackgroundTask[] {
  return db.prepare("SELECT * FROM background_tasks WHERE status = 'running'").all() as BackgroundTask[]
}

export function finishBackgroundTask(id: string, status: 'done' | 'failed' | 'timeout', output: string | null): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare('UPDATE background_tasks SET status = ?, finished_at = ?, output = ? WHERE id = ?')
    .run(status, now, output, id)
}

export function getBackgroundTasks(agentId?: string, includeFinished = false): BackgroundTask[] {
  if (agentId) {
    const sql = includeFinished
      ? 'SELECT * FROM background_tasks WHERE agent_id = ? ORDER BY started_at DESC LIMIT 50'
      : "SELECT * FROM background_tasks WHERE agent_id = ? AND status = 'running' ORDER BY started_at DESC"
    return db.prepare(sql).all(agentId) as BackgroundTask[]
  }
  const sql = includeFinished
    ? 'SELECT * FROM background_tasks ORDER BY started_at DESC LIMIT 50'
    : "SELECT * FROM background_tasks WHERE status = 'running' ORDER BY started_at DESC"
  return db.prepare(sql).all() as BackgroundTask[]
}

export function getBackgroundTask(id: string): BackgroundTask | undefined {
  return db.prepare('SELECT * FROM background_tasks WHERE id = ?').get(id) as BackgroundTask | undefined
}

export function countRunningBackgroundTasks(agentId: string): number {
  return (db.prepare("SELECT COUNT(*) as c FROM background_tasks WHERE agent_id = ? AND status = 'running'").get(agentId) as { c: number }).c
}

export function markOrphanedTasksFailed(): number {
  const now = Math.floor(Date.now() / 1000)
  const info = db.prepare("UPDATE background_tasks SET status = 'failed', finished_at = ?, output = '(orphaned on restart)' WHERE status = 'running'")
    .run(now)
  return info.changes
}

// --- Ütemezett feladatok ---

export interface ScheduledTask {
  id: string
  chat_id: string
  prompt: string
  schedule: string
  next_run: number
  last_run: number | null
  last_result: string | null
  status: 'active' | 'paused'
  created_at: number
}

export function createTask(
  id: string,
  chatId: string,
  prompt: string,
  schedule: string,
  nextRun: number
): void {
  db.prepare(
    'INSERT INTO scheduled_tasks (id, chat_id, prompt, schedule, next_run, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(id, chatId, prompt, schedule, nextRun, Math.floor(Date.now() / 1000))
}

export function getDueTasks(): ScheduledTask[] {
  const now = Math.floor(Date.now() / 1000)
  return db
    .prepare("SELECT * FROM scheduled_tasks WHERE status = 'active' AND next_run <= ?")
    .all(now) as ScheduledTask[]
}

export function updateTaskAfterRun(id: string, nextRun: number, result: string): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'UPDATE scheduled_tasks SET last_run = ?, next_run = ?, last_result = ? WHERE id = ?'
  ).run(now, nextRun, result, id)
}

export function listTasks(): ScheduledTask[] {
  return db
    .prepare('SELECT * FROM scheduled_tasks ORDER BY created_at DESC')
    .all() as ScheduledTask[]
}

export function deleteTask(id: string): boolean {
  return db.prepare('DELETE FROM scheduled_tasks WHERE id = ?').run(id).changes > 0
}

export function pauseTask(id: string): boolean {
  return (
    db.prepare("UPDATE scheduled_tasks SET status = 'paused' WHERE id = ?").run(id).changes > 0
  )
}

export function resumeTask(id: string): boolean {
  return (
    db.prepare("UPDATE scheduled_tasks SET status = 'active' WHERE id = ?").run(id).changes > 0
  )
}

export function getTask(id: string): ScheduledTask | undefined {
  return db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(id) as
    | ScheduledTask
    | undefined
}

export function updateTask(id: string, prompt: string, schedule: string, nextRun: number): boolean {
  return db.prepare('UPDATE scheduled_tasks SET prompt = ?, schedule = ?, next_run = ? WHERE id = ?').run(prompt, schedule, nextRun, id).changes > 0
}

// --- Kanban ---

export interface KanbanCard {
  id: string
  // Stable running number derived from the SQLite rowid (insertion order, never
  // reused) -- a human-friendly "#N" shown next to the 8-char hex id.
  seq?: number
  title: string
  description: string | null
  // Numbered, short steps the tester has to walk through (card 8fe51afd). Kept
  // apart from `description` because the two answer different questions: the
  // description is what the task IS, this is how to check it is done. Written
  // into comments before, where the current version was unfindable.
  test_steps: string | null
  // What the closing agent says it checked (test run, PR link, file read back,
  // measured number). Set only by a move to done that carries it; never by PUT.
  done_evidence?: string | null
  status: 'planned' | 'in_progress' | 'waiting' | 'testing' | 'done'
  assignee: string | null
  priority: 'low' | 'normal' | 'high' | 'urgent'
  project: string | null
  parent_id: string | null
  due_date: number | null
  start_date?: number | null
  sort_order: number
  created_at: number
  updated_at: number
  // Unix seconds of the card's last STATUS CHANGE (from kanban_card_events),
  // falling back to created_at when it has never moved. Use this for ageing and
  // stuck detection; updated_at is reset by comments and edits.
  last_status_at?: number
  archived_at: number | null
  // Set the first time the card is moved to in_progress and the assigned agent
  // is woken (kanban -> agent dispatch). NULL = never dispatched; the once-only
  // guard so re-dragging a card does not re-prompt the agent.
  dispatched_at: number | null
  // Row version, moved by a trigger on every change to a writable field. A PUT
  // that sends back the version it read is refused (409) if the card changed
  // since, instead of overwriting the change (writeKanbanCard).
  version: number
  // Seconds this card has spent SITTING IN in_progress, summed over every stay
  // there (kanban_card_events), plus the open stay up to now when it is in
  // progress right now. This is wall-clock time in the column, NOT hours of
  // work: nobody clocks in and out, so a card left in the column overnight
  // counts the night. undefined = the card has no event rows at all (it
  // predates the event table, or it has never moved), which is different from
  // 0 and must stay distinguishable -- 0 would claim a measurement we do not
  // have. Every reader must carry the distinction into what it renders.
  active_seconds?: number
  // Claim lock. Written ONLY by claimKanbanCard /
  // releaseKanbanCardClaim (and cleared by the release triggers in ensureKanbanClaimSchema); a claim whose
  // claim_expires_at <= now is expired and counts as no claim. Optional in the
  // type because rows built by hand in tests and older call sites omit them.
  claimed_by?: string | null
  claimed_at?: number | null
  claim_expires_at?: number | null
  // Why a waiting card waits (set with the move to waiting or PUT /wait, cleared
  // when the card leaves waiting). wait_until is unix seconds, kind 'date' only.
  wait_kind?: 'owner' | 'external' | 'card' | 'date' | null
  wait_note?: string | null
  wait_until?: number | null
}

// A card as referenced FROM another card (blocker links). Deliberately narrow:
// the detail panel needs a name and a state to render a link, never the whole row.
export interface KanbanCardRef {
  id: string
  seq?: number
  title: string
  status: KanbanCard['status']
  archived_at: number | null
}

export interface KanbanComment {
  id: number
  card_id: string
  author: string
  content: string
  created_at: number
  // 1 = written by a bulk/machine tool; never a work-trace (KANBANSTUCKURES916)
  automated?: number
}

// A PURE READ, deliberately: the archive sweep that used to run here moved to
// sweepArchivedKanbanCards() above (measured on our install: reading the board archived cards
// as a side effect of reading it).
//
// `includeArchived` exists because this function used to hard-code the filter with
// no way for a caller to ask otherwise, while being named `list`. /api/kanban therefore
// answered "all cards" with a narrowed set, and an audit reading it saw no error -- only
// a missing row, which is the failure mode that hides longest. Default stays false so
// the board keeps its current behaviour; only a caller that asks gets the wider set.
/**
 * Archive `done` cards older than KANBAN_ARCHIVE_DONE_DAYS. Returns how many it archived.
 *
 * This used to run inside listKanbanCards(), which made READING the board WRITE to it: an
 * audit changed the set it was about to report. It is now a scheduled job
 * (src/web/kanban-archive-runner.ts) and the read path no longer touches archived_at.
 */
export function sweepArchivedKanbanCards(): number {
  const archiveDays = Number(getEffectiveSettingValue('KANBAN_ARCHIVE_DONE_DAYS'))
  const archiveCutoff = Math.floor(Date.now() / 1000) - archiveDays * 86400
  const now = Math.floor(Date.now() / 1000)
  // KANBANARCHIVEACTOR1122: one field row per swept card, actor KANBAN_SWEEP_ACTOR, so a card that left
  // the board on its own is told apart from one an agent or a person archived.
  return db.transaction(() => {
    const ids = (db.prepare(
      "SELECT id FROM kanban_cards WHERE status = 'done' AND archived_at IS NULL AND updated_at < ?"
    ).all(archiveCutoff) as { id: string }[]).map(r => r.id)
    const update = db.prepare('UPDATE kanban_cards SET archived_at = ? WHERE id = ? AND archived_at IS NULL')
    let n = 0
    for (const id of ids) {
      if (update.run(now, id).changes > 0) {
        recordArchivedAtChange(id, null, now, KANBAN_SWEEP_ACTOR, now)
        n++
      }
    }
    return n
  })()
}

/** The actor of the done-card sweep's archive rows (KANBANARCHIVEACTOR1122). */
export const KANBAN_SWEEP_ACTOR = 'system:auto-archive'

// last_status_at: when the card LAST CHANGED COLUMN, not when its row was
// last touched. These are not the same thing, and the difference is a real
// blind spot: addKanbanComment() sets updated_at, so a card that has not
// moved in weeks looks fresh the moment anyone comments on it. The main agent
// comments more than anyone, so ageing measured on updated_at is mostly
// measuring the watcher, not the work. Falls back to created_at for cards
// that have never moved (no event rows), which is the honest age for those.
export function listKanbanCards(
  opts: { includeArchived?: boolean; agent?: string; statuses?: readonly string[]; ids?: readonly string[] } = {},
): KanbanCard[] {
  // A szures SZERVER-oldalon tortenik, mert a hivo nem tudja ellenorizni, hogy megtortent-e.
  // A defektus, amit ez javit: az `agent=` parametert a vegpont NEMAN eldobta, tehat egy
  // ugynok a TELJES tablat kapta vissza sajatjakent (mert eset: 139 idegen lapot "sajatnak"
  // latott, es egy elo tulajdonosi SOS-rol kezdett kerdezni).
  const feltetelek: string[] = []
  const ertekek: unknown[] = []
  if (!opts.includeArchived) feltetelek.push('c.archived_at IS NULL')
  // COLLATE NOCASE: configured names are capitalised (BOT_NAME=Marveen) while stored
  // assignees are typically lowercase (`marveen`); an exact match found neither spelling.
  if (opts.agent) { feltetelek.push('c.assignee = ? COLLATE NOCASE'); ertekek.push(opts.agent) }
  // Card 12b0f698: the status and id filters run in SQL, so a narrow read never builds the
  // whole board. An empty list is a caller's "match nothing", never "no filter".
  if (opts.statuses) {
    feltetelek.push(opts.statuses.length ? `c.status IN (${opts.statuses.map(() => '?').join(', ')})` : '0')
    ertekek.push(...opts.statuses)
  }
  if (opts.ids) {
    feltetelek.push(opts.ids.length ? `c.id IN (${opts.ids.map(() => '?').join(', ')})` : '0')
    ertekek.push(...opts.ids)
  }
  const where = feltetelek.length ? `WHERE ${feltetelek.join(' AND ')} ` : ''
  const cards = db
    .prepare(`SELECT c.rowid AS seq, c.*,
                     COALESCE((SELECT MAX(e.created_at) FROM kanban_card_events e
                               WHERE e.card_id = c.id), c.created_at) AS last_status_at
              FROM kanban_cards c ${where}ORDER BY c.sort_order ASC`)
    .all(...ertekek) as KanbanCard[]
  // In-progress dwell time per card (see sumInProgressSeconds below).
  const active = sumInProgressSeconds(cards.map((c) => c.id))
  for (const c of cards) {
    const v = active.get(c.id)
    if (v !== undefined) c.active_seconds = v
  }
  return cards
}

// Whether any card -- archived included -- is assigned to `name`, case-insensitively.
// The kanban `agent=` filter accepts such a name even when it is not a configured agent:
// external contributors get cards too, and they must be filterable.
export function kanbanAssigneeExists(name: string): boolean {
  return db.prepare('SELECT 1 FROM kanban_cards WHERE assignee = ? COLLATE NOCASE LIMIT 1').get(name) !== undefined
}

// How long each card has stood in in_progress, summed over every separate stay.
//
// Read off kanban_card_events, which records from_status -> to_status per move.
// A stay opens on any event whose to_status is 'in_progress' and closes on the
// next event for that card; a card sitting in the column right now has an open
// stay that runs to `now`. The aggregation runs in SQL, not in a JS walk over
// the table: a window LEAD over (PARTITION BY card_id ORDER BY created_at, id)
// hands each event the created_at of its card's next event, and a GROUP BY
// card_id sums the clamped differences -- no event row is materialised here.
//
// WHAT THIS NUMBER IS NOT. It is wall-clock time in the column, not time worked.
// An agent that picks a card up at 09:00 and hands it back at 17:00 having spent
// twenty minutes on it scores eight hours here. We have no per-card clock-in, so
// this is the honest upper bound and nothing better is available today; every
// place that shows it says so.
//
// Cards with no event rows return NO entry rather than 0. The event table starts
// mid-history, so "never moved, or moved before we logged moves" and "moved, and
// spent zero time in progress" are genuinely different, and collapsing them into
// 0 would dress an absent measurement up as a measured zero.
export function sumInProgressSeconds(cardIds: string[]): Map<string, number> {
  const out = new Map<string, number>()
  if (cardIds.length === 0) return out
  const now = Math.floor(Date.now() / 1000)
  // The walk as one statement. The requested ids travel as ONE bound JSON array
  // (json_each), not one `?` per id, so a board read for a thousand cards cannot
  // run into SQLite's variable limit; idx_kanban_events_card serves the card_id
  // lookup. Prepared per call, like every other query here: tests re-init the
  // database per case, and a statement cached at module level would be bound to
  // a handle that is already closed.
  const rows = db
    .prepare(
      `WITH ev AS (
         SELECT card_id, to_status, created_at,
                LEAD(created_at) OVER w AS next_at
         FROM kanban_card_events
         WHERE card_id IN (SELECT value FROM json_each(?))
         WINDOW w AS (PARTITION BY card_id ORDER BY created_at ASC, id ASC)
       )
       SELECT card_id,
              SUM(CASE WHEN to_status = 'in_progress'
                       -- A NULL next_at means the stay is still open at the end
                       -- of the card's event list: the card is in the column
                       -- right now, so it is charged up to the present moment.
                       -- MAX(0, ...) clamps the length: LEAD walks this same
                       -- ordering, so a closed stay always has next_at >=
                       -- created_at and cannot go negative. The only negative
                       -- case is the open tail above, when the clock stepped
                       -- back after the last event (now < created_at): it owes
                       -- zero, never a negative stay.
                       THEN MAX(0, COALESCE(next_at, ?) - created_at)
                       -- 0 rather than a dropped row, so a card seen in the
                       -- event table keeps its entry even when it never entered
                       -- in_progress: a measured zero, unlike a card with no
                       -- rows at all (which the GROUP BY simply omits).
                       ELSE 0 END) AS secs
       FROM ev
       GROUP BY card_id`
    )
    .all(JSON.stringify(cardIds), now) as { card_id: string; secs: number }[]
  for (const r of rows) out.set(r.card_id, r.secs)
  return out
}

export function getKanbanCard(id: string): KanbanCard | undefined {
  return db.prepare('SELECT rowid AS seq, * FROM kanban_cards WHERE id = ?').get(id) as KanbanCard | undefined
}

// A szülő-kártya updated_at-je a SZÁLRÓL szól, nem csak magáról a kártyáról.
//
// WHY. The stuck-card detector selects `status='in_progress' AND updated_at < last_audit_at`.
// A parent's updated_at used to move only when the parent row itself was written, so a thread
// whose work happens on its subcards looked frozen: three consecutive audits (2026-08-14 08:00,
// 08-14 16:00, 08-15 08:00) flagged the same card while the work was visibly moving underneath it.
// The damage is not the noise but the numbing: once "artefact" is the standing answer for a card,
// a REAL stall on that card reads as an artefact too.
//
// WHAT THIS CHANGES ABOUT THE DATA. After this, a parent's updated_at means "something happened on
// this THREAD", not "this card was written". Every reader of that column inherits the new meaning;
// the ones that existed when this landed are listed in the card (68763e8f) and in
// correlateWithKanban(), which had to be taught the difference (that function is gone since DBSIZE1111: the
// token rows' card now comes from kanban_card_events at read time, not from updated_at).
//
// WHAT IS DELIBERATELY NOT HERE, AND HOW FAR THAT HOLDS. Archive, unarchive and delete do NOT
// bubble up: those tidy a thread rather than advance it, and a parent that looks "active" because
// a subcard was filed away is the same false signal in a new costume. Left out on purpose, not
// forgotten -- but only for the three dedicated functions (archiveKanbanCard, unarchiveKanbanCard,
// deleteKanbanCard), which is what the test asserts.
//
// It does NOT hold at the HTTP boundary. PUT /api/kanban/:id hands the raw JSON body to
// updateKanbanCard() with no field whitelist (routes/kanban.ts), so an `archived_at` arriving that
// way travels the bubbling path like any other field -- and this is live, not theoretical:
// web/app.js sends whole `{...card}` objects on the assignee and parent edits, so editing an
// already-archived card stamps its parent today. The fix belongs to the endpoint rather than here
// (card 531c6500, field whitelist on the write routes); when it lands, this second half goes.
const ANCESTOR_DEPTH_LIMIT = 16

// Stamps `now` on every ancestor starting at `parentId`, walking upward.
//
// NOT a `while (parent)` loop: the visited set and depth cap below are defense-in-depth for
// any path that writes parent_id directly (a script, a migration, a hand-edited database),
// bypassing parentWouldCycle (below) the way addCardBlocker's callers cannot bypass
// blockerWouldCycle. Through the public API (PUT /api/kanban/:id) a cycle is refused before
// the write happens; this loop only has to survive one that got in some other way, not
// silently accept it -- both branches below are loud, because either one means the parent_id
// data is broken and something else needs fixing.
function touchAncestorChain(parentId: string | null | undefined, now: number, startedAt: string): void {
  if (!parentId) return // root card: the common case, and it costs nothing
  const readParent = db.prepare('SELECT parent_id FROM kanban_cards WHERE id = ?')
  const stamp = db.prepare('UPDATE kanban_cards SET updated_at = ? WHERE id = ?')
  const seen = new Set<string>([startedAt])
  let current: string | null = parentId
  let depth = 0
  while (current) {
    if (seen.has(current)) {
      console.warn(`[kanban] parent_id cycle at ${current} (from ${startedAt}) -- ancestor stamping stopped`)
      return
    }
    if (++depth > ANCESTOR_DEPTH_LIMIT) {
      console.warn(`[kanban] parent chain deeper than ${ANCESTOR_DEPTH_LIMIT} from ${startedAt} -- ancestor stamping stopped`)
      return
    }
    seen.add(current)
    stamp.run(now, current)
    current = (readParent.get(current) as { parent_id: string | null } | undefined)?.parent_id ?? null
  }
}

// Mirrors blockerWouldCycle (above) for kanban_cards.parent_id, and closes the gap its own
// comment used to describe: touchAncestorChain defends a write path that a cycle has ALREADY
// entered, but nothing refused the write that created it -- A -> B -> A was constructible
// through PUT /api/kanban/:id with no error, silently reproducing the touchAncestorChain
// warning on every subsequent write to either card instead of being rejected once, at the
// moment the re-parent was proposed.
//
// Walks upward from the PROPOSED parent using the existing (pre-write) chain, the same
// direction touchAncestorChain walks: if cardId is reachable that way, cardId is already an
// ancestor of parentId, so pointing cardId at parentId would close the loop. The seen-set and
// depth cap mirror touchAncestorChain's, for the same reason -- a pre-existing cycle in the
// data (from some other write path) must not hang this walk either; encountering one refuses
// the new write rather than extending a chain that is already broken.
export function parentWouldCycle(cardId: string, parentId: string): boolean {
  if (cardId === parentId) return true
  const readParent = db.prepare('SELECT parent_id FROM kanban_cards WHERE id = ?')
  const seen = new Set<string>()
  let current: string | null = parentId
  let depth = 0
  while (current) {
    if (current === cardId) return true
    if (seen.has(current) || ++depth > ANCESTOR_DEPTH_LIMIT) return true
    seen.add(current)
    current = (readParent.get(current) as { parent_id: string | null } | undefined)?.parent_id ?? null
  }
  return false
}

// start_date and due_date are INTEGER unix seconds and every reader does
// `* 1000`, but SQLite is dynamically typed: a caller that sent "2026-09-12"
// (the natural shape when an agent writes a date) stored a STRING, which read
// back as NaN -- "Invalid Date" on the card and a card missing from the
// timeline. Coerced once, on the way in, instead of at every read site.
//
// Exactly three shapes are accepted, everything else becomes null:
//   1. epoch SECONDS, as a number or as digits in a string (also a decimal
//      shape, "1790000000.0", which the INTEGER column would store as the same
//      value -- kanban-field-events test), floored, below MAX_CARD_EPOCH_SECONDS
//      so a millisecond timestamp is refused instead of stored as a date tens
//      of thousands of years ahead;
//   2. a bare "YYYY-MM-DD", as UTC midnight -- the same instant the dashboard's
//      own <input type="date"> handler produces (`new Date(value)`). Local
//      midnight would be off by one in the edit modal (which reads the value
//      back with toISOString) for any timezone east of UTC, and saving the
//      modal would then move the date a day earlier;
//   3. a full ISO timestamp with an explicit offset ("Z" or "+02:00"), so the
//      instant does not depend on the server's timezone.
// No `Date.parse` fallback: V8's legacy formats read "12.09.2026" and
// "12/09/2026" month-first, "2026.09.12" as local midnight, "-5" and "Sep 12"
// as dates in 2001 -- a wrong date stored silently is worse than null. A day
// that does not exist on the calendar ("2026-02-30", which V8 rolls over to
// 2 March) is null too.
export const MAX_CARD_EPOCH_SECONDS = 1e11 // year 5138; any ms timestamp after 1973 is above it

const CARD_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const CARD_ISO_OFFSET_RE =
  /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/

function isCalendarDay(y: string, m: string, d: string): boolean {
  const dt = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)))
  return dt.getUTCFullYear() === Number(y) && dt.getUTCMonth() === Number(m) - 1 && dt.getUTCDate() === Number(d)
}

function epochSecondsOrNull(n: number): number | null {
  if (!Number.isFinite(n) || n < 0 || n >= MAX_CARD_EPOCH_SECONDS) return null
  return Math.floor(n)
}

export function normaliseCardDate(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null
  if (typeof v === 'number') return epochSecondsOrNull(v)
  if (typeof v !== 'string') return null
  const trimmed = v.trim()
  if (/^\d+(\.\d+)?$/.test(trimmed)) return epochSecondsOrNull(Number(trimmed))
  const m = CARD_DATE_RE.exec(trimmed) ?? CARD_ISO_OFFSET_RE.exec(trimmed)
  if (!m || !isCalendarDay(m[1], m[2], m[3])) return null
  const ms = Date.parse(trimmed)
  return Number.isNaN(ms) ? null : epochSecondsOrNull(ms / 1000)
}

// The fields createKanbanCard actually reads off its argument. Deliberately a
// SUBSET of KANBAN_WRITABLE_FIELDS (the PUT/update set), not the same list:
// creation computes its own `sort_order` (see below) and never accepts
// `archived_at` (a new card is never pre-archived), so a caller that POSTs
// either is silently ignored no matter what the row ends up looking like.
// Exported so the HTTP boundary (POST /api/kanban) can build its "known
// field" warn-set from what this function actually writes instead of
// borrowing PUT's set and silently under-warning on these two (Szotasz's
// review on #1501: `POST {title, archived_at: 12345, sort_order: 99}`
// returned 200, stored `archived_at=null` and `sort_order=0`, logged nothing).
export const KANBAN_CREATE_FIELDS = [
  'title', 'description', 'test_steps', 'status', 'assignee', 'priority', 'project', 'parent_id', 'due_date',
  'start_date',
] as const

export function createKanbanCard(card: {
  id: string
  title: string
  description?: string
  test_steps?: string
  status?: KanbanCard['status']
  assignee?: string
  priority?: KanbanCard['priority']
  project?: string
  parent_id?: string
  due_date?: number | string | null
  start_date?: number | string | null
}): void {
  const now = Math.floor(Date.now() / 1000)
  const status = card.status ?? 'planned'
  const maxRow = db.prepare(
    'SELECT MAX(sort_order) as m FROM kanban_cards WHERE status = ? AND archived_at IS NULL'
  ).get(status) as { m: number | null }
  const sortOrder = (maxRow?.m ?? -1) + 1

  db.prepare(
    `INSERT INTO kanban_cards (id, title, description, test_steps, status, assignee, priority, project, parent_id, due_date, start_date, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    card.id, card.title, card.description ?? null, card.test_steps ?? null, status,
    card.assignee ?? null, card.priority ?? 'normal',
    card.project ?? null, card.parent_id ?? null, normaliseCardDate(card.due_date), normaliseCardDate(card.start_date), sortOrder, now, now
  )
  // A card BORN in a status other than 'planned' gets its opening event row
  // here, because nothing else will ever write one for it: kanban_card_events
  // is only appended on a MOVE, so a card created straight into in_progress had
  // no history at all and its time-in-progress read "not measured" forever.
  // from_status is NULL, which is the honest value -- the card came into being
  // here, it did not move from somewhere.
  if (status !== 'planned') {
    db.prepare(
      'INSERT INTO kanban_card_events (card_id, from_status, to_status, actor, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(card.id, null, status, card.assignee ?? null, now)
  }
  // Filing a new subcard is work on the thread.
  touchAncestorChain(card.parent_id, now, card.id)
}

// A status change made through here is audited exactly like one made through
// moveKanbanCard. Until this, only the dashboard's drag-and-drop (the /move
// route) recorded kanban_card_events, while the PUT route -- the one every
// agent and every script uses -- wrote none. Measured 2026-08-29: 8 events in
// the whole table, the newest 6 weeks old, so "when did this card become
// in_progress" was unanswerable for essentially every card on the board.
// The columns updateKanbanCard actually writes. Exported so the HTTP boundary
// (PUT /api/kanban/:id) can validate a body against exactly this set instead of
// duplicating the list -- a field that is not here is silently dropped by the
// spread below, which is the #1023 data-loss bug when the caller believed it
// was writing one (e.g. `description_append`).
export const KANBAN_WRITABLE_FIELDS = [
  'title', 'description', 'test_steps', 'status', 'assignee', 'priority', 'project',
  'parent_id', 'due_date', 'start_date', 'sort_order', 'archived_at',
] as const

// The columns whose changes updateKanbanCard records in kanban_card_field_events
// (card f6fba9ec). An audit asking "when did the deadline move, and who moved
// it" could not be answered: kanban_card_events holds status transitions only,
// and updated_at moves on any write. Status keeps its own table.
// KANBANARCHIVEACTOR1122: archived_at joins the set, so an archive or unarchive through a PUT is a row too, with
// the actor, like the dedicated archive / unarchive functions and the done-card sweep below (#3036 review note 2:
// "an archive leaves no trace of who did it").
export const KANBAN_AUDITED_FIELDS = ['due_date', 'assignee', 'priority', 'archived_at'] as const

// dispatched_at guards ONE in_progress spell (one activation -> one wake-up
// message), it is not a permanent tombstone. The rule every status path shares
// -- moveKanbanCard, updateKanbanCard and scripts/kartya-es-ertesites.py (whose
// test mirrors this function): a write that leaves the card anywhere but
// in_progress clears it, whatever the previous status was, so the next pull to
// in_progress wakes the assignee again and a row already stuck this way heals.
// Only clearing is shared: the wake-up itself (fireKanbanDispatch) stays on the
// /move route, so a PUT or the script never sends one.
export function kanbanWriteClearsDispatch(nextStatus: string | null | undefined): boolean {
  return nextStatus !== 'in_progress'
}

export type KanbanCardWriteResult =
  | { ok: true; version: number }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'stale'; current_version: number }

// A wait reason only describes the current waiting spell: a real transition out
// of the waiting column clears it (and the owner label it put on), a reorder
// inside the column or a write that leaves status alone keeps it. Both status
// paths (moveKanbanCard and the whole-card updateKanbanCard) go through these
// two helpers, so neither can forget half of the clear.
function kanbanLeavesWaiting(prev: string | null | undefined, next: string | null | undefined): boolean {
  return prev === 'waiting' && next != null && next !== 'waiting'
}

function clearKanbanWaitReasonOnLeave(id: string, prevWaitKind: string | null | undefined): void {
  db.prepare('UPDATE kanban_cards SET wait_kind=NULL, wait_note=NULL, wait_until=NULL WHERE id=?').run(id)
  if (prevWaitKind === 'owner') {
    const ownerLabel = findKanbanOwnerWaitLabel()
    if (ownerLabel) removeLabelFromCard(id, ownerLabel.id)
  }
}

// The boolean form for callers that make no claim about what they read: true when
// the card exists (written or a no-op), false when it does not.
export function updateKanbanCard(
  id: string,
  fields: Partial<Omit<KanbanCard, 'id' | 'created_at' | 'version'>>,
  actor?: string,
): boolean {
  return writeKanbanCard(id, fields, actor).ok
}

// `expectedVersion` is the version the caller based its body on. A client that
// GETs a card, sits on it and PUTs the whole object back would otherwise overwrite
// whatever changed meanwhile: by then the stale values are its own request body,
// and nothing here can tell them from a deliberate edit. With the version it is
// told it lost ('stale' -> 409 at the route) and nothing is written. Without it
// (null/undefined) the write is last-writer-wins, as before.
//
// For such a caller the check is also in the UPDATE itself (`version = ?`), not
// only in the comparison below: another process writing the table between that
// read and this write would otherwise slip through. A caller without a version
// gets the unconditional write it always got.
export function writeKanbanCard(
  id: string,
  fields: Partial<Omit<KanbanCard, 'id' | 'created_at' | 'version'>>,
  actor?: string,
  expectedVersion?: number | null,
): KanbanCardWriteResult {
  const card = getKanbanCard(id)
  if (!card) return { ok: false, reason: 'not_found' }
  // Before the no-op check on purpose: a caller holding an old copy is told so even
  // when its body happens to change nothing, rather than reading the ok as "my copy
  // is current".
  if (expectedVersion != null && expectedVersion !== card.version) {
    return { ok: false, reason: 'stale', current_version: card.version }
  }
  const now = Math.floor(Date.now() / 1000)
  // Coerce only what the CALLER sent, never the merged record: normalising a
  // legacy value already in the row would make an unrelated PUT look like a
  // real change and stamp updated_at.
  const incoming = { ...fields }
  for (const k of ['due_date', 'start_date'] as const) {
    if (!(k in incoming)) continue
    const date = normaliseCardDate(incoming[k])
    // An unreadable legacy date echoed back unchanged is no edit: normalising it
    // would clear the stored value (KANBANDUEINVALID1227).
    if (date === null && incoming[k] === card[k]) delete incoming[k]
    else incoming[k] = date
  }
  const f = { ...card, ...incoming, updated_at: now }
  // #1023: bump updated_at ONLY when a writable column actually changes. The
  // UPDATE below always matches the row, so a no-op PUT (an unknown field, or a
  // known field echoed back unchanged) used to stamp updated_at=now and report
  // success -- destroying the exact "this card is stale, go look" signal the
  // failed write should have preserved. A no-op is not a failure: return true
  // (the card exists) but touch nothing.
  const realChange = KANBAN_WRITABLE_FIELDS.some((k) => f[k] !== card[k])
  if (!realChange) return { ok: true, version: card.version }
  // Bound twice as two anonymous parameters: a numbered `?N` would alias the N-th
  // parameter of the whole statement, not this clause.
  const guard = expectedVersion ?? null
  // ONE TRANSACTION for the card write and every row it owes (card f6fba9ec,
  // a review finding): the UPDATE, the ancestor stamps, the status event and the
  // field events either all happen or none does. Before, a row insert that
  // threw (an actor SQLite cannot bind: a PUT with actor true answered 500)
  // left the card changed with no row saying who changed it.
  return db.transaction((): KanbanCardWriteResult => {
    const changed = db.prepare(
      `UPDATE kanban_cards SET title=?, description=?, test_steps=?, status=?, assignee=?, priority=?, project=?, parent_id=?, due_date=?, start_date=?, sort_order=?, updated_at=?, archived_at=?
       WHERE id=? AND (? IS NULL OR version=?)`
    ).run(f.title, f.description, f.test_steps, f.status, f.assignee, f.priority, f.project, f.parent_id, f.due_date, f.start_date ?? null, f.sort_order, f.updated_at, f.archived_at, id, guard, guard).changes > 0
    if (!changed) {
      // Gone, or (only with a version) moved on between the read above and this write.
      const current = getKanbanCard(id)
      return current ? { ok: false, reason: 'stale', current_version: current.version } : { ok: false, reason: 'not_found' }
    }
    // Same dispatched_at rule as moveKanbanCard (kanbanWriteClearsDispatch). Before,
    // a card the PUT took out of in_progress kept its stamp, and the next /move to
    // in_progress woke nobody. The PUT only clears: it never dispatches.
    if (changed && kanbanWriteClearsDispatch(f.status)) {
      db.prepare('UPDATE kanban_cards SET dispatched_at=NULL WHERE id=?').run(id)
    }
    // Same rule as moveKanbanCard: the whole-card PUT changes status too, and a
    // card it takes out of waiting must not keep the old reason or the owner label.
    if (changed && kanbanLeavesWaiting(card.status, f.status)) clearKanbanWaitReasonOnLeave(id, card.wait_kind)
    if (changed) {
      touchAncestorChain(f.parent_id, now, id)
      // Re-parenting is activity on BOTH threads: the old one lost a card, the new one gained it.
      // Stamping only the new parent would leave the old one looking frozen -- the very bug this
      // function is fixing, just rarer and therefore harder to notice.
      if (card.parent_id && card.parent_id !== f.parent_id) touchAncestorChain(card.parent_id, now, id)
    }
    // Only a REAL transition is an event: a PUT that edits the title or the
    // assignee and echoes the unchanged status back must not log one, or the
    // history fills with noise that hides the transitions worth reading.
    //
    // TWO INDEPENDENT CONDITIONS, not one: the ancestor stamp is owed on ANY change
    // (a retitled subcard is still activity on the thread), the event only on a real
    // status transition. Folding them together would silence one of the two.
    if (changed && f.status !== card.status) {
      db.prepare(
        'INSERT INTO kanban_card_events (card_id, from_status, to_status, actor, created_at) VALUES (?, ?, ?, ?, ?)'
      ).run(id, card.status, f.status, actor ?? null, now)
    }
    // Field changes, same rule: only a REAL change is a row. Compared against the
    // row as STORED after the write, as text, so a value echoed back in another
    // shape that the column stores the same way (a due date sent as the string
    // "1790000000" for a stored 1790000000) is not a change.
    const stored = getKanbanCard(id)
    if (stored) {
      const insertField = db.prepare(
        'INSERT INTO kanban_card_field_events (card_id, field, old_value, new_value, actor, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      for (const field of KANBAN_AUDITED_FIELDS) {
        const before = card[field] == null ? null : String(card[field])
        const after = stored[field] == null ? null : String(stored[field])
        if (before !== after) insertField.run(id, field, before, after, actor ?? null, now)
      }
    }
    // Read back, not card.version + 1: the trigger may move it more than once in
    // one write (the title gate's own UPDATE re-fires it), and the caller chains
    // its next write on the value actually stored.
    return { ok: true, version: stored?.version ?? card.version + 1 }
  })()
}

export function getChildCards(parentId: string): KanbanCard[] {
  return db.prepare('SELECT * FROM kanban_cards WHERE parent_id = ? AND archived_at IS NULL ORDER BY sort_order ASC').all(parentId) as KanbanCard[]
}

// The statuses the kanban_cards CHECK constraint accepts. Exported so the HTTP
// boundary can validate a caller-supplied status (e.g. the /move route's
// `expected_status`) against exactly this set.
export const KANBAN_STATUSES: readonly KanbanCard['status'][] = [
  'planned', 'in_progress', 'testing', 'waiting', 'done',
]

export interface MoveKanbanCardOptions {
  // Compare-and-set guard. When given, the move only happens if the card's
  // current status equals this value; otherwise nothing is written and the
  // call returns false. Without it the move is unconditional (last writer
  // wins), exactly as before.
  expectedStatus?: KanbanCard['status']
  // Stored in done_evidence with the move, in the same statement. Only
  // honoured when the move goes to done; a move elsewhere leaves it alone.
  evidence?: string
  // New sort_order values for other cards of the TARGET column, written with
  // the move: a drop between two cards with the same sort_order has no value
  // to take until they move apart. Only the place changes, so updated_at stays
  // (the neighbours were not worked on); a card that has left the column since
  // is skipped.
  shifts?: readonly { id: string; sort_order: number }[]
}

export function moveKanbanCard(
  id: string,
  status: KanbanCard['status'],
  sortOrder: number,
  actor?: string,
  opts?: MoveKanbanCardOptions,
): boolean {
  const now = Math.floor(Date.now() / 1000)
  // Read the previous status first so we only record an audit event on a real
  // status transition (not a pure sort_order reorder within the same column).
  // parent_id comes along in the same read: the ancestor chain has to be stamped too, and this
  // path (drag / status change) is the most common subcard event there is -- an subcard moved to
  // done. Leaving it out would make the false alarm rarer instead of gone.
  const row = db.prepare('SELECT status, parent_id, wait_kind FROM kanban_cards WHERE id=?').get(id) as
    { status: string; parent_id: string | null; wait_kind: string | null } | undefined
  const prev = row?.status
  // dispatched_at: nothing used to clear it, so a card pulled to in_progress and
  // put BACK burned its dispatch forever: the board showed it alive while the
  // next pull woke nobody. The clear follows kanbanWriteClearsDispatch, the rule
  // the whole-card PUT and the card script share (it also heals a row already
  // stuck this way, since the clear does not depend on the previous status).
  //
  // With opts.expectedStatus the status check is part of the SAME statement
  // (WHERE id=? AND status=?), so check and write cannot be split by another
  // writer. A false return then means "missing card" OR "status mismatch"; the
  // caller tells them apart with a follow-up read (see the /move route).
  //
  const leavesWaiting = kanbanLeavesWaiting(prev, status)
  // ONE TRANSACTION for the move and the row it owes, as in updateKanbanCard (card f6fba9ec, X16): the UPDATE, the
  // ancestor stamps and the status event either all happen or none does, so a row insert that throws cannot leave a
  // card moved with no row saying who moved it.
  const expected = opts?.expectedStatus
  const evidence = status === 'done' && typeof opts?.evidence === 'string' && opts.evidence.trim() !== ''
    ? opts.evidence.trim()
    : undefined
  const baseSet = kanbanWriteClearsDispatch(status)
    ? 'SET status=?, sort_order=?, updated_at=?, dispatched_at=NULL'
    : 'SET status=?, sort_order=?, updated_at=?'
  const setClause = evidence !== undefined ? `${baseSet}, done_evidence=?` : baseSet
  const setArgs: (string | number)[] = evidence !== undefined ? [status, sortOrder, now, evidence] : [status, sortOrder, now]
  return db.transaction((): boolean => {
    const changed = (expected === undefined
      ? db.prepare(`UPDATE kanban_cards ${setClause} WHERE id=?`).run(...setArgs, id)
      : db.prepare(`UPDATE kanban_cards ${setClause} WHERE id=? AND status=?`).run(...setArgs, id, expected)
    ).changes > 0
    if (changed && opts?.shifts?.length) {
      const shift = db.prepare('UPDATE kanban_cards SET sort_order=? WHERE id=? AND status=? AND archived_at IS NULL')
      for (const s of opts.shifts) shift.run(s.sort_order, s.id, status)
    }
    if (changed && leavesWaiting) clearKanbanWaitReasonOnLeave(id, row?.wait_kind)
    if (changed) touchAncestorChain(row?.parent_id, now, id)
    // With the guard, a successful UPDATE proves the status WAS `expected` at
    // the write, which is a stronger fact than the read above.
    const from = expected ?? prev
    if (changed && from !== undefined && from !== status) {
      db.prepare(
        'INSERT INTO kanban_card_events (card_id, from_status, to_status, actor, created_at) VALUES (?, ?, ?, ?, ?)'
      ).run(id, from, status, actor ?? null, now)
    }
    return changed
  })()
}

// Stamp the once-only kanban -> agent dispatch guard. Returns false if the
// card id does not exist.
export function markKanbanCardDispatched(id: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  return db.prepare('UPDATE kanban_cards SET dispatched_at=? WHERE id=?').run(now, id).changes > 0
}

// KANBANARCHIVEACTOR1122: an archive, an unarchive and the done-card sweep each write one
// kanban_card_field_events row (field 'archived_at', old and new value as text, the actor), in the same
// transaction as the update. Before this the row only got a timestamp: who took a card off the board was
// not recorded anywhere (#3036 review note 2). Same table and shape as the PUT's field rows, so the
// /field-events route and every reader of it see archive history with no change on their side.
function recordArchivedAtChange(id: string, before: number | null, after: number | null, actor: string | null, now: number): void {
  const b = before == null ? null : String(before)
  const a = after == null ? null : String(after)
  if (b === a) return
  db.prepare(
    'INSERT INTO kanban_card_field_events (card_id, field, old_value, new_value, actor, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(id, 'archived_at', b, a, actor, now)
}

export function archiveKanbanCard(id: string, actor?: string | null): boolean {
  const now = Math.floor(Date.now() / 1000)
  return db.transaction(() => {
    const row = db.prepare('SELECT archived_at FROM kanban_cards WHERE id=?').get(id) as { archived_at: number | null } | undefined
    if (!row) return false
    const ok = db.prepare('UPDATE kanban_cards SET archived_at=?, updated_at=? WHERE id=?').run(now, now, id).changes > 0
    if (ok) recordArchivedAtChange(id, row.archived_at, now, actor ?? null, now)
    return ok
  })()
}

export function unarchiveKanbanCard(id: string, actor?: string | null): boolean {
  const now = Math.floor(Date.now() / 1000)
  return db.transaction(() => {
    const row = db.prepare('SELECT archived_at FROM kanban_cards WHERE id=?').get(id) as { archived_at: number | null } | undefined
    if (!row) return false
    const ok = db.prepare('UPDATE kanban_cards SET archived_at=NULL, updated_at=? WHERE id=? AND archived_at IS NOT NULL').run(now, id).changes > 0
    if (ok) recordArchivedAtChange(id, row.archived_at, null, actor ?? null, now)
    return ok
  })()
}

export interface ArchivedKanbanCard {
  id: string
  title: string
  status: string
  project: string | null
  priority: string
  assignee: string | null
  archived_at: number
  updated_at: number
}

export function listArchivedKanbanCards(opts: {
  q?: string
  project?: string
  label?: string
  from?: number
  to?: number
  limit: number
}): ArchivedKanbanCard[] {
  const { q, project, label, from, to, limit } = opts
  let sql = `
    SELECT DISTINCT kc.id, kc.title, kc.status, kc.project, kc.priority, kc.assignee, kc.archived_at, kc.updated_at
    FROM kanban_cards kc
  `
  const params: unknown[] = []
  if (label) {
    sql += `
      JOIN kanban_card_labels kcl ON kcl.card_id = kc.id
      JOIN labels l ON l.id = kcl.label_id AND l.name = ?
    `
    params.push(label)
  }
  sql += ' WHERE kc.archived_at IS NOT NULL'
  if (project) { sql += ' AND kc.project = ?'; params.push(project) }
  if (from)    { sql += ' AND kc.archived_at >= ?'; params.push(from) }
  if (to)      { sql += ' AND kc.archived_at <= ?'; params.push(to) }
  if (q) {
    sql += ' AND (kc.title LIKE ? OR kc.project LIKE ? OR kc.assignee LIKE ?)'
    const like = `%${q}%`
    params.push(like, like, like)
  }
  sql += ' ORDER BY kc.archived_at DESC LIMIT ?'
  params.push(limit)
  return db.prepare(sql).all(...params) as ArchivedKanbanCard[]
}

/** Projects with at least one live card, plus the pinned ones even when empty. */
export function listKanbanProjects(): string[] {
  const rows = db.prepare(`
    SELECT project FROM kanban_cards WHERE project IS NOT NULL AND project != '' AND archived_at IS NULL
    UNION
    SELECT project FROM kanban_projects WHERE pinned = 1
    ORDER BY project
  `).all() as Array<{ project: string }>
  return rows.map(r => r.project)
}

export interface KanbanProjectSummary {
  project: string
  /** Human-written 1-2 sentence description; null when no one has set one yet. */
  description: string | null
  descriptionUpdatedAt: number | null
  /** A pinned project is listed even with no live card (cardTotal 0). */
  pinned: boolean
  cardTotal: number
  cardDone: number
  /** MAX(updated_at) across the project's non-archived cards. */
  lastActivityAt: number | null
  /** Distinct assignees on cards currently in_progress/testing; falls back to
   *  every assignee who has ever touched the project when nothing is in
   *  flight right now, so the summary is never blank between active pushes. */
  activeAssignees: string[]
}

/**
 * One summary row per project that has at least one non-archived card, plus
 * one per pinned project. Everything except the description and the pin is
 * computed live from kanban_cards -- never stored -- so it can never drift
 * from the board itself. Fully-archived projects (e.g. a wrapped-up
 * initiative where every card was archived) intentionally do not appear here
 * unless pinned: this mirrors listKanbanProjects(), and keeps the overview to
 * "what has live work, or was explicitly kept", not a full project registry.
 */
export function listKanbanProjectSummaries(): KanbanProjectSummary[] {
  const rows = db.prepare(`
    SELECT
      kc.project AS project,
      COUNT(*) AS cardTotal,
      SUM(CASE WHEN kc.status = 'done' THEN 1 ELSE 0 END) AS cardDone,
      MAX(kc.updated_at) AS lastActivityAt,
      kp.description AS description,
      kp.description_updated_at AS descriptionUpdatedAt,
      COALESCE(kp.pinned, 0) AS pinned
    FROM kanban_cards kc
    LEFT JOIN kanban_projects kp ON kp.project = kc.project
    WHERE kc.archived_at IS NULL AND kc.project IS NOT NULL AND kc.project != ''
    GROUP BY kc.project
    UNION ALL
    SELECT kp.project, 0, 0, NULL, kp.description, kp.description_updated_at, 1
    FROM kanban_projects kp
    WHERE kp.pinned = 1
      AND NOT EXISTS (SELECT 1 FROM kanban_cards kc WHERE kc.project = kp.project AND kc.archived_at IS NULL)
    ORDER BY project
  `).all() as Array<{
    project: string; cardTotal: number; cardDone: number; lastActivityAt: number | null
    description: string | null; descriptionUpdatedAt: number | null; pinned: number
  }>

  // Active assignees are a second, per-project query rather than a
  // GROUP_CONCAT in the query above: the "in-flight, else ever-touched"
  // fallback needs two different WHERE filters, which GROUP_CONCAT cannot
  // express in one pass without a much less readable CASE-inside-aggregate.
  // Both statements are prepared once, outside the loop, and reused per row.
  const activeStmt = db.prepare(
    `SELECT DISTINCT assignee FROM kanban_cards
     WHERE project = ? AND archived_at IS NULL AND assignee IS NOT NULL
       AND status IN ('in_progress', 'testing')`
  )
  const everStmt = db.prepare(
    `SELECT DISTINCT assignee FROM kanban_cards
     WHERE project = ? AND archived_at IS NULL AND assignee IS NOT NULL`
  )

  return rows.map((r) => {
    let assignees = (activeStmt.all(r.project) as Array<{ assignee: string }>).map((a) => a.assignee)
    if (assignees.length === 0) {
      assignees = (everStmt.all(r.project) as Array<{ assignee: string }>).map((a) => a.assignee)
    }
    return {
      project: r.project,
      description: r.description ?? null,
      descriptionUpdatedAt: r.descriptionUpdatedAt ?? null,
      pinned: r.pinned === 1,
      cardTotal: r.cardTotal,
      cardDone: r.cardDone,
      lastActivityAt: r.lastActivityAt,
      activeAssignees: assignees,
    }
  })
}

/**
 * Upsert a project's human-written description. A no-op write (submitted text
 * identical to what is already stored) does NOT bump description_updated_at
 * or updated_at -- so re-saving the same text does not make the project card
 * look freshly edited. Returns whether the stored value actually changed.
 */
export function upsertKanbanProjectDescription(project: string, description: string): { changed: boolean } {
  const trimmed = description.trim()
  const existing = db.prepare('SELECT description FROM kanban_projects WHERE project = ?').get(project) as
    | { description: string | null }
    | undefined
  if (!existing && trimmed === '') {
    // Nothing stored, nothing meaningful to store -- do not create a blank row.
    return { changed: false }
  }
  if (existing && (existing.description ?? '') === trimmed) {
    return { changed: false }
  }
  const now = Math.floor(Date.now() / 1000)
  db.prepare(`
    INSERT INTO kanban_projects (project, description, description_updated_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(project) DO UPDATE SET
      description = excluded.description,
      description_updated_at = excluded.description_updated_at,
      updated_at = excluded.updated_at
  `).run(project, trimmed, now, now, now)
  return { changed: true }
}

/**
 * Pin or unpin a project. Leaves the description and its timestamp alone.
 * Returns whether the stored value actually changed.
 */
export function setKanbanProjectPinned(project: string, pinned: boolean): { changed: boolean } {
  const existing = db.prepare('SELECT pinned FROM kanban_projects WHERE project = ?').get(project) as
    | { pinned: number }
    | undefined
  if ((existing?.pinned === 1) === pinned) return { changed: false }
  const now = Math.floor(Date.now() / 1000)
  db.prepare(`
    INSERT INTO kanban_projects (project, pinned, created_at, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(project) DO UPDATE SET pinned = excluded.pinned, updated_at = excluded.updated_at
  `).run(project, pinned ? 1 : 0, now, now)
  return { changed: true }
}

export function deleteKanbanCard(id: string): boolean {
  // Wrapped in a transaction to ensure atomicity: all mutations succeed
  // together or none of them do. Steps in FK-safe order:
  //   1. Delete comments that reference this card (FK: kanban_comments.card_id).
  //   2. Delete this card's label associations (FK: kanban_card_labels.card_id)
  //      -- the labels themselves stay in the registry, only the link goes.
  //   3. Null-out child cards that reference this card as their parent
  //      (FK: kanban_cards.parent_id). Setting parent_id = NULL keeps the
  //      children alive as root-level cards rather than leaving them with a
  //      dangling reference. FK enforcement is currently OFF by default
  //      (better-sqlite3 default), but the dangling parent_id is still a
  //      data bug -- orphaned children do not appear under any parent and
  //      are invisible in hierarchy views.
  //   4. Delete the card itself.
  return db.transaction((cardId: string) => {
    db.prepare('DELETE FROM kanban_comments WHERE card_id = ?').run(cardId)
    db.prepare('DELETE FROM kanban_card_labels WHERE card_id = ?').run(cardId)
    // Both directions: the card's own blockers AND the links where it blocks
    // someone else. Dropping only the first would leave another card marked
    // "blocked by" a card that no longer exists -- a block nobody can clear.
    db.prepare('DELETE FROM kanban_card_blockers WHERE card_id = ? OR blocker_id = ?').run(cardId, cardId)
    db.prepare('UPDATE kanban_cards SET parent_id = NULL WHERE parent_id = ?').run(cardId)
    return db.prepare('DELETE FROM kanban_cards WHERE id = ?').run(cardId).changes > 0
  })(id) as boolean
}

export function getKanbanComments(cardId: string): KanbanComment[] {
  return db.prepare('SELECT * FROM kanban_comments WHERE card_id = ? ORDER BY created_at ASC').all(cardId) as KanbanComment[]
}

export interface KanbanCardEvent {
  id: number
  card_id: string
  from_status: string | null
  to_status: string
  actor: string | null
  created_at: number
}

export function getKanbanCardEvents(cardId: string): KanbanCardEvent[] {
  return db.prepare('SELECT * FROM kanban_card_events WHERE card_id = ? ORDER BY created_at ASC, id ASC').all(cardId) as KanbanCardEvent[]
}

export interface KanbanCardFieldEvent {
  id: number
  card_id: string
  field: (typeof KANBAN_AUDITED_FIELDS)[number]
  old_value: string | null
  new_value: string | null
  actor: string | null
  created_at: number
}

export function getKanbanCardFieldEvents(cardId: string): KanbanCardFieldEvent[] {
  return db.prepare('SELECT * FROM kanban_card_field_events WHERE card_id = ? ORDER BY created_at ASC, id ASC').all(cardId) as KanbanCardFieldEvent[]
}

// Lookup a kanban card's `seq` (its sqlite rowid) by the 8-char hex id stored
// in `kanban_cards.id`. Used by the kanban-ref normalizer to rewrite hex
// references to the human-facing `#<seq>` form. Returns null when the prefix
// matches zero rows OR more than one row (ambiguous → leave the message
// untouched rather than guess). Case-insensitive: breakdown subtask ids are
// uppercased while createKanbanCard ids stay lowercase.
export function getKanbanSeqByIdPrefix(prefix: string): number | null {
  const rows = db.prepare(
    'SELECT rowid AS seq FROM kanban_cards WHERE id = ? COLLATE NOCASE LIMIT 2'
  ).all(prefix) as { seq: number }[]
  if (rows.length !== 1) return null
  return rows[0].seq
}

// Find an active (non-archived) kanban card by exact title match, or
// undefined when none exists.
export function findActiveKanbanCardByTitle(title: string): KanbanCard | undefined {
  return db.prepare(
    'SELECT rowid AS seq, * FROM kanban_cards WHERE title = ? AND archived_at IS NULL LIMIT 1'
  ).get(title) as KanbanCard | undefined
}

// Move the first active kanban card whose title equals `taskName` to the
// 'waiting' status, appending it at the end of the waiting column.
// Returns the card id when a match was found and updated, null otherwise.
// Used by the scheduled-task fire-timeout watchdog when alerting about a
// potentially stuck task.
export function markScheduledTaskKanbanWaiting(taskName: string): string | null {
  const card = findActiveKanbanCardByTitle(taskName)
  if (!card) return null
  const maxResult = db.prepare(
    "SELECT MAX(sort_order) as m FROM kanban_cards WHERE status = 'waiting' AND archived_at IS NULL"
  ).get() as { m: number | null }
  const sortOrder = (maxResult.m ?? 0) + 100
  moveKanbanCard(card.id, 'waiting', sortOrder, 'scheduler')
  return card.id
}

export function addKanbanComment(cardId: string, author: string, content: string, opts: { automated?: boolean } = {}): KanbanComment {
  const now = Math.floor(Date.now() / 1000)
  const automated = opts.automated ? 1 : 0
  const info = db.prepare(
    'INSERT INTO kanban_comments (card_id, author, content, created_at, automated) VALUES (?, ?, ?, ?, ?)'
  ).run(cardId, author, content, now, automated)
  db.prepare('UPDATE kanban_cards SET updated_at = ? WHERE id = ?').run(now, cardId)
  const parentId = (db.prepare('SELECT parent_id FROM kanban_cards WHERE id = ?').get(cardId) as
    { parent_id: string | null } | undefined)?.parent_id
  touchAncestorChain(parentId, now, cardId)
  return { id: Number(info.lastInsertRowid), card_id: cardId, author, content, created_at: now, automated }
}

// --- Kanban labels (tags) ---

export interface Label {
  id: string
  name: string
  color: string
  created_at: number
}

export function listLabels(): Label[] {
  return db.prepare('SELECT * FROM labels ORDER BY name ASC').all() as Label[]
}

export function getLabel(id: string): Label | undefined {
  return db.prepare('SELECT * FROM labels WHERE id = ?').get(id) as Label | undefined
}

export function createLabel(label: { id: string; name: string; color: string }): Label {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'INSERT INTO labels (id, name, color, created_at) VALUES (?, ?, ?, ?)'
  ).run(label.id, label.name, label.color, now)
  return { ...label, created_at: now }
}

export function updateLabel(id: string, fields: Partial<Pick<Label, 'name' | 'color'>>): boolean {
  const label = getLabel(id)
  if (!label) return false
  const f = { ...label, ...fields }
  return db.prepare('UPDATE labels SET name=?, color=? WHERE id=?').run(f.name, f.color, id).changes > 0
}

export function deleteLabel(id: string): boolean {
  // Transaction: drop every card<->label link before the label row itself,
  // otherwise the join table keeps dangling references to a label that no
  // longer exists (FK enforcement is off by default, but the orphan rows
  // would still silently resurrect a "deleted" label in card detail views).
  return db.transaction((labelId: string) => {
    db.prepare('DELETE FROM kanban_card_labels WHERE label_id = ?').run(labelId)
    return db.prepare('DELETE FROM labels WHERE id = ?').run(labelId).changes > 0
  })(id) as boolean
}

export function addLabelToCard(cardId: string, labelId: string): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'INSERT OR IGNORE INTO kanban_card_labels (card_id, label_id, created_at) VALUES (?, ?, ?)'
  ).run(cardId, labelId, now)
}

export function removeLabelFromCard(cardId: string, labelId: string): boolean {
  return db.prepare(
    'DELETE FROM kanban_card_labels WHERE card_id = ? AND label_id = ?'
  ).run(cardId, labelId).changes > 0
}

export function getLabelsForCard(cardId: string): Label[] {
  return db.prepare(`
    SELECT l.* FROM labels l
    JOIN kanban_card_labels cl ON cl.label_id = l.id
    WHERE cl.card_id = ?
    ORDER BY l.name ASC
  `).all(cardId) as Label[]
}

// Bulk variant for the board list view -- one JOIN query instead of an N+1
// per-card lookup when rendering footer pills for every card at once.
export function getLabelsForAllCards(): Map<string, Label[]> {
  const rows = db.prepare(`
    SELECT cl.card_id AS card_id, l.id AS id, l.name AS name, l.color AS color, l.created_at AS created_at
    FROM kanban_card_labels cl
    JOIN labels l ON l.id = cl.label_id
    ORDER BY l.name ASC
  `).all() as Array<Label & { card_id: string }>
  const map = new Map<string, Label[]>()
  for (const row of rows) {
    const { card_id, ...label } = row
    const list = map.get(card_id)
    if (list) list.push(label)
    else map.set(card_id, [label])
  }
  return map
}

// === Wait reason ===
// Why a card in the waiting column waits: on the owner, on an external party
// (named in the note), on another card (stored as a blocker link) or until a date.
// The "owner" kind is the same concept as the owner strip's "Rád vár" label, so
// setting it puts that label on the card and clearing it takes the label off.

export const KANBAN_OWNER_WAIT_LABEL = 'Rád vár'

// The wait-reason shape and its validator live in board-text.ts (pure, no database): the fleet import runs the
// same rules, and several tests mock this module with a fixed export list (FLEETIMPORTBIDI1203).
export { validateKanbanWaitReason, type KanbanWaitReason, type KanbanWaitReasonValidation } from './board-text.js'

// Matched by name with accents and case folded, like the owner strip does.
function normalizeKanbanLabelName(value: unknown): string {
  return String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase()
}

function findKanbanOwnerWaitLabel(): Label | undefined {
  const want = normalizeKanbanLabelName(KANBAN_OWNER_WAIT_LABEL)
  return listLabels().find((label) => normalizeKanbanLabelName(label.name) === want)
}

export function setKanbanWaitReason(id: string, reason: KanbanWaitReason | null): void {
  const card = getKanbanCard(id)
  if (!card) throw new Error('Kártya nem található')

  db.transaction(() => {
    // A fresh install has no "Rád vár" label: create it on first use rather than
    // refuse the "owner" kind.
    let ownerLabel = findKanbanOwnerWaitLabel()
    if (!ownerLabel && reason?.kind === 'owner') {
      ownerLabel = createLabel({ id: randomUUID().slice(0, 8), name: KANBAN_OWNER_WAIT_LABEL, color: KANBAN_LABEL_COLORS[0] })
    }
    db.prepare('UPDATE kanban_cards SET wait_kind=?, wait_note=?, wait_until=? WHERE id=?').run(
      reason?.kind ?? null,
      reason?.note ?? null,
      reason?.kind === 'date' ? reason.until ?? null : null,
      id,
    )
    if (card.wait_kind === 'owner' && reason?.kind !== 'owner' && ownerLabel) removeLabelFromCard(id, ownerLabel.id)
    if (reason?.kind === 'owner' && ownerLabel) addLabelToCard(id, ownerLabel.id)
    if (reason?.kind === 'card' && reason.blockerId) addCardBlocker(id, reason.blockerId)
  })()
}

// === Card blockers ===
// "Card A is blocked by card B": one row per (card_id = A, blocker_id = B).

// A blocker link is only useful while it can eventually clear. A cycle (A waits
// on B, B waits on A) can never clear, so it is refused at insert time rather
// than rendered as a permanent deadlock. Walks the existing links from the
// proposed blocker: if the card being blocked is already reachable from it, the
// new link would close a loop. Iterative with a seen-set, so a pre-existing
// cycle in the data cannot hang the walk.
export function blockerWouldCycle(cardId: string, blockerId: string): boolean {
  if (cardId === blockerId) return true
  const stmt = db.prepare('SELECT blocker_id FROM kanban_card_blockers WHERE card_id = ?')
  const seen = new Set<string>([blockerId])
  const stack = [blockerId]
  while (stack.length > 0) {
    const current = stack.pop() as string
    for (const row of stmt.all(current) as Array<{ blocker_id: string }>) {
      if (row.blocker_id === cardId) return true
      if (seen.has(row.blocker_id)) continue
      seen.add(row.blocker_id)
      stack.push(row.blocker_id)
    }
  }
  return false
}

export function addCardBlocker(cardId: string, blockerId: string): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'INSERT OR IGNORE INTO kanban_card_blockers (card_id, blocker_id, created_at) VALUES (?, ?, ?)'
  ).run(cardId, blockerId, now)
}

export function removeCardBlocker(cardId: string, blockerId: string): boolean {
  return db.prepare(
    'DELETE FROM kanban_card_blockers WHERE card_id = ? AND blocker_id = ?'
  ).run(cardId, blockerId).changes > 0
}

// The cards THIS card waits on. Archived blockers are kept in the result: a
// blocker that was archived without being finished still blocks, and hiding it
// would silently clear the block.
export function getBlockersForCard(cardId: string): KanbanCardRef[] {
  return db.prepare(`
    SELECT c.id, c.rowid AS seq, c.title, c.status, c.archived_at
    FROM kanban_card_blockers b
    JOIN kanban_cards c ON c.id = b.blocker_id
    WHERE b.card_id = ?
    ORDER BY b.created_at ASC
  `).all(cardId) as KanbanCardRef[]
}

// The reverse view: the cards waiting on THIS one. Shown on the detail panel so
// the operator can see the cost of leaving a card open before closing the modal.
export function getBlockedByCard(cardId: string): KanbanCardRef[] {
  return db.prepare(`
    SELECT c.id, c.rowid AS seq, c.title, c.status, c.archived_at
    FROM kanban_card_blockers b
    JOIN kanban_cards c ON c.id = b.card_id
    WHERE b.blocker_id = ?
    ORDER BY b.created_at ASC
  `).all(cardId) as KanbanCardRef[]
}

// When `cardId` last went INTO done (a reorder inside done is not a closing),
// or null when no such transition is recorded. The unblock notice dedupes on it:
// a freed card's system comment from this closing on means it was already told.
export function getLatestDoneTransitionAt(cardId: string): number | null {
  const row = db.prepare(`
    SELECT created_at FROM kanban_card_events
    WHERE card_id = ? AND to_status = 'done' AND (from_status IS NULL OR from_status <> 'done')
    ORDER BY created_at DESC, id DESC LIMIT 1
  `).get(cardId) as { created_at: number } | undefined
  return row ? row.created_at : null
}

// The cards that the closing of `blockerId` has just freed (card 08bf8326, #567):
// cards it blocks that are still open (not done, not archived) and have NO other
// unfinished blocker left. Called after `blockerId` reached done, so it does not
// count against itself. An archived blocker that never reached done still blocks,
// the same rule as getBlockersForCard.
export function getCardsUnblockedBy(blockerId: string): Array<KanbanCardRef & { assignee: string | null }> {
  return db.prepare(`
    SELECT c.id, c.rowid AS seq, c.title, c.status, c.archived_at, c.assignee
    FROM kanban_card_blockers b
    JOIN kanban_cards c ON c.id = b.card_id
    WHERE b.blocker_id = ?
      AND c.status <> 'done'
      AND c.archived_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM kanban_card_blockers b2
        JOIN kanban_cards c2 ON c2.id = b2.blocker_id
        WHERE b2.card_id = c.id AND c2.status <> 'done'
      )
    ORDER BY b.created_at ASC
  `).all(blockerId) as Array<KanbanCardRef & { assignee: string | null }>
}

// Bulk variant for the board list view -- one JOIN query instead of an N+1
// per-card lookup, the same shape as getLabelsForAllCards.
export function getBlockersForAllCards(): Map<string, KanbanCardRef[]> {
  const rows = db.prepare(`
    SELECT b.card_id AS card_id, c.id AS id, c.rowid AS seq, c.title AS title,
           c.status AS status, c.archived_at AS archived_at
    FROM kanban_card_blockers b
    JOIN kanban_cards c ON c.id = b.blocker_id
    ORDER BY b.created_at ASC
  `).all() as Array<KanbanCardRef & { card_id: string }>
  const map = new Map<string, KanbanCardRef[]>()
  for (const row of rows) {
    const { card_id, ...ref } = row
    const list = map.get(card_id)
    if (list) list.push(ref)
    else map.set(card_id, [ref])
  }
  return map
}

// === Card claim lock ===
// Two fleet agents must never both pick up the same card. Moving a card to
// in_progress cannot guarantee that: two agents can each read "planned" and
// each move it. A claim is the lock: exactly one agent holds a card at a time,
// until it releases it, the card is closed or handed over (see the triggers in
// ensureKanbanClaimSchema), or the TTL runs out.
//
// The TTL exists for the crash case: an agent whose session dies mid-task
// cannot release, and without an expiry its card would stay locked forever.
// The holder renews by claiming again (same agent = renewal, not a conflict).

export const KANBAN_CLAIM_DEFAULT_TTL_SEC = 2 * 3600
export const KANBAN_CLAIM_MIN_TTL_SEC = 60
export const KANBAN_CLAIM_MAX_TTL_SEC = 24 * 3600

// The compare-and-set. ONE conditional UPDATE, so the "is it free?" check and
// the write are a single atomic step inside SQLite: two concurrent claimers,
// even on separate connections or processes, cannot both see the card free and
// both write -- the second UPDATE re-evaluates the WHERE against the first
// one's committed row and matches nothing. Exported so the concurrency test can
// race this exact statement from several connections.
//
// SQLite evaluates every SET expression against the OLD row, so the CASE sees
// the previous holder: a renewal by the same agent keeps the original
// claimed_at (when the work started), a fresh or taken-over claim restamps it.
export const KANBAN_CLAIM_SQL = `
  UPDATE kanban_cards
     SET claimed_at = CASE
                        WHEN claimed_by = @agent COLLATE NOCASE AND claim_expires_at > @now THEN claimed_at
                        ELSE @now
                      END,
         claimed_by = @agent,
         claim_expires_at = @expires
   WHERE id = @id
     AND archived_at IS NULL
     AND status != 'done'
     AND (claimed_by IS NULL
          OR claimed_by = @agent COLLATE NOCASE
          OR claim_expires_at IS NULL
          OR claim_expires_at <= @now)`

export interface KanbanClaimState {
  claimed_by: string | null
  claimed_at: number | null
  claim_expires_at: number | null
}

export type KanbanClaimResult =
  | (KanbanClaimState & { ok: true; renewed: boolean; took_over_from: string | null })
  | (Partial<KanbanClaimState> & { ok: false; reason: 'not_found' | 'archived' | 'done' | 'held' })

export type KanbanReleaseResult =
  | { ok: true; released: boolean; previous: string | null }
  | (Partial<KanbanClaimState> & { ok: false; reason: 'not_found' | 'held' })

type ClaimRow = KanbanClaimState & { status: string; archived_at: number | null }

function readClaimRow(id: string): ClaimRow | undefined {
  return db.prepare(
    'SELECT status, archived_at, claimed_by, claimed_at, claim_expires_at FROM kanban_cards WHERE id = ?'
  ).get(id) as ClaimRow | undefined
}

function sameAgent(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase()
}

// A claim counts only while it is unexpired. Every reader goes through this so
// "is this card held?" has one answer everywhere.
export function isKanbanClaimActive(
  card: Partial<KanbanClaimState> | undefined,
  now: number = Math.floor(Date.now() / 1000),
): boolean {
  return !!card?.claimed_by && typeof card.claim_expires_at === 'number' && card.claim_expires_at > now
}

export function claimKanbanCard(
  id: string,
  agent: string,
  ttlSec: number = KANBAN_CLAIM_DEFAULT_TTL_SEC,
  now: number = Math.floor(Date.now() / 1000),
): KanbanClaimResult {
  // IMMEDIATE: take the write lock before the diagnostic read, so the
  // before/after rows reported to the caller describe THIS claim and not a
  // neighbour's interleaved write. Correctness does not depend on it -- the
  // UPDATE is a compare-and-set on its own -- only the report does.
  return db.transaction((): KanbanClaimResult => {
    const before = readClaimRow(id)
    if (!before) return { ok: false, reason: 'not_found' }
    const changed = db.prepare(KANBAN_CLAIM_SQL).run({ id, agent, now, expires: now + ttlSec }).changes > 0
    if (!changed) {
      if (before.archived_at !== null) return { ok: false, reason: 'archived' }
      if (before.status === 'done') return { ok: false, reason: 'done' }
      return {
        ok: false, reason: 'held',
        claimed_by: before.claimed_by, claimed_at: before.claimed_at, claim_expires_at: before.claim_expires_at,
      }
    }
    const after = readClaimRow(id)!
    const wasActive = isKanbanClaimActive(before, now)
    return {
      ok: true,
      claimed_by: after.claimed_by,
      claimed_at: after.claimed_at,
      claim_expires_at: after.claim_expires_at,
      renewed: wasActive && sameAgent(before.claimed_by, agent),
      // Only an EXPIRED foreign claim can be taken over (an active one fails
      // the WHERE); naming it lets the route leave a trace on the card.
      took_over_from: before.claimed_by && !sameAgent(before.claimed_by, agent) ? before.claimed_by : null,
    }
  }).immediate()
}

// Release by the holder. An expired claim may be cleared by anyone (it no
// longer holds anything); `force` is the operator's override for a live claim
// held by an agent that is not coming back.
export function releaseKanbanCardClaim(
  id: string,
  agent: string,
  opts: { force?: boolean } = {},
  now: number = Math.floor(Date.now() / 1000),
): KanbanReleaseResult {
  return db.transaction((): KanbanReleaseResult => {
    const before = readClaimRow(id)
    if (!before) return { ok: false, reason: 'not_found' }
    const changed = db.prepare(`
      UPDATE kanban_cards SET claimed_by = NULL, claimed_at = NULL, claim_expires_at = NULL
       WHERE id = @id
         AND claimed_by IS NOT NULL
         AND (@force = 1
              OR claimed_by = @agent COLLATE NOCASE
              OR claim_expires_at IS NULL
              OR claim_expires_at <= @now)
    `).run({ id, agent, now, force: opts.force ? 1 : 0 }).changes > 0
    if (changed) return { ok: true, released: true, previous: before.claimed_by }
    if (!before.claimed_by) return { ok: true, released: false, previous: null }
    return {
      ok: false, reason: 'held',
      claimed_by: before.claimed_by, claimed_at: before.claimed_at, claim_expires_at: before.claim_expires_at,
    }
  }).immediate()
}

// === Dependency unblock ===
// When a card reaches done, every card that was waiting ONLY on finished work
// goes back to planned, with a comment saying why. Deliberately narrow:
//   - only `waiting` cards move: a planned card is already pickable, and an
//     in_progress one is someone's live work the board must not reshuffle;
//   - only when EVERY blocker is done: a card that still waits on something
//     else stays where it is (a partial clear is not an unblock);
//   - an archived-but-unfinished blocker still blocks, same rule as
//     getBlockersForCard.
// The blocker links are kept: they are history, and the board already renders
// a done blocker as cleared.
export interface KanbanUnblocked {
  id: string
  seq?: number
  title: string
}

export function unblockDependentsOf(doneCardId: string, actor = 'kanban-unblock'): KanbanUnblocked[] {
  const blocker = getKanbanCard(doneCardId)
  if (!blocker || blocker.status !== 'done') return []
  const candidates = db.prepare(`
    SELECT c.id, c.rowid AS seq, c.title
      FROM kanban_card_blockers b
      JOIN kanban_cards c ON c.id = b.card_id
     WHERE b.blocker_id = ? AND c.status = 'waiting' AND c.archived_at IS NULL
  `).all(doneCardId) as KanbanUnblocked[]
  const openBlockers = db.prepare(`
    SELECT COUNT(*) AS n
      FROM kanban_card_blockers b
      JOIN kanban_cards c ON c.id = b.blocker_id
     WHERE b.card_id = ? AND c.status != 'done'
  `)
  const unblocked: KanbanUnblocked[] = []
  for (const card of candidates) {
    if ((openBlockers.get(card.id) as { n: number }).n > 0) continue
    db.transaction(() => {
      const maxResult = db.prepare(
        "SELECT MAX(sort_order) as m FROM kanban_cards WHERE status = 'planned' AND archived_at IS NULL"
      ).get() as { m: number | null }
      moveKanbanCard(card.id, 'planned', (maxResult.m ?? 0) + 100, actor)
      const ref = blocker.seq ? `#${blocker.seq}` : doneCardId
      // Entering waiting released any claim, but a card can be claimed WHILE
      // waiting (someone reserving it for when it clears). That claim is kept --
      // it was taken on purpose -- so the comment must not call the card free.
      const now = Math.floor(Date.now() / 1000)
      const held = getKanbanCard(card.id)
      const pickup = held && isKanbanClaimActive(held, now)
        ? `a kártyát ${held.claimed_by} foglalja (lejár: ${new Date(held.claim_expires_at! * 1000).toISOString()}).`
        : 'a kártya felvehető.'
      addKanbanComment(
        card.id,
        'system',
        `Automatikus feloldás: a blokkoló kártya (${ref} "${blocker.title.slice(0, 120)}") elkészült, ` +
        `más nyitott blokkoló nincs. Státusz: waiting -> planned, ${pickup}`,
      )
    })()
    unblocked.push(card)
  }
  return unblocked
}

// === Done evidence ("no done without evidence") ===
// Minimal, measurable form of the rule: a card closing as done should carry at
// least one human/agent comment written since the work started (its latest
// move to in_progress; its creation if it never went through in_progress).
// Comments by `system` are machine notes (dispatch failures, auto-unblock) and
// do not count as evidence. SOFT by design: the caller reports a warning, the
// move itself is never refused -- no existing agent or the dashboard drag
// breaks on it.
export function getDoneEvidence(cardId: string): { since: number; comments: number } | undefined {
  const card = getKanbanCard(cardId)
  if (!card) return undefined
  const started = db.prepare(
    "SELECT MAX(created_at) AS t FROM kanban_card_events WHERE card_id = ? AND to_status = 'in_progress'"
  ).get(cardId) as { t: number | null }
  const since = started.t ?? card.created_at
  const row = db.prepare(
    "SELECT COUNT(*) AS n FROM kanban_comments WHERE card_id = ? AND created_at >= ? AND author != 'system'"
  ).get(cardId, since) as { n: number }
  return { since, comments: row.n }
}

// --- Heartbeat helpers ---

// --- Board summary (card ed3c8caf, #569) ---
// "What happened on the board" per agent, for the morning look: what each agent
// closed in the window, which of its cards are stuck (the getStuckKanbanCards
// measurement, not a second definition), and what waits on the owner. Agent
// names are lowercased and the bot name folds into the main agent id, so
// "Marveen" and "marveen" are one row. done_evidence is read only when the
// column exists (it arrives with #566), so this works on either schema.

export interface BoardSummaryCardRef {
  id: string
  seq?: number
  title: string
}

export interface BoardSummaryAgent {
  agent: string
  // closed_by: who moved the card to done (the event actor, folded), shown in
  // the tooltip; the row itself is the card's assignee (see getBoardSummary).
  closed: Array<BoardSummaryCardRef & { closed_at: number; closed_by: string | null; evidence: string | null }>
  stuck: Array<BoardSummaryCardRef & { status: KanbanCard['status']; idle_days: number }>
}

export interface BoardSummary {
  since: number
  agents: BoardSummaryAgent[]
  owner_waiting: { count: number; cards: BoardSummaryCardRef[] }
}

export const BOARD_SUMMARY_OWNER_CAP = 10

export function getBoardSummary(opts: {
  since: number
  ownerName: string
  botName: string
  mainAgentId: string
}): BoardSummary {
  const fold = (name: string | null | undefined): string | null => {
    const n = (name ?? '').trim().toLowerCase()
    if (!n) return null
    return n === opts.botName.toLowerCase() ? opts.mainAgentId.toLowerCase() : n
  }
  const owner = opts.ownerName.trim().toLowerCase()
  const hasEvidence = (db.prepare('PRAGMA table_info(kanban_cards)').all() as Array<{ name: string }>)
    .some((c) => c.name === 'done_evidence')
  // The closing event, not the card's current status: a card closed and then
  // reopened in the window still shows who closed it and when. Only a real
  // transition counts: a card BORN done (createKanbanCard writes its opening
  // row with from_status NULL) is a record, not work closed. A card closed
  // twice in the window is listed once, at its latest close.
  const closedRows = db.prepare(`
    SELECT c.id, c.rowid AS seq, c.title, c.assignee, e.actor, e.created_at AS closed_at
           ${hasEvidence ? ', c.done_evidence AS evidence' : ', NULL AS evidence'}
    FROM kanban_card_events e
    JOIN kanban_cards c ON c.id = e.card_id
    WHERE e.to_status = 'done' AND e.from_status IS NOT NULL AND e.created_at >= ?
    ORDER BY e.created_at ASC
  `).all(opts.since) as Array<BoardSummaryCardRef & {
    assignee: string | null; actor: string | null; closed_at: number; evidence: string | null
  }>

  const byAgent = new Map<string, BoardSummaryAgent>()
  const row = (agent: string): BoardSummaryAgent => {
    let r = byAgent.get(agent)
    if (!r) { r = { agent, closed: [], stuck: [] }; byAgent.set(agent, r) }
    return r
  }
  const latestClose = new Map<string, (typeof closedRows)[number]>()
  for (const r of closedRows) latestClose.set(r.id, r)
  for (const r of latestClose.values()) {
    // Whose work it was: the card's assignee, not the actor of the move. On an
    // install where one agent does the merges/closes, attributing by actor
    // would put almost every close under that one agent and hide who did the
    // work. The actor is kept as closed_by for the tooltip; it is the row only
    // when the card has no assignee.
    const agent = fold(r.assignee) ?? fold(r.actor)
    if (!agent || agent === owner) continue
    row(agent).closed.push({
      id: r.id, seq: r.seq, title: r.title, closed_at: r.closed_at, closed_by: fold(r.actor), evidence: r.evidence,
    })
  }
  const stuck = getStuckKanbanCards({ plannedDays: 7, activeDays: 3, creatorCommentWindowSec: 600 }).stuck
  for (const s of stuck) {
    const agent = fold(s.assignee)
    if (!agent || agent === owner) continue
    row(agent).stuck.push({ id: s.id, seq: s.seq, title: s.title, status: s.status, idle_days: s.idle_days })
  }

  const ownerRows = db.prepare(`
    SELECT id, rowid AS seq, title FROM kanban_cards
    WHERE archived_at IS NULL AND status = 'waiting' AND lower(trim(assignee)) = ?
    ORDER BY updated_at DESC
  `).all(owner) as BoardSummaryCardRef[]

  const agents = [...byAgent.values()].sort((a, b) =>
    (b.closed.length + b.stuck.length) - (a.closed.length + a.stuck.length) || a.agent.localeCompare(b.agent))
  return {
    since: opts.since,
    agents,
    owner_waiting: { count: ownerRows.length, cards: ownerRows.slice(0, BOARD_SUMMARY_OWNER_CAP) },
  }
}

// --- Heartbeat helpers ---

export interface HeartbeatKanbanSummary {
  urgent: KanbanCard[]
  in_progress: KanbanCard[]
  waiting: KanbanCard[]
}

/**
 * The ONE definition of "what the heartbeat lists". Both consumers read it from
 * here: the built-in heartbeat prompt (heartbeat.ts) and the heartbeat AGENT,
 * which gets it over /api/kanban/heartbeat-summary instead of composing its own
 * query. Two hand-written copies of the same filter is how they drift apart.
 *
 * `urgent` means urgent and NOT FINISHED: priority='urgent', not archived, not
 * `done`. `planned` stays IN on purpose -- "urgent and nobody has touched it" is
 * one of the states most worth seeing, and a list that hides it would be quiet
 * for the wrong reason. (A first draft of this change narrowed it to
 * waiting/in_progress; that was withdrawn precisely because it would have hidden
 * untouched urgent work.)
 *
 * What DID have to go is closed work: on 2026-08-04 the 09:00 report listed five
 * items of which three were already `done`, and the 08-03 count was 22 done
 * against 2 waiting -- the most prominent line of an hourly report was mostly
 * finished cards, so it stopped being read. Those 22 were only reachable through
 * a hand-written query; this statement never returned them, which is why the real
 * fix is that the heartbeat agent no longer writes its own query.
 */
/** Exported so a test can execute the SHIPPED statement against a fixture DB
 *  instead of re-typing an equivalent one and proving nothing. */
export const HEARTBEAT_URGENT_SQL =
  "SELECT * FROM kanban_cards WHERE archived_at IS NULL AND priority = 'urgent' AND status != 'done'"
export const HEARTBEAT_IN_PROGRESS_SQL =
  "SELECT * FROM kanban_cards WHERE archived_at IS NULL AND status = 'in_progress'"
export const HEARTBEAT_WAITING_SQL =
  "SELECT * FROM kanban_cards WHERE archived_at IS NULL AND status = 'waiting'"

// HBKANBANDRIFT819 follow-up: the heartbeat report format asks for a planned
// line, so the number needs a sanctioned server-side source like every other
// count -- without it the agent manufactures the value (measured: planned: 0
// reported against a real 305). COUNT only: no card list is served for
// planned, the line is a bare number.
export const HEARTBEAT_PLANNED_COUNT_SQL =
  "SELECT COUNT(*) AS n FROM kanban_cards WHERE archived_at IS NULL AND status = 'planned'"

export function countPlannedKanbanCards(): number {
  const row = db.prepare(HEARTBEAT_PLANNED_COUNT_SQL).get() as { n: number } | undefined
  return row?.n ?? 0
}

// HBFABRIC1003: what a heartbeat digest's Kanban lines are checked against at
// send time (src/web/heartbeat-kanban-verify.ts). The counts come from the SAME
// queries the heartbeat-summary endpoint serves, so a digest that copied its
// metrics block matches by construction. `movedInWindow` is the allowed drift:
// the cards whose updated_at is inside the window, archived ones included.
export function getHeartbeatKanbanLive(windowSec: number): LiveKanban {
  const s = getHeartbeatKanbanSummary()
  const since = Math.floor(Date.now() / 1000) - windowSec
  const moved = db.prepare('SELECT COUNT(*) AS n FROM kanban_cards WHERE updated_at >= ?').get(since) as { n: number }
  const byId = db.prepare('SELECT status, priority, archived_at, updated_at FROM kanban_cards WHERE id = ?')
  return {
    counts: { urgent: s.urgent.length, in_progress: s.in_progress.length, waiting: s.waiting.length, planned: countPlannedKanbanCards() },
    movedInWindow: moved.n,
    card: (id: string) => {
      const r = byId.get(id) as { status: string; priority: string; archived_at: number | null; updated_at: number | null } | undefined
      if (!r) return null
      return { status: r.status, priority: r.priority, archived: r.archived_at !== null, movedInWindow: (r.updated_at ?? 0) >= since }
    },
  }
}

export function getHeartbeatKanbanSummary(): HeartbeatKanbanSummary {
  const urgent = db.prepare(HEARTBEAT_URGENT_SQL).all() as KanbanCard[]
  const in_progress = db.prepare(HEARTBEAT_IN_PROGRESS_SQL).all() as KanbanCard[]
  const waiting = db.prepare(HEARTBEAT_WAITING_SQL).all() as KanbanCard[]
  return { urgent, in_progress, waiting }
}

/**
 * HBMEMBLIND819: the heartbeat's "new hot memories (1h)" number is computed
 * HERE, server-side, and served over /api/kanban/heartbeat-summary -- the
 * heartbeat agent copies it like the kanban counts, it never runs the query.
 *
 * This is the SECOND failure of the prescribe-the-query pattern for this
 * metric. HBMEMBLIND807 (2026-08-07): the agent composed its own SQL and
 * reported 0 beside three hot memories; the fix prescribed a ready-made query
 * with "do not rewrite the query". HBMEMBLIND819 (2026-08-19): measured
 * 14/14 rounds reporting 0 over 24h with real values of 2 in three of them --
 * the agent ran the prescribed query SHAPE but with agent_id='heartbeat'
 * substituted for the main agent's id. Timeline over 8 sessions / 196 runs:
 * the identity rewrite appears on post-compact rounds (the agent reconstructs
 * the query from memory as "count MY hot memories" instead of re-reading the
 * prescription) and then persists as its own precedent. A prescription the
 * measured party must re-copy every round is not a mechanism; the kanban
 * counts on the SAME agent never drifted, because an endpoint number has no
 * query to rewrite. Same closure as getHeartbeatKanbanSummary above.
 */
/** Exported so a test can execute the SHIPPED statement against a fixture DB
 *  instead of re-typing an equivalent one and proving nothing. */
export const HEARTBEAT_NEW_HOT_MEMORIES_SQL =
  "SELECT COUNT(*) AS n FROM memories WHERE agent_id = ? AND category = 'hot' AND created_at > unixepoch() - 3600"

export function countNewHotMemories(agentId: string): number {
  const row = db.prepare(HEARTBEAT_NEW_HOT_MEMORIES_SQL).get(agentId) as { n: number } | undefined
  return row?.n ?? 0
}

// KANBANSTUCKURES916: the kanban-audit's stuck-card detector used to filter on
// status='in_progress' alone, which on this board is structurally almost always
// empty (started work sits on `planned`, not `in_progress`) -- so the detector
// reported "0 stuck" every round while never actually measuring anything. A
// backlog `planned` card with no activity is the EXPECTED steady state, not a
// stall, so the fix cannot just widen the status filter; it needs a real
// "started" signal, independent of status.
//
// A comment is a WORK-TRACE only if its author is the card's assignee (case-
// insensitive: the board stores "Marveen", the agent writes "marveen") and it
// is not marked `automated`. Measured on a maintainer board (#1531 review): of
// 590 "stuck" cards, all 590 were "started" by a comment alone, and 151 of them
// only by a migration or sweep comment that was also their last activity.
//
// A card counts as STARTED if any of: it was ever dispatched to an agent, it
// once left `planned` (kanban_card_events), it has a work-trace comment that is
// not the assignee's immediate note (within `creatorCommentWindowSec` of
// creation it is a description -- measured window: D001, 600s), or its current
// status is in_progress/testing.
//
// `last_activity` is the max of: creation, dispatch, the latest work-trace
// comment, the latest status event, and the card's updated_at -- UNLESS that
// updated_at is the second a non-work comment was written (addKanbanComment
// bumps updated_at on every comment, so a sweep's comment would otherwise count
// as activity through the back door).
//
// `waiting` is NOT idle-measured: a waiting card waits on something external by
// definition. It gets its own group, judged against its own deadline
// (`due_date`): overdue ones are listed, the rest are only counted.
export interface StuckKanbanCard {
  id: string
  seq?: number
  title: string
  status: KanbanCard['status']
  assignee: string | null
  last_activity: number
  idle_days: number
}

export interface OverdueWaitingCard {
  id: string
  seq?: number
  title: string
  assignee: string | null
  due_date: number
  overdue_days: number
}

export interface StuckKanbanCardsResult {
  examined: number
  stuck: StuckKanbanCard[]
  by_status: Record<string, { examined: number; stuck: number }>
  waiting: { examined: number; overdue: OverdueWaitingCard[]; without_deadline: number }
}

// A comment row `m` of card `c` that is a work-trace (see above).
const WORK_COMMENT_SQL = `m.card_id = c.id AND m.automated = 0 AND c.assignee IS NOT NULL
                  AND lower(trim(m.author)) = lower(trim(c.assignee))`

export function getStuckKanbanCards(opts: {
  plannedDays: number
  activeDays: number
  creatorCommentWindowSec: number
}): StuckKanbanCardsResult {
  const { plannedDays, activeDays, creatorCommentWindowSec } = opts
  const nowSec = Math.floor(Date.now() / 1000)
  const rows = db
    .prepare(
      `SELECT c.rowid AS seq, c.id, c.title, c.status, c.assignee, c.created_at, c.dispatched_at, c.due_date,
              MAX(
                c.created_at,
                COALESCE(c.dispatched_at, 0),
                CASE WHEN EXISTS(SELECT 1 FROM kanban_comments m
                                  WHERE m.card_id = c.id AND m.created_at = c.updated_at
                                    AND NOT (${WORK_COMMENT_SQL}))
                     THEN 0 ELSE c.updated_at END,
                COALESCE((SELECT MAX(m.created_at) FROM kanban_comments m WHERE ${WORK_COMMENT_SQL}), 0),
                COALESCE((SELECT MAX(created_at) FROM kanban_card_events e WHERE e.card_id = c.id), 0)
              ) AS last_activity,
              (
                c.dispatched_at IS NOT NULL
                OR EXISTS(SELECT 1 FROM kanban_card_events e WHERE e.card_id = c.id AND e.to_status != 'planned')
                OR EXISTS(SELECT 1 FROM kanban_comments m WHERE ${WORK_COMMENT_SQL} AND m.created_at > c.created_at + ?)
                OR c.status IN ('in_progress', 'testing')
              ) AS started
       FROM kanban_cards c
       WHERE c.archived_at IS NULL AND c.status != 'done'`
    )
    .all(creatorCommentWindowSec) as Array<{
    seq: number
    id: string
    title: string
    status: KanbanCard['status']
    assignee: string | null
    created_at: number
    dispatched_at: number | null
    due_date: number | null
    last_activity: number
    started: 0 | 1
  }>

  const byStatus: Record<string, { examined: number; stuck: number }> = {}
  const stuck: StuckKanbanCard[] = []
  const waiting: StuckKanbanCardsResult['waiting'] = { examined: 0, overdue: [], without_deadline: 0 }
  let examined = 0

  for (const r of rows) {
    if (r.status === 'waiting') {
      waiting.examined++
      if (r.due_date == null) {
        waiting.without_deadline++
      } else if (r.due_date < nowSec) {
        waiting.overdue.push({
          id: r.id,
          seq: r.seq,
          title: r.title,
          assignee: r.assignee,
          due_date: r.due_date,
          overdue_days: Math.floor((nowSec - r.due_date) / 86400),
        })
      }
      continue
    }
    if (!r.started) continue
    examined++
    const bucket = byStatus[r.status] ?? { examined: 0, stuck: 0 }
    bucket.examined++
    const thresholdDays = r.status === 'in_progress' || r.status === 'testing' ? activeDays : plannedDays
    const idleSec = nowSec - r.last_activity
    const idleDays = idleSec / 86400
    if (idleDays >= thresholdDays) {
      bucket.stuck++
      stuck.push({
        id: r.id,
        seq: r.seq,
        title: r.title,
        status: r.status,
        assignee: r.assignee,
        last_activity: r.last_activity,
        idle_days: Math.floor(idleDays),
      })
    }
    byStatus[r.status] = bucket
  }

  return { examined, stuck, by_status: byStatus, waiting }
}

/**
 * HBDBMERET822: the heartbeat's "DB size" number is computed HERE, server-side,
 * and served over /api/kanban/heartbeat-summary -- same closure as the kanban
 * counts and countNewHotMemories above. Before this, the scaffold's template
 * had a bare `DB size: <X> MB` placeholder with no sanctioned source, so each
 * session re-invented the measurement: the format drifted round to round
 * (`158 MB` -> `160M`, a du -h shape) and on 2026-08-22 15:00 the report said
 * `0.0 MB` against a real 159 MB. A zero here is the dangerous direction --
 * the metric exists as a GROWTH signal, and a permanent 0.0 does not die
 * loudly, it just looks calm.
 *
 * Returns null (never 0) when the size cannot be measured: for ':memory:'
 * databases and on stat failure. 0 is a plausible reading; null is not --
 * the consumer renders it as "nincs adat". Same lesson as the silent
 * `catch { return 0 }` this replaces in heartbeat.ts collectSystem.
 */
export function getDbFileSizeMb(): number | null {
  if (!openedDbPath) return null
  try {
    return Math.round((statSync(openedDbPath).size / (1024 * 1024)) * 10) / 10
  } catch (err) {
    logger.warn({ err, dbPath: openedDbPath }, 'DB size stat failed; serving null, not 0')
    return null
  }
}

// --- Agent Messages ---

export interface AgentMessage {
  id: number
  from_agent: string
  to_agent: string
  content: string
  status: 'pending' | 'delivered' | 'done' | 'failed'
  result: string | null
  created_at: number
  delivered_at: number | null
  // F9: when the recipient was seen to have the message: the pull drain itself,
  // or the message's own header found in the recipient's transcript. Null until then.
  seen_at?: number | null
  completed_at: number | null
  // Card 06f062e4: optional, self-declared attributability tag (e.g. a
  // sub-agent's own task/branch name) -- NOT an authentication mechanism,
  // see the table-creation comment. Null for every caller that doesn't pass one.
  origin_note: string | null
  // Card def5a189: distributed trace context (message-router middleware).
  trace_id: string | null
  span_id: string | null
  parent_span_id: string | null
  // Card ad771121: delivery priority, 0 = normal (the column default), 1 = high. Optional in the type
  // because a few RETURNING projections and test doubles predate it; read it as `priority ?? 0`.
  priority?: number
  // Card 795d1f48 (a): 1 = an authenticated urgent row (see the migration). Optional in the type only because rows built
  // in code before the column (tests, fixtures) do not carry it; every row read from the table has it.
  urgent?: number
  // Card 71263d15 (C): 1 = a STOP from an authenticated writer (see the migration). Optional in the type
  // only because rows built in code before the column (tests, fixtures) do not carry it.
  stop_authorized?: number
  // The SENDER's own id for a federated inbound row (the bridge's `ref`), so a completion
  // receipt can name the message the peer knows. Null for local rows and older federated ones.
  remote_ref?: string | null
  // UNBLOCKS925: 'unblocks' when the main agent flagged the row as releasing a blocker of the recipient's current
  // work; null or absent otherwise. Optional in the type for the same reason as urgent.
  affects_current_work?: string | null
  // REPLAYNOENVELOPE1114: when requeueDeliveredOpenForAgent put this delivered row back to pending (see the
  // migration). Optional in the type for the same reason as urgent; null on every row it did not touch.
  redelivered_at?: number | null
  // HMACINBOUND1125: the server's signature (src/inbound-sig.ts), null on an unsigned row.
  inbound_sig?: string | null
}

export function createAgentMessage(
  from: string,
  to: string,
  content: string,
  originNote?: string | null,
  traceCtx?: { trace_id: string; span_id: string; parent_span_id: string | null } | null,
  opts?: { urgent?: boolean; stopAuthorized?: boolean; priority?: 0 | 1; remoteRef?: string | null; affectsCurrentWork?: string | null },
): AgentMessage {
  const now = Math.floor(Date.now() / 1000)
  // Card 795d1f48 (a): urgent only when a caller asks for it; the callers that may are the in-process writers and the
  // listed device keys of POST /api/messages.
  const urgent = opts?.urgent === true ? 1 : 0
  // Card 71263d15 (C): STOP authority only when an in-process caller asks for it; POST /api/messages never does
  // (a listed device key's STOP rides on its urgent flag instead: message-router-window.ts isStopMessage).
  const stopAuthorized = opts?.stopAuthorized === true ? 1 : 0
  // Card ad771121: the stored delivery priority (0 normal, 1 high), as the caller decided it (the route's
  // per-pair budget, decidePriority). An urgent row is above high by its own column; the route stores it 0.
  const priority: 0 | 1 = opts?.priority === 1 ? 1 : 0
  const remoteRef = opts?.remoteRef ?? null
  const affectsCurrentWork = opts?.affectsCurrentWork ?? null
  // HMACINBOUND1125: insert and sign in one transaction; the signature covers the id, which exists only after the
  // insert. The dashboard creates the key at boot; this creates it too when missing (this process is the server). A
  // store that cannot hold it leaves the row unsigned: delivered as an ordinary, untrusted row.
  const key = ensureInboundSigKey()
  let inboundSig: string | null = null
  const id = db.transaction(() => {
    const info = db.prepare(
      'INSERT INTO agent_messages (from_agent, to_agent, content, status, created_at, origin_note, trace_id, span_id, parent_span_id, urgent, stop_authorized, priority, remote_ref, affects_current_work) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(from, to, content, 'pending', now, originNote ?? null, traceCtx?.trace_id ?? null, traceCtx?.span_id ?? null, traceCtx?.parent_span_id ?? null, urgent, stopAuthorized, priority, remoteRef, affectsCurrentWork)
    const newId = Number(info.lastInsertRowid)
    if (key) {
      inboundSig = signRow({ id: newId, from_agent: from, to_agent: to, content, created_at: now, stop_authorized: stopAuthorized, urgent, priority, affects_current_work: affectsCurrentWork }, key)
      db.prepare('UPDATE agent_messages SET inbound_sig = ? WHERE id = ?').run(inboundSig, newId)
    }
    return newId
  })()
  if (!key) logger.warn({ id, from, to }, 'agent message written unsigned: the inbound signature key is missing (store/.inbound-sig-key)')
  return {
    id,
    from_agent: from, to_agent: to, content, status: 'pending',
    result: null, created_at: now, delivered_at: null, seen_at: null, completed_at: null,
    origin_note: originNote ?? null,
    trace_id: traceCtx?.trace_id ?? null,
    span_id: traceCtx?.span_id ?? null,
    parent_span_id: traceCtx?.parent_span_id ?? null,
    urgent,
    stop_authorized: stopAuthorized,
    priority,
    remote_ref: remoteRef,
    affects_current_work: affectsCurrentWork,
    redelivered_at: null,
    inbound_sig: inboundSig,
  }
}

// True when a row from `from` to `to`, created at or after `sinceSec` (unix seconds), contains `needle` verbatim.
// instr() is a plain substring test, so LIKE wildcards in `needle` need no escaping.
export function hasAgentMessageContaining(from: string, to: string, needle: string, sinceSec: number): boolean {
  const row = db.prepare('SELECT 1 FROM agent_messages WHERE from_agent = ? AND to_agent = ? AND created_at >= ? AND instr(content, ?) > 0 LIMIT 1')
    .get(from, to, sinceSec, needle)
  return row !== undefined
}

// The router's pre-delivery re-read: the CURRENT status of one row, or null if
// the row is gone.
//
// Deliberately not getAgentMessage(): that is a SELECT * on a table whose
// `content` column routinely holds thousands of characters, and the delivery
// loop needs exactly one short string. This keeps the check to an indexed
// primary-key lookup of a single column, so it can sit on the hot path without
// being felt.
export function getMessageStatus(id: number): string | null {
  const row = db.prepare('SELECT status FROM agent_messages WHERE id = ?').get(id) as { status: string } | undefined
  return row ? row.status : null
}

// Card ad771121: the delivery order (compareDeliveryOrder): by class, then FIFO. A recipient whose
// rows are all normal gets exactly today's order (created_at; id breaks a same-second tie). The
// classes (delivery-order.ts): an authenticated STOP, an urgent row, a system or owner row (whatever
// it stored: review point 1, a priority only reorders peer traffic), a granted peer high, the rest.
export function getPendingMessages(toAgent?: string): AgentMessage[] {
  const rank = deliveryRankSql()
  const rows = toAgent
    ? db.prepare(`SELECT * FROM agent_messages WHERE status = 'pending' AND to_agent = ? ORDER BY ${rank.sql} DESC, created_at ASC, id ASC`)
      .all(toAgent, ...rank.params) as AgentMessage[]
    : db.prepare(`SELECT * FROM agent_messages WHERE status = 'pending' ORDER BY ${rank.sql} DESC, created_at ASC, id ASC`)
      .all(...rank.params) as AgentMessage[]
  return withTrustedFlags(rows)
}

// HMACINBOUND1125: the delivery log (inbound_sig_log). True when this row's deliveries already used up what the
// server granted: a delivered signed row that was put back to pending without a server re-queue.
export function signedRowReplayed(id: number): boolean {
  const r = db.prepare('SELECT delivered, allowed FROM inbound_sig_log WHERE msg_id = ?').get(id) as { delivered: number; allowed: number } | undefined
  return r !== undefined && r.delivered >= r.allowed
}

// HMACINBOUND1125 (Dani, #3117 review 2): true when a signed row was DELIVERED more often than the server allowed: a
// delivered row put back to pending by a raw UPDATE and delivered again. A row's first, legitimate delivery leaves
// delivered = allowed, so this is `>`, not the `>=` signedRowReplayed uses before a delivery.
export function signedRowOverDelivered(id: number): boolean {
  const r = db.prepare('SELECT delivered, allowed FROM inbound_sig_log WHERE msg_id = ?').get(id) as { delivered: number; allowed: number } | undefined
  return r !== undefined && r.delivered > r.allowed
}

// HMACINBOUND1125: count one delivery of a signed row. markMessageDelivered, closeMessagesWithoutDelivery and
// acknowledgeInboxForAgent (the drain-inbox ACK) count their own deliveries, so since the reserve/ack drain nothing
// in src/ calls this one. It stays for a caller of the legacy claimPendingForAgent (no production caller either):
// such a caller counts each row here AFTER it classified the claimed rows, or the classification would read every
// claimed row as a replay.
export function recordSignedDelivery(id: number): void {
  recordSignedDeliveryIfSigned(id)
}

// HMACINBOUND1125: the flags that change delivery (STOP, urgent, priority, unblock) count only on a row the server
// signed and that is not a replay. Applied where the queue is READ, so no caller of these readers can act on a
// forged flag. The row keeps every other field; a neutralized row no longer verifies, which is right: it is not a
// row the server wrote. The order is restored afterwards, because the SQL ranked the rows by the raw flags.
function withTrustedFlags(rows: AgentMessage[]): AgentMessage[] {
  let changed = false
  const out = rows.map((m) => {
    const flagged = (m.stop_authorized ?? 0) !== 0 || (m.urgent ?? 0) !== 0 || (m.priority ?? 0) !== 0 || m.affects_current_work != null
    if (!flagged) return m
    if (rowSigOk(m) && !signedRowReplayed(m.id)) return m
    changed = true
    logger.warn({ id: m.id, from: m.from_agent, to: m.to_agent, signed: m.inbound_sig != null }, 'agent message flags ignored: the row is not server-signed or is a replay (HMACINBOUND1125)')
    return { ...m, stop_authorized: 0, urgent: 0, priority: 0 as const, affects_current_work: null }
  })
  return changed ? out.sort(compareDeliveryOrder) : out
}

// Card ad771121 (K3): the high rows one sender got accepted for one recipient since `sinceSec`. Keyed
// by the PAIR because a priority reorders the recipient's own queue: a per-sender count would cut a
// legitimate urgent fan-out to many recipients after the first few. (When more recipients wait than the
// router's tick window holds, a high row also decides who is in it; see HIGH_PRIORITY_PER_HOUR_DEFAULT
// in web/message-priority.ts.) A downgraded row is stored as normal, so it does not count against the
// budget. Served by idx_agent_messages_thread.
export function countHighForPairSince(from: string, to: string, sinceSec: number): number {
  // urgent = 0: an urgent row never spends the pair's high budget (it is above high by its own column).
  return (db.prepare('SELECT count(*) AS n FROM agent_messages WHERE from_agent = ? AND to_agent = ? AND created_at >= ? AND priority > 0 AND urgent = 0')
    .get(from, to, sinceSec) as { n: number }).n
}

// FEATURE 1A (web/message-priority.ts, decidePairBudget): the stored history one unordered pair of local
// agents brings to its budget decision, read in ONE statement. `from` and `to` are the stored ids of the
// proposed row's sender and recipient; the pair is UNORDERED, so both directions of its traffic count.
//
// WHAT COUNTS (CTE `countable`): the pair's rows in either direction, created at or before `nowSec`, that
// an ordinary local agent wrote -- not urgent, not from a ranked sender (delivery-order.ts), no
// slash-qualified id on either side -- and that come AFTER the pair's last human turn. Every status
// counts: a delivered, done or failed row spent the budget exactly like a pending one, and a row held by
// this budget (the failed one with PAIR_BUDGET_HELD_PREFIX) is itself an ordinary row of the pair. Normal
// and HIGH both count; the hourly high budget (countHighForPairSince) is a separate rule. There is no
// content-based exemption (a completion report is a message like any other), and stop_authorized /
// affects_current_work do not exempt a row either.
//
// THE HUMAN TURN (CTE `last_human`): the newest row one of the human sender ids wrote to EITHER endpoint
// of the pair. Those ids are rankedSenders() without 'system': the owner from the dashboard, a coordinator
// handoff, the enabled voice channel, the companion -- read from the stored id, never inferred from
// content, origin_note, priority or urgent. Creation is the turn, whatever the row's later status. A
// system notice is not a turn, and neither is an agent answering the owner: a turn is a human row COMING
// IN. With no such row the episode starts at the beginning of stored history. Rows of the same second are
// ordered by id, so a row stored before the human in that second is out of the episode and one stored
// after it is in.
//
// WHAT COMES BACK: `count`, the countable rows created at or after `sinceSec` (the rolling window, both
// ends inclusive), and `heldInEpisode`, whether ANY countable row of the episode -- whatever its age, the
// window does not apply here -- is a held one. That second answer is what makes the main agent's notice
// exactly-once per episode without any in-memory state: the failed held row is the marker, and only a
// later human turn clears it.
export const PAIR_BUDGET_HELD_PREFIX = 'held: pair budget'

export function countPairMessagesSinceHumanTurn(from: string, to: string, sinceSec: number, nowSec: number): { count: number; heldInEpisode: boolean } {
  const ranked = rankedSenders()
  const human = ranked.filter((id) => id !== 'system')
  const slots = (ids: readonly string[]): string => ids.map(() => '?').join(', ')
  // rankedSenders() always holds 'system' and the fixed owner-channel ids, so neither list is empty here.
  // Should one ever be, `IN ()` is a syntax error; it degrades instead: a missing human list matches no
  // human row, a missing exempt list exempts nobody.
  const humanFrom = human.length > 0 ? `h.from_agent IN (${slots(human)})` : '0 = 1'
  const notRanked = ranked.length > 0 ? `AND m.from_agent NOT IN (${slots(ranked)})` : ''
  const row = db.prepare(`
    WITH last_human AS (
      SELECT h.created_at, h.id
      FROM agent_messages h
      WHERE ${humanFrom}
        AND h.to_agent IN (?, ?)
        AND h.created_at <= ?
      ORDER BY h.created_at DESC, h.id DESC
      LIMIT 1
    ),
    countable AS (
      SELECT m.created_at, m.status, m.result
      FROM agent_messages m
      LEFT JOIN last_human lh ON 1 = 1
      WHERE ((m.from_agent = ? AND m.to_agent = ?) OR (m.from_agent = ? AND m.to_agent = ?))
        AND m.created_at <= ?
        AND m.urgent = 0
        ${notRanked}
        AND instr(m.from_agent, '/') = 0 AND instr(m.to_agent, '/') = 0
        AND (lh.id IS NULL
          OR m.created_at > lh.created_at
          OR (m.created_at = lh.created_at AND m.id > lh.id))
    )
    SELECT count(CASE WHEN created_at >= ? THEN 1 END) AS count,
           coalesce(sum(status = 'failed' AND instr(coalesce(result, ''), ?) = 1), 0) > 0 AS held_in_episode
    FROM countable
  `).get(...human, from, to, nowSec, from, to, to, from, nowSec, ...ranked, sinceSec, PAIR_BUDGET_HELD_PREFIX) as { count: number; held_in_episode: number }
  return { count: row.count, heldInEpisode: row.held_in_episode === 1 }
}

// Last moment a PULL-delivery agent proved it is alive on the API, in epoch
// seconds (null = never). A pull agent has no session this install can watch,
// so "is anyone serving this queue?" has to be answered from its own API
// traffic instead of from a pane. The weakest honest evidence is a row it
// WROTE: sending a message requires its scoped token, so a from_agent row is
// proof of a live, authenticated client. It is deliberately not proof that it
// READ anything -- that is why the router only warns on staleness and never
// closes the row.
export function lastMessageFromAgentAt(agent: string): number | null {
  const row = db.prepare('SELECT MAX(created_at) AS ts FROM agent_messages WHERE from_agent = ?')
    .get(agent) as { ts: number | null } | undefined
  return row?.ts ?? null
}

// Status-guarded (pending only): the federation removal path bulk-fails
// pending rows CONCURRENTLY with an in-flight bridge send -- an unguarded
// UPDATE would flip such a row failed->delivered after the fact. If the row
// is no longer pending, this returns false and the caller must not record a
// result either.
export function markMessageDelivered(id: number): boolean {
  const now = Math.floor(Date.now() / 1000)
  return db.transaction(() => {
    const ok = db.prepare("UPDATE agent_messages SET status = 'delivered', delivered_at = ? WHERE id = ? AND status = 'pending'").run(now, id).changes > 0
    // HMACINBOUND1125: every delivery of a signed row counts against what the server granted (inbound_sig_log).
    if (ok) recordSignedDeliveryIfSigned(id)
    return ok
  })()
}

function recordSignedDeliveryIfSigned(id: number): void {
  db.prepare(
    `INSERT INTO inbound_sig_log (msg_id, delivered, allowed)
       SELECT id, 1, 1 FROM agent_messages WHERE id = ? AND inbound_sig IS NOT NULL
     ON CONFLICT(msg_id) DO UPDATE SET delivered = delivered + 1`,
  ).run(id)
}

// Freshness/supersession signal (SB hardening 2026-08-22): how many STRICTLY
// NEWER, non-failed messages from the same from->to pair exist at the moment
// this one is (finally) delivered. The queue delivers FIFO, but a target that
// was busy/absent for a while can receive a message describing an already-
// closed state while newer messages from the same sender (the actual current
// truth) sit further down the queue -- the "stale replay" that flipped a PROD
// DEPLOY-GO on 2026-08-22. This turns the id-ordering check that caught it from
// discipline (which tires) into a mechanical annotation on the delivered text.
//
// Higher id == strictly newer (monotonic autoincrement). 'failed' is excluded:
// a message that never reached the receiver cannot be "the current truth".
// idx_agent_messages_thread(from_agent, to_agent, created_at) seeks the query to
// the (from,to) partition on its two equality columns; `id > ?` and `status !=
// 'failed'` are NOT index bounds -- they filter every row of that partition
// (EXPLAIN QUERY PLAN confirms: only the two equalities use the index). Cheap
// today (a from->to partition is a few hundred rows), but it is a per-partition
// scan, not an id-bounded range. If a partition ever reaches tens of thousands,
// bound created_at too (the caller knows the delivered message's created_at) or
// add an (from_agent, to_agent, id) index.
export function countNewerMessagesFromSameSender(fromAgent: string, toAgent: string, msgId: number): number {
  const row = db.prepare(
    "SELECT COUNT(*) AS n FROM agent_messages WHERE from_agent = ? AND to_agent = ? AND id > ? AND status != 'failed'"
  ).get(fromAgent, toAgent, msgId) as { n: number }
  return row.n
}

// Batch form of the above for a LIST of rows: the JSON mailbox endpoints
// annotate every row they return, up to a full page of them.
//
// Not a loop over countNewerMessagesFromSameSender: that function is a
// per-partition scan (see the note above it), so calling it per row turns one
// list read into N scans of the same few partitions -- the classic N+1, and on
// the exact endpoint the dashboard polls. Instead we read each distinct
// (from_agent, to_agent) partition ONCE, from the oldest id we care about
// upward, and count in memory. Same answer, same 'failed'-excluded rule.
export function countNewerMessagesForRows(
  rows: { id: number; from_agent: string; to_agent: string }[],
): Map<number, number> {
  const out = new Map<number, number>()
  if (!rows.length) return out

  const partitions = new Map<string, { from: string; to: string; ids: number[] }>()
  for (const r of rows) {
    // \u0000 as the separator: an agent id cannot contain a NUL, so two
    // different (from, to) pairs can never collide into one key.
    const key = `${r.from_agent}\u0000${r.to_agent}`
    const p = partitions.get(key)
    if (p) p.ids.push(r.id)
    else partitions.set(key, { from: r.from_agent, to: r.to_agent, ids: [r.id] })
  }

  const stmt = db.prepare(
    "SELECT id FROM agent_messages WHERE from_agent = ? AND to_agent = ? AND id > ? AND status != 'failed' ORDER BY id"
  )
  for (const p of partitions.values()) {
    const oldest = Math.min(...p.ids)
    // Ascending ids of everything strictly newer than the oldest row of interest.
    const newerIds = (stmt.all(p.from, p.to, oldest) as { id: number }[]).map((r) => r.id)
    for (const id of p.ids) {
      // How many of those are strictly newer than THIS row: binary search for
      // the first index past `id`, the rest of the array is the answer.
      let lo = 0
      let hi = newerIds.length
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (newerIds[mid] <= id) lo = mid + 1
        else hi = mid
      }
      out.set(id, newerIds.length - lo)
    }
  }
  return out
}

// Per-agent backlog: how many messages are waiting, and how old the oldest one
// is. The queue only surfaces when somebody opens a pane and notices, which is
// how an 18-row backlog went unseen on 2026-07-27 and got mistaken for data
// loss. Age matters more than count: three messages from a minute ago is a busy
// agent working normally, one message from two hours ago is an agent that is
// never going to pick it up.
export type AgentBacklog = { agent: string; pending: number; oldestAgeSeconds: number }

export function getPendingBacklogByAgent(agent?: string): AgentBacklog[] {
  // Az `agent` szures SZERVER-oldalon: enelkul a hivo a TELJES flotta backlogjat kapta,
  // es a sajatjanak olvashatta. Ugyanaz a hibaosztaly, mint a /api/kanban `agent=`-je.
  const now = Math.floor(Date.now() / 1000)
  const rows = db.prepare(
    `SELECT to_agent AS agent, COUNT(*) AS pending, MIN(created_at) AS oldest
       FROM agent_messages
      WHERE status = 'pending'${agent ? ' AND to_agent = ?' : ''}
      GROUP BY to_agent`,
  ).all(...(agent ? [agent] : [])) as { agent: string; pending: number; oldest: number }[]
  return rows
    .map(r => ({ agent: r.agent, pending: r.pending, oldestAgeSeconds: Math.max(0, now - r.oldest) }))
    // oldest-first: whoever has been waiting longest is the one worth looking at
    .sort((a, b) => b.oldestAgeSeconds - a.oldestAgeSeconds)
}

/**
 * What a sender needs to know at the moment they send: how far back of the
 * queue this message just landed, and roughly how long that queue takes.
 *
 * WHY THIS EXISTS (2026-08-20, measured). The router can only tmux-inject into
 * an IDLE gap in the recipient's pane, so a busy agent's queue drains at
 * whatever rate its turns end -- nothing to do with how fast we post. Measured
 * that day from the main agent to a busy sub-agent: six consecutive messages
 * took 51, 94, 97, 86, 82 and 81 minutes to arrive, ~7-9 minutes apart, while the sender saw only
 * `{"id":N,"status":"pending"}` and read it as "sent". Two agents ended up
 * measuring the same production database in the same two minutes because
 * neither knew the other's instruction was still 80 minutes from landing.
 *
 * The backlog endpoint already existed -- and that was exactly the problem: it
 * had to be ASKED. The sender decides whether to send the NEXT message at the
 * moment they get this response, so the number belongs HERE, where it cannot
 * be forgotten. (A fix that depends on someone remembering something is not
 * a fix.)
 *
 * Deliberately NOT a refusal above some threshold: an urgent message must be
 * able to get through. The goal is visibility, not prohibition.
 */
export interface RecipientQueueState {
  /** Pending messages ahead of, and including, the one just created. */
  queueDepth: number
  /** Age of the oldest pending message for this recipient, in seconds. */
  oldestPendingSec: number
  /**
   * Median created -> delivered latency over this recipient's recent
   * deliveries, in seconds. NULL when there is no delivery history to measure:
   * a 0 here would read as "arrives instantly", which is the opposite of what
   * "we don't know yet" means.
   */
  estimatedDelaySec: number | null
}

/** How many recent deliveries the latency estimate is drawn from. */
const QUEUE_LATENCY_SAMPLE = 10

/**
 * The newest QUEUE_LATENCY_SAMPLE deliveries to one recipient. Exported so the
 * test can check the plan of THIS statement (idx_agent_messages_delivered), not
 * of a copy that could drift from it.
 */
export const RECIPIENT_LATENCY_SQL = `SELECT (delivered_at - created_at) AS latency
       FROM agent_messages
      WHERE to_agent = ? AND delivered_at IS NOT NULL AND delivered_at >= created_at
      ORDER BY delivered_at DESC
      LIMIT ?`

export function getRecipientQueueState(toAgent: string): RecipientQueueState {
  const now = Math.floor(Date.now() / 1000)
  const pending = db.prepare(
    `SELECT COUNT(*) AS n, MIN(created_at) AS oldest
       FROM agent_messages
      WHERE status = 'pending' AND to_agent = ?`,
  ).get(toAgent) as { n: number; oldest: number | null }

  // Median, not mean: one message that sat overnight because the agent was
  // offline would drag a mean far past anything the sender will actually
  // experience.
  const latencies = db.prepare(RECIPIENT_LATENCY_SQL)
    .all(toAgent, QUEUE_LATENCY_SAMPLE) as { latency: number }[]

  let estimatedDelaySec: number | null = null
  if (latencies.length > 0) {
    const sorted = latencies.map(r => r.latency).sort((a, b) => a - b)
    const mid = Math.floor(sorted.length / 2)
    estimatedDelaySec = sorted.length % 2 === 1
      ? sorted[mid]
      : Math.round((sorted[mid - 1] + sorted[mid]) / 2)
  }

  return {
    queueDepth: pending.n,
    oldestPendingSec: pending.oldest === null ? 0 : Math.max(0, now - pending.oldest),
    estimatedDelaySec,
  }
}

// The queue state the context guard's restart notice reports for one agent:
// rows still pending (the router delivers them into the fresh session) and rows
// that failed since `failedSinceEpoch` (the router does not retry those).
export function countRestartQueueState(agent: string, failedSinceEpoch: number): { pending: number; failed: number } {
  const pending = db.prepare(
    "SELECT COUNT(*) AS c FROM agent_messages WHERE status = 'pending' AND to_agent = ?",
  ).get(agent) as { c: number }
  const failed = db.prepare(
    "SELECT COUNT(*) AS c FROM agent_messages WHERE status = 'failed' AND to_agent = ? AND completed_at > ?",
  ).get(agent, failedSinceEpoch) as { c: number }
  return { pending: pending.c, failed: failed.c }
}

// F9: delivered rows not yet seen, delivered at or after `sinceSec`, that did
// reach a recipient (rows closed without delivery are excluded).
export function listDeliveredUnseen(sinceSec: number): Array<{ id: number; to_agent: string; from_agent: string }> {
  return db.prepare(
    `SELECT id, to_agent, from_agent FROM agent_messages
      WHERE status IN ('delivered', 'done') AND seen_at IS NULL
        AND delivered_at IS NOT NULL AND delivered_at >= ?
        AND (result IS NULL OR result NOT LIKE ?)
      ORDER BY id ASC`,
  ).all(sinceSec, `${CLOSED_WITHOUT_DELIVERY_PREFIX}%`) as Array<{ id: number; to_agent: string; from_agent: string }>
}

// F9: set seen_at once; a row that already has one keeps it.
export function markMessagesSeen(ids: number[], nowSec: number): number {
  if (!ids.length) return 0
  const stmt = db.prepare('UPDATE agent_messages SET seen_at = ? WHERE id = ? AND seen_at IS NULL')
  const run = db.transaction((rows: number[]) => {
    let n = 0
    for (const id of rows) n += stmt.run(nowSec, id).changes
    return n
  })
  return run(ids)
}

// Close a pending backlog that is NOT going to be delivered -- stale rows an
// operator does not want the router to replay (an old thank-you note, a legal
// warning whose content has since changed). Separate from markMessageDelivered
// because the two mean opposite things: one records that a message went out,
// this one records that it never will. Both leave a timestamp, and this one
// leaves a reason, so the log can still answer "was this actually delivered?"
// afterwards. Without it the only way to clear a backlog is raw SQL, which is
// how the queue got 24 rows claiming delivery they never had.
export function closeMessagesWithoutDelivery(ids: number[], reason: string): number {
  if (!ids.length) return 0
  const now = Math.floor(Date.now() / 1000)
  const note = `${CLOSED_WITHOUT_DELIVERY_PREFIX}: ${reason}`
  const stmt = db.prepare(
    `UPDATE agent_messages SET status = 'delivered', delivered_at = ?, result = ?
      WHERE id = ? AND status = 'pending'`,
  )
  const run = db.transaction((rows: number[]) => {
    let n = 0
    for (const id of rows) {
      const c = stmt.run(now, note, id).changes
      // HMACINBOUND1125: a row closed without delivery is used up too, so a raw UPDATE back to pending cannot revive
      // it with the owner's voice or its flags.
      if (c) recordSignedDeliveryIfSigned(id)
      n += c
    }
    return n
  })
  return run(ids)
}

// Supplementary result text WITHOUT a status change. The federation bridge
// records the peer-assigned id on delivered rows ("fed:<peer>:<remote id>")
// so a cross-system message can be traced without a schema migration.
export function setMessageResult(id: number, result: string): boolean {
  return db.prepare('UPDATE agent_messages SET result = ? WHERE id = ?').run(result, id).changes > 0
}

// Bulk-fail PENDING federated (slash-qualified to_agent) messages -- the
// deterministic counterpart of the bridge's drip-fail on disable/removal.
// ONE statement (claimPendingForAgent idiom: no SELECT-then-UPDATE window).
// pending only: delivered/done/failed rows are conversation history.
// Per-peer scoping compares the exact prefix segment via instr/substr -- a
// LIKE pattern would treat '_' in a peer id as a wildcard ('te_dor' purging
// 'teodor'). lower() on both sides: system ids are case-insensitive, and rows
// written before the lowercase normalization may carry an uppercase prefix
// that must still be purged with its peer (ASCII-only lower() is fine -- the
// id charset is [a-zA-Z0-9_-]).
export function failPendingFederatedMessages(peerId: string | undefined, reason: string): number[] {
  const now = Math.floor(Date.now() / 1000)
  const rows = peerId === undefined
    ? db.prepare(
        `UPDATE agent_messages SET status = 'failed', result = ?, completed_at = ?
           WHERE status = 'pending' AND instr(to_agent, '/') > 0
         RETURNING id`,
      ).all(reason, now) as Array<{ id: number }>
    : db.prepare(
        `UPDATE agent_messages SET status = 'failed', result = ?, completed_at = ?
           WHERE status = 'pending' AND instr(to_agent, '/') > 0
             AND lower(substr(to_agent, 1, instr(to_agent, '/') - 1)) = lower(?)
         RETURNING id`,
      ).all(reason, now, peerId) as Array<{ id: number }>
  return rows.map((r) => r.id)
}

// Atomically CLAIM (pending -> delivered) the oldest `limit` pending messages
// for an agent, returning the claimed rows. A SINGLE `UPDATE ... WHERE
// status='pending' RETURNING` (NOT a SELECT-then-UPDATE) so two concurrent
// drains can never double-claim the same message (-> no ghost double-delivery).
// It backed the main-agent inbox PULL model until drain-inbox moved to
// reserve/ack (reserveInboxForAgent + acknowledgeInboxForAgent): a claim marks
// the rows delivered before the hook has printed them, so a hook that times out
// loses them. No production caller since; kept for its tests and as the
// reference delivery order the reserve reproduces.
export function claimPendingForAgent(toAgent: string, limit: number): AgentMessage[] {
  const now = Math.floor(Date.now() / 1000)
  const rank = deliveryRankSql()
  const rows = db.prepare(
    `UPDATE agent_messages SET status = 'delivered', delivered_at = ?, seen_at = COALESCE(seen_at, ?)
       WHERE id IN (
         SELECT id FROM agent_messages
         WHERE to_agent = ? AND status = 'pending'
         ORDER BY ${rank.sql} DESC, created_at ASC, id ASC
         LIMIT ?
       )
     RETURNING id, from_agent, to_agent, content, status, result, created_at, delivered_at, seen_at, completed_at, priority, urgent, stop_authorized, redelivered_at, affects_current_work, inbound_sig`,
  ).all(now, now, toAgent, ...rank.params, limit) as AgentMessage[]
  // RETURNING row order is unspecified; restore the delivery order (card ad771121: high first, then
  // FIFO with id as the tiebreaker for same-second inserts). HMACINBOUND1125: untrusted flags neutralized first.
  return withTrustedFlags(rows).sort(compareDeliveryOrder)
}

// Reserve (NOT claim) up to `limit` pending rows for `toAgent`: the rows stay 'pending' with delivered_at,
// seen_at and the signed-delivery counter untouched, and a lease per row (inbox_delivery_leases) keeps every
// other reservation off them for INBOX_DELIVERY_LEASE_SECONDS. The receipt comes back to the caller, only
// its SHA-256 is stored, and acknowledgeInboxForAgent is what turns a live receipt into the delivery. A pull
// that dies before acknowledging therefore leaves the rows pending; the lease expires and they come round again
// with redelivered_at set on the returned object. Replaces the destructive claimPendingForAgent on the main pull
// path; the lease rows are the only thing this writes.
export function reserveInboxForAgent(toAgent: string, limit: number): InboxReservation {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new RangeError('limit must be an integer between 1 and 100')
  const rank = deliveryRankSql()
  return db.transaction(() => {
    const nowSeconds = Math.floor(Date.now() / 1000)
    // (a) leases left behind by a row that is gone or no longer pending are worth nothing.
    db.prepare(
      `DELETE FROM inbox_delivery_leases
         WHERE NOT EXISTS (SELECT 1 FROM agent_messages m WHERE m.id = inbox_delivery_leases.message_id AND m.status = 'pending')`,
    ).run()
    // (b) pending rows of this recipient that no live lease holds, in the delivery order of the legacy claim.
    const rows = db.prepare(
      `SELECT id, from_agent, to_agent, content, status, result, created_at, delivered_at, seen_at, completed_at, priority, urgent, stop_authorized, redelivered_at, affects_current_work, inbound_sig
         FROM agent_messages m
        WHERE m.to_agent = ? AND m.status = 'pending'
          AND NOT EXISTS (
            SELECT 1 FROM inbox_delivery_leases l
             WHERE l.message_id = m.id AND l.expires_at > ? AND l.expires_at <= ?
          )
        ORDER BY ${rank.sql} DESC, m.created_at ASC, m.id ASC
        LIMIT ?`,
    ).all(toAgent, nowSeconds, nowSeconds + INBOX_DELIVERY_LEASE_SECONDS, ...rank.params, limit) as AgentMessage[]
    // (c) nothing to reserve: no receipt, no lease written.
    if (rows.length === 0) return { messages: [], receipt: null }
    // (d) the receipt itself is never stored, only its hash.
    const receipt = randomBytes(32).toString('hex')
    const receiptHash = inboxReceiptHash(receipt)
    const upsert = db.prepare(
      `INSERT INTO inbox_delivery_leases (message_id, recipient, receipt_hash, expires_at, attempt)
       VALUES (?, ?, ?, ?, 1)
       ON CONFLICT(message_id) DO UPDATE SET attempt = attempt + 1, receipt_hash = excluded.receipt_hash,
         expires_at = excluded.expires_at`,
    )
    for (const m of rows) upsert.run(m.id, toAgent, receiptHash, nowSeconds + INBOX_DELIVERY_LEASE_SECONDS)
    const attempts = new Map(
      (db.prepare(
        `SELECT message_id, attempt FROM inbox_delivery_leases
          WHERE recipient = ? AND receipt_hash = ? AND expires_at > ?`,
      ).all(toAgent, receiptHash, nowSeconds) as { message_id: number; attempt: number }[]).map((l) => [l.message_id, l.attempt]),
    )
    // SQL ranked the rows already, but the order is restored like the legacy claim does it (trusted flags first).
    const messages = withTrustedFlags(rows).sort(compareDeliveryOrder).map((m) =>
      // A row reserved again after its previous lease lapsed: the freshness marker, on the returned object only
      // (the stored redelivered_at stays what it was, and the signed fields are not touched).
      (attempts.get(m.id) ?? 1) >= 2 ? { ...m, redelivered_at: nowSeconds } : m,
    )
    return { messages, receipt }
  })()
}

// Acknowledge a reservation: every row of this recipient that the receipt currently holds (live lease, row still
// 'pending') is delivered exactly as the legacy claim delivered it -- status 'delivered', delivered_at and
// seen_at, one signed-delivery count -- and its lease is removed. Returns how many rows that was. An unknown,
// repeated, superseded or expired receipt, or one that belongs to another recipient, returns 0 and writes
// nothing. The receipt is an opaque secret: it is never logged, here or by the hash.
export function acknowledgeInboxForAgent(toAgent: string, receipt: string): number {
  if (!RECEIPT_HASH_RE.test(receipt)) return 0
  return db.transaction(() => {
    const nowSeconds = Math.floor(Date.now() / 1000)
    const ids = db.prepare(
      `SELECT l.message_id FROM inbox_delivery_leases l
         JOIN agent_messages m ON m.id = l.message_id
        WHERE l.recipient = ? AND l.receipt_hash = ? AND l.expires_at > ?
          AND m.status = 'pending' AND m.to_agent = ?
        ORDER BY m.id ASC`,
    ).all(toAgent, inboxReceiptHash(receipt), nowSeconds, toAgent) as { message_id: number }[]
    let delivered = 0
    for (const { message_id } of ids) {
      // The pending guard keeps a row closed meanwhile (done / failed) as it was closed.
      const ok = db.prepare(
        "UPDATE agent_messages SET status = 'delivered', delivered_at = ?, seen_at = COALESCE(seen_at, ?) WHERE id = ? AND status = 'pending' AND to_agent = ?",
      ).run(nowSeconds, nowSeconds, message_id, toAgent).changes > 0
      if (!ok) continue
      recordSignedDeliveryIfSigned(message_id)
      db.prepare('DELETE FROM inbox_delivery_leases WHERE message_id = ?').run(message_id)
      delivered++
    }
    return delivered
  })()
}

export function markMessageDone(id: number, result?: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  // COALESCE: some done-transitions skip the delivered step entirely (e.g. a
  // still-pending row marked done directly via PUT), so backfill delivered_at
  // only when it was never set -- don't clobber a real earlier delivery time.
  return db.prepare("UPDATE agent_messages SET status = 'done', result = ?, completed_at = ?, delivered_at = COALESCE(delivered_at, ?) WHERE id = ?").run(result ?? null, now, now, id).changes > 0
}

export function markMessageFailed(id: number, error?: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  return db.prepare("UPDATE agent_messages SET status = 'failed', result = ?, completed_at = ? WHERE id = ?").run(error ?? null, now, id).changes > 0
}

// The result text the router stores when it abandons a message because the
// target session was absent for the whole retry window.
export const ABANDONED_SESSION_ABSENT = 'Abandoned: target session absent for full retry window'

export interface RequeueAbandonedOpts { maxAgeSec?: number; cap?: number; now?: number }

// A "card anchor": a bracketed card id inside a handoff's content, e.g.
// "[ABCDEF1234] deploy PROD". The id must look like a card id -- uppercase
// letters and digits, 6-40 characters, at least one digit: plain bracketed
// words ([HOLD], [URGENT]) are tags, not cards, and would match far too much
// traffic to mean anything. Returned WITH the brackets, distinct, in order of
// first appearance.
const CARD_ANCHOR_RE = /\[([A-Z][A-Z0-9]{5,39})\]/g

export function cardAnchors(content: string | null | undefined): string[] {
  if (!content) return []
  const anchors: string[] = []
  for (const match of content.matchAll(CARD_ANCHOR_RE)) {
    // a card id always has a digit in it, so [URGENT]-style tags stay out
    if (/[0-9]/.test(match[1]) && !anchors.includes(match[0])) anchors.push(match[0])
  }
  return anchors
}

// REPLAYNOENVELOPE1114: the SQL guard both requeue selectors share. A stop or an urgent message only means
// something at the time it was sent, so neither selector ever puts one back. Unqualified on purpose: it is used in
// the selectors' outer WHERE (one table there, so the columns are the row's own) and in their guarded UPDATEs.
export const REQUEUE_NEVER_STOP_OR_URGENT_SQL = 'stop_authorized = 0 AND urgent = 0'

// Put an agent's messages that were abandoned while its session was down back
// in its queue. Each row is revived at most once (requeued_at), so a row that
// is abandoned again stays failed and does not re-notify. A row carrying a
// delivered_at was delivered or closed before something overwrote it to failed,
// and is never revived. Stop and urgent rows are never revived either: they
// only meant something at the time they were sent. A row is also left failed
// when the sender has moved on -- either the same sender wrote the same
// recipient anything after the abandon, or it wrote a NEWER message to any
// recipient carrying one of the row's card anchors (a bracketed id matching
// /\[([A-Z][A-Z0-9]{5,39})\]/g with a digit in it): the card was re-sent or
// re-delegated elsewhere, and reviving the old copy would duplicate the work.
// The window (24 hours by default) and the cap (20 by default) bound the
// backlog as a whole: of the eligible rows the newest `cap` are revived and
// every remaining one is marked requeue_skipped_at and stays failed for good.
// The rows themselves go back to 'pending' (not copies), so delivery shows
// their real age. Returns the requeued ids, oldest first.
export function requeueAbandonedForAgent(agent: string, opts: RequeueAbandonedOpts = {}): number[] {
  type AbandonedRow = { id: number; from_agent: string; content: string | null; since_ts: number }
  return requeueWithCap<AbandonedRow>(agent, opts, 24 * 3600, 'abandoned messages over the requeue cap stay failed', (now, since) => {
    const rows = db.prepare(
      `SELECT m.id, m.from_agent, m.content, COALESCE(m.completed_at, m.created_at) AS since_ts FROM agent_messages m
       WHERE m.to_agent = ? AND m.status = 'failed' AND m.result = ? AND m.created_at >= ?
         AND m.requeued_at IS NULL AND m.requeue_skipped_at IS NULL AND m.delivered_at IS NULL
         AND ${REQUEUE_NEVER_STOP_OR_URGENT_SQL}
         AND NOT EXISTS (
           SELECT 1 FROM agent_messages n
           WHERE n.from_agent = m.from_agent AND n.to_agent = m.to_agent
             AND n.id > m.id AND n.created_at >= COALESCE(m.completed_at, m.created_at)
         )
       ORDER BY m.created_at DESC, m.id DESC`
    ).all(agent, ABANDONED_SESSION_ABSENT, since) as AbandonedRow[]
    // The card-anchor half of "moved on". instr, not LIKE: LIKE is
    // case-insensitive for ASCII in SQLite, and [abcdef1234] is a different
    // card from [ABCDEF1234].
    const anchorSentOn = db.prepare(
      'SELECT 1 FROM agent_messages n WHERE n.from_agent = ? AND n.id > ? AND n.created_at >= ? AND instr(n.content, ?) > 0 LIMIT 1'
    )
    const revive = db.prepare(
      "UPDATE agent_messages SET status = 'pending', result = NULL, completed_at = NULL, delivered_at = NULL, requeued_at = ? WHERE id = ? AND status = 'failed' AND result = ? AND requeued_at IS NULL AND delivered_at IS NULL"
    )
    const skip = db.prepare(
      "UPDATE agent_messages SET requeue_skipped_at = ? WHERE id = ? AND status = 'failed' AND result = ? AND requeued_at IS NULL AND requeue_skipped_at IS NULL AND delivered_at IS NULL"
    )
    return {
      rows,
      // an anchor-blocked row is neither revived nor marked: the cap must
      // count only rows the sender has NOT moved on from
      exclude: (m) => cardAnchors(m.content).some(a => anchorSentOn.get(m.from_agent, m.id, m.since_ts, a)),
      revive: (m) => revive.run(now, m.id, ABANDONED_SESSION_ABSENT).changes === 1,
      skip: (m) => skip.run(now, m.id, ABANDONED_SESSION_ABSENT).changes === 1,
    }
  })
}

// What a selector hands the shared cap loop: its base set NEWEST FIRST, an optional per-row exclusion (a row
// excluded is neither revived nor marked, and does not count against the cap), and its two guarded writes, each
// returning true only when it changed the row.
interface RequeuePlan<R extends { id: number }> {
  rows: R[]
  exclude?: (row: R) => boolean
  revive: (row: R) => boolean
  skip: (row: R) => boolean
}

// The part requeueAbandonedForAgent and requeueDeliveredOpenForAgent share: the options defaulting and guard
// (nothing at all for cap <= 0 or maxAgeSec <= 0), one transaction, and the cap loop: of the selected rows the newest
// `cap` are revived, every remaining one is marked skipped (requeue_skipped_at) for good, one info line names the
// skipped ids, and the revived ids come back OLDEST first. `build` gets `now` and the window start (now - maxAgeSec)
// and runs inside the transaction.
function requeueWithCap<R extends { id: number }>(
  agent: string,
  opts: RequeueAbandonedOpts,
  defaultMaxAgeSec: number,
  skippedLogMsg: string,
  build: (now: number, since: number) => RequeuePlan<R>,
): number[] {
  const maxAgeSec = opts.maxAgeSec ?? defaultMaxAgeSec
  const cap = opts.cap ?? 20
  const now = opts.now ?? Math.floor(Date.now() / 1000)
  if (cap <= 0 || maxAgeSec <= 0) return []
  return db.transaction(() => {
    const plan = build(now, now - maxAgeSec)
    const kept: number[] = []
    const skipped: number[] = []
    for (const m of plan.rows) {
      if (plan.exclude?.(m)) continue
      if (kept.length < cap) {
        if (plan.revive(m)) kept.push(m.id)
      } else if (plan.skip(m)) {
        skipped.push(m.id)
      }
    }
    if (skipped.length) logger.info({ agent, skipped: skipped.length, ids: skipped }, skippedLogMsg)
    // Selected newest first by created_at; hand them back oldest first.
    return kept.reverse()
  })()
}

export type RequeueDeliveredOpenOpts = RequeueAbandonedOpts

// REPLAYNOENVELOPE1114: after a sub-agent's session was restarted (scripts/watchdog.sh, through
// POST /api/agents/:name/redeliver-open), put the rows the old session was handed and did not close back in the
// queue, so the router delivers them again through its normal envelope. The row set:
// delivered, not completed, created inside the window (2 hours by default, the old replay script's window), not
// from `system` (an old directive must never reach a fresh session again), never put back before by either
// selector (requeued_at, requeue_skipped_at), and not a stop or urgent row.
// seen_at is NOT looked at, on purpose (review of #2755): the watchdog starts a FRESH session, with no
// conversation to continue, so a seen mark only says the row reached a transcript that is gone. A row the old
// session saw and was still working on is exactly the one that must come back; with a seen filter the usual case
// would put nothing back (measured on the live queue that day: the open delivered rows of two hours were all
// seen). The row keeps its old seen_at (it is set once), so after this the mark refers to the previous session.
// The contract: every row put back is flagged (redelivered_at, shown in the envelope), goes back at most once,
// and a closed row is never touched.
// Of these the newest `cap` (20 by default) go back to 'pending' with requeued_at and redelivered_at set to now;
// delivered_at stays as it was (the router overwrites it when it delivers). Each UPDATE repeats the guards, so a row
// that changed in the meantime is left alone. The rest are marked requeue_skipped_at. Once per row: a second call
// puts nothing back. Returns the ids put back, oldest first.
//
// DELIBERATE DIFFERENCE from requeueAbandonedForAgent: the "sender has moved on" exclusion (a newer message from
// the same sender to the same recipient, or a newer message carrying the row's card anchor) is NOT applied here.
// In the abandoned case the sender was told the handoff failed, so a newer message means it re-sent. Here the
// sender was told nothing; a newer message is just the next message of the conversation, and dropping the earlier
// one would lose it silently. Supersession is shown to the reader by the existing freshness note instead.
export function requeueDeliveredOpenForAgent(agent: string, opts: RequeueDeliveredOpenOpts = {}): number[] {
  return requeueWithCap(agent, opts, 2 * 3600, 'delivered open messages over the redelivery cap are not put back', (now, since) => {
    const rows = db.prepare(
      `SELECT m.id FROM agent_messages m
       WHERE m.to_agent = ? AND m.status = 'delivered' AND m.completed_at IS NULL
         AND m.created_at >= ? AND m.from_agent != 'system'
         AND m.requeued_at IS NULL AND m.requeue_skipped_at IS NULL
         AND ${REQUEUE_NEVER_STOP_OR_URGENT_SQL}
       ORDER BY m.created_at DESC, m.id DESC`
    ).all(agent, since) as { id: number }[]
    const guards = `status = 'delivered' AND completed_at IS NULL AND from_agent != 'system' AND requeued_at IS NULL AND requeue_skipped_at IS NULL AND ${REQUEUE_NEVER_STOP_OR_URGENT_SQL}`
    const revive = db.prepare(
      `UPDATE agent_messages SET status = 'pending', requeued_at = ?, redelivered_at = ? WHERE id = ? AND ${guards}`
    )
    const skip = db.prepare(
      `UPDATE agent_messages SET requeue_skipped_at = ? WHERE id = ? AND ${guards}`
    )
    // HMACINBOUND1125: this server re-queue is a granted redelivery, so a signed row it puts back may speak once more
    // (a raw UPDATE back to pending has no such grant and is caught as a replay).
    const grant = db.prepare('UPDATE inbound_sig_log SET allowed = allowed + 1 WHERE msg_id = ?')
    return {
      rows,
      revive: (m) => {
        if (revive.run(now, now, m.id).changes !== 1) return false
        grant.run(m.id)
        return true
      },
      skip: (m) => skip.run(now, m.id).changes === 1,
    }
  })
}

// Close a message that is still OPEN (pending or delivered), atomically: the
// status check and the write are one UPDATE, so of two concurrent closes only
// one changes the row. Used by the PUT /api/messages/:id route, where a second
// close of an already-closed row used to overwrite its result and send a
// second completion report in the recipient's name. The router keeps the
// unguarded markMessageDone/markMessageFailed above for its own transitions.
export function closeOpenMessage(id: number, status: 'done' | 'failed', result?: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  const sql = status === 'done'
    ? "UPDATE agent_messages SET status = 'done', result = ?, completed_at = ?, delivered_at = COALESCE(delivered_at, ?) WHERE id = ? AND status NOT IN ('done', 'failed')"
    : "UPDATE agent_messages SET status = 'failed', result = ?, completed_at = ? WHERE id = ? AND status NOT IN ('done', 'failed')"
  const args = status === 'done' ? [result ?? null, now, now, id] : [result ?? null, now, id]
  return db.prepare(sql).run(...args).changes > 0
}

// The close a SUB-AGENT token may perform (auth-gate.ts, AGENT_TOKENS),
// enforced in the write itself: closeOpenMessage plus `to_agent = recipient`,
// one statement, so nothing can slip between a check and the update. The
// gate's to_agent lookup runs before the route awaits the rest of its work;
// a write guarded by `id` alone would let a PUT pre-armed on the NEXT id close
// another agent's message the moment it is created. Returns false when 0 rows
// changed; the caller then creates NO completion report. The main-token path
// keeps closeOpenMessage unchanged.
export function closeMessageAsRecipient(id: number, recipient: string, status: 'done' | 'failed', result?: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  const sql = status === 'done'
    ? "UPDATE agent_messages SET status = 'done', result = ?, completed_at = ?, delivered_at = COALESCE(delivered_at, ?) WHERE id = ? AND to_agent = ? AND status NOT IN ('done', 'failed')"
    : "UPDATE agent_messages SET status = 'failed', result = ?, completed_at = ? WHERE id = ? AND to_agent = ? AND status NOT IN ('done', 'failed')"
  const args = status === 'done' ? [result ?? null, now, now, id, recipient] : [result ?? null, now, id, recipient]
  return db.prepare(sql).run(...args).changes > 0
}

// The close a PEER'S completion receipt performs on the row WE sent it (routes/federation.ts,
// applyFederatedReceipt). The peer names our id, so the id alone is a claim: the write
// itself requires that the row was addressed to THIS peer (`to_agent` = '<peer>/<agent>',
// case-insensitive on the system: validateInboxPayload stores it lowercase now, but rows
// written before that normalization may carry an uppercase prefix, see
// failPendingFederatedMessages), that a LOCAL agent sent it (no '/' in from_agent: a peer's
// own row relayed through us is not ours to close), and that it is still open. One
// statement, like closeMessageAsRecipient, so nothing slips between a check and the update.
//
// The peer's text is NOT written into `result`. That field carries the bridge's
// "fed:<peer>:<remote id>" trace (setMessageResult), and for local rows only local
// recipients write it; peer-controlled text there would reach our sending agent without the
// federation framing the inbound receipt message gets. The receipt body is already
// delivered as that message, so the row only gains a pointer to it:
// "<existing result> receipt:<receipt message id>". Returns false when 0 rows changed.
export function closeOutboundByFederatedReceipt(id: number, peerId: string, status: 'done' | 'failed', receiptMessageId: number): boolean {
  const now = Math.floor(Date.now() / 1000)
  const prefix = `${peerId.toLowerCase()}/`
  const pointer = `receipt:${receiptMessageId}`
  const guard = "id = ? AND lower(substr(to_agent, 1, ?)) = ? AND instr(from_agent, '/') = 0 AND status NOT IN ('done', 'failed')"
  const resultExpr = "CASE WHEN result IS NULL OR result = '' THEN ? ELSE result || ' ' || ? END"
  const sql = status === 'done'
    ? `UPDATE agent_messages SET status = 'done', result = ${resultExpr}, completed_at = ?, delivered_at = COALESCE(delivered_at, ?) WHERE ${guard}`
    : `UPDATE agent_messages SET status = 'failed', result = ${resultExpr}, completed_at = ? WHERE ${guard}`
  const args = status === 'done'
    ? [pointer, pointer, now, now, id, prefix.length, prefix]
    : [pointer, pointer, now, id, prefix.length, prefix]
  return db.prepare(sql).run(...args).changes > 0
}

// Status-guarded fail for the federation bridge's terminal branches: it must
// only fire (and only bounce a failure notice) when THIS call actually closed
// a still-pending row. The unguarded markMessageFailed above would also
// "succeed" on a row a concurrent disable/removal purge already failed
// (result/completed_at change -> changes>0), producing a spurious second
// notice. The drain-inbox path calls the unguarded markMessageFailed for a
// reserved row whose from_agent cannot be framed; a reservation does not change
// the status, so that row is still 'pending' and is failed like any pending row.
export function markPendingFederatedFailed(id: number, error: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  return db.prepare("UPDATE agent_messages SET status = 'failed', result = ?, completed_at = ? WHERE id = ? AND status = 'pending'").run(error, now, id).changes > 0
}

// The same status guard for the router's ABANDONED write: it may only fail a
// row that is still pending. The router decides from the pending snapshot it
// took at the top of the tick, with awaits in between, so a PUT
// /api/messages/<id> close can land first; the unguarded markMessageFailed
// would then overwrite that close with failed + abandoned, and a handoff that
// HAD landed would read as abandoned. Returns false on such a row, so the
// caller skips the sender's failure notice, which must only follow a close
// THIS call performed.
export function markPendingMessageFailed(id: number, error: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  return db.prepare("UPDATE agent_messages SET status = 'failed', result = ?, completed_at = ? WHERE id = ? AND status = 'pending'").run(error, now, id).changes > 0
}

export function listAgentMessages(limit = 50): AgentMessage[] {
  return db.prepare('SELECT * FROM agent_messages ORDER BY created_at DESC LIMIT ?').all(limit) as AgentMessage[]
}

// --- Context-restart gate helpers -------------------------------------------

export interface DispatchedPendingStats {
  /** Count of messages sent by fromAgent with status pending|delivered, within staleCutoffMs. */
  count: number
  /** Any messages sent by fromAgent that WOULD have blocked but are beyond staleCutoffMs. */
  hasStale: boolean
}

/**
 * Check how many outbound messages this agent dispatched that have not yet
 * received a result (status pending or delivered), separating live (within
 * staleCutoffMs) from stale (beyond it). Used by the context-restart gate.
 *
 * Completion reports are excluded. Closing an inbound message auto-creates an
 * `[Eredmény] msg_id:<n> status:<s>` message back to the sender (see the PUT
 * /api/messages/:id route, which uses this same prefix to avoid ping-pong).
 * Those are notifications, not dispatched work: nobody is expected to answer
 * them, and they are never marked done, so they accumulate. Counting them made
 * a busy agent permanently ineligible for a soft restart -- on 2026-08-12 the
 * gate reported 11 blocking messages for the main agent and several were its
 * own acknowledgements.
 *
 * Self-addressed rows are excluded for the same reason, one level in: an alert
 * the agent writes to itself is not delegated work and can never come back and
 * clear. Counting them deadlocked the gate against its own persistent-block
 * alert -- blocked, alert, pending count 1, still blocked, and the alert re-sent
 * every alert interval. Measured live on 2026-08-11.
 */
export const COMPLETION_REPORT_PREFIX = '[Eredmény]'

/**
 * origin_note stamped on the restart gate's persistent-block alert. Shared so
 * the writer and the counter that must ignore it cannot drift apart -- the
 * defect this constant closes was exactly a string agreement that did not exist.
 */
export const GATE_ALERT_ORIGIN_NOTE = 'context-restart-gate persistent-block alert'

/**
 * Prefix the `result` field carries when a row was closed WITHOUT ever being
 * delivered -- written in two places (the delivered_at trigger and
 * closeMessagesWithoutDelivery), so the writers and the counter that must skip
 * such rows cannot drift apart. Same reason the constant above exists.
 */
export const CLOSED_WITHOUT_DELIVERY_PREFIX = 'closed-without-delivery'

export function getDispatchedPendingStats(
  fromAgent: string,
  nowMs: number,
  staleCutoffMs: number,
  mainAgent: string = MAIN_AGENT_ID,
): DispatchedPendingStats {
  const cutoffEpoch = Math.floor((nowMs - staleCutoffMs) / 1000)
  // Bound parameter, not interpolation: the prefix contains no LIKE wildcards
  // today, but a future edit adding one would silently widen the exclusion.
  const ackPattern = `${COMPLETION_REPORT_PREFIX}%`
  const deadPattern = `${CLOSED_WITHOUT_DELIVERY_PREFIX}%`
  // Kept as one fragment so the live and stale halves can never drift apart.
  //
  // The origin_note exclusion is NOT cosmetic (GATESELFBLOCK922, measured
  // 2026-09-22/23). The restart gate's own persistent-block alert used to be
  // written FROM the blocked agent TO the main agent, so for a sub-agent it
  // landed inside the very set it complains about: every alert the block
  // produced raised by one the number that caused the block. Self-feeding loop,
  // and the numbers show it closing to the second -- the alert cadence is 2h
  // and the staleness cutoff is 2h, so the previous alert fell out of the
  // window 3 SECONDS before the next one fell in, holding the count at a
  // permanent 1. The main agent was immune only by accident: its alert is
  // self-addressed, which `to_agent != from_agent` already dropped.
  //
  // The exclusion is deliberately NARROW: a genuinely open report SHOULD hold a
  // restart back, that is the whole point of this signal. The only thing
  // filtered is the gate's own noise about itself. Widening this to all pending
  // outbound would restart agents that really do have work in flight.
  //
  // GATEREPORTDIR924: a row a SUB-agent sent to the MAIN agent is not dispatched
  // work either, and it used to be the bulk of this number. Measured on all 14
  // pending-outbound persistent-block alerts: in the 7 raised by the main agent
  // the window really did hold delegations ("Most rajtad a sor: RENDERELD LE",
  // "A KET ELUTEST JAVITSD KI", "UJ FELADAT LACITOL"); in the 7 raised by
  // sub-agents there was not a single one -- every row was a report ("KESZ:",
  // "A KERT MERES MEGVAN", "LEALLITVA, ES MEGMERTEM").
  //
  // THE RULE IS ABOUT THE MAIN AGENT, NOT ABOUT A LEAD. A report to a non-main
  // lead (a sub-agent reporting to another sub-agent) is still counted, and on
  // the reviewing fleet's live queue that is 15% of upward reports over 7 days
  // (2026-09-24). That is deliberate -- this gate is about the main session --
  // but the wording used to promise otherwise, so the next reader expected a
  // case that is not handled.
  //
  // The reason is NOT that a sub-agent never asks the main agent for anything
  // -- it does, and a permission escalation is exactly that. The reason is that
  // the two directions are ASYMMETRIC:
  //   main -> sub: the main agent carries the THREAD. It has to fit the answer
  //     into a larger picture, and the owner sees one channel, the main one. If
  //     that context is lost before the answer lands, the cost is real.
  //   sub -> main: the sub-agent's message stands on its own. The answer
  //     arrives as a NEW message, and a freshly started sub-agent can act on it
  //     just as well. There is nothing to lose by restarting in between.
  // Hence this exclusion applies ONLY when the sender is not the main agent;
  // widening it to every sender (i.e. dropping 'delivered' wholesale) would
  // restart the main agent out from under work it really is waiting on -- the
  // 7 alerts above are what that would have thrown away.
  const reportsUpward = fromAgent !== mainAgent
  const OUTSTANDING_WORK =
    `from_agent = ? AND to_agent != from_agent
       AND status IN ('pending','delivered')
       AND content NOT LIKE ?
       AND COALESCE(result, '') NOT LIKE ?
       AND COALESCE(origin_note, '') != '${GATE_ALERT_ORIGIN_NOTE}'`
    + (reportsUpward ? `
       AND to_agent != ?` : '')
  const bindings = reportsUpward
    ? [fromAgent, ackPattern, deadPattern, mainAgent]
    : [fromAgent, ackPattern, deadPattern]
  const liveRow = db.prepare(
    `SELECT COUNT(*) AS cnt FROM agent_messages
       WHERE ${OUTSTANDING_WORK}
         AND CAST(created_at AS INTEGER) > ?`,
  ).get(...bindings, cutoffEpoch) as { cnt: number }
  const staleRow = db.prepare(
    `SELECT COUNT(*) AS cnt FROM agent_messages
       WHERE ${OUTSTANDING_WORK}
         AND CAST(created_at AS INTEGER) <= ?`,
  ).get(...bindings, cutoffEpoch) as { cnt: number }
  return {
    count:    liveRow?.cnt ?? 0,
    hasStale: (staleRow?.cnt ?? 0) > 0,
  }
}

/**
 * A Telegram group or supergroup chat_id (a negative integer) in SQL. Such a
 * message owes no reply (FORCEDREPLY1209), so it is never the open question,
 * and it must not hide an earlier private one: the selection below skips it.
 * scripts/hooks/ledger_lib.py GROUP_CHAT_SQL carries this exact string (a test
 * pins the two), and the hooks' reply guard, live drain and replay use it.
 */
export const GROUP_CHAT_SQL = "(chat_id GLOB '-[0-9]*' AND substr(chat_id, 2) NOT GLOB '*[^0-9]*')"

/**
 * The message id of the newest inbound that has no outbound after it, or null
 * when nothing is open. Same rule as hasOpenInboundQuestion, but it hands back
 * WHICH message, so a caller can ask whether the agent has already been shown
 * it (see openQuestionBlocks in web/open-question.ts).
 *
 * Returns '' for an open question whose row carries no message id: the caller
 * cannot match that against a marker, and the safe reading of "unknown" is
 * that the agent has not seen it.
 *
 * A Telegram group message is skipped (GROUP_CHAT_SQL): the drain never
 * surfaces one, so counting it would hold the /clear gate shut until a reply.
 */
export function openInboundQuestionMessageId(agentId: string): string | null {
  const row = db.prepare(
    `SELECT id, created_at, message_id FROM conversation_log
       WHERE agent_id = ? AND direction = 'in' AND NOT ${GROUP_CHAT_SQL}
       ORDER BY created_at DESC, id DESC LIMIT 1`,
  ).get(agentId) as { id: number; created_at: number; message_id: string | null } | undefined
  if (!row) return null
  const laterOut = db.prepare(
    `SELECT 1 FROM conversation_log
       WHERE agent_id = ? AND direction = 'out'
         AND (created_at > ? OR (created_at = ? AND id > ?))
       LIMIT 1`,
  ).get(agentId, row.created_at, row.created_at, row.id)
  if (laterOut) return null
  return row.message_id == null ? '' : String(row.message_id)
}

/**
 * True when the agent's last inbound channel message has no later outbound
 * (unanswered question). Used by the restart gates. A Telegram group message
 * is skipped, as in openInboundQuestionMessageId.
 */
export function hasOpenInboundQuestion(agentId: string): boolean {
  const row = db.prepare(
    `SELECT id, created_at FROM conversation_log
       WHERE agent_id = ? AND direction = 'in' AND NOT ${GROUP_CHAT_SQL}
       ORDER BY created_at DESC, id DESC LIMIT 1`,
  ).get(agentId) as { id: number; created_at: number } | undefined
  if (!row) return false
  const laterOut = db.prepare(
    `SELECT 1 FROM conversation_log
       WHERE agent_id = ? AND direction = 'out'
         AND (created_at > ? OR (created_at = ? AND id > ?))
       LIMIT 1`,
  ).get(agentId, row.created_at, row.created_at, row.id)
  return !laterOut
}

// System/automation participants that are not real conversation peers. They are
// excluded as THREAD rows in the dashboard sidebar (you don't chat with the
// heartbeat or the coordinator), but messages involving them still count toward
// the human/agent peer they are paired with (so a thread's count matches what
// getAgentConversation returns when you open it).
export const CHAT_SYSTEM_AGENTS = ['heartbeat', 'telegram-coordinator', 'channel-coordinator', 'system'] as const

const AGENT_MESSAGE_LIMIT_CAP = 200

// The actual last-N messages for ONE agent, filtered in SQL (NOT global-last-N
// then JS-filter -- that starved rarely-active agents' threads, dashboard bug
// 2026-06-03). `beforeId` pages older: pass the oldest id you already have to
// fetch the next-older batch (scroll-up pagination). Newest-first.
export function getAgentConversation(agent: string, limit = 50, beforeId?: number): AgentMessage[] {
  const cap = Math.min(Math.max(1, Math.floor(limit) || 1), AGENT_MESSAGE_LIMIT_CAP)
  if (beforeId !== undefined && Number.isFinite(beforeId)) {
    return db.prepare(
      'SELECT * FROM agent_messages WHERE (from_agent = ? OR to_agent = ?) AND id < ? ORDER BY created_at DESC, id DESC LIMIT ?'
    ).all(agent, agent, beforeId, cap) as AgentMessage[]
  }
  return db.prepare(
    'SELECT * FROM agent_messages WHERE (from_agent = ? OR to_agent = ?) ORDER BY created_at DESC, id DESC LIMIT ?'
  ).all(agent, agent, cap) as AgentMessage[]
}

export interface AgentThread {
  agent: string
  count: number
  lastMessage: AgentMessage | null
}

// One row per distinct conversation peer (from_agent OR to_agent), excluding
// CHAT_SYSTEM_AGENTS, each with its total message count and its most-recent
// message. Drives the dashboard sidebar. Recency is computed per-peer (max
// created_at) so a rarely-active peer's last message is never hidden behind the
// global recency window (the bug the JS-filter path had). Sorted newest-first.
export function getAgentConversationThreads(): AgentThread[] {
  const parties = db.prepare(`
    WITH parties AS (
      SELECT from_agent AS agent FROM agent_messages
      UNION
      SELECT to_agent AS agent FROM agent_messages
    )
    SELECT p.agent AS agent,
      (SELECT COUNT(*) FROM agent_messages m WHERE m.from_agent = p.agent OR m.to_agent = p.agent) AS count
    FROM parties p
  `).all() as { agent: string; count: number }[]

  const lastStmt = db.prepare(
    'SELECT * FROM agent_messages WHERE from_agent = ? OR to_agent = ? ORDER BY created_at DESC, id DESC LIMIT 1'
  )

  const system = new Set<string>(CHAT_SYSTEM_AGENTS)
  const threads: AgentThread[] = []
  for (const p of parties) {
    if (!p.agent || system.has(p.agent)) continue
    const lastMessage = (lastStmt.get(p.agent, p.agent) as AgentMessage | undefined) ?? null
    threads.push({ agent: p.agent, count: p.count, lastMessage })
  }
  threads.sort((a, b) => {
    const ca = a.lastMessage?.created_at ?? 0
    const cb = b.lastMessage?.created_at ?? 0
    if (cb !== ca) return cb - ca
    return (b.lastMessage?.id ?? 0) - (a.lastMessage?.id ?? 0) // tiebreak: newest id first
  })
  return threads
}

// --- Task Run History ---

export interface TaskRunEntry { name: string; agent: string; ts: number; status: string }

export interface TaskRunHistoryEntry {
  ts: number
  status: string
  tokens_est: number | null
  // Completion bookkeeping (2026-08-26). null = the run was never closed:
  // either it is still in flight, or it predates this migration. The UI must
  // render that as 'unknown', NOT as 'still running' -- the two are different
  // claims and conflating them is how a finished task kept looking stuck.
  completed_at: number | null
  outcome: string | null
  // Delivery integrity (PROMPTCSONK923): what the transcript shows arrived.
  // null = not verified -- NOT 'intact'.
  delivery: string | null
  duration_ms: number | null
}

const TASK_RUN_TTL_MS = 30 * 24 * 60 * 60 * 1000

// Dispatch statuses that open a run (closed later by markTaskRunCompleted or
// reconcileOpenTaskRuns). Must match reconcileOpenTaskRuns' own filter.
// 'fired_busy' (AUDITBORITEKVESZ918) belongs here with the other two: it is a
// DELIVERED run whose prompt went into a busy pane, so it is open until the
// watchdog sweep closes it. Left out, appendTaskRun would stamp completed_at at
// injection time and a run that has not even started would read as finished.
//
// Checking that a wrapper-less prompt really came from the scheduler by finding
// its OPEN run is a procedure-level rule: no code does it today (the only
// readers of open rows are queue-view, the restart reconcile and
// markTaskRunCompleted). Only an open run of a PROMPT task counts there (task
// type not 'command'). A command task's row is open, as 'fired', while its
// command runs (SCHEDDONEA1127), but a command task never sends a prompt, so
// its open row proves nothing. If the check is ever automated, the
// type != 'command' condition is part of it.
export const OPEN_TASK_RUN_STATUSES: ReadonlySet<string> = new Set(['fired', 'fired_late', 'fired_busy'])

// HBFABRIC1003 gap guard: did a heartbeat digest (first line "## Heartbeat ")
// from `fromAgent` reach `toAgent` at or after `sinceMs`? created_at is seconds.
export function hasHeartbeatDigestSince(fromAgent: string, toAgent: string, sinceMs: number): boolean {
  const row = db.prepare(
    "SELECT 1 FROM agent_messages WHERE from_agent = ? AND to_agent = ? AND created_at >= ? AND substr(content, 1, 13) = '## Heartbeat ' LIMIT 1",
  ).get(fromAgent, toAgent, Math.floor(sinceMs / 1000))
  return row !== undefined
}

// HBFABRIC1003 gap guard: has a message starting with `prefix` already been
// queued from `fromAgent` to `toAgent`? Keeps the one-note-per-slot rule across
// a dashboard restart (the in-memory state would not).
export function hasAgentMessageStartingWith(fromAgent: string, toAgent: string, prefix: string): boolean {
  const row = db.prepare(
    'SELECT 1 FROM agent_messages WHERE from_agent = ? AND to_agent = ? AND substr(content, 1, ?) = ? LIMIT 1',
  ).get(fromAgent, toAgent, prefix.length, prefix)
  return row !== undefined
}

/**
 * Record that a run was dispatched. Returns the row id so the caller can close
 * the run later with markTaskRunCompleted -- without it there is no way to
 * attach an ending to a beginning, which is why completions were never written.
 */
export function appendTaskRun(name: string, agent: string, status = 'fired'): number {
  const now = Date.now()
  // Only a dispatch opens a run the watchdog will later close. Every other
  // status (lost, lost-giveup, skipped, missed, error, ...) is a terminal marker
  // with nothing to wait for, so it is closed at insert. Left NULL, each of them
  // read as "still running" to any open-run query, for ever: 1127 'lost' rows on
  // the reference install, the oldest 13 days, none ever closed (SCHEDLOST915).
  const completedAt = OPEN_TASK_RUN_STATUSES.has(status) ? null : now
  const info = db.prepare('INSERT INTO task_runs (name, agent, ts, status, completed_at) VALUES (?, ?, ?, ?, ?)').run(name, agent, now, status, completedAt)
  // Opportunistic TTL prune: cheap indexed DELETE, keeps the table bounded.
  db.prepare('DELETE FROM task_runs WHERE ts < ?').run(now - TASK_RUN_TTL_MS)
  return Number(info.lastInsertRowid)
}

/**
 * How a run ENDED. Distinct from `status`, which is how it was dispatched.
 * 'unauth' (DOCKERUNAUTHRUN1118): the session took the prompt and went idle, but its only reply was Claude Code's
 * "Not logged in" authentication error, so nothing ran. Not 'done': duration statistics and once-task success
 * filter on 'done' and must not count it.
 * 'failed' (SCHEDDONEA1127): a command task whose command did not succeed (non-zero exit, timeout, spawn error).
 * Not 'done' either, for the same reason.
 * 'done-unverified' (SCHEDDONEB1127): the session took a turn and went idle, but the prompt's delivery was not
 * verified intact (closedRunOutcome, schedule-runner.ts). Not counted as a success either.
 * 'quota' (QUOTADONE1231): the session's turn ended on a plan quota error, at once or after some work. Not a success.
 */
export type TaskRunOutcome = 'done' | 'abandoned' | 'lost' | 'interrupted' | 'unauth' | 'failed' | 'done-unverified' | 'quota'

/**
 * Close a run. Idempotent by design: the WHERE clause refuses to overwrite an
 * already-closed row, so a duplicate sweep (or a reconcile racing a live sweep)
 * cannot turn a 'done' into an 'abandoned'. First writer wins.
 */
/**
 * Record the delivery-integrity verdict of a run (PROMPTCSONK923). Written
 * once: a later sweep cannot overwrite the first observation. Returns true
 * when the row was updated.
 */
export function setTaskRunDelivery(runId: number, verdict: string): boolean {
  const info = db.prepare(
    'UPDATE task_runs SET delivery = ? WHERE id = ? AND delivery IS NULL'
  ).run(verdict, runId)
  return info.changes > 0
}

/**
 * TASKRUNERRDUP1109: an attempt that opened its run row and then failed: that row becomes the 'error' run and is closed
 * now (an already-closed row keeps its completed_at). No second row. Returns true when the row was updated.
 */
export function markTaskRunFireError(runId: number, now = Date.now()): boolean {
  const info = db.prepare("UPDATE task_runs SET status = 'error', completed_at = COALESCE(completed_at, ?) WHERE id = ?").run(now, runId)
  return info.changes > 0
}

export function markTaskRunCompleted(runId: number, outcome: TaskRunOutcome, completedAt = Date.now()): boolean {
  const info = db.prepare(
    'UPDATE task_runs SET completed_at = ?, outcome = ? WHERE id = ? AND completed_at IS NULL'
  ).run(completedAt, outcome, runId)
  return info.changes > 0
}

/**
 * Close EVERY run that a restart orphaned (SCHEDSORZAR923).
 *
 * The watchdog's in-flight map lives in memory, so a dashboard restart loses
 * every open run it was tracking. Nothing else can ever close those rows: the
 * sweep that closes rows only walks the map. Until 2026-09-23 this reconcile
 * closed only rows OLDER than the tracking ceiling (6 h), so a run that was
 * minutes old at the restart stayed open for ever and fed the stuck-run alert
 * for hours (measured: hermes-soak-orszem 08:34:48, 8 minutes old at the
 * 08:43:12 restart, still open 4 hours later). Age is not a criterion: the map
 * is gone for ALL of them.
 *
 * The close stamp is completed_at = ts, a zero duration, on purpose. A "now"
 * stamp LOOKS like a measurement and lies: the 2026-09-10 sweep produced
 * 14-16 day "durations" that way and a threshold was later derived from them.
 * A zero duration is obviously not a measurement, and outcome 'interrupted'
 * says why: we genuinely do not know whether the run finished. Duration
 * statistics filter on outcome = 'done' and never see these rows.
 */
export function reconcileOpenTaskRuns(now = Date.now()): number {
  const info = db.prepare(
    // 'fired_busy' (AUDITBORITEKVESZ918) is an open dispatch status like the
    // other two, so the reconcile must be able to close it.
    `UPDATE task_runs SET completed_at = ts, outcome = 'interrupted'
     WHERE completed_at IS NULL AND ts <= ? AND status IN ('fired', 'fired_late', 'fired_busy')`
  ).run(now)
  return info.changes
}

/**
 * Median wall-clock duration of the recent COMPLETED runs of a task, in ms.
 * Returns null until there is enough history to be meaningful.
 *
 * This is what turns the stuck-task alert from a bare threshold into a
 * judgement the operator can make: "running 5 min, typically finishes in 40 s"
 * says something; "running 5 min" alone does not.
 */
/** The dispatch status of one task_runs row ('fired' | 'fired_late' | 'fired_busy' | ...), or null. */
export function getTaskRunStatus(runId: number): string | null {
  const row = db.prepare('SELECT status FROM task_runs WHERE id = ?').get(runId) as { status: string } | undefined
  return row?.status ?? null
}

export function getTaskRunMedianDurationMs(name: string, minSamples = 5, limit = 50): number | null {
  const rows = db.prepare(
    `SELECT (completed_at - ts) AS d FROM task_runs
     WHERE name = ? AND outcome = 'done' AND completed_at IS NOT NULL
     ORDER BY ts DESC LIMIT ?`
  ).all(name, limit) as { d: number }[]
  const ds = rows.map(r => r.d).filter(d => Number.isFinite(d) && d >= 0).sort((a, b) => a - b)
  if (ds.length < minSamples) return null
  const mid = Math.floor(ds.length / 2)
  return ds.length % 2 === 0 ? Math.round((ds[mid - 1] + ds[mid]) / 2) : ds[mid]
}

export function listTaskRunHistory(name: string, limit: number): TaskRunHistoryEntry[] {
  const rows = db.prepare(
    'SELECT ts, status, agent, completed_at, outcome, delivery FROM task_runs WHERE name = ? ORDER BY ts DESC LIMIT ?'
  ).all(name, limit) as { ts: number; status: string; agent: string; completed_at: number | null; outcome: string | null; delivery: string | null }[]

  // token_usage.timestamp is in seconds; task_runs.ts is in ms -- divide by 1000
  const tokenStmt = db.prepare(
    `SELECT COALESCE(SUM(input_tokens + output_tokens + cache_read_tokens), 0) as total
     FROM token_usage WHERE agent = ? AND timestamp >= ? AND timestamp < ?`
  )

  // Rows are DESC (newest first). For each run, approximate token usage as
  // the sum for that agent in the window [ts, next_newer_ts) capped at 1 hour.
  return rows.map((row, i) => {
    const newerTs = i > 0 ? rows[i - 1].ts : undefined
    const windowEnd = newerTs !== undefined ? Math.min(row.ts + 3600000, newerTs) : row.ts + 3600000
    const tokenRow = tokenStmt.get(row.agent, Math.floor(row.ts / 1000), Math.floor(windowEnd / 1000)) as { total: number }
    const completedAt = row.completed_at ?? null
    return {
      ts: row.ts,
      status: row.status,
      tokens_est: tokenRow.total > 0 ? tokenRow.total : null,
      completed_at: completedAt,
      outcome: row.outcome ?? null,
      delivery: row.delivery ?? null,
      duration_ms: completedAt != null ? completedAt - row.ts : null,
    }
  })
}

/** One task_runs row as GET /api/task-runs returns it (ts and completed_at in ms, as stored). */
export interface TaskRunWindowEntry {
  ts: number
  name: string
  status: string
  agent: string
  completed_at: number | null
  outcome: string | null
}

// TASKRUNSWINDOW1214: every task's runs inside a time window, oldest first. The
// per-task history above answers "the last 10 runs of X"; a round that reports on
// a whole day (which rounds ran, which were skipped) needs every task at once, and
// the last 10 of a 2-minute task with a preCheck are all 'skipped-precheck' rows
// within twenty minutes. Without this the only way to answer was opening the
// database directly, which a round cannot rely on (the sqlite3 CLI is absent on a
// stock Linux, and the db-write gate refuses it). The caller gets limit rows and
// `truncated` when there were more, never a silently short window.
export function listTaskRunsInWindow(
  sinceMs: number, untilMs: number | null, name: string | null, limit: number,
): { runs: TaskRunWindowEntry[]; truncated: boolean } {
  const where = ['ts >= ?']
  const params: (number | string)[] = [sinceMs]
  if (untilMs !== null) { where.push('ts < ?'); params.push(untilMs) }
  if (name !== null) { where.push('name = ?'); params.push(name) }
  const rows = db.prepare(
    `SELECT ts, name, status, agent, completed_at, outcome FROM task_runs WHERE ${where.join(' AND ')} ORDER BY ts ASC, id ASC LIMIT ?`
  ).all(...params, limit + 1) as TaskRunWindowEntry[]
  const truncated = rows.length > limit
  return {
    runs: (truncated ? rows.slice(0, limit) : rows).map(r => ({
      ts: r.ts, name: r.name, status: r.status, agent: r.agent,
      completed_at: r.completed_at ?? null, outcome: r.outcome ?? null,
    })),
    truncated,
  }
}

// Runs that actually happened, counted once each: only the statuses that OPEN
// a run. A tick the scheduler dropped without running anything ('skipped',
// 'skipped-precheck', 'skipped-usage-limit', ...) or a 'missed' slot is a log
// line, not a run: counting them made the overview's "tasks today" tile report
// hundreds of runs on a quiet install whose 2-minute ledger drain is almost
// always skipped by its token-free preCheck. The follow-up rows of a run that
// already has its own row ('lost' and 'lost-giveup' after the 'fired' row the
// watchdog closes, 'missing-retrying' while a queued retry waits) are state
// changes of that run, not new runs. An allowlist, so a status added later is
// not counted until someone decides it opens a run.
//   fired, fired_late, fired_busy: the scheduler's typed and queued fires
//   sent-direct: the direct heartbeat digest (DIRECT_DIGEST_RUN_STATUS)
//   error: a fire that failed. One row per failed attempt: when the throw comes
//     after the run row was written, that row is turned into the error
//     (markTaskRunFireError, TASKRUNERRDUP1109) instead of a second row.
const RUN_OPENING_STATUSES = ['fired', 'fired_late', 'fired_busy', 'sent-direct', 'error'] as const
const RAN_STATUS_SQL = `status IN (${RUN_OPENING_STATUSES.map(s => `'${s}'`).join(', ')})`

export function countTaskRunsBetween(fromTs: number, toTs?: number): number {
  if (toTs === undefined) {
    const row = db.prepare(`SELECT COUNT(*) as c FROM task_runs WHERE ts >= ? AND ${RAN_STATUS_SQL}`).get(fromTs) as { c: number }
    return row.c
  }
  const row = db.prepare(`SELECT COUNT(*) as c FROM task_runs WHERE ts >= ? AND ts < ? AND ${RAN_STATUS_SQL}`).get(fromTs, toTs) as { c: number }
  return row.c
}

/** The id of the newest message row (0: none). Ids are AUTOINCREMENT, so every later row gets a larger one. */
export function lastAgentMessageId(): number {
  return (db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM agent_messages').get() as { id: number }).id
}

export function getAgentMessage(id: number): AgentMessage | undefined {
  return db.prepare('SELECT * FROM agent_messages WHERE id = ?').get(id) as AgentMessage | undefined
}

export function getActiveScheduledTaskCount(): { count: number; nextRun: number | null } {
  const row = db
    .prepare("SELECT COUNT(*) as count, MIN(next_run) as next_run FROM scheduled_tasks WHERE status = 'active'")
    .get() as { count: number; next_run: number | null }
  return { count: row.count, nextRun: row.next_run }
}

// --- Pending scheduled-task retries ------------------------------------

export interface PendingTaskRetryRow {
  id: number
  task_name: string
  agent_name: string
  first_attempt: number
  last_attempt: number
  attempt_count: number
  last_reason: string | null
  alert_sent_at: number | null
  owner_alert_sent_at: number | null
}

/**
 * Insert a busy-skipped scheduled task into the retry queue if and only if
 * no row exists for the (task_name, agent_name) pair. Returns true on
 * insert, false if a row already existed. Used for the first "busy" hit
 * from the cron loop.
 */
export function insertPendingTaskRetryIfNew(
  taskName: string,
  agentName: string,
  now: number,
  reason: string,
): boolean {
  return db.prepare(`
    INSERT OR IGNORE INTO pending_task_retries
      (task_name, agent_name, first_attempt, last_attempt, attempt_count, last_reason)
    VALUES (?, ?, ?, ?, 1, ?)
  `).run(taskName, agentName, now, now, reason).changes > 0
}

/**
 * Update an existing retry row's last_attempt / attempt_count / last_reason.
 * Returns true if a row was updated, false if none existed (e.g. the
 * operator cancelled the row between a tick loading it and this call).
 * Used from the retry loop so a cancelled row isn't silently re-created.
 */
export function updatePendingTaskRetry(
  taskName: string,
  agentName: string,
  now: number,
  reason: string,
): boolean {
  return db.prepare(`
    UPDATE pending_task_retries
       SET last_attempt = ?,
           attempt_count = attempt_count + 1,
           last_reason = ?
     WHERE task_name = ? AND agent_name = ?
  `).run(now, reason, taskName, agentName).changes > 0
}

/** Back-compat shim used by tests written against the original upsert
 * semantics. Internal code should use the explicit insert-if-new /
 * update-if-exists pair above. */
export function upsertPendingTaskRetry(
  taskName: string,
  agentName: string,
  now: number,
  reason: string,
): void {
  if (!updatePendingTaskRetry(taskName, agentName, now, reason)) {
    insertPendingTaskRetryIfNew(taskName, agentName, now, reason)
  }
}

/** Clear the alert timestamp so the next tick is free to re-alert. Used
 * when a Telegram send failed after we stamped the row optimistically. */
export function clearPendingTaskRetryAlert(taskName: string, agentName: string): boolean {
  return db
    .prepare('UPDATE pending_task_retries SET alert_sent_at = NULL WHERE task_name = ? AND agent_name = ?')
    .run(taskName, agentName).changes > 0
}

export function listPendingTaskRetries(): PendingTaskRetryRow[] {
  return db
    .prepare('SELECT * FROM pending_task_retries ORDER BY first_attempt ASC')
    .all() as PendingTaskRetryRow[]
}

export function getPendingTaskRetry(taskName: string, agentName: string): PendingTaskRetryRow | undefined {
  return db
    .prepare('SELECT * FROM pending_task_retries WHERE task_name = ? AND agent_name = ?')
    .get(taskName, agentName) as PendingTaskRetryRow | undefined
}

export function deletePendingTaskRetry(taskName: string, agentName: string): boolean {
  return db
    .prepare('DELETE FROM pending_task_retries WHERE task_name = ? AND agent_name = ?')
    .run(taskName, agentName).changes > 0
}

export function deletePendingTaskRetryById(id: number): boolean {
  return db
    .prepare('DELETE FROM pending_task_retries WHERE id = ?')
    .run(id).changes > 0
}

export function markPendingTaskRetryAlert(taskName: string, agentName: string, ts: number): boolean {
  return db
    .prepare('UPDATE pending_task_retries SET alert_sent_at = ? WHERE task_name = ? AND agent_name = ? AND alert_sent_at IS NULL')
    .run(ts, taskName, agentName).changes > 0
}

/** Stage-2 (direct-to-owner) mirror of markPendingTaskRetryAlert / clearPendingTaskRetryAlert. */
export function markPendingTaskRetryOwnerAlert(taskName: string, agentName: string, ts: number): boolean {
  return db
    .prepare('UPDATE pending_task_retries SET owner_alert_sent_at = ? WHERE task_name = ? AND agent_name = ? AND owner_alert_sent_at IS NULL')
    .run(ts, taskName, agentName).changes > 0
}

export function clearPendingTaskRetryOwnerAlert(taskName: string, agentName: string): boolean {
  return db
    .prepare('UPDATE pending_task_retries SET owner_alert_sent_at = NULL WHERE task_name = ? AND agent_name = ?')
    .run(taskName, agentName).changes > 0
}

// --- Vector Search (Ollama, model + endpoint configurable) ---
// The model and endpoint come from config (EMBED_MODEL / EMBED_URL /
// EMBED_DIMS) instead of a hardcoded literal; see the rationale block in
// config.ts. Defaults reproduce the previous behaviour exactly.

// SILENTOLLAMA926 (card 035e46d0): on 2026-09-24/25 Ollama was not installed at
// all on this host, every embedding call failed, and the ONLY trace was a
// debug-level line nobody reads by default: backfillEmbeddings() returned 0
// two nights running and the memory search silently degraded to FTS-only.
// The first failure of an outage is now a WARN (naming the URL and model, so
// the operator can tell "not installed" from "wrong model"); repeats within
// the same outage stay at debug so a machine without Ollama does not fill
// the log; a success re-arms the warning for the next outage.
let embeddingBackendWarned = false
// The structured fields of the latest embedding failure, for the backfill warning (null after a success).
let lastEmbedFailure: EmbedFailureFields | null = null

// The error code of the latest failure. Read through a function: inside backfillEmbeddings TypeScript narrows the
// module-level variable to null after its reset and would not see the assignments the embedding calls make.
function lastEmbedErrCode(): string | undefined {
  return lastEmbedFailure?.errCode
}

// Pure: which level the next embedding failure is logged at.
export function decideEmbeddingFailureLevel(alreadyWarned: boolean): 'warn' | 'debug' {
  return alreadyWarned ? 'debug' : 'warn'
}

// Pure: a backfill that had work and embedded NONE of it is the outage
// signature (every call failed), worth one WARN per run. Zero pending is the
// normal quiet case; a partial result means the backend answered.
export function backfillNeedsWarning(pending: number, embedded: number): boolean {
  return pending > 0 && embedded === 0
}

// The text set before a query or a stored memory when it is embedded
// (EMBED_QUERY_PREFIX / EMBED_DOCUMENT_PREFIX). Some models are trained with
// such task prefixes and retrieve worse without them. Empty = none, the
// behaviour before these settings existed. Read per call, like the floor.
// A literal \n in the value is a line break: the settings field is one line,
// and some prefixes (qwen3-embedding's) span two.
function embedPrefix(kind: 'query' | 'document'): string {
  try {
    return String(getEffectiveSettingValue(kind === 'query' ? 'EMBED_QUERY_PREFIX' : 'EMBED_DOCUMENT_PREFIX') ?? '')
      .replace(/\\n/g, '\n')
  } catch {
    return ''
  }
}

// Ollama's keep_alive for the embedding model (EMBED_KEEP_ALIVE). Empty = not
// sent, so Ollama's own default applies. A bare integer is sent as a number
// (seconds; negative keeps the model loaded), a duration such as "30m" as a
// string. Anything else (a value set outside the settings UI, past the registry
// check) is not sent: a keep_alive Ollama refuses would fail every embedding request.
export function parseEmbedKeepAlive(raw: string): string | number | undefined {
  const t = raw.trim()
  if (t === '') return undefined
  if (/^-?\d+$/.test(t)) return Number.isSafeInteger(Number(t)) ? Number(t) : undefined
  return /^-?(\d+(\.\d+)?(ns|us|µs|ms|s|m|h))+$/.test(t) ? t : undefined
}

function embedKeepAlive(): string | number | undefined {
  try { return parseEmbedKeepAlive(String(getEffectiveSettingValue('EMBED_KEEP_ALIVE') ?? '')) } catch { return undefined }
}

// #3023: a CPU-only host embeds about 40 ms per character, so a 2000-character chunk can overrun the deadline, and the
// abandoned calls pile up behind Ollama's single slot. Both limits are settings, read per call; the defaults are the
// previous fixed values. A value that is not a positive integer (set outside the settings UI) falls back to the default.
export const DEFAULT_EMBED_MAX_CHARS = 2000
function positiveIntSetting(key: string): number | undefined {
  try {
    const n = Number(getEffectiveSettingValue(key))
    return Number.isSafeInteger(n) && n > 0 ? n : undefined
  } catch { return undefined }
}
export function embedMaxChars(): number {
  return positiveIntSetting('EMBED_MAX_CHARS') ?? DEFAULT_EMBED_MAX_CHARS
}
export function embedTimeoutMs(): number {
  const s = positiveIntSetting('EMBED_TIMEOUT_SECONDS')
  return s !== undefined ? s * 1000 : TOOL_TIMEOUTS['ollama-embedding']
}

// The embedding key must never reach a log line, so an embedding failure is logged as STRUCTURED fields only: the
// error name, its code (ECONNREFUSED, ENOTFOUND, ...) and the HTTP status. Neither the error text (fetch can quote
// the request URL or a rejected header value) nor the EMBED_URL content is ever logged: the key belongs in
// EMBED_API_KEY, and whatever else is in EMBED_URL does not appear in the error log. This removes the whole class of
// spellings (raw, percent-encoded, double-encoded, in the host, port, userinfo, path or query) instead of chasing them.
class EmbedHttpError extends Error {
  constructor(readonly status: number) {
    super(`embedding backend answered HTTP ${status}`)
    this.name = 'EmbedHttpError'
  }
}

// The key is a bearer secret, so it only ever travels over TLS or to this very host. Pure: whether `url` may
// carry the EMBED_API_KEY, i.e. it is https, or http to a loopback host (localhost, 127.0.0.0/8, ::1). Anything
// else is refused, and so is a string that does not parse: nothing proves it is safe. `url` is the exact string
// fetch is about to be given. WHATWG URL normalises the host (numeric IPv4 spellings, IPv6 zeros, case), and an
// anchored test keeps look-alikes such as 127.0.0.1.example.com or localhost.example.com out.
export function embedUrlMayCarryKey(url: string): boolean {
  let parsed: URL
  try { parsed = new URL(url) } catch { return false }
  if (parsed.protocol === 'https:') return true
  if (parsed.protocol !== 'http:') return false
  const host = parsed.hostname
  return host === 'localhost' || host === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
}

// Thrown BEFORE any request when a key is set and the URL is not allowed to carry it: the call never leaves
// the process, and the failure takes the same warn-once path as an unreachable backend.
class EmbedInsecureUrlError extends Error {
  readonly code = 'EMBED_INSECURE_URL'
  constructor() {
    super('EMBED_API_KEY is set but EMBED_URL is neither https nor loopback; the key is not sent')
    this.name = 'EmbedInsecureUrlError'
  }
}

type EmbedFailureFields = { errName?: string; errCode?: string; httpStatus?: number }

// A name or code is only logged when it is a short plain token, so no free text can ride along in it.
const SAFE_LOG_TOKEN = /^[A-Za-z0-9_.-]{1,64}$/

function embedFailureFields(err: unknown): EmbedFailureFields {
  const e = err as { name?: unknown; code?: unknown; cause?: { code?: unknown } } | null | undefined
  const token = (v: unknown): string | undefined => (typeof v === 'string' && SAFE_LOG_TOKEN.test(v) ? v : undefined)
  const out: EmbedFailureFields = {}
  const errName = token(e?.name)
  const errCode = token(e?.code) ?? token(e?.cause?.code)
  if (errName) out.errName = errName
  if (errCode) out.errCode = errCode
  if (err instanceof EmbedHttpError) out.httpStatus = err.status
  return out
}

export async function generateEmbedding(text: string, kind: 'query' | 'document' = 'document'): Promise<number[] | null> {
  try {
    const keepAlive = embedKeepAlive()
    const embedEndpoint = `${EMBED_URL}/api/embeddings`
    // No request, and no Authorization header, to a plain-http remote host: the key would cross the network in clear.
    if (EMBED_API_KEY && !embedUrlMayCarryKey(embedEndpoint)) throw new EmbedInsecureUrlError()
    const resp = await fetch(embedEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(EMBED_API_KEY ? { Authorization: `Bearer ${EMBED_API_KEY}` } : {}),
      },
      // With a key set, a redirect is an error: the Authorization header must never follow a 3xx to
      // another host. An Ollama-compatible /api/embeddings endpoint has no reason to redirect.
      ...(EMBED_API_KEY ? { redirect: 'error' as const } : {}),
      body: JSON.stringify({
        model: EMBED_MODEL,
        prompt: embedPrefix(kind) + text.slice(0, embedMaxChars()),
        ...(keepAlive !== undefined ? { keep_alive: keepAlive } : {}),
      }),
      signal: AbortSignal.timeout(embedTimeoutMs()),
    })
    // An explicit HTTP error (401 from a wrong or missing EMBED_API_KEY, 404 for a missing model) must
    // surface through the same warn-once path as an unreachable backend; before, its JSON body had no
    // `embedding` and the call returned null without a trace. `=== false` keeps a bare stub without `ok`
    // working.
    if (resp.ok === false) throw new EmbedHttpError(Number(resp.status))
    const data = await resp.json() as { embedding?: number[] }
    if (!data.embedding || data.embedding.length === 0) return null
    embeddingBackendWarned = false
    lastEmbedFailure = null
    // Matryoshka truncation. Only ever CUT, never pad: slicing a vector that is
    // already shorter than EMBED_DIMS would silently store a dimension that
    // does not match what the model produces.
    return EMBED_DIMS > 0 && data.embedding.length > EMBED_DIMS
      ? data.embedding.slice(0, EMBED_DIMS)
      : data.embedding
  } catch (err) {
    // First failure of an outage: WARN once (see SILENTOLLAMA926 above). Later
    // failures: debug, so a host without Ollama does not spam default INFO
    // logs while "why does hybrid search only return FTS results?" stays
    // diagnosable.
    const level = decideEmbeddingFailureLevel(embeddingBackendWarned)
    embeddingBackendWarned = true
    // Structured fields only: no error text and no EMBED_URL content (see embedFailureFields).
    lastEmbedFailure = embedFailureFields(err)
    logger[level](
      { ...lastEmbedFailure, embedModel: EMBED_MODEL },
      err instanceof EmbedInsecureUrlError
        ? (level === 'warn'
            ? 'Embedding not sent -- EMBED_API_KEY is set but EMBED_URL is neither https nor a loopback address, so the key is never sent over plain http. Use an https EMBED_URL (or drop the key). Memory search runs FTS-only until then; further failures are logged at debug.'
            : 'Embedding not sent (EMBED_API_KEY with a non-https, non-loopback EMBED_URL)')
        : level === 'warn'
          ? 'Embedding generation failed -- embedding backend unreachable or model missing (Ollama not installed/running at EMBED_URL?). Memory search runs FTS-only until it recovers; further failures are logged at debug.'
          : 'Embedding generation failed (backend still unavailable)',
    )
    return null
  }
}

function cosineSimilarity(a: number[], b: number[]): number {
  let dotProduct = 0, normA = 0, normB = 0
  for (let i = 0; i < a.length; i++) {
    dotProduct += a[i] * b[i]
    normA += a[i] * a[i]
    normB += b[i] * b[i]
  }
  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB))
}

/**
 * The vector branch's floor.
 *
 * Without one the branch always answers with its top-N, however unrelated:
 * measured on the live store, 2026-09-23, hybrid `q=zebra` returned 5 rows, all
 * vector-only. An ABSOLUTE cosine floor cannot fix that on nomic-embed-text,
 * because the model's scores sit on a query-dependent plateau. Calibrated on the
 * live store (135 embedded rows, read-only) with 26 real queries and 29 nonsense
 * ones:
 *
 *   nonsense top-1 cosine   0.382 .. 0.704   ("zebra" 0.443,
 *                                              "XYZZY-NINCS-ILYEN-KIFEJEZES-2026" 0.704)
 *   real target cosine      0.451 .. 0.788   ("who signs outgoing email" 0.509)
 *
 * The ranges overlap, so no absolute value separates them. What does is the
 * height ABOVE the plateau, measured against the query's median similarity to
 * the corpus:
 *
 *   nonsense top-1 minus median   0.042 .. 0.096
 *   real target minus median      -0.024 .. 0.296  (15 of 26 at >= 0.104)
 *
 * A margin of 0.10 leaves 0 of 29 nonsense queries with any vector hit and keeps
 * 15 of 26 real targets. Of the 11 it loses, 10 were ranked 2nd to 70th by the
 * vector branch already; the one rank-1 loss sat at 0.077, inside the nonsense
 * band, where no margin can keep it without letting the nonsense back in.
 *
 * Below VECTOR_BASELINE_MIN_ROWS scored rows a median describes nothing, so a
 * small corpus falls back to an absolute floor just above the highest nonsense
 * top-1 measured (0.704). That is conservative: on a small store a vector-only
 * hit has to be a near-duplicate. Lexical hits are never subject to either.
 * The row count is the number of rows scored for THIS query, i.e. after the
 * agent and category filter, so a small tier (e.g. hot) on a large store also
 * takes the absolute floor. That is intended: the median is computed over the
 * same filtered rows, and on a handful of rows it describes nothing either.
 *
 * The three values below are the DEFAULTS. They were calibrated on one store
 * and one embedding model (nomic-embed-text), and EMBED_MODEL is a setting, so
 * each one can be overridden (config-overrides.json > .env > default):
 * MEMORY_VECTOR_MIN_MARGIN, MEMORY_VECTOR_BASELINE_MIN_ROWS and
 * MEMORY_VECTOR_SMALL_CORPUS_MIN_SIMILARITY. An unset, unparsable or
 * out-of-range value falls back to the default.
 */
export const VECTOR_MIN_MARGIN = 0.10
export const VECTOR_BASELINE_MIN_ROWS = 10
export const VECTOR_SMALL_CORPUS_MIN_SIMILARITY = 0.72

export interface VectorFloorParams {
  minMargin: number
  baselineMinRows: number
  smallCorpusMinSimilarity: number
}

function numericSetting(key: string, fallback: number, valid: (n: number) => boolean): number {
  try {
    const raw = String(getEffectiveSettingValue(key) ?? '').trim()
    if (raw === '') return fallback
    const n = Number(raw)
    return Number.isFinite(n) && valid(n) ? n : fallback
  } catch {
    return fallback
  }
}

/** The floor's thresholds as configured right now (read per search, no restart needed). */
export function vectorFloorParams(): VectorFloorParams {
  return {
    minMargin: numericSetting('MEMORY_VECTOR_MIN_MARGIN', VECTOR_MIN_MARGIN, (n) => n >= 0 && n <= 1),
    baselineMinRows: numericSetting('MEMORY_VECTOR_BASELINE_MIN_ROWS', VECTOR_BASELINE_MIN_ROWS, (n) => Number.isInteger(n) && n >= 1),
    smallCorpusMinSimilarity: numericSetting('MEMORY_VECTOR_SMALL_CORPUS_MIN_SIMILARITY', VECTOR_SMALL_CORPUS_MIN_SIMILARITY, (n) => n >= 0 && n <= 1),
  }
}

export function vectorSimilarityFloor(scores: number[], params: VectorFloorParams = vectorFloorParams()): number {
  if (scores.length < params.baselineMinRows) return params.smallCorpusMinSimilarity
  const sorted = [...scores].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
  return median + params.minMargin
}

interface VectorHit {
  memory: Memory
  similarity: number
}

function vectorSearch(
  agentId: string,
  queryEmbedding: number[],
  limit: number = 10,
  category?: string,
  range?: TsRange,
): { hits: VectorHit[]; floor: number } {
  // Same push-down as searchAgentMemories: this branch scores EVERY embedded
  // row in JS, so filtering in SQL is both correct and strictly less work.
  // Same WHERE as the full-row read it replaces, but only the id and the
  // vector's byte length: the vectors come from embeddingCache. The date
  // window (card f90928e3) narrows the candidates here, so the similarity
  // floor below is computed over the windowed rows.
  // A vector from another model with the same dimension cannot be told apart by
  // length, so the model name is the filter. The migration stamps the vectors
  // it finds; a NULL row was written later by a build from before the column
  // and keeps the length check.
  const dt = tsClause('created_at', range)
  const cands = db.prepare(
    `SELECT id, octet_length(embedding) AS elen FROM memories WHERE embedding IS NOT NULL AND (embedding_model IS NULL OR embedding_model = ?) AND (agent_id = ? OR category = 'shared')${category ? ' AND category = ?' : ''} AND retracted_at IS NULL${dt.sql}`
  ).all(embedIdentity(), agentId, ...(category ? [category] : []), ...dt.params) as { id: number; elen: number }[]

  // Parse only what is new or changed since the last call.
  let getVec: Database.Statement | null = null
  const live: { id: number; entry: CachedEmbedding }[] = []
  for (const c of cands) {
    let entry = embeddingCache.get(c.id)
    if (!entry || entry.len !== c.elen) {
      getVec ??= db.prepare('SELECT embedding, octet_length(embedding) AS elen FROM memories WHERE id = ?')
      const r = getVec.get(c.id) as { embedding: string | null; elen: number } | undefined
      if (!r || r.embedding == null) { embeddingCache.delete(c.id); continue }
      // A vector that does not parse keeps its former treatment: scored 0, not dropped.
      let vec: Float64Array | null = null
      let parsed: unknown = undefined
      let failed = false
      let normSq = 0
      try { parsed = JSON.parse(r.embedding) } catch { failed = true }
      if (!failed && Array.isArray(parsed) && parsed.every(x => typeof x === 'number')) {
        vec = Float64Array.from(parsed as number[])
        for (let i = 0; i < vec.length; i++) normSq += vec[i] * vec[i]
        parsed = undefined
      }
      entry = { len: r.elen, vec, parsed, failed, normSq }
      // The bound holds at every insert, not only between calls.
      if (embeddingCache.size >= EMBEDDING_CACHE_MAX) embeddingCache.clear()
      embeddingCache.set(c.id, entry)
    }
    live.push({ id: c.id, entry })
  }

  // A vector written by a DIFFERENT model has a different length, and the
  // cosine loop walks the QUERY's length: the missing entries read as undefined
  // and the score comes back NaN. NaN compares false against everything, so it
  // neither sorts to the top nor raises -- the search quietly returns junk.
  // Drop the mismatches instead, so a half-migrated table degrades to "fewer
  // results" rather than "wrong results". The score is cosineSimilarity's,
  // bit for bit: each sum is accumulated in index order, as there.
  let normQ = 0
  for (let i = 0; i < queryEmbedding.length; i++) normQ += queryEmbedding[i] * queryEmbedding[i]
  const scored = live.flatMap(({ id, entry }): { id: number; similarity: number }[] => {
    if (entry.vec === null) {
      // Anything but an array of numbers (never written by this code): the old
      // per-row code verbatim, so its result, including a throw scored 0, is unchanged.
      if (entry.failed) return [{ id, similarity: 0 }]
      try {
        const emb = entry.parsed as number[]
        if (emb.length !== queryEmbedding.length) return []
        return [{ id, similarity: cosineSimilarity(queryEmbedding, emb) }]
      } catch {
        return [{ id, similarity: 0 }]
      }
    }
    if (entry.vec.length !== queryEmbedding.length) return []
    let dot = 0
    for (let i = 0; i < queryEmbedding.length; i++) dot += queryEmbedding[i] * entry.vec[i]
    return [{ id, similarity: dot / (Math.sqrt(normQ) * Math.sqrt(entry.normSq)) }]
  })

  // The floor comes from EVERY scored row, before the cut to `limit`: the
  // plateau is a property of the corpus, not of the top of the list.
  const floor = vectorSimilarityFloor(scored.map(s => s.similarity))
  scored.sort((a, b) => b.similarity - a.similarity)
  const top = scored.slice(0, limit)
  if (top.length === 0) return { hits: [], floor }
  // Full rows only for the hits, one primary-key read each (no parameter list that
  // grows with `limit`); a row deleted between the two reads is skipped.
  const getRow = db.prepare('SELECT * FROM memories WHERE id = ?')
  const hits: VectorHit[] = []
  for (const t of top) {
    const memory = getRow.get(t.id) as Memory | undefined
    if (memory) hits.push({ memory, similarity: t.similarity })
  }
  return { hits, floor }
}

/**
 * What a hybrid search actually did. GH #1025: when the FTS branch returns
 * nothing, RRF does not return nothing -- the vector branch fills the whole
 * result list on its own, and the caller gets confident-looking rows with no
 * lexical support and no sign that half the search failed. The trace makes that
 * case observable instead of leaving the caller to infer it.
 */
export interface HybridSearchTrace {
  ftsHits: number
  /** Vector rows that entered the fusion: above the floor, or vouched for lexically. */
  vectorHits: number
  /** The FTS branch found nothing with AND and was retried with OR. */
  ftsRelaxed: boolean
  /** Every returned row came from the vector branch alone. */
  vectorOnly: boolean
  /** Vector-only rows dropped for scoring below the similarity floor. */
  vectorDropped?: number
}

/**
 * Per-row provenance on a hybrid answer, additive to Memory. The header labels
 * the answer as a whole; this labels each row, so a caller holding one row can still tell what vouched for it.
 */
export type HybridSearchHit = Memory & {
  match_kind: 'lexical' | 'vector' | 'lexical+vector'
  /** The fused RRF score the ranking used. */
  score: number
  /** Cosine similarity to the query, when the vector branch scored this row. */
  similarity?: number
}

export async function hybridSearch(
  agentId: string,
  query: string,
  limit: number = 10,
  trace?: HybridSearchTrace,
  category?: string,
  range?: TsRange,
): Promise<HybridSearchHit[]> {
  const k = 60 // RRF constant
  // Per-branch weights (MEMORY_RRF_FTS_WEIGHT / MEMORY_RRF_VECTOR_WEIGHT), 1/1 by
  // default: equal fusion, as before. A model with good multilingual vectors can
  // do better with a lighter keyword branch, whose relaxed OR-matches otherwise
  // pull good vector hits down; that is a measurement per install, not a default.
  const wFts = numericSetting('MEMORY_RRF_FTS_WEIGHT', 1, (n) => n >= 0 && n <= 10)
  const wVec = numericSetting('MEMORY_RRF_VECTOR_WEIGHT', 1, (n) => n >= 0 && n <= 10)

  // FTS5 results
  const ftsTrace = { relaxed: false }
  // Relaxed on purpose, and unchanged by the strict default introduced for the
  // endpoint: the hybrid answer fuses two rankings and already reports which
  // branch produced it, so a loose lexical hit here is labelled, not silent.
  const ftsResults = searchAgentMemories(agentId, query, limit * 2, ftsTrace, true, category, range)
  const ftsIds = new Set(ftsResults.map(m => m.id))

  // Vector results. A row below the floor survives only when the keyword
  // branch found it too: lexical support is evidence of its own. Its fusion
  // score is NOT the one it had before the floor existed: the vector rank below
  // is computed on the already filtered list, so a kept row moves up past the
  // dropped ones and its RRF term grows accordingly.
  const queryEmbedding = await generateEmbedding(query, 'query')
  const vec = queryEmbedding
    ? vectorSearch(agentId, queryEmbedding, limit * 2, category, range)
    : { hits: [] as VectorHit[], floor: 0 }
  const vecResults = vec.hits.filter(h => h.similarity >= vec.floor || ftsIds.has(h.memory.id))
  const vectorDropped = vec.hits.length - vecResults.length

  if (trace) {
    trace.ftsHits = ftsResults.length
    trace.vectorHits = vecResults.length
    trace.ftsRelaxed = ftsTrace.relaxed
    trace.vectorOnly = ftsResults.length === 0 && vecResults.length > 0
    trace.vectorDropped = vectorDropped
  }
  if (ftsResults.length === 0 && vecResults.length > 0) {
    logger.warn(
      { agentId, query, vectorHits: vecResults.length },
      'hybrid search: the keyword branch found nothing, the answer comes from the vector branch alone',
    )
  }

  // Reciprocal Rank Fusion
  const scores: Map<number, number> = new Map()
  const byId: Map<number, Memory> = new Map()
  const similarityById: Map<number, number> = new Map()

  ftsResults.forEach((m, rank) => {
    scores.set(m.id, (scores.get(m.id) || 0) + wFts / (k + rank + 1))
    byId.set(m.id, m)
  })

  vecResults.forEach((h, rank) => {
    const m = h.memory
    scores.set(m.id, (scores.get(m.id) || 0) + wVec / (k + rank + 1))
    similarityById.set(m.id, h.similarity)
    byId.set(m.id, m)
  })

  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1])
  return ranked.slice(0, limit).map(([id, score]): HybridSearchHit => {
    const lexical = ftsIds.has(id)
    const similarity = similarityById.get(id)
    const vector = similarity !== undefined
    return {
      ...byId.get(id)!,
      match_kind: lexical && vector ? 'lexical+vector' : lexical ? 'lexical' : 'vector',
      score,
      ...(vector ? { similarity } : {}),
    }
  })
}

// What one backfill run did. BACKFILLZERO (card 370f34c0): the old bare
// number only counted successes, so "every call failed" and "nothing to do"
// both came back as 0 and the endpoint answered {ok:true,count:0} for both.
// `attempted` separates the two: attempted>0 && embedded===0 is the outage.
export interface BackfillResult {
  attempted: number
  embedded: number
  failed: number
}

export async function backfillEmbeddings(): Promise<BackfillResult> {
  const rows = db.prepare('SELECT id, content, keywords FROM memories WHERE (embedding IS NULL OR (embedding_model IS NOT NULL AND embedding_model != ?)) AND retracted_at IS NULL').all(embedIdentity()) as { id: number; content: string; keywords: string | null }[]
  let count = 0
  // The failure fields of an EARLIER run must not decorate this run's warning: an empty 200 answer returns null
  // without touching them, so without the reset a stale errName / httpStatus would be reported as the cause.
  lastEmbedFailure = null
  for (const row of rows) {
    const text = row.content + (row.keywords ? ' ' + row.keywords : '')
    const emb = await generateEmbedding(text)
    if (emb) {
      // The write only lands if the row still holds the text that was embedded; an
      // edit in between leaves the vector NULL for the next backfill round.
      const stored = db.prepare('UPDATE memories SET embedding = ?, embedding_model = ? WHERE id = ? AND content = ? AND keywords IS ?').run(JSON.stringify(emb), embedIdentity(), row.id, row.content, row.keywords).changes > 0
      forgetCachedEmbedding(row.id)
      if (stored) count++
    }
    // Small delay to not overwhelm Ollama
    await new Promise(r => setTimeout(r, 100))
  }
  if (backfillNeedsWarning(rows.length, count)) {
    // The 2026-09-24/25 signature: work pending, nothing embedded, no error
    // surfaced. One WARN per run names it.
    logger.warn(
      { pending: rows.length, ...(lastEmbedFailure ?? {}), embedModel: EMBED_MODEL },
      lastEmbedErrCode() === 'EMBED_INSECURE_URL'
        ? 'Embedding backfill embedded 0 of the pending memories -- no request was sent: EMBED_API_KEY is set but EMBED_URL is neither https nor loopback; the backlog stays until EMBED_URL is https (or the key is dropped)'
        : 'Embedding backfill embedded 0 of the pending memories -- the embedding backend answered none of them (Ollama not installed/running, or EMBED_MODEL missing); the backlog stays until it does',
    )
  }
  return { attempted: rows.length, embedded: count, failed: rows.length - count }
}

// --- Pending Channel Requests ---

export interface PendingChannelRequest {
  id: number
  agent: string
  channel_id: string
  channel_name: string | null
  user_id: string | null
  requested_at: number
  status: 'pending' | 'approved' | 'denied'
}

export function upsertChannelRequest(agent: string, channelId: string, userId?: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  const sevenDaysAgo = now - 7 * 86400
  const existing = db.prepare(
    "SELECT id FROM pending_channel_requests WHERE agent = ? AND channel_id = ? AND (status = 'pending' OR (status = 'denied' AND COALESCE(resolved_at, requested_at) > ?))"
  ).get(agent, channelId, sevenDaysAgo)
  if (existing) return false
  db.prepare(
    'INSERT INTO pending_channel_requests (agent, channel_id, user_id, requested_at, status) VALUES (?, ?, ?, ?, ?)'
  ).run(agent, channelId, userId ?? null, now, 'pending')
  return true
}

export function listPendingChannelRequests(agent: string): PendingChannelRequest[] {
  return db.prepare(
    "SELECT * FROM pending_channel_requests WHERE agent = ? AND status = 'pending' ORDER BY requested_at DESC"
  ).all(agent) as PendingChannelRequest[]
}

export function updateChannelRequestStatus(id: number, status: 'approved' | 'denied'): boolean {
  const now = Math.floor(Date.now() / 1000)
  return db.prepare(
    'UPDATE pending_channel_requests SET status = ?, resolved_at = ? WHERE id = ? AND status = ?'
  ).run(status, now, id, 'pending').changes > 0
}

export function updateChannelRequestName(id: number, channelName: string): void {
  db.prepare('UPDATE pending_channel_requests SET channel_name = ? WHERE id = ?').run(channelName, id)
}

// --- Telegram History ---

export function saveTelegramMessage(
  chatId: string,
  messageId: string,
  direction: 'in' | 'out',
  text: string,
  userId?: string,
  ts?: number,
): void {
  const now = ts ?? Math.floor(Date.now() / 1000)
  db.prepare(
    `INSERT OR IGNORE INTO telegram_history (chat_id, message_id, user_id, direction, text, ts)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(chatId, messageId, userId ?? null, direction, text, now)
}

export interface TelegramHistoryRow {
  id: number
  chat_id: string
  message_id: string
  user_id: string | null
  direction: 'in' | 'out'
  text: string
  ts: number
}

export function getTelegramHistory(chatId: string, limit: number = 50): TelegramHistoryRow[] {
  return db.prepare(
    'SELECT * FROM telegram_history WHERE chat_id = ? ORDER BY ts DESC LIMIT ?'
  ).all(chatId, limit) as TelegramHistoryRow[]
}

// --- Idea Box ---

export interface IdeaBoxRow {
  id: string
  title: string
  description: string | null
  category: string
  scope: 'munka' | 'szemelyes'
  status: 'new' | 'reviewed' | 'kanban' | 'rejected'
  source: string
  kanban_id: string | null
  impact: number | null
  effort: number | null
  created_at: number
  updated_at: number
}

export function listIdeas(opts?: { status?: string; category?: string; scope?: IdeaBoxRow['scope'] }): IdeaBoxRow[] {
  let q = 'SELECT * FROM idea_box WHERE 1=1'
  const params: string[] = []
  if (opts?.status) { q += ' AND status = ?'; params.push(opts.status) }
  if (opts?.category) { q += ' AND category = ?'; params.push(opts.category) }
  if (opts?.scope) { q += ' AND scope = ?'; params.push(opts.scope) }
  q += ' ORDER BY created_at DESC'
  return db.prepare(q).all(...params) as IdeaBoxRow[]
}

export function createIdea(idea: Omit<IdeaBoxRow, 'created_at' | 'updated_at'>): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    `INSERT INTO idea_box (id, title, description, category, scope, status, source, kanban_id, impact, effort, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(idea.id, idea.title, idea.description ?? null, idea.category, idea.scope, idea.status, idea.source, idea.kanban_id ?? null, idea.impact ?? null, idea.effort ?? null, now, now)
}

export function updateIdea(id: string, patch: Partial<Pick<IdeaBoxRow, 'title' | 'description' | 'category' | 'scope' | 'status' | 'kanban_id' | 'impact' | 'effort'>>): boolean {
  const now = Math.floor(Date.now() / 1000)
  const sets: string[] = ['updated_at = ?']
  const params: unknown[] = [now]
  if (patch.title !== undefined) { sets.push('title = ?'); params.push(patch.title) }
  if (patch.description !== undefined) { sets.push('description = ?'); params.push(patch.description) }
  if (patch.category !== undefined) { sets.push('category = ?'); params.push(patch.category) }
  if (patch.scope !== undefined) { sets.push('scope = ?'); params.push(patch.scope) }
  if (patch.status !== undefined) { sets.push('status = ?'); params.push(patch.status) }
  if (patch.kanban_id !== undefined) { sets.push('kanban_id = ?'); params.push(patch.kanban_id) }
  if (patch.impact !== undefined) { sets.push('impact = ?'); params.push(patch.impact) }
  if (patch.effort !== undefined) { sets.push('effort = ?'); params.push(patch.effort) }
  params.push(id)
  return db.prepare(`UPDATE idea_box SET ${sets.join(', ')} WHERE id = ?`).run(...params).changes > 0
}

// The idea's attachments and comments go with it (no foreign keys hold them). Its idea_status_log rows stay: that
// table is an audit log, read by the audit page and pruned by AUDIT_LOG_RETENTION_DAYS, so it outlives the idea.
export function deleteIdea(id: string): boolean {
  const remove = db.transaction(() => {
    db.prepare('DELETE FROM idea_attachments WHERE idea_id = ?').run(id)
    db.prepare('DELETE FROM idea_comments WHERE idea_id = ?').run(id)
    return db.prepare('DELETE FROM idea_box WHERE id = ?').run(id).changes > 0
  })
  return remove()
}

export function listIdeaCategories(): string[] {
  return (db.prepare('SELECT DISTINCT category FROM idea_box ORDER BY category').all() as { category: string }[]).map(r => r.category)
}

// --- Team notes ---

export interface TeamNoteRow {
  id: string
  assignee: string
  content: string
  due_date: string | null
  created_at: number
  created_by: string
  deleted_at: number | null
  deleted_by: string | null
  delete_reason: string | null
}

/**
 * Active notes, due_date ascending with undated notes last, then oldest first.
 * `assignee` narrows to that assignee's lines plus the 'mindenki' (everyone)
 * lines. `includeDeletedSince` (unix s) also returns notes soft-deleted at or
 * after that moment.
 */
export function listTeamNotes(opts?: { assignee?: string; includeDeletedSince?: number }): TeamNoteRow[] {
  let q = 'SELECT * FROM team_notes WHERE '
  const params: unknown[] = []
  if (opts?.includeDeletedSince !== undefined) {
    q += '(deleted_at IS NULL OR deleted_at >= ?)'
    params.push(opts.includeDeletedSince)
  } else {
    q += 'deleted_at IS NULL'
  }
  // Case-insensitive: the API stores lower-case, but a row written before
  // that (or straight into the table) must not fall out of the filter.
  if (opts?.assignee) { q += " AND (lower(assignee) = lower(?) OR lower(assignee) = 'mindenki')"; params.push(opts.assignee) }
  q += ' ORDER BY (due_date IS NULL), due_date ASC, created_at ASC, rowid ASC'
  return db.prepare(q).all(...params) as TeamNoteRow[]
}

export function getTeamNote(id: string): TeamNoteRow | undefined {
  return db.prepare('SELECT * FROM team_notes WHERE id = ?').get(id) as TeamNoteRow | undefined
}

export function createTeamNote(note: Pick<TeamNoteRow, 'id' | 'assignee' | 'content' | 'due_date' | 'created_by'>): void {
  db.prepare(
    `INSERT INTO team_notes (id, assignee, content, due_date, created_at, created_by)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(note.id, note.assignee, note.content, note.due_date ?? null, Math.floor(Date.now() / 1000), note.created_by)
}

/** Soft delete; returns false when missing or already deleted. */
export function softDeleteTeamNote(id: string, by: string, reason: string | null): boolean {
  return db.prepare(
    'UPDATE team_notes SET deleted_at = ?, deleted_by = ?, delete_reason = ? WHERE id = ? AND deleted_at IS NULL'
  ).run(Math.floor(Date.now() / 1000), by, reason, id).changes > 0
}

// --- Idea Comments ---

export interface IdeaComment {
  id: number
  idea_id: string
  author: string
  content: string
  created_at: number
}

export function getIdeaComments(ideaId: string): IdeaComment[] {
  return db.prepare('SELECT * FROM idea_comments WHERE idea_id = ? ORDER BY created_at ASC').all(ideaId) as IdeaComment[]
}

export function addIdeaComment(ideaId: string, author: string, content: string): IdeaComment {
  const now = Math.floor(Date.now() / 1000)
  const info = db.prepare(
    'INSERT INTO idea_comments (idea_id, author, content, created_at) VALUES (?, ?, ?, ?)'
  ).run(ideaId, author, content, now)
  db.prepare('UPDATE idea_box SET updated_at = ? WHERE id = ?').run(now, ideaId)
  return { id: Number(info.lastInsertRowid), idea_id: ideaId, author, content, created_at: now }
}

// --- Idea Attachments ---

export interface IdeaAttachmentRow {
  id: string
  idea_id: string
  filename: string
  stored_path: string
  mime: string
  size: number
  extracted_text: string | null
  created_at: number
}

export function listIdeaAttachments(ideaId: string): IdeaAttachmentRow[] {
  return db.prepare('SELECT * FROM idea_attachments WHERE idea_id = ? ORDER BY created_at ASC').all(ideaId) as IdeaAttachmentRow[]
}

export function getIdeaAttachment(id: string): IdeaAttachmentRow | undefined {
  return db.prepare('SELECT * FROM idea_attachments WHERE id = ?').get(id) as IdeaAttachmentRow | undefined
}

export function addIdeaAttachment(row: IdeaAttachmentRow): void {
  db.prepare(
    `INSERT INTO idea_attachments (id, idea_id, filename, stored_path, mime, size, extracted_text, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(row.id, row.idea_id, row.filename, row.stored_path, row.mime, row.size, row.extracted_text ?? null, row.created_at)
}

export function deleteIdeaAttachment(id: string): boolean {
  return db.prepare('DELETE FROM idea_attachments WHERE id = ?').run(id).changes > 0
}

// --- Idea Status Log ---

export interface IdeaStatusLogRow {
  id: number
  idea_id: string
  from_status: string | null
  to_status: string
  actor: string
  note: string | null
  created_at: number
}

export function logIdeaStatusChange(
  ideaId: string,
  fromStatus: string | null,
  toStatus: string,
  actor: string,
  note?: string,
): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'INSERT INTO idea_status_log (idea_id, from_status, to_status, actor, note, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(ideaId, fromStatus ?? null, toStatus, actor, note ?? null, now)
}

export function getIdeaStatusLog(ideaId: string): IdeaStatusLogRow[] {
  return db.prepare('SELECT * FROM idea_status_log WHERE idea_id = ? ORDER BY created_at ASC').all(ideaId) as IdeaStatusLogRow[]
}

// Revert a promoted idea back to 'reviewed' when its kanban card is deleted or archived.
// Returns the idea id if a matching idea was found and reverted, null otherwise.
export function revertIdeaFromKanban(kanbanId: string): string | null {
  const idea = db.prepare("SELECT id, status FROM idea_box WHERE kanban_id = ? AND status = 'kanban'").get(kanbanId) as { id: string; status: string } | undefined
  if (!idea) return null
  const now = Math.floor(Date.now() / 1000)
  db.prepare("UPDATE idea_box SET status = 'reviewed', kanban_id = NULL, updated_at = ? WHERE id = ?").run(now, idea.id)
  logIdeaStatusChange(idea.id, 'kanban', 'reviewed', 'system', `Kanban card removed: ${kanbanId}`)
  return idea.id
}

// --- Tool Call Log ---

export function logToolCall(
  sessionId: string,
  toolName: string,
  inputSummary: string | null,
  success = true,
  agentId: string | null = null,
  traceId: string | null = null,
  durationMs: number | null = null,
): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'INSERT INTO tool_call_log (session_id, tool_name, input_summary, success, created_at, agent_id, trace_id, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(sessionId, toolName, inputSummary, success ? 1 : 0, now, agentId, traceId, durationMs)
}

export interface ToolCallLogRow {
  id: number
  session_id: string
  tool_name: string
  input_summary: string | null
  success: number
  created_at: number
  agent_id: string | null
  trace_id: string | null
  duration_ms: number | null
}

export interface WorkflowCandidate {
  session_id: string
  tool_calls: ToolCallLogRow[]
  start_ts: number
  end_ts: number
  duration_minutes: number
}

export function getRecentToolCalls(sinceSecs: number): ToolCallLogRow[] {
  const cutoff = Math.floor(Date.now() / 1000) - sinceSecs
  return db.prepare('SELECT * FROM tool_call_log WHERE created_at >= ? ORDER BY created_at ASC').all(cutoff) as ToolCallLogRow[]
}

// Per-agent tool-call telemetry for the status view, in ONE query.
//
// `total` distinguishes the two answers the view must never conflate: an agent
// missing from this map has NO telemetry (the hook is not registered for it),
// which is not the same as an agent that made zero calls since it started.
// `sinceWork` counts only the calls after the given per-agent start time.
export function getAgentToolActivity(
  windowSecs: number,
  workStartByAgent: Record<string, number | null> = {},
): Record<string, { total: number; sinceWork: number; lastAt: number }> {
  const cutoff = Math.floor(Date.now() / 1000) - windowSecs
  const rows = db.prepare(
    `SELECT agent_id, COUNT(*) AS total, MAX(created_at) AS last_at
     FROM tool_call_log
     WHERE created_at >= ? AND agent_id IS NOT NULL
     GROUP BY agent_id`
  ).all(cutoff) as { agent_id: string; total: number; last_at: number }[]

  const out: Record<string, { total: number; sinceWork: number; lastAt: number }> = {}
  const sinceStmt = db.prepare(
    'SELECT COUNT(*) AS n FROM tool_call_log WHERE agent_id = ? AND created_at >= ?'
  )
  for (const r of rows) {
    const start = workStartByAgent[r.agent_id]
    const sinceWork = start == null
      ? r.total
      : (sinceStmt.get(r.agent_id, Math.max(start, cutoff)) as { n: number }).n
    out[r.agent_id] = { total: r.total, sinceWork, lastAt: r.last_at }
  }
  return out
}

// Last inbound (task handed TO the agent) and last outbound (the agent itself
// reporting) per agent. delivered_at is the honest inbound stamp: a row exists
// from the moment it is queued, but it only reached the agent once delivered.
export function getAgentMessageActivity(): Record<string, {
  lastInboundAt: number | null
  lastOutboundAt: number | null
  lastInboundSubject: string | null
}> {
  const out: Record<string, { lastInboundAt: number | null; lastOutboundAt: number | null; lastInboundSubject: string | null }> = {}
  const ensure = (a: string) => (out[a] ??= { lastInboundAt: null, lastOutboundAt: null, lastInboundSubject: null })

  const inbound = db.prepare(
    `SELECT to_agent AS agent, MAX(delivered_at) AS at
     FROM agent_messages WHERE delivered_at IS NOT NULL GROUP BY to_agent`
  ).all() as { agent: string; at: number }[]
  for (const r of inbound) ensure(r.agent).lastInboundAt = r.at

  const outbound = db.prepare(
    `SELECT from_agent AS agent, MAX(created_at) AS at
     FROM agent_messages GROUP BY from_agent`
  ).all() as { agent: string; at: number }[]
  for (const r of outbound) ensure(r.agent).lastOutboundAt = r.at

  const subjectStmt = db.prepare(
    `SELECT content FROM agent_messages
     WHERE to_agent = ? AND delivered_at IS NOT NULL
     ORDER BY delivered_at DESC LIMIT 1`
  )
  for (const agent of Object.keys(out)) {
    if (out[agent].lastInboundAt === null) continue
    const row = subjectStmt.get(agent) as { content: string } | undefined
    if (row) out[agent].lastInboundSubject = row.content.split('\n')[0].slice(0, 120)
  }
  return out
}

// The card each agent currently has in_progress, with the moment it entered
// that status. enteredStatusAt comes from kanban_card_events and is null for
// cards whose transition predates the event log covering this path -- null, not
// a guess: updated_at moves on every edit and would silently misreport age.
export function getAgentCurrentCards(): Record<string, { id: string; title: string; enteredStatusAt: number | null }> {
  const cards = db.prepare(
    `SELECT id, title, assignee FROM kanban_cards
     WHERE status = 'in_progress' AND archived_at IS NULL AND assignee IS NOT NULL
     ORDER BY updated_at DESC`
  ).all() as { id: string; title: string; assignee: string }[]

  const enteredStmt = db.prepare(
    `SELECT MAX(created_at) AS at FROM kanban_card_events
     WHERE card_id = ? AND to_status = 'in_progress'`
  )
  const out: Record<string, { id: string; title: string; enteredStatusAt: number | null }> = {}
  for (const c of cards) {
    // One row per agent: the most recently touched card wins, matching the
    // one-in_progress-card-at-a-time rule the fleet already works under.
    if (out[c.assignee]) continue
    const at = (enteredStmt.get(c.id) as { at: number | null } | undefined)?.at ?? null
    out[c.assignee] = { id: c.id, title: c.title, enteredStatusAt: at }
  }
  return out
}

export function analyzeWorkflowCandidates(sinceSecs = 3600, minToolCalls = 5, gapSecs = 300): WorkflowCandidate[] {
  const calls = getRecentToolCalls(sinceSecs)
  if (calls.length === 0) return []

  // Group by session_id, then split by time gaps > gapSecs
  const bySession: Map<string, ToolCallLogRow[]> = new Map()
  for (const c of calls) {
    if (!bySession.has(c.session_id)) bySession.set(c.session_id, [])
    bySession.get(c.session_id)!.push(c)
  }

  const candidates: WorkflowCandidate[] = []
  for (const [sessionId, sessionCalls] of bySession) {
    // Split into chunks by time gap
    const chunks: ToolCallLogRow[][] = []
    let current: ToolCallLogRow[] = [sessionCalls[0]]
    for (let i = 1; i < sessionCalls.length; i++) {
      if (sessionCalls[i].created_at - sessionCalls[i - 1].created_at > gapSecs) {
        chunks.push(current)
        current = []
      }
      current.push(sessionCalls[i])
    }
    chunks.push(current)

    for (const chunk of chunks) {
      if (chunk.length >= minToolCalls) {
        candidates.push({
          session_id: sessionId,
          tool_calls: chunk,
          start_ts: chunk[0].created_at,
          end_ts: chunk[chunk.length - 1].created_at,
          duration_minutes: Math.round((chunk[chunk.length - 1].created_at - chunk[0].created_at) / 60),
        })
      }
    }
  }

  return candidates
}

export function pruneToolCallLog(olderThanSecs = 86400): void {
  const cutoff = Math.floor(Date.now() / 1000) - olderThanSecs
  db.prepare('DELETE FROM tool_call_log WHERE created_at < ?').run(cutoff)
}

// --- Skill Usage Log ---

export interface SkillUsageRow {
  id: number
  agent_id: string
  skill_name: string
  trigger_type: 'tool_call' | 'skill_read'
  session_id: string | null
  created_at: number
}

export interface SkillUsageStatRow {
  skill_name: string
  call_count: number
  read_count: number
  total_count: number
  agent_count: number
  last_used_at: number
}

export function logSkillUsage(
  agentId: string,
  skillName: string,
  triggerType: 'tool_call' | 'skill_read',
  sessionId?: string | null,
): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'INSERT INTO skill_usage (agent_id, skill_name, trigger_type, session_id, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(agentId, skillName, triggerType, sessionId ?? null, now)
}

export function getSkillUsageRows(opts: {
  since?: number
  agentId?: string
  skillName?: string
  limit?: number
}): SkillUsageRow[] {
  const { since, agentId, skillName, limit = 500 } = opts
  const cutoff = since ? Math.floor(Date.now() / 1000) - since : 0
  const conditions: string[] = ['created_at >= ?']
  const params: unknown[] = [cutoff]
  if (agentId) { conditions.push('agent_id = ?'); params.push(agentId) }
  if (skillName) { conditions.push('skill_name = ?'); params.push(skillName) }
  params.push(limit)
  return db.prepare(
    `SELECT * FROM skill_usage WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC LIMIT ?`,
  ).all(...params) as SkillUsageRow[]
}

export function getSkillUsageStats(sinceSecs?: number): SkillUsageStatRow[] {
  const cutoff = sinceSecs ? Math.floor(Date.now() / 1000) - sinceSecs : 0
  return db.prepare(`
    SELECT
      skill_name,
      SUM(CASE WHEN trigger_type = 'tool_call' THEN 1 ELSE 0 END) AS call_count,
      SUM(CASE WHEN trigger_type = 'skill_read' THEN 1 ELSE 0 END) AS read_count,
      COUNT(*) AS total_count,
      COUNT(DISTINCT agent_id) AS agent_count,
      MAX(created_at) AS last_used_at
    FROM skill_usage
    WHERE created_at >= ?
    GROUP BY skill_name
    ORDER BY total_count DESC
  `).all(cutoff) as SkillUsageStatRow[]
}

// --- Config Change Log ---
// Pass null for oldValue/newValue when the registry entry is secret:true --
// this keeps secret values out of the audit trail entirely rather than
// relying on a UI to not display them.
export function logConfigChange(
  key: string,
  oldValue: string | number | null,
  newValue: string | number | null,
  actor: string,
): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'INSERT INTO config_change_log (key, old_value, new_value, actor, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(key, oldValue === null ? null : String(oldValue), newValue === null ? null : String(newValue), actor, now)
}

// --- Action log (#2838) ---
export interface ActionLogRow {
  id: number
  created_at: number
  type: string
  agent_id: string | null
  keys: string
  summary: string
  dedup: string | null
}

/** Append one action row. Returns false when `dedup` is set and a row with it already exists. */
export function insertActionLog(row: {
  type: string; summary: string; keys?: Record<string, string>; agentId?: string | null; createdAt?: number; dedup?: string | null
}): boolean {
  const r = db.prepare(
    'INSERT OR IGNORE INTO action_log (created_at, type, agent_id, keys, summary, dedup) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(row.createdAt ?? Math.floor(Date.now() / 1000), row.type, row.agentId ?? null, JSON.stringify(row.keys ?? {}),
    row.summary, row.dedup ?? null)
  return r.changes > 0
}

export function listActionLog(limit = 100): ActionLogRow[] {
  return db.prepare('SELECT * FROM action_log ORDER BY created_at DESC, id DESC LIMIT ?').all(limit) as ActionLogRow[]
}

/** DASHUSERGATE1123: how many audit rows of `key` with this new_value were written since `sinceSec` (unix seconds). */
export function countConfigChangesSince(key: string, newValue: string, sinceSec: number): number {
  const row = db.prepare(
    'SELECT COUNT(*) AS n FROM config_change_log WHERE key = ? AND new_value = ? COLLATE NOCASE AND created_at >= ?',
  ).get(key, newValue, sinceSec) as { n: number }
  return row.n
}

export interface ConfigChangeLogRow {
  id: number
  key: string
  old_value: string | null
  new_value: string | null
  actor: string
  created_at: number
}

// --- Support access (SUPPORTKULCS1109) ---
export type SupportRevokedVia = 'button' | 'command' | 'external' | 'replaced' | 'security_reset' | 'password_change' | 'user_delete' | 'tampered'

export interface SupportConsentRow {
  id: number
  grant_id: string
  consent_version: number
  consent_sha256: string | null
  consent_lang: 'hu' | 'en' | null
  consent_at: string
  locale: string | null
  key_names: string
  created_via: 'button' | 'command'
  actor: string
  created_at: number
  revoked_at: number | null
  revoked_via: SupportRevokedVia | null
}

/** One enabling. A second row for the same grant id is not written (the first stays). True when a row was written. */
export function insertSupportConsent(row: {
  grantId: string
  consentVersion: number
  consentSha256: string | null
  consentLang: 'hu' | 'en' | null
  consentAt: string
  locale: string | null
  keyNames: readonly string[]
  createdVia: 'button' | 'command'
  actor: string
}): boolean {
  const info = db.prepare(
    'INSERT OR IGNORE INTO support_consents (grant_id, consent_version, consent_sha256, consent_lang, consent_at, locale, key_names, created_via, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(row.grantId, row.consentVersion, row.consentSha256, row.consentLang, row.consentAt, row.locale, row.keyNames.join(','), row.createdVia, row.actor, Math.floor(Date.now() / 1000))
  return info.changes === 1
}

/** Close every open consent row (standby went off). Returns how many rows it closed. */
export function revokeOpenSupportConsents(via: SupportRevokedVia): number {
  return db.prepare('UPDATE support_consents SET revoked_at = ?, revoked_via = ? WHERE revoked_at IS NULL').run(Math.floor(Date.now() / 1000), via).changes
}

export function listSupportConsents(limit = 50): SupportConsentRow[] {
  return db.prepare('SELECT * FROM support_consents ORDER BY created_at DESC, id DESC LIMIT ?').all(limit) as SupportConsentRow[]
}

/** The stored support password state, parsed; undefined when there is none yet, null when it does not parse. */
export function loadSupportPasswordStateRaw(): unknown {
  const row = db.prepare('SELECT state FROM support_password_state WHERE id = 1').get() as { state: string } | undefined
  if (row === undefined) return undefined
  try {
    return JSON.parse(row.state)
  } catch {
    return null
  }
}

export function saveSupportPasswordState(state: object): void {
  db.prepare(
    'INSERT INTO support_password_state (id, state, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at',
  ).run(JSON.stringify(state), Math.floor(Date.now() / 1000))
}

export function getRecentConfigChanges(limit = 200): ConfigChangeLogRow[] {
  // id DESC as a tiebreaker: created_at has 1-second resolution, so two
  // saves in the same second would otherwise sort arbitrarily.
  return db.prepare('SELECT * FROM config_change_log ORDER BY created_at DESC, id DESC LIMIT ?').all(limit) as ConfigChangeLogRow[]
}

// --- Store File Audit ---

export interface StoreFileAuditRow {
  id: number
  rel_path: string
  event_type: string
  is_sensitive: number
  file_size: number | null
  agent: string | null
  created_at: number
}

export function logStoreFileEvent(
  relPath: string,
  eventType: string,
  isSensitive: number,
  fileSize: number | null,
  agent: string | null = null,
): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'INSERT INTO store_file_audit (rel_path, event_type, is_sensitive, file_size, agent, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(relPath, eventType, isSensitive, fileSize, agent, now)
}

export function getRecentStoreFileEvents(limit = 200): StoreFileAuditRow[] {
  return db.prepare('SELECT * FROM store_file_audit ORDER BY created_at DESC, id DESC LIMIT ?').all(limit) as StoreFileAuditRow[]
}

// --- Unified Audit Log Query ---

export type AuditSource = 'config' | 'idea' | 'store' | 'diary'

export interface AuditLogEntry {
  id: number
  source: AuditSource
  created_at: number
  actor?: string
  // config
  key?: string
  old_value?: string | null
  new_value?: string | null
  // idea
  idea_id?: string
  from_status?: string | null
  to_status?: string
  note?: string | null
  // store
  rel_path?: string
  event_type?: string
  is_sensitive?: number
  file_size?: number | null
  // diary (daily_logs + memories)
  agent_id?: string
  content?: string
  category?: string
  keywords?: string
  entry_type?: 'log' | 'memory'
}

export function queryAuditLog(opts: {
  sources: AuditSource[]
  from?: number
  to?: number
  q?: string
  agent?: string
  limit: number
}): AuditLogEntry[] {
  const { sources, from, to, q, agent, limit } = opts
  const all: AuditSource[] = ['config', 'idea', 'store', 'diary']
  const active = sources.length > 0 ? sources : all

  const parts: AuditLogEntry[] = []

  if (active.includes('config')) {
    let sql = 'SELECT id, key, old_value, new_value, actor, created_at FROM config_change_log WHERE 1=1'
    const params: unknown[] = []
    if (from) { sql += ' AND created_at >= ?'; params.push(from) }
    if (to)   { sql += ' AND created_at <= ?'; params.push(to) }
    if (q)    { sql += ' AND (key LIKE ? OR old_value LIKE ? OR new_value LIKE ? OR actor LIKE ?)'; const p = `%${q}%`; params.push(p, p, p, p) }
    sql += ' ORDER BY created_at DESC, id DESC LIMIT ?'; params.push(limit)
    const rows = db.prepare(sql).all(...params) as ConfigChangeLogRow[]
    for (const r of rows) parts.push({ ...r, source: 'config' })
  }

  if (active.includes('idea')) {
    let sql = 'SELECT id, idea_id, from_status, to_status, actor, note, created_at FROM idea_status_log WHERE 1=1'
    const params: unknown[] = []
    if (from) { sql += ' AND created_at >= ?'; params.push(from) }
    if (to)   { sql += ' AND created_at <= ?'; params.push(to) }
    if (q)    { sql += ' AND (idea_id LIKE ? OR to_status LIKE ? OR note LIKE ? OR actor LIKE ?)'; const p = `%${q}%`; params.push(p, p, p, p) }
    sql += ' ORDER BY created_at DESC, id DESC LIMIT ?'; params.push(limit)
    const rows = db.prepare(sql).all(...params) as Array<{ id: number; idea_id: string; from_status: string | null; to_status: string; actor: string; note: string | null; created_at: number }>
    for (const r of rows) parts.push({ ...r, source: 'idea' })
  }

  if (active.includes('store')) {
    let sql = 'SELECT id, rel_path, event_type, is_sensitive, file_size, agent, created_at FROM store_file_audit WHERE 1=1'
    const params: unknown[] = []
    if (from) { sql += ' AND created_at >= ?'; params.push(from) }
    if (to)   { sql += ' AND created_at <= ?'; params.push(to) }
    if (agent) { sql += ' AND agent = ?'; params.push(agent) }
    if (q)    { sql += ' AND (rel_path LIKE ? OR agent LIKE ?)'; const p = `%${q}%`; params.push(p, p) }
    sql += ' ORDER BY created_at DESC, id DESC LIMIT ?'; params.push(limit)
    const rows = db.prepare(sql).all(...params) as StoreFileAuditRow[]
    for (const r of rows) parts.push({ ...r, source: 'store' })
  }

  if (active.includes('diary')) {
    // daily_logs
    let logSql = 'SELECT id, agent_id, content, created_at FROM daily_logs WHERE 1=1'
    const logParams: unknown[] = []
    if (from)  { logSql += ' AND created_at >= ?'; logParams.push(from) }
    if (to)    { logSql += ' AND created_at <= ?'; logParams.push(to) }
    if (agent) { logSql += ' AND agent_id = ?'; logParams.push(agent) }
    if (q)     { logSql += ' AND content LIKE ?'; logParams.push(`%${q}%`) }
    logSql += ' ORDER BY created_at DESC, id DESC LIMIT ?'; logParams.push(limit)
    const logRows = db.prepare(logSql).all(...logParams) as Array<{ id: number; agent_id: string; content: string; created_at: number }>
    for (const r of logRows) parts.push({ id: r.id, source: 'diary', created_at: r.created_at, agent_id: r.agent_id, content: r.content, entry_type: 'log' })

    // memories. A daily-log entry's `[Napló ...]` mirror (linked in daily_log_memory)
    // is the same entry the log rows above already list, so it is left out here, the
    // way recall leaves it out (#2428). Real memories and unmirrored log rows stay.
    let memSql = `SELECT id, agent_id, content, category, keywords, created_at FROM memories WHERE ${NOT_MIRROR}`
    const memParams: unknown[] = []
    if (from)  { memSql += ' AND created_at >= ?'; memParams.push(from) }
    if (to)    { memSql += ' AND created_at <= ?'; memParams.push(to) }
    if (agent) { memSql += ' AND agent_id = ?'; memParams.push(agent) }
    if (q)     { memSql += ' AND (content LIKE ? OR keywords LIKE ?)'; memParams.push(`%${q}%`, `%${q}%`) }
    memSql += ' ORDER BY created_at DESC, id DESC LIMIT ?'; memParams.push(limit)
    const memRows = db.prepare(memSql).all(...memParams) as Array<{ id: number; agent_id: string; content: string; category: string; keywords: string | null; created_at: number }>
    for (const r of memRows) parts.push({ id: r.id, source: 'diary', created_at: r.created_at, agent_id: r.agent_id, content: r.content, category: r.category, keywords: r.keywords ?? undefined, entry_type: 'memory' })
  }

  // Merge and sort by created_at DESC, then id DESC as tiebreaker
  parts.sort((a, b) => b.created_at - a.created_at || (b.id ?? 0) - (a.id ?? 0))
  return parts.slice(0, limit)
}

// Prune all three audit tables to AUDIT_LOG_RETENTION_DAYS. Called from the
// daily decay sweep so old entries do not accumulate indefinitely.
export function pruneAuditLogs(): void {
  const retentionDays = Number(getEffectiveSettingValue('AUDIT_LOG_RETENTION_DAYS'))
  const cutoff = Math.floor(Date.now() / 1000) - retentionDays * 86400
  db.prepare('DELETE FROM config_change_log WHERE created_at < ?').run(cutoff)
  db.prepare('DELETE FROM idea_status_log WHERE created_at < ?').run(cutoff)
  db.prepare('DELETE FROM store_file_audit WHERE created_at < ?').run(cutoff)
}

// Prune token_usage rows older than TOKEN_USAGE_RETENTION_DAYS. The table is the
// main DB-growth driver (one row per inbound token-log event); without this it
// grows unbounded. Called from the daily decay sweep. `timestamp` is unix
// SECONDS. Returns the number of rows removed (for logging).
export function pruneTokenUsage(): number {
  const retentionDays = Number(getEffectiveSettingValue('TOKEN_USAGE_RETENTION_DAYS'))
  const cutoff = Math.floor(Date.now() / 1000) - retentionDays * 86400
  const info = db.prepare('DELETE FROM token_usage WHERE timestamp < ?').run(cutoff)
  return info.changes
}

// The decay-sweep cadence. Lives HERE, beside the prune it drives, because
// db.ts is what needs it for the lag tolerance below and memory.ts already
// imports from db.ts -- putting it there would close an import cycle.
// index.ts sweeps once at boot AND on this interval, so a restart only ever
// SHORTENS the gap between two sweeps.
export const DECAY_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000

/**
 * HBDBKUSZOB823: whether the daily token_usage prune is still running.
 *
 * WHY THIS AND NOT A DB-SIZE THRESHOLD. The heartbeat carried a
 * `dbSize > 100 MB` warning. Measured 2026-09-13: the DB is 481.7 MB and about
 * 65 % of it IS the token ledger, which this sweep holds at exactly
 * TOKEN_USAGE_RETENTION_DAYS (oldest row: 90.01 days against a 90-day
 * retention). The size is bounded BY DESIGN and can never fall under such a
 * threshold, so the warning can never go quiet -- and the one failure it
 * claims to watch, the prune silently stopping, is invisible to it, because
 * "the DB is big" is already permanently true.
 *
 * WHAT THE LAG MEASURES. Rows below `now - retention` are deleted, so the
 * oldest surviving row's overshoot past that cutoff IS the time since the last
 * successful sweep. No separate last-run bookkeeping, and a sweep that ran but
 * deleted nothing cannot fake it.
 *
 * WHY TWO SWEEP CYCLES AND NOT A ROUND NUMBER. Measured on the live DB the
 * same day: 50 rows sat past the cutoff, the oldest overshooting by 16.4
 * MINUTES -- rows that merely aged past it since the last sweep. So a naive
 * "oldest row older than retention" test is true almost always and would die
 * of false positives exactly the way the size threshold died of always-true.
 * The tolerance is derived from DECAY_SWEEP_INTERVAL_MS so it cannot drift
 * from the real cadence; two cycles means two consecutive missed sweeps with
 * no restart in between, which is not jitter.
 *
 * A STATE, never a bare number: 'empty' (no rows yet) is a fresh install with
 * nothing to judge, and must read as neither healthy nor broken.
 */
export const TOKEN_PRUNE_OLDEST_SQL = 'SELECT MIN(timestamp) AS oldest FROM token_usage'

export const TOKEN_PRUNE_TOLERANCE_CYCLES = 2

export interface TokenPruneLag {
  state: 'ok' | 'stale' | 'empty'
  retention_days: number
  tolerance_hours: number
  /** Hours the oldest row overshoots the cutoff = time since the last sweep. */
  lag_hours: number | null
  oldest_age_days: number | null
}

/**
 * The verdict itself, as a PURE function: three lines of decision inside a
 * DB-reading wrapper is exactly the place a later refactor drops in silence,
 * with only an end-to-end run left to notice. Exported so the controls run
 * against the SHIPPED decision and not a re-typed equivalent.
 */
export function classifyTokenPruneLag(
  oldestTimestamp: number | null,
  retentionDays: number,
  nowSeconds: number,
  toleranceHours: number,
): TokenPruneLag {
  if (oldestTimestamp == null) {
    return {
      state: 'empty',
      retention_days: retentionDays,
      tolerance_hours: toleranceHours,
      lag_hours: null,
      oldest_age_days: null,
    }
  }
  const ageSeconds = nowSeconds - oldestTimestamp
  const lagHours = (ageSeconds - retentionDays * 86400) / 3600
  return {
    // A negative lag (nothing has aged past the cutoff yet) is healthy, not a
    // finding -- it only means the sweep ran recently.
    state: lagHours > toleranceHours ? 'stale' : 'ok',
    retention_days: retentionDays,
    tolerance_hours: toleranceHours,
    lag_hours: Math.round(lagHours * 100) / 100,
    oldest_age_days: Math.round((ageSeconds / 86400) * 100) / 100,
  }
}

export function getTokenPruneLag(): TokenPruneLag {
  const row = db.prepare(TOKEN_PRUNE_OLDEST_SQL).get() as { oldest: number | null } | undefined
  return classifyTokenPruneLag(
    row?.oldest ?? null,
    Number(getEffectiveSettingValue('TOKEN_USAGE_RETENTION_DAYS')),
    Math.floor(Date.now() / 1000),
    (TOKEN_PRUNE_TOLERANCE_CYCLES * DECAY_SWEEP_INTERVAL_MS) / 3_600_000,
  )
}

// Retention window for one of the opt-in prunes below, or null when the owner
// has not switched it on. These four tables (conversation_log, otel_spans,
// agent_messages, tool_call_log) keep everything by default: 0 means "keep
// forever", and so does a value that does not parse to a positive integer
// (an empty .env entry, a hand-edited override). Deleting history on an
// install whose owner never asked for it is the one failure mode here that
// cannot be undone, so anything other than a positive day count is a no-op.
function optInRetentionDays(key: string): number | null {
  const days = Number(getEffectiveSettingValue(key))
  return Number.isFinite(days) && days > 0 ? days : null
}

// Prune conversation_log rows older than CONVERSATION_LOG_RETENTION_DAYS.
// Opt-in: 0 / unset keeps everything (see optInRetentionDays).
// `created_at` is unix SECONDS. Served by idx_convlog_created.
export function pruneConversationLog(): number {
  const retentionDays = optInRetentionDays('CONVERSATION_LOG_RETENTION_DAYS')
  if (retentionDays === null) return 0
  const cutoff = Math.floor(Date.now() / 1000) - retentionDays * 86400
  return db.prepare('DELETE FROM conversation_log WHERE created_at < ?').run(cutoff).changes
}

// Prune otel_spans older than OTEL_SPAN_RETENTION_DAYS (opt-in, 0 = keep
// forever). `start_ms` is unix
// MILLISECONDS (unlike every other table here, which uses seconds). Spans still
// marked 'running' are pruned too: a span that never got an end_ms within the
// retention window is not in flight, it is a leaked row from a crashed process.
export function pruneOtelSpans(): number {
  const retentionDays = optInRetentionDays('OTEL_SPAN_RETENTION_DAYS')
  if (retentionDays === null) return 0
  const cutoffMs = Date.now() - retentionDays * 86400 * 1000
  return db.prepare('DELETE FROM otel_spans WHERE start_ms < ?').run(cutoffMs).changes
}

// Prune settled agent_messages older than AGENT_MESSAGE_RETENTION_DAYS
// (opt-in, 0 = keep forever).
// Deliberately limited to 'done' and 'failed': a 'pending' or 'delivered' row
// that is still around after weeks means delivery or processing got stuck, and
// silently deleting it would erase the only evidence of that. Stuck rows are a
// signal, not garbage -- they stay until someone looks at them.
export function pruneAgentMessages(): number {
  const retentionDays = optInRetentionDays('AGENT_MESSAGE_RETENTION_DAYS')
  if (retentionDays === null) return 0
  const cutoff = Math.floor(Date.now() / 1000) - retentionDays * 86400
  return db
    .prepare("DELETE FROM agent_messages WHERE created_at < ? AND status IN ('done','failed')")
    .run(cutoff)
    .changes
}

// Prune tool_call_log to TOOL_CALL_LOG_RETENTION_DAYS (opt-in, 0 = keep
// forever). Thin wrapper over
// pruneToolCallLog() so the daily sweep reads the configured retention instead
// of that function's 24-hour call-site default (which the dashboard endpoint
// still uses for an explicit manual purge).
export function pruneToolCallLogRetention(): number {
  const retentionDays = optInRetentionDays('TOOL_CALL_LOG_RETENTION_DAYS')
  if (retentionDays === null) return 0
  const cutoff = Math.floor(Date.now() / 1000) - retentionDays * 86400
  return db.prepare('DELETE FROM tool_call_log WHERE created_at < ?').run(cutoff).changes
}

/** Fraction of the DB that must be free pages before a VACUUM is worth it. */
const VACUUM_FREE_RATIO = 0.2
/** Below this many free pages a VACUUM cannot reclaim anything meaningful. */
const VACUUM_MIN_FREE_PAGES = 1000

export interface CompactResult {
  /** WAL frames still in the log after the checkpoint (0 means fully drained). */
  walFramesLeft: number
  /** True when the checkpoint could not run because a reader/writer held the DB. */
  checkpointBusy: boolean
  vacuumed: boolean
  freePagesBefore: number
}

// Drain the WAL and, when the file has enough dead space to be worth it, VACUUM.
//
// Without an explicit checkpoint the WAL only auto-truncates on the last
// connection closing, which for a long-running daemon is "never" -- the sidecar
// then grows past the DB itself. TRUNCATE both applies the frames and shrinks
// the file back to zero.
//
// VACUUM is gated on free-page ratio because it rewrites the whole DB under an
// exclusive lock; running it daily on a healthy file is pure I/O for no gain.
// Both steps tolerate SQLITE_BUSY: another connection is mid-write, and the
// next daily sweep will get it.
export function checkpointAndCompact(): CompactResult {
  const result: CompactResult = { walFramesLeft: -1, checkpointBusy: false, vacuumed: false, freePagesBefore: 0 }

  try {
    // better-sqlite3 returns [{ busy, log, checkpointed }] for wal_checkpoint.
    const rows = db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number; log: number; checkpointed: number }>
    const row = rows?.[0]
    if (row) {
      result.checkpointBusy = row.busy === 1
      result.walFramesLeft = row.log
    }
  } catch (err) {
    result.checkpointBusy = true
    logger.warn({ err }, 'WAL checkpoint sikertelen, a kovetkezo sweep ujraprobalja')
  }

  try {
    const freePages = Number((db.pragma('freelist_count', { simple: true }) as number) ?? 0)
    const totalPages = Number((db.pragma('page_count', { simple: true }) as number) ?? 0)
    result.freePagesBefore = freePages
    if (freePages >= VACUUM_MIN_FREE_PAGES && totalPages > 0 && freePages / totalPages >= VACUUM_FREE_RATIO) {
      db.exec('VACUUM')
      result.vacuumed = true
    }
  } catch (err) {
    logger.warn({ err }, 'VACUUM sikertelen, a kovetkezo sweep ujraprobalja')
  }

  return result
}

// --- Vault SSH Keys (shared key pool) ---
// Each key is independent of any server -- one key may be assigned to many
// servers. The private key blob lives in the AES-256-GCM vault (vault.ts);
// only its id (vault_key_id) is stored here. public_key and fingerprint are
// safe to surface in the API; the private key never leaves the backend.

export interface VaultSshKey {
  id: string
  label: string
  username: string
  vault_key_id: string
  public_key: string
  fingerprint: string
  key_type: string
  created_at: number
}

export function listVaultSshKeys(): VaultSshKey[] {
  return db.prepare('SELECT * FROM vault_ssh_keys ORDER BY label ASC').all() as VaultSshKey[]
}

export function getVaultSshKey(id: string): VaultSshKey | undefined {
  return db.prepare('SELECT * FROM vault_ssh_keys WHERE id = ?').get(id) as VaultSshKey | undefined
}

export function createVaultSshKey(key: Pick<VaultSshKey, 'id' | 'label' | 'username' | 'vault_key_id' | 'public_key' | 'fingerprint' | 'key_type'>): VaultSshKey {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    `INSERT INTO vault_ssh_keys (id, label, username, vault_key_id, public_key, fingerprint, key_type, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(key.id, key.label, key.username, key.vault_key_id, key.public_key, key.fingerprint, key.key_type, now)
  return { ...key, created_at: now }
}

// Unassign the key from all servers, then delete it. Returns the count of
// servers that were unassigned so callers can surface that in the response.
export function deleteVaultSshKey(id: string): { deleted: boolean; unassigned: number } {
  return db.transaction(() => {
    const unassigned = db.prepare(
      'UPDATE vault_ssh_servers SET ssh_key_id = NULL, updated_at = ? WHERE ssh_key_id = ?'
    ).run(Math.floor(Date.now() / 1000), id).changes
    const deleted = db.prepare('DELETE FROM vault_ssh_keys WHERE id = ?').run(id).changes > 0
    return { deleted, unassigned }
  })()
}

// --- Vault SSH Servers ---
// Stores server metadata. The ssh_key_id FK points to vault_ssh_keys (nullable;
// null = no key assigned = keyStatus "missing"). Legacy per-server key columns
// (vault_key_id, key_type, fingerprint, key_expires_at) have been removed via
// DROP COLUMN migration above.

export interface VaultSshServer {
  id: string
  name: string
  host: string
  port: number
  username: string
  ssh_key_id: string | null
  description: string | null
  created_at: number
  updated_at: number
}

export type SshKeyStatus = 'ok' | 'missing'

export function computeSshKeyStatus(server: VaultSshServer): SshKeyStatus {
  return server.ssh_key_id ? 'ok' : 'missing'
}

export function listVaultSshServers(): VaultSshServer[] {
  return db.prepare('SELECT * FROM vault_ssh_servers ORDER BY name ASC').all() as VaultSshServer[]
}

export function getVaultSshServer(id: string): VaultSshServer | undefined {
  return db.prepare('SELECT * FROM vault_ssh_servers WHERE id = ?').get(id) as VaultSshServer | undefined
}

export function createVaultSshServer(server: Pick<VaultSshServer, 'id' | 'name' | 'host' | 'port' | 'username' | 'description'>): VaultSshServer {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    `INSERT INTO vault_ssh_servers (id, name, host, port, username, description, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(server.id, server.name, server.host, server.port, server.username, server.description ?? null, now, now)
  return { ...server, ssh_key_id: null, created_at: now, updated_at: now }
}

export function updateVaultSshServer(id: string, patch: Partial<Pick<VaultSshServer, 'name' | 'host' | 'port' | 'username' | 'ssh_key_id' | 'description'>>): boolean {
  const now = Math.floor(Date.now() / 1000)
  const sets: string[] = ['updated_at = ?']
  const params: unknown[] = [now]
  if (patch.name !== undefined)        { sets.push('name = ?');        params.push(patch.name) }
  if (patch.host !== undefined)        { sets.push('host = ?');        params.push(patch.host) }
  if (patch.port !== undefined)        { sets.push('port = ?');        params.push(patch.port) }
  if (patch.username !== undefined)    { sets.push('username = ?');    params.push(patch.username) }
  if (patch.ssh_key_id !== undefined)  { sets.push('ssh_key_id = ?'); params.push(patch.ssh_key_id) }
  if (patch.description !== undefined) { sets.push('description = ?'); params.push(patch.description) }
  params.push(id)
  return db.prepare(`UPDATE vault_ssh_servers SET ${sets.join(', ')} WHERE id = ?`).run(...params).changes > 0
}

export function deleteVaultSshServer(id: string): boolean {
  return db.prepare('DELETE FROM vault_ssh_servers WHERE id = ?').run(id).changes > 0
}

// --- Approvals (HITL) ---

export interface Approval {
  id: string
  agent_id: string
  category: string
  action_description: string
  action_payload: string | null
  status: 'pending' | 'approved' | 'rejected' | 'timeout'
  timeout_at: number | null
  telegram_message_id: number | null
  requested_at: number
  resolved_at: number | null
  resolved_by: string | null
  // f2c5edb0: who consumed the approval and with which letter; they pair with
  // consumed_at below. Optional in the type only: a row read from the DB always
  // carries both (NULL until consumed); hand-built literals made before these
  // columns existed need not list them.
  consumed_by?: string | null
  consumed_ref?: string | null
  content_hash: string | null
  consumed_at: number | null
  // The sub-agent allowed to consume this row with its own token; NULL = none.
  // Optional in the type only, like consumed_by above.
  for_agent?: string | null
  /** Unix seconds when the owner notification actually left for the channel,
   *  or null when it never did (suppressed, failed, or not yet sent).
   *  Optional in the type only, like consumed_by above. */
  notified_at?: number | null
}

export function createApproval(params: {
  id: string
  agent_id: string
  category: string
  action_description: string
  action_payload?: string | null
  timeout_at?: number | null
  content_hash?: string | null
  for_agent?: string | null
}): Approval {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(`
    INSERT INTO approvals (id, agent_id, category, action_description, action_payload, timeout_at, requested_at, content_hash, for_agent)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    params.id,
    params.agent_id,
    params.category,
    params.action_description,
    params.action_payload ?? null,
    params.timeout_at ?? null,
    now,
    params.content_hash ?? null,
    params.for_agent ?? null,
  )
  return {
    id: params.id,
    agent_id: params.agent_id,
    category: params.category,
    action_description: params.action_description,
    action_payload: params.action_payload ?? null,
    status: 'pending',
    timeout_at: params.timeout_at ?? null,
    telegram_message_id: null,
    requested_at: now,
    resolved_at: null,
    resolved_by: null,
    consumed_by: null,
    consumed_ref: null,
    content_hash: params.content_hash ?? null,
    consumed_at: null,
    for_agent: params.for_agent ?? null,
    notified_at: null,
  }
}

export function getApproval(id: string): Approval | undefined {
  return db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as Approval | undefined
}

export function resolveApproval(id: string, status: 'approved' | 'rejected' | 'timeout', resolvedBy: string, telegramMessageId?: number | null): boolean {
  const now = Math.floor(Date.now() / 1000)
  // GSETTINGGROMZO1220 (Samu F2): a plain status write never approves a Gromzo-only category (decideApprovalInTx).
  if (status === 'approved') {
    const row = db.prepare('SELECT category FROM approvals WHERE id = ?').get(id) as { category: string } | undefined
    if (row && GROMZO_ONLY_APPROVAL_CATEGORIES.has(row.category)) return false
  }
  return db.prepare(`
    UPDATE approvals
    SET status = ?, resolved_at = ?, resolved_by = ?,
        telegram_message_id = COALESCE(?, telegram_message_id)
    WHERE id = ? AND status = 'pending'
  `).run(status, now, resolvedBy, telegramMessageId ?? null, id).changes > 0
}

/**
 * Tell the agent that must act on a decided request (for_agent, else the filer) that the decision exists: an agent
 * that never polls would otherwise learn of it after the consume window (resolved_at + the default window) has run out.
 * Best effort: a failed message never undoes or fails the decision.
 */
export function pushApprovalDecision(a: Approval | undefined): void {
  if (!a || (a.status !== 'approved' && a.status !== 'rejected')) return
  // The line goes out as from_agent='system', so no caller-written text may ride in it: the category (filer-chosen) and the
  // recipient (self-declared agent_id) are pushed only in the shape routes/approvals.ts isCategoryKey / isForAgentName accept
  // (copied here: db.ts cannot import a route). A row that fails either check is decided but not pushed.
  const to = a.for_agent ?? a.agent_id
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(a.category) || !/^[A-Za-z0-9_-]{1,64}$/.test(to)) return
  const parts = [`[APPROVAL_DECISION] id=${a.id}`, `category=${a.category}`, `status=${a.status}`, `resolved_at=${a.resolved_at}`]
  // GSETTINGFOLLOW1220: a category with a registered consumer is spent by the server right after the decision, so no window
  if (a.status === 'approved' && a.resolved_at != null && !approvalConsumers.has(a.category)) parts.push(`consume_window_ends=${a.resolved_at + CATEGORY_CONSUME_DEFAULT_WINDOW_S}`)
  try { createAgentMessage('system', to, parts.join(' ')) } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err), approvalId: a.id }, 'approval decision push failed; the decision stands')
  }
}

// AGENTCREATEPR1-1119: the channel-independent decision core. A channel adapter (Slack, the Teams card, later more)
// verifies on its own who decided, where and on which message, without any agent in the chain; the core then records
// the decision with the same rules for every channel. The adapters keep their own decision rows (approval_slack_posts,
// approval_teams_cards) and close them in the same transaction as the core's write.

/** What a channel adapter verified about one decision. */
export interface ApprovalEvidence {
  /** The channel whose adapter verified the decision: 'slack', 'teams', ... */
  channel: string
  /** How the owner decided there ('reaction', 'reply', 'card'), or the refusal mode that turned it into a rejection. */
  mode: string
  /**
   * The verified ids the audit names in resolved_by, in order (the owner's user id, the deciding message, a refusal
   * reason). A channel with its own decision row (the Teams card) keeps its ids there and passes none.
   */
  trail?: readonly string[]
}

/** The audit value of a decision: `<channel>_<mode>` and then the trail, colon separated. */
export function approvalResolvedBy(e: ApprovalEvidence): string {
  return [`${e.channel}_${e.mode}`, ...(e.trail ?? [])].join(':')
}

export type ApprovalDecideOutcome = 'decided' | 'not_pending' | 'content_changed' | 'expired' | 'channel_refused'

/**
 * The core's one write, run INSIDE the caller's transaction. In this order: the request must be pending; when the
 * adapter showed the owner a content hash, the request must still carry exactly that hash; an approval must come before
 * the timeout (a rejection may land after it). Only then is the request resolved, and the UPDATE repeats every condition.
 * One exception to "pending" (LATEREJECT1224): the owner's no from Gromzo to a standing permission whose request closed
 * unanswered.
 */
/**
 * AGENTCREATEPR2-1119: categories whose approval is bound to content the server stored (agent_create: the spec). Such a
 * request is approved only when it carries a content hash AND the adapter showed the owner exactly that hash; a missing
 * hash on either side is never an approval. A rejection needs neither.
 */
export const HASH_BOUND_APPROVAL_CATEGORIES: ReadonlySet<string> = new Set(['agent_create', 'schedule_change', 'voice_action', 'setting_change', 'skill_approve', 'drive_folder_allow'])

/**
 * GSETTINGGROMZO1220 (the owner's rule: approval only in Gromzo, never on the dashboard; Samu F2): categories approved
 * ONLY by a Gromzo decision. It is decided here, in the core, and in resolveApproval's refusal: the two writers of an
 * approval's status. A Gromzo decision is recognised by what only the watcher produces (agent-create-gromzo.ts
 * gromzoDecisionTick): the resolver 'gromzo_decision' AND, in the same transaction, the request's approval_gromzo_posts
 * row in state 'consuming' (moved there by the watcher after mxd answered on the row it posted, before mxd spends it)
 * with the very spec hash the decision is bound to. No route passes a caller's resolver into this core, and the posts
 * table is a security table no agent writes.
 */
// SKILLAPPROVEGZ1221: skill_approve joins (a quarantined skill put live by the server on the owner's Gromzo approval).
// DRIVELISTGZ1221: drive_folder_allow joins (a Drive gate list row added by the server on the owner's Gromzo approval).
export const GROMZO_ONLY_APPROVAL_CATEGORIES: ReadonlySet<string> = new Set(['setting_change', 'skill_approve', 'drive_folder_allow'])
export const GROMZO_DECISION_RESOLVER = 'gromzo_decision'

/** GROMZOPERMCHG1217 (slice 3): the server's own hash of a plain card's request, everything the approval is bound to. A
 *  versioned JSON array in a fixed order, so a null and an empty text differ. The requester's content_hash is only an
 *  input: it is never rewritten, consumeCategoryApproval compares exactly that. */
export function plainCardHash(a: Approval): string {
  return createHash('sha256').update(JSON.stringify(['plain-approval-v1', a.id, a.agent_id, a.category, a.for_agent ?? null,
    a.action_description, a.action_payload ?? null, a.content_hash ?? null])).digest('hex')
}

/** The approval of a request with the plain card, on a Gromzo decision only (the caller checked both): the posted row is
 *  being spent, it carries the hash the decision is bound to, and the request still hashes to it. The UPDATE repeats
 *  every hashed field as read here. */
function approvePlainCardInTx(p: { approvalId: string; resolvedBy: string; expectedContentHash?: string; now: number }): ApprovalDecideOutcome {
  const post = db.prepare('SELECT state, spec_hash FROM approval_gromzo_posts WHERE approval_id = ?').get(p.approvalId) as
    { state: string; spec_hash: string } | undefined
  if (!post || post.state !== 'consuming' || post.spec_hash !== p.expectedContentHash) return 'channel_refused'
  const a = db.prepare('SELECT * FROM approvals WHERE id = ?').get(p.approvalId) as Approval
  if (plainCardHash(a) !== p.expectedContentHash) return 'content_changed'
  if (a.timeout_at != null && a.timeout_at <= p.now) return 'expired'
  const changed = db.prepare(`
    UPDATE approvals SET status = 'approved', resolved_at = ?, resolved_by = ?
    WHERE id = ? AND status = 'pending' AND (timeout_at IS NULL OR timeout_at > ?)
      AND agent_id IS ? AND category IS ? AND for_agent IS ? AND action_description IS ? AND action_payload IS ? AND content_hash IS ?
  `).run(p.now, p.resolvedBy, p.approvalId, p.now, a.agent_id, a.category, a.for_agent ?? null, a.action_description, a.action_payload, a.content_hash).changes > 0
  return changed ? 'decided' : 'not_pending'
}

function decideApprovalInTx(p: {
  approvalId: string; status: 'approved' | 'rejected'; resolvedBy: string; expectedContentHash?: string; now: number
}): ApprovalDecideOutcome {
  const before = db.prepare('SELECT status, category, content_hash, timeout_at FROM approvals WHERE id = ?').get(p.approvalId) as
    Pick<Approval, 'status' | 'category' | 'content_hash' | 'timeout_at'> | undefined
  // LATEREJECT1224: the owner's no on the Gromzo card of a standing permission also counts when the request closed
  // unanswered (its time, or its requester) before the watcher read it: else the earlier permission would live on. Never
  // an approval, and once: a row already rejected keeps its resolved_at.
  if (p.status === 'rejected' && p.resolvedBy === GROMZO_DECISION_RESOLVER && before?.status === 'timeout' && STANDING_DECISION_CATEGORIES.includes(before.category)) {
    return db.prepare("UPDATE approvals SET status = 'rejected', resolved_at = ?, resolved_by = ? WHERE id = ? AND status = 'timeout'")
      .run(p.now, p.resolvedBy, p.approvalId).changes > 0 ? 'decided' : 'not_pending'
  }
  if (!before || before.status !== 'pending') return 'not_pending'
  if (p.status === 'approved' && p.resolvedBy === GROMZO_DECISION_RESOLVER && isPlainCardCategory(before.category)) return approvePlainCardInTx(p)
  const checksHash = p.expectedContentHash !== undefined
  // A null is never a hash the owner was shown (a JS caller can still pass one): it matches nothing.
  if (checksHash && (p.expectedContentHash === null || before.content_hash !== p.expectedContentHash)) return 'content_changed'
  if (p.status === 'approved' && HASH_BOUND_APPROVAL_CATEGORIES.has(before.category)
    && (!checksHash || typeof before.content_hash !== 'string' || !before.content_hash)) return 'content_changed'
  if (p.status === 'approved' && GROMZO_ONLY_APPROVAL_CATEGORIES.has(before.category)) {
    if (p.resolvedBy !== GROMZO_DECISION_RESOLVER) return 'channel_refused'
    const post = db.prepare('SELECT state, spec_hash FROM approval_gromzo_posts WHERE approval_id = ?').get(p.approvalId) as
      { state: string; spec_hash: string } | undefined
    if (!post || post.state !== 'consuming' || post.spec_hash !== p.expectedContentHash) return 'channel_refused'
  }
  if (p.status === 'approved' && before.timeout_at != null && before.timeout_at <= p.now) return 'expired'
  const changed = db.prepare(`
    UPDATE approvals SET status = ?, resolved_at = ?, resolved_by = ?
    WHERE id = ? AND status = 'pending' AND (? = 0 OR content_hash IS ?) AND (? = 'rejected' OR timeout_at IS NULL OR timeout_at > ?)
  `).run(p.status, p.now, p.resolvedBy, p.approvalId, checksHash ? 1 : 0, p.expectedContentHash ?? null, p.status, p.now).changes > 0
  return changed ? 'decided' : 'not_pending'
}

/**
 * A category's consumer: what runs after an approval of that category is decided as approved (PR-2: agent_create). It
 * runs after the transaction committed, at most once per decision; a throw is logged and never undoes the decision.
 * No category registers one yet: email_send's consumer is still the 30-minute send window on the send path.
 */
export type ApprovalConsumer = (approval: Approval) => void
const approvalConsumers = new Map<string, ApprovalConsumer>()

export function registerApprovalConsumer(category: string, consumer: ApprovalConsumer): void {
  if (approvalConsumers.has(category)) throw new Error(`approval consumer already registered: ${category}`)
  approvalConsumers.set(category, consumer)
}

/** VOICEACTION1204: what runs after a request of the category is decided as rejected through the core (a notice only). */
const approvalRejectionHooks = new Map<string, ApprovalConsumer>()
export function registerApprovalRejectionHook(category: string, hook: ApprovalConsumer): void {
  if (approvalRejectionHooks.has(category)) throw new Error(`approval rejection hook already registered: ${category}`)
  approvalRejectionHooks.set(category, hook)
}

/** Call only for a decision the core recorded ('decided'); runs the consumer of an approved request's category. */
function runApprovalConsumer(approvalId: string): void {
  // The consumer runs after the decision committed (Dani, #2903): inside a caller's transaction a consumer's own write
  // would commit or roll back with the caller's, and a consumer that creates something must not.
  if (db.inTransaction) throw new Error('approval consumer called inside a transaction; it runs after the commit')
  const approval = getApproval(approvalId)
  pushApprovalDecision(approval)
  if (approval?.status === 'rejected') {
    const hook = approvalRejectionHooks.get(approval.category)
    if (!hook) return
    try { hook(approval) } catch (err) {
      logger.error({ approvalId, category: approval.category, err: err instanceof Error ? err.message : String(err) }, 'approval rejection hook failed; the decision stands')
    }
    return
  }
  if (!approval || approval.status !== 'approved') return
  const consumer = approvalConsumers.get(approval.category)
  if (!consumer) return
  try {
    consumer(approval)
  } catch (err) {
    logger.error({ approvalId, category: approval.category, err: err instanceof Error ? err.message : String(err) }, 'approval consumer failed; the decision stands')
  }
}

/**
 * One decision from a channel adapter that has no decision row of its own, in one transaction, then the category's
 * consumer. The Slack and Teams adapters call the same core inside their own transactions (decideApprovalFromSlack,
 * decideApprovalFromTeams).
 */
export function decideApproval(p: {
  approvalId: string; status: 'approved' | 'rejected'; evidence: ApprovalEvidence; expectedContentHash?: string
  /** DELEGAPPROVER1123: an approval_events 'decided' row, written in the same transaction, only when the core decided. */
  decidedEvent?: { actor: string; reason: string; ref: string | null }
}): { outcome: ApprovalDecideOutcome; approval: Approval | undefined } {
  const outcome = db.transaction(() => {
    const now = Math.floor(Date.now() / 1000)
    const o = decideApprovalInTx({
      approvalId: p.approvalId, status: p.status, resolvedBy: approvalResolvedBy(p.evidence),
      expectedContentHash: p.expectedContentHash, now,
    })
    if (o === 'decided' && p.decidedEvent) {
      db.prepare('INSERT INTO approval_events (approval_id, event, reason, actor, ref, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(p.approvalId, 'decided', p.decidedEvent.reason, p.decidedEvent.actor, p.decidedEvent.ref, now)
    }
    return o
  })()
  if (outcome === 'decided') runApprovalConsumer(p.approvalId)
  return { outcome, approval: getApproval(p.approvalId) }
}

// APPROVALSLACK1030 (2): the posted request (approval_slack_posts).
export interface ApprovalSlackPostRow {
  approval_id: string
  channel: string
  ts: string
  text_sha256: string
  owner_user_id: string
  bot_user_id: string
  posted_at: number
  decided_at: number | null
  decision: string | null
  last_checked_ms: number | null
  content_basis: string | null
  reaction_mode: number
  reply_mode: number
  decided_by_ts: string | null
  binding: string | null
  notice_ts: string | null
  lang: string | null
  content_hash?: string | null
}

export function recordApprovalSlackPost(p: {
  approvalId: string; channel: string; ts: string; textSha256: string; ownerUserId: string; botUserId: string
  contentBasis?: string; reactionMode?: boolean; replyMode?: boolean; lang?: 'hu' | 'en'; contentHash?: string | null
}): boolean {
  return db.prepare(`
    INSERT OR IGNORE INTO approval_slack_posts (approval_id, channel, ts, text_sha256, owner_user_id, bot_user_id, posted_at, content_basis, reaction_mode, reply_mode, lang, content_hash)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(p.approvalId, p.channel, p.ts, p.textSha256, p.ownerUserId, p.botUserId, Math.floor(Date.now() / 1000),
    p.contentBasis ?? null, p.reactionMode === false ? 0 : 1, p.replyMode === true ? 1 : 0, p.lang === 'en' ? 'en' : null, p.contentHash ?? null).changes > 0
}

/**
 * Posts still waiting for the owner: undecided, the request pending and not timed out. The least recently checked come
 * first (never checked before any checked one), then the oldest: a sweep takes the head of this list and stamps what it
 * checked, so every pending post is reached within ceil(pending / SWEEP_MAX_PER_ROUND) rounds, however many older
 * requests the owner leaves unanswered (Dani 66059: oldest-first starved a newer request until the old ones expired).
 */
export function pendingApprovalSlackPosts(limit = 50): ApprovalSlackPostRow[] {
  const now = Math.floor(Date.now() / 1000)
  return db.prepare(`
    SELECT p.* FROM approval_slack_posts p JOIN approvals a ON a.id = p.approval_id
    WHERE p.decided_at IS NULL AND a.status = 'pending' AND (a.timeout_at IS NULL OR a.timeout_at > ?)
    ORDER BY COALESCE(p.last_checked_ms, 0) ASC, p.posted_at ASC, p.rowid ASC LIMIT ?
  `).all(now, limit) as ApprovalSlackPostRow[]
}

export function getApprovalSlackPost(approvalId: string): ApprovalSlackPostRow | undefined {
  return db.prepare('SELECT * FROM approval_slack_posts WHERE approval_id = ?').get(approvalId) as ApprovalSlackPostRow | undefined
}

/** Stamps the moment the sweeper last asked Slack about this post (the rotation key of pendingApprovalSlackPosts). */
export function markApprovalSlackPostChecked(approvalId: string, atMs: number = Date.now()): void {
  db.prepare('UPDATE approval_slack_posts SET last_checked_ms = ? WHERE approval_id = ?').run(atMs, approvalId)
}

/** The server's own thread notice on [approvalId]'s post (the one non-owner message the thread may hold). */
export function setApprovalSlackNotice(approvalId: string, ts: string): void {
  db.prepare('UPDATE approval_slack_posts SET notice_ts = ? WHERE approval_id = ? AND notice_ts IS NULL').run(ts, approvalId)
}

export type SlackDecisionOutcome = 'recorded' | 'already_decided' | 'reply_already_used'

/**
 * One decision from Slack, in ONE transaction (APPROVALSLACK1030 B, egm M7): the post row closes once, with the owner
 * message that decided (unique per channel: one owner message, one decision); then the request is resolved, and an
 * approval only while it is still pending and not past its timeout (the Slack reads before this were async). The
 * second return value says whether the request itself changed.
 */
export function decideApprovalFromSlack(p: {
  approvalId: string; decision: string; status: 'approved' | 'rejected'; resolvedBy: string
  decidedByTs?: string | null; binding?: string | null
}): { outcome: SlackDecisionOutcome; changed: boolean } {
  const now = Math.floor(Date.now() / 1000)
  let res: { outcome: SlackDecisionOutcome; changed: boolean }
  try {
    res = db.transaction(() => {
      const closed = db.prepare(`
        UPDATE approval_slack_posts SET decided_at = ?, decision = ?, decided_by_ts = ?, binding = ?
        WHERE approval_id = ? AND decided_at IS NULL
      `).run(now, p.decision, p.decidedByTs ?? null, p.binding ?? null, p.approvalId).changes > 0
      if (!closed) return { outcome: 'already_decided' as const, changed: false }
      // The Slack post binds the message text (checked before this call). AGENTCREATEPR3-1119: a hash-bound request's
      // post also recorded the content hash it showed, and the decision is bound to it (agent_create).
      const post = db.prepare('SELECT content_hash FROM approval_slack_posts WHERE approval_id = ?').get(p.approvalId) as { content_hash: string | null } | undefined
      const core = decideApprovalInTx({ approvalId: p.approvalId, status: p.status, resolvedBy: p.resolvedBy, now,
        ...(post?.content_hash ? { expectedContentHash: post.content_hash } : {}) })
      return { outcome: 'recorded' as const, changed: core === 'decided' }
    })()
  } catch (err) {
    if (err instanceof Error && /UNIQUE constraint failed/.test(err.message)) return { outcome: 'reply_already_used', changed: false }
    throw err
  }
  if (res.changed) runApprovalConsumer(p.approvalId)
  return res
}

// AGENTCREATEPR3-1119: the Gromzo approval rows (see the table's comment).
/** category: the approval's category, joined from approvals (VOICEACTION1204; null when the approval row is gone). */
export interface ApprovalGromzoPost { approval_id: string; mxd_hash: string; spec_hash: string; state: string; posted_at: number; updated_at: number | null; note: string | null; last_checked_seq: number | null; category?: string | null; timeout_at?: number | null; approval_status?: string | null; approval_resolved_by?: string | null }
export function recordApprovalGromzoPost(approvalId: string, mxdHash: string, specHash: string): boolean {
  return db.prepare('INSERT OR IGNORE INTO approval_gromzo_posts (approval_id, mxd_hash, spec_hash, state, posted_at) VALUES (?, ?, ?, ?, ?)')
    .run(approvalId, mxdHash, specHash, 'pending', Math.floor(Date.now() / 1000)).changes > 0
}
/** GDECSTALECORE1218: how long a row whose request expired is still read (mxd keeps an unanswered row at most 7 days,
 *  KEEP_OPEN_S, plus a day for its "expired" result): an answer that came in after the request's time is read and
 *  never spent (Samu 45733 3). */
export const GROMZO_EXPIRED_WATCH_S = 8 * 24 * 3600
/** The rows waiting for the owner's answer: their approval still pending, or timed out within GROMZO_EXPIRED_WATCH_S
 *  (with timeout_at and the approval's status, so the watcher can tell the two apart: a request PATCHed to timeout
 *  before its timeout_at is expired too, Dani 6421956631; the live ones first). GROMZOWITHDRAW1220: a request decided
 *  outside Gromzo (approved or rejected) is read in the same window, so an answer on its card is never spent and said
 *  once; resolved_by tells the watcher why a request closed. A request with no timeout_at counts from its decision
 *  (GROMZOREJECTSILENT1220, Dani 105664).
 *  GROMZOWATCHROT1224: one round of at most [limit] rows, the least recently checked first (never checked before any
 *  checked one), then the oldest. A fifth of the round is kept for the closed requests, so many open ones never starve
 *  them; what either side leaves free the other uses. With 50: n open rows are all reached within ceil(n / 40) rounds,
 *  m closed ones within ceil(m / 10). */
export function pendingApprovalGromzoPosts(limit = 50): ApprovalGromzoPost[] {
  const rows = (where: string, ...args: number[]) => db.prepare(`
    SELECT g.*, a.category AS category, a.timeout_at AS timeout_at, a.status AS approval_status, a.resolved_by AS approval_resolved_by FROM approval_gromzo_posts g JOIN approvals a ON a.id = g.approval_id
    WHERE g.state = 'pending' AND ${where}
    ORDER BY COALESCE(g.last_checked_seq, 0) ASC, g.posted_at ASC, g.rowid ASC LIMIT ?
  `).all(...args, limit) as ApprovalGromzoPost[]
  const open = rows("a.status = 'pending'")
  const closed = rows("a.status IN ('timeout', 'approved', 'rejected') AND COALESCE(a.timeout_at, a.resolved_at) > ?", Math.floor(Date.now() / 1000) - GROMZO_EXPIRED_WATCH_S)
  const closedTaken = Math.min(closed.length, Math.max(Math.floor(limit / 5), limit - open.length))
  return [...open.slice(0, limit - closedTaken), ...closed.slice(0, closedTaken)]
}
/** GROMZOWATCHROT1224: the watcher took this row now (the rotation key of pendingApprovalGromzoPosts). A growing number,
 *  not a time: a clock set back must not put the rows just checked ahead of the waiting ones (Dani 55386). */
export function markApprovalGromzoPostChecked(approvalId: string): void {
  db.prepare('UPDATE approval_gromzo_posts SET last_checked_seq = (SELECT COALESCE(MAX(last_checked_seq), 0) + 1 FROM approval_gromzo_posts) WHERE approval_id = ?').run(approvalId)
}
/** LATEREJECT1224: the cards of standing permissions that pendingApprovalGromzoPosts no longer reads: their request
 *  closed unanswered GROMZO_EXPIRED_WATCH_S ago, and no answer was read since. */
export function unwatchedStandingGromzoPosts(): ApprovalGromzoPost[] {
  return db.prepare(`
    SELECT g.*, a.category AS category FROM approval_gromzo_posts g JOIN approvals a ON a.id = g.approval_id
    WHERE g.state = 'pending' AND a.status = 'timeout' AND a.category IN (${STANDING_DECISION_CATEGORIES.map(() => '?').join(', ')})
      AND COALESCE(a.timeout_at, a.resolved_at) <= ?
  `).all(...STANDING_DECISION_CATEGORIES, Math.floor(Date.now() / 1000) - GROMZO_EXPIRED_WATCH_S) as ApprovalGromzoPost[]
}
/** LATEREJECT1224: the newest approval on the same category and anchor given since [a] was filed, if any. */
export function standingApprovalSince(a: Approval): { id: string; resolved_at: number } | undefined {
  return db.prepare(`
    SELECT id, resolved_at FROM approvals WHERE category = ? AND content_hash = ? AND status = 'approved' AND resolved_at >= ?
    ORDER BY resolved_at DESC, rowid DESC LIMIT 1
  `).get(a.category, a.content_hash, a.requested_at) as { id: string; resolved_at: number } | undefined
}
/** Rows a stopped server left between mxd's consume and the commit (swept at the watcher's start). */
export function consumingApprovalGromzoPosts(): ApprovalGromzoPost[] {
  return db.prepare("SELECT g.*, a.category AS category FROM approval_gromzo_posts g LEFT JOIN approvals a ON a.id = g.approval_id WHERE g.state = 'consuming' ORDER BY g.posted_at ASC").all() as ApprovalGromzoPost[]
}
export function getApprovalGromzoPost(approvalId: string): ApprovalGromzoPost | undefined {
  return db.prepare('SELECT * FROM approval_gromzo_posts WHERE approval_id = ?').get(approvalId) as ApprovalGromzoPost | undefined
}
/** Moves the row from [from] to [to] (one step, compare-and-set): true when it moved. */
export function moveApprovalGromzoPost(approvalId: string, from: string, to: string, note: string | null = null): boolean {
  return db.prepare('UPDATE approval_gromzo_posts SET state = ?, updated_at = ?, note = COALESCE(?, note) WHERE approval_id = ? AND state = ?')
    .run(to, Math.floor(Date.now() / 1000), note, approvalId, from).changes > 0
}

// APPROVALTGBOT1128: the approval bot's posts and offset (see the tables' comments).
export interface ApprovalTelegramPost {
  approval_id: string
  chat_id: string
  message_id: number
  bot_id: string
  owner_user_id: string
  text_sha256: string
  content_hash: string
  approve_nonce_sha256: string
  reject_nonce_sha256: string
  markup_sha256: string
  lang: string
  posted_at: number
  decided_at: number | null
  decision: string | null
  decided_by_update: number | null
}

export function recordApprovalTelegramPost(p: {
  approvalId: string; chatId: string; messageId: number; botId: string; ownerUserId: string; textSha256: string
  contentHash: string; approveNonceSha256: string; rejectNonceSha256: string; markupSha256: string; lang: string
}): boolean {
  return db.prepare(`
    INSERT OR IGNORE INTO approval_telegram_posts (approval_id, chat_id, message_id, bot_id, owner_user_id, text_sha256, content_hash, approve_nonce_sha256, reject_nonce_sha256, markup_sha256, lang, posted_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(p.approvalId, p.chatId, p.messageId, p.botId, p.ownerUserId, p.textSha256, p.contentHash, p.approveNonceSha256,
    p.rejectNonceSha256, p.markupSha256, p.lang, Math.floor(Date.now() / 1000)).changes > 0
}

export function getApprovalTelegramPost(approvalId: string): ApprovalTelegramPost | undefined {
  return db.prepare('SELECT * FROM approval_telegram_posts WHERE approval_id = ?').get(approvalId) as ApprovalTelegramPost | undefined
}

/** The post a click names: the bot that posted it, the chat and the message. Decided rows too (the caller says why). */
export function getApprovalTelegramPostByMessage(botId: string, chatId: string, messageId: number): ApprovalTelegramPost | undefined {
  return db.prepare('SELECT * FROM approval_telegram_posts WHERE bot_id = ? AND chat_id = ? AND message_id = ?')
    .get(botId, chatId, messageId) as ApprovalTelegramPost | undefined
}

/** How many posts still wait for the owner (undecided, the request pending and not timed out): the poller asks Telegram
 *  only while this is above zero. */
export function countPendingApprovalTelegramPosts(): number {
  const now = Math.floor(Date.now() / 1000)
  const r = db.prepare(`
    SELECT COUNT(*) AS n FROM approval_telegram_posts p JOIN approvals a ON a.id = p.approval_id
    WHERE p.decided_at IS NULL AND a.status = 'pending' AND (a.timeout_at IS NULL OR a.timeout_at > ?)
  `).get(now) as { n: number }
  return r.n
}

export function getApprovalTelegramOffset(botId: string): number {
  const r = db.prepare('SELECT next_offset FROM approval_telegram_state WHERE bot_id = ?').get(botId) as { next_offset: number } | undefined
  return r?.next_offset ?? 0
}

/** Moves the offset forward only (a lower value is ignored): an update once read is never read again. */
export function advanceApprovalTelegramOffset(botId: string, nextOffset: number): void {
  db.prepare(`
    INSERT INTO approval_telegram_state (bot_id, next_offset, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(bot_id) DO UPDATE SET next_offset = MAX(next_offset, excluded.next_offset), updated_at = excluded.updated_at
  `).run(botId, nextOffset, Math.floor(Date.now() / 1000))
}

export type TelegramPostDecisionOutcome = ApprovalDecideOutcome | 'post_already_used' | 'update_already_used'

/**
 * One owner click on the server-posted Telegram message, in ONE transaction: the post row closes once (with the update
 * that decided, unique per bot), and the request is resolved only while it is still pending, its content_hash still the
 * one the post showed, and (for an approval) its timeout not passed. The caller has already checked the owner, the
 * private chat, the posted message, its unchanged text and buttons, and the pressed button's nonce.
 */
export function decideApprovalFromTelegram(p: {
  approvalId: string; status: 'approved' | 'rejected'; updateId: number; ownerUserId: string
}): { outcome: TelegramPostDecisionOutcome; approval: Approval | undefined } {
  const now = Math.floor(Date.now() / 1000)
  let res: { outcome: TelegramPostDecisionOutcome; approval: Approval | undefined }
  try {
    res = db.transaction(() => {
      const post = db.prepare('SELECT content_hash FROM approval_telegram_posts WHERE approval_id = ? AND decided_at IS NULL')
        .get(p.approvalId) as { content_hash: string } | undefined
      if (!post) return { outcome: 'post_already_used' as const, approval: getApproval(p.approvalId) }
      // The post showed the owner this content_hash: the core decides only while the request still carries it.
      const outcome: TelegramPostDecisionOutcome = decideApprovalInTx({
        approvalId: p.approvalId, status: p.status, now, expectedContentHash: post.content_hash,
        resolvedBy: approvalResolvedBy({ channel: 'telegram', mode: 'button', trail: [p.ownerUserId, String(p.updateId)] }),
      })
      db.prepare(`
        UPDATE approval_telegram_posts SET decided_at = ?, decision = ?, decided_by_update = ?
        WHERE approval_id = ? AND decided_at IS NULL
      `).run(now, outcome === 'decided' ? p.status : `${p.status}:${outcome}`, p.updateId, p.approvalId)
      return { outcome, approval: getApproval(p.approvalId) }
    })()
  } catch (err) {
    if (err instanceof Error && /UNIQUE constraint failed/.test(err.message)) return { outcome: 'update_already_used', approval: getApproval(p.approvalId) }
    throw err
  }
  if (res.outcome === 'decided') runApprovalConsumer(p.approvalId)
  return res
}

// TEAMSAPPROVECARD1118: the Teams approval card rows (see the table's comment).
export interface ApprovalTeamsCard {
  approval_id: string
  conversation_id: string
  activity_id: string
  owner_aad: string
  content_hash: string
  nonce_sha256: string
  card_sha256: string
  lang: string
  posted_at: number
  decided_at: number | null
  decision: string | null
  decided_activity_id: string | null
  decided_by_aad: string | null
}

export function recordApprovalTeamsCard(p: {
  approvalId: string; conversationId: string; activityId: string; ownerAad: string; contentHash: string
  nonceSha256: string; cardSha256: string; lang: string
}): void {
  db.prepare(`
    INSERT INTO approval_teams_cards (approval_id, conversation_id, activity_id, owner_aad, content_hash, nonce_sha256, card_sha256, lang, posted_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(p.approvalId, p.conversationId, p.activityId, p.ownerAad, p.contentHash, p.nonceSha256, p.cardSha256, p.lang, Math.floor(Date.now() / 1000))
}

export function getApprovalTeamsCard(approvalId: string): ApprovalTeamsCard | undefined {
  return db.prepare('SELECT * FROM approval_teams_cards WHERE approval_id = ?').get(approvalId) as ApprovalTeamsCard | undefined
}

export type TeamsCardDecisionOutcome = 'decided' | 'card_already_used' | 'not_pending' | 'expired' | 'content_changed' | 'channel_refused'

/**
 * One owner click on the server-posted Teams card, in ONE transaction: the card row closes once (the click's activity
 * id and the owner's object id recorded), and the request is resolved only while it is still pending, its content_hash
 * still the one the card showed, and (for an approval) its timeout not passed. The caller has already checked the
 * channel token, the tenant, the owner, the card binding and the nonce.
 */
export function decideApprovalFromTeams(p: {
  approvalId: string; status: 'approved' | 'rejected'; activityId: string; ownerAad: string
}): { outcome: TeamsCardDecisionOutcome; approval: Approval | undefined } {
  const now = Math.floor(Date.now() / 1000)
  const res = db.transaction(() => {
    const card = db.prepare('SELECT content_hash FROM approval_teams_cards WHERE approval_id = ? AND decided_at IS NULL').get(p.approvalId) as { content_hash: string } | undefined
    if (!card) return { outcome: 'card_already_used' as const, approval: getApproval(p.approvalId) }
    // The card showed the owner this content_hash: the core decides only while the request still carries it.
    const outcome: TeamsCardDecisionOutcome = decideApprovalInTx({
      approvalId: p.approvalId, status: p.status, resolvedBy: approvalResolvedBy({ channel: 'teams', mode: 'card' }),
      expectedContentHash: card.content_hash, now,
    })
    db.prepare(`
      UPDATE approval_teams_cards SET decided_at = ?, decision = ?, decided_activity_id = ?, decided_by_aad = ?
      WHERE approval_id = ? AND decided_at IS NULL
    `).run(now, outcome === 'decided' ? p.status : `${p.status}:${outcome}`, p.activityId, p.ownerAad, p.approvalId)
    return { outcome, approval: getApproval(p.approvalId) }
  })()
  if (res.outcome === 'decided') runApprovalConsumer(p.approvalId)
  return res
}

/**
 * Stamp the moment the owner notification left for the channel.
 * Write-once: a later retry must not overwrite the first successful delivery,
 * and a row that was never delivered must stay NULL rather than acquire a
 * timestamp from some adjacent event.
 */
export function markApprovalNotified(id: string, at?: number): boolean {
  const ts = at ?? Math.floor(Date.now() / 1000)
  return db.prepare('UPDATE approvals SET notified_at = ? WHERE id = ? AND notified_at IS NULL')
    .run(ts, id).changes > 0
}

// The CREATE path stamps the owner-notification message id onto the row
// (APPROVALVAK821): until this existed, telegram_message_id was only writable
// through resolveApproval, so a pending request could never carry it.
export function setApprovalTelegramMessageId(id: string, telegramMessageId: number): boolean {
  return db.prepare('UPDATE approvals SET telegram_message_id = ? WHERE id = ?')
    .run(telegramMessageId, id).changes > 0
}

export function listApprovals(opts: {
  agent_id?: string
  category?: string
  status?: string
  limit?: number
  /** Only rows this agent filed or was granted (for_agent); in the SQL, so the limit counts visible rows only. */
  visible_to?: string
}): Approval[] {
  const conditions: string[] = []
  const params: unknown[] = []
  if (opts.visible_to) { conditions.push('(agent_id = ? OR for_agent = ?)'); params.push(opts.visible_to, opts.visible_to) }
  if (opts.agent_id) { conditions.push('agent_id = ?'); params.push(opts.agent_id) }
  if (opts.category) { conditions.push('category = ?'); params.push(opts.category) }
  if (opts.status) { conditions.push('status = ?'); params.push(opts.status) }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
  const limit = Math.min(opts.limit ?? 100, 500)
  params.push(limit)
  return db.prepare(`SELECT * FROM approvals ${where} ORDER BY requested_at DESC LIMIT ?`).all(...params) as Approval[]
}

// Stamp trace context onto an agent_messages row that was created without one.
// Called by the message-router tick BEFORE delivery so the span is stamped
// exactly once (pending rows only -- delivered/done rows are already closed).
export function stampMessageTrace(
  id: number,
  traceId: string,
  spanId: string,
  parentSpanId: string | null,
): boolean {
  return db.prepare(`
    UPDATE agent_messages
       SET trace_id = ?, span_id = ?, parent_span_id = ?
     WHERE id = ? AND status = 'pending' AND trace_id IS NULL
  `).run(traceId, spanId, parentSpanId, id).changes > 0
}

export function expireTimedOutApprovals(): number {
  const now = Math.floor(Date.now() / 1000)
  return db.prepare(`
    UPDATE approvals SET status = 'timeout', resolved_at = ?
    WHERE status = 'pending' AND timeout_at IS NOT NULL AND timeout_at <= ?
  `).run(now, now).changes
}

// f2c5edb0: why a consume was refused. Classified AFTER the write failed, so
// the write itself never depends on a read that could go stale.
export type ApprovalConsumeRefusal =
  | 'not_found' | 'wrong_category' | 'already_consumed' | 'not_approved' | 'hash_mismatch' | 'expired'

export interface ApprovalConsumeResult {
  ok: boolean
  reason?: ApprovalConsumeRefusal
  approval?: Approval
}

// One-shot consumption of an email_send approval by the SEND path itself
// (f2c5edb0). The single conditional UPDATE is the whole decision: only the
// call that flips consumed_at from NULL wins, so two concurrent senders can
// never both get a yes. The conditions mirror the gate's find_and_consume
// (scripts/hooks/email-approval-gate.py): same category, approved, unconsumed,
// the exact content anchor, resolved inside the time window. A row the gate
// consumed is refused here and vice versa -- both read consumed_at IS NULL.
export function consumeApproval(params: {
  id: string
  contentHash: string
  consumer: string
  messageId?: string | null
  windowSeconds: number
  nowS?: number
  // MARVEENGAPS1020 (a): the memory delete consumes a data_delete approval on
  // the same one-shot terms. Every existing caller is the email path.
  category?: string
}): ApprovalConsumeResult {
  const now = params.nowS ?? Math.floor(Date.now() / 1000)
  const ref = params.messageId ?? null
  const category = params.category ?? 'email_send'
  return db.transaction((): ApprovalConsumeResult => {
    const changes = db.prepare(`
      UPDATE approvals SET consumed_at = ?, consumed_by = ?, consumed_ref = ?
       WHERE id = ? AND category = ? AND status = 'approved' AND consumed_at IS NULL
         AND content_hash = ? AND resolved_at IS NOT NULL AND resolved_at >= ?
    `).run(now, params.consumer, ref, params.id, category, params.contentHash, now - params.windowSeconds).changes
    const event = db.prepare(`
      INSERT INTO approval_events (approval_id, event, reason, actor, ref, created_at) VALUES (?, ?, ?, ?, ?, ?)
    `)
    const row = getApproval(params.id)
    if (changes === 1) {
      event.run(params.id, 'consumed', null, params.consumer, ref, now)
      return { ok: true, approval: row }
    }
    let reason: ApprovalConsumeRefusal
    if (!row) reason = 'not_found'
    else if (row.category !== category) reason = 'wrong_category'
    else if (row.consumed_at != null) reason = 'already_consumed'
    else if (row.status !== 'approved') reason = 'not_approved'
    else if (row.content_hash !== params.contentHash) reason = 'hash_mismatch'
    else reason = 'expired'
    if (row) event.run(params.id, 'consume_refused', reason, params.consumer, ref, now)
    return { ok: false, reason, approval: row }
  })()
}

// The window bounds for consumeCategoryApproval. The acting tool names its own
// policy (for example 2 h for one tool, 24 h for another) and the server
// enforces it in the same write; the cap keeps a caller from turning an
// approval into an open-ended one.
export const CATEGORY_CONSUME_DEFAULT_WINDOW_S = 1800
export const CATEGORY_CONSUME_MAX_WINDOW_S = 24 * 3600

// Categories whose approvals the server consumes on its OWN path: email_send
// by the send path (consumeApproval above / the gate), data_delete by the
// memory DELETE route. The generic consume below never touches them, so a
// tool cannot spend a letter's or a memory delete's approval by naming the
// category in a generic call. schedule_change: its consumer applies the
// proposal (schedule-change-approval.ts); the filing agent must not burn it.
// voice_action: its consumer delivers the approved text (voice-action-approval.ts), the same way.
// calendar_invite: scripts/hooks/calendar-invite-gate.py consumes it at the tool call.
// permission_change is NOT listed on purpose: the Slack app-scopes route consumes it through consumeCategoryApproval
// (routes/slack-app-scopes.ts), so listing it would refuse that consumer; its rows are anchor-bound (content_hash).
// setting_change: its consumer writes the approved setting (setting-change-approval.ts), the same way.
// skill_approve: its consumer puts the approved skill live (skill-approve-approval.ts), the same way.
export const SERVER_CONSUMED_CATEGORIES: readonly string[] = ['email_send', 'data_delete', 'schedule_change', 'voice_action', 'calendar_invite', 'setting_change', 'skill_approve', 'drive_folder_allow']

// Categories that are a STANDING decision, not a one-off permission: the owner's
// LAST resolved decision on the anchor wins, and a later rejection revokes it
// (email_standing_recipient: scripts/hooks/email-approval-gate.py; credential_alias:
// scripts/hooks/credential-gate.py). Their readers never look at consumed_at, so a
// generic consume of such a row would change nothing they do, but it would mark a
// standing decision "used" in the audit trail. Refused as wrong_category
// (APPROVALCONSUME1022), like the server-consumed ones.
export const STANDING_DECISION_CATEGORIES: readonly string[] = ['email_standing_recipient', 'credential_alias']

// Every category the generic consume below refuses.
const NOT_GENERICALLY_CONSUMED: readonly string[] = [...SERVER_CONSUMED_CATEGORIES, ...STANDING_DECISION_CATEGORIES]

/** GROMZOPERMCHG1217: the categories with a card of their own on the owner's Gromzo app. The compiler holds
 *  agent-create-gromzo.ts GROMZO_KINDS to exactly these keys, so a new kind cannot be left out here. */
export const OWN_CARD_CATEGORIES = ['agent_create', 'voice_action', 'email_send', 'permission_change', 'calendar_invite', 'setting_change',
  'skill_approve', 'drive_folder_allow', 'schedule_change', 'data_delete'] as const

// The plain card (the agent's own, unverified words) is never a fallback: a category with its own card, its own path or
// one still to come does not get it (slice 3, Dani). The last line: a path of their own, or a card not built yet.
const NO_PLAIN_CARD: ReadonlySet<string> = new Set([
  ...OWN_CARD_CATEGORIES, ...HASH_BOUND_APPROVAL_CATEGORIES, ...GROMZO_ONLY_APPROVAL_CATEGORIES, ...NOT_GENERICALLY_CONSUMED,
  'data_delete', 'email_standing_recipient', 'credential_alias', 'external_message', 'second_review', 'update_rebase',
])

/** A category whose requests may go to the owner's Gromzo app as the plain card: a category key (the shape of
 *  routes/approvals.ts isCategoryKey, copied: db.ts cannot import a route) that is not in NO_PLAIN_CARD. */
export function isPlainCardCategory(category: string): boolean {
  return /^[a-z][a-z0-9_]{0,63}$/.test(category) && !NO_PLAIN_CARD.has(category)
}

// One-shot consumption for every category other than SERVER_CONSUMED_CATEGORIES
// and STANDING_DECISION_CATEGORIES.
// Without it a tool acting on such an approval could only check the row with a
// GET and keep its own "already used" list, so a replay from another tool, a
// lost log or a second checkout could reuse one approval. Same shape as
// consumeApproval: the single conditional UPDATE is the whole decision, so of
// two concurrent callers exactly one flips consumed_at from NULL.
// The anchor is matched with IS: a row with a content_hash is consumed only
// with that exact hash, a row without one only by a caller that sends none.
export function consumeCategoryApproval(params: {
  id: string
  category: string
  contentHash: string | null
  consumer: string
  ref?: string | null
  windowSeconds: number
  nowS?: number
}): ApprovalConsumeResult {
  const now = params.nowS ?? Math.floor(Date.now() / 1000)
  const ref = params.ref ?? null
  const excluded = NOT_GENERICALLY_CONSUMED.map(() => '?').join(', ')
  return db.transaction((): ApprovalConsumeResult => {
    const changes = db.prepare(`
      UPDATE approvals SET consumed_at = ?, consumed_by = ?, consumed_ref = ?
       WHERE id = ? AND category = ? AND category NOT IN (${excluded}) AND status = 'approved' AND consumed_at IS NULL
         AND content_hash IS ? AND resolved_at IS NOT NULL AND resolved_at >= ?
    `).run(now, params.consumer, ref, params.id, params.category, ...NOT_GENERICALLY_CONSUMED, params.contentHash, now - params.windowSeconds).changes
    const event = db.prepare(`
      INSERT INTO approval_events (approval_id, event, reason, actor, ref, created_at) VALUES (?, ?, ?, ?, ?, ?)
    `)
    const row = getApproval(params.id)
    if (changes === 1) {
      event.run(params.id, 'consumed', null, params.consumer, ref, now)
      return { ok: true, approval: row }
    }
    let reason: ApprovalConsumeRefusal
    if (!row) reason = 'not_found'
    else if (row.category !== params.category || NOT_GENERICALLY_CONSUMED.includes(row.category)) reason = 'wrong_category'
    else if (row.consumed_at != null) reason = 'already_consumed'
    else if (row.status !== 'approved') reason = 'not_approved'
    else if ((row.content_hash ?? null) !== params.contentHash) reason = 'hash_mismatch'
    else reason = 'expired'
    if (row) event.run(params.id, 'consume_refused', reason, params.consumer, ref, now)
    return { ok: false, reason, approval: row }
  })()
}

export interface ApprovalEvent {
  id: number
  approval_id: string
  event: 'consumed' | 'consume_refused' | 'consumed_backfill' | 'decided'
  reason: string | null
  actor: string | null
  ref: string | null
  created_at: number
}

export function listApprovalEvents(approvalId: string): ApprovalEvent[] {
  return db.prepare('SELECT * FROM approval_events WHERE approval_id = ? ORDER BY id').all(approvalId) as ApprovalEvent[]
}

// --- OTel Distributed Tracing (card def5a189) ---

export interface OtelSpan {
  trace_id: string
  span_id: string
  parent_span_id: string | null
  agent_id: string
  operation: string
  start_ms: number
  end_ms: number | null
  status: 'ok' | 'error' | 'timeout' | 'running'
  attributes: string | null
}

export function upsertOtelSpan(span: Omit<OtelSpan, 'end_ms' | 'status'> & { end_ms?: number | null; status?: OtelSpan['status'] }): void {
  db.prepare(`
    INSERT INTO otel_spans (trace_id, span_id, parent_span_id, agent_id, operation, start_ms, end_ms, status, attributes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (trace_id, span_id) DO UPDATE SET
      end_ms = excluded.end_ms,
      status = excluded.status,
      attributes = COALESCE(excluded.attributes, otel_spans.attributes)
  `).run(
    span.trace_id, span.span_id, span.parent_span_id ?? null,
    span.agent_id, span.operation, span.start_ms,
    span.end_ms ?? null, span.status ?? 'running', span.attributes ?? null,
  )
}

export function closeOtelSpan(traceId: string, spanId: string, endMs: number, status: OtelSpan['status']): boolean {
  return db.prepare(`
    UPDATE otel_spans SET end_ms = ?, status = ? WHERE trace_id = ? AND span_id = ?
  `).run(endMs, status, traceId, spanId).changes > 0
}

export function getOtelTrace(traceId: string): OtelSpan[] {
  return db.prepare('SELECT * FROM otel_spans WHERE trace_id = ? ORDER BY start_ms ASC')
    .all(traceId) as OtelSpan[]
}

export interface OtelTraceSummary {
  trace_id: string
  root_operation: string
  root_agent: string
  start_ms: number
  end_ms: number | null
  span_count: number
  status: string
}

export function listOtelTraces(limit = 50): OtelTraceSummary[] {
  return db.prepare(`
    SELECT
      s.trace_id,
      s.operation  AS root_operation,
      s.agent_id   AS root_agent,
      s.start_ms,
      (SELECT MAX(end_ms) FROM otel_spans WHERE trace_id = s.trace_id) AS end_ms,
      (SELECT COUNT(*)    FROM otel_spans WHERE trace_id = s.trace_id) AS span_count,
      CASE
        WHEN EXISTS (SELECT 1 FROM otel_spans WHERE trace_id = s.trace_id AND status = 'error')   THEN 'error'
        WHEN EXISTS (SELECT 1 FROM otel_spans WHERE trace_id = s.trace_id AND status = 'timeout') THEN 'timeout'
        WHEN EXISTS (SELECT 1 FROM otel_spans WHERE trace_id = s.trace_id AND status = 'running') THEN 'running'
        ELSE 'ok'
      END AS status
    FROM otel_spans s
    WHERE s.parent_span_id IS NULL
    ORDER BY s.start_ms DESC
    LIMIT ?
  `).all(limit) as OtelTraceSummary[]
}

// --- Fleet PR-throughput ledger (PRLEDGER907) --------------------------------

export interface PrLedgerRow {
  repo: string
  number: number
  closed_date: string
  base_branch: string
  author: string | null
  additions: number | null
  deletions: number | null
  files: number | null
  state: 'merged' | 'closed'
  title: string | null
  is_live: number
  live_since: string | null
  measured_at: number
}

export interface PrLedgerSummary { closed: number; merged: number; rejected: number; live: number }

/**
 * Read-only window query over the ledger: inclusive [from, to] on closed_date
 * (YYYY-MM-DD), optional repo filter. The summary is derived from the SAME
 * row set the caller gets, so the numbers and the list cannot disagree.
 */
export function listPrLedger(from: string, to: string, repo?: string): { rows: PrLedgerRow[]; summary: PrLedgerSummary } {
  const rows = (repo
    ? db.prepare('SELECT * FROM pr_ledger WHERE closed_date BETWEEN ? AND ? AND repo = ? ORDER BY closed_date DESC, repo, number DESC').all(from, to, repo)
    : db.prepare('SELECT * FROM pr_ledger WHERE closed_date BETWEEN ? AND ? ORDER BY closed_date DESC, repo, number DESC').all(from, to)
  ) as PrLedgerRow[]
  let merged = 0, live = 0
  for (const r of rows) { if (r.state === 'merged') merged++; if (r.is_live) live++ }
  return { rows, summary: { closed: rows.length, merged, rejected: rows.length - merged, live } }
}

// --- Control-bot custom commands (CMD920 3.12) ---
// Times are epoch ms. `last_run_definition_at` is the `updated_at` the owner
// last ran: a definition changed since then is not sent without asking once.

export interface CustomCommandRow {
  id: number
  name: string
  description: string
  kind: 'actions' | 'prompt'
  body: string
  enabled: number
  created_at: number
  updated_at: number
  updated_by: string
  last_run_at: number | null
  last_run_definition_at: number | null
}

export function listCustomCommands(): CustomCommandRow[] {
  return db.prepare('SELECT * FROM custom_commands ORDER BY name').all() as CustomCommandRow[]
}

export function getCustomCommand(name: string): CustomCommandRow | undefined {
  return db.prepare('SELECT * FROM custom_commands WHERE name = ?').get(name) as CustomCommandRow | undefined
}

export function countCustomCommands(): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM custom_commands').get() as { n: number }).n
}

export function insertCustomCommand(c: {
  name: string
  description: string
  kind: 'actions' | 'prompt'
  body: string
  enabled: boolean
  updatedBy: string
  now?: number
}): CustomCommandRow {
  const now = c.now ?? Date.now()
  db.prepare(
    `INSERT INTO custom_commands (name, description, kind, body, enabled, created_at, updated_at, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(c.name, c.description, c.kind, c.body, c.enabled ? 1 : 0, now, now, c.updatedBy)
  return getCustomCommand(c.name)!
}

export function updateCustomCommand(
  name: string,
  fields: { description?: string; kind?: 'actions' | 'prompt'; body?: string; enabled?: boolean },
  updatedBy: string,
  now = Date.now(),
): CustomCommandRow | undefined {
  const cur = getCustomCommand(name)
  if (!cur) return undefined
  db.prepare(
    `UPDATE custom_commands SET description = ?, kind = ?, body = ?, enabled = ?, updated_at = ?, updated_by = ? WHERE name = ?`,
  ).run(
    fields.description ?? cur.description,
    fields.kind ?? cur.kind,
    fields.body ?? cur.body,
    fields.enabled === undefined ? cur.enabled : (fields.enabled ? 1 : 0),
    now, updatedBy, name,
  )
  return getCustomCommand(name)
}

export function deleteCustomCommand(name: string): boolean {
  return db.prepare('DELETE FROM custom_commands WHERE name = ?').run(name).changes > 0
}

export function markCustomCommandRun(name: string, runAt: number, definitionAt: number): void {
  db.prepare('UPDATE custom_commands SET last_run_at = ?, last_run_definition_at = ? WHERE name = ?').run(runAt, definitionAt, name)
}

/**
 * Claim one Telegram message as the evidence of an owner WRITE command. True
 * only for the first claim of that (chat, message); every later one is false
 * (web/write-evidence.ts, single use). Rows older than a day are pruned on
 * the way: the evidence window is minutes, so an older row cannot matter.
 */
export function claimCommandWriteEvidence(chatId: string, messageId: string, nowMs: number): boolean {
  db.prepare('DELETE FROM command_write_evidence WHERE used_at < ?').run(nowMs - 24 * 60 * 60 * 1000)
  const r = db.prepare(
    'INSERT OR IGNORE INTO command_write_evidence (chat_id, message_id, used_at) VALUES (?, ?, ?)',
  ).run(chatId, messageId, nowMs)
  return r.changes === 1
}
