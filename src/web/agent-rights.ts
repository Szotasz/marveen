// AGENTRIGHTS1222 (kanban 99b029fa, L2): the per-agent rights model of the "Jogok" tab.
//
// WHAT. One row per (agent, topic): a MODE out of six, chosen by the owner. The topic is the unit the owner sees (one
// dropdown per topic); what a topic covers in code is fixed in TOPICS below, not in the data file, so an agent (or a
// hand-edited file) cannot widen a topic. The fleet-wide store/autonomy-config.json is untouched: it stays the fleet
// default of the categories it already holds, and the six modes map onto its 1/2/3 levels (modeFromLegacyLevel).
//
// ZERO LIVE EFFECT. Nothing reads this module yet (L2 of the plan): no route, hook or gate calls effectiveRight. It only
// answers "what would the owner's setting be for this agent and topic". The consumers come one by one in later steps.
//
// FAIL CLOSED, NEVER MORE PERMISSIVE THAN "NOT SET":
//   - no file (ENOENT) or no row            -> the topic's default, which equals today's behaviour (no change until set)
//   - unreadable file, bad JSON, bad version -> 'off' (the same direction as readAutonomyLevel: broken config = level 1)
//   - a mode that is not one of the six      -> 'off'
//   - an unknown topic or an invalid agent name -> 'off'
//   - a topic member with a code ceiling (codeCeiling) never exceeds it, whatever the row says (the 5 locked
//     autonomy categories use this when they join a topic; the mode a topic reports is the strictest of its members'
//     ceilings and the row).
//
// WHAT IT DOES NOT DECIDE (open questions the owner has not answered, kanban 99b029fa 1778): whether a mode whose
// mechanism does not exist yet may be stored and acted on. effectiveRight reports `ready` (does a mechanism carry this
// mode today) and leaves the consumer to decide; it never silently downgrades a stored mode.

import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { STORE_DIR } from '../config.js'

/** The six modes, in order of growing autonomy. The order is used ONLY to clamp to a ceiling. */
export const RIGHT_MODES = [
  'off',
  'dashboard_approval',
  'telegram_approval',
  'main_agent_approval',
  'autonomous_limited',
  'autonomous_full',
] as const
export type RightMode = typeof RIGHT_MODES[number]

export function isRightMode(v: unknown): v is RightMode {
  return typeof v === 'string' && (RIGHT_MODES as readonly string[]).includes(v)
}
const rank = (m: RightMode): number => RIGHT_MODES.indexOf(m)

/** The strictest (lowest) of the given modes. */
export function strictestMode(...modes: RightMode[]): RightMode {
  return modes.reduce((a, b) => (rank(b) < rank(a) ? b : a))
}

/** The legacy autonomy level (1 only report, 2 propose and wait, 3 act and report) as a mode. */
export function modeFromLegacyLevel(level: number): RightMode {
  if (level >= 3) return 'autonomous_full'
  if (level === 2) return 'dashboard_approval'
  return 'off'
}

export type MemberKind = 'routine' | 'sensitive'
export interface TopicMember {
  /** A stable id of an action or autonomy category the topic covers. */
  id: string
  /** routine: everyday operation, an approval mode does not ask per call. sensitive: the mode applies. */
  kind: MemberKind
  /** A code-fixed ceiling (a locked category): the member never goes above it. */
  codeCeiling?: RightMode
}
export interface TopicDef {
  id: string
  label: string
  /** The mode when nothing is set: what the install does today. */
  defaultMode: RightMode
  /** The autonomy-config.json category whose level is the fleet default (overrides defaultMode when readable). */
  legacyCategory?: string
  /** Modes a working mechanism carries today (not necessarily per agent). The rest are stored but not yet active. */
  readyModes: readonly RightMode[]
  members: readonly TopicMember[]
}

