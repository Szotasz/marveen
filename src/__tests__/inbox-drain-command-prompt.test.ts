// scripts/hooks/inbox-drain.py must not drain INTO an owner command prompt.
// The command hook (marveen-commands.py) blocks that prompt with exit 2, so
// whatever a parallel UserPromptSubmit hook prints into it never reaches the
// model. Measured on the test bot (2026-09-23): agent message #10 (a custom
// /osszefoglalo prompt) was marked delivered into a blocked /osszefoglalo and
// lost. Spawned for real against a stub dashboard, from a scratch install dir
// (the hook finds store/.dashboard-token relative to its own location).
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { AddressInfo } from 'node:net'

const HOOKS = join(__dirname, '..', '..', 'scripts', 'hooks')
let server: http.Server
let port = 0
let install = ''
let requests = 0
let reserves = 0
let acks = 0

beforeAll(async () => {
  // Stub dashboard speaking the reserve + acknowledge protocol (protocol 2).
  const RECEIPT = '0123456789abcdef'.repeat(4)
  server = http.createServer((req, res) => {
    if (req.url?.endsWith('/drain-inbox')) requests++
    res.writeHead(200, { 'Content-Type': 'application/json' })
    if (req.method === 'GET') { res.end(JSON.stringify({ protocol: 2 })); return }
    let body = ''
    req.on('data', d => { body += d })
    req.on('end', () => {
      const action = JSON.parse(body || '{}').action
      if (req.method === 'POST' && action === 'reserve') {
        reserves++
        res.end(JSON.stringify({ protocol: 2, count: 1, receipt: RECEIPT, text: '<channel source="owner-command">a beküldött prompt</channel>' }))
      } else if (req.method === 'POST' && action === 'ack' && JSON.parse(body).receipt === RECEIPT) {
        acks++
        res.end(JSON.stringify({ protocol: 2, acknowledged: 1 }))
      } else { res.writeHead(400); res.end('{}') }
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  port = (server.address() as AddressInfo).port
  install = mkdtempSync(join(tmpdir(), 'drain-install-'))
  mkdirSync(join(install, 'scripts', 'hooks'), { recursive: true })
  mkdirSync(join(install, 'store'))
  for (const f of ['inbox-drain.py', 'ledger_lib.py', 'command_prompt.py']) copyFileSync(join(HOOKS, f), join(install, 'scripts', 'hooks', f))
  writeFileSync(join(install, 'store', '.dashboard-token'), 'tok\n')
})
afterAll(() => { server.close(); rmSync(install, { recursive: true, force: true }) })
beforeEach(() => { requests = 0; reserves = 0; acks = 0 })

function run(prompt: string): Promise<{ code: number | null; stdout: string }> {
  return new Promise(resolve => {
    const p = spawn('python3', [join(install, 'scripts', 'hooks', 'inbox-drain.py')], {
      env: { ...process.env, WEB_PORT: String(port), MAIN_AGENT_ID: 'marveen', MARVEEN_AGENT_ID: 'marveen' },
    })
    let stdout = ''
    p.stdout.on('data', d => { stdout += d })
    p.on('close', code => resolve({ code, stdout }))
    p.stdin.end(JSON.stringify({ prompt, session_id: 's', cwd: install }))
  })
}

const cmd = (body: string) => `<channel source="plugin:telegram:telegram" chat_id="42" message_id="7" user="o">${body}</channel>`

describe('inbox-drain.py and an owner command prompt', () => {
  it('a Telegram /command prompt: no drain call, nothing printed (the message stays pending)', async () => {
    const r = await run(cmd('/osszefoglalo'))
    expect(r.code).toBe(0)
    expect(requests).toBe(0)
    expect(r.stdout).toBe('')
  })

  it('an ordinary owner message: drained and printed as before', async () => {
    const r = await run(cmd('szia, mi a helyzet?'))
    expect(r.code).toBe(0)
    expect(reserves).toBe(1)
    expect(acks).toBe(1)
    expect(requests).toBe(3)
    expect(r.stdout).toContain('a beküldött prompt')
  })

  // SLACKCMD1211: the owner's "!word" in the main bot's Slack DM is a command prompt too (the same function decides)
  it('a Slack !command in a DM: no drain call (the command hook may block it); in a channel it is drained', async () => {
    const sl = (body: string, chat: string) => `<channel source="plugin:slack-channel:slack" chat_id="${chat}" message_id="1765450000.000100" user_id="U0OWNER01" user="o" ts="1765450000.000100">${body}</channel>`
    let r = await run(sl('!status', 'D0OWNERDM1'))
    expect(r.code).toBe(0)
    expect(requests).toBe(0)
    expect(r.stdout).toBe('')
    r = await run(sl('!status', 'C0CHANNEL1'))
    expect(reserves).toBe(1)
    expect(r.stdout).toContain('a beküldött prompt')
  })

  it('a scheduled-task prompt that merely MENTIONS a channel block is drained (not a command)', async () => {
    const r = await run('SCHEDULED TASK NOTICE\n' + cmd('/status') + '\nmásik ' + cmd('x'))
    expect(reserves).toBe(1)
    expect(requests).toBe(3)
    expect(r.code).toBe(0)
  })
})
