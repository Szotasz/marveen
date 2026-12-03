import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { execFile } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { resolvePreCheckPath } from '../web/schedule-runner.js'
import { PROJECT_ROOT } from '../config.js'
import { encodeClaudeProjectDir } from '../claude-project-dir.js'

// #2834: the idle-agent round fires every 5 minutes, but its preCheck lets a
// model turn through only when a sub-agent is idle (or not measurable), the
// cooldown has passed and the situation changed. These tests run the shipped
// wrapper against a stub dashboard and a throwaway install root, one row of
// the decision table each.

const ROOT = join(__dirname, '..', '..')
// An optional, disabled-by-default template like intel-collector: update.sh seeds it from seed-scheduled-tasks/.
const TASK_DIR = join(ROOT, 'seed-scheduled-tasks', 'idle-agent-round')
const WRAPPER = join(ROOT, 'scripts', 'prechecks', 'idle-agent-precheck.sh')
const LOGIC = join(ROOT, 'scripts', 'prechecks', 'idle_agent_precheck.py')
const run = promisify(execFile)

const TOKEN = 'test-token-not-a-secret'
const NOW = 1_800_000_000
const MIN = 60

type Agent = { name: string; running?: boolean; remoteHost?: string | null }
const stub: { agents: Agent[] | null; cards: unknown[] | null; seenAuth: string[] } = { agents: [], cards: [], seenAuth: [] }
let server: Server
let port = 0
let install = ''
let home = ''

beforeAll(async () => {
  server = createServer((req, res) => {
    stub.seenAuth.push(String(req.headers.authorization))
    if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.writeHead(401).end('{}'); return }
    const body = req.url === '/api/agents' ? stub.agents
      : req.url === '/api/kanban?fields=assignee,status,updated_at' ? stub.cards : undefined
    if (body === undefined) { res.writeHead(404).end('{}'); return }
    if (body === null) { res.writeHead(500).end('{"error":"down"}'); return }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  port = (server.address() as AddressInfo).port
})

afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()))
  rmSync(install, { recursive: true, force: true })
  rmSync(home, { recursive: true, force: true })
})

beforeEach(() => {
  if (install) rmSync(install, { recursive: true, force: true })
  if (home) rmSync(home, { recursive: true, force: true })
  install = mkdtempSync(join(tmpdir(), 'idle-precheck-root-'))
  home = mkdtempSync(join(tmpdir(), 'idle-precheck-home-'))
  mkdirSync(join(install, 'store'), { recursive: true })
  writeFileSync(join(install, '.env'), `WEB_PORT=${port}\n`)
  writeFileSync(join(install, 'store', '.dashboard-token'), TOKEN + '\n')
  stub.agents = []
  stub.cards = []
  stub.seenAuth = []
})

const iso = (epoch: number) => new Date(epoch * 1000).toISOString()

// One transcript in the agent's isolated config dir. `lastAssistantMinAgo`: the
// last assistant entry; after it a queued-message bookkeeping line written just
// now, so the file's mtime and last line are fresh while the agent is not.
function transcript(name: string, lastAssistantMinAgo: number | null) {
  const dir = join(install, 'agents', name, '.claude-config', 'projects', encodeClaudeProjectDir(join(install, 'agents', name)))
  mkdirSync(dir, { recursive: true })
  const rows: unknown[] = [{ type: 'user', timestamp: iso(NOW - 120 * MIN), message: { content: 'start' } }]
  if (lastAssistantMinAgo !== null) {
    rows.push({ type: 'assistant', timestamp: iso(NOW - lastAssistantMinAgo * MIN), message: { content: [{ type: 'text', text: 'done' }] } })
  }
  rows.push({ type: 'queue-operation', timestamp: iso(NOW - 1 * MIN), content: 'the assistant has a queued message' })
  const file = join(dir, 'session.jsonl')
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  utimesSync(file, NOW - 60, NOW - 60)
}

function writeStore(file: string, value: unknown) {
  mkdirSync(join(install, 'store', 'precheck'), { recursive: true })
  writeFileSync(join(install, 'store', 'precheck', file), JSON.stringify(value))
}

