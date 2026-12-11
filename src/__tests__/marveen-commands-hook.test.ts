// scripts/hooks/marveen-commands.py (ELSOKOR922 spec D-4): the main session's
// UserPromptSubmit command hook. Spawned for real against a local stub that
// plays BOTH the dashboard (/api/commands/dispatch) and the Telegram Bot API
// (/bot<token>/sendMessage), so every case measures the hook's actual exit
// code, stdout and outbound calls -- not a re-implementation of its logic.
//
// The spawn is async on purpose: a spawnSync'd python would block the event
// loop the stub server runs on, and the hook's HTTP call would never be
// answered (measured in Phase 1, nap-zaro-updated-memories.test.ts).
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { AddressInfo } from 'node:net'
import { safeRmTmp } from './helpers/safe-rm-tmp.js'
import { clearCommandsForTest, listCommands } from '../web/commands.js'
import { registerBuiltinCommands } from '../web/builtin-commands.js'
import Database from 'better-sqlite3'

const ROOT = join(__dirname, '..', '..')
const HOOK = join(ROOT, 'scripts', 'hooks', 'marveen-commands.py')
// ENVRELAXGATE1104: ledger_lib takes its DB only from the install the hook lives
// in (<install>/store/claudeclaw.db), never from the environment. So the hook is
// spawned from a tmp install whose scripts/ links to this repo's; its store/ is
// the ledger every spawn writes, off the checkout's own store.
const LEDGER_ROOT = mkdtempSync(join(tmpdir(), 'mcmd-ledger-'))
mkdirSync(join(LEDGER_ROOT, 'store'))
symlinkSync(join(ROOT, 'scripts'), join(LEDGER_ROOT, 'scripts'))
const RUN_HOOK = join(LEDGER_ROOT, 'scripts', 'hooks', 'marveen-commands.py')

interface Call { path: string; body: any; auth?: string }
let calls: Call[] = []
let dispatchReply: (body: any) => { status: number; body: unknown; delayMs?: number } = () => ({ status: 200, body: { handled: false } })
// true = the stub never answers /api/commands/dispatch (a hung dashboard)
let dispatchHangs = false
let server: http.Server
let menuStatus = 200
let failSends = 0
let base = ''
let install = ''
let slackPostReply: () => unknown = () => ({ ok: true, ts: '1765450099.000200' })
let slackDeleteReply: () => unknown = () => ({ ok: true })
let stateDir = ''
let ledgerDb = ''
let ledgerDir = ''

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null
      calls.push({ path: req.url ?? '', body, auth: req.headers.authorization })
      if (req.url === '/api/commands/menu') {
        res.writeHead(menuStatus, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ commands: [{ command: 'status', description: 'x' }, { command: 'gyors', description: 'y' }] }))
        return
      }
      if (req.url === '/api/commands/dispatch') {
        expect(req.headers.authorization).toBe('Bearer dash-token')
        if (dispatchHangs) return
        const r = dispatchReply(body)
        setTimeout(() => {
          res.writeHead(r.status, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(r.body))
        }, r.delayMs ?? 0)
        return
      }
      if ((req.url ?? '').endsWith('/sendMessage') && failSends > 0) {
        failSends--
        res.writeHead(502, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false }))
        return
      }
      if (req.url === '/chat.postMessage') {
        // SLACKCMD1211: the Slack Web API stub (slack_progress.py stores the placeholder's ts)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(slackPostReply()))
        return
      }
      if (req.url === '/chat.delete') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(slackDeleteReply()))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      // sendMessage answers with a message id (telegram_progress.py stores it)
      res.end(JSON.stringify({ ok: true, result: (req.url ?? '').endsWith('/sendMessage') ? { message_id: 555 } : {} }))
    })
  })
  await new Promise<void>((r, reject) => { server.on('error', reject); server.listen(0, '127.0.0.1', r) })
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  install = mkdtempSync(join(tmpdir(), 'mcmd-install-'))
  mkdirSync(join(install, 'store'))
  mkdirSync(join(install, 'scripts'))
  writeFileSync(join(install, '.env'), 'ALLOWED_CHAT_ID=42\n')
  writeFileSync(join(install, 'store', '.dashboard-token'), 'dash-token\n')
  writeFileSync(join(install, 'scripts', 'usage-collect.py'),
    'import json\nprint(json.dumps({"claude": {"ok": True, "windows": {"five_hour": {"used_percent": 30, "resets_at": 0}}}}))\n')
  stateDir = mkdtempSync(join(tmpdir(), 'mcmd-state-'))
  writeFileSync(join(stateDir, '.env'), 'TELEGRAM_BOT_TOKEN=bot-tok\n')
  // The conversation-continuity ledger: ledger_lib.db_path() resolves from the
  // hook's own install (not from MARVEEN_INSTALL_DIR), i.e. LEDGER_ROOT above.
  ledgerDir = LEDGER_ROOT
  ledgerDb = join(LEDGER_ROOT, 'store', 'claudeclaw.db')
})

afterAll(() => {
  server?.closeAllConnections()
  server?.close()
  // Each variable is '' if beforeAll failed early; join('', '..') === '..' used
  // to delete the parent of the cwd here, so only non-empty temp dirs are removed.
  for (const d of [install, stateDir, ledgerDir]) if (d) safeRmTmp(d)
})

beforeEach(() => {
  calls = []
  menuStatus = 200
  failSends = 0
  dispatchHangs = false
  dispatchReply = () => ({ status: 200, body: { handled: false, outcome: 'unknown', replies: [] } })
})

function channel(body: string, attrs = 'source="plugin:telegram:telegram" chat_id="42" message_id="7" user="owner"'): string {
  return `<channel ${attrs}>${body}</channel>`
}

function runHook(prompt: string, apiBase = base, agent = 'marveen', args: string[] = [], extraEnv: Record<string, string> = {}, entry: string[] = [RUN_HOOK]): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    const p = spawn('python3', [...entry, ...args], {
      env: {
        ...process.env,
        MARVEEN_INSTALL_DIR: install,
        MAIN_AGENT_ID: 'marveen',
        MARVEEN_AGENT_ID: agent,
        TELEGRAM_STATE_DIR: stateDir,
        MARVEEN_API_BASE: apiBase,
        TELEGRAM_API_BASE: base,
        MARVEEN_CMD_SEND_RETRY_SECONDS: '0.01',
        ...extraEnv,
      },
    })
    let stdout = ''
    p.stdout.on('data', d => { stdout += d })
    p.on('close', code => resolve({ code, stdout }))
    p.stdin.end(JSON.stringify({ prompt, session_id: 'sid-1' }))
  })
}

const sends = () => calls.filter(c => c.path === '/botbot-tok/sendMessage').map(c => c.body)

// The hook run as itself, but with a Python that does not exist for the
// deferred watcher: its Popen fails, which is the hook's "deferred spawn failed"
// branch, with no change to the hook.
const HOOK_WITHOUT_DEFERRED_SPAWN = ['-c', 'import runpy, sys\nsys.executable = "/nonexistent/python3"\nsys.argv = sys.argv[1:]\nrunpy.run_path(sys.argv[0], run_name="__main__")', RUN_HOOK]

// FLAKYCMDLOG1006: the log is SHARED by every test in this file (one stateDir,
// beforeAll), and a deferred write's detached watcher writes its closing
// "deferred write answered" line AFTER it sends the reply. A test that ends on
// the send leaves that writer running into the next test (measured: the v1.41.0
// release CI, and reproduced by holding the watcher's write until the next
// test's line was in). So a deferred test waits for its own watcher to finish,
// and a log reader looks for ITS line, never at the last one.
const hookLog = () => {
  try { return readFileSync(join(stateDir, 'progress', 'commands-hook.log'), 'utf-8').trim().split('\n') } catch { return [] }
}
const watcherDoneCount = (command: string) => hookLog().filter(l => l.includes(`${command} deferred write answered`)).length
/** Waits until a watcher closing line for `command` beyond `seenBefore` is in the log. */
async function waitForWatcherDone(command: string, seenBefore: number, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (watcherDoneCount(command) > seenBefore) return
    await new Promise(r => setTimeout(r, 25))
  }
  throw new Error(`the ${command} deferred watcher did not finish within ${timeoutMs} ms`)
}
const dispatches = () => calls.filter(c => c.path === '/api/commands/dispatch')

// A message written in a topic (TELEGRAM_TOPICS_ENABLED, plugin patch).
const TOPIC_ATTRS = 'source="plugin:telegram:telegram" chat_id="42" message_id="7" user="owner" message_thread_id="12"'

function runProgress(prompt: string, sessionId: string): Promise<number | null> {
  return new Promise((resolve) => {
    const p = spawn('python3', [join(ROOT, 'scripts', 'hooks', 'telegram_progress.py')], {
      env: { ...process.env, TELEGRAM_STATE_DIR: stateDir, TELEGRAM_API_BASE: base },
    })
    p.on('close', c => resolve(c))
    p.stdin.end(JSON.stringify({ prompt, session_id: sessionId }))
  })
}