/** The topics of the first stage (the owner's six priorities, kanban 99b029fa 1771-1778). Fixed in code. */
const TOPIC_TABLE: TopicDef[] = [
  {
    id: 'web_access', label: 'Web hozzáférés és letöltés', defaultMode: 'autonomous_limited',
    readyModes: ['autonomous_limited'],
    members: [
      { id: 'webfetch', kind: 'sensitive' }, { id: 'bash_network', kind: 'sensitive' },
      { id: 'browser', kind: 'sensitive' }, { id: 'websearch', kind: 'sensitive' }, { id: 'download', kind: 'sensitive' },
    ],
  },
  {
    id: 'email_send', label: 'Levélküldés (a piszkozat nem)', defaultMode: 'dashboard_approval', legacyCategory: 'email_send',
    readyModes: ['off', 'dashboard_approval', 'telegram_approval', 'autonomous_full'],
    members: [{ id: 'email_send', kind: 'sensitive' }, { id: 'email_draft', kind: 'routine' }],
  },
  {
    id: 'agent_create', label: 'Ügynök létrehozása', defaultMode: 'dashboard_approval',
    readyModes: ['off', 'dashboard_approval', 'telegram_approval'],
    members: [{ id: 'agent_create', kind: 'sensitive' }],
  },
  {
    id: 'instructions_self', label: 'Saját CLAUDE.md / SOUL.md / .mcp.json', defaultMode: 'dashboard_approval',
    readyModes: [],
    // The owner's own ceiling (owner decision, 2026-12-22, answer 5): a change takes effect only with his dashboard approval;
    // that is the highest value this topic can take.
    members: [
      { id: 'claude_md_self', kind: 'sensitive', codeCeiling: 'dashboard_approval' },
      { id: 'soul_md_self', kind: 'sensitive', codeCeiling: 'dashboard_approval' },
      { id: 'mcp_json_self', kind: 'sensitive', codeCeiling: 'dashboard_approval' },
    ],
  },
  {
    id: 'instructions_other', label: 'Másik ügynök CLAUDE.md / SOUL.md / .mcp.json', defaultMode: 'off',
    readyModes: ['off'],
    // Same ceiling. Only the main agent is meant to get any right here (a row set by the owner), everybody else stays off.
    members: [
      { id: 'claude_md_other', kind: 'sensitive', codeCeiling: 'dashboard_approval' },
      { id: 'soul_md_other', kind: 'sensitive', codeCeiling: 'dashboard_approval' },
      { id: 'mcp_json_other', kind: 'sensitive', codeCeiling: 'dashboard_approval' },
    ],
  },
  {
    id: 'team', label: 'Csapatvezetés és bizalom (team blokk)', defaultMode: 'off',
    readyModes: ['off'],
    members: [
      { id: 'team_reports_to', kind: 'sensitive' }, { id: 'team_delegates_to', kind: 'sensitive' },
      { id: 'team_trust_from', kind: 'sensitive' }, { id: 'team_role', kind: 'sensitive' },
    ],
  },
  {
    id: 'auth_plan', label: 'Modell és előfizetés váltás', defaultMode: 'off',
    readyModes: ['off'],
    members: [{ id: 'auth_mode', kind: 'sensitive' }, { id: 'api_key', kind: 'sensitive' }, { id: 'claude_plan', kind: 'sensitive' }],
  },
]
// frozen all the way down: nothing in the process can widen a topic at runtime
for (const t of TOPIC_TABLE) { for (const m of t.members) Object.freeze(m); Object.freeze(t.members); Object.freeze(t.readyModes); Object.freeze(t) }
export const TOPICS: readonly TopicDef[] = Object.freeze(TOPIC_TABLE)

/** The rows a NEW agent starts with (the owner's decision, 1618 answer 3): every topic off, i.e. minimal rights. Only the
 *  owner raises a right afterwards. Existing agents without rows keep each topic's default (today's behaviour). */
export function minimalRightsRows(): Record<string, RightRow> {
  const out: Record<string, RightRow> = {}
  for (const t of TOPICS) out[t.id] = { mode: 'off' }
  return out
}

export function topicById(id: string): TopicDef | undefined {
  return TOPICS.find((t) => t.id === id)
}

/** The agent-name shape the fleet uses (lower-case letters, digits, dash, underscore). Anything else is refused. */
export const AGENT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

export const RIGHTS_FILE_VERSION = 1
export interface RightRow { mode: RightMode; limit?: Record<string, unknown> }
export interface RightsFile {
  version: number
  agents: Record<string, { rights: Record<string, RightRow> }>
}

export function agentRightsPath(storeDir: string = STORE_DIR): string {
  return join(storeDir, 'agent-rights.json')
}

export type RightsSource = 'agent' | 'default' | 'legacy-default' | 'fail-closed'
export interface EffectiveRight {
  mode: RightMode
  source: RightsSource
  /** Why the mode is what it is, for the log and the tab (plain, no secret). */
  reason: string
  /** A working mechanism carries this mode today. */
  ready: boolean
  /** The `limit` object of the row (autonomous_limited), as stored; the consumer validates it. */
  limit?: Record<string, unknown>
  /** The mode was lowered by a code ceiling of a topic member. */
  ceilingApplied: boolean
}

export interface RightsDeps {
  /** The rights file path (default store/agent-rights.json). */
  path?: string
  /** The legacy autonomy level of a category, or null when missing/unreadable (default: reads autonomy-config.json). */
  legacyLevel?: (category: string) => number | null
  /** The topic table (default TOPICS). A seam for the tests of the code ceiling. */
  topics?: readonly TopicDef[]
}

type Loaded = { kind: 'missing' } | { kind: 'broken'; why: string } | { kind: 'ok'; file: RightsFile }

