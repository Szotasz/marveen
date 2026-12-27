// The owner's role table: who may take which card (src/kanban-roles.ts). The rule is triggers on kanban_cards, so it is
// asked here through raw SQL first (every writer meets it), then through the writers that turn its refusal into an answer.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  initDatabase, getDb, createKanbanCard, createKanbanCardOrOwnerless, deleteKanbanCard, getKanbanCard, getKanbanCardFieldEvents,
  getKanbanComments, moveKanbanCard, unarchiveKanbanCard,
} from '../db.js'
import {
  KanbanRoleError, ROLE_REFUSAL_PREFIX, ROLE_TRIGGER_NAMES, ROLE_WARNING_PREFIX, addUnlistedAgents, ensureKanbanRoleSchema,
  loadRoleFile, parseRoleTable, roleChoices, roleFileProblem, rolesAllowedFor, writeRoleTable,
} from '../kanban-roles.js'

const FILE = {
  mod: 'megállít',
  munkafajtak: ['kód', 'átnézés', 'szöveg'],
  projektek: ['projekt-egy', 'projekt-kettő'],
  ugynokok: {
    'agent-a': { munka: { 'kód': ['projekt-egy'], 'átnézés': ['*'] }, megjegyzes: 'free text' },
    'agent-b': { munka: { 'szöveg': ['*'] } },
    'agent-c': { munka: {} },
  },
}
const AGENTS = ['agent-a', 'agent-b', 'agent-c', 'agent-new']
const load = (over: Record<string, unknown> = {}): void => writeRoleTable(getDb(), parseRoleTable(JSON.stringify({ ...FILE, ...over }), AGENTS))

let n = 0
type Card = { id?: string; assignee?: string | null; work_kind?: string | null; project?: string | null; status?: string }
function insert(card: Card): string {
  const id = card.id ?? `card-${++n}`
  getDb().prepare(`INSERT INTO kanban_cards (id, title, status, assignee, priority, project, work_kind, sort_order, created_at, updated_at)
    VALUES (?, 'T', ?, ?, 'normal', ?, ?, 0, 1, 1)`).run(id, card.status ?? 'planned', card.assignee ?? null, card.project ?? null, card.work_kind ?? null)
  return id
}
const update = (id: string, set: string): void => { getDb().prepare(`UPDATE kanban_cards SET ${set} WHERE id = ?`).run(id) }
const warnings = (id: string): string[] => getKanbanComments(id).map((c) => c.content).filter((c) => c.startsWith(ROLE_WARNING_PREFIX))
const GOOD = { assignee: 'agent-a', work_kind: 'kód', project: 'projekt-egy' }

beforeEach(() => { initDatabase(':memory:') })

