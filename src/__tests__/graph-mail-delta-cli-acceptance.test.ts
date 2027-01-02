import { it, expect, vi } from 'vitest'
vi.mock('../graph-mail-delta-state.js', () => ({ checkMailDelta: vi.fn().mockResolvedValue({ action: 'skip' }), ackMailDelta: vi.fn(), pendingMailDelta: vi.fn() }))
import { runGraphMailDeltaCli, type GraphMailDeltaServices } from '../graph-mail-delta-cli.js'
import { checkMailDelta } from '../graph-mail-delta-state.js'
const services = (): GraphMailDeltaServices => ({ loadCredentials: vi.fn().mockReturnValue({ tenantId: 'tenant', clientId: 'client', mailbox: 'user' }), graphFetch: vi.fn() })
it('rejects unknown arguments before reading any credential configuration', async () => {
  const deps = services()
  expect(await runGraphMailDeltaCli(['check', '--unknown', 'x'], deps)).toEqual({ code: 2, stdout: '', stderr: 'MAIL_DELTA_UNAVAILABLE' })
  expect(deps.loadCredentials).not.toHaveBeenCalled(); expect(deps.graphFetch).not.toHaveBeenCalled()
})
it('prints exact SKIP only for the durable coordinator skip decision', async () => {
  const deps = services()
  expect(await runGraphMailDeltaCli(['check', '--state-dir', '/tmp/synthetic-state'], deps)).toEqual({ code: 0, stdout: 'SKIP', stderr: '' })
  expect(checkMailDelta).toHaveBeenCalledWith(expect.objectContaining({ stateDir: '/tmp/synthetic-state', identity: { tenantId: 'tenant', clientId: 'client', mailbox: 'user', folder: 'inbox' }, limits: { timeoutMs: 5000 } }))
})
