// A SOUL.md run is a guest in the fast session, where short requests expect an answer in seconds. This file runs the
// real queue (runBesideWorker, runViaWorker and the per-session lock) against stand-in sessions, on a fake clock, and
// pins how long a run that hangs may hold the short requests up.
import { rmSync, writeFileSync } from 'node:fs'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Set before the module reads them: the worker homes and HOME itself are temporary, nothing of the machine is touched.
const tmp = await vi.hoisted(async () => {
  const { mkdtempSync: mk } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mk(join(tmpdir(), 'worker-beside-'))
  Object.assign(process.env, {
    HOME: dir, MARVEEN_WORKER_DIR: join(dir, 'slow'), MARVEEN_WORKER_DIR_FAST: join(dir, 'fast'),
    MARVEEN_WORKER_SESSION: 't-slow', MARVEEN_WORKER_SESSION_FAST: 't-fast', MARVEEN_ALLOW_SECOND_INSTANCE_SERVICES: '1',
  })
  for (const key of ['MARVEEN_WORKER_MODEL_FAST', 'WORKER_MODEL_FAST', 'WORKER_OAUTH_TOKEN_FILE', 'WORKER_OAUTH_TOKEN_FILE_FAST', 'WEB_ONLY']) process.env[key] = ''
  return dir
})

const MIN = 60_000
const IDLE = ['', '─'.repeat(80), '❯ ', '─'.repeat(80), '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n')
const LOGGED_OUT = '\n  Please run /login\n\n❯ '

/** What the fast session does: `answerAfter` a prompt (never = it hangs), and what its screen shows at a given time. */
const fast = { answerAfter: (_text: string): number | null => 50, pane: () => IDLE, ready: () => true }
const sent: Array<{ session: string; text: string; at: number }> = []
const alerts: string[] = []
const restarts: string[] = []
let t0 = 1_800_000_000_000
const now = () => Date.now() - t0

vi.mock('node:child_process', async (orig) => ({
  ...(await orig<typeof import('node:child_process')>()),
  execFileSync: (_file: string, args: string[]) => { if (args[0] === 'kill-session') restarts.push(args[args.length - 1]); return '' },
}))
vi.mock('../notify.js', () => ({ notifyChannel: async (text: string) => { alerts.push(text) } }))
vi.mock('../web/claude-credentials.js', async (orig) => ({ ...(await orig<object>()), readClaudeCodeOauthJson: () => null }))
vi.mock('../web/session-send-lock.js', async (orig) => ({
  ...(await orig<object>()),
  withSessionSendLock: async (_s: string, _h: null, _m: string, fn: () => Promise<void>) => { await fn(); return { failedOpen: false } },
}))
vi.mock('../web/agent-process.js', async (orig) => ({
  ...(await orig<object>()),
  sessionExistsOnHost: () => true,
  capturePane: (session: string) => (session === 't-fast' ? fast.pane() : IDLE),
  isSessionReadyForPrompt: async (session: string) => (session === 't-fast' ? fast.ready() : true),
  sendPromptToSession: async (session: string, text: string) => {
    sent.push({ session, text, at: now() })
    const wait = session === 't-fast' ? fast.answerAfter(text) : 50
    const [out, done] = [/(\S+\.out)(?:\s|$)/, /(\S+\.done)(?:\s|$)/].map((rx) => rx.exec(text)![1])
    if (wait !== null) setTimeout(() => { writeFileSync(out, `from ${session}`); writeFileSync(done, 'done') }, wait)
    return 'sent'
  },
}))
const { BESIDE_LIMIT_MS, runBesideWorker, runViaWorker } = await import('../web/agent-worker.js')

/** Notes when an answer came, on the fake clock. */
const timed = (p: ReturnType<typeof runViaWorker>) => p.then((r) => ({ ...r, at: now() }))
/** What clearing the session, typing and the polls may add to a limit. */
const SLACK = 20_000

beforeEach(() => {
  // A new day for each test: the stuck alert goes out once an hour, so one test would hide the next one's.
  t0 += 24 * 60 * MIN
  vi.useFakeTimers({ now: t0 })
  sent.length = alerts.length = restarts.length = 0
  Object.assign(fast, { answerAfter: () => 50, pane: () => IDLE, ready: () => true })
})
afterEach(() => { vi.useRealTimers() })
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

