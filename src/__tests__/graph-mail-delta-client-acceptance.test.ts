import { it, expect, vi } from 'vitest'
import { fetchMailDeltaRound, type MailDeltaTransport } from '../graph-mail-delta-client.js'
const target = { mailbox: 'user', folder: 'inbox' }
const base = 'https://graph.microsoft.com/v1.0/users/user/mailFolders/inbox/messages/delta'
const page = (body: unknown) => ({ status: 200, body, bytes: Buffer.byteLength(JSON.stringify(body)) })
it('rejects a foreign cursor before making an authenticated transport call', async () => {
  const fetchPage = vi.fn<MailDeltaTransport>()
  await expect(fetchMailDeltaRound(target, 'https://other.invalid/private?$deltatoken=x', fetchPage)).rejects.toThrow('MAIL_DELTA_UNAVAILABLE')
  expect(fetchPage).not.toHaveBeenCalled()
})
it('drains validated pages and returns only identifiers and explicit entry kinds', async () => {
  const fetchPage = vi.fn<MailDeltaTransport>().mockResolvedValueOnce(page({ value: [{ id: 'm1', receivedDateTime: '2026-01-01T10:00:00Z' }], '@odata.nextLink': base+'?$skiptoken=two' })).mockResolvedValueOnce(page({ value: [{ id: 'm2', '@removed': { reason: 'deleted' } }], '@odata.deltaLink': base+'?$deltatoken=end' }))
  expect(await fetchMailDeltaRound(target, null, fetchPage)).toEqual({ entries: [{ id: 'm1', kind: 'candidate' }, { id: 'm2', kind: 'removed' }], deltaLink: base+'?$deltatoken=end' })
  expect(fetchPage).toHaveBeenCalledTimes(2)
  expect(fetchPage.mock.calls[0][1]).toMatchObject({ method: 'GET', redirect: 'error' })
  expect(fetchPage.mock.calls[1][0]).toBe('/users/user/mailFolders/inbox/messages/delta?$skiptoken=two')
})
