import { it, expect, vi } from 'vitest'
import { fetchMailDeltaRound, type MailDeltaTarget, type MailDeltaTransport } from '../graph-mail-delta-client.js'
const transportFor = (target: MailDeltaTarget) => vi.fn<MailDeltaTransport>().mockImplementation(async () => {
  const body = { value: [], '@odata.deltaLink': `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(target.mailbox)}/mailFolders/${encodeURIComponent(target.folder)}/messages/delta?$deltatoken=end` }
  return { status: 200, body, bytes: Buffer.byteLength(JSON.stringify(body)) }
})
it('positive control: a configured ordinary collection reaches the transport once', async () => {
  const target = { mailbox: 'user', folder: 'inbox' }; const transport = transportFor(target)
  expect((await fetchMailDeltaRound(target, null, transport)).entries).toEqual([]); expect(transport).toHaveBeenCalledTimes(1)
})
it.each([{ mailbox: '.', folder: 'inbox' }, { mailbox: '..', folder: 'inbox' }, { mailbox: 'user', folder: '.' }, { mailbox: 'user', folder: '..' }])('refuses target dot segments before an authenticated request: %j', async target => {
  const transport = transportFor(target)
  const outcome = await fetchMailDeltaRound(target, null, transport).then(() => 'RESOLVED', error => error.message)
  expect({ outcome, calls: transport.mock.calls.length }).toEqual({ outcome: 'MAIL_DELTA_UNAVAILABLE', calls: 0 })
})
