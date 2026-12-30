// Scoped board access: which kanban cards a colleague-facing sub-agent may see.
//
// A sub-agent that serves one or more PEOPLE (e.g. a colleague's chat
// assistant) should not read the whole kanban board. The owner lists those
// agents and the people they serve in store/board-access.json; for such an
// agent's own dashboard token (AGENT_TOKENS, auth.tokenAgent) the whole
// /api/kanban* family is closed and /api/board/* is the only board surface.
// There the server, not the agent, decides which cards are visible:
//
//   role "self" -> cards whose assignee is one of the person's assignee strings
//   role "lead" -> self, plus the cards of everyone in `reports`, recursively
//   role "all"  -> every card
//
// Config shape (owner-edited, not a secret):
//   { "enabled": true,
//     "people": { "<personId>": { "name": "...", "assignees": ["..."], "role": "self|lead|all",
//                                 "reports": ["<personId>"], "senderIds": ["<chat sender id>"] } },
//     "agents": { "<agentId>": { "people": ["<personId>"] } },
//     "sharedLabels": ["<label id or name>"],
//     "requireProjectAndDue": false }
//
// requireProjectAndDue: literal true makes the colleague page's new-task form ask for a
// project and a due date; anything else leaves both optional. The API keeps them optional.
//
// Shared labels: the owner keeps ONE label set (the kanban `labels` table) and shares
// a part of it with the colleague board. `sharedLabels` at the top is the default for
// everyone; a person's own `sharedLabels` list replaces it for that person (an empty
// list shares nothing, and so does a value that is present but not a list). An entry is a label id or a label name (case-insensitive);
// an entry that names no label is ignored. A colleague sees only the shared labels
// of a card and may put on or take off only those; the rest stay on the card,
// unseen, and the colleague board never creates or recolours a label.
//
// Normalisation is FAIL-CLOSED:
//   - a missing file, or `enabled` anything but literal true -> the feature is off:
//     no agent is scoped and /api/board/* answers 403 for everyone;
//   - a file that EXISTS but cannot be read as a JSON object -> `broken`: every
//     sub-agent token is refused on both /api/kanban* and /api/board/*. A present
//     file means the owner confined someone; a typo must not reopen the whole
//     board to that agent. The main token is never affected;
//   - an unknown role reads as "self"; unknown or malformed person ids are
//     dropped (from `reports` and from an agent's `people`); an agent listed
//     with no valid person stays SCOPED and sees nothing;
//   - cycles in `reports` are harmless (visited set).
//
// Threat model: see docs/board-access.md. All agents run as one Unix user, so
// this stops a confused agent, not a malicious one.

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { STORE_DIR } from '../config.js'
import { logger } from '../logger.js'

export const BOARD_ACCESS_PATH = join(STORE_DIR, 'board-access.json')

export const BOARD_ROLES = ['self', 'lead', 'all'] as const
export type BoardRole = typeof BOARD_ROLES[number]

export interface BoardPerson {
  id: string
  name: string
  /** As written by the owner (trimmed, de-duplicated case-insensitively). */
  assignees: string[]
  role: BoardRole
  reports: string[]
  senderIds: string[]
  /**
   * The sub-agent this person may add vault keys for from the colleague login ("Kulcs hozzáadása az
   * ügynökömnek"), or null. One place for the person -> agent mapping, set by the owner. Only a valid
   * agent name is kept; anything else reads as null (no vault section for the person).
   */
  vaultAgent: string | null
  /** The person's own shared-label list (ids or names), or null to use the top-level default. */
  sharedLabels: string[] | null
}

export interface BoardAccessConfig {
  enabled: boolean
  /** The file exists but is not a readable JSON object: sub-agent tokens are locked out of the board. */
  broken: boolean
  people: Map<string, BoardPerson>
  /** agentId -> personIds (only ids present in `people`). */
  agents: Map<string, string[]>
  /** The default shared-label list (label ids or names); a person's own list replaces it. */
  sharedLabels: string[]
  /** The colleague page's new-task form requires a project and a due date. Off unless literal true. */
  requireProjectAndDue: boolean
}

const ID_RE = /^[A-Za-z0-9_.@-]{1,64}$/
const TEXT_MAX = 200
const LIST_MAX = 200

