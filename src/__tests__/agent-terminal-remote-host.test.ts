// The dashboard terminal for an agent with `remoteHost` (its tmux session lives on another machine, reached over ssh).
//
// Every tmux call of routes/agent-terminal.ts used to go through tmuxInvocationFor() WITHOUT a target. Without a target
// that function only recovers the OS user from the `-t` session name, never the remote host, so the call ran on the
// router's own tmux server -- where such an agent has no session. Result: the pane stream was `{"pane":"","running":false}`
// for a live agent, and /keys, /login and /pane/size failed with 500 right after the (host-aware) isAgentRunning check
// had said "running".
//
// The route is exercised end to end with node:child_process mocked: every execFile/spawn call is recorded as
// {file, argv}, so what is asserted is the process the route would really have started. The agent's remoteHost comes
// from a real agent-config.json (the same reader the router uses), not from a stubbed resolver. No tmux, no ssh runs.
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { Readable, Writable } from 'node:stream'
import type http from 'node:http'
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

vi.mock('../web/agent-process.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-process.js')>()),
  // The real one would run `tmux list-sessions` (over ssh for the remote agent); the run state is not under test here.
  isAgentRunning: () => true,
}))
// The /keys toggle lives in a file under the checkout; the route's own gate order is not under test here.
vi.mock('../web/terminal-input-store.js', () => ({
  readTerminalInputEnabled: () => true,
  writeTerminalInputEnabled: () => true,
}))

type Proc = { file: string; argv: string[] }
const execCalls: Proc[] = []
const spawnCalls: Proc[] = []
let captureFails = false
let resizeFails = false
let probeExit = 0
vi.mock('node:child_process', async (orig) => ({
  ...(await orig<typeof import('node:child_process')>()),
  execFile: (...a: unknown[]) => {
    execCalls.push({ file: a[0] as string, argv: a[1] as string[] })
    const cb = a.find((x) => typeof x === 'function') as ((e: Error | null, out?: string, err?: string) => void) | undefined
    const isCapture = (a[1] as string[]).some((x) => x.includes('capture-pane'))
    const isResize = (a[1] as string[]).some((x) => x.includes('resize-window'))
    if ((isCapture && captureFails) || (isResize && resizeFails)) cb?.(new Error('tmux failed (mock)'))
    else cb?.(null, isCapture ? 'REMOTE-PANE' : '', '')
    return { stdin: { end() {} } }
  },
  spawn: (...a: unknown[]) => {
    spawnCalls.push({ file: a[0] as string, argv: a[1] as string[] })
    const child = { on(ev: string, fn: (x?: unknown) => void) { if (ev === 'exit') setTimeout(() => fn(probeExit), 0); return child } }
    return child
  },
}))

const { initDatabase } = await import('../db.js')
const { tryHandleAgentTerminal } = await import('../web/routes/agent-terminal.js')
const { agentDir } = await import('../web/agent-config.js')
const { agentSessionName } = await import('../web/agent-process.js')
const { PROJECT_ROOT, MAIN_AGENT_ID } = await import('../config.js')

const REMOTE = '__test-remote-host-agent'
const LOCAL = '__test-local-host-agent'
const HOST = 'someone@remote-box'
const AGENTS_ROOT = join(PROJECT_ROOT, 'agents')
const agentsRootExisted = existsSync(AGENTS_ROOT)

function makeAgent(name: string, config: Record<string, unknown>): void {
  const dir = agentDir(name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'CLAUDE.md'), '# remote host test\n')
  writeFileSync(join(dir, 'agent-config.json'), JSON.stringify(config))
}

beforeAll(() => {
  initDatabase(':memory:')
  makeAgent(REMOTE, { remoteHost: HOST, remoteWorkdir: '/home/someone/work' })
  makeAgent(LOCAL, {})
})
afterAll(() => {
  rmSync(agentDir(REMOTE), { recursive: true, force: true })
  rmSync(agentDir(LOCAL), { recursive: true, force: true })
  if (!agentsRootExisted && existsSync(AGENTS_ROOT) && readdirSync(AGENTS_ROOT).length === 0) rmSync(AGENTS_ROOT, { recursive: true })
})

const open: Array<{ req: EventEmitter }> = []
beforeEach(() => {
  execCalls.length = 0
  spawnCalls.length = 0
  captureFails = false
  resizeFails = false
  probeExit = 0
})
afterEach(() => {
  for (const s of open.splice(0)) s.req.emit('close')
})

async function openStream(name: string) {
  const req = Object.assign(new EventEmitter(), { headers: {}, socket: {} })
  const events: string[] = []
  const res: any = new Writable({ write(chunk, _enc, cb) { events.push(chunk.toString()); cb() } })
  res.writeHead = () => res
  res.setHeader = () => {}
  const url = new URL(`http://localhost/api/agents/${encodeURIComponent(name)}/pane/stream`)
  await tryHandleAgentTerminal({ req, res, path: url.pathname, method: 'GET', url } as any)
  const s = { req, events }
  open.push(s)
  await vi.waitFor(() => expect(events.length).toBeGreaterThan(0), { timeout: 5000, interval: 20 })
  return s
}
const firstFrame = (events: string[]) => JSON.parse(events[0].slice('data: '.length).trim())

async function post(name: string, sub: string, body: unknown) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as http.IncomingMessage
  req.headers = {}
  const path = `/api/agents/${encodeURIComponent(name)}/${sub}`
  ;(req as any).url = path
  ;(req as any).method = 'POST'
  const out: { status: number; body: any } = { status: 0, body: null }
  const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end(c?: string) { if (c) { try { out.body = JSON.parse(c) } catch { out.body = c } } } }
  const url = new URL(`http://127.0.0.1:3420${path}`)
  expect(await tryHandleAgentTerminal({ req, res, path: url.pathname, method: 'POST', url, auth: { kind: 'session' } } as any)).toBe(true)
  return { status: out.status || 200, body: out.body }
}

