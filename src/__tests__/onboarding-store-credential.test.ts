// ONBSETUPTOKEN1208: storeClaudeCredential is the part of POST /api/onboarding/claude-auth the wizard's login shares.
// Two of its outcomes had no test before the move (a mutant of each passed the suite): the first save on a fresh
// install restarts the running, unauthenticated channels session, and a failed .env write answers 500 with nothing
// stored. Both through the paste route, with a sandboxed install root (the harness of
// fleet-token-swap-restart-route.test.ts), the session and the restart stubbed, and the running-session leg of
// claudeAuthPresent kept off the host's tmux.
import { describe, it, expect, vi, afterAll, beforeEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

const H = vi.hoisted(() => ({ root: '', running: false, restarts: 0, noTmux: false, restartOk: true }))
vi.mock('../config.js', async (orig) => {
  const a = await orig<typeof import('../config.js')>()
  return { ...a, PROJECT_ROOT: H.root, STORE_DIR: `${H.root}/store-dir`, CHANNEL_PROVIDER: 'telegram' as const }
})
vi.mock('node:os', async (orig) => {
  const a = await orig<typeof import('node:os')>()
  const homedir = () => `${H.root}/fakehome`
  return { ...a, homedir, default: { ...a, homedir } }
})
vi.mock('../web/claude-credentials-guard.js', async (orig) => {
  const a = await orig<typeof import('../web/claude-credentials-guard.js')>()
  return { ...a, liveProbeAuth: async () => 'inconclusive' as const, stampTokenVerified: () => undefined }
})
vi.mock('../web/agent-process.js', async (orig) => {
  const a = await orig<typeof import('../web/agent-process.js')>()
  return { ...a, sessionExistsOnHost: () => H.running }
})
vi.mock('../platform.js', async (orig) => {
  const a = await orig<typeof import('../platform.js')>()
  return { ...a, resolveFromPath: (name: string) => { if (name === 'tmux' && H.noTmux) throw new Error('no tmux in this test'); return a.resolveFromPath(name) } }
})
vi.mock('../web/channel-monitor.js', async (orig) => {
  const a = await orig<typeof import('../web/channel-monitor.js')>()
  return { ...a, hardRestartMarveenChannels: async () => { H.restarts++; return H.restartOk ? { ok: true } : { ok: false, error: 'tmux session gone' } } }
})
vi.mock('../notify.js', async (orig) => {
  const a = await orig<typeof import('../notify.js')>()
  return { ...a, notifyOwner: async () => true }
})

const tmpRoot = mkdtempSync(join(tmpdir(), 'onb-store-cred-'))
H.root = tmpRoot
mkdirSync(join(tmpRoot, 'store-dir'), { recursive: true })
mkdirSync(join(tmpRoot, 'fakehome'), { recursive: true })
const FLEET = join(tmpRoot, 'store-dir', '.claude-oauth-token')
const ENV = join(tmpRoot, '.env')
const TOKEN = 'sk-ant-oat01-' + 'Tq8_-m'.repeat(16)

const { tryHandleOnboarding } = await import('../web/routes/onboarding.js')
// Every log call of the module, to show none carries the token (Dani 92114: a mutant that put it into the store's log
// line survived the suite).
const { logger } = await import('../logger.js')
const logged: unknown[] = []
for (const level of ['info', 'warn', 'error', 'debug'] as const) {
  vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => { logged.push(args) }) as never)
}
// An Error serializes to "{}", so its message and stack are written out (Dani 92197, M4: a token in an Error's
// message passed the plain JSON.stringify).
const loggedText = () => JSON.stringify(logged, (_k, v: unknown) => (v instanceof Error ? { message: v.message, stack: v.stack } : v))
// after the import: the module graph resolves tmux at load time; the running-session leg must not reach the host's
H.noTmux = true
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
Object.defineProperty(process, 'platform', { ...realPlatform, value: 'linux' })
afterAll(() => { Object.defineProperty(process, 'platform', realPlatform); rmSync(tmpRoot, { recursive: true, force: true }) })
beforeEach(() => {
  H.running = false
  H.restarts = 0
  H.restartOk = true
  logged.length = 0
  rmSync(ENV, { recursive: true, force: true })
  rmSync(FLEET, { force: true })
})

async function save(token: string): Promise<{ status: number; body: Record<string, unknown> }> {
  let status = 0
  let out = ''
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ token }))]), { headers: {} })
  const res = { setHeader() {}, writeHead(s: number) { status = s }, end(b?: string) { out = b ?? '' } }
  const url = new URL('http://localhost/api/onboarding/claude-auth')
  await tryHandleOnboarding({ req, res, path: url.pathname, method: 'POST', url, auth: { kind: 'session', user: 'owner' } } as never)
  return { status: status || 200, body: out ? JSON.parse(out) as Record<string, unknown> : {} }
}

describe('POST /api/onboarding/claude-auth through storeClaudeCredential', () => {
  it('the first token on a fresh install with the setup session running: stored, and the session restarted', async () => {
    writeFileSync(ENV, 'MAIN_AGENT_ID=marveen\n')
    H.running = true
    const r = await save(TOKEN)
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ ok: true, verified: false, restarted: true, fleetRestart: false })
    expect(H.restarts).toBe(1)
    expect(readFileSync(ENV, 'utf-8')).toContain(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}\n`)
    expect(readFileSync(FLEET, 'utf-8')).toBe(TOKEN)
    expect(JSON.stringify(r.body)).not.toContain(TOKEN)
    expect(logged.length).toBeGreaterThan(0)
    expect(loggedText()).not.toContain(TOKEN)
  })

  it('the same with no session running: stored, nothing restarted', async () => {
    writeFileSync(ENV, 'MAIN_AGENT_ID=marveen\n')
    const r = await save(TOKEN)
    expect(r.body).toEqual({ ok: true, verified: false, restarted: false, fleetRestart: false })
    expect(H.restarts).toBe(0)
  })

  it('the restart after the first save fails: stored, the error answered and logged, the token in neither', async () => {
    writeFileSync(ENV, 'MAIN_AGENT_ID=marveen\n')
    H.running = true
    H.restartOk = false
    const r = await save(TOKEN)
    expect(r.status).toBe(200)
    expect(r.body.restartError).toBe('tmux session gone')
    expect(H.restarts).toBe(1)
    expect(readFileSync(ENV, 'utf-8')).toContain(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}\n`)
    expect(loggedText()).toContain('channels restart after first auth FAILED')
    expect(JSON.stringify(r.body)).not.toContain(TOKEN)
    expect(loggedText()).not.toContain(TOKEN)
  })

  it('a .env that cannot be written: 500 write-failed, and the token is not in the fleet file either', async () => {
    mkdirSync(ENV)
    H.running = true
    const r = await save(TOKEN)
    expect(r.status).toBe(500)
    expect(r.body.reason).toBe('write-failed')
    expect(existsSync(FLEET)).toBe(false)
    expect(H.restarts).toBe(0)
    expect(JSON.stringify(r.body)).not.toContain(TOKEN)
    expect(loggedText()).not.toContain(TOKEN)
  })
})
