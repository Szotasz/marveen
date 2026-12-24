// The fleet import's kanban card INSERT, run against a REAL SQLite schema.
//
// fleet-transfer.test.ts mocks the whole db module, so the INSERT there is only
// a string: a VALUES list one placeholder short, or two bound values swapped,
// stays green and only fails on a real import on the new machine (measured
// 2026-10-16 in a review: a short placeholder count passed every kanban and
// fleet-transfer test). Here the db module is the real one on ':memory:', the
// file system writes are stubbed, and a card carrying a distinct value in every
// live kanban_cards column has to come back from SELECT * exactly as exported
// (the export side is SELECT *).
import { describe, it, expect, vi } from 'vitest'

vi.mock('../db.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../db.js')>()
  // The embedding backfill is fire-and-forget network work; not part of this check.
  return { ...real, backfillEmbeddings: async () => 0 }
})

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>()
  const refuse = () => { throw new Error('fleet-import-kanban-real-db: unexpected file write') }
  return {
    ...real,
    existsSync: () => false,
    mkdirSync: () => undefined,
    unlinkSync: () => undefined,
    rmSync: () => undefined,
    readdirSync: () => [],
    writeFileSync: refuse,
    renameSync: refuse,
  }
})

vi.mock('../web/atomic-write.js', () => ({
  atomicWriteFileSync: () => { throw new Error('fleet-import-kanban-real-db: unexpected file write') },
}))

vi.mock('../web/agent-config.js', () => ({
  AGENTS_BASE_DIR: '/mock/agents',
  listAgentNames: () => [],
  readJsonObjectForWrite: () => ({}),
}))

vi.mock('../web/scheduled-tasks-io.js', () => ({
  SCHEDULED_TASKS_DIR: '/mock/tasks',
}))

vi.mock('../web/vault-bindings.js', () => ({
  getBindings: () => [],
}))

vi.mock('../env.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../env.js')>()),
  updateEnvFile: () => { throw new Error('fleet-import-kanban-real-db: unexpected .env write') },
}))

const logged = vi.hoisted(() => ({ warns: [] as unknown[][] }))
vi.mock('../logger.js', () => ({
  logger: { info: () => {}, warn: (...a: unknown[]) => { logged.warns.push(a) }, error: () => {}, debug: () => {} },
}))

import { initDatabase, getDb } from '../db.js'
import { importFleet } from '../web/fleet-transfer.js'

const fleetWith = (cards: unknown[]) => JSON.stringify({
  schemaVersion: 1,
  exportedAt: '2026-01-01T00:00:00.000Z',
  sourceHost: 'test-host',
  agents: [],
  skills: [],
  scheduledTasks: [],
  memories: [],
  dailyLogs: [],
  kanban: { cards, comments: [], cardEvents: [], labels: [], cardLabels: [] },
  ideaBox: { ideas: [], comments: [], statusLog: [] },
  dashboardSettings: { autonomy: {}, autoRestart: {}, agentsDesired: {}, norbertPersonal: {} },
})

// A distinct value for every live column, so a dropped column, a short or long
// VALUES list and two swapped bindings all change what comes back. Columns with
// a CHECK or a reference get a valid value; everything else is derived from the
// column's declared type and position.
const FIXED: Record<string, unknown> = {
  id: 'fleet-real-db-card',
  title: 'Imported card',
  status: 'waiting',
  priority: 'high',
  parent_id: null,
  // FLEETIMPORTBIDI1203: the import validates the wait reason like the routes do, so it needs a real kind; a
  // "date" keeps the note and the timestamp, both still distinct per column.
  wait_kind: 'date',
}

function cardForLiveSchema(): Record<string, unknown> {
  const cols = getDb().prepare('PRAGMA table_info(kanban_cards)').all() as { name: string; type: string }[]
  const card: Record<string, unknown> = {}
  cols.forEach((c, i) => {
    if (c.name in FIXED) card[c.name] = FIXED[c.name]
    else if (/INT/i.test(c.type)) card[c.name] = 1_790_000_000 + i * 1_000
    else card[c.name] = `value-of-${c.name}`
  })
  return card
}