describe('the rule, on raw SQL', () => {
  it('without a role table every card goes', () => {
    insert({ assignee: 'agent-a' })
    insert({ assignee: 'anyone', work_kind: 'x' })
    expect(roleChoices(getDb())).toEqual({ mode: null, kinds: [], projects: [] })
  })

  it.each<[string, Card, RegExp | null]>([
    ['its kind on its project', GOOD, null],
    ['its kind on every project', { assignee: 'agent-a', work_kind: 'átnézés', project: 'anything' }, null],
    ['every project covers a card without one', { assignee: 'agent-a', work_kind: 'átnézés' }, null],
    ['its kind on another project', { ...GOOD, project: 'projekt-kettő' }, /ezen a projekten nem végezheti/],
    ['its kind without a project', { ...GOOD, project: null }, /ezen a projekten nem végezheti/],
    ['a kind of somebody else', { ...GOOD, work_kind: 'szöveg' }, /ezen a projekten nem végezheti/],
    ['no kind', { ...GOOD, work_kind: null }, /nincs munkafajta/],
    ['a kind of spaces', { ...GOOD, work_kind: ' \t' }, /nincs munkafajta/],
    ['an agent that may do nothing', { ...GOOD, assignee: 'agent-c' }, /nem végezheti/],
    ['an agent the file does not list', { ...GOOD, assignee: 'agent-new' }, /nincs sora a szereptáblában/],
    ['another spelling of the name', { assignee: ' Agent-A\n', work_kind: 'szöveg', project: 'projekt-egy' }, /nem végezheti/],
    ['another spelling of the kind and the project', { assignee: 'agent-a', work_kind: 'Kód ', project: '\tProjekt-Egy' }, null],
    ['nobody', { assignee: null }, null],
    ['a person', { assignee: 'Outside Author' }, null],
    ['a card that is done', { ...GOOD, work_kind: null, status: 'done' }, null],
  ])('a new card: %s', (_name, card, refused) => {
    load()
    if (refused) {
      expect(() => insert(card)).toThrow(refused)
      expect(() => insert(card)).toThrow(/felelős nélkül így is létrehozható/)
      expect(getDb().prepare('SELECT count(*) AS n FROM kanban_cards').get()).toEqual({ n: 0 })
    } else insert(card)
  })

  it('a card is asked when it changes hands, kind or project, starts, or is opened again; never otherwise', () => {
    // Filed before the table was there: it has no kind, and is in work.
    const running = insert({ assignee: 'agent-a', status: 'in_progress' })
    const waiting = insert({ assignee: 'agent-a', status: 'waiting' })
    const done = insert({ assignee: 'agent-a', status: 'done' })
    const archived = insert({ assignee: 'agent-a' })
    update(archived, 'archived_at = 5')
    load()
    for (const set of ["title = 'New title'", "status = 'waiting'", "status = 'testing'", "status = 'done'"]) update(running, set)
    update(waiting, "status = 'planned'")
    const asked: Array<[string, string]> = [
      [waiting, "status = 'in_progress'"], [waiting, "assignee = 'agent-b'"], [waiting, "project = 'projekt-kettő'"],
      [waiting, "work_kind = 'szöveg'"], [done, "status = 'planned'"], [archived, 'archived_at = NULL'],
    ]
    for (const [id, set] of asked) expect(() => update(id, set), set).toThrow(ROLE_REFUSAL_PREFIX)
    update(waiting, "status = 'in_progress', work_kind = 'kód', project = 'projekt-egy'")
    update(waiting, 'assignee = NULL')
    expect(warnings(waiting)).toEqual([])
  })

  it('warning mode lets the card through and says so on it, once per text', () => {
    load({ mod: 'figyelmeztet' })
    const id = insert({ assignee: 'agent-a', project: 'projekt-egy' })
    expect(warnings(id)).toHaveLength(1)
    expect(warnings(id)[0]).toMatch(/nincs munkafajta.*Felelős: agent-a, munkafajta: nincs megadva, projekt: projekt-egy\.$/)
    expect(getDb().prepare('SELECT automated FROM kanban_comments WHERE card_id = ?').get(id)).toEqual({ automated: 1 })
    for (const s of ['in_progress', 'planned', 'in_progress']) update(id, `status = '${s}'`)
    expect(warnings(id)).toHaveLength(1)
    update(id, "assignee = 'agent-b'")
    expect(warnings(id)).toHaveLength(2)
    expect(warnings(insert(GOOD))).toEqual([])
  })

  it('an exception lets exactly its agent, kind and project through, until the card ends', () => {
    load()
    const except = (card: string, approval: string): void => {
      getDb().prepare(`INSERT INTO kanban_role_exceptions (card_id, agent, work_kind, project, owner_words, approval_id, created_at)
        VALUES (?, 'agent-b', 'kód', 'projekt-egy', 'words', ?, 1)`).run(card, approval)
    }
    const id = insert({ ...GOOD, assignee: null })
    except(id, 'a1')
    update(id, "assignee = 'agent-b'")
    expect(() => update(id, "project = 'projekt-kettő'")).toThrow(ROLE_REFUSAL_PREFIX)
    expect(() => update(id, "assignee = 'agent-c'")).toThrow(ROLE_REFUSAL_PREFIX)
    expect(() => insert({ ...GOOD, assignee: 'agent-b' })).toThrow(ROLE_REFUSAL_PREFIX)
    update(id, "status = 'done'")
    expect(() => update(id, "status = 'planned'")).toThrow(ROLE_REFUSAL_PREFIX)

    // A new card with the id of a deleted one does not inherit it.
    except('again', 'a2')
    insert({ ...GOOD, id: 'again', assignee: 'agent-b' })
    deleteKanbanCard('again')
    expect(() => insert({ ...GOOD, id: 'again', assignee: 'agent-b' })).toThrow(ROLE_REFUSAL_PREFIX)
  })

  it('the triggers stand after a second start too, and the column reaches an older database', () => {
    const db = getDb()
    for (const name of ROLE_TRIGGER_NAMES) db.exec(`DROP TRIGGER ${name}`)
    db.exec('DROP TRIGGER kanban_cards_fields_bump_updated_at; DROP TRIGGER kanban_cards_version_bump; ALTER TABLE kanban_cards DROP COLUMN work_kind')
    expect(ensureKanbanRoleSchema(db)).toBe(true)
    expect(ensureKanbanRoleSchema(db)).toBe(true)
    const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'kanban_cards_role_%'").all() as { name: string }[]).map((r) => r.name)
    expect(names.sort()).toEqual([...ROLE_TRIGGER_NAMES].sort())
    load()
    expect(() => insert({ assignee: 'agent-a' })).toThrow(ROLE_REFUSAL_PREFIX)
  })
})