describe('marveen-commands.py', () => {
  it('a registry command: dispatched, reply sent on the main bot, turn blocked (exit 2, no stdout)', async () => {
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['minden rendben'] } })
    const r = await runHook(channel('/status'))
    expect(r.code).toBe(2)
    expect(r.stdout).toBe('')
    expect(dispatches()[0].body).toEqual({ text: '/status', chatId: '42', mainSession: true, deferWrites: true, forwarded: false, messageId: '7' })
    expect(sends()).toEqual([{ chat_id: '42', text: 'minden rendben' }])
  })

  it('a reply over 4096 chars goes out in Telegram-sized chunks', async () => {
    const long = Array.from({ length: 300 }, (_, i) => `${i}`.padEnd(40, '.')).join('\n')
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: [long] } })
    const r = await runHook(channel('/queue'))
    expect(r.code).toBe(2)
    const parts = sends().map(s => s.text as string)
    expect(parts.length).toBeGreaterThan(1)
    expect(parts.every(p => p.length <= 4096)).toBe(true)
    expect(parts.join('\n')).toBe(long)
  })

  it('/usage: Claude quota and the token bookkeeping in ONE reply', async () => {
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['Token-könyvelés: 123'] } })
    const r = await runHook(channel('/usage'))
    expect(r.code).toBe(2)
    const s = sends()
    expect(s).toHaveLength(1)
    expect(s[0].text).toMatch(/^Claude keret-állapot:\n- 5 órás: 70% van hátra/)
    expect(s[0].text).toMatch(/Token-könyvelés: 123$/)
  })

  // ELSOKOR922 fix-forward (2): the container-measured case (usage-collect.py
  // falls back to the estimate path with no window data, HTTP 403 (env_file
  // token) recorded in auth_error) used to render as a silent, reason-free
  // "(nincs elerheto adat)". The quota line must now name the reason, and the
  // token bookkeeping (the dashboard's own reply) must never be dropped.
  it('/usage: quota unmeasurable (403 auth_error) names the reason, bookkeeping still present', async () => {
    const usageScript = join(install, 'scripts', 'usage-collect.py')
    const original = readFileSync(usageScript, 'utf-8')
    writeFileSync(usageScript,
      'import json\nprint(json.dumps({"claude": {"ok": True, "source": "estimate", "auth_error": "HTTP 403 (env_file token)"}}))\n')
    try {
      dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['Token-könyvelés: 456'] } })
      const r = await runHook(channel('/usage'))
      expect(r.code).toBe(2)
      const s = sends()
      expect(s).toHaveLength(1)
      expect(s[0].text).toMatch(/^Kvóta: nem mérhető \(HTTP 403 \(env_file token\)\)\./)
      expect(s[0].text).toMatch(/Token-könyvelés: 456$/)
    } finally {
      writeFileSync(usageScript, original)
    }
  })

  it('/usage: usage-collect.py reports ok:false, quota line names the reason, bookkeeping still present', async () => {
    const usageScript = join(install, 'scripts', 'usage-collect.py')
    const original = readFileSync(usageScript, 'utf-8')
    writeFileSync(usageScript,
      'import json\nprint(json.dumps({"claude": {"ok": False, "error": "boom", "source": "estimate"}}))\n')
    try {
      dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['Token-könyvelés: 789'] } })
      const r = await runHook(channel('/usage'))
      expect(r.code).toBe(2)
      const s = sends()
      expect(s[0].text).toBe('Kvóta: nem mérhető (boom).\n\nCodex: nem mérhető (a lekérdezés nem adott Codex-adatot).\n\nToken-könyvelés: 789')
    } finally {
      writeFileSync(usageScript, original)
    }
  })

  // Codex block (card 1c079eae): usage-collect.py also reads the Codex quota,
  // but from the last Codex rollout file, not a live call. So the reply
  // states the reading's time, gives no percentage for a window whose reset
  // time has passed, and names the reason when the Codex reading is missing.
  async function usageWith(snapshot: unknown, replies = ['Token-könyvelés: 1']): Promise<string> {
    const usageScript = join(install, 'scripts', 'usage-collect.py')
    const original = readFileSync(usageScript, 'utf-8')
    // The snapshot's JSON text as a Python string literal (JSON string escapes are valid Python).
    writeFileSync(usageScript, `print(${JSON.stringify(JSON.stringify(snapshot))})\n`)
    try {
      dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies } })
      const r = await runHook(channel('/usage'))
      expect(r.code).toBe(2)
      const s = sends()
      expect(s).toHaveLength(1)
      return s[0].text as string
    } finally {
      writeFileSync(usageScript, original)
    }
  }
  const CLAUDE_OK = { ok: true, windows: { five_hour: { used_percent: 30, resets_at: 0 } } }
  const FUTURE = 4102444800 // 2100-01-01, never expires during the test

  it('/usage: fresh Codex reading follows the Claude block, with the reading time', async () => {
    const taken = new Date(Date.now() - 90 * 60 * 1000).toISOString() // 90 minutes ago
    const text = await usageWith({
      claude: CLAUDE_OK,
      codex: { ok: true, source: 'authoritative', plan_type: 'plus', snapshot_at: taken,
        windows: { five_hour: { used_percent: 20, resets_at: FUTURE }, weekly: { used_percent: 2.4, resets_at: FUTURE } } },
    })
    expect(text).toMatch(/^Claude keret-állapot:\n- 5 órás: 70% van hátra \(30% elhasználva\), megújul: [^\n]+\n\nCodex \(ChatGPT Plus\) keret-állapot \(adat: \d{4}-\d\d-\d\d \d\d:\d\d, 1 órája, a legutóbbi Codex-futásból, nem élő lekérdezés\):\n- 5 órás: 80% van hátra \(20% elhasználva\), megújul: 2100-01-01 \d\d:\d\d\n- heti: 98% van hátra \(2% elhasználva\), megújul: 2100-01-01 \d\d:\d\d\n\nToken-könyvelés: 1$/)
  })

  it('/usage: an expired Codex window shows no percentage, only when it expired', async () => {
    const text = await usageWith({
      claude: CLAUDE_OK,
      codex: { ok: true, source: 'authoritative', plan_type: 'plus', snapshot_at: '2026-10-14T18:58:10.669Z',
        windows: { five_hour: { used_percent: 2, resets_at: 1792020915 }, weekly: { used_percent: 2, resets_at: FUTURE } } },
    })
    expect(text).toMatch(/\n- 5 órás: nincs friss adat \(az ablak lejárt 2026-10-1[45] \d\d:\d\d-kor\)\n/)
    expect(text).not.toMatch(/5 órás: 98%/)
    expect(text).toMatch(/\n- heti: 98% van hátra \(2% elhasználva\)/)
    expect(text).toMatch(/adat: 2026-10-14 \d\d:\d\d, \d+ (órája|napja)/)
  })

  it('/usage: Codex ok:false is one short reason line, the Claude block is unchanged', async () => {
    const text = await usageWith({
      claude: CLAUDE_OK,
      codex: { ok: false, source: 'authoritative', error: 'no ~/.codex/sessions rollout files found' },
    })
    expect(text).toMatch(/^Claude keret-állapot:\n- 5 órás: 70% van hátra \(30% elhasználva\), megújul: [^\n]+\n\nCodex: nem mérhető \(no ~\/\.codex\/sessions rollout files found\)\.\n\nToken-könyvelés: 1$/)
  })

  it('/usage: Codex never ran on this host (reason no_sessions) gets its own Hungarian line, not "nem mérhető"', async () => {
    const text = await usageWith({
      claude: CLAUDE_OK,
      codex: { ok: false, source: 'authoritative', reason: 'no_sessions', error: 'no ~/.codex/sessions rollout files found' },
    })
    expect(text).toMatch(/\n\nCodex: ezen a gépen még nem futott, nincs mért adat\.\n\nToken-könyvelés: 1$/)
    expect(text).not.toMatch(/nem mérhető/)
    expect(text).not.toMatch(/rollout files found/)
  })

  it('/usage: a snapshot without the codex key says so instead of dropping the block', async () => {
    const text = await usageWith({ claude: CLAUDE_OK })
    expect(text).toMatch(/\n\nCodex: nem mérhető \(a lekérdezés nem adott Codex-adatot\)\.\n\nToken-könyvelés: 1$/)
  })

  it('handled:false (a non-registry /word): exit 0, empty stdout, nothing sent', async () => {
    const r = await runHook(channel('/kanban'))
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('')
    expect(dispatches()).toHaveLength(1)
    expect(sends()).toHaveLength(0)
  })

  it.each([
    ['a batch of two channel blocks', channel('/status') + '\n' + channel('szia')],
    ['a non-telegram source', channel('/status', 'source="plugin:slack:slack" chat_id="42"')],
    ['a foreign chat', channel('/status', 'source="plugin:telegram:telegram" chat_id="43"')],
    ['plain text', channel('mi a helyzet?')],
    ['a command followed by more lines', channel('/status\nés még valami')],
    ['no channel block at all', '/status'],
  ])('%s: exit 0, empty stdout, no dashboard call, nothing sent', async (_label, prompt) => {
    const r = await runHook(prompt)
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('')
    expect(dispatches()).toHaveLength(0)
    expect(sends()).toHaveLength(0)
  })

  it('dashboard unreachable + builtin command: one-line error reply, still blocked (exit 2)', async () => {
    const r = await runHook(channel('/status'), 'http://127.0.0.1:1')
    expect(r.code).toBe(2)
    expect(r.stdout).toBe('')
    const s = sends()
    expect(s).toHaveLength(1)
    expect(s[0].text).toMatch(/^Nem futott: \/status, mert a dashboard nem érhető el/)
    expect(s[0].text).not.toContain('bot-tok')
  })

  it('dashboard unreachable + a command from a topic: the error reply goes back into the topic', async () => {
    const r = await runHook(channel('/status', TOPIC_ATTRS), 'http://127.0.0.1:1')
    expect(r.code).toBe(2)
    expect(sends()).toEqual([{ chat_id: '42', text: expect.stringMatching(/^Nem futott: \/status, mert a dashboard nem érhető el/), message_thread_id: 12 }])
  })

  it('dashboard answers 500 + builtin command: error reply names the HTTP status, blocked', async () => {
    dispatchReply = () => ({ status: 500, body: { error: 'boom' } })
    const r = await runHook(channel('/queue'))
    expect(r.code).toBe(2)
    expect(sends()[0].text).toContain('HTTP 500')
  })

  it('dashboard unreachable + unknown /word: passed to the model (exit 0), nothing sent', async () => {
    const r = await runHook(channel('/ujchat'), 'http://127.0.0.1:1')
    expect(r.code).toBe(0)
    expect(sends()).toHaveLength(0)
  })

  it('dashboard unreachable + /options on Telegram: passed to the model as before (a Discord-only command, review #2789)', async () => {
    const r = await runHook(channel('/options'), 'http://127.0.0.1:1')
    expect(r.code).toBe(0)
    expect(sends()).toHaveLength(0)
  })

  it('a sub-agent session: every command still dispatches, mainSession:false in the body', async () => {
    // ELSOKOR922 fix-forward (3): the hook no longer decides read/write
    // itself -- it always dispatches and tells the server which session it
    // is; the server (dispatchForChat, commands-dispatch-route.test.ts)
    // decides whether a WRITE runs or gets refused. This test only checks
    // the hook's own contract: it dispatches (0 model tokens) and relays
    // whatever the (stubbed) server answers, for reads and writes alike.
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['ok'] } })
    let r = await runHook(channel('/status'), base, 'nova')
    expect(r.code).toBe(2)
    expect(dispatches()[0].body).toEqual({ text: '/status', chatId: '42', mainSession: false, deferWrites: true, forwarded: false, messageId: '7' })
    expect(sends()).toHaveLength(1)
    r = await runHook(channel('/usage'), base, 'nova')
    expect(r.code).toBe(2)
    expect(dispatches()[1].body).toEqual({ text: '/usage', chatId: '42', mainSession: false, deferWrites: true, forwarded: false, messageId: '7' })
    expect(sends()).toHaveLength(2)
  })
  // ELSOKOR922 Phase 7 A-smoke: a write checked from inside the hook always
  // saw its own live turn as "pane-busy". The server answers `deferred`; the
  // hook exits at once, and a detached watcher re-sends the command exactly
  // once, after THIS hook process has exited.
  it('a deferred write: hook exits without replying, the watcher re-sends once after the hook exits', async () => {
    dispatchReply = (body) => body.deferWrites
      ? { status: 200, body: { handled: true, outcome: 'deferred', replies: [] } }
      : { status: 200, body: { handled: true, outcome: 'ran', replies: ['átváltva'] } }
    const seen = watcherDoneCount('/model')
    const exitedAt = await runHook(channel('/model opus 5m')).then(r => { expect(r.code).toBe(2); return Date.now() })
    expect(sends()).toHaveLength(0)
    const deadline = Date.now() + 5000
    while (sends().length === 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 50))
    expect(sends()).toEqual([{ chat_id: '42', text: 'átváltva' }])
    const d = dispatches()
    expect(d).toHaveLength(2)
    expect(d[0].body.deferWrites).toBe(true)
    expect(d[1].body).toEqual({ text: '/model opus 5m', chatId: '42', mainSession: true, deferWrites: false, forwarded: false, messageId: '7' })
    expect(Date.now() - exitedAt).toBeGreaterThanOrEqual(400) // the settle wait ran after the exit
    await waitForWatcherDone('/model', seen)
  })

  it('the main session dispatches with mainSession:true', async () => {
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['ok'] } })
    const r = await runHook(channel('/status'), base, 'marveen')
    expect(r.code).toBe(2)
    expect(dispatches()[0].body).toEqual({ text: '/status', chatId: '42', mainSession: true, deferWrites: true, forwarded: false, messageId: '7' })
  })

  it('clears a telegram_progress placeholder posted for the blocked turn', async () => {
    mkdirSync(join(stateDir, 'progress'), { recursive: true })
    writeFileSync(join(stateDir, 'progress', 'sid-1.json'), JSON.stringify([{ chat_id: '42', message_id: 99 }]))
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['ok'] } })
    await runHook(channel('/help'))
    expect(calls.some(c => c.path === '/botbot-tok/deleteMessage' && c.body.message_id === 99)).toBe(true)
  })

  // ELSOKOR922 Phase 7 A-smoke: "Dolgozom rajta..." hung after a /model. The
  // two UserPromptSubmit hooks run in parallel; when this one cleared BEFORE
  // telegram_progress.py stored its placeholder, nothing was left to delete it.
  // The handshake: this hook leaves a marker; progress looks for it after it
  // stores, and removes its own placeholder.
  it('placeholder stored AFTER the command hook cleared: telegram_progress.py removes it via the marker', async () => {
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['ok'] } })
    await runHook(channel('/status', 'source="plugin:telegram:telegram" chat_id="42" message_id="31" user="owner"'))
    expect(existsSync(join(stateDir, 'progress', 'cmd-sid-1-31.handled'))).toBe(true)
    calls = []
    const code = await new Promise<number | null>((resolve) => {
      const p = spawn('python3', [join(ROOT, 'scripts', 'hooks', 'telegram_progress.py')], {
        env: { ...process.env, TELEGRAM_STATE_DIR: stateDir, TELEGRAM_API_BASE: base },
      })
      p.on('close', c => resolve(c))
      p.stdin.end(JSON.stringify({ prompt: channel('/status', 'source="plugin:telegram:telegram" chat_id="42" message_id="31" user="owner"'), session_id: 'sid-1' }))
    })
    expect(code).toBe(0)
    expect(calls.some(c => c.path === '/botbot-tok/sendMessage')).toBe(true)
    expect(calls.some(c => c.path === '/botbot-tok/deleteMessage' && c.body.message_id === 555)).toBe(true)
    expect(existsSync(join(stateDir, 'progress', 'sid-1.json'))).toBe(false)
    expect(existsSync(join(stateDir, 'progress', 'cmd-sid-1-31.handled'))).toBe(false)
  })

  it('an ordinary turn (no marker): telegram_progress.py keeps its placeholder for the Stop hook', async () => {
    calls = []
    await new Promise<void>((resolve) => {
      const p = spawn('python3', [join(ROOT, 'scripts', 'hooks', 'telegram_progress.py')], {
        env: { ...process.env, TELEGRAM_STATE_DIR: stateDir, TELEGRAM_API_BASE: base },
      })
      p.on('close', () => resolve())
      p.stdin.end(JSON.stringify({ prompt: channel('mesélj', 'source="plugin:telegram:telegram" chat_id="42" message_id="32" user="owner"'), session_id: 'sid-2' }))
    })
    expect(calls.some(c => c.path === '/botbot-tok/deleteMessage')).toBe(false)
    expect(JSON.parse(readFileSync(join(stateDir, 'progress', 'sid-2.json'), 'utf-8'))).toEqual([{ chat_id: '42', message_id: 555, src_mid: '32' }])
    rmSync(join(stateDir, 'progress', 'sid-2.json'), { force: true })
  })

  // The payloads without a topic, pinned before the topics support went in:
  // they must stay exactly these.
  it('no topic: the placeholder payload and the stored entry are exactly the plain-chat ones', async () => {
    calls = []
    await runProgress(channel('mesélj', 'source="plugin:telegram:telegram" chat_id="42" message_id="33" user="owner"'), 'sid-3')
    expect(calls.filter(c => c.path === '/botbot-tok/sendMessage').map(c => c.body))
      .toEqual([{ chat_id: '42', text: '✍️ Dolgozom rajta…', disable_notification: true }])
    expect(JSON.parse(readFileSync(join(stateDir, 'progress', 'sid-3.json'), 'utf-8'))).toEqual([{ chat_id: '42', message_id: 555, src_mid: '33' }])
    rmSync(join(stateDir, 'progress', 'sid-3.json'), { force: true })
  })

  it('a topic message: the placeholder goes into the topic and the entry remembers it', async () => {
    calls = []
    await runProgress(channel('mesélj', TOPIC_ATTRS), 'sid-4')
    expect(calls.filter(c => c.path === '/botbot-tok/sendMessage').map(c => c.body))
      .toEqual([{ chat_id: '42', text: '✍️ Dolgozom rajta…', disable_notification: true, message_thread_id: 12 }])
    expect(JSON.parse(readFileSync(join(stateDir, 'progress', 'sid-4.json'), 'utf-8'))).toEqual([{ chat_id: '42', message_id: 555, src_mid: '7', message_thread_id: 12 }])
    rmSync(join(stateDir, 'progress', 'sid-4.json'), { force: true })
  })

  // TELEGRAM_REACTIONS_ENABLED: an owner reaction arrives as a channel block tagged reaction="..." with no message_id.
  // It is no message to answer: no placeholder, and no pending entry for the Stop hook to demand a reply for.
  it('an owner reaction: no placeholder and no pending entry; next to a message in the same batch, only the message gets one', async () => {
    const REACTION_ATTRS = 'source="plugin:telegram:telegram" chat_id="42" user="owner" user_id="42" reaction="👍" reply_to_message_id="40" ts="2026-11-19T16:08:31.000Z"'
    calls = []
    await runProgress(channel('(reaction 👍)', REACTION_ATTRS), 'sid-5')
    expect(calls.filter(c => c.path === '/botbot-tok/sendMessage')).toEqual([])
    expect(existsSync(join(stateDir, 'progress', 'sid-5.json'))).toBe(false)
    calls = []
    await runProgress(channel('(reaction 👍)', REACTION_ATTRS) + '\n' + channel('és még valami', 'source="plugin:telegram:telegram" chat_id="42" message_id="41" user="owner"'), 'sid-6')
    expect(calls.filter(c => c.path === '/botbot-tok/sendMessage').map(c => c.body))
      .toEqual([{ chat_id: '42', text: '✍️ Dolgozom rajta…', disable_notification: true }])
    expect(JSON.parse(readFileSync(join(stateDir, 'progress', 'sid-6.json'), 'utf-8'))).toEqual([{ chat_id: '42', message_id: 555, src_mid: '41' }])
    rmSync(join(stateDir, 'progress', 'sid-6.json'), { force: true })
  })

  it('a command from a topic: the dispatch is unchanged, the answer goes back into the topic', async () => {
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['minden rendben'] } })
    const r = await runHook(channel('/status', TOPIC_ATTRS))
    expect(r.code).toBe(2)
    expect(dispatches()[0].body).toEqual({ text: '/status', chatId: '42', mainSession: true, deferWrites: true, forwarded: false, messageId: '7' })
    expect(sends()).toEqual([{ chat_id: '42', text: 'minden rendben', message_thread_id: 12 }])
  })

  it('a deferred write from a topic: the watcher re-sends into the topic', async () => {
    dispatchReply = (body) => body.deferWrites
      ? { status: 200, body: { handled: true, outcome: 'deferred', replies: [] } }
      : { status: 200, body: { handled: true, outcome: 'ran', replies: ['átváltva'] } }
    const seen = watcherDoneCount('/model')
    await runHook(channel('/model opus 5m', TOPIC_ATTRS))
    const deadline = Date.now() + 5000
    while (sends().length === 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 50))
    expect(sends()).toEqual([{ chat_id: '42', text: 'átváltva', message_thread_id: 12 }])
    await waitForWatcherDone('/model', seen)
  })

  it.each([
    ['a plain chat: the reply as before', channel('/model opus 5m'), {}],
    ['a topic: the reply goes back into it', channel('/model opus 5m', TOPIC_ATTRS), { message_thread_id: 12 }],
  ])('a deferred write whose watcher cannot start, %s', async (_label, prompt, topic) => {
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'deferred', replies: [] } })
    const spawnFailures = () => hookLog().filter(l => l.includes('deferred spawn failed: FileNotFoundError')).length
    const before = spawnFailures()
    const r = await runHook(prompt, base, 'marveen', [], {}, HOOK_WITHOUT_DEFERRED_SPAWN)
    expect(r.code).toBe(2)
    expect(spawnFailures()).toBe(before + 1)
    expect(sends()).toEqual([{ chat_id: '42', text: 'Nem futott: /model -- a késleltetett végrehajtás nem indult el. Napló: progress/commands-hook.log', ...topic }])
  })

  it('a malformed message_thread_id is ignored: the answer goes out as in a plain chat', async () => {
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['ok'] } })
    await runHook(channel('/status', 'source="plugin:telegram:telegram" chat_id="42" message_id="7" user="owner" message_thread_id="12x"'))
    expect(sends()).toEqual([{ chat_id: '42', text: 'ok' }])
  })

  it('BUILTIN_NAMES (the dashboard-down fallback) matches the registry builtins', () => {
    const src = readFileSync(HOOK, 'utf-8')
    const block = src.match(/BUILTIN_NAMES = frozenset\(\{([\s\S]*?)\}\)/)?.[1] ?? ''
    const names = new Set([...block.matchAll(/"([a-z_]+)"/g)].map(m => m[1]))
    clearCommandsForTest()
    registerBuiltinCommands()
    // a Discord-only entry (CommandSpec.channels) is not a Telegram command: DISCORD_ONLY_NAMES carries it
    const onTelegram = (e: { channels?: readonly string[] }) => !e.channels || e.channels.includes('telegram')
    const builtin = listCommands().filter(e => e.source !== 'custom')
    const runnable = new Set(builtin.filter(e => !e.planned && onTelegram(e)).map(e => e.name))
    const all = new Set(builtin.filter(onTelegram).map(e => e.name))
    for (const n of runnable) expect(names.has(n), `/${n} missing from BUILTIN_NAMES`).toBe(true)
    for (const n of names) expect(all.has(n), `/${n} is not a registry builtin`).toBe(true)
    const dcBlock = src.match(/DISCORD_ONLY_NAMES = frozenset\(\{([\s\S]*?)\}\)/)?.[1] ?? ''
    const dcNames = new Set([...dcBlock.matchAll(/"([a-z_]+)"/g)].map(m => m[1]))
    expect(dcNames).toEqual(new Set(builtin.filter(e => !onTelegram(e) && e.channels!.includes('discord')).map(e => e.name)))
  })

  it('one overall deadline: a hung dashboard AND a hung usage collector still end in a sent reply and a blocked turn, in time', async () => {
    // Review #1529 point 3: the steps' own limits (20 + 20 + 15 + 15 s) used to
    // add up past the 45 s registration timeout (/usage measured 55.1 s), and
    // a killed hook does not block, so /usage became a paid model turn. Scaled
    // down here: a 4 s deadline must hold with both steps hanging for good.
    dispatchHangs = true
    const usage = join(install, 'scripts', 'usage-collect.py')
    const saved = readFileSync(usage, 'utf-8')
    writeFileSync(usage, 'import time\ntime.sleep(60)\n')
    try {
      const t0 = Date.now()
      const r = await runHook(channel('/usage'), base, 'marveen', [], { MARVEEN_HOOK_DEADLINE_SEC: '4' })
      const took = Date.now() - t0
      expect(r.code).toBe(2)
      expect(took).toBeLessThan(5_500)
      const s = sends()
      expect(s).toHaveLength(1)
      expect(s[0].text).toMatch(/Nem sikerült lekérdezni a keret-állapotot/)
      expect(s[0].text).toMatch(/Nem futott: \/usage, mert a dashboard nem érhető el/)
    } finally {
      writeFileSync(usage, saved)
    }
  }, 30_000)

  it('the real deadline stays under the 45 s registration timeout, in both registrations', () => {
    const hook = readFileSync(HOOK, 'utf-8')
    const m = hook.match(/os\.environ\.get\("MARVEEN_HOOK_DEADLINE_SEC"\) or (\d+)\)/)
    expect(m).not.toBeNull()
    const deadline = Number(m![1])
    for (const f of [join(ROOT, '.claude', 'settings.json'), join(ROOT, 'templates', 'settings.json.template')]) {
      const line = readFileSync(f, 'utf-8').split('\n').findIndex(l => l.includes('marveen-commands.py'))
      const near = readFileSync(f, 'utf-8').split('\n').slice(line, line + 2).join('\n')
      const reg = Number(near.match(/"timeout": (\d+)/)![1])
      expect(deadline).toBeLessThanOrEqual(reg - 5)
    }
  })
})