describe('fleet import: a kanban card survives a real SQLite import', () => {
  it('every live kanban_cards column comes back exactly as exported', () => {
    initDatabase(':memory:')
    const card = cardForLiveSchema()
    // Positive control: the schema was read, and it is the full card table.
    expect(Object.keys(card)).toContain('title')
    expect(Object.keys(card).length).toBeGreaterThan(10)

    const result = importFleet(fleetWith([card]), { apply: true }) as { errors?: string[] }
    expect(result.errors ?? []).toEqual([])

    const back = getDb().prepare('SELECT * FROM kanban_cards WHERE id = ?').get(card.id)
    expect(back, 'the card was not written -- the INSERT failed or was skipped').toBeDefined()
    expect(back).toEqual(card)
  })

  it('the import is idempotent on a real schema (INSERT OR IGNORE)', () => {
    initDatabase(':memory:')
    const card = cardForLiveSchema()
    importFleet(fleetWith([card]), { apply: true })
    const second = importFleet(fleetWith([{ ...card, title: 'Changed on the second run' }]), { apply: true }) as { errors?: string[] }
    // A second import of the same card is not an error, and it does not overwrite.
    expect(second.errors ?? []).toEqual([])
    const rows = getDb().prepare('SELECT title FROM kanban_cards WHERE id = ?').all(card.id) as { title: string }[]
    expect(rows).toEqual([{ title: 'Imported card' }])
  })
})

