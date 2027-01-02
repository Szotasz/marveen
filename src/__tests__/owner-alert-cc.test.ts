// OWNERCC1204 -- a second reader for the owner's ALERTS, and for nothing else.
//
// The case that asked for it: an install is handed over to a new owner, so the alert target is moved
// to them -- and the person who built the machine, the only one who can fix a stuck session or an
// expired token, stops receiving anything, because every resolver in owner-chat.ts answers with
// exactly ONE chat. Measured on the install in question (2026-12-04): resolveAlertDeliveryChat
// returns a single chatId, and alert-chat-format.ts refuses a group id outright (Samu 71847), so a
// shared group is not an answer either.
//
// These tests assert the three claims that make the key safe, not just the happy path:
//   1. unset means NOTHING changes (the compatibility property every resolver here is built on);
//   2. a bad entry is DROPPED, never fatal -- one mistyped id may not cost the others their copy;
//   3. it is a DELIVERY list: a group is refused, exactly as for OWNER_ALERT_CHAT_ID.
import { describe, expect, it } from 'vitest'
import { ownerAlertCcChatIds } from '../owner-chat.js'

const NEW_OWNER = '1268077055'
const HANDED_OVER_BY = '1987654321'
const GROUP = '-1001234567890'

/** The override reader stub: one stored value, as readOverrideValue would answer it. */
const stored = (v: unknown) => () => v

describe('ownerAlertCcChatIds', () => {
  it('is empty when the key is unset, so the alert path is unchanged', () => {
    // The property the whole design rests on: every install that has not set this behaves exactly as
    // it did before. '' and the "0" placeholder are both "not set" (alertChatValue).
    expect(ownerAlertCcChatIds('telegram', stored(''), 'telegram')).toEqual([])
    expect(ownerAlertCcChatIds('telegram', stored('0'), 'telegram')).toEqual([])
    expect(ownerAlertCcChatIds('telegram', stored(undefined), 'telegram')).toEqual([])
  })

  it('reads one id, and several in the order written', () => {
    expect(ownerAlertCcChatIds('telegram', stored(HANDED_OVER_BY), 'telegram')).toEqual([HANDED_OVER_BY])
    expect(ownerAlertCcChatIds('telegram', stored(`${HANDED_OVER_BY},${NEW_OWNER}`), 'telegram')).toEqual([HANDED_OVER_BY, NEW_OWNER])
  })

  it('tolerates spacing and trailing separators', () => {
    expect(ownerAlertCcChatIds('telegram', stored(` ${HANDED_OVER_BY} , ${NEW_OWNER} ,`), 'telegram')).toEqual([HANDED_OVER_BY, NEW_OWNER])
  })

  it('drops a duplicate so one chat is copied once', () => {
    expect(ownerAlertCcChatIds('telegram', stored(`${HANDED_OVER_BY},${HANDED_OVER_BY}`), 'telegram')).toEqual([HANDED_OVER_BY])
  })

  it('refuses a group id: the owner alerts and approval texts are not for a room', () => {
    // The same rule as OWNER_ALERT_CHAT_ID (alert-chat-format.ts): in a group every member reads them.
    expect(ownerAlertCcChatIds('telegram', stored(GROUP), 'telegram')).toEqual([])
  })

  it('DROPS only the bad entry: one mistyped id must not cost the others their copy', () => {
    // Fail-soft on purpose, and the opposite of the registry gate, which refuses the whole value when
    // it is SET. By the time this runs the value is already stored, so the choice is between some
    // copies and none -- and an alert nobody receives is the failure this key exists to prevent.
    expect(ownerAlertCcChatIds('telegram', stored(`${GROUP},${HANDED_OVER_BY}`), 'telegram')).toEqual([HANDED_OVER_BY])
    expect(ownerAlertCcChatIds('telegram', stored(`nem-szam,${HANDED_OVER_BY}`), 'telegram')).toEqual([HANDED_OVER_BY])
  })

  it('answers nothing for another provider than the install', () => {
    // A Telegram-only send on a Slack-bound install must not pick up a Telegram cc list, the same
    // guard readOwnerAlertChat carries.
    expect(ownerAlertCcChatIds('telegram', stored(HANDED_OVER_BY), 'slack')).toEqual([])
  })

  it('answers nothing on a gromzo install, which has no alert chat at all', () => {
    // GROMZONOPROVIDER1108: the owner is reached through the main agent there; there is no primary
    // alert chat, so there is no second one either.
    expect(ownerAlertCcChatIds('gromzo', stored(HANDED_OVER_BY), 'gromzo')).toEqual([])
  })

  it('survives a reader that throws instead of answering', () => {
    const boom = () => { throw new Error('unreadable overrides file') }
    expect(ownerAlertCcChatIds('telegram', boom, 'telegram')).toEqual([])
  })
})
