import { describe, it, expect } from 'vitest'
import { openRouterAccountsFrom, DEFAULT_OPENROUTER_ACCOUNT } from '../web/openrouter-accounts.js'
import { resolveProviderEnv } from '../web/agent-process.js'
import { agentPutOwnerFields } from '../web/agent-put-fields.js'

const provider = (vaultKey: string, baseUrl = 'https://openrouter.ai/api') =>
  ({ id: vaultKey, label: `L ${vaultKey}`, baseUrl, authHeader: 'Bearer' as const, vaultKey })

describe('openrouter accounts', () => {
  it('lists the fleet key plus custom providers on openrouter.ai', () => {
    const ids = openRouterAccountsFrom([provider('openrouter-paid-key-2')]).map((a) => a.id)
    expect(ids).toEqual([DEFAULT_OPENROUTER_ACCOUNT, 'openrouter-paid-key-2'])
  })
  it('never offers another vault secret or another host', () => {
    const list = openRouterAccountsFrom([
      provider('CLAUDE_CODE_OAUTH_TOKEN'),
      provider('openrouter-x', 'https://openrouter.ai.example.com/api'),
    ])
    expect(list.map((a) => a.id)).toEqual([DEFAULT_OPENROUTER_ACCOUNT])
  })
  it('launches on the chosen account key, the fleet key when none is chosen', () => {
    const ref = (id: string) => `"ref:${id}"`
    expect(resolveProviderEnv('a/b', ref, null, null, 'openrouter-paid-key-2').exportsStr).toContain('ref:openrouter-paid-key-2')
    expect(resolveProviderEnv('a/b', ref).exportsStr).toContain('ref:openrouter-fleet-key')
  })
  it('refuses to start instead of billing another account', () => {
    expect(() => resolveProviderEnv('a/b', () => null, null, null, 'openrouter-paid-key-2')).toThrow(/not found/)
    expect(() => resolveProviderEnv('a/b', () => 'x', null, null, 'DEEPSEEK_API_KEY')).toThrow(/Invalid/)
  })
  it('the account is an owner-only field', () => {
    expect(agentPutOwnerFields({ openrouterAccount: 'openrouter-paid-key-2' })).toEqual(['openrouterAccount'])
  })
})