// FLEETIMPORTBIDI1203 (Samu 89171, 89173): label names and wait-reason notes are cleaned of control and bidi
// characters on import (nobody can retype them), then held to the routes' rules; nothing ends up pointing at nothing.
describe('fleet import: control and bidi characters in label names and wait notes (FLEETIMPORTBIDI1203)', () => {
  const fleetOf = (kanban: Record<string, unknown>) => JSON.stringify({
    ...JSON.parse(fleetWith([])), kanban: { cards: [], comments: [], cardEvents: [], labels: [], cardLabels: [], ...kanban },
  })
  const card = (id: string, wait: Record<string, unknown> = {}) => ({
    id, title: `Card ${id}`, status: 'waiting', priority: 'normal', sort_order: 0, created_at: 1, updated_at: 1,
    wait_kind: null, wait_note: null, wait_until: null, ...wait,
  })
  const label = (id: string, name: string) => ({ id, name, color: '#3b82f6', created_at: 1 })
  const link = (cardId: string, labelId: string) => ({ card_id: cardId, label_id: labelId, created_at: 1 })
  const labelName = (id: string) => (getDb().prepare('SELECT name FROM labels WHERE id = ?').get(id) as { name: string } | undefined)?.name
  const danglingLinks = () => (getDb().prepare(
    'SELECT COUNT(1) AS n FROM kanban_card_labels cl LEFT JOIN labels l ON l.id = cl.label_id WHERE l.id IS NULL',
  ).get() as { n: number }).n
  const waitOf = (id: string) => getDb().prepare('SELECT wait_kind, wait_note, wait_until FROM kanban_cards WHERE id = ?').get(id)
  const run = (body: string) => {
    const dry = importFleet(body, { apply: false }) as { warnings: string[] }
    const applied = importFleet(body, { apply: true }) as { warnings?: string[]; errors?: string[] }
    expect(applied.errors ?? []).toEqual([])
    const pick = (ws: string[] | undefined) => (ws ?? []).filter((w) => w.startsWith('Kanban:'))
    // the dry run and the apply read one plan: same line, same numbers
    expect(pick(applied.warnings)).toEqual(pick(dry.warnings))
    return pick(applied.warnings)
  }

  it('a label name is cleaned and kept with its links; a name of only such characters is left out with its links', () => {
    initDatabase(':memory:')
    const warnings = run(fleetOf({
      cards: [card('c1'), card('c2')],
      labels: [label('L1', 'Sür\u202Egős'), label('L2', '\u202E\u2066\u0007')],
      cardLabels: [link('c1', 'L1'), link('c2', 'L2')],
    }))
    expect(labelName('L1')).toBe('Sürgős')
    expect(labelName('L2')).toBeUndefined()
    expect(getDb().prepare('SELECT label_id FROM kanban_card_labels ORDER BY card_id').all()).toEqual([{ label_id: 'L1' }])
    expect(danglingLinks()).toBe(0)
    expect(warnings).toEqual(['Kanban: 1 címkenévből vezérlő- vagy irányváltó karakter került ki; 1 címke kimaradt, mert a neve csak ilyen karakterekből állt; 1 kártya-címke kapcsolat kimaradt, mert a címkéje nem kerül be.'])
  })

  it('names that become equal, to each other or to a label already here, all stay with their own links', () => {
    initDatabase(':memory:')
    getDb().prepare('INSERT INTO labels (id, name, color, created_at) VALUES (?, ?, ?, ?)').run('LOCAL', 'Sürgős', '#3b82f6', 1)
    run(fleetOf({
      cards: [card('c1'), card('c2'), card('c3')],
      // A and B clean to the local label's name; LOCAL itself is in the export too (INSERT OR IGNORE keeps the local row)
      labels: [label('A', 'Sür\u202Egős'), label('B', 'Sürgős\u200E'), label('LOCAL', 'Sürgős\u202E')],
      cardLabels: [link('c1', 'A'), link('c2', 'B'), link('c3', 'LOCAL')],
    }))
    expect([labelName('A'), labelName('B'), labelName('LOCAL')]).toEqual(['Sürgős', 'Sürgős', 'Sürgős'])
    expect((getDb().prepare('SELECT COUNT(1) AS n FROM labels').get() as { n: number }).n).toBe(3)
    expect(getDb().prepare('SELECT card_id, label_id FROM kanban_card_labels ORDER BY card_id').all())
      .toEqual([{ card_id: 'c1', label_id: 'A' }, { card_id: 'c2', label_id: 'B' }, { card_id: 'c3', label_id: 'LOCAL' }])
    expect(danglingLinks()).toBe(0)
  })

  it('a link to a label already on this host is kept even when the export does not carry that label', () => {
    initDatabase(':memory:')
    getDb().prepare('INSERT INTO labels (id, name, color, created_at) VALUES (?, ?, ?, ?)').run('HERE', 'Itt', '#3b82f6', 1)
    expect(run(fleetOf({ cards: [card('c1')], cardLabels: [link('c1', 'HERE'), link('c1', 'NOWHERE')] })))
      .toEqual(['Kanban: 1 kártya-címke kapcsolat kimaradt, mert a címkéje nem kerül be.'])
    expect(getDb().prepare('SELECT label_id FROM kanban_card_labels').all()).toEqual([{ label_id: 'HERE' }])
    expect(danglingLinks()).toBe(0)
  })

  it('a wait note is cleaned, then held to the route rules: what a route would refuse is not stored', () => {
    initDatabase(':memory:')
    const warnings = run(fleetOf({ cards: [
      card('cleaned', { wait_kind: 'external', wait_note: 'Ven\u202Edor' }),
      card('external-emptied', { wait_kind: 'external', wait_note: '\u202E\u0000' }),
      card('too-long', { wait_kind: 'owner', wait_note: `${'x'.repeat(201)}\u202E` }),
      card('date-kept', { wait_kind: 'date', wait_note: 'review\u2067', wait_until: 1_900_000_000 }),
      card('date-broken', { wait_kind: 'date', wait_until: -5 }),
      card('unknown-kind', { wait_kind: 'mystery', wait_note: 'x' }),
    ] }))
    expect(waitOf('cleaned')).toEqual({ wait_kind: 'external', wait_note: 'Vendor', wait_until: null })
    expect(waitOf('external-emptied')).toEqual({ wait_kind: null, wait_note: null, wait_until: null })
    expect(waitOf('too-long')).toEqual({ wait_kind: null, wait_note: null, wait_until: null })
    expect(waitOf('date-kept')).toEqual({ wait_kind: 'date', wait_note: 'review', wait_until: 1_900_000_000 })
    expect(waitOf('date-broken')).toEqual({ wait_kind: null, wait_note: null, wait_until: null })
    expect(waitOf('unknown-kind')).toEqual({ wait_kind: null, wait_note: null, wait_until: null })
    expect(warnings).toEqual(['Kanban: 4 várakozási megjegyzésből vezérlő- vagy irányváltó karakter került ki; 4 kártya várakozási oka kimaradt, mert a tisztítás után nem érvényes.'])
  })

  it('clean data: no warning, and every value is stored exactly as exported', () => {
    initDatabase(':memory:')
    const warnings = run(fleetOf({
      cards: [card('c1', { wait_kind: 'external', wait_note: 'Kovács 👩‍💻 עברית' }), card('c2', { wait_kind: 'card' })],
      labels: [label('L1', 'Árvíztűrő')],
      cardLabels: [link('c1', 'L1')],
    }))
    expect(warnings).toEqual([])
    expect(labelName('L1')).toBe('Árvíztűrő')
    expect(waitOf('c1')).toEqual({ wait_kind: 'external', wait_note: 'Kovács 👩‍💻 עברית', wait_until: null })
    expect(waitOf('c2')).toEqual({ wait_kind: 'card', wait_note: null, wait_until: null })
    expect(getDb().prepare('SELECT label_id FROM kanban_card_labels').all()).toEqual([{ label_id: 'L1' }])
  })
})

