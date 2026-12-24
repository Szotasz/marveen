// GATEDEADLINE1222. The e-mail send gate decides in a worker thread against a deadline of its own: a decision that never comes is
// a deny. A preload, loaded into the worker too, breaks the worker or the network on purpose; no mail and no request ever leaves.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const SCRIPTS = join(__dirname, '..', '..', 'scripts')
const HOOK = join(SCRIPTS, 'email-send-gate.mjs')
let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'email-deadline-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

interface Run { hook?: string; fault?: string; main?: string; env?: Record<string, string>; args?: string[]; tool?: string; input?: Record<string, unknown> }
const run = (command: string, { fault = '', main = '', env = {}, args = [], tool = 'Bash', input = { command }, hook = HOOK }: Run = {}) => {
  const preload = join(dir, 'fault.mjs')
  writeFileSync(preload, `import { isMainThread } from 'node:worker_threads'\nif (!isMainThread) { ${fault} } else { ${main} }\n`)
  const t0 = Date.now()
  const r = spawnSync(process.execPath, ['--import', preload, hook, ...args], {
    input: JSON.stringify({ tool_name: tool, tool_input: input, cwd: dir }),
    encoding: 'utf8',
    timeout: 40_000,
    env: { ...process.env, ...env },
  })
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, ms: Date.now() - t0 }
}

describe('a decision that never comes is a deny', () => {
  it('a decision that hangs is denied at the deadline', () => {
    const r = run('ls', { fault: 'for (;;) {}', env: { EMAIL_SEND_GATE_DEADLINE_MS: '400' } })
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('decision exceeded 400 ms')
  }, 60_000)

  it.each([['', 'is 5 seconds'], ['30000', 'cannot be raised by the environment']])('the deadline (%s) %s', (ms) => {
    const r = run('ls', { fault: 'for (;;) {}', env: { EMAIL_SEND_GATE_DEADLINE_MS: ms } })
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('decision exceeded 5000 ms')
  }, 60_000)

  it.each([
    ['ends without a word', 'process.exit(0)', 'without a verdict'],
    ['throws', "throw new Error('broken worker')", 'broken worker'],
    ['answers with something else', "const { parentPort } = await import('node:worker_threads'); parentPort.postMessage({ decision: { deny: 'no' } }); for (;;) {}", 'malformed verdict'],
  ])('a worker that %s is a deny', (_n, fault, says) => {
    const r = run('ls', { fault })
    expect(r.status).toBe(2)
    expect(r.stderr).toContain(says)
  }, 60_000)
})

describe('a decision that comes stands as before', () => {
  it('a plain command passes', () => {
    const r = run('ls -la')
    expect([r.status, r.stdout]).toEqual([0, ''])
  }, 60_000)

  it('a script that sends is denied with its reason, a relative name read in the directory of the call', () => {
    writeFileSync(join(dir, 'send.py'), "import smtplib\ns = smtplib.SMTP('mail.example.invalid')\ns.sendmail('a@example.invalid', 'b@example.invalid', 'x')\n")
    const r = run('python3 send.py')
    expect(r.status).toBe(0)
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe('deny')
  }, 60_000)
})

describe('a long script that starts many programs is read within the deadline', () => {
  const lines = (last: string) => `import { execSync } from 'node:child_process'\n${"execSync('ls 😀')\n".repeat(20_000)}${last}\n`
  it.each([['no mail program', "execSync('ls')", false], ['a mail program at its end', "execSync('sendmail a')", true]])('%s', (_n, last, denied) => {
    writeFileSync(join(dir, 'long.mjs'), lines(last))
    const r = run('node long.mjs')
    expect([r.status, r.stdout.includes('"deny"'), r.stderr]).toEqual([0, denied, ''])
  }, 60_000)
})

