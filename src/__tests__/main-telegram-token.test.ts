import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { initDatabase, getApproval } from '../db.js'
import type { RouteContext } from '../web/routes/types.js'

// APPRSUBSILENT1229: the owner's approval notice finds the main bot's token where scripts/notify.sh does: this install's
// channel folder first, the .env only as a fallback and only token-shaped; and the separate approval bot is refused
// when it is the bot of either place.

const { cfg } = vi.hoisted(() => ({ cfg: { root: '', provider: 'telegram', env: '' } }))
const sends: Array<{ token: string; chat: string }> = []
vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  MAIN_AGENT_ID: 'fo-agens',
  get PROJECT_ROOT() { return cfg.root },
  get CHANNEL_PROVIDER() { return cfg.provider },
  get TELEGRAM_BOT_TOKEN() { return cfg.env },
  get CHANNEL_TOKEN() { return cfg.env },
}))
vi.mock('../notify.js', () => ({
  slackTargetFor: async () => '',
  noticeTargetDrift: () => null,
  sendOwnerSlackDm: async () => ({ attempted: false, sent: false }),
  sendOwnerMessage: async () => ({ sent: false, reason: 'no-token' }),
  notifyChannel: async () => {},
  notifyTelegram: async () => {},
  notifySecurityEvent: async () => {},
}))
vi.mock('../web/telegram.js', () => ({
  parseTelegramToken: () => null,
  sendTelegramMessage: async (token: string, chat: string) => { sends.push({ token, chat }); return 7 },
}))
vi.mock('../owner-chat.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../owner-chat.js')>()),
  resolveOwnerChatId: () => '111',
}))

const { ownerNoticeTelegramToken, mainTelegramTokens } = await import('../web/main-telegram-token.js')
const { telegramApprovalRoute } = await import('../web/approval-telegram-bot.js')
const routes = await import('../web/routes/approvals.js')

const FOLDER = '1001:folder_token-A'
const ENV = '2002:env_token-B'
const root = mkdtempSync(join(tmpdir(), 'main-tg-token-'))
function folder(content: string | null): void {
  const dir = join(root, '.claude', 'channels', 'telegram')
  rmSync(dir, { recursive: true, force: true })
  if (content === null) return
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '.env'), content)
}

beforeEach(() => {
  cfg.root = root
  cfg.provider = 'telegram'
  cfg.env = ''
  sends.length = 0
  folder(null)
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('which token the notice goes out with', () => {
  it.each([
    ['both, and they differ: the folder\'s', `TELEGRAM_BOT_TOKEN=${FOLDER}\n`, ENV, FOLDER],
    ['a placeholder in the .env, a good one in the folder', `TELEGRAM_BOT_TOKEN=${FOLDER}\n`, 'your_bot_token_here', FOLDER],
    ['the folder only', `TELEGRAM_BOT_TOKEN=${FOLDER}\n`, '', FOLDER],
    ['quoted, with a CR, in the folder', `TELEGRAM_BOT_TOKEN="${FOLDER}"\r\n`, '', FOLDER],
    ['two lines in the folder: the last, as notify.sh', `TELEGRAM_BOT_TOKEN=9:old\nTELEGRAM_BOT_TOKEN=${FOLDER}\n`, '', FOLDER],
    ['a commented-out line in the folder does not count', `# TELEGRAM_BOT_TOKEN=${FOLDER}\n`, ENV, ENV],
    ['a placeholder in the folder: the .env\'s', 'TELEGRAM_BOT_TOKEN=your_bot_token_here\n', ENV, ENV],
    ['the .env only', null, ENV, ENV],
    ['a placeholder alone is no token', null, 'your_bot_token_here', null],
    ['nothing anywhere', null, '', null],
  ])('%s', (_name, inFolder, env, expected) => {
    folder(inFolder)
    cfg.env = env
    expect(ownerNoticeTelegramToken()).toBe(expected)
  })

  it('another channel: neither the leftover folder nor the leftover .env', () => {
    folder(`TELEGRAM_BOT_TOKEN=${FOLDER}\n`)
    cfg.env = ENV
    cfg.provider = 'discord'
    expect(ownerNoticeTelegramToken()).toBeNull()
  })

  it('read at every call: a token written later counts at once', () => {
    expect(ownerNoticeTelegramToken()).toBeNull()
    folder(`TELEGRAM_BOT_TOKEN=${FOLDER}\n`)
    expect(ownerNoticeTelegramToken()).toBe(FOLDER)
  })
})

describe('a sub-agent\'s request on an install whose token is only in the channel folder', () => {
  it('reaches the owner on Telegram, and the request says so', async () => {
    initDatabase(':memory:')
    folder(`TELEGRAM_BOT_TOKEN=${FOLDER}\n`)
    let id = ''
    const res: any = { writeHead: () => res, end: (c?: string) => { id = JSON.parse(c ?? '{}').id } }
    const url = new URL('http://localhost:3420/api/approvals')
    const body = JSON.stringify({ agent_id: 'samu', category: 'drive_write', action_description: 'x', timeout_seconds: 600 })
    const req: any = { on(ev: string, cb: (c?: Buffer) => void) { if (ev === 'data') cb(Buffer.from(body)); if (ev === 'end') cb() } }
    await routes.tryHandleApprovals({ req, res, path: url.pathname, method: 'POST', url } as RouteContext)
    await new Promise((r) => setTimeout(r, 30))
    expect(sends).toEqual([{ token: FOLDER, chat: '111' }])
    expect(getApproval(id)?.notified_at ?? null).not.toBeNull()
  })
})

describe('the separate approval bot is not the main bot, whichever place its token is in', () => {
  const route = (token: string) => telegramApprovalRoute({
    ...routes.telegramApprovalDeps,
    setting: (k) => ({ APPROVAL_TELEGRAM_BOT: 'on', APPROVAL_TELEGRAM_OWNER_ID: '42' })[k] ?? '',
    token: () => token,
    agentTokens: () => [],
  })
  beforeEach(() => { folder(`TELEGRAM_BOT_TOKEN=${FOLDER}\n`); cfg.env = ENV })

  it('the folder\'s and the .env\'s are both refused, another bot is not', () => {
    expect(mainTelegramTokens()).toEqual([ENV, FOLDER])
    expect(route(FOLDER)).toEqual({ ok: false, reason: 'main_bot_token' })
    expect(route(ENV)).toEqual({ ok: false, reason: 'main_bot_token' })
    expect(route('3003:separate').ok).toBe(true)
  })

  it('refused also when only the folder has a token', () => {
    cfg.env = ''
    expect(route(FOLDER)).toEqual({ ok: false, reason: 'main_bot_token' })
  })
})