// KANBANTEXTBIDI1203: the card's own text and the comments are cleaned the multi-line way (newline, tab and
// carriage return kept); the cards that lost their wait reason are named in the log, without any text.
describe('fleet import: control and bidi characters in card text and comments (KANBANTEXTBIDI1203)', () => {
  const B = String.fromCodePoint
  const fleetOf = (kanban: Record<string, unknown>) => JSON.stringify({
    ...JSON.parse(fleetWith([])), kanban: { cards: [], comments: [], cardEvents: [], labels: [], cardLabels: [], ...kanban },
  })
  const card = (id: string, extra: Record<string, unknown> = {}) => ({
    id, title: `Card ${id}`, status: 'planned', priority: 'normal', sort_order: 0, created_at: 1, updated_at: 1, ...extra,
  })
  const run = (body: string) => {
    const dry = importFleet(body, { apply: false }) as { warnings: string[] }
    const applied = importFleet(body, { apply: true }) as { warnings?: string[]; errors?: string[] }
    expect(applied.errors ?? []).toEqual([])
    const pick = (ws: string[] | undefined) => (ws ?? []).filter((w) => w.startsWith('Kanban:'))
    expect(pick(applied.warnings)).toEqual(pick(dry.warnings))
    return pick(applied.warnings)
  }
  const row = (id: string) => getDb().prepare('SELECT title, description, test_steps FROM kanban_cards WHERE id = ?').get(id)

  it('title, description and test steps are cleaned, layout characters kept; an emptied title falls back to the id', () => {
    initDatabase(':memory:')
    const warnings = run(fleetOf({ cards: [
      card('c1', { title: `Cím${B(0x202e)} egy`, description: `sor1${B(0x1b)}[31m\n\tsor2\r\n`, test_steps: `1. x${B(0x2067)}` }),
      card('c2', { title: `${B(0x202e)}${B(0x7)}` }),
      card('c3', { title: 'Tiszta\nkétsoros', description: 'a\n\tb' }),
    ] }))
    expect(row('c1')).toEqual({ title: 'Cím egy', description: 'sor1[31m\n\tsor2\r\n', test_steps: '1. x' })
    expect(row('c2')).toEqual({ title: 'c2', description: null, test_steps: null })
    expect(row('c3')).toEqual({ title: 'Tiszta\nkétsoros', description: 'a\n\tb', test_steps: null })
    expect(warnings).toEqual(['Kanban: 2 kártya címéből, leírásából vagy teszt-lépéseiből vezérlő- vagy irányváltó karakter került ki.'])
  })

  it('a comment is cleaned; one left empty is skipped; a clean one is stored as is', () => {
    initDatabase(':memory:')
    const comment = (content: string) => ({ card_id: 'c1', author: 'Geri', content, created_at: 1 })
    const warnings = run(fleetOf({
      cards: [card('c1')],
      comments: [comment(`ok${B(0x202e)} szöveg\n\tsor`), comment(`${B(0x2066)}${B(0x0)}`), comment('tiszta\nkomment')],
    }))
    expect(getDb().prepare("SELECT content FROM kanban_comments WHERE card_id = 'c1' ORDER BY id").all())
      .toEqual([{ content: 'ok szöveg\n\tsor' }, { content: 'tiszta\nkomment' }])
    expect(warnings).toEqual(['Kanban: 2 kommentből vezérlő- vagy irányváltó karakter került ki.'])
  })

  it('the cards whose wait reason was dropped are named in the log, ids only', () => {
    initDatabase(':memory:')
    logged.warns.length = 0
    run(fleetOf({ cards: [
      card('w1', { status: 'waiting', wait_kind: 'external', wait_note: `${B(0x202e)}` }),
      card('w2', { status: 'waiting', wait_kind: 'mystery' }),
      card('w3', { status: 'waiting', wait_kind: 'owner' }),
    ] }))
    const line = logged.warns.find((a) => String(a[1]).includes('wait reasons dropped'))
    expect(line?.[0]).toEqual({ cardIds: ['w1', 'w2'] })
    expect(JSON.stringify(line)).not.toContain(B(0x202e))
  })
})

