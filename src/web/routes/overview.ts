import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { PROJECT_ROOT, MAIN_AGENT_ID, currentBotName } from '../../config.js'
import { getDb, countTaskRunsBetween } from '../../db.js'
import {
  agentDir, listAgentNames, readAgentDisplayName,
} from '../agent-config.js'
import { readAgentTeam } from '../agent-team.js'
import { agentDisplayLabel } from '../agent-display-label.js'
import { isAgentRunning } from '../agent-process.js'
import { json, jsonMaybeGzip } from '../http-helpers.js'
import { readQuotaSnapshot, DEFAULT_MAX_AGE_SEC, readFableSnapshot, DEFAULT_FABLE_MAX_AGE_SEC, readModQuotaSnapshot, chooseQuotaSnapshot, type QuotaSnapshot } from '../quota.js'
import { fresherSnapshot, readUsageCollectSnapshot } from '../quota-notice.js'
import { STATE_OBSERVER_STATE_DIR } from '../state-observer.js'
import { createUserTurnCounter } from '../user-turns.js'
import type { RouteContext } from './types.js'

// Count "real" user turns (operator prompts, Telegram messages) in every
// Claude Code session JSONL under ~/.claude/projects/. Filters out
// tool_result, local-command, and synthetic system events so a task-heavy
// hour doesn't inflate the counter. Incremental: transcripts are append-only,
// so per file only the bytes written since the last request are read (see
// src/web/user-turns.ts).
const userTurns = createUserTurnCounter(join(homedir(), '.claude', 'projects'))

// The fleet's remaining quota, as the overview strip shows it. Same file and
// the same staleness threshold the quota monitor uses, so the strip and the
// alert can never disagree about what the fleet has left. QUOTAMOD1005: on a
// setup-token install the statusLine block never comes; the
// agent-state-observer mod's readings do. The fresher of the two wins, and the
// snapshot says which one it is. Shared with the operator status
// (DASHOPERATOR1005), so the two surfaces cannot disagree either.
// usage-collect.py's measurement counts too, by the same rule as in
// quota-notice.ts: the mod keeps the highest reading of a window, so after a
// reset in the middle of a window an idle agent's old number would stay (#3977).
export function readFleetQuota(nowSec: number): QuotaSnapshot {
  const maxAgeSec = Number(process.env.QUOTA_MAX_AGE_SEC) || DEFAULT_MAX_AGE_SEC
  const pick = chooseQuotaSnapshot(
    readQuotaSnapshot(join(PROJECT_ROOT, 'store', '.claude-rate-limits.json'), nowSec, maxAgeSec),
    readModQuotaSnapshot(STATE_OBSERVER_STATE_DIR, nowSec, maxAgeSec),
  )
  return fresherSnapshot(pick, readUsageCollectSnapshot(join(PROJECT_ROOT, 'store', 'usage-latest.json'), nowSec))
}