export function defaultBoardAccess(): BoardAccessConfig {
  return { enabled: false, broken: false, people: new Map(), agents: new Map(), sharedLabels: [], requireProjectAndDue: false }
}

function brokenBoardAccess(): BoardAccessConfig {
  return { ...defaultBoardAccess(), broken: true }
}

/** Assignee comparison key: trimmed, case-insensitive. */
export function assigneeKey(s: string): string {
  return s.trim().toLowerCase()
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function stringList(v: unknown, opts: { allowNumbers?: boolean } = {}): string[] {
  if (!Array.isArray(v)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of v.slice(0, LIST_MAX)) {
    const s = typeof item === 'string' ? item.trim()
      : opts.allowNumbers && typeof item === 'number' && Number.isFinite(item) ? String(item)
        : ''
    if (!s || s.length > TEXT_MAX) continue
    const k = s.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    out.push(s)
  }
  return out
}

// An agent directory name: lower case, digits, dash; what agents/<name> may be called.
const VAULT_AGENT_RE = /^[a-z0-9][a-z0-9-]{0,49}$/

/** Normalise any parsed value. Never throws. */
export function normaliseBoardAccess(raw: unknown): BoardAccessConfig {
  if (!isPlainObject(raw)) return brokenBoardAccess()
  const out = defaultBoardAccess()
  out.enabled = raw.enabled === true

  const rawPeople = isPlainObject(raw.people) ? raw.people : {}
  for (const [id, p] of Object.entries(rawPeople)) {
    if (!ID_RE.test(id) || !isPlainObject(p)) continue
    const name = typeof p.name === 'string' && p.name.trim() && p.name.trim().length <= TEXT_MAX ? p.name.trim() : id
    const role: BoardRole = (BOARD_ROLES as readonly unknown[]).includes(p.role) ? (p.role as BoardRole) : 'self'
    out.people.set(id, {
      id,
      name,
      assignees: stringList(p.assignees),
      role,
      reports: stringList(p.reports),
      senderIds: stringList(p.senderIds, { allowNumbers: true }),
      vaultAgent: typeof p.vaultAgent === 'string' && VAULT_AGENT_RE.test(p.vaultAgent.trim()) ? p.vaultAgent.trim() : null,
      // Present but not a list: an empty list (shares nothing), not the default.
      sharedLabels: p.sharedLabels === undefined ? null : stringList(p.sharedLabels),
    })
  }
  // Second pass: references must name a known person (exact id), never itself.
  for (const person of out.people.values()) {
    person.reports = person.reports.filter((r) => r !== person.id && out.people.has(r))
  }

  const rawAgents = isPlainObject(raw.agents) ? raw.agents : {}
  for (const [agentId, a] of Object.entries(rawAgents)) {
    if (!ID_RE.test(agentId)) continue
    // A listed agent is scoped even when its entry is malformed: listing it was the owner's decision.
    const people = isPlainObject(a) ? stringList(a.people).filter((pid) => out.people.has(pid)) : []
    out.agents.set(agentId, people)
  }
  out.sharedLabels = stringList(raw.sharedLabels)
  out.requireProjectAndDue = raw.requireProjectAndDue === true
  return out
}

/**
 * The labels shared with this person, in the order of `all` (the label registry). A person's own list replaces
 * the default; an entry matches a label by exact id first, else by name (case-insensitive). An unknown person
 * gets none.
 */
export function sharedLabelsFor<L extends { id: string; name: string }>(cfg: BoardAccessConfig, personId: string, all: readonly L[]): L[] {
  const person = cfg.people.get(personId)
  if (!person) return []
  const entries = person.sharedLabels ?? cfg.sharedLabels
  if (!entries.length) return []
  const ids = new Set<string>()
  for (const entry of entries) {
    const hit = all.find((l) => l.id === entry) ?? all.find((l) => l.name.trim().toLowerCase() === entry.toLowerCase())
    if (hit) ids.add(hit.id)
  }
  return all.filter((l) => ids.has(l.id))
}

export function readBoardAccess(path: string = BOARD_ACCESS_PATH): BoardAccessConfig {
  if (!existsSync(path)) return defaultBoardAccess()
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf-8'))
  } catch {
    logger.warn({ path }, 'board-access: unreadable, sub-agent tokens are locked out of the board until it is fixed')
    return brokenBoardAccess()
  }
  const cfg = normaliseBoardAccess(parsed)
  if (cfg.broken) logger.warn({ path }, 'board-access: not a JSON object, sub-agent tokens are locked out of the board until it is fixed')
  return cfg
}