// KANBANCARDEXISTS3211 (#3211): the card-exists triggers on kanban_comments and
// kanban_card_events abort an INSERT whose card is not on this host, and the
// whole import is one transaction -- without the importer's skip, one orphan
// comment or event row would roll the entire restore back. The shape is not
// exotic: a card skipped for missing required fields leaves its comments and
// events behind, and the export honestly carries a deleted card's event rows
// (deleteKanbanCard keeps them), so the target host never had their card.
describe('fleet import: comments and events whose card is not on this host (KANBANCARDEXISTS3211)', () => {
  const fleetOf = (kanban: Record<string, unknown>) => JSON.stringify({
    ...JSON.parse(fleetWith([])), kanban: { cards: [], comments: [], cardEvents: [], labels: [], cardLabels: [], ...kanban },
  })
  const card = (id: string) => ({
    id, title: `Card ${id}`, status: 'planned', priority: 'normal', sort_order: 0, created_at: 1, updated_at: 1,
  })
  const comment = (cardId: string) => ({ card_id: cardId, author: 'Geri', content: `comment ${cardId}`, created_at: 1 })
  const event = (cardId: string) => ({ card_id: cardId, from_status: 'planned', to_status: 'in_progress', actor: 'Geri', created_at: 1 })

  it("a skipped card's comments and events are skipped too, visibly, and the rest of the restore lands", () => {
    initDatabase(':memory:')
    logged.warns.length = 0
    const applied = importFleet(fleetOf({
      cards: [card('c-ok'), { ...card('c-broken'), title: undefined }],
      comments: [comment('c-ok'), comment('c-broken')],
      cardEvents: [event('c-ok'), event('c-broken')],
    }), { apply: true }) as { errors?: string[] }
    expect(applied.errors ?? []).toEqual([])
    const db = getDb()
    // what arrived: the whole card, its comment and its event; the broken
    // card is not here, and neither are its rows
    expect(db.prepare("SELECT id FROM kanban_cards WHERE id = 'c-broken'").get()).toBeUndefined()
    expect(db.prepare("SELECT id FROM kanban_cards WHERE id = 'c-ok'").get()).toEqual({ id: 'c-ok' })
    expect(db.prepare('SELECT card_id FROM kanban_comments').all()).toEqual([{ card_id: 'c-ok' }])
    expect(db.prepare('SELECT card_id FROM kanban_card_events').all()).toEqual([{ card_id: 'c-ok' }])
    // the skipped card's rows are named in the log, like the card itself is
    const skipLines = logged.warns.filter((a) => String(a[1]).includes('whose card is not on this host'))
    expect(skipLines.map((a) => (a[0] as { id: string }).id).sort()).toEqual(['c-broken', 'c-broken'])
  })

  it('the dry run does not promise a comment whose card is not on this host', () => {
    initDatabase(':memory:')
    const dry = importFleet(fleetOf({
      cards: [card('c-ok'), { ...card('c-broken'), title: undefined }],
      comments: [comment('c-ok'), comment('c-broken')],
    }), { apply: false }) as { dryRun: boolean; wouldCreate: { kanbanComments: number } }
    expect(dry.dryRun).toBe(true)
    // c-ok's comment is promised; c-broken's is not, because the apply cannot write it
    expect(dry.wouldCreate.kanbanComments).toBe(1)
  })
})