// ssh puts the whole remote command into ONE trailing argv element, behind the destination host.
const isSshTo = (p: Proc) => p.file === 'ssh' && p.argv[p.argv.length - 2] === HOST
const remoteCmd = (p: Proc) => p.argv[p.argv.length - 1]
const sessionOf = (name: string) => `'=${agentSessionName(name)}:'`

describe('the dashboard terminal reaches an agent with remoteHost over ssh', () => {
  it('the pane stream captures the REMOTE pane and reports it running', async () => {
    const s = await openStream(REMOTE)
    expect(firstFrame(s.events)).toEqual({ pane: 'REMOTE-PANE', running: true })
    const capture = execCalls.find((p) => p.argv.some((x) => x.includes('capture-pane')))!
    expect(isSshTo(capture)).toBe(true)
    expect(remoteCmd(capture)).toMatch(/^tmux 'capture-pane'/)
    expect(remoteCmd(capture)).toContain(sessionOf(REMOTE))
  })

  it('when the capture fails, the liveness probe is asked on the REMOTE host too', async () => {
    captureFails = true
    probeExit = 0
    const s = await openStream(REMOTE)
    // The probe ran over ssh and said alive: running is true although the capture failed.
    expect(firstFrame(s.events)).toEqual({ pane: '', running: true })
    const probes = spawnCalls.filter((p) => p.argv.some((x) => x.includes('has-session')))
    expect(probes.length).toBeGreaterThan(0)
    for (const p of probes) {
      expect(isSshTo(p)).toBe(true)
      expect(remoteCmd(p)).toContain(sessionOf(REMOTE))
    }
  })

  it('/keys types into the REMOTE pane', async () => {
    const r = await post(REMOTE, 'keys', { keys: 'y' })
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ ok: true })
    const sent = execCalls.filter((p) => p.argv.some((x) => x.includes('send-keys')))
    expect(sent.length).toBeGreaterThan(0)
    for (const p of sent) expect(isSshTo(p)).toBe(true)
  })

  it('/login types into the REMOTE pane', async () => {
    const r = await post(REMOTE, 'login', { phase: 'confirm' })
    expect(r.status).toBe(200)
    const sent = execCalls.filter((p) => p.argv.some((x) => x.includes('send-keys')))
    expect(sent.length).toBeGreaterThan(0)
    for (const p of sent) expect(isSshTo(p)).toBe(true)
  })

  it('/pane/size resizes the REMOTE window and reads the size back from it', async () => {
    const r = await post(REMOTE, 'pane/size', { cols: 180, rows: 48 })
    expect(r.status).toBe(200)
    const resize = execCalls.filter((p) => p.argv.some((x) => x.includes('resize-window')))
    const readBack = execCalls.filter((p) => p.argv.some((x) => x.includes('display-message')))
    expect(resize).toHaveLength(1)
    expect(readBack).toHaveLength(1)
    expect(isSshTo(resize[0])).toBe(true)
    expect(isSshTo(readBack[0])).toBe(true)
  })

  it('a failed resize hands window-size back on the REMOTE host too', async () => {
    resizeFails = true
    const r = await post(REMOTE, 'pane/size', { cols: 180, rows: 48 })
    expect(r.status).toBe(500)
    const unset = execCalls.filter((p) => p.argv.some((x) => x.includes('set-option')) && !p.argv.some((x) => x.includes('resize-window')))
    expect(unset).toHaveLength(1)
    expect(isSshTo(unset[0])).toBe(true)
  })
})

describe('KNOWN GOOD -- agents without remoteHost keep the local tmux', () => {
  it('a local sub-agent is captured with the local binary, not over ssh', async () => {
    const s = await openStream(LOCAL)
    expect(firstFrame(s.events)).toEqual({ pane: 'REMOTE-PANE', running: true })
    const capture = execCalls.find((p) => p.argv.some((x) => x === 'capture-pane'))!
    expect(capture.file).not.toBe('ssh')
    expect(capture.argv).toContain(`=${agentSessionName(LOCAL)}:`)
  })

  it('the main agent is probed locally', async () => {
    captureFails = true
    const s = await openStream(MAIN_AGENT_ID)
    expect(firstFrame(s.events).running).toBe(true)
    expect(spawnCalls.length).toBeGreaterThan(0)
    for (const p of spawnCalls) expect(p.file).not.toBe('ssh')
  })

  it('/keys on a local sub-agent runs the local binary', async () => {
    const r = await post(LOCAL, 'keys', { keys: 'y' })
    expect(r.status).toBe(200)
    const sent = execCalls.filter((p) => p.argv.some((x) => x === 'send-keys'))
    expect(sent.length).toBeGreaterThan(0)
    for (const p of sent) expect(p.file).not.toBe('ssh')
  })
})

describe('the guard can fail', () => {
  it('the ssh matcher does not match a local invocation (it is not vacuous)', () => {
    expect(isSshTo({ file: 'tmux', argv: ['capture-pane', '-t', 'x'] })).toBe(false)
    expect(isSshTo({ file: 'ssh', argv: ['-o', 'BatchMode=yes', HOST, "tmux 'capture-pane'"] })).toBe(true)
    expect(isSshTo({ file: 'ssh', argv: ['-o', 'BatchMode=yes', 'other@box', "tmux 'capture-pane'"] })).toBe(false)
  })
})