describe("the owner's file", () => {
  it('an agent the file leaves out may take nothing; every name of the main agent is the same agent', () => {
    const table = parseRoleTable(JSON.stringify({ ...FILE, ugynokok: { Boss: { munka: { 'kód': ['*'] } } } }), ['agent-a'], ['main-id', 'Boss'])
    expect(table.rows).toEqual([['main-id', 'kód', '*'], ['boss', 'kód', '*'], ['agent-a', '', 'unlisted']])
    expect(parseRoleTable(JSON.stringify({ ...FILE, ugynokok: {} }), ['agent-a'], ['main-id']).rows).toEqual([])
  })

  it.each<[string, unknown, RegExp]>([
    ['a list instead of an object', [], /not a JSON object/],
    ['an unknown mode', { ...FILE, mod: 'stop' }, /^mod:/],
    ['a mode of the prototype', { ...FILE, mod: 'constructor' }, /^mod:/],
    ['the older shape', { ...FILE, ugynokok: { 'agent-a': { munkafajtak: ['kód'], projektek: ['*'] } } }, /unknown key munkafajtak, projektek/],
    ['no munka', { ...FILE, ugynokok: { 'agent-a': {} } }, /munka must give/],
    ['an unknown kind', { ...FILE, ugynokok: { 'agent-a': { munka: { rajz: ['*'] } } } }, /not in munkafajtak/],
    ['an unknown project', { ...FILE, ugynokok: { 'agent-a': { munka: { 'kód': ['projekt-három'] } } } }, /not in projektek/],
    ['a kind without projects', { ...FILE, ugynokok: { 'agent-a': { munka: { 'kód': [] } } } }, /a list of projects/],
    ['one agent twice', { ...FILE, ugynokok: { 'agent-a': { munka: {} }, 'Agent-A': { munka: {} } } }, /listed twice/],
  ])('%s is an error that says what is wrong', (_name, file, error) => {
    expect(() => parseRoleTable(JSON.stringify(file), AGENTS)).toThrow(error)
  })

  describe('loading', () => {
    let dir: string
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'role-file-')) })
    afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

    it('a missing or wrong file keeps the table loaded before, and says so; a new agent still may take nothing', () => {
      const file = join(dir, 'roles.json')
      expect(loadRoleFile(getDb(), file, AGENTS)).toBe(false)
      expect(roleFileProblem()).toBeNull()
      insert({ assignee: 'agent-a' })

      writeFileSync(file, '{ "mod": ')
      expect(loadRoleFile(getDb(), file, AGENTS)).toBe(false)
      expect(roleFileProblem()).toMatch(/the rule is switched off/)
      insert({ assignee: 'agent-a' })

      writeFileSync(file, JSON.stringify(FILE))
      expect(loadRoleFile(getDb(), file, AGENTS)).toBe(true)
      expect(roleFileProblem()).toBeNull()
      expect(() => insert({ assignee: 'agent-a' })).toThrow(ROLE_REFUSAL_PREFIX)

      writeFileSync(file, '{ "mod": ')
      expect(loadRoleFile(getDb(), file, [...AGENTS, 'agent-newer'])).toBe(false)
      expect(roleFileProblem()).toMatch(/stays in force/)
      expect(() => insert({ assignee: 'agent-a' })).toThrow(ROLE_REFUSAL_PREFIX)
      expect(() => insert({ ...GOOD, assignee: 'agent-newer' })).toThrow(/nincs sora/)

      rmSync(file)
      expect(loadRoleFile(getDb(), file, AGENTS)).toBe(false)
      expect(roleFileProblem()).toMatch(/missing/)
      insert(GOOD)
    })
  })

  it('a new agent gets no row while the rule is off', () => {
    addUnlistedAgents(getDb(), ['agent-newer'])
    insert({ assignee: 'agent-newer' })
  })
})

