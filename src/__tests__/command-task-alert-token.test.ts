import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// CMDTASKTOKEN1229: a failing command task's alert goes out with the main bot's token wherever this install keeps it:
// its channel folder first, the .env as the fallback, also on an install whose own channel is not Telegram.

const { cfg } = vi.hoisted(() => ({ cfg: { root: '', provider: 'telegram', env: '' } }))
const { send, warn } = vi.hoisted(() => ({ send: vi.fn(async (_token: string, _chat: string, _text: string) => {}), warn: vi.fn() }))
vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  get PROJECT_ROOT() { return cfg.root },
  get CHANNEL_PROVIDER() { return cfg.provider },
  get TELEGRAM_BOT_TOKEN() { return cfg.env },
}))
vi.mock('../web/atomic-write.js', () => ({ atomicWriteFileSync: vi.fn() }))
vi.mock('../web/telegram.js', () => ({ sendTelegramMessage: send }))
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn, debug: vi.fn(), error: vi.fn() } }))
vi.mock('../owner-chat.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../owner-chat.js')>()),
  ownerAlertChatOverride: () => null,
  resolveOwnerChatId: () => '111',
}))

const { initDatabase } = await import('../db.js')
const { runCommandTask } = await import('../web/command-task.js')

const FOLDER = '1001:folder_token-A'
const ENV = '2002:env_token-B'
const root = mkdtempSync(join(tmpdir(), 'cmd-alert-token-'))
const dir = join(root, '.claude', 'channels', 'telegram')

let n = 0
/** One failing run of a fresh task (its first failure alerts); the token the alert went out with, or null. */
async function alertToken(): Promise<string | null> {
  runCommandTask({ name: `alert-token-${n++}`, type: 'command', command: 'exit 1', agent: 'system', timeoutMs: 5000, failThreshold: 1 } as never, Date.now())
  await vi.waitFor(() => expect(send.mock.calls.length + warn.mock.calls.length).toBe(1), { timeout: 4000, interval: 20 })
  return send.mock.calls[0]?.[0] ?? null
}

describe('the token a command task alert goes out with', () => {
  beforeAll(() => { cfg.root = root; initDatabase(':memory:') })
  beforeEach(() => { send.mockClear(); warn.mockClear(); rmSync(dir, { recursive: true, force: true }) })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it.each([
    ['only the channel folder has it', 'telegram', FOLDER, '', FOLDER],
    ['a placeholder in the .env, a good one in the folder', 'telegram', FOLDER, 'your_bot_token_here', FOLDER],
    ['only the .env has it', 'telegram', null, ENV, ENV],
    ['another channel: the .env as before, the leftover folder is not revived', 'slack', FOLDER, ENV, ENV],
    ['another channel and no .env token: nothing is sent', 'slack', FOLDER, '', null],
    ['no token anywhere: nothing is sent', 'telegram', null, '', null],
  ])('%s', async (_name, provider, folder, env, want) => {
    cfg.provider = provider
    cfg.env = env
    if (folder) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, '.env'), `TELEGRAM_BOT_TOKEN=${folder}\n`)
    }
    expect(await alertToken()).toBe(want)
  })
})