async function precheck(now = NOW): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, IAP_ROOT: install, IAP_NOW: String(now), HOME: home }
  delete env.WEB_PORT
  const { stdout } = await run('bash', [WRAPPER], { env, timeout: 15_000 })
  return stdout.trim()
}

describe('idle-agent-round seed wiring', () => {
  it('is disabled by default and gated on the shipped preCheck, through the placeholder the runner resolves', () => {
    const cfg = JSON.parse(readFileSync(join(TASK_DIR, 'task-config.json'), 'utf-8'))
    expect(cfg.enabled).toBe(false)
    expect(cfg.agent).toBe('{{MAIN_AGENT_ID}}')
    expect(cfg.schedule).toBe('*/5 * * * *')
    expect(cfg.preCheck).toBe('{{PROJECT_ROOT}}/scripts/prechecks/idle-agent-precheck.sh')
    expect(resolvePreCheckPath('idle-agent-round', cfg.preCheck)).toBe(join(PROJECT_ROOT, 'scripts', 'prechecks', 'idle-agent-precheck.sh'))
    expect(existsSync(LOGIC)).toBe(true)
  })

  it('the wrapper is executable and always exits 0', () => {
    expect(statSync(WRAPPER).mode & 0o111).not.toBe(0)
    expect(readFileSync(WRAPPER, 'utf-8').trim().split('\n').pop()).toBe('exit 0')
  })

  it('the SKILL.md documents the parked and config files the check reads', () => {
    const skill = readFileSync(join(TASK_DIR, 'SKILL.md'), 'utf-8')
    const py = readFileSync(LOGIC, 'utf-8')
    for (const name of ['idle-agent-round.parked.json', 'idle-agent-round.config.json']) {
      expect(skill).toContain(`{{PROJECT_ROOT}}/store/precheck/${name}`)
      expect(py).toContain(`f'{ROOT}/store/precheck/${name}'`)
    }
  })

  it('names no install, user or agent of ours', () => {
    for (const f of [WRAPPER, LOGIC, join(TASK_DIR, 'task-config.json'), join(TASK_DIR, 'SKILL.md')]) {
      expect(readFileSync(f, 'utf-8'), f).not.toMatch(/\/Users\/|\/home\/|ClaudeClaw/i)
    }
  })
})