// ELSOKOR922 Phase 7 A-smoke, live-measured 2026-09-22: this hook answers
// over the raw Bot API, never through the mcp__plugin_telegram_telegram__reply
// tool -- so ledger-outbound.py (the PostToolUse hook that closes the
// conversation-continuity ledger's "open question" on a real reply-tool call)
// never sees it. Without mark_answered(), EVERY hook-answered command stayed
// open forever, and ledger-live-drain.py (~every 2 min) surfaced it as lost
// and paid for a full model turn to answer it AGAIN -- measured live: /board
// and /context both got answered twice, once free (the hook) and once at
// full token cost (the drain), 3-20 minutes apart.
// --stop (Stop hook): a model hold that expired while the session was busy
// gets one revert retry when the turn ends. Ordinary turn ends cost nothing.
describe('marveen-commands.py --stop', () => {
  function runStop(agent = 'marveen'): Promise<number | null> {
    return new Promise((resolve) => {
      const p = spawn('python3', [RUN_HOOK, '--stop'], {
        env: { ...process.env, MARVEEN_INSTALL_DIR: install, MAIN_AGENT_ID: 'marveen', MARVEEN_AGENT_ID: agent, TELEGRAM_STATE_DIR: stateDir, MARVEEN_API_BASE: base },
      })
      p.on('close', code => resolve(code))
      p.stdin.end(JSON.stringify({ session_id: 'sid-1', hook_event_name: 'Stop' }))
    })
  }
  const holdFile = () => join(install, 'store', 'main-model-hold.json')
  const turnEnded = () => calls.filter(c => c.path === '/api/commands/turn-ended')

  it('an expired hold: the dashboard is told the turn ended; exit 0', async () => {
    writeFileSync(holdFile(), JSON.stringify({ model: 'm', revert_to: 'b', until: Date.now() - 60_000 }))
    try {
      expect(await runStop()).toBe(0)
      expect(turnEnded()).toHaveLength(1)
    } finally { rmSync(holdFile(), { force: true }) }
  })

  it('no hold, a hold not yet expired, or a sub-agent session: no call at all', async () => {
    expect(await runStop()).toBe(0)
    writeFileSync(holdFile(), JSON.stringify({ model: 'm', revert_to: 'b', until: Date.now() + 60_000 }))
    try {
      expect(await runStop()).toBe(0)
      writeFileSync(holdFile(), JSON.stringify({ model: 'm', revert_to: 'b', until: Date.now() - 60_000 }))
      expect(await runStop('nova')).toBe(0)
      expect(turnEnded()).toHaveLength(0)
    } finally { rmSync(holdFile(), { force: true }) }
  })
})