// ---- Visibility ----------------------------------------------------------------

export const ALL_CARDS = 'all' as const
export type VisibleAssignees = Set<string> | typeof ALL_CARDS

/**
 * The people whose cards a person may see: the person first, then the others in file order. An unknown person
 * sees nobody, an "all" person everybody. A lead's reports are walked recursively with a visited set, so a cycle
 * terminates; the reports' OWN roles do not widen the lead's view (a lead whose report is "all" still sees only
 * the report's tree).
 */
export function visiblePeople(cfg: BoardAccessConfig, personId: string): BoardPerson[] {
  const person = cfg.people.get(personId)
  if (!person) return []
  const others = [...cfg.people.values()].filter((p) => p.id !== person.id)
  if (person.role === 'all') return [person, ...others]
  const visited = new Set<string>()
  const stack = [person.id]
  while (stack.length) {
    const id = stack.pop()!
    if (visited.has(id)) continue
    visited.add(id)
    const p = cfg.people.get(id)
    if (!p) continue
    if (id === person.id ? person.role === 'lead' : true) stack.push(...p.reports)
  }
  return [person, ...others.filter((p) => visited.has(p.id))]
}

/** The assignee keys (assigneeKey) of the visiblePeople, or ALL_CARDS. An unknown person sees nothing. */
export function visibleAssignees(cfg: BoardAccessConfig, personId: string): VisibleAssignees {
  if (cfg.people.get(personId)?.role === 'all') return ALL_CARDS
  return new Set(visiblePeople(cfg, personId).flatMap((p) => p.assignees.map(assigneeKey)))
}

/** An unassigned card is visible to ALL_CARDS only. */
export function cardVisible(visible: VisibleAssignees, card: { assignee: string | null }): boolean {
  if (visible === ALL_CARDS) return true
  if (typeof card.assignee !== 'string' || !card.assignee.trim()) return false
  return visible.has(assigneeKey(card.assignee))
}

export function assigneeAllowed(visible: VisibleAssignees, assignee: string): boolean {
  if (!assignee.trim()) return false
  return visible === ALL_CARDS || visible.has(assigneeKey(assignee))
}

/**
 * The name to show for a card's assignee: the person's name (so the several assignee strings of one person read as
 * one), the raw string when it belongs to none of `people`, null for an unassigned card. `people` is the viewer's
 * visiblePeople, so a string shared with someone outside that set never shows the outsider's name, and a string
 * listed under the viewer and another person reads as the viewer's own (the viewer comes first).
 */
export function assigneeName(people: readonly BoardPerson[], assignee: string | null): string | null {
  if (typeof assignee !== 'string' || !assignee.trim()) return null
  const key = assigneeKey(assignee)
  return people.find((p) => p.assignees.some((a) => assigneeKey(a) === key))?.name ?? assignee.trim()
}

// ---- Principal and person ---------------------------------------------------------

/** A sub-agent token principal that the board config confines (or locks out, when broken). */
export function isScopedBoardAgent(cfg: BoardAccessConfig, tokenAgent: string | undefined): boolean {
  if (!tokenAgent) return false
  if (cfg.broken) return true
  return cfg.enabled && cfg.agents.has(tokenAgent)
}

export const BOARD_PERSON_HEADER = 'x-board-person'
export const BOARD_SENDER_HEADER = 'x-board-sender'

export type PersonResolution =
  | { ok: true; person: BoardPerson }
  | { ok: false; status: 400 | 403; error: string }

/**
 * Which person a scoped agent's request acts for. One mapped person is implied
 * (a header, if sent, must still name that person). Several need
 * X-Board-Person or X-Board-Sender. A person not mapped to THIS agent is never
 * accepted, whatever the header says.
 */