/** Parses and validates a rights file. A row with an unknown mode keeps the file valid but reads as broken for that row
 *  (see effectiveRight); only structural damage makes the whole file 'broken'. */
export function parseRightsFile(text: string): Loaded {
  let raw: unknown
  try { raw = JSON.parse(text) } catch { return { kind: 'broken', why: 'bad JSON' } }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { kind: 'broken', why: 'not an object' }
  const o = raw as Record<string, unknown>
  if (o.version !== RIGHTS_FILE_VERSION) return { kind: 'broken', why: 'unsupported version' }
  if (!o.agents || typeof o.agents !== 'object' || Array.isArray(o.agents)) return { kind: 'broken', why: 'no agents object' }
  return { kind: 'ok', file: o as unknown as RightsFile }
}

function loadRights(path: string): Loaded {
  // A symbolic link is refused (fail closed): the file lives in the protected store/, and a link could point the
  // reader at a file somebody else can write. A dangling link counts as damage, not as "no file".
  try { if (lstatSync(path).isSymbolicLink()) return { kind: 'broken', why: 'is a symbolic link' } } catch { /* ENOENT etc: the read below classifies it */ }
  let text: string
  try { text = readFileSync(path, 'utf-8') } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? { kind: 'missing' } : { kind: 'broken', why: 'unreadable' }
  }
  return parseRightsFile(text)
}

function defaultLegacyLevel(category: string): number | null {
  try {
    const cfg = JSON.parse(readFileSync(join(STORE_DIR, 'autonomy-config.json'), 'utf-8')) as { categories?: Array<{ key?: unknown; level?: unknown; maxLevel?: unknown }> }
    const cat = (cfg.categories ?? []).find((c) => c && c.key === category)
    if (!cat) return null
    const raw = Number(cat.level)
    if (!Number.isInteger(raw)) return null
    const cap = Number.isInteger(cat.maxLevel) ? (cat.maxLevel as number) : 3
    return Math.max(1, Math.min(3, raw, cap))
  } catch { return null }
}

function closed(reason: string): EffectiveRight {
  return { mode: 'off', source: 'fail-closed', reason, ready: true, ceilingApplied: false }
}

/**
 * The owner's setting for one agent and one topic. Pure reads, no writes, never throws.
 * Order: invalid input -> off; broken file -> off; agent row -> its mode; else the fleet default of the topic.
 * A code ceiling of any topic member is applied last and can only lower the mode.
 */
export function effectiveRight(agent: string, topicId: string, deps: RightsDeps = {}): EffectiveRight {
  try {
    if (typeof agent !== 'string' || !AGENT_NAME_RE.test(agent)) return closed('invalid agent name')
    const topic = (deps.topics ?? TOPICS).find((t) => t.id === topicId)
    if (!topic) return closed('unknown topic')

    const loaded = loadRights(deps.path ?? agentRightsPath())
    if (loaded.kind === 'broken') return closed(`rights file ${loaded.why}`)

    let mode: RightMode
    let source: RightsSource
    let reason: string
    let limit: Record<string, unknown> | undefined

    const row = loaded.kind === 'ok' ? (Object.hasOwn(loaded.file.agents, agent) ? loaded.file.agents[agent] : undefined)?.rights?.[topic.id] : undefined
    if (row !== undefined) {
      if (!row || typeof row !== 'object' || !isRightMode((row as RightRow).mode)) return closed('row has no valid mode')
      mode = (row as RightRow).mode
      source = 'agent'
      reason = 'set for this agent'
      const l = (row as RightRow).limit
      if (l && typeof l === 'object' && !Array.isArray(l)) limit = l
    } else if (topic.legacyCategory) {
      const lvl = (deps.legacyLevel ?? defaultLegacyLevel)(topic.legacyCategory)
      if (lvl === null) {
        mode = 'off'; source = 'fail-closed'; reason = 'legacy autonomy level missing or unreadable'
      } else {
        mode = modeFromLegacyLevel(lvl); source = 'legacy-default'; reason = `fleet level ${lvl} of ${topic.legacyCategory}`
      }
    } else {
      mode = topic.defaultMode; source = 'default'; reason = 'topic default (today\'s behaviour)'
    }

    let ceilingApplied = false
    for (const m of topic.members) {
      if (m.codeCeiling && rank(m.codeCeiling) < rank(mode)) { mode = m.codeCeiling; ceilingApplied = true }
    }
    if (ceilingApplied) reason += ' (lowered by a code ceiling)'

    return {
      mode, source, reason, ready: topic.readyModes.includes(mode), ceilingApplied,
      ...(mode === 'autonomous_limited' && limit ? { limit } : {}),
    }
  } catch {
    return closed('unexpected error')
  }
}
