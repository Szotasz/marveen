// VOICETTSPLACEHOLDER1207: a voice answer is an answer for the progress placeholder too.
//
// The "Dolgozom rajta" placeholder of a Telegram turn (scripts/hooks/telegram_progress.py) is cleared when the agent
// calls the Telegram reply tool (telegram_progress_reply_clear.py). A voice answer goes out through POST
// /api/voice/tts instead, and the voice directive tells the agent to send no text: the placeholder stayed pending, the
// Stop hook (telegram_progress_clear.py) blocked the turn's end and asked for a reply, and the owner got a text answer
// after every voice answer. So the route clears the chat's pending placeholders once the voice went out: the same
// bookkeeping as the reply hook, over every session file of the channel's state dir (the route does not know the
// caller's session, and a chat's pending placeholder is answered by the voice whichever session posted it).
//
// Best effort and silent: nothing here may fail the voice answer, which is already out.

import { existsSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const TOKEN_RE = /^\s*TELEGRAM_BOT_TOKEN=(.+)$/m
const DELETE_TIMEOUT_MS = 8_000

/** One Bot API call; resolves whatever the API said. Injected in tests. */
export type TelegramDelete = (token: string, chatId: unknown, messageId: unknown) => Promise<void>

const botApiDelete: TelegramDelete = async (token, chatId, messageId) => {
  // The hooks' override (TELEGRAM_API_BASE), so one stub serves both sides.
  const base = (process.env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/+$/, '')
  await fetch(`${base}/bot${token}/deleteMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, message_id: messageId }),
    signal: AbortSignal.timeout(DELETE_TIMEOUT_MS),
  })
}

/** Removes the pending placeholders of `chatId` in `stateDir` (every session's list) and deletes their messages.
 *  Returns how many entries left the lists. Never throws.
 *  Every list is trimmed before the first await, so a caller that does not wait for the returned promise still has
 *  the lists trimmed when this call returns; only the message deletes run later (Dani 91043: a waited delete of 8 s
 *  per entry could outlast the voice helper's timeout after a slow synthesis, and the agent would send the voice again). */
export async function clearTelegramProgressForChat(stateDir: string, chatId: string, del: TelegramDelete = botApiDelete): Promise<number> {
  let cleared = 0
  const toDelete: Array<{ chat_id?: unknown; message_id?: unknown }> = []
  let token = ''
  try {
    const dir = join(stateDir, 'progress')
    if (!existsSync(dir)) return 0
    try { token = (readFileSync(join(stateDir, '.env'), 'utf-8').match(TOKEN_RE)?.[1] ?? '').trim() } catch { /* no token: the lists are still trimmed */ }
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      const path = join(dir, name)
      let pend: unknown
      try { pend = JSON.parse(readFileSync(path, 'utf-8')) } catch { continue }
      if (!Array.isArray(pend)) continue
      const isChat = (p: unknown): boolean => !!p && typeof p === 'object' && String((p as { chat_id?: unknown }).chat_id) === chatId
      const drop = pend.filter(isChat) as Array<{ chat_id?: unknown; message_id?: unknown }>
      if (drop.length === 0) continue
      const keep = pend.filter((p) => !isChat(p))
      // The list first: it is what the Stop hook reads, so a slow or failed delete below cannot bring the text answer back.
      try {
        if (keep.length > 0) {
          const tmp = `${path}.${process.pid}.tmp`
          writeFileSync(tmp, JSON.stringify(keep))
          renameSync(tmp, path)
        } else {
          unlinkSync(path)
        }
      } catch { continue }
      cleared += drop.length
      toDelete.push(...drop)
    }
  } catch { /* best effort */ }
  if (token) {
    for (const p of toDelete) {
      try { await del(token, p.chat_id, p.message_id) } catch { /* the placeholder message stays on screen; the turn is still answered */ }
    }
  }
  return cleared
}