describe('the writers', () => {
  it('a refusal names who may take the card, or which kinds there are', () => {
    load()
    const refusal = (card: Card): KanbanRoleError => {
      try { createKanbanCard({ id: 'x', title: 'T', ...card } as Parameters<typeof createKanbanCard>[0]) } catch (err) { return err as KanbanRoleError }
      throw new Error('not refused')
    }
    const other = refusal({ ...GOOD, assignee: 'agent-b' })
    expect(other).toBeInstanceOf(KanbanRoleError)
    expect(other.allowed).toEqual(['agent-a'])
    expect(other.message).toMatch(/megkaphatja: agent-a\.$/)
    expect(refusal({ assignee: 'agent-a' }).message).toMatch(/Munkafajták: kód, szöveg, átnézés\.$/)
    expect(getKanbanCard('x')).toBeUndefined()
    expect(rolesAllowedFor(getDb(), 'átnézés', null)).toEqual(['agent-a'])
  })

  it('a card may get its kind and project with the move that starts it; the kind is in its history', () => {
    const id = insert({ assignee: 'agent-a' })
    load()
    expect(() => moveKanbanCard(id, 'in_progress', 0, 'who')).toThrow(KanbanRoleError)
    expect(getKanbanCard(id)?.status).toBe('planned')
    expect(moveKanbanCard(id, 'in_progress', 0, 'who', { work_kind: 'kód', project: 'projekt-egy' })).toBe(true)
    expect(getKanbanCard(id)).toMatchObject({ status: 'in_progress', work_kind: 'kód', project: 'projekt-egy' })
    expect(getKanbanCardFieldEvents(id)).toMatchObject([{ field: 'work_kind', old_value: null, new_value: 'kód', actor: 'who' }])
  })

  it('an archived card comes back only where its owner may have it', () => {
    const id = insert({ assignee: 'agent-a' })
    update(id, 'archived_at = 5')
    load()
    expect(() => unarchiveKanbanCard(id)).toThrow(KanbanRoleError)
    expect(getKanbanCard(id)?.archived_at).toBe(5)
  })

  it('a card the machine files goes in without its owner, and says who it was for', () => {
    load()
    createKanbanCardOrOwnerless({ id: 'm1', title: 'T', assignee: 'agent-b', work_kind: 'kód', project: 'projekt-egy' })
    expect(getKanbanCard('m1')).toMatchObject({ assignee: null, work_kind: 'kód', project: 'projekt-egy' })
    expect(getKanbanComments('m1').map((c) => c.content)).toEqual([expect.stringMatching(/Az eredeti felelős: agent-b\. \[SZEREP-KAPU\].*megkaphatja: agent-a/)])
    createKanbanCardOrOwnerless({ id: 'm2', title: 'T', ...GOOD })
    expect(getKanbanCard('m2')?.assignee).toBe('agent-a')
    expect(getKanbanComments('m2')).toEqual([])
    // Any other failure is still a failure, also one that would let the card through without its owner.
    getDb().exec("CREATE TRIGGER other BEFORE INSERT ON kanban_cards WHEN NEW.assignee IS NOT NULL BEGIN SELECT RAISE(ABORT, 'something else'); END")
    expect(() => createKanbanCardOrOwnerless({ id: 'm3', title: 'T', ...GOOD })).toThrow(/something else/)
    expect(getKanbanCard('m3')).toBeUndefined()
  })

  it('a change of the kind alone moves updated_at and the version', () => {
    vi.useFakeTimers({ now: 0 })
    try {
      const id = insert({ assignee: null })
      const before = getKanbanCard(id)!
      update(id, "work_kind = 'kód'")
      const after = getKanbanCard(id)!
      expect(after.updated_at).toBeGreaterThan(before.updated_at)
      expect(after.version).toBe((before.version ?? 0) + 1)
    } finally { vi.useRealTimers() }
  })
})
