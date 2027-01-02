import { appendDailyLog, getDailyLog, getDailyLogDates, validateDailyLogDate } from '../../db.js'
import { MAIN_AGENT_ID, APP_TZ } from '../../config.js'
import { logger } from '../../logger.js'
import { readBody, json } from '../http-helpers.js'
import { detectHomoglyphs, formatHomoglyphWarning } from '../../homoglyph.js'
import { containsSuspiciousContent } from './memories.js'
import type { RouteContext } from './types.js'

export async function tryHandleDailyLog(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method, url } = ctx

  if (path === '/api/daily-log' && method === 'POST') {
    const body = await readBody(req)
    const data = JSON.parse(body.toString()) as { agent_id?: string; content: string; date?: string }
    if (!data.content?.trim()) { json(res, { error: 'Content required' }, 400); return true }
    // `date` is optional and only for backfilling a past day. An unusable value
    // is rejected rather than quietly replaced with today -- see the comment on
    // validateDailyLogDate for why that specific failure is the expensive one.
    let date: string | undefined
    if (data.date !== undefined) {
      const checked = validateDailyLogDate(String(data.date))
      if ('error' in checked) { json(res, { error: checked.error }, 400); return true }
      date = checked.date
    }
    const agentId = data.agent_id || MAIN_AGENT_ID
    // The memory content filter decides whether the entry is ALSO mirrored into
    // the searchable memories table. A refusal never loses the log row (the
    // diary has always accepted this text): it only skips the mirror, and the
    // response says so.
    const filtered = containsSuspiciousContent(data.content)
    if (filtered) logger.warn({ agent: agentId }, 'daily-log entry saved without a memory mirror: suspicious pattern')
    // A DB error rolls the log row and the mirror back together and throws.
    // `filed` is the day appendDailyLog stored, not recomputed here: around
    // midnight a second dailyLogToday() call could name the next day.
    const { memoryId, date: filed } = appendDailyLog(agentId, data.content.trim(), { mirror: !filtered, date })
    const memory_mirror = memoryId !== null ? memoryId : 'skipped:content-filter'
    // Warn-only homoglyph check (GATEHOMOGLIFSWEEP816) -- see memories.ts.
    // Independent of the date validation above: the date layer rejects a bad
    // backfill target; this only annotates durable content, never blocks.
    const homoglyphs = detectHomoglyphs(data.content)
    if (homoglyphs.length > 0) {
      const warning = formatHomoglyphWarning(homoglyphs)
      logger.warn({ agent: data.agent_id }, `daily-log entry saved with ${warning}`)
      json(res, { ok: true, date: filed, memory_mirror, homoglyph_warning: warning })
      return true
    }
    json(res, { ok: true, date: filed, memory_mirror })
    return true
  }

  if (path === '/api/daily-log' && method === 'GET') {
    const agent = url.searchParams.get('agent') || MAIN_AGENT_ID
    // Budapest calendar day, not UTC -- matches appendDailyLog's write side (db.ts),
    // otherwise a no-date query between 00:00-02:00 local time missed today's entries.
    const date = url.searchParams.get('date') || new Date().toLocaleDateString('en-CA', { timeZone: APP_TZ })
    json(res, getDailyLog(agent, date))
    return true
  }

  if (path === '/api/daily-log/dates' && method === 'GET') {
    const agent = url.searchParams.get('agent') || MAIN_AGENT_ID
    json(res, getDailyLogDates(agent))
    return true
  }

  return false
}
