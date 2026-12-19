// ONETAP1202: the one-tap decision form, `/approve_<id eleje>` and
// `/reject_<id eleje>`.
//
// Why it exists: a tap on a linked command sends ONLY the token, so
// `/approvals 1 reject 9ab6` arrived as a bare `/approvals` and just re-listed
// (measured on the owner's phone, 2026-12-02 11:37). The pasteable line was
// typing work, not a tap.
//
// What these tests pin: the token decides exactly ONE request, found by its id
// prefix and never by list position; an ambiguous prefix decides NOTHING; an
// expired window decides nothing; and the receipt says what was decided.
import { describe, it, expect, beforeEach } from 'vitest'
import { initDatabase, createApproval, getApproval } from '../db.js'
import { approvalDecisionText } from '../web/builtin-commands.js'

beforeEach(() => {
  initDatabase(':memory:')
})

const nowSec = () => Math.floor(Date.now() / 1000)

describe('one-tap approval decision', () => {
  it('a unique id prefix decides that request, and the receipt names it', () => {
    createApproval({ id: '9ab65ca4-c145-43bf', agent_id: 'mike', category: 'email_send', action_description: 'Próbalevél', timeout_at: nowSec() + 1200 })

    const text = approvalDecisionText(['id:9ab65c', 'reject'])

    expect(text).toContain('ELUTASÍTVA')
    expect(text).toContain('email_send')
    expect(text).toContain('Próbalevél')
    expect(getApproval('9ab65ca4-c145-43bf')?.status).toBe('rejected')
  })

  it('approve writes the approved status, not merely a reply', () => {
    createApproval({ id: '77c1beef-0000', agent_id: 'mike', category: 'email_send', action_description: 'Ajánlat', timeout_at: nowSec() + 1200 })

    expect(approvalDecisionText(['id:77c1be', 'approve'])).toContain('JÓVÁHAGYVA')
    expect(getApproval('77c1beef-0000')?.status).toBe('approved')
  })

  // The dangerous case: two pending requests share the prefix. Guessing would
  // send the wrong letter, so nothing is decided and both are named.
  it('an ambiguous prefix decides nothing and names the candidates', () => {
    createApproval({ id: 'abcd1111-aaaa', agent_id: 'mike', category: 'email_send', action_description: 'Elso level', timeout_at: nowSec() + 1200 })
    createApproval({ id: 'abcd2222-bbbb', agent_id: 'mike', category: 'email_send', action_description: 'Masodik level', timeout_at: nowSec() + 1200 })

    const text = approvalDecisionText(['id:abcd', 'approve'])

    expect(text).toContain('2 várakozó kérésre is illik')
    expect(text).toContain('abcd1111')
    expect(text).toContain('abcd2222')
    expect(getApproval('abcd1111-aaaa')?.status).toBe('pending')
    expect(getApproval('abcd2222-bbbb')?.status).toBe('pending')
  })

  it('an expired window decides nothing', () => {
    createApproval({ id: 'eeee1234-dead', agent_id: 'mike', category: 'email_send', action_description: 'Regi keres', timeout_at: nowSec() - 60 })

    expect(approvalDecisionText(['id:eeee12', 'approve'])).toContain('ablaka lejárt')
    expect(getApproval('eeee1234-dead')?.status).toBe('pending')
  })

  it('an unknown prefix says so instead of deciding a neighbour', () => {
    createApproval({ id: 'f00d5678-beef', agent_id: 'mike', category: 'email_send', action_description: 'Egyetlen', timeout_at: nowSec() + 1200 })

    expect(approvalDecisionText(['id:999999', 'reject'])).toContain('Nincs 999999 kezdetű')
    expect(getApproval('f00d5678-beef')?.status).toBe('pending')
  })

  // The typed form keeps working: the owner at a keyboard may still use the
  // list index, and that path must not be broken by the token path.
  it('the typed index form still decides', () => {
    createApproval({ id: '12345678-aaaa', agent_id: 'mike', category: 'email_send', action_description: 'Gepelt', timeout_at: nowSec() + 1200 })

    expect(approvalDecisionText(['1', 'reject', '1234'])).toContain('ELUTASÍTVA')
    expect(getApproval('12345678-aaaa')?.status).toBe('rejected')
  })
})