// IMPORTDROPPED1217 (follow-up to #3354): the skip above is counted, and the owner sees the number BEFORE the apply.
// The dry run's wouldDrop has to equal what the apply then really leaves out: the apply's own counter AND the rows
// that are actually missing from the database afterwards. The shapes: a card skipped for missing fields, a deleted
// card's events (the export keeps them), a card already on this host (lands, not dropped), and rows the apply
// skips for another reason (no card_id, an emptied comment, an event without to_status: not counted as dropped).
describe('fleet import: the dry run counts the comments and events the apply leaves out (IMPORTDROPPED1217)', () => {
  const fleetOf = (kanban: Record<string, unknown>) => JSON.stringify({
    ...JSON.parse(fleetWith([])), kanban: { cards: [], comments: [], cardEvents: [], labels: [], cardLabels: [], ...kanban },
  })
  const card = (id: string) => ({
    id, title: `Card ${id}`, status: 'planned', priority: 'normal', sort_order: 0, created_at: 1, updated_at: 1,
  })
  const comment = (cardId: unknown, content = `comment ${String(cardId)}`) => ({ card_id: cardId, author: 'Geri', content, created_at: 1 })
  const event = (cardId: unknown, at = 1, to: unknown = 'in_progress') => ({ card_id: cardId, from_status: 'planned', to_status: to, actor: 'Geri', created_at: at })
  const count = (table: string) => (getDb().prepare(`SELECT COUNT(1) AS n FROM ${table}`).get() as { n: number }).n

  type Dry = { wouldDrop: { kanbanComments: number; kanbanCardEvents: number }; wouldCreate: { kanbanCards: number; kanbanComments: number } }
  type Applied = { errors?: string[]; dropped: { kanbanComments: number; kanbanCardEvents: number } }

  it('the dry run number equals the apply counter and the rows really missing afterwards', () => {
    initDatabase(':memory:')
    // a card already on this host: its rows land although the export does not carry the card
    getDb().prepare("INSERT INTO kanban_cards (id, title, status, priority, sort_order, created_at, updated_at) VALUES ('c-here', 'Here', 'planned', 'normal', 0, 1, 1)").run()
    const body = fleetOf({
      cards: [card('c-ok'), { ...card('c-broken'), sort_order: null }],
      comments: [
        comment('c-ok'), comment('c-here'),
        comment('c-broken'), comment('c-deleted'), comment('c-deleted', 'second'),
        // skipped for another reason: not a dropped-for-its-card row
        comment(undefined), comment('c-deleted', '\u202E\u2066'),
      ],
      cardEvents: [
        event('c-ok'), event('c-here'),
        event('c-broken'), event('c-deleted', 1), event('c-deleted', 2), event('c-deleted', 3),
        event(undefined), event('c-deleted', 4, null),
      ],
    })
    const dry = importFleet(body, { apply: false }) as unknown as Dry
    expect(dry.wouldDrop).toEqual({ kanbanComments: 3, kanbanCardEvents: 4 })

    const comments = (JSON.parse(body).kanban.comments as unknown[]).length
    const events = (JSON.parse(body).kanban.cardEvents as unknown[]).length
    const applied = importFleet(body, { apply: true }) as unknown as Applied
    expect(applied.errors ?? []).toEqual([])
    expect(applied.dropped).toEqual(dry.wouldDrop)
    // the rows really missing: what the export carried, less what landed, less the other-reason skips (2 and 2)
    expect(comments - count('kanban_comments') - 2).toBe(dry.wouldDrop.kanbanComments)
    expect(events - count('kanban_card_events') - 2).toBe(dry.wouldDrop.kanbanCardEvents)
    // and what landed is exactly the rows of the cards that are here now
    expect(getDb().prepare('SELECT DISTINCT card_id FROM kanban_comments ORDER BY card_id').all()).toEqual([{ card_id: 'c-here' }, { card_id: 'c-ok' }])
    expect(getDb().prepare('SELECT DISTINCT card_id FROM kanban_card_events ORDER BY card_id').all()).toEqual([{ card_id: 'c-here' }, { card_id: 'c-ok' }])
  })

  it('a second import of the same export drops the same rows again, and nothing is dropped when every card is there', () => {
    initDatabase(':memory:')
    const withOrphans = fleetOf({ cards: [card('c1')], comments: [comment('c1'), comment('gone')], cardEvents: [event('gone')] })
    importFleet(withOrphans, { apply: true })
    const again = importFleet(withOrphans, { apply: false }) as unknown as Dry
    expect(again.wouldDrop).toEqual({ kanbanComments: 1, kanbanCardEvents: 1 })
    expect((importFleet(withOrphans, { apply: true }) as unknown as Applied).dropped).toEqual({ kanbanComments: 1, kanbanCardEvents: 1 })

    const clean = fleetOf({ cards: [card('c2')], comments: [comment('c2')], cardEvents: [event('c2')] })
    expect((importFleet(clean, { apply: false }) as unknown as Dry).wouldDrop).toEqual({ kanbanComments: 0, kanbanCardEvents: 0 })
    expect((importFleet(clean, { apply: true }) as unknown as Applied).dropped).toEqual({ kanbanComments: 0, kanbanCardEvents: 0 })
  })

  // INSERT OR IGNORE leaves a card out without an error when the table refuses a value, so the dry run has to refuse
  // the same cards: its three numbers equal what the apply writes and leaves out.
  it.each([
    ['no title', { title: undefined }],
    ['a status the table does not take', { status: 'blocked' }],
    ['a status in another case', { status: 'Done' }],
    ['a priority the table does not take', { priority: 'critical' }],
    ['no created_at', { created_at: undefined }],
    ['no updated_at', { updated_at: null }],
  ] as [string, Record<string, unknown>][])('a card the table refuses is not promised, and its rows are counted: %s', (_name, broken) => {
    initDatabase(':memory:')
    const body = fleetOf({
      cards: [card('c-ok'), { ...card('c-refused'), ...broken }],
      comments: [comment('c-ok'), comment('c-refused'), comment('c-refused', 'second')],
      cardEvents: [event('c-ok'), event('c-refused')],
    })
    const dry = importFleet(body, { apply: false }) as unknown as Dry
    const applied = importFleet(body, { apply: true }) as unknown as Applied
    expect(applied.errors ?? []).toEqual([])
    // what the apply really did
    expect([count('kanban_cards'), count('kanban_comments'), count('kanban_card_events')]).toEqual([1, 1, 1])
    // what the dry run said before it
    expect(dry.wouldCreate).toMatchObject({ kanbanCards: 1, kanbanComments: 1 })
    expect(dry.wouldDrop).toEqual({ kanbanComments: 2, kanbanCardEvents: 1 })
    expect(applied.dropped).toEqual(dry.wouldDrop)
  })

  it('every status and priority the live table takes is promised and written', () => {
    initDatabase(':memory:')
    const schema = (getDb().prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'kanban_cards'").get() as { sql: string }).sql
    const taken = (column: string) => [...schema.match(new RegExp(`CHECK\\(${column} IN \\(([^)]*)\\)`))![1].matchAll(/'([^']+)'/g)].map((m) => m[1])
    const [statuses, priorities] = [taken('status'), taken('priority')]
    expect(statuses).toContain('testing')
    expect(priorities).toContain('urgent')
    const cards = statuses.flatMap((status) => priorities.map((priority) => ({ ...card(`${status}-${priority}`), status, priority })))
    const body = fleetOf({ cards, comments: cards.map((c) => comment(c.id)) })
    const dry = importFleet(body, { apply: false }) as unknown as Dry
    expect(dry.wouldCreate).toMatchObject({ kanbanCards: cards.length, kanbanComments: cards.length })
    expect(dry.wouldDrop).toEqual({ kanbanComments: 0, kanbanCardEvents: 0 })
    importFleet(body, { apply: true })
    expect(count('kanban_cards')).toBe(cards.length)
  })
})

// IMPORTPARENTORDER1224: parent_id is a foreign key, so one child in front of its parent rolled the whole restore back.
describe('fleet import: parents and children in any order (IMPORTPARENTORDER1224)', () => {
  type Row = { id: string; parent_id: string | null }
  const card = (id: string, parent: unknown = null, over: Record<string, unknown> = {}) => ({
    id, title: `Card ${id}`, status: 'planned', priority: 'normal', sort_order: 0, created_at: 1, updated_at: 1, parent_id: parent, ...over,
  })
  const stored = () => Object.fromEntries((getDb().prepare('SELECT id, parent_id FROM kanban_cards').all() as Row[]).map((r) => [r.id, r.parent_id]))
  const logOf = (text: string) => logged.warns.filter((w) => String(w[1]).includes(text)).map((w) => (w[0] as { cardIds: string[] }).cardIds)
  /** Dry run, then apply: both say the numbers the rows themselves show, the cards added and those without their parent. */
  const run = (cards: unknown[]) => {
    const before = stored()
    const dry = importFleet(fleetWith(cards), { apply: false }) as unknown as { wouldCreate: { kanbanCards: number }; warnings: string[] }
    logged.warns.length = 0
    const applied = importFleet(fleetWith(cards), { apply: true }) as { ok?: boolean; errors?: string[]; warnings?: string[] }
    expect(applied.errors ?? []).toEqual([])
    expect(applied.ok).toBe(true)
    const after = stored()
    const added = Object.keys(after).filter((id) => !(id in before))
    expect(added).toHaveLength(dry.wouldCreate.kanbanCards)
    const lost = added.filter((id) => (cards as Row[]).find((c) => c.id === id)?.parent_id && after[id] === null).length
    const line = lost === 0 ? [] : [`Kanban: ${lost} kártya szülő nélkül kerül be (utólag beállítható), mert a szülője hiányzik, vagy a szülő-kapcsolat körbe ér.`]
    expect(dry.warnings.filter((w) => w.startsWith('Kanban:'))).toEqual(line)
    expect(applied.warnings ?? []).toEqual(line)
    expect(getDb().pragma('foreign_key_check')).toEqual([])
    return after
  }

  it.each([
    ['the parent first', [card('p'), card('c', 'p')], { p: null, c: 'p' }],
    ['the child first', [card('c', 'p'), card('p')], { p: null, c: 'p' }],
    ['three levels, the youngest first', [card('g', 'c'), card('c', 'p'), card('p')], { p: null, c: 'p', g: 'c' }],
    ['two children around their parent', [card('a', 'p'), card('p'), card('b', 'p')], { a: 'p', p: null, b: 'p' }],
    ['an empty parent is no parent', [card('e', '')], { e: null }],
  ] as [string, unknown[], Record<string, string | null>][])('%s: every card with its parent, nothing logged', (_name, cards, want) => {
    initDatabase(':memory:')
    expect(run(cards)).toEqual(want)
    expect(logged.warns).toEqual([])
  })

  it('a parent that is nowhere, or that the import skips, is left out and logged; the card and the rest go in', () => {
    initDatabase(':memory:')
    expect(run([card('g', 'c'), card('c', 'gone'), card('d', 'odd'), card('odd', null, { status: 'odd' }), card('x')]))
      .toEqual({ g: 'c', c: null, d: null, x: null })
    expect(logOf('is not on this host')).toEqual([['c', 'd']])
    expect(logOf('form a cycle')).toEqual([])
  })

  it('a parent already on this host is kept; a card already here is not touched and not promised', () => {
    initDatabase(':memory:')
    run([card('here'), card('other')])
    expect(run([card('new', 'here'), card('here', 'other')])).toEqual({ here: null, other: null, new: 'here' })
    expect(logged.warns).toEqual([])
  })

  it('a cycle, or a card that is its own parent: those go in without a parent, logged; a card hanging on one keeps it', () => {
    const cards = [card('t', 'a'), card('a', 'b'), card('b', 'c'), card('c', 'a'), card('s', 's'), card('u', 't')]
    const want = { t: 'a', a: null, b: null, c: null, s: null, u: 't' }
    for (const order of [cards, [...cards].reverse()]) {
      initDatabase(':memory:')
      expect(run(order)).toEqual(want)
      expect(logOf('form a cycle').map((ids) => [...ids].sort())).toEqual([['a', 'b', 'c', 's']])
      expect(logOf('is not on this host')).toEqual([])
    }
  })

  it('two rows with one id: the first one goes in, and one card is promised', () => {
    initDatabase(':memory:')
    expect(run([card('c', 'p'), card('c', 'x'), card('p'), card('x')])).toEqual({ c: 'p', p: null, x: null })
  })

  it('a card whose id is a number (a hand-edited file) is left out, and the rest goes in (IMPORTFILEROLLBACK1224)', () => {
    initDatabase(':memory:')
    expect(run([card(1 as unknown as string), card('c', 1), card('d', '1'), card('x')])).toEqual({ c: null, d: null, x: null })
  })

  it('a chain deeper than the dashboard walks stays whole, written from the top', () => {
    initDatabase(':memory:')
    const chain = Array.from({ length: 40 }, (_, i) => card(`n${i}`, i === 39 ? null : `n${i + 1}`))
    const got = run(chain)
    for (let i = 0; i < 39; i++) expect(got[`n${i}`]).toBe(`n${i + 1}`)
    expect(logged.warns).toEqual([])
  })

  it('random boards: every card goes in, and a parent is lost only if it is nowhere or the card is on a cycle', () => {
    let seed = 1224
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n
    let cycles = 0, lost = 0, kept = 0
    for (let round = 0; round < 60; round++) {
      const n = 1 + rnd(9)
      const parentOf = Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, rnd(4) === 0 ? null : rnd(8) === 0 ? 'gone' : `k${rnd(n)}`]))
      const onCycle = (id: string) => {
        let at: string | null | undefined = parentOf[id]
        for (let step = 0; step < n && at != null; step++, at = parentOf[at]) if (at === id) return true
        return false
      }
      const want = Object.fromEntries(Object.entries(parentOf).map(([id, p]) => [id, p === 'gone' || onCycle(id) ? null : p]))
      initDatabase(':memory:')
      expect(run(Object.entries(parentOf).map(([id, p]) => card(id, p))), JSON.stringify(parentOf)).toEqual(want)
      for (const id of Object.keys(parentOf)) { if (onCycle(id)) cycles++; else if (parentOf[id] === 'gone') lost++; else if (parentOf[id]) kept++ }
    }
    // Positive control: the random boards hold all three kinds.
    expect(Math.min(cycles, lost, kept)).toBeGreaterThan(20)
  })
})
