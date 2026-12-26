// scripts/kartya-es-ertesites.py under the role table: it writes the database itself, past the API, so it is run here
// against a database the server made, with the server's own triggers in it. Everything it says before the first write
// has to be what the write would say.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initDatabase, getDb, createKanbanCard, getKanbanCard, getKanbanCardFieldEvents, getKanbanComments } from '../db.js'
import { parseRoleTable, writeRoleTable } from '../kanban-roles.js'

const SCRIPT = join(process.cwd(), 'scripts', 'kartya-es-ertesites.py')
const AGENTS = ['agent-a', 'agent-b']
let root: string

function run(...args: string[]): { code: number | null; said: string } {
  const env = { PATH: process.env.PATH, HOME: root, TMPDIR: process.env.TMPDIR, KARTYA_DB: join(root, 'cards.db'), CLAUDECLAW_ROOT: root, KARTYA_API: 'http://127.0.0.1:9/api/messages' }
  const r = spawnSync('python3', ['-B', SCRIPT, ...args], { env: env as NodeJS.ProcessEnv, encoding: 'utf8', timeout: 30_000 })
  return { code: r.status, said: r.stdout + r.stderr }
}
const file = (name: string, text: string): string => { const p = join(root, name); writeFileSync(p, text); return p }
const load = (mod: string): void => writeRoleTable(getDb(), parseRoleTable(JSON.stringify({
  mod, munkafajtak: ['kód', 'szöveg'], projektek: ['projekt-egy'],
  ugynokok: { 'agent-a': { munka: { 'kód': ['projekt-egy'] } }, 'agent-b': { munka: { 'szöveg': ['*'] } } },
}), AGENTS))
const NEW = ['--id', 'NEW1', '--title', "NEW1: a customer's letter", '--author', 'agent-a', '--no-msg', '--assignee', 'agent-a']
const count = (table: string): number => (getDb().prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'role-script-'))
  for (const a of AGENTS) mkdirSync(join(root, 'agents', a), { recursive: true })
  initDatabase(join(root, 'cards.db'))
})
afterEach(() => {
  initDatabase(':memory:')
  rmSync(root, { recursive: true, force: true })
})

