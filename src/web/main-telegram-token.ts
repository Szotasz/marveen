import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CHANNEL_PROVIDER, CHANNEL_TOKEN, PROJECT_ROOT, TELEGRAM_BOT_TOKEN } from '../config.js'

// APPRSUBSILENT1229: the main bot's token as scripts/notify.sh finds it (BOTTOKEN1124), for the owner's approval notice.
// This install's channel folder first, the file the running plugin itself reads; the install .env only as a fallback.
// Either counts only when it is token-shaped: the .env can hold the installer's placeholder. Never the shared
// ~/.claude/channels (another install's bot on the same user), and only on a Telegram install (another channel's
// leftover Telegram folder is not revived). Read at every call, never logged, for sending only: the bot's updates
// belong to the plugin.

const TOKEN_SHAPE = /^[0-9]+:[A-Za-z0-9_-]+$/

function clean(raw: string): string { return raw.replace(/["' \r]/g, '') }

/** The channel folder's token, or null: no file, no such line, another channel, not token-shaped. */
function channelFolderToken(): string | null {
  if (CHANNEL_PROVIDER !== 'telegram') return null
  let content: string
  try { content = readFileSync(join(PROJECT_ROOT, '.claude', 'channels', 'telegram', '.env'), 'utf-8') } catch { return null }
  // the last such line, as notify.sh's tail -1
  const token = clean([...content.matchAll(/^[ \t]*TELEGRAM_BOT_TOKEN=(.*)$/gm)].at(-1)?.[1] ?? '')
  return TOKEN_SHAPE.test(token) ? token : null
}

/** The token the owner's approval notice goes out with on a Telegram install, or null. */
export function ownerNoticeTelegramToken(): string | null {
  const own = channelFolderToken()
  if (own) return own
  const fromEnv = clean(TELEGRAM_BOT_TOKEN)
  return CHANNEL_PROVIDER === 'telegram' && TOKEN_SHAPE.test(fromEnv) ? fromEnv : null
}

/** Every token the main bot is known by here: a separate approval bot must be none of them (its updates would go to the
 *  channel plugin). */
export function mainTelegramTokens(): string[] {
  const env = TELEGRAM_BOT_TOKEN || (CHANNEL_PROVIDER === 'telegram' ? CHANNEL_TOKEN : '')
  return [env, channelFolderToken()].filter((t): t is string => !!t)
}
