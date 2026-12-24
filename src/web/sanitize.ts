import { resolve, sep } from 'node:path'

// NFD + combining-mark strip so Hungarian input like "etrendiro" decays
// to "etrendiro" instead of silently losing every accented character
// and producing "trendr".
// Whitespace becomes a hyphen, like sanitizeScheduleName: "Lean Writer" used
// to decay to "leanwriter", a name nobody typed. Every lookup resolves an
// existing directory name, which never contains whitespace, so this changes
// only what a NEW name becomes.
export function sanitizeAgentName(raw: string): string {
  return raw.trim().toLowerCase()
    .replace(/\s+/g, '-')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 50)
}

// GMAINSLUGFIXDASH1217: the id a NEW agent gets. Gromzo (mxd) binds an agent only by an id of at most 32 characters
// (MXD_AGENT_SLUG_RE), so a new id is cut there, and a hyphen the cut leaves at the end is dropped. Only the create
// points call this: sanitizeAgentName stays at 50, because it also resolves EXISTING ids (and skill names), and an
// existing 33-50 character agent must stay reachable.
export const NEW_AGENT_ID_MAX = 32
export function newAgentId(raw: string): string {
  return sanitizeAgentName(raw).slice(0, NEW_AGENT_ID_MAX).replace(/-+$/, '')
}

// Ids the message layer already owns, so a main agent must never take one
// (FLEETRESERVEDNAME1021). 'system' is the in-process directive sender and is
// 403'd on every POST lane; 'telegram-coordinator' is 403'd too; 'heartbeat'
// and 'channel-coordinator' are hidden as chat threads. A main agent with one
// of these ids could not send, or would speak as something it is not.
// FIGURAKULCS1125: the desktop companion's sender id. A code constant, never a key name: the messages route takes it
// as `from` only from a 'companion' scoped device key, and delivery frames it as the owner writing on the desktop
// companion (agent-message-wrap.ts, 'companion-inbound'). Reserved like the other message-layer ids, so no agent can
// be created under it.
export const COMPANION_SENDER_ID = 'desktop-companion'
// CODEXGROMZOCH1213: the Gromzo bridge's sender ids (gromzo-codex-bridge.ts), in-process only: the messages route
// refuses both as `from`. GROMZO_OWNER_SENDER_ID is the verified owner's typed text in the owner DM, delivered as
// 'gromzo-inbound' (the server builds the envelope and escapes the text, as for the companion); GROMZO_SENDER_ID is
// every other Gromzo message, framed untrusted.
export const GROMZO_OWNER_SENDER_ID = 'gromzo-owner'
export const GROMZO_SENDER_ID = 'gromzo'
// The Telegram Codex bridge's sender ids (telegram-codex-bridge.ts), both in-process only: the messages route refuses
// both as `from`. The owner's message to the agent's own Telegram bot comes from TELEGRAM_CODEX_OWNER_SENDER_ID as
// channel-inbound (with its own preamble); any other allowed sender's comes from TELEGRAM_CODEX_SENDER_ID as untrusted
// data.
export const TELEGRAM_CODEX_SENDER_ID = 'telegram-codex'
export const TELEGRAM_CODEX_OWNER_SENDER_ID = 'telegram-codex-owner'
// NOTIFYGROMZOFOLLOW1218 (PR-B): the dashboard's owner-alert relay on a Gromzo install, in-process only (the messages
// route refuses both as `from`). OWNER_ALERT_SENDER_ID carries an alert for the owner (the dashboard's own, or the
// stored ones from the node file and the outbox, framed); NOTIFY_SCRIPT_SENDER_ID carries one line of the scripts'
// file (notify.sh with no agent). Delivered as 'owner-alert': the forwarding instruction stands OUTSIDE the untrusted
// block, the text inside. Only relayOwnerViaMainAgent and the pending flush write them (a source scan pins that).
export const OWNER_ALERT_SENDER_ID = 'owner-alert'
export const NOTIFY_SCRIPT_SENDER_ID = 'notify-script'

export const MESSAGE_LAYER_RESERVED_AGENT_IDS: readonly string[] =
  ['system', 'heartbeat', 'telegram-coordinator', 'channel-coordinator', COMPANION_SENDER_ID, GROMZO_OWNER_SENDER_ID, GROMZO_SENDER_ID, TELEGRAM_CODEX_SENDER_ID, TELEGRAM_CODEX_OWNER_SENDER_ID, OWNER_ALERT_SENDER_ID, NOTIFY_SCRIPT_SENDER_ID]

// First path segments the agents API serves itself (AGENTROUTERESERVED1114):
// GET /api/agents/activity, GET /api/agents/status, POST /api/agents/model-suggest,
// GET /api/agents/export-all, POST /api/agents/import, and POST /api/agents/install-package
// (the agent package installer, MIOAGENTINSTALL1114). They are matched before the
// generic /api/agents/:name routes, so an agent with one of these names would have
// its own address answered by the fixed handler. THE one list of them: a new fixed
// route under /api/agents/ gets its segment added HERE, and
// src/__tests__/agent-route-reserved-names.test.ts scans the source and goes red
// until it is. The scan reads the prefix written out, as a string or in a regex;
// a path put together from a prefix constant and a segment kept elsewhere is
// invisible to it (and to any source scan), so write the full path at the route.
export const AGENT_ROUTE_RESERVED_IDS: readonly string[] =
  ['activity', 'status', 'model-suggest', 'export-all', 'import', 'install-package']

// The fixed reserved ids: no main agent and no sub-agent may take one.
// Literals, not imports: the shell migration script keeps the same two lists, and
// a test pins both to the source constants. This is only the FIXED part: the
// voice channel id is configurable (VOICECHANNELID1022), so the full list,
// RESERVED_AGENT_IDS, is built in config.ts. Kept here so this module stays a
// leaf with no load-time .env read.
export const FIXED_RESERVED_AGENT_IDS: readonly string[] =
  [...MESSAGE_LAYER_RESERVED_AGENT_IDS, ...AGENT_ROUTE_RESERVED_IDS]

// Same rules as sanitizeAgentName -- used for skill names to prevent path traversal.
export function sanitizeSkillName(raw: string): string {
  return sanitizeAgentName(raw)
}

export function sanitizeScheduleName(raw: string): string {
  return raw.trim().toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
}

// Joins segments and verifies the resolved path stays inside `base`. Throws on escape.
export function safeJoin(base: string, ...parts: string[]): string {
  const resolvedBase = resolve(base)
  const target = resolve(base, ...parts)
  if (target !== resolvedBase && !target.startsWith(resolvedBase + sep)) {
    throw new Error(`Path traversal rejected: ${parts.join('/')}`)
  }
  return target
}

export function shellEscape(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'"
}

// A path as ONE shell word for a recipe line: as it is when it holds only letters, combining marks (a
// decomposed accent), digits (any script) and characters the shell leaves alone (a tilde inside a path
// is not expanded, but a leading one is, so that stays quoted). Then the line stays byte for byte
// what it was, and a profile allow-list prefix still matches. Single-quoted otherwise: a space in
// PROJECT_ROOT split the helper path in two.
export function shellWord(s: string): string {
  return /^(?!~)[\p{L}\p{M}\p{N}_@%+=:,./~-]+$/u.test(s) ? s : shellEscape(s)
}