describe('the card script under the role table', () => {
  it('a new card gets its kind and project, and goes in without a word where they fit', () => {
    load('megállít')
    const args = [...NEW, '--project', 'projekt-egy', '--work-kind', 'kód']
    const dry = run(...args, '--dry-run')
    expect(dry.code, dry.said).toBe(0)
    expect(count('kanban_cards')).toBe(0)
    const live = run(...args)
    expect(live.code, live.said).toBe(0)
    expect(live.said).not.toMatch(/SZEREP/)
    expect(getKanbanCard('NEW1')).toMatchObject({ assignee: 'agent-a', project: 'projekt-egy', work_kind: 'kód' })
  })

  it('a refused new card writes nothing, names who may take it, and prints a command that files it without an owner', () => {
    load('megállít')
    const desc = file('desc text.txt', 'What the customer wrote.')
    const args = [...NEW, '--desc-file', desc, '--project', 'projekt-egy', '--work-kind', 'szöveg', '--priority', 'high']
    const refused = [run(...args, '--dry-run'), run(...args)]
    for (const r of refused) {
      expect(r.code).not.toBe(0)
      expect(r.said).toMatch(/\[SZEREP-KAPU\][^]*megkaphatja: agent-b\./)
    }
    expect(refused[0]!.said).toBe(refused[1]!.said)
    expect(count('kanban_cards') + count('kanban_comments')).toBe(0)

    // The command as it stands on the screen, through a shell.
    const command = refused[1]!.said.split('\n').find((l) => l.startsWith('  python3 '))!
    const shell = spawnSync('/bin/sh', ['-c', command], {
      env: { PATH: process.env.PATH, HOME: root, KARTYA_DB: join(root, 'cards.db'), CLAUDECLAW_ROOT: root, PYTHONDONTWRITEBYTECODE: '1' } as NodeJS.ProcessEnv, encoding: 'utf8', timeout: 30_000,
    })
    expect(shell.status, shell.stdout + shell.stderr).toBe(0)
    expect(getKanbanCard('NEW1')).toMatchObject({
      title: "NEW1: a customer's letter", description: 'What the customer wrote.', assignee: null, project: 'projekt-egy', work_kind: 'szöveg', priority: 'high',
    })
    expect(getKanbanComments('NEW1').map((c) => c.content)).toEqual([expect.stringMatching(/Az eredeti felelős: agent-a\./)])
  })

  it('without a kind the refusal lists the kinds', () => {
    load('megállít')
    expect(run(...NEW).said).toMatch(/nincs munkafajta[^]*Munkafajtak: kód, szöveg/)
  })

  it('a refused move leaves no comment behind; with the kind and the project it goes, and the kind is in the history', () => {
    createKanbanCard({ id: 'OLD1', title: 'OLD1: filed before', assignee: 'agent-a' })
    load('megállít')
    const move = ['--id', 'OLD1', '--status', 'in_progress', '--author', 'agent-a', '--comment-file', file('c.txt', 'Starting.')]
    for (const extra of [['--dry-run'], []]) {
      const r = run(...move, ...extra)
      expect(r.code).not.toBe(0)
      expect(r.said).toMatch(/\[SZEREP-KAPU\]/)
      expect(r.said).not.toMatch(/python3/)
    }
    expect(count('kanban_comments')).toBe(0)
    const r = run(...move, '--project', 'projekt-egy', '--work-kind', 'kód')
    expect(r.code, r.said).toBe(0)
    expect(getKanbanCard('OLD1')).toMatchObject({ status: 'in_progress', project: 'projekt-egy', work_kind: 'kód' })
    expect(getKanbanCardFieldEvents('OLD1')).toMatchObject([{ field: 'work_kind', old_value: null, new_value: 'kód', actor: 'agent-a' }])
    // A plain comment asks nothing.
    expect(run('--id', 'OLD1', '--author', 'agent-a', '--comment-file', file('d.txt', 'Going on.')).code).toBe(0)
  })

  it('in warning mode the card goes in, the script says it, and the list shows it', () => {
    load('figyelmeztet')
    const r = run(...NEW)
    expect(r.code, r.said).toBe(0)
    expect(r.said).toMatch(/FIGYELEM: \[SZEREP-FIGYELMEZTETÉS\]/)
    expect(getKanbanCard('NEW1')?.assignee).toBe('agent-a')
    const list = run('--szerep-figyelmeztetesek')
    expect(list.code, list.said).toBe(0)
    expect(list.said).toMatch(/NEW1 \| planned \| most: agent-a[^]*nincs munkafajta[^]*1 figyelmeztetes/)
  })

  it('an older database, without the column and the tables, works as before; the new switch is refused there', () => {
    const db = getDb()
    db.exec(`DROP TRIGGER kanban_cards_fields_bump_updated_at; DROP TRIGGER kanban_cards_version_bump;
      ${(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'kanban_cards_role_%'").all() as { name: string }[]).map((t) => `DROP TRIGGER ${t.name};`).join('')}
      DROP TABLE kanban_role_permissions; DROP TABLE kanban_role_rule_state; DROP TABLE kanban_role_exceptions; ALTER TABLE kanban_cards DROP COLUMN work_kind`)
    const kind = run(...NEW, '--work-kind', 'kód')
    expect(kind.code).not.toBe(0)
    expect(kind.said).toMatch(/nincs work_kind oszlop/)
    const r = run(...NEW, '--project', 'projekt-egy')
    expect(r.code, r.said).toBe(0)
    expect(db.prepare('SELECT project FROM kanban_cards').get()).toEqual({ project: 'projekt-egy' })
  })

  it('--nincs-felelos is for a new card, and there is nobody to notify', () => {
    const msg = file('m.txt', 'NEW1')
    expect(run('--id', 'NEW1', '--title', 'NEW1: x', '--author', 'agent-a', '--nincs-felelos', '--msg-file', msg).said).toMatch(/nincs kit ertesiteni/)
    expect(run('--id', 'NEW1', '--author', 'agent-a', '--nincs-felelos', '--comment-file', msg).said).toMatch(/csak UJ kartyanal/)
    const r = run('--id', 'NEW1', '--title', 'NEW1: x', '--author', 'agent-a', '--nincs-felelos')
    expect(r.code, r.said).toBe(0)
    expect(getKanbanCard('NEW1')?.assignee).toBeNull()
    expect(count('kanban_comments')).toBe(0)
  })
})