export function resolveBoardPerson(
  cfg: BoardAccessConfig,
  agent: string,
  hdr: { person?: string; sender?: string },
): PersonResolution {
  const mapped = cfg.agents.get(agent) ?? []
  if (mapped.length === 0) return { ok: false, status: 403, error: 'this agent serves no person on the board' }
  const personHdr = hdr.person?.trim() || undefined
  const senderHdr = hdr.sender?.trim() || undefined

  let byPerson: string | undefined
  if (personHdr !== undefined) {
    if (!mapped.includes(personHdr)) return { ok: false, status: 403, error: 'X-Board-Person is not a person this agent serves' }
    byPerson = personHdr
  }
  let bySender: string | undefined
  if (senderHdr !== undefined) {
    const hits = mapped.filter((pid) => cfg.people.get(pid)?.senderIds.includes(senderHdr))
    if (hits.length !== 1) return { ok: false, status: 403, error: 'X-Board-Sender does not identify exactly one person this agent serves' }
    bySender = hits[0]
  }
  if (byPerson && bySender && byPerson !== bySender) {
    return { ok: false, status: 400, error: 'X-Board-Person and X-Board-Sender name different people' }
  }
  const chosen = byPerson ?? bySender ?? (mapped.length === 1 ? mapped[0] : undefined)
  if (!chosen) {
    return { ok: false, status: 400, error: 'this agent serves several people: send X-Board-Person or X-Board-Sender' }
  }
  return { ok: true, person: cfg.people.get(chosen)! }
}

// ---- Gate -------------------------------------------------------------------------

export const BOARD_API_PREFIX = '/api/board'

/** Decoded, lower-cased, slash-collapsed: no spelling variant of a path slips past a prefix test. */
function canonicalPath(path: string): string {
  let p = path
  try { p = decodeURIComponent(path) } catch { /* keep raw */ }
  return p.toLowerCase().replace(/\/{2,}/g, '/')
}

/** The whole kanban family: /api/kanban, /api/kanban/..., /api/kanban-projects..., and any future /api/kanban<anything>. */
export function isKanbanFamilyPath(path: string): boolean {
  return canonicalPath(path).startsWith('/api/kanban')
}

export function isBoardPath(path: string): boolean {
  const p = canonicalPath(path)
  return p === BOARD_API_PREFIX || p.startsWith(`${BOARD_API_PREFIX}/`)
}

export interface BoardGateAuth {
  kind: string
  tokenAgent?: string
}

/**
 * null = let it through; otherwise the reason for a 403 (rule 'board-scope').
 * Two principals may reach /api/board: a sub-agent token board-access.json
 * lists, and a colleague board session (kind 'colleague').
 * Decided before any route runs, for gated paths. Prefix-based on purpose: a
 * kanban route added later is closed to a scoped agent without editing a list.
 * The config is read only for a kanban-family request by a sub-agent token or
 * for a /api/board request, so every other request costs nothing here.
 */
export function boardGateDecision(auth: BoardGateAuth, path: string, getConfig: () => BoardAccessConfig): string | null {
  const board = isBoardPath(path)
  // A colleague board login (colleague-sessions.ts). The colleague gate already keeps it off every other path; here
  // the board itself must be on and readable. Which person it acts as is the session's, checked by the route.
  if (auth.kind === 'colleague') {
    // Off the board this gate has nothing to say: the colleague gate decided every other path already.
    if (!board) return null
    const cfg = getConfig()
    if (cfg.broken) return 'board-access.json is unreadable; the board is closed until the owner fixes it'
    if (!cfg.enabled) return 'the scoped board is turned off'
    return null
  }
  const tokenAgent = auth.kind === 'token' ? auth.tokenAgent : undefined
  if (!board && !(tokenAgent && isKanbanFamilyPath(path))) return null
  const cfg = getConfig()
  const scoped = isScopedBoardAgent(cfg, tokenAgent)
  if (!scoped) return board ? 'the scoped board is only for agents listed in board-access.json; use /api/kanban' : null
  if (cfg.broken) return 'board-access.json is unreadable; the board is closed to sub-agent tokens until the owner fixes it'
  if (!board) return 'this agent has a scoped board: use /api/board/*, not /api/kanban'
  return null
}
