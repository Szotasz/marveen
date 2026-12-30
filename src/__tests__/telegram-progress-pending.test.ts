// VOICETTSPLACEHOLDER1207: a voice answer clears the chat's pending progress placeholder, so the Stop hook does not
// ask for a text answer after it.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { clearTelegramProgressForChat } from '../web/telegram-progress-pending.js'

const ROOT = resolve(__dirname, '..', '..')
const STOP_HOOK = join(ROOT, 'scripts', 'hooks', 'telegram_progress_clear.py')

let sd: string
const pending = (sid: string): string => join(sd, 'progress', `${sid}.json`)
const put = (sid: string, entries: unknown): void => writeFileSync(pending(sid), JSON.stringify(entries))

/** The real Stop hook over this state dir; its stdout is the block decision, or nothing. */
function stopHook(sid: string): string {
  return execFileSync('python3', ['-I', '-S', STOP_HOOK], {
    input: JSON.stringify({ session_id: sid }),
    // An unroutable API base: a hook that tried to send would fail fast instead of reaching the real Bot API.
    env: { PATH: process.env.PATH ?? '', TELEGRAM_STATE_DIR: sd, TELEGRAM_API_BASE: 'http://127.0.0.1:9' },
    encoding: 'utf-8',
  })
}

beforeEach(() => {
  sd = mkdtempSync(join(tmpdir(), 'tg-progress-'))
  mkdirSync(join(sd, 'progress'))
  writeFileSync(join(sd, '.env'), 'OTHER=1\nTELEGRAM_BOT_TOKEN=123:abc\n')
})
afterEach(() => { rmSync(sd, { recursive: true, force: true }) })

describe('clearTelegramProgressForChat', () => {
  it('drops the chat\'s entries from every session list and deletes their messages', async () => {
    put('s1', [{ chat_id: 42, message_id: 7 }, { chat_id: '99', message_id: 8 }])
    put('s2', [{ chat_id: '42', message_id: 9, message_thread_id: 3 }])
    const calls: unknown[][] = []
    const n = await clearTelegramProgressForChat(sd, '42', async (...a) => { calls.push(a) })
    expect(n).toBe(2)
    expect(JSON.parse(readFileSync(pending('s1'), 'utf-8'))).toEqual([{ chat_id: '99', message_id: 8 }])
    expect(existsSync(pending('s2'))).toBe(false)
    expect(calls).toEqual([['123:abc', 42, 7], ['123:abc', '42', 9]])
    expect(readdirSync(join(sd, 'progress')).filter((f) => f.endsWith('.tmp'))).toEqual([])
  })

  it('leaves another chat\'s placeholder alone', async () => {
    put('s1', [{ chat_id: 99, message_id: 8 }])
    const calls: unknown[][] = []
    expect(await clearTelegramProgressForChat(sd, '42', async (...a) => { calls.push(a) })).toBe(0)
    expect(JSON.parse(readFileSync(pending('s1'), 'utf-8'))).toEqual([{ chat_id: 99, message_id: 8 }])
    expect(calls).toEqual([])
  })

  it('a failed delete still trims the list, and nothing throws', async () => {
    put('s1', [{ chat_id: 42, message_id: 7 }])
    expect(await clearTelegramProgressForChat(sd, '42', async () => { throw new Error('boom') })).toBe(1)
    expect(existsSync(pending('s1'))).toBe(false)
  })

  it('without a token the list is trimmed and no delete is tried', async () => {
    writeFileSync(join(sd, '.env'), 'OTHER=1\n')
    put('s1', [{ chat_id: 42, message_id: 7 }])
    const calls: unknown[][] = []
    expect(await clearTelegramProgressForChat(sd, '42', async (...a) => { calls.push(a) })).toBe(1)
    expect(calls).toEqual([])
  })

  it('a missing progress dir, a broken list and a non-list file are not errors', async () => {
    expect(await clearTelegramProgressForChat(join(sd, 'nowhere'), '42', async () => {})).toBe(0)
    writeFileSync(pending('bad'), '{not json')
    put('obj', { chat_id: 42 })
    expect(await clearTelegramProgressForChat(sd, '42', async () => {})).toBe(0)
    expect(readFileSync(pending('bad'), 'utf-8')).toBe('{not json')
  })
})

describe('the Stop hook after a voice answer', () => {
  it('blocks while the placeholder is pending, and says nothing once the voice answer cleared it', async () => {
    put('sid-a', [{ chat_id: 42, message_id: 7 }])
    const blocked = JSON.parse(stopHook('sid-a')) as { decision?: string; reason?: string }
    expect(blocked.decision).toBe('block')
    expect(blocked.reason).toContain('42')

    // A fresh turn of the same shape, answered in voice.
    rmSync(join(sd, 'progress'), { recursive: true, force: true })
    mkdirSync(join(sd, 'progress'))
    put('sid-b', [{ chat_id: 42, message_id: 8 }])
    expect(await clearTelegramProgressForChat(sd, '42', async () => {})).toBe(1)
    expect(stopHook('sid-b')).toBe('')
  })
})

describe('a caller that does not wait', () => {
  it('has every list trimmed when the call returns, while the deletes still hang', () => {
    put('s1', [{ chat_id: 42, message_id: 7 }])
    put('s2', [{ chat_id: '42', message_id: 8 }, { chat_id: 99, message_id: 9 }])
    let started = 0
    // A delete that never settles: the Bot API is down.
    void clearTelegramProgressForChat(sd, '42', () => { started += 1; return new Promise<void>(() => {}) })
    expect(existsSync(pending('s1'))).toBe(false)
    expect(JSON.parse(readFileSync(pending('s2'), 'utf-8'))).toEqual([{ chat_id: 99, message_id: 9 }])
    expect(started).toBe(1)
    expect(stopHook('s1')).toBe('')
  })
})

describe('the route', () => {
  it('clears only after a voice that went out, and before it answers', () => {
    const src = readFileSync(join(ROOT, 'src', 'web', 'routes', 'voice.ts'), 'utf-8')
    const sent = src.indexOf("const sent = okMatch?.[1]?.toLowerCase() === 'true'")
    const clear = src.indexOf('if (sent) void clearTelegramProgressForChat(stateDir, chatId)')
    const answer = src.indexOf('ok: sent,')
    expect(sent).toBeGreaterThan(-1)
    expect(clear).toBeGreaterThan(sent)
    expect(answer).toBeGreaterThan(clear)
    expect(src.match(/clearTelegramProgressForChat\(/g)?.length).toBe(1)
  })
})
