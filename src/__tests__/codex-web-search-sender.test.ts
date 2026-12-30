// CODEXWEBSEARCH1224 (owner decision 12-24): the messages of a Codex agent that searches the web reach the other agents
// as untrusted text, whatever the team says. The same agent with the switch off stays a trusted peer.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sandbox = mkdtempSync(join(tmpdir(), 'codex-web-search-'))
vi.mock('../config.js', async original => ({
  ...await original<typeof import('../config.js')>(),
  get PROJECT_ROOT() { return sandbox },
  get STORE_DIR() { return join(sandbox, 'store') },
}))
const { classifySenderId, wrapAgentMessageForDelivery } = await import('../web/agent-message-wrap.js')
const { agentDir } = await import('../web/agent-config.js')
const { codexWebSearchOn, engineBoundaryPath } = await import('../web/agent-engine-boundary.js')
const { MAIN_AGENT_ID } = await import('../config.js')
const { seedAgentConfig } = await import('./helpers/engine-boundary-seed.js')

const store = join(sandbox, 'store')
const team = { role: 'member', reportsTo: 'lead', delegatesTo: ['lead'], autoDelegation: false, trustFrom: ['lead'] }
const relay = { engine: 'codex', codexConfigDir: '/tmp/codex-home-x', codexSandbox: 'relay', codexIdentity: 'seat' }
const category = (from: string, to: string) => classifySenderId(from, to)?.category

afterAll(() => rmSync(sandbox, { recursive: true, force: true }))
beforeEach(() => {
  rmSync(store, { recursive: true, force: true })
  rmSync(join(sandbox, 'agents'), { recursive: true, force: true })
  seedAgentConfig(agentDir('searcher'), 'searcher', store, { ...relay, codexWebSearch: true, team })
  seedAgentConfig(agentDir('closed'), 'closed', store, { ...relay, team })
  seedAgentConfig(agentDir('lead'), 'lead', store, { team: { ...team, reportsTo: null, delegatesTo: ['searcher', 'closed'], trustFrom: ['searcher', 'closed'] } })
})

describe('the sender class of a searching Codex agent', () => {
  it('is untrusted for its lead and for the main agent, while the same agent without search stays trusted', () => {
    for (const to of ['lead', MAIN_AGENT_ID]) {
      expect([to, category('searcher', to)]).toEqual([to, 'untrusted'])
      expect([to, category('closed', to)]).toEqual([to, 'trusted-peer'])
    }
    const { wrapped } = wrapAgentMessageForDelivery('untrusted', 'searcher', 'searcher', 'report', 7)
    expect(wrapped).toContain('<untrusted source="agent:searcher">')
  })

  it('messages TO the searching agent keep their class', () => {
    expect(category('lead', 'searcher')).toBe('trusted-peer')
    expect(category(MAIN_AGENT_ID, 'searcher')).toBe('trusted-peer')
  })

  it('an unreadable store: an agent with a relay spool counts as searching, the others keep their class', () => {
    writeFileSync(engineBoundaryPath(store), '{ not json')
    mkdirSync(join(store, 'codex-relay', 'searcher'), { recursive: true })
    expect(codexWebSearchOn('searcher')).toBe(true)
    expect(category('searcher', 'lead')).toBe('untrusted')
    expect(category('lead', MAIN_AGENT_ID)).toBe('trusted-peer')
  })
})