describe('idle-agent preCheck decision table', () => {
  it('idle: measured from the last assistant entry, not the fresh mtime; busy agents are not listed', async () => {
    stub.agents = [{ name: 'alpha', running: true }, { name: 'beta', running: true }]
    transcript('alpha', 40)
    transcript('beta', 3)
    const out = await precheck()
    expect(out).toContain('- alpha: 40 min')
    expect(out).not.toContain('beta')
    expect(stub.seenAuth.every((h) => h === `Bearer ${TOKEN}`)).toBe(true)
  })

  it('nobody idle: SKIP; a stopped or remote agent is not idle', async () => {
    stub.agents = [{ name: 'alpha', running: true }, { name: 'gamma', running: false }, { name: 'delta', running: true, remoteHost: 'box' }]
    transcript('alpha', 5)
    transcript('gamma', 300)
    expect(await precheck()).toBe('SKIP')
  })

  it('the idle threshold is config', async () => {
    stub.agents = [{ name: 'alpha', running: true }]
    transcript('alpha', 40)
    writeStore('idle-agent-round.config.json', { idleMinutes: 60 })
    expect(await precheck()).toBe('SKIP')
    writeStore('idle-agent-round.config.json', { idleMinutes: 30 })
    expect(await precheck()).toContain('- alpha: 40 min')
  })

  it('parked: excluded until its time, counted again after it', async () => {
    stub.agents = [{ name: 'alpha', running: true }]
    transcript('alpha', 40)
    writeStore('idle-agent-round.parked.json', { alpha: NOW + 3600 })
    expect(await precheck()).toBe('SKIP')
    writeStore('idle-agent-round.parked.json', { alpha: NOW - 1 })
    expect(await precheck()).toContain('- alpha: 40 min')
  })

  it('cooldown: no second turn within 10 minutes of the last one, even when the situation changed', async () => {
    stub.agents = [{ name: 'alpha', running: true }]
    transcript('alpha', 40)
    expect(await precheck(NOW)).toContain('alpha')
    stub.cards = [{ id: 'c1', assignee: 'alpha', status: 'planned', updated_at: NOW }]
    expect(await precheck(NOW + 9 * MIN)).toBe('SKIP')
    expect(await precheck(NOW + 10 * MIN)).toContain('alpha')
  })

  it('same fingerprint: SKIP within the window; a card change or the end of the window runs it', async () => {
    stub.agents = [{ name: 'alpha', running: true }]
    stub.cards = [
      { id: 'c1', assignee: 'alpha', status: 'planned', updated_at: NOW },
      { id: 'c2', assignee: 'other', status: 'planned', updated_at: NOW },
    ]
    transcript('alpha', 40)
    expect(await precheck(NOW)).toContain('alpha')
    expect(await precheck(NOW + 15 * MIN)).toBe('SKIP')
    // a card of an agent that is not idle is not part of the situation
    stub.cards = [stub.cards[0], { id: 'c2', assignee: 'other', status: 'in_progress', updated_at: NOW + 60 }]
    expect(await precheck(NOW + 20 * MIN)).toBe('SKIP')
    stub.cards = [{ id: 'c1', assignee: 'alpha', status: 'in_progress', updated_at: NOW + 60 }, stub.cards[1]]
    expect(await precheck(NOW + 25 * MIN)).toContain('alpha')
    expect(await precheck(NOW + 40 * MIN)).toBe('SKIP')
    expect(await precheck(NOW + 25 * MIN + 120 * MIN)).toContain('alpha')
  })

  it('the fingerprint window is config', async () => {
    stub.agents = [{ name: 'alpha', running: true }]
    transcript('alpha', 40)
    writeStore('idle-agent-round.config.json', { fingerprintWindowMinutes: 30 })
    expect(await precheck(NOW)).toContain('alpha')
    expect(await precheck(NOW + 29 * MIN)).toBe('SKIP')
    expect(await precheck(NOW + 30 * MIN)).toContain('alpha')
  })

  it('measurement failure fails open: the agents API down, unreachable or refusing the token runs the round, "not measurable"', async () => {
    stub.agents = null
    let out = await precheck()
    expect(out).not.toBe('SKIP')
    expect(out).toContain('not measurable')
    stub.agents = [{ name: 'alpha', running: true }]
    writeFileSync(join(install, 'store', '.dashboard-token'), 'wrong\n')
    out = await precheck()
    expect(out).toContain('not measurable')
    writeFileSync(join(install, '.env'), 'WEB_PORT=1\n')
    expect(await precheck()).toContain('not measurable')
  })

  it('an agent without a transcript or without an assistant entry is listed as not measurable and runs the round', async () => {
    stub.agents = [{ name: 'alpha', running: true }, { name: 'beta', running: true }]
    transcript('beta', null)
    const out = await precheck()
    expect(out).toContain('Not measurable')
    expect(out).toContain('- alpha: no transcript found')
    expect(out).toContain('- beta: no assistant entry')
  })

  it('a card list that cannot be read never matches the last fingerprint: the round runs past the cooldown', async () => {
    stub.agents = [{ name: 'alpha', running: true }]
    transcript('alpha', 40)
    expect(await precheck(NOW)).toContain('alpha')
    stub.cards = null
    const out = await precheck(NOW + 15 * MIN)
    expect(out).toContain('alpha')
    expect(out).toContain('card list could not be read')
  })

  it('the wrapper still runs the round when python cannot start', async () => {
    const { stdout } = await run('/bin/bash', [WRAPPER], { env: { PATH: '/nonexistent' }, timeout: 15_000 })
    expect(stdout.trim()).toContain('not measurable')
  })
})