describe('marveen-commands.py: closes the conversation-continuity ledger', () => {
  function seedOpenQuestion(agentId: string, chatId: string, messageId: string, text: string) {
    const db = new Database(ledgerDb)
    db.exec(`CREATE TABLE IF NOT EXISTS conversation_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL, chat_id TEXT NOT NULL,
      direction TEXT NOT NULL CHECK(direction IN ('in','out')), message_id TEXT, text TEXT,
      ts TEXT, created_at INTEGER NOT NULL, attachment_kind TEXT, attachment_file_id TEXT,
      reply_to_message_id TEXT,
      UNIQUE(agent_id, chat_id, direction, message_id))`)
    // created_at is "now", not the past: isStillOpen() below only cares that
    // this row is the LATEST for the agent (it does not replicate the
    // live-drain's own 60s grace window, which is a separate, already-tested
    // concern in ledger-live-drain -- this file only proves the hook closes
    // what it answers).
    db.prepare(
      `INSERT INTO conversation_log (agent_id, chat_id, direction, message_id, text, ts, created_at)
       VALUES (?, ?, 'in', ?, ?, ?, ?)`,
    ).run(agentId, chatId, messageId, text, new Date().toISOString(), Math.floor(Date.now() / 1000))
    db.close()
  }

  function isStillOpen(agentId: string): boolean {
    const db = new Database(ledgerDb)
    try {
      const last = db.prepare(
        `SELECT id, created_at, direction FROM conversation_log WHERE agent_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`,
      ).get(agentId) as { id: number; created_at: number; direction: string } | undefined
      return last?.direction === 'in'
    } finally {
      db.close()
    }
  }

  it('a hook-answered command closes the open question (no later drain re-answer)', async () => {
    seedOpenQuestion('marveen', '42', 'oq-1', '/status')
    expect(isStillOpen('marveen')).toBe(true)
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['minden rendben'] } })
    const r = await runHook(channel('/status'), base, 'marveen')
    expect(r.code).toBe(2)
    expect(isStillOpen('marveen')).toBe(false)
  })

  it('a dashboard-down error reply also closes the open question', async () => {
    seedOpenQuestion('marveen', '42', 'oq-2', '/status')
    const r = await runHook(channel('/status'), 'http://127.0.0.1:1')
    expect(r.code).toBe(2)
    expect(isStillOpen('marveen')).toBe(false)
  })

  it('handled:false (passed to the model) leaves the ledger untouched -- the model answers through the real reply tool', async () => {
    seedOpenQuestion('marveen', '42', 'oq-3', '/kanban')
    const r = await runHook(channel('/kanban'), base, 'marveen')
    expect(r.code).toBe(0)
    expect(isStillOpen('marveen')).toBe(true)
  })
})