export async function tryHandleOverview(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method } = ctx

  if (path === '/api/overview' && method === 'GET') {
    const subAgents = listAgentNames()
    const running = subAgents.filter(n => isAgentRunning(n)).length + 1
    const total = subAgents.length + 1

    const db0 = getDb()
    const memStats = db0.prepare("SELECT COUNT(*) as c FROM memories").get() as { c: number }
    const memCats = db0.prepare("SELECT COUNT(DISTINCT category) as c FROM memories").get() as { c: number }

    const startOfDay = new Date()
    startOfDay.setHours(0, 0, 0, 0)
    const startTs = startOfDay.getTime()
    const yesterday = startTs - 24 * 60 * 60 * 1000
    const schedToday = countTaskRunsBetween(startTs)
    const schedYesterday = countTaskRunsBetween(yesterday, startTs)
    const userTurnsToday = userTurns.count(startTs)
    const userTurnsPrev = userTurns.count(yesterday, startTs)
    const tasksToday = schedToday + userTurnsToday
    const tasksYesterday = schedYesterday + userTurnsPrev

    let skillCount = 0
    let skillsToday = 0
    const skillsDir = join(homedir(), '.claude', 'skills')
    if (existsSync(skillsDir)) {
      for (const entry of readdirSync(skillsDir)) {
        const skillFile = join(skillsDir, entry, 'SKILL.md')
        if (existsSync(skillFile)) {
          skillCount++
          try {
            const mtime = statSync(skillFile).mtimeMs
            if (mtime >= startTs) skillsToday++
          } catch { /* ignore */ }
        }
      }
    }

    const activity: Array<{ icon: string; text: string; at: number }> = []
    try {
      const memRows = db0.prepare("SELECT content, created_at, agent_id FROM memories ORDER BY created_at DESC LIMIT 6").all() as { content: string; created_at: number; agent_id: string }[]
      for (const r of memRows) {
        activity.push({
          icon: 'memory',
          // DASHNAME1109: the display name, not the routing id (src/web/agent-display-label.ts).
          text: `${agentDisplayLabel(r.agent_id)}: ${r.content.slice(0, 80)}${r.content.length > 80 ? '…' : ''}`,
          at: r.created_at * 1000,
        })
      }
    } catch { /* ignore */ }
    try {
      const msgRows = db0.prepare("SELECT from_agent, to_agent, content, created_at FROM agent_messages ORDER BY created_at DESC LIMIT 4").all() as { from_agent: string; to_agent: string; content: string; created_at: number }[]
      for (const r of msgRows) {
        activity.push({
          icon: 'delegate',
          text: `${agentDisplayLabel(r.from_agent)} → ${agentDisplayLabel(r.to_agent)}: ${r.content.slice(0, 60)}${r.content.length > 60 ? '…' : ''}`,
          at: r.created_at * 1000,
        })
      }
    } catch { /* ignore */ }
    activity.sort((a, b) => b.at - a.at)

    const agentsForTeam: Array<{ id: string; label: string; role: string; running: boolean; hasAvatar: boolean; avatarUrl: string }> = []
    const mainHasAvatar = [
      join(PROJECT_ROOT, 'store', 'marveen-avatar.png'),
      join(PROJECT_ROOT, 'store', 'marveen-avatar.jpg'),
    ].some(existsSync)
    agentsForTeam.push({
      id: MAIN_AGENT_ID,
      label: currentBotName(),
      role: 'main',
      running: true,
      hasAvatar: mainHasAvatar,
      avatarUrl: `/api/marveen/avatar`,
    })
    for (const a of subAgents) {
      const team = readAgentTeam(a)
      agentsForTeam.push({
        id: a,
        label: readAgentDisplayName(a),
        role: team.role,
        running: isAgentRunning(a),
        hasAvatar: existsSync(join(agentDir(a), 'avatar.png')),
        avatarUrl: `/api/agents/${encodeURIComponent(a)}/avatar`,
      })
    }
    const quota = readFleetQuota(Math.floor(Date.now() / 1000))
    // Separate source (scripts/usage-collect.py), separate freshness rule --
    // see src/web/quota.ts for why this isn't folded into readQuotaSnapshot.
    const fableMaxAgeSec = Number(process.env.QUOTA_FABLE_MAX_AGE_SEC) || DEFAULT_FABLE_MAX_AGE_SEC
    const quotaFable = readFableSnapshot(
      join(PROJECT_ROOT, 'store', 'usage-latest.json'),
      Math.floor(Date.now() / 1000),
      fableMaxAgeSec,
    )

    jsonMaybeGzip(req, res, {
      agents: { total, running },
      tasksToday,
      tasksYesterday,
      memories: { count: memStats.c, categories: memCats.c },
      skills: { count: skillCount, today: skillsToday },
      team: agentsForTeam,
      activity: activity.slice(0, 8),
      quota,
      quotaFable,
    })
    return true
  }

  return false
}
