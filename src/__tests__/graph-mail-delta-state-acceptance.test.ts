import { it, expect, vi } from 'vitest'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkMailDelta, ackMailDelta } from '../graph-mail-delta-state.js'
import type { MailDeltaTransport } from '../graph-mail-delta-client.js'
it('keeps the bootstrap pending across repeated checks until the exact acknowledgement', async () => {
  const stateDir = mkdtempSync(join(realpathSync(tmpdir()), 'mail-delta-accept-'))
  const identity = { tenantId: 'tenant', clientId: 'client', mailbox: 'user', folder: 'inbox' }
  const body = { value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/users/user/mailFolders/inbox/messages/delta?$deltatoken=end' }
  const transport = vi.fn<MailDeltaTransport>().mockResolvedValue({ status: 200, body, bytes: Buffer.byteLength(JSON.stringify(body)) })
  const options = { stateDir, identity, transport }
  try {
    const first = await checkMailDelta(options); expect(first).toMatchObject({ action: 'wake', kind: 'bootstrap', count: 0 })
    expect(await checkMailDelta(options)).toEqual(first); expect(transport).toHaveBeenCalledTimes(1)
    if (first.action !== 'wake') throw new Error('missing batch')
    await expect(ackMailDelta(options, '00000000-0000-4000-8000-000000000000')).rejects.toThrow('MAIL_DELTA_ACK_MISMATCH')
    await ackMailDelta(options, first.batchId); expect(await checkMailDelta(options)).toEqual({ action: 'skip' })
  } finally { rmSync(stateDir, { recursive: true, force: true }) }
})