// CMDHOOKMIDROUND (ELSOKOR922 Phase 7, 2026-09-23): a command that arrives
// mid-turn never reaches UserPromptSubmit; the dashboard answers it from the
// transcript (src/web/midturn-commands.ts). The SessionStart branch tells the
// main session which commands those are, so it does not answer them again.
describe('marveen-commands.py --session-start', () => {
  it('main session: additionalContext names every registry command from the menu', async () => {
    const r = await runHook('', base, 'marveen', ['--session-start'])
    expect(r.code).toBe(0)
    const out = JSON.parse(r.stdout)
    expect(out.hookSpecificOutput.hookEventName).toBe('SessionStart')
    expect(out.hookSpecificOutput.additionalContext).toMatch(/NE válaszolj/)
    expect(out.hookSpecificOutput.additionalContext).toMatch(/A lista: \/gyors, \/status\./)
  })

  it('dashboard down: falls back to the builtin names, logs why, still exit 0', async () => {
    const r = await runHook('', 'http://127.0.0.1:1', 'marveen', ['--session-start'])
    expect(r.code).toBe(0)
    const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext as string
    expect(ctx).toMatch(/\/status/)
    expect(ctx).toMatch(/\/board/)
    expect(ctx).not.toMatch(/\/gyors/)
    const log = readFileSync(join(stateDir, 'progress', 'commands-hook.log'), 'utf-8')
    expect(log).toMatch(/session-start: command menu unavailable/)
  })

  it('a sub-agent session gets nothing (the watcher reads only the main transcript)', async () => {
    const r = await runHook('', base, 'samu', ['--session-start'])
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('')
  })
})

describe('marveen-commands.py reply logging (for the command harness)', () => {
  it('the answered line carries the reply text', async () => {
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['sor1\nsor2'] } })
    await runHook(channel('/status'))
    const log = hookLog().filter(l => l.includes('/status answered')).pop()
    expect(log).toMatch(/\/status answered \(ran\).* reply="sor1\\nsor2"$/)
  })
})

describe('marveen-commands.py send retry', () => {
  it('a transient Bot API failure is retried; the reply still goes out once', async () => {
    failSends = 2
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['ok'] } })
    const r = await runHook(channel('/runs'))
    expect(r.code).toBe(2)
    // two 502s, then the one that went out: the same message, three calls
    expect(sends()).toEqual([1, 2, 3].map(() => ({ chat_id: '42', text: 'ok' })))
    expect(readFileSync(join(stateDir, 'progress', 'commands-hook.log'), 'utf-8')).toMatch(/attempt 2\/3\)[^\n]*\n[^\n]*\/runs answered/)
  })

  it('three failures: gives up, logged, turn still blocked', async () => {
    failSends = 3
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['ok'] } })
    const r = await runHook(channel('/runs'))
    expect(r.code).toBe(2)
    expect(calls.filter(c => c.path === '/botbot-tok/sendMessage')).toHaveLength(3)
    expect(readFileSync(join(stateDir, 'progress', 'commands-hook.log'), 'utf-8')).toMatch(/sendMessage failed \(attempt 3\/3\)/)
  })
})

// A forwarded message carries forwarded="1" in the channel meta once the
// plugin patch runs (scripts/patch-telegram-plugin.py, elsokor922-fwd).
describe('marveen-commands.py forwarded messages', () => {
  it('forwards the flag to the dashboard, which decides; its refusal is sent and the turn blocked', async () => {
    dispatchReply = (b) => ({ status: 200, body: b.forwarded
      ? { handled: true, outcome: 'forwarded-refused', replies: ['Továbbított üzenetből nem futtatok parancsot: /model.'] }
      : { handled: true, outcome: 'ran', replies: ['x'] } })
    const r = await runHook(channel('/model opus keep', 'source="plugin:telegram:telegram" chat_id="42" message_id="9" user="owner" forwarded="1"'))
    expect(r.code).toBe(2)
    expect(dispatches()[0].body).toEqual({ text: '/model opus keep', chatId: '42', mainSession: true, deferWrites: true, forwarded: true, messageId: '9' })
    expect(sends()).toEqual([{ chat_id: '42', text: 'Továbbított üzenetből nem futtatok parancsot: /model.' }])
  })
})

