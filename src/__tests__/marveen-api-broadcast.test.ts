// BROADCAST1213: `marveen-api.sh broadcast` sends one text to every running agent of the dashboard's list.
// These run the real script against a local fake server: the agent list comes from GET /api/agents, each
// send is one agent-msg.sh POST /api/messages, the sender and the stopped agents are left out, and the exit
// code and the payload file follow the outcome (a failed send keeps the file and names the recipient).
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http'
import { execFile } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AddressInfo } from 'node:net'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const HELPER = join(REPO, 'scripts', 'marveen-api.sh')
const dir = mkdtempSync(join(tmpdir(), 'marveen-api-broadcast-test-'))
const TOKEN = 'test-token-0123456789'
const tokenFile = join(dir, '.dashboard-token')
writeFileSync(tokenFile, TOKEN + '\n', 'utf-8')

interface Seen { method: string; url: string; body: string }
let seen: Seen[] = []
let agents: unknown = []
let agentsStatus = 200
let failFor = new Set<string>()
let holdFor = new Set<string>()
let nextId = 1

let api: Server
const port = () => (api.address() as AddressInfo).port

beforeAll(async () => {
  api = await new Promise<Server>((resolve) => {
    const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        seen.push({ method: req.method!, url: req.url!, body })
        res.setHeader('Content-Type', 'application/json')
        if (req.method === 'GET' && req.url === '/api/agents') {
          res.writeHead(agentsStatus)
          res.end(JSON.stringify(agents))
          return
        }
        if (req.method === 'POST' && req.url === '/api/messages') {
          const to = JSON.parse(body).to as string
          if (failFor.has(to)) { res.writeHead(500); res.end('{"error":"boom"}'); return }
          if (holdFor.has(to)) { res.writeHead(200); res.end(JSON.stringify({ id: nextId++, held: true, reason: 'pair budget' })); return }
          res.writeHead(200)
          res.end(JSON.stringify({ id: nextId++ }))
          return
        }
        res.writeHead(404); res.end('{}')
      })
    })
    srv.listen(0, '127.0.0.1', () => resolve(srv))
  })
})
afterAll(() => { api.close() })
beforeEach(() => {
  seen = []
  agentsStatus = 200
  failFor = new Set()
  holdFor = new Set()
  agents = [
    { name: 'jarvis', running: true },
    { name: 'heli', running: true },
    { name: 'jack', running: true },
    { name: 'rendszerterkep', running: false },
  ]
})

function run(args: string[], input?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile('bash', [HELPER, ...args], {
      env: { PATH: process.env.PATH!, MARVEEN_API_BASE: `http://127.0.0.1:${port()}`, MARVEEN_TOKEN_FILE: tokenFile, MARVEEN_QUEUE_WARN_AT: '0' },
      timeout: 30_000,
    }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout, stderr })
    })
    child.stdin!.end(input ?? '')
  })
}

function file(name: string, content: string): string {
  const p = join(dir, name)
  writeFileSync(p, content, 'utf-8')
  return p
}

const posts = () => seen.filter((s) => s.method === 'POST').map((s) => JSON.parse(s.body))

