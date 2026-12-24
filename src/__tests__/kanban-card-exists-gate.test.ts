// KANBANCARDEXISTS3211 (#3211): kanban_comments and kanban_card_events carry no
// foreign key to kanban_cards, so a write with a truncated or mistyped card_id
// was STORED, and the row belonged to no card. The lists agents read print the
// first 8 characters of the id, and on the reporting install 35 of 57 cards had
// a longer id, so the truncated form was wrong more often than right: the
// agent believed its comment was on the card; it was nowhere.
//
// The gate ABORTS rather than self-heals (against the habit of the title and
// timestamp gates): a comment on a card that does not exist is not data a
// repair could save -- storing it is exactly the failure being gated, because
// the writer keeps believing the write landed. These tests pin the three
// halves of the behavior: the abort itself, what it must NOT stop (a valid
// write, and the AFTER INSERT triggers that still fire on one), and what it
// must not let escape around it (an INSERT OR IGNORE).

import { describe, it, expect, beforeEach } from 'vitest'
import { initDatabase, getDb } from '../db.js'

beforeEach(() => {
  initDatabase(':memory:')
})

const NOW = Math.floor(Date.now() / 1000)
const CYR_E = String.fromCodePoint(0x0435) // looks like 'e'

function addCard(id: string): void {
  getDb().prepare(
    `INSERT INTO kanban_cards (id, title, status, priority, created_at, updated_at)
     VALUES (?, 'card', 'planned', 'normal', ?, ?)`
  ).run(id, NOW, NOW)
}

describe('kanban_comments_card_exists_gate / kanban_card_events_card_exists_gate', () => {
  it('rejects a comment whose card does not exist, with the cause in the message', () => {
    const db = getDb()
    expect(() => db.prepare(
      `INSERT INTO kanban_comments (card_id, author, content, created_at)
       VALUES ('truncated', 'agent', 'kesz', ?)`
    ).run(NOW)).toThrowError(/no kanban card with this id; the comment was not written/)
    expect(db.prepare('SELECT COUNT(1) AS n FROM kanban_comments').get()).toEqual({ n: 0 })
  })

  it('rejects an event whose card does not exist, with the cause in the message', () => {
    const db = getDb()
    expect(() => db.prepare(
      `INSERT INTO kanban_card_events (card_id, from_status, to_status, actor, created_at)
       VALUES ('truncated', 'planned', 'in_progress', 'agent', ?)`
    ).run(NOW)).toThrowError(/no kanban card with this id; the event was not written/)
    expect(db.prepare('SELECT COUNT(1) AS n FROM kanban_card_events').get()).toEqual({ n: 0 })
  })

  it('known positive: a comment and an event for a card that exists both land', () => {
    const db = getDb()
    addCard('real')
    db.prepare(`INSERT INTO kanban_comments (card_id, author, content, created_at) VALUES ('real', 'agent', 'note', ?)`).run(NOW)
    db.prepare(`INSERT INTO kanban_card_events (card_id, from_status, to_status, actor, created_at) VALUES ('real', 'planned', 'done', 'agent', ?)`).run(NOW)
    expect(db.prepare('SELECT COUNT(1) AS n FROM kanban_comments WHERE card_id = ?').get('real')).toEqual({ n: 1 })
    expect(db.prepare('SELECT COUNT(1) AS n FROM kanban_card_events WHERE card_id = ?').get('real')).toEqual({ n: 1 })
  })

  it('an INSERT OR IGNORE does not soften the gate: the abort wins', () => {
    // A raw writer's usual "make it not throw" reflex must not turn the abort
    // back into the silent orphan write the gate exists to stop -- and it
    // cannot: RAISE(ABORT) inside a trigger overrides the statement's OR
    // IGNORE (verified on better-sqlite3).
    const db = getDb()
    expect(() => db.prepare(
      `INSERT OR IGNORE INTO kanban_comments (card_id, author, content, created_at)
       VALUES ('nowhere', 'agent', 'note', ?)`
    ).run(NOW)).toThrowError(/no kanban card with this id/)
    expect(db.prepare('SELECT COUNT(1) AS n FROM kanban_comments').get()).toEqual({ n: 0 })
  })

  it('the abort precedes the AFTER INSERT triggers: a rejected write journals no homoglyph finding', () => {
    const db = getDb()
    // A comment that carries BOTH faults -- a missing card and a Cyrillic
    // look-alike -- must be aborted by the gate, not journaled by the homoglyph
    // trigger that follows it.
    expect(() => db.prepare(
      `INSERT INTO kanban_comments (card_id, author, content, created_at)
       VALUES ('nowhere', 'agent', 'a kartya mer${CYR_E}se kesz', ?)`
    ).run(NOW)).toThrowError(/no kanban card with this id/)
    expect(db.prepare('SELECT COUNT(1) AS n FROM homoglyph_findings').get()).toEqual({ n: 0 })
  })
})

// The review ask on #3211: the new BEFORE INSERT gates sit on the same tables
// as the existing ones (the timestamp-type gate and the after-insert homoglyph
// check on kanban_comments), so a valid row must still reach them unchanged.
describe('the existing triggers still fire on rows the gate lets through', () => {
  it('a valid comment with a datetime-shaped created_at is still normalised to an integer', () => {
    const db = getDb()
    addCard('c')
    db.prepare(
      `INSERT INTO kanban_comments (card_id, author, content, created_at)
       VALUES ('c', 'agent', 'raw sql comment', datetime('now'))`
    ).run()
    const row = db.prepare('SELECT typeof(created_at) t, created_at FROM kanban_comments').get() as { t: string; created_at: number }
    expect(row.t).toBe('integer')
    expect(Math.abs(row.created_at - NOW)).toBeLessThan(120)
  })

  it('a valid comment carrying a Cyrillic look-alike is still journaled by the homoglyph trigger', () => {
    const db = getDb()
    addCard('c')
    const info = db.prepare(
      `INSERT INTO kanban_comments (card_id, author, content, created_at)
       VALUES ('c', 'agent', ?, ?)`
    ).run(`a kartya mer${CYR_E}se kesz`, NOW)
    const findings = db.prepare(
      'SELECT src_table, src_id, sample FROM homoglyph_findings'
    ).all() as { src_table: string; src_id: string; sample: string }[]
    expect(findings).toEqual([
      { src_table: 'kanban_comments', src_id: String(info.lastInsertRowid), sample: `a kartya mer${CYR_E}se kesz` },
    ])
  })
})