// Measured on the test bot (2026-09-23): /new runs a soft clear that waits for
// the session restart and the wake nudge -- 26 s -- and the deferred re-send
// gave up at 20 s: a clear that WORKED was answered "a dashboard nem érhető el".
describe('marveen-commands.py deferred write, slow dashboard', () => {
  it('a timeout says "maybe it ran", never "the dashboard is down"', async () => {
    dispatchReply = (b) => b.deferWrites
      ? { status: 200, body: { handled: true, outcome: 'deferred', replies: [] } }
      : { status: 200, body: { handled: true, outcome: 'ran', replies: ['kész'] }, delayMs: 1500 }
    const seen = watcherDoneCount('/new')
    await runHook(channel('/new'), base, 'marveen', [], { MARVEEN_CMD_DEFERRED_TIMEOUT: '0.5' })
    const deadline = Date.now() + 6000
    while (sends().length === 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 50))
    expect(sends()).toEqual([{ chat_id: '42', text: '/new: elküldtem, de a dashboard 0 mp alatt sem válaszolt, lehet, hogy lefutott. Nézd meg /status-szal, mielőtt újra kiadod.' }])
    await waitForWatcherDone('/new', seen)
  })

  it('a slow but answering dashboard (1.5 s) gets its reply through at the default timeout', async () => {
    dispatchReply = (b) => b.deferWrites
      ? { status: 200, body: { handled: true, outcome: 'deferred', replies: [] } }
      : { status: 200, body: { handled: true, outcome: 'ran', replies: ['kész'] }, delayMs: 1500 }
    const seen = watcherDoneCount('/new')
    await runHook(channel('/new'))
    const deadline = Date.now() + 8000
    while (sends().length === 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 50))
    expect(sends()).toEqual([{ chat_id: '42', text: 'kész' }])
    expect(readFileSync(HOOK, 'utf-8')).toMatch(/MARVEEN_CMD_DEFERRED_TIMEOUT", "90"/)
    await waitForWatcherDone('/new', seen)
  })

  it('the detached re-send is not held to the hook deadline (Claude Code no longer waits on it)', async () => {
    dispatchReply = (b) => b.deferWrites
      ? { status: 200, body: { handled: true, outcome: 'deferred', replies: [] } }
      : { status: 200, body: { handled: true, outcome: 'ran', replies: ['kész'] }, delayMs: 1500 }
    const seen = watcherDoneCount('/new')
    await runHook(channel('/new'), base, 'marveen', [], { MARVEEN_HOOK_DEADLINE_SEC: '1' })
    const deadline = Date.now() + 8000
    while (sends().length === 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 50))
    expect(sends()).toEqual([{ chat_id: '42', text: 'kész' }])
    await waitForWatcherDone('/new', seen)
  })
})

describe('marveen-commands.py pass-through logging', () => {
  it('a slash word the registry does not know goes to the model AND leaves a log line', async () => {
    dispatchReply = () => ({ status: 200, body: { handled: false, outcome: 'unknown', replies: [] } })
    const r = await runHook(channel('/xyzproba'))
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('')
    expect(sends()).toEqual([])
    // its own line (FLAKYCMDLOG1006): another test's detached writer may append after it
    const own = hookLog().filter(l => l.includes('/xyzproba'))
    expect(own).toHaveLength(1)
    expect(own[0]).toMatch(/\/xyzproba: not a registry command \(unknown\), passed to the model chat=42/)
  })
})

describe('marveen-commands.py and "?"', () => {
  it('/usage ? gets the help only, no quota line in front', async () => {
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['/usage\n/usage [<nap>]: token'] } })
    const r = await runHook(channel('/usage ?'))
    expect(r.code).toBe(2)
    expect(sends()).toEqual([{ chat_id: '42', text: '/usage\n/usage [<nap>]: token' }])
  })
})

// DCEXT1111 F1s: the owner's Discord slash command. The Discord overlay hands it over as the same "/word" text with
// slash="1"; the hook dispatches it with provider "discord" and answers over the Discord REST API (the stub here).
describe('marveen-commands.py: Discord slash commands (DCEXT1111 F1s)', () => {
  const DOWNER = '290903699524550656'
  const DCHAT = '1438000000000000500'
  const OVERRIDES = () => join(install, 'store', ['config', 'overrides.json'].join('-'))
  let dcState = ''
  beforeAll(() => {
    dcState = mkdtempSync(join(tmpdir(), 'mcmd-dc-state-'))
    writeFileSync(join(dcState, '.env'), 'DISCORD_BOT_TOKEN=dc-tok\n')
  })
  afterAll(() => {
    rmSync(OVERRIDES(), { force: true })
    if (dcState) safeRmTmp(dcState)
  })
  beforeEach(() => { writeFileSync(OVERRIDES(), JSON.stringify({ DISCORD_OWNER_USER_ID: `${DOWNER} ` })) })

  const dcAttrs = (extra: string, user: string) =>
    `source="plugin:discord:discord" chat_id="${DCHAT}" message_id="1438000000000000088" user="zoli" user_id="${user}" ts="2026-11-15T10:00:00Z"${extra}`
  const dc = (body: string, extra = '', user = DOWNER) => channel(body, dcAttrs(extra, user))
  const run = (prompt: string) => runHook(prompt, base, 'marveen', [], { DISCORD_STATE_DIR: dcState, DISCORD_API_BASE: base, DISCORD_BOT_TOKEN: '' })
  const dcSends = () => calls.filter(c => c.path === `/channels/${DCHAT}/messages`).map(c => c.body)

  it('the owner\'s slash command: dispatched as discord with the user id, answered on Discord without pings, the turn blocked', async () => {
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['minden rendben'] } })
    const r = await run(dc('/status', ' slash="1"'))
    expect(r.code).toBe(2)
    expect(r.stdout).toBe('')
    expect(dispatches().map(d => d.body)).toEqual([{
      text: '/status', chatId: DCHAT, mainSession: true, deferWrites: false, forwarded: false,
      messageId: '1438000000000000088', provider: 'discord', userId: DOWNER,
    }])
    expect(dcSends()).toEqual([{ content: 'minden rendben', allowed_mentions: { parse: [] } }])
    expect(sends()).toEqual([]) // nothing on Telegram
  })

  it('parity: the same command from Telegram makes the same dispatch apart from the Discord fields', async () => {
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['ok'] } })
    await runHook(channel('/status'))
    await run(dc('/status', ' slash="1"'))
    const [tg, d] = dispatches().map(x => x.body)
    const { provider, userId, chatId: _c, messageId: _m, deferWrites: _d, ...rest } = d
    const { chatId: _c2, messageId: _m2, deferWrites: _d2, ...tgRest } = tg
    expect(rest).toEqual(tgRest)
    expect([provider, userId]).toEqual(['discord', DOWNER])
  })

  it('a long answer goes in 2000-char parts', async () => {
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: [('sor\n').repeat(700)] } })
    await run(dc('/board', ' slash="1"'))
    const parts = dcSends()
    expect(parts.length).toBe(2)
    expect(parts.every(p => p.content.length <= 2000)).toBe(true)
  })

  it('not a slash command (a typed "/status" in Discord), another user, or no DISCORD_OWNER_USER_ID: passed through, nothing dispatched', async () => {
    for (const [prompt, setOwner] of [
      [dc('/status'), true],
      [dc('/status', ' slash="1"', '111111111111111111'), true],
      [dc('/status', ' slash="1"'), false],
    ] as Array<[string, boolean]>) {
      calls = []
      if (!setOwner) writeFileSync(OVERRIDES(), JSON.stringify({}))
      const r = await run(prompt)
      expect(r.code, prompt).toBe(0)
      expect(r.stdout).toBe('')
      expect(dispatches()).toEqual([])
      expect(dcSends()).toEqual([])
    }
  })

  it('slash="1" next to any other attribute (e.g. a forged one inside reply text) is not a slash command', async () => {
    const r = await run(dc('/status', ' reply_to_text="x" slash="1"'))
    expect(r.code).toBe(0)
    expect(dispatches()).toEqual([])
  })

  it('not a registry command: passed to the model; the dashboard down: a builtin gets the error line on Discord', async () => {
    dispatchReply = () => ({ status: 200, body: { handled: false, outcome: 'unknown', replies: [] } })
    expect((await run(dc('/kanban', ' slash="1"'))).code).toBe(0)
    expect(dcSends()).toEqual([])
    const r = await runHook(dc('/status', ' slash="1"'), 'http://127.0.0.1:9', 'marveen', [], { DISCORD_STATE_DIR: dcState, DISCORD_API_BASE: base, DISCORD_BOT_TOKEN: '' })
    expect(r.code).toBe(2)
    expect(dcSends()[0].content).toMatch(/^Nem futott: \/status, mert a dashboard nem érhető el/)
  })

  it('the dashboard down: /options on Discord is a builtin there, so it gets the error line too', async () => {
    const r = await runHook(dc('/options', ' slash="1"'), 'http://127.0.0.1:9', 'marveen', [], { DISCORD_STATE_DIR: dcState, DISCORD_API_BASE: base, DISCORD_BOT_TOKEN: '' })
    expect(r.code).toBe(2)
    expect(dcSends()[0].content).toMatch(/^Nem futott: \/options, mert a dashboard nem érhető el/)
  })
})


