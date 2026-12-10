// ownerQuestionHolds: the drain-aware "does the owner's open question hold this
// agent back" rule, shared by the /clear gate and the context-guard's daily
// tier. Tested end to end on an in-memory ledger and a temp drain statefile.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initDatabase, getDb, hasOpenInboundQuestion, openInboundQuestionMessageId, GROUP_CHAT_SQL } from '../db.js'
import { ownerQuestionHolds } from '../web/open-question.js'
import { registerCommand, clearCommandsForTest } from '../web/commands.js'

const AGENT = 'agent-a'
let store: string
let clock = 1_000_000

function logIn(mid: string, text: string, chatId = '42'): void {
  getDb().prepare(
    `INSERT INTO conversation_log (agent_id, chat_id, direction, message_id, text, ts, created_at) VALUES (?, ?, 'in', ?, ?, '', ?)`,
  ).run(AGENT, chatId, mid, text, ++clock)
}

function logOut(chatId: string, text: string): void {
  getDb().prepare(
    `INSERT INTO conversation_log (agent_id, chat_id, direction, message_id, text, ts, created_at) VALUES (?, ?, 'out', NULL, ?, '', ?)`,
  ).run(AGENT, chatId, text, ++clock)
}

const GROUP = '-1001654782309'

beforeEach(() => {
  initDatabase(':memory:')
  clearCommandsForTest()
  registerCommand({ name: 'new', kind: 'write', description: 'új', run: async () => {} })
  store = mkdtempSync(join(tmpdir(), 'owner-q-'))
})

afterEach(() => { rmSync(store, { recursive: true, force: true }) })

describe('ownerQuestionHolds', () => {
  it('nothing in the ledger: does not hold', () => {
    expect(ownerQuestionHolds(AGENT, store)).toBe(false)
  })

  it('an open question holds until the drain has surfaced exactly that message', () => {
    logIn('8246', 'mikor lesz kész?')
    expect(ownerQuestionHolds(AGENT, store)).toBe(true)
    writeFileSync(join(store, `.ledger-drain-${AGENT}`), '8240\n')
    expect(ownerQuestionHolds(AGENT, store)).toBe(true)
    writeFileSync(join(store, `.ledger-drain-${AGENT}`), '8246\n')
    expect(ownerQuestionHolds(AGENT, store)).toBe(false)
  })

  it('a registry command as the newest inbound does not hold', () => {
    logIn('9001', '/new')
    expect(ownerQuestionHolds(AGENT, store)).toBe(false)
  })

  it('reads the statefile of this agent only', () => {
    logIn('8246', 'kérdés')
    writeFileSync(join(store, '.ledger-drain-agent-b'), '8246\n')
    expect(ownerQuestionHolds(AGENT, store)).toBe(true)
  })
})

// FORCEDREPLY1209: a Telegram group message (negative chat_id) owes no reply and the drain never surfaces it, so it is
// not the open question: counting it would hold the gate shut until a reply nobody owes. It must not hide an earlier
// private question either (the order Dani measured on the hooks: private question, then a group message).
describe('open question with Telegram group messages', () => {
  it('a group message alone does not hold, and is not open; the same message in a private chat does', () => {
    logIn('7001', 'csak rögzítendő', GROUP)
    expect(ownerQuestionHolds(AGENT, store)).toBe(false)
    expect(hasOpenInboundQuestion(AGENT)).toBe(false)
    expect(openInboundQuestionMessageId(AGENT)).toBeNull()
    logIn('7002', 'privát kérdés')
    expect(ownerQuestionHolds(AGENT, store)).toBe(true)
    expect(hasOpenInboundQuestion(AGENT)).toBe(true)
  })

  it('a private question followed by group messages stays the open one, until the drain surfaced it', () => {
    logIn('7101', 'privát kérdés a gazdától')
    logIn('7102', 'csoport-üzenet utána', GROUP)
    logIn('7103', 'még egy csoport-üzenet', '-4123')
    expect(openInboundQuestionMessageId(AGENT)).toBe('7101')
    expect(hasOpenInboundQuestion(AGENT)).toBe(true)
    expect(ownerQuestionHolds(AGENT, store)).toBe(true)
    writeFileSync(join(store, `.ledger-drain-${AGENT}`), '7101\n')
    expect(ownerQuestionHolds(AGENT, store)).toBe(false)
  })

  it('a reply after the private question answers it, whatever group messages follow', () => {
    logIn('7201', 'privát kérdés')
    logOut('42', 'válasz')
    logIn('7202', 'csoport-üzenet', GROUP)
    expect(hasOpenInboundQuestion(AGENT)).toBe(false)
    expect(openInboundQuestionMessageId(AGENT)).toBeNull()
    expect(ownerQuestionHolds(AGENT, store)).toBe(false)
  })

  it('the SQL rule matches only negative integers, and is the same string as the hooks\' ledger_lib', () => {
    const q = getDb().prepare(`SELECT ${GROUP_CHAT_SQL} AS g FROM (SELECT ? AS chat_id)`)
    const cases: Array<[string, number]> = [
      ['-1001654782309', 1], ['-4123', 1], ['42', 0], ['8695313113', 0], ['', 0], ['-', 0],
      ['-12a', 0], ['-1-2', 0], ['--12', 0], [' -12', 0], ['C0123ABC', 0], ['D0123ABC', 0], ['gz1', 0],
    ]
    for (const [cid, want] of cases) expect([cid, (q.get(cid) as { g: number }).g]).toEqual([cid, want])
    const lib = readFileSync(join(process.cwd(), 'scripts/hooks/ledger_lib.py'), 'utf-8')
    expect(lib).toContain(`GROUP_CHAT_SQL = "${GROUP_CHAT_SQL}"`)
  })
})