describe('marveen-api.sh broadcast', () => {
  it('sends the file text to every running agent but the sender, and lists the stopped ones', async () => {
    const r = await run(['broadcast', 'jarvis', file('b.txt', 'Körüzenet `kód` és $(nem fut)')])
    expect(r.code, r.stderr + r.stdout).toBe(0)
    expect(posts()).toEqual([
      { from: 'jarvis', to: 'heli', content: 'Körüzenet `kód` és $(nem fut)' },
      { from: 'jarvis', to: 'jack', content: 'Körüzenet `kód` és $(nem fut)' },
    ])
    expect(r.stdout).toContain('SUMMARY sent=2 held=0 failed=0 not-running=1')
    expect(r.stdout).toContain('NOT RUNNING (not sent; send to them later with the message verb): rendszerterkep')
  })

  it('--include-stopped queues it for the stopped agents too', async () => {
    const r = await run(['broadcast', 'jarvis', file('b.txt', 'x'), '--include-stopped'])
    expect(r.code, r.stderr + r.stdout).toBe(0)
    expect(posts().map((p) => p.to)).toEqual(['heli', 'jack', 'rendszerterkep'])
    expect(r.stdout).toContain('not-running=0')
  })

  it('--dry-run reads the list and sends nothing', async () => {
    const r = await run(['broadcast', 'jarvis', file('b.txt', 'x'), '--dry-run'])
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('Would send to: heli jack')
    expect(posts()).toEqual([])
  })

  it('--priority high is passed on to every send; a bad value sends nothing', async () => {
    expect((await run(['broadcast', 'jarvis', file('b.txt', 'x'), '--priority', 'high'])).code).toBe(0)
    expect(posts().every((p) => p.priority === 'high')).toBe(true)
    seen = []
    expect((await run(['broadcast', 'jarvis', file('b.txt', 'x'), '--priority', 'urgent'])).code).toBe(2)
    expect(seen).toEqual([])
  })

  it('stdin works for every recipient, not only the first', async () => {
    const r = await run(['broadcast', 'jarvis', '-'], 'stdin szöveg')
    expect(r.code, r.stderr + r.stdout).toBe(0)
    expect(posts().map((p) => p.content)).toEqual(['stdin szöveg', 'stdin szöveg'])
  })

  it('a recipe payload file is emptied after a full success, and an empty one sends nothing', async () => {
    const p = file('api-uzenet.txt', 'egyszer')
    expect((await run(['broadcast', 'jarvis', p])).code).toBe(0)
    expect(readFileSync(p, 'utf-8')).toBe('')
    seen = []
    const again = await run(['broadcast', 'jarvis', p])
    expect(again.code).toBe(2)
    expect(again.stderr).toMatch(/is empty/)
    expect(seen).toEqual([])
  })

  it('a failed send exits 1, names the recipient for a one-by-one retry, and keeps the file', async () => {
    failFor = new Set(['heli'])
    const p = file('api-uzenet.txt', 'marad')
    const r = await run(['broadcast', 'jarvis', p])
    expect(r.code).toBe(1)
    expect(r.stdout).toContain('FAILED (retry each with the message verb; the file is kept): heli')
    expect(r.stdout).toContain('SUMMARY sent=1 held=0 failed=1')
    expect(readFileSync(p, 'utf-8')).toBe('marad')
    expect(posts().filter((x) => x.to === 'jack')).toHaveLength(1)
  }, 30_000)

  it('a held send exits 1 and is named as not delivered', async () => {
    holdFor = new Set(['jack'])
    const r = await run(['broadcast', 'jarvis', file('b.txt', 'x')])
    expect(r.code).toBe(1)
    expect(r.stdout).toContain('HELD (refused by the pair budget, NOT delivered; do not retry automatically): jack')
  })

  it('an unreadable agent list or no recipient sends nothing', async () => {
    agentsStatus = 500
    expect((await run(['broadcast', 'jarvis', file('b.txt', 'x')])).code).not.toBe(0)
    expect(posts()).toEqual([])
    agentsStatus = 200
    agents = [{ name: 'jarvis', running: true }, { name: 'heli', running: false }]
    const r = await run(['broadcast', 'jarvis', file('b.txt', 'x')])
    expect(r.code).toBe(1)
    expect(r.stdout).toContain('NOT RUNNING (not sent): heli')
    expect(posts()).toEqual([])
  })

  it('an agent name that is not a valid id is skipped, never passed on', async () => {
    agents = [{ name: 'heli', running: true }, { name: '../x; rm', running: true }]
    const r = await run(['broadcast', 'jarvis', file('b.txt', 'x')])
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('skipped an agent whose name is not a valid id')
    expect(posts().map((p) => p.to)).toEqual(['heli'])
  })

  it('a bad call exits 2 and sends nothing', async () => {
    expect((await run(['broadcast', 'jarvis'])).code).toBe(2)
    expect((await run(['broadcast', 'jarvis', file('b.txt', 'x'), '--force'])).code).toBe(2)
    expect((await run(['broadcast', 'jarvis', file('e.txt', '  \n')])).code).toBe(2)
    expect((await run(['broadcast', 'jarvis', join(dir, 'missing.txt')])).code).toBe(2)
    expect(seen).toEqual([])
  })
})