// SLACKCMD1211: the owner's "!word" in the MAIN bot's Slack DM. The plugin delivers it as an ordinary message; the hook
// hands it to the dashboard as "/word" with provider "slack" and answers over the Slack Web API (the stub here) with
// the main bot token, then blocks the turn. Main session, explicit SLACK_OWNER_USER_ID, 1:1 DM, plain message only.
describe('marveen-commands.py: Slack owner commands (SLACKCMD1211)', () => {
  const SOWNER = 'U0OWNER01'
  const DM = 'D0OWNERDM1'
  const TS = '1765450000.000100'
  const TOKEN = 'xoxb-hk7Qz9' // below the secret-gate's token shape on purpose
  const OVERRIDES = () => join(install, 'store', ['config', 'overrides.json'].join('-'))
  let slState = ''
  beforeAll(() => {
    slState = mkdtempSync(join(tmpdir(), 'mcmd-slack-state-'))
    writeFileSync(join(slState, '.env'), `SLACK_BOT_TOKEN=${TOKEN}\n`)
  })
  afterAll(() => {
    rmSync(OVERRIDES(), { force: true })
    if (slState) safeRmTmp(slState)
  })
  beforeEach(() => {
    writeFileSync(OVERRIDES(), JSON.stringify({ SLACK_OWNER_USER_ID: ` ${SOWNER}` }))
    slackPostReply = () => ({ ok: true, ts: '1765450099.000200' })
    slackDeleteReply = () => ({ ok: true })
  })

  const slAttrs = (o: { chat?: string; user?: string; ts?: string; extra?: string } = {}) =>
    `source="plugin:slack-channel:slack" chat_id="${o.chat ?? DM}" message_id="${o.ts ?? TS}" user_id="${o.user ?? SOWNER}" user="Péter" ts="${o.ts ?? TS}"${o.extra ?? ''}`
  const sl = (body: string, o: Parameters<typeof slAttrs>[0] = {}) => channel(body, slAttrs(o))
  const env = { SLACK_STATE_DIR: '', SLACK_API_BASE: '' }
  const run = (prompt: string, agent = 'marveen', apiBase = base, args: string[] = [], extra: Record<string, string> = {}) =>
    runHook(prompt, apiBase, agent, args, { ...env, SLACK_STATE_DIR: slState, SLACK_API_BASE: base, ...extra })
  const posts = () => calls.filter(c => c.path === '/chat.postMessage')
  const slackLog = () => { try { return readFileSync(join(slState, 'progress', 'commands-hook.log'), 'utf-8') } catch { return '' } }

  it('the owner\'s !status in the DM: dispatched as slack, answered in the DM with the main bot token, the turn blocked', async () => {
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['minden rendben'] } })
    const r = await run(sl('!status'))
    expect(r.code).toBe(2)
    expect(r.stdout).toBe('')
    expect(dispatches().map(d => d.body)).toEqual([{
      text: '/status', chatId: DM, mainSession: true, deferWrites: true, forwarded: false, messageId: TS,
      provider: 'slack', userId: SOWNER, threadTs: null,
    }])
    expect(posts().map(p => p.body)).toEqual([{ channel: DM, text: 'minden rendben', mrkdwn: false, unfurl_links: false, unfurl_media: false }])
    expect(posts()[0].auth).toBe(`Bearer ${TOKEN}`)
    expect(sends()).toEqual([]) // nothing on Telegram
  })

  it('parity: the same command from Telegram makes the same dispatch apart from the Slack fields', async () => {
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['ok'] } })
    await runHook(channel('/status'))
    await run(sl('!status'))
    const [tg, s] = dispatches().map(x => x.body)
    const { provider, userId, threadTs, chatId: _c, messageId: _m, ...rest } = s
    const { chatId: _c2, messageId: _m2, ...tgRest } = tg
    expect(rest).toEqual(tgRest)
    expect([provider, userId, threadTs]).toEqual(['slack', SOWNER, null])
  })

  it('a literal /word delivered as text takes the same path; arguments ride along unchanged', async () => {
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['ok'] } })
    expect((await run(sl('/usage 3'))).code).toBe(2)
    expect((await run(sl('!board w me'))).code).toBe(2)
    expect(dispatches().map(d => d.body.text)).toEqual(['/usage 3', '/board w me'])
  })

  it('a command in a thread of the DM: the thread rides along and the answer goes back into it', async () => {
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['ok'] } })
    await run(sl('!queue', { extra: ' thread_ts="1765440000.000100"' }))
    expect(dispatches()[0].body.threadTs).toBe('1765440000.000100')
    expect(posts().map(p => p.body.thread_ts)).toEqual(['1765440000.000100'])
  })

  it('the reply is Slack-escaped plain text, in parts of at most 3500 characters', async () => {
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['<@U999> & <!channel>\n' + 'sor\n'.repeat(1200)] } })
    await run(sl('!board'))
    const parts = posts().map(p => p.body.text as string)
    expect(parts.length).toBe(2)
    expect(parts[0].startsWith('&lt;@U999&gt; &amp; &lt;!channel&gt;')).toBe(true)
    expect(parts.join('')).not.toMatch(/<[@!#]/)
  })

  it.each([
    ['another Slack user (a team member, or a bot user)', () => sl('!status', { user: 'U0SOMEONE' })],
    ['a channel', () => sl('!status', { chat: 'C0CHANNEL1' })],
    ['a group DM', () => sl('!status', { chat: 'G0GROUPDM1' })],
    ['a message with an attachment', () => sl('!status', { extra: ' attachment_count="1"' })],
    ['an answer-button press', () => sl('!status', { extra: ' via="answer_button"' })],
    ['a second line', () => sl('!status\nés még valami')],
    ['two messages in one prompt', () => sl('!status') + '\n' + sl('szia', { ts: '1765450001.000100' })],
    ['plain text', () => sl('mi a helyzet?')],
    ['"! status" with a space', () => sl('! status')],
    // review F5: over 64 KiB as the hook's ASCII JSON, it used to come back as "the dashboard is down", turn blocked
    ['a body over 4096 characters', () => sl('!board ' + '\u{1F600}'.repeat(6000))],
  ])('passed through untouched, nothing dispatched or sent: %s', async (_label, prompt) => {
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['x'] } })
    const r = await run(prompt())
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('')
    expect(dispatches()).toEqual([])
    expect(posts()).toEqual([])
  })

  it('no SLACK_OWNER_USER_ID (or a malformed one): passed through; the allowFrom file is never a fallback', async () => {
    mkdirSync(join(slState), { recursive: true })
    writeFileSync(join(slState, 'access.json'), JSON.stringify({ dmPolicy: 'allowlist', allowFrom: [SOWNER] }))
    try {
      for (const ov of [{}, { SLACK_OWNER_USER_ID: '' }, { SLACK_OWNER_USER_ID: 'péter' }]) {
        calls = []
        writeFileSync(OVERRIDES(), JSON.stringify(ov))
        const r = await run(sl('!status'))
        expect(r.code, JSON.stringify(ov)).toBe(0)
        expect(dispatches()).toEqual([])
      }
    } finally { rmSync(join(slState, 'access.json'), { force: true }) }
  })

  it('a sub-agent session: its Slack DM is unchanged in v1 (passed through, nothing dispatched)', async () => {
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['x'] } })
    const r = await run(sl('!status'), 'nova')
    expect(r.code).toBe(0)
    expect(dispatches()).toEqual([])
  })

  it('"!status" from Telegram is NOT a command (the Telegram path is unchanged): passed through', async () => {
    const r = await runHook(channel('!status'))
    expect(r.code).toBe(0)
    expect(dispatches()).toEqual([])
  })

  it('not a registry command on the dashboard: passed to the model, logged', async () => {
    dispatchReply = () => ({ status: 200, body: { handled: false, outcome: 'unknown', replies: [] } })
    const r = await run(sl('!fontos'))
    expect(r.code).toBe(0)
    expect(posts()).toEqual([])
    expect(slackLog()).toMatch(/slack \/fontos: not a registry command \(unknown\), passed to the model/)
  })

  it('the server\'s one-line refusal of a write (switch off / no read-back) is sent on Slack and the turn blocked', async () => {
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'slack-writes-off', replies: ['!model Slackről most nem fut'] } })
    const r = await run(sl('!model opus 2h'))
    expect(r.code).toBe(2)
    expect(posts().map(p => p.body.text)).toEqual(['!model Slackről most nem fut'])
  })

  it('a deferred write: the hook exits, the watcher re-sends it ONCE as a Slack command and answers on Slack', async () => {
    dispatchReply = (body) => body.deferWrites
      ? { status: 200, body: { handled: true, outcome: 'deferred', replies: [] } }
      : { status: 200, body: { handled: true, outcome: 'ran', replies: ['átváltva'] } }
    const seenLine = () => slackLog().split('\n').filter(l => l.includes('/model deferred write answered')).length
    const seen = seenLine()
    const r = await run(sl('!model opus 2h', { extra: ' thread_ts="1765440000.000100"' }))
    expect(r.code).toBe(2)
    const deadline = Date.now() + 6000
    while (seenLine() === seen && Date.now() < deadline) await new Promise(res => setTimeout(res, 50))
    const d = dispatches()
    expect(d).toHaveLength(2)
    expect(d[1].body).toEqual({
      text: '/model opus 2h', chatId: DM, mainSession: true, deferWrites: false, forwarded: false, messageId: TS,
      provider: 'slack', userId: SOWNER, threadTs: '1765440000.000100',
    })
    expect(posts().map(p => [p.body.channel, p.body.text, p.body.thread_ts])).toEqual([[DM, 'átváltva', '1765440000.000100']])
    expect(sends()).toEqual([])
  })

  // Review F1: the chat comes from the prompt; the dashboard decides whether it is the owner's IM.
  it('the dashboard does not confirm the chat as the owner\'s IM: passed through, nothing posted there', async () => {
    for (const outcome of ['not-owner-dm', 'owner-dm-unverified']) {
      calls = []
      dispatchReply = () => ({ status: 200, body: { handled: false, outcome, replies: [] } })
      const r = await run(sl('!usage', { chat: 'D0OTHERDM9' }))
      expect(r.code, outcome).toBe(0)
      expect(r.stdout).toBe('')
      expect(dispatches().map(d => d.body.chatId)).toEqual(['D0OTHERDM9'])
      expect(posts()).toEqual([])
    }
  })

  it('dashboard down, !usage: only the content-free line, no local quota text (the chat is not confirmed)', async () => {
    const r = await run(sl('!usage'), 'marveen', 'http://127.0.0.1:9')
    expect(r.code).toBe(2)
    expect(posts().map(p => p.body.text)).toHaveLength(1)
    expect(posts()[0].body.text).toMatch(/^Nem futott: .usage, mert a dashboard nem érhető el/)
    expect(posts()[0].body.text).not.toMatch(/5 órás|keret/)
  })

  it('dashboard down: a builtin gets the one-line error on Slack, blocked; an unknown word goes to the model', async () => {
    let r = await run(sl('!status'), 'marveen', 'http://127.0.0.1:9')
    expect(r.code).toBe(2)
    // review F4: named as typed on Slack, and the log named as the Slack state dir's (no path into Slack)
    expect(posts()[0].body.text).toMatch(/^Nem futott: !status, mert a dashboard nem érhető el \(\w+\)\. A parancs nem ment tovább a modellhez\. Napló: progress\/commands-hook\.log \(a Slack-csatorna állapotmappájában\)$/)
    expect(posts()[0].body.text).not.toContain(slState)
    calls = []
    r = await run(sl('!fontos'), 'marveen', 'http://127.0.0.1:9')
    expect(r.code).toBe(0)
    expect(posts()).toEqual([])
  })

  it('a deferred write whose watcher cannot start: the line names !model, on Slack', async () => {
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'deferred', replies: [] } })
    const r = await runHook(sl('!model opus 2h'), base, 'marveen', [], { ...env, SLACK_STATE_DIR: slState, SLACK_API_BASE: base }, HOOK_WITHOUT_DEFERRED_SPAWN)
    expect(r.code).toBe(2)
    expect(posts().map(p => p.body.text)).toEqual(['Nem futott: !model -- a késleltetett végrehajtás nem indult el. Napló: progress/commands-hook.log (a Slack-csatorna állapotmappájában)'])
    expect(sends()).toEqual([])
  })

  it('a deferred write the dashboard does not answer in time: "maybe it ran", with !model and !status', async () => {
    dispatchReply = (b) => b.deferWrites
      ? { status: 200, body: { handled: true, outcome: 'deferred', replies: [] } }
      : { status: 200, body: { handled: true, outcome: 'ran', replies: ['kész'] }, delayMs: 1500 }
    const seenLine = () => slackLog().split('\n').filter(l => l.includes('/model deferred write answered')).length
    const seen = seenLine()
    await run(sl('!model opus 2h'), 'marveen', base, [], { MARVEEN_CMD_DEFERRED_TIMEOUT: '0.5' })
    const deadline = Date.now() + 6000
    while (seenLine() === seen && Date.now() < deadline) await new Promise(res => setTimeout(res, 50))
    expect(posts().map(p => p.body.text)).toEqual(['!model: elküldtem, de a dashboard 0 mp alatt sem válaszolt, lehet, hogy lefutott. Nézd meg !status-szal, mielőtt újra kiadod.'])
  })

  it('a transient Slack failure is retried; a hard error (channel_not_found) is not', async () => {
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['ok'] } })
    let n = 0
    slackPostReply = () => (++n === 1 ? { ok: false, error: 'ratelimited' } : { ok: true, ts: '1' })
    await run(sl('!runs'))
    expect(posts()).toHaveLength(2)
    calls = []
    slackPostReply = () => ({ ok: false, error: 'channel_not_found' })
    const r = await run(sl('!runs'))
    expect(r.code).toBe(2)
    expect(posts()).toHaveLength(1)
    expect(slackLog()).toMatch(/slack send rejected \(attempt 1\/3\): channel_not_found/)
  })

  it('the slack_progress placeholder for this message is deleted; another message\'s entry stays', async () => {
    mkdirSync(join(slState, 'progress'), { recursive: true })
    const other = { chat_id: DM, ts: '1765440001.000001', src_ts: '1765440000.000001' }
    writeFileSync(join(slState, 'progress', 'sid-1.json'), JSON.stringify([{ chat_id: DM, ts: '1765450099.000200', src_ts: TS }, other]))
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['ok'] } })
    await run(sl('!help'))
    expect(calls.filter(c => c.path === '/chat.delete').map(c => c.body)).toEqual([{ channel: DM, ts: '1765450099.000200' }])
    expect(JSON.parse(readFileSync(join(slState, 'progress', 'sid-1.json'), 'utf-8'))).toEqual([other])
    rmSync(join(slState, 'progress', 'sid-1.json'), { force: true })
  })

  it('a delete that fails retryably stays, marked "replied" (no delivery demand later); a gone one is dropped', async () => {
    mkdirSync(join(slState, 'progress'), { recursive: true })
    const p = join(slState, 'progress', 'sid-1.json')
    writeFileSync(p, JSON.stringify([{ chat_id: DM, ts: '1765450099.000200', src_ts: TS }]))
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['ok'] } })
    slackDeleteReply = () => ({ ok: false, error: 'ratelimited' })
    await run(sl('!help'))
    expect(JSON.parse(readFileSync(p, 'utf-8'))).toEqual([{ chat_id: DM, ts: '1765450099.000200', src_ts: TS, replied: true }])
    slackDeleteReply = () => ({ ok: false, error: 'message_not_found' })
    await run(sl('!help'))
    expect(existsSync(p)).toBe(false)
  })

  it('placeholder stored AFTER the command hook cleared: slack_progress.py removes it via the marker', async () => {
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['ok'] } })
    const ts2 = '1765450005.000500'
    await run(sl('!status', { ts: ts2 }))
    expect(existsSync(join(slState, 'progress', `cmd-sid-1-${ts2}.handled`))).toBe(true)
    calls = []
    const code = await new Promise<number | null>((resolve) => {
      const p = spawn('python3', [join(ROOT, 'scripts', 'hooks', 'slack_progress.py')], {
        env: { ...process.env, SLACK_STATE_DIR: slState, SLACK_API_BASE: base },
      })
      p.on('close', c => resolve(c))
      p.stdin.end(JSON.stringify({ prompt: sl('!status', { ts: ts2 }), session_id: 'sid-1' }))
    })
    expect(code).toBe(0)
    expect(posts()).toHaveLength(1) // the placeholder went up...
    expect(calls.filter(c => c.path === '/chat.delete').map(c => c.body)).toEqual([{ channel: DM, ts: '1765450099.000200' }]) // ...and came down
    expect(existsSync(join(slState, 'progress', 'sid-1.json'))).toBe(false)
    expect(existsSync(join(slState, 'progress', `cmd-sid-1-${ts2}.handled`))).toBe(false)
  })

  it('an ordinary Slack turn (no marker): slack_progress.py keeps its placeholder for the Stop hook', async () => {
    const code = await new Promise<number | null>((resolve) => {
      const p = spawn('python3', [join(ROOT, 'scripts', 'hooks', 'slack_progress.py')], {
        env: { ...process.env, SLACK_STATE_DIR: slState, SLACK_API_BASE: base },
      })
      p.on('close', c => resolve(c))
      p.stdin.end(JSON.stringify({ prompt: sl('mesélj', { ts: '1765450007.000700' }), session_id: 'sid-7' }))
    })
    expect(code).toBe(0)
    expect(calls.some(c => c.path === '/chat.delete')).toBe(false)
    expect(JSON.parse(readFileSync(join(slState, 'progress', 'sid-7.json'), 'utf-8'))).toEqual([{ chat_id: DM, ts: '1765450099.000200', src_ts: '1765450007.000700' }])
    rmSync(join(slState, 'progress', 'sid-7.json'), { force: true })
  })

  it('the bot token never reaches a log line, an argument or the dispatch body', async () => {
    dispatchReply = () => ({ status: 200, body: { handled: true, outcome: 'ran', replies: ['ok'] } })
    slackPostReply = () => ({ ok: false, error: 'invalid_auth' })
    await run(sl('!status'))
    await run(sl('!status'), 'marveen', 'http://127.0.0.1:9')
    const logs = [slackLog(), (() => { try { return readFileSync(join(slState, 'progress', 'debug.log'), 'utf-8') } catch { return '' } })()].join('\n')
    expect(logs).not.toContain(TOKEN)
    expect(JSON.stringify(dispatches())).not.toContain(TOKEN)
    expect(readFileSync(HOOK, 'utf-8')).not.toMatch(/argv.*SLACK_BOT_TOKEN|SLACK_BOT_TOKEN.*argv/)
  })
})
