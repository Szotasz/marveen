// INSTALLER20-1229: the wizard's two remembered facts (a skipped channel, the ready-agents step), on a throwaway store
// where the Claude login, the running session, the channel and the pairing are all in place unless a case says otherwise.
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, existsSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

const H = vi.hoisted(() => ({ root: '' }))
vi.mock('../config.js', async (orig) => {
  const a = await orig<typeof import('../config.js')>()
  return { ...a, PROJECT_ROOT: H.root, STORE_DIR: `${H.root}/store`, CHANNEL_PROVIDER: 'telegram' as const }
})
vi.mock('node:os', async (orig) => {
  const a = await orig<typeof import('node:os')>()
  const homedir = () => `${H.root}/fakehome`
  return { ...a, homedir, default: { ...a, homedir } }
})

const tmpRoot = mkdtempSync(join(tmpdir(), 'onb-setup-state-'))
H.root = tmpRoot
mkdirSync(join(tmpRoot, 'fakehome'), { recursive: true })
mkdirSync(join(tmpRoot, 'store'), { recursive: true })
const binDir = join(tmpRoot, 'bin')
mkdirSync(binDir, { recursive: true })
writeFileSync(join(binDir, 'tmux'), '#!/bin/sh\nexit 1\n')
chmodSync(join(binDir, 'tmux'), 0o755)
const origPath = process.env.PATH
process.env.PATH = `${binDir}:${origPath ?? ''}`

const { initDatabase } = await import('../db.js')
const { tryHandleOnboarding } = await import('../web/routes/onboarding.js')
const { readSetupState } = await import('../web/onboarding-setup-state.js')
const FILE = join(tmpRoot, 'store', '.onboarding-setup.json')

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
beforeAll(() => {
  initDatabase(':memory:')
  Object.defineProperty(process, 'platform', { ...realPlatform, value: 'linux' })
})
beforeEach(() => { rmSync(FILE, { force: true }); rmSync(join(tmpRoot, '.env'), { force: true }) })
afterAll(() => {
  Object.defineProperty(process, 'platform', realPlatform)
  process.env.PATH = origPath
  rmSync(tmpRoot, { recursive: true, force: true })
})

const OWNER = { kind: 'session', user: 'owner' }
async function call(method: string, path: string, body?: unknown, auth: unknown = OWNER) {
  let status = 0
  let out = ''
  const raw = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
  const req = Object.assign(Readable.from(raw), { headers: {} })
  const res = { setHeader() {}, writeHead(s: number) { status = s }, end(b?: string) { out = b ?? '' } }
  const url = new URL(`http://localhost${path}`)
  const handled = await tryHandleOnboarding({ req, res, path: url.pathname, method, url, auth } as any)
  return { handled, status, json: out ? JSON.parse(out) : null }
}
const STATE = '/api/onboarding/setup-state'
const names = { agentName: 'Marvin', ownerName: 'Szabolcs' }

describe('POST /api/onboarding/setup-state', () => {
  it('a skipped channel is remembered (0600), shown in the status, and can be taken back', async () => {
    expect((await call('GET', '/api/onboarding/status')).json).toMatchObject({ channelSkipped: false, agentsStep: false })
    expect((await call('POST', STATE, { channelSkipped: true })).json).toMatchObject({ ok: true, channelSkipped: true })
    if (process.platform !== 'win32') expect(statSync(FILE).mode & 0o777).toBe(0o600)
    expect((await call('GET', '/api/onboarding/status')).json.channelSkipped).toBe(true)
    await call('POST', STATE, { channelSkipped: false })
    expect((await call('GET', '/api/onboarding/status')).json.channelSkipped).toBe(false)
  })

  it('a caller that is not the owner changes nothing', async () => {
    for (const auth of [undefined, { kind: 'token' }, { kind: 'device', scope: 'full', device: 'Bridge' }]) {
      const r = await call('POST', STATE, { channelSkipped: true }, auth ?? null)
      expect([r.status, r.json.code]).toEqual([403, 'owner_session_required'])
    }
    expect(existsSync(FILE)).toBe(false)
  })

  it.each(['', 'x', '[]', 'null', '{}', { channelSkipped: 'yes' }, { agents: 'pending' }, { agents: null }])('refused, nothing written: %j', async (body) => {
    const r = await call('POST', STATE, body)
    expect(r.status).toBe(400)
    expect(existsSync(FILE)).toBe(false)
  })

  it('a damaged file reads as neither fact', () => {
    writeFileSync(FILE, '{"agents":"pen')
    expect(readSetupState()).toEqual({ agents: null, channelSkipped: false })
  })
})

describe('the ready-agents step', () => {
  it('the first naming of a new install opens it; "done" closes it for good, a later naming does not reopen it', async () => {
    expect((await call('POST', '/api/onboarding/identity', names)).status).toBe(200)
    expect((await call('GET', '/api/onboarding/status')).json).toMatchObject({ identityConfirmed: true, agentsStep: true, needsOnboarding: true })
    await call('POST', STATE, { agents: 'done' })
    expect((await call('GET', '/api/onboarding/status')).json.agentsStep).toBe(false)
    writeFileSync(join(tmpRoot, '.env'), '')
    await call('POST', '/api/onboarding/identity', names)
    expect(readSetupState().agents).toBe('done')
  })

  it('an install that already had its names never gets it', async () => {
    writeFileSync(join(tmpRoot, '.env'), 'IDENTITY_CONFIRMED=1\nBOT_NAME=Marvin\nOWNER_NAME=Szabolcs\n')
    await call('POST', '/api/onboarding/identity', { ...names, agentName: 'Zed' })
    expect(readSetupState().agents).toBe(null)
    expect(readFileSync(join(tmpRoot, '.env'), 'utf8')).toContain('BOT_NAME=Zed')
  })
})

// The page: which step a status leads to, run out of the real web/app.js.
describe('onboardingCurrentStep', () => {
  const APP = readFileSync(join(__dirname, '..', '..', 'web', 'app.js'), 'utf-8')
  const src = APP.slice(APP.indexOf('function onboardingCurrentStep(s) {'), APP.indexOf('// Operator can dismiss the wizard'))
  const step = new Function(`${src}\nreturn onboardingCurrentStep`)() as (s: object) => number
  const ready = { identityConfirmed: true, claudeAuthPresent: true, agentsRunning: true, channelConfigured: true, paired: true }
  it.each([
    [{}, 0],
    [{ channelConfigured: false, paired: false }, 3],
    [{ paired: false }, 4],
    [{ agentsStep: true }, 5],
    [{ paired: false, agentsStep: true }, 4],
    [{ channelConfigured: false, paired: false, channelSkipped: true }, 0],
    [{ channelConfigured: false, paired: false, channelSkipped: true, agentsStep: true }, 5],
    [{ claudeAuthPresent: false, channelSkipped: true, agentsStep: true }, 2],
    [{ identityConfirmed: false, agentsStep: true }, 1],
  ])('%o -> %i', (change, want) => { expect(step({ ...ready, ...change })).toBe(want) })
})
