import { it, expect, vi } from 'vitest'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runGraphMailDeltaCli, type GraphMailDeltaServices } from '../graph-mail-delta-cli.js'
it('keeps the real CLI/state/client bootstrap pending until explicit exact acknowledgement', async () => {
  const stateDir = mkdtempSync(join(realpathSync(tmpdir()), 'mail-delta-integration-'))
  const body = { value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/users/user/mailFolders/inbox/messages/delta?$deltatoken=end' }
  const graphFetch = vi.fn<GraphMailDeltaServices['graphFetch']>((_path, init) => init.consumeResponse(new Response(JSON.stringify(body)), init.signal))
  const services = { loadCredentials: () => ({ tenantId: 'tenant', clientId: 'client', mailbox: 'user' }), graphFetch }
  const args = ['--state-dir', stateDir]
  try {
    const first = await runGraphMailDeltaCli(['check', ...args], services)
    expect(first.code).toBe(0); expect(first.stdout).toContain('kind=bootstrap count=0')
    expect(await runGraphMailDeltaCli(['check', ...args], services)).toEqual(first); expect(graphFetch).toHaveBeenCalledTimes(1)
    expect((await runGraphMailDeltaCli(['ack', ...args, '--batch', '00000000-0000-4000-8000-000000000000'], services)).code).toBe(1)
    const batch = /batch=([0-9a-f-]{36})/.exec(first.stdout)?.[1]; expect(batch).toBeTruthy()
    expect((await runGraphMailDeltaCli(['ack', ...args, '--batch', batch!], services)).stdout).toBe('MAIL_DELTA_ACKNOWLEDGED')
    expect(await runGraphMailDeltaCli(['check', ...args], services)).toEqual({ code: 0, stdout: 'SKIP', stderr: '' }); expect(graphFetch).toHaveBeenCalledTimes(2)
  } finally { rmSync(stateDir, { recursive: true, force: true }) }
})