// The call is found where quoted prose is blanked, its argument read from the script as written: a character of two UTF-16 units
// in the prose is one there, so a position counted in units would read another part of the script.
describe('the argument read is the one of the call found, whatever characters stand before it', () => {
  const before: [string, string][] = [
    ['letters with accents', "const s = 'árvíztűrő tükörfúrógép, jó reggelt'"],
    ['emoji in quoted prose', "const s = 'all is well 😀😀😀😀😀😀😀😀 here'"],
    ['emoji in the code', 'const s = [] // 😀😀😀😀😀😀😀😀'],
    ['combining marks and joined emoji', "const s = 'e\u0301e\u0301 and 👩‍👩‍👧‍👦 and 👍🏽 here'"],
    ['a call before more emoji', "execSync('ls')\nconst s = 'all is well 😀😀😀😀 here'\nexecSync('ls')\nconst t = 'and well 😀😀😀😀 again'"],
  ]
  const judged = (head: string, call: string) => {
    writeFileSync(join(dir, 'said.mjs'), `import { execSync } from 'node:child_process'\n${head}\n${call}\n`)
    const r = run('node said.mjs')
    expect([r.status, r.stderr]).toEqual([0, ''])
    return r.stdout.includes('"deny"')
  }
  it.each(before)('%s', (_n, head) => {
    expect(judged(head, "execSync('sendmail a')")).toBe(true)
    expect(judged(head, "execSync('ls')")).toBe(false)
    // The name further on in the call is not what it starts.
    expect(judged(head, "execSync(a,        'sendmail')")).toBe(false)
  }, 60_000)
})

describe('the whole decision reaches the main thread', () => {
  it('an address with no source is named in the deny', () => {
    const r = run('', { tool: 'mcp__gmail__draft_email', input: { to: ['nobody@example.invalid'], subject: 's', body: 'b' } })
    expect(r.stdout).toContain('nobody@example.invalid')
  }, 60_000)

  it("the agent's own grant is read by its name", () => {
    const scripts = join(dir, 'scripts')
    mkdirSync(scripts)
    mkdirSync(join(dir, 'store'))
    for (const f of ['email-send-gate.mjs', 'recipient-ledger.mjs']) copyFileSync(join(SCRIPTS, f), join(scripts, f))
    const pin = { type: 'http', url: 'https://mcp.example.test/posta', headersSha256: null }
    const grants = { mcpSend: { botond: [{ server: 'posta', tool: 'send_email', pin }] } }
    writeFileSync(join(dir, 'store', 'agent-send-exceptions.json'), JSON.stringify(grants))
    const send = (agent: string) => run('', {
      hook: join(scripts, 'email-send-gate.mjs'), args: ['--agent', agent], tool: 'mcp__posta__send_email',
      input: { to: 'b@example.invalid', subject: 's', body: 'b' },
    }).stdout
    const [granted, other] = [send('botond'), send('samu')]
    for (const out of [granted, other]) expect(JSON.parse(out).hookSpecificOutput.permissionDecision).toBe('deny')
    expect(granted).not.toBe(other)
  }, 60_000)
})

describe('the thread check after the decision', () => {
  const reply = { to: ['b@example.invalid'], threadId: 't1', subject: 's', body: 'b' }
  const creds = () => {
    const file = join(dir, 'creds.json')
    writeFileSync(file, JSON.stringify({ access_token: 'x', expiry_date: Date.now() + 3_600_000 }))
    return { GMAIL_CREDENTIALS_PATH: file, EMAIL_SEND_GATE_DEADLINE_MS: '1000' }
  }
  const thread = (main: string) => run('', { main, tool: 'mcp__gmail__send_email', input: reply, args: ['--allow-thread-reply'], env: creds() })

  it('an answer in time still lets a reply to a member of the thread go', () => {
    const answer = "{ messages: [{ payload: { headers: [{ name: 'From', value: 'b@example.invalid' }] } }] }"
    const r = thread(`globalThis.fetch = async () => { await new Promise((go) => setTimeout(go, 100)); return { ok: true, status: 200, json: async () => (${answer}) } }`)
    expect([r.status, r.stdout, r.stderr]).toEqual([0, '', ''])
  }, 60_000)

  it('no answer is a deny within the limit of the whole run', () => {
    const r = thread('globalThis.fetch = () => new Promise(() => {}); setInterval(() => {}, 1000)')
    expect(r.status).toBe(0)
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe('deny')
    expect(r.ms).toBeLessThan(10_000)
  }, 60_000)
})
