// PLANSWITCHAPPR1229: an agent that could not run on the asked plan is refused before the owner is asked, and again before
// it is touched. Measured on real agent files, plans file and engine store under a temp root; the rotation itself is a
// recorder, so nothing is ever launched here.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { RotateInput } from '../claude-plan-group-executor.js'

vi.mock('../config.js', async (orig) => {
  const fs = await import('node:fs'); const os = await import('node:os'); const p = await import('node:path')
  const root = fs.mkdtempSync(p.join(os.tmpdir(), 'plan-switch-blocker-'))
  return { ...(await orig<typeof import('../config.js')>()), PROJECT_ROOT: root, STORE_DIR: p.join(root, 'store') }
})
vi.mock('../settings-store.js', async (orig) => {
  const o = await orig<typeof import('../settings-store.js')>()
  return { ...o, getEffectiveSettingValue: (k: string) => (k === 'PLAN_SWITCH_VIA_APPROVAL' ? 'on' : o.getEffectiveSettingValue(k)) }
})

const { MAIN_AGENT_ID, PROJECT_ROOT } = await import('../config.js')
const db = await import('../db.js')
const { filePlanSwitch, consumePlanSwitch, planSwitchDeps, planSwitchOutcome } = await import('../web/plan-switch-approval.js')

const agentConfig = (config: object): void => {
  mkdirSync(join(PROJECT_ROOT, 'agents/worker-a'), { recursive: true })
  writeFileSync(join(PROJECT_ROOT, 'agents/worker-a/agent-config.json'), JSON.stringify({ model: 'claude-opus-5', ...config }))
}
const engineStore = (value: unknown): void => writeFileSync(join(PROJECT_ROOT, 'store/agent-engine-boundary.json'), JSON.stringify(value))
const file = () => filePlanSwitch({ switches: [{ agent: 'worker-a', plan: 'plan-b' }], reason: 'r' }, MAIN_AGENT_ID, 'en')

let rotated: RotateInput[] = []
beforeEach(() => {
  db.initDatabase(':memory:')
  rmSync(join(PROJECT_ROOT, 'agents'), { recursive: true, force: true })
  rmSync(join(PROJECT_ROOT, 'store'), { recursive: true, force: true })
  mkdirSync(join(PROJECT_ROOT, 'store'), { recursive: true })
  mkdirSync(join(PROJECT_ROOT, 'login-b'), { recursive: true })
  writeFileSync(join(PROJECT_ROOT, 'store/claude-plans.json'), JSON.stringify([{ id: 'plan-b', label: 'Plan B', configDir: join(PROJECT_ROOT, 'login-b'), planType: 'personal', channelsAllowed: true }]))
  rotated = []
  planSwitchDeps.rotate = async (input) => { rotated.push(input); return { status: 200, payload: { ok: true } } }
  planSwitchDeps.runState = (() => 'running') as typeof planSwitchDeps.runState
  planSwitchDeps.desired = () => true
  planSwitchDeps.paneIdle = async () => true
  planSwitchDeps.sleep = async () => {}
})

describe('a config-dir plan', () => {
  it('control: a local Claude agent is accepted', () => {
    agentConfig({})
    expect(file().status).toBe(201)
  })

  const refused: Array<[string, () => void, RegExp]> = [
    ['its own token file: the launcher would not start it', () => agentConfig({ oauthTokenFile: join(PROJECT_ROOT, 'own-token') }), /oauthTokenFile.*explicit-config-dir/],
    ['a token file setting that is no path', () => agentConfig({ oauthTokenFile: 5 }), /oauthTokenFile.*not-a-string/],
    ['a remote agent', () => agentConfig({ remoteHost: 'user@laptop', remoteWorkdir: '/home/user/worker-a' }), /another host/],
    ['an API key agent', () => agentConfig({ authMode: 'api' }), /API key/],
    ['a custom provider', () => agentConfig({ customProvider: 'some-router' }), /custom provider/],
    ['a model that is not Claude', () => agentConfig({ model: 'qwen3:8b' }), /not a Claude model/],
    ['a Codex agent', () => { agentConfig({}); engineStore({ agents: { 'worker-a': { engine: 'codex', codexConfigDir: join(PROJECT_ROOT, 'codex-home'), origin: 'api' } } }) }, /Codex/],
    ['an engine that waits for the owner', () => agentConfig({ engine: 'codex' }), /waits for the owner/],
    ['a plan whose config directory does not exist', () => { agentConfig({}); rmSync(join(PROJECT_ROOT, 'login-b'), { recursive: true }) }, /config directory does not exist/],
    ['an unreadable engine store', () => { agentConfig({}); engineStore([]) }, /engine setting cannot be read/],
  ]
  it.each(refused)('refused at the filing, nothing stored: %s', (_n, setUp, reason) => {
    setUp()
    const r = file()
    expect([r.status, r.body.error]).toEqual([409, expect.stringMatching(reason)])
    expect(db.listApprovals({ category: 'plan_switch' })).toEqual([])
  })

  async function approveAfter(change: () => void): Promise<string> {
    agentConfig({})
    const id = file().body.approvalId as string
    change()
    db.getDb().prepare("UPDATE approvals SET status = 'approved', resolved_at = ? WHERE id = ?").run(Math.floor(Date.now() / 1000), id)
    await consumePlanSwitch(db.getApproval(id)!)
    return id
  }

  it('control: unchanged until the approval, it is switched', async () => {
    expect(planSwitchOutcome(await approveAfter(() => {}))).toBe('applied')
    expect(rotated).toHaveLength(1)
  })

  it('it got its own token file between the filing and the approval: refused, never stopped', async () => {
    const id = await approveAfter(() => agentConfig({ oauthTokenFile: join(PROJECT_ROOT, 'own-token') }))
    expect([planSwitchOutcome(id), rotated]).toEqual(['refused:agent_cannot_use_plan:worker-a', []])
  })

  it('it got its own token file while it was waited for: not touched', async () => {
    let looks = 0
    planSwitchDeps.paneIdle = async () => ++looks > 1
    planSwitchDeps.sleep = async () => agentConfig({ oauthTokenFile: join(PROJECT_ROOT, 'own-token') })
    const id = await approveAfter(() => {})
    expect([planSwitchOutcome(id), rotated]).toEqual(['failed', []])
  })
})