/** A SOUL.md run and, right behind it in the same queue, a short request; both with the default 20 minutes. */
async function soulThenShort() {
  const soul = timed(runBesideWorker('write the SOUL', 20 * MIN))
  const short = timed(runViaWorker('what time is it?', 20 * MIN, 'fast'))
  await vi.advanceTimersByTimeAsync(45 * MIN)
  return { soul: await soul, short: await short }
}
const hangsOnSoul = (text: string) => (text.includes('SOUL') ? null : 50)

describe('a SOUL.md run in the fast queue, with a short request behind it', () => {
  it('that works: both are answered there, in turn, within seconds', async () => {
    const { soul, short } = await soulThenShort()
    expect([soul.text, short.text]).toEqual(['from t-fast', 'from t-fast'])
    expect(short.at).toBeLessThan(SLACK)
  })

  it('that hangs: the short request waits for the short limit, not for the 20 minutes', async () => {
    fast.answerAfter = hangsOnSoul
    const { soul, short } = await soulThenShort()
    expect(short.text).toBe('from t-fast')
    expect(short.at).toBeGreaterThanOrEqual(BESIDE_LIMIT_MS)
    expect(short.at).toBeLessThan(BESIDE_LIMIT_MS + SLACK)
    // The SOUL.md is not lost: the slow session writes it.
    expect(soul.text).toBe('from t-slow')
    expect(soul.at).toBeLessThan(BESIDE_LIMIT_MS + SLACK)
  })

  it('that loses its login and hangs again on the retry: both tries share the one limit', async () => {
    fast.answerAfter = hangsOnSoul
    fast.pane = () => (now() > 2 * MIN && now() < 2 * MIN + 2_000 ? LOGGED_OUT : IDLE)
    const { soul, short } = await soulThenShort()
    expect(sent.filter((s) => s.session === 't-fast' && s.text.includes('SOUL'))).toHaveLength(2)
    expect(short.text).toBe('from t-fast')
    expect(short.at).toBeLessThan(BESIDE_LIMIT_MS + SLACK)
    expect(soul.text).toBe('from t-slow')
  })

  it('that loses its login when the limit is used up: the session is repaired for the next one, the run is not tried again', async () => {
    fast.answerAfter = hangsOnSoul
    fast.pane = () => (now() > BESIDE_LIMIT_MS - 1_000 && now() < BESIDE_LIMIT_MS + 5_000 ? LOGGED_OUT : IDLE)
    const { soul, short } = await soulThenShort()
    expect(sent.filter((s) => s.session === 't-fast' && s.text.includes('SOUL'))).toHaveLength(1)
    expect(restarts).toHaveLength(1)
    expect(alerts).toEqual([])
    expect(soul.text).toBe('from t-slow')
    expect(short.text).toBe('from t-fast')
    expect(short.at).toBeLessThan(BESIDE_LIMIT_MS + SLACK)
  })

  it('whose session does not come back after the retry: the start-up wait ends with the limit too, without an alert', async () => {
    fast.answerAfter = hangsOnSoul
    fast.pane = () => (now() > 2 * MIN && now() < 2 * MIN + 2_000 ? LOGGED_OUT : IDLE)
    fast.ready = () => now() < 2 * MIN || now() > BESIDE_LIMIT_MS + 25_000
    const { soul, short } = await soulThenShort()
    expect(soul.text).toBe('from t-slow')
    expect(soul.at).toBeLessThan(BESIDE_LIMIT_MS + SLACK)
    // The short request waits for the same start-up and gets its answer.
    expect(short.text).toBe('from t-fast')
    expect(alerts).toEqual([])
  })
})

it('any other request in the fast queue keeps its whole time', async () => {
  fast.answerAfter = () => 10 * MIN
  const answer = timed(runViaWorker('what time is it?', 20 * MIN, 'fast'))
  await vi.advanceTimersByTimeAsync(15 * MIN)
  expect((await answer).text).toBe('from t-fast')
})
