// TTSBIND1125 (a): a sub-agent's voice reply goes with the AGENT's own dashboard token when it has one (AGENT_TOKENS
// on, agents/<name>/.dashboard-token in place), so the server can tell who calls POST /api/voice/tts and the gate
// binds the agent to that caller. With the switch off, for the main agent, or before the agent's file exists, the
// shared store/.dashboard-token, as before. Never the token value (VOICETOKENLEAK1101).
// COMTEXHELPER1205: the directive now gives the helper's tts verb, and the helper picks the token the agent's start
// exported (helperTokenEnv: MARVEEN_TOKEN_FILE). So the binding is measured here as the agent runs it: the start's
// env piece, then the directive's command, against a local server that records the Authorization it got.
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

const REAL_ROOT = join(import.meta.dirname, '..', '..')
const state = vi.hoisted(() => ({ root: '', agentTokens: '0' }))

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  get PROJECT_ROOT() { return state.root },
  get STORE_DIR() { return join(state.root, 'store') },
}))
vi.mock('../web/agent-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/agent-config.js')>()),
  get AGENTS_BASE_DIR() { return join(state.root, 'agents') },
}))
vi.mock('../settings-store.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../settings-store.js')>()
  return { ...real, getEffectiveSettingValue: (key: string) => (key === 'AGENT_TOKENS' ? state.agentTokens : real.getEffectiveSettingValue(key)) }
})

const { buildTtsDirective, ttsTextFile } = await import('../web/voice-directive.js')
const { helperTokenEnv } = await import('../web/agent-tokens.js')
const { shellWord } = await import('../web/sanitize.js')
const { MAIN_AGENT_ID } = await import('../config.js')

// Probe values, not real tokens. Both pass the agent-token format check (>= 32 chars of [A-Za-z0-9_-]).
const SHARED = 'probeSharedTokenTTSBIND1125aaaaaaaaaaaaaaaa'
const OWN = 'probeAgentTokenTTSBIND1125bbbbbbbbbbbbbbbbb'
const AGENT = 'kodi'

let server: http.Server
let port = 0
let seen: { auth?: string; agent?: string }[] = []

beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      seen.push({ auth: req.headers.authorization, agent: req.headers['x-agent-id'] as string | undefined })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true,"message_id":1}')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  port = (server.address() as AddressInfo).port
})
afterAll(async () => { await new Promise<void>((r) => server.close(() => r())) })

// What reaches the server when the agent runs the directive in the session its start set up.
async function sentAuth(agent: string): Promise<string | undefined> {
  const d = buildTtsDirective({ chatId: '123', agentId: agent, voiceModel: 'm' }) as string
  expect(d).not.toBeNull()
  expect(d).not.toContain(OWN)
  expect(d).not.toContain(SHARED)
  expect(d).not.toContain('.dashboard-token')
  const cmd = /```bash\n([\s\S]*?)\n```/.exec(d)![1]
  mkdirSync(join(ttsTextFile(agent), '..'), { recursive: true })
  writeFileSync(ttsTextFile(agent), 'szia')
  seen = []
  const code = await new Promise<number | null>((resolve) => {
    const p = spawn('/bin/bash', ['-c', `${helperTokenEnv(agent, shellWord)}${cmd}`], {
      cwd: state.root, env: { PATH: process.env.PATH!, HOME: state.root, MARVEEN_API_BASE: `http://127.0.0.1:${port}` },
    })
    p.on('close', resolve)
  })
  expect(code).toBe(0)
  expect(seen).toHaveLength(1)
  expect(seen[0].agent).toBe(agent)
  return seen[0].auth
}

describe('the voice reply goes with the agent\'s own token when it has one', () => {
  beforeEach(() => {
    state.root = mkdtempSync(join(tmpdir(), 'ttsbind-a-'))
    mkdirSync(join(state.root, 'store'), { recursive: true })
    writeFileSync(join(state.root, 'store', '.dashboard-token'), `${SHARED}\n`)
    mkdirSync(join(state.root, 'agents', AGENT), { recursive: true })
    // The helper as installed: the install root's scripts/ (it finds the shared token from its own place).
    symlinkSync(join(REAL_ROOT, 'scripts'), join(state.root, 'scripts'))
    state.agentTokens = '0'
  })
  afterEach(() => rmSync(state.root, { recursive: true, force: true }))

  it('AGENT_TOKENS on and the agent has its own file: the agent\'s token, never a value in the directive', async () => {
    state.agentTokens = '1'
    writeFileSync(join(state.root, 'agents', AGENT, '.dashboard-token'), `${OWN}\n`, { mode: 0o600 })
    expect(await sentAuth(AGENT)).toBe(`Bearer ${OWN}`)
  })

  it('AGENT_TOKENS off: the shared token, even when the agent\'s own file exists', async () => {
    writeFileSync(join(state.root, 'agents', AGENT, '.dashboard-token'), `${OWN}\n`, { mode: 0o600 })
    expect(await sentAuth(AGENT)).toBe(`Bearer ${SHARED}`)
  })

  it('AGENT_TOKENS on but the agent has no file yet: the shared token (never a missing path)', async () => {
    state.agentTokens = '1'
    expect(await sentAuth(AGENT)).toBe(`Bearer ${SHARED}`)
  })

  it('the main agent keeps the shared token with AGENT_TOKENS on', async () => {
    state.agentTokens = '1'
    expect(await sentAuth(MAIN_AGENT_ID)).toBe(`Bearer ${SHARED}`)
  })
})
