import { it, expect } from 'vitest'
import { validateMailDeltaCursor } from '../graph-mail-delta-client.js'
const target = { mailbox: 'user', folder: 'inbox' }
it('validates a stored cursor without transport or acknowledgement', () => {
  expect(() => validateMailDeltaCursor(target, 'https://graph.microsoft.com/v1.0/users/user/mailFolders/inbox/messages/delta?$deltatoken=end')).not.toThrow()
})
it('rejects a foreign stored cursor using the same fixed unavailable error', () => {
  expect(() => validateMailDeltaCursor(target, 'https://other.invalid/private?$deltatoken=end')).toThrow('MAIL_DELTA_UNAVAILABLE')
})
