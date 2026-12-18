// ALERTINBOX1128: with ALERT_ROUTE=main-agent an alert about the main agent's OWN session must stay with the owner
// (ownerDirect), or it would land in the inbox of the session it is about. Three call sites, each run for real up to
// the alert it raises (what reaches the inbox for an ownerDirect alert is measured in alert-route-main-agent.test.ts):
//   - channel-intake-monitor: "the intake is dead" for the main agent (a sub-agent's follows the route);
//   - channel-drop-guard: the start-up "the allowlist leaves the primary channel plugin out" alert;
//   - main-model: the model runner's own messages about the main session's model switch.
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const h = vi.hoisted(() => ({
  agentsRoot: '',
  ownerAction: [] as Array<{ key: string; text: string; opts: { cooldownMs?: number; ownerDirect?: boolean } }>,
  notify: [] as Array<{ text: string; meta: unknown }>,
}))

// The owner-action alert is recorded, never sent.
vi.mock('../web/routine-alert.js', async (orig) => {
  const actual = await orig<typeof import('../web/routine-alert.js')>()
  return {
    ...actual,
    sendOwnerActionAlert: (key: string, text: string, opts: { cooldownMs?: number; ownerDirect?: boolean } = {}) => {
      h.ownerAction.push({ key, text, opts })
      return true
    },
  }
})
vi.mock('../notify.js', async (orig) => {
  const actual = await orig<typeof import('../notify.js')>()
  return { ...actual, notifyChannel: vi.fn(async (text: string, meta?: unknown) => { h.notify.push({ text, meta }); return true }) }
})
// A sub-agent's directory is a scratch one.
vi.mock('../web/agent-config.js', async (orig) => {
  const actual = await orig<typeof import('../web/agent-config.js')>()
  return { ...actual, agentDir: (name: string) => join(h.agentsRoot, name) }
})

import { MAIN_AGENT_ID } from '../config.js'
import { checkAgentIntake, resetIntakeObservations, INTAKE_ALERT_COOLDOWN_MS } from '../web/channel-intake-monitor.js'
import { warnIfPrimaryNotAllowlisted, ALLOWLIST_ALERT_COOLDOWN_MS } from '../web/channel-drop-guard.js'
import { liveModelDeps } from '../web/main-model.js'

const root = mkdtempSync(join(tmpdir(), 'alert-route-sites-'))
h.agentsRoot = join(root, 'agents')
const saved = { state: process.env.TELEGRAM_STATE_DIR, home: process.env.HOME }

beforeEach(() => {
  h.ownerAction.length = 0
  h.notify.length = 0
  resetIntakeObservations()
})
afterEach(() => {
  vi.unstubAllGlobals()
  if (saved.state === undefined) delete process.env.TELEGRAM_STATE_DIR
  else process.env.TELEGRAM_STATE_DIR = saved.state
  process.env.HOME = saved.home
})
afterAll(() => { rmSync(root, { recursive: true, force: true }) })

describe('channel-intake-monitor: the intake is dead', () => {
  // A made-up token in a scratch state dir, and a Bot API that rejects it: the "token-invalid" verdict alerts at once.
  const deadIntake = (stateDir: string) => {
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(stateDir, '.env'), 'TELEGRAM_BOT_TOKEN=1234567:made-up-for-this-test\n')
    process.env.HOME = join(root, 'home')
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: false, error_code: 401, description: 'Unauthorized' }), { status: 401 })))
  }

  it('the MAIN agent: the owner-action alert is ownerDirect (the owner\'s messages do not reach the main agent)', async () => {
    const stateDir = join(root, 'main-state')
    process.env.TELEGRAM_STATE_DIR = stateDir
    deadIntake(stateDir)
    await checkAgentIntake(MAIN_AGENT_ID, root)
    expect(h.ownerAction).toHaveLength(1)
    expect(h.ownerAction[0].key).toBe(`channel-intake:${MAIN_AGENT_ID}:token-invalid`)
    expect(h.ownerAction[0].opts).toEqual({ cooldownMs: INTAKE_ALERT_COOLDOWN_MS, ownerDirect: true })
  })

  it('a sub-agent: not ownerDirect, it follows ALERT_ROUTE', async () => {
    delete process.env.TELEGRAM_STATE_DIR
    deadIntake(join(h.agentsRoot, 'zara', '.claude', 'channels', 'telegram'))
    await checkAgentIntake('zara', root)
    expect(h.ownerAction).toHaveLength(1)
    expect(h.ownerAction[0].key).toBe('channel-intake:zara:token-invalid')
    expect(h.ownerAction[0].opts).toEqual({ cooldownMs: INTAKE_ALERT_COOLDOWN_MS, ownerDirect: false })
  })
})

describe('channel-drop-guard: the start-up allowlist warning', () => {
  it('the default alert is ownerDirect: the session about to start will be deaf to the owner', () => {
    const plugin = 'telegram@claude-plugins-official'
    expect(warnIfPrimaryNotAllowlisted(plugin, 'test', { leavesOut: () => true, file: join(root, 'managed-settings.json') })).toBe(true)
    expect(h.ownerAction).toHaveLength(1)
    expect(h.ownerAction[0].key).toBe(`channel-allowlist:${plugin}`)
    expect(h.ownerAction[0].opts).toEqual({ cooldownMs: ALLOWLIST_ALERT_COOLDOWN_MS, ownerDirect: true })
  })
})

// The three routine reports of channel-monitor.ts about the main session being restarted. 'main-session-recreate' is
// also measured through the real createMainChannelsSession (hard-restart-async.test.ts); the other two sit inside
// timers of the monitor loop with no seam, so for them this is the source: the call is made with ownerDirect.
describe('channel-monitor: the main session restart reports (source)', () => {
  const src = readFileSync(new URL('../web/channel-monitor.ts', import.meta.url), 'utf-8')
  it.each(['main-session-recreate', 'post-resume-fresh-respawn', 'keepalive-respawn'])('%s is sent ownerDirect, at its one call site', (key) => {
    const calls: string[] = src.match(new RegExp(`sendRoutineAlert\\('${key}', \`[^\`\\n]*\`[^\\n]*\\)`, 'g')) ?? []
    expect(calls).toHaveLength(1)
    expect(calls[0].endsWith('`, { ownerDirect: true })')).toBe(true)
  })
})

describe('main-model: the model runner\'s own messages', () => {
  it('liveModelDeps.notify sends ownerDirect: the main agent\'s inbox is delivered into the pane the runner types into', async () => {
    await liveModelDeps.notify('a model switch message')
    expect(h.notify).toEqual([{ text: 'a model switch message', meta: { kind: 'main-model', ownerDirect: true } }])
  })
})
