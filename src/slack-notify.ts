/**
 * Slack delivery for owner notifications (SLACKATALLAS1006).
 *
 * The owner moved the fleet's notifications to Slack, onto topic channels.
 * Every Telegram owner/alert send in the dashboard already funnels through
 * src/notify.ts; this module is the Slack side of that funnel, and the CLI
 * (scripts/slack-notify.mjs) uses the same functions so an agent, a scheduled
 * task or scripts/notify.sh posts the same way.
 *
 * Nothing install-specific lives in code:
 *   - channel NAMES resolve through store/slack-channels.json
 *     ({"napindito": "C0...", ...}); a raw C/G/D id is used as given;
 *   - "dm" opens the owner's DM from the owner's USER id (conversations.open):
 *     a D-id is per bot pair, so a fixed one only works for one sender;
 *   - the owner user id is SLACK_OWNER_USER_ID, else the single allowFrom
 *     entry of the main agent's Slack access.json (never a guess between two).
 *
 * Sender: an agent posts with ITS OWN bot token (agents/<name>/.claude/
 * channels/slack/.env). When it has none, or Slack answers not_in_channel /
 * channel_not_found, the message goes out with the MAIN agent's token and the
 * sender's name in front ("[boni] ..."), the way notify.sh attributes today.
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { MAIN_AGENT_ID, PROJECT_ROOT, STORE_DIR } from './config.js'
import { formatForSlackMrkdwn } from './channel-provider.js'

/** Lazy: a module-load join would break every importer whose test mocks config.js partially. */
export function slackChannelMapPath(): string { return join(STORE_DIR, 'slack-channels.json') }
const SLACK_ID_RX = /^[CGD][A-Z0-9]{6,}$/
const USER_ID_RX = /^[UW][A-Z0-9]{6,}$/
/** Slack accepts ~40k chars, but long posts are cut in the client; stay well under. */
export const SLACK_CHUNK = 3500

export type SlackTarget = { kind: 'channel'; id: string } | { kind: 'dm'; userId: string }

export interface SlackDeps {
  fetch: typeof fetch
  readFile: (p: string) => string | null
}

const defaultDeps: SlackDeps = {
  fetch: (...a) => fetch(...a),
  readFile: (p) => { try { return existsSync(p) ? readFileSync(p, 'utf-8') : null } catch { return null } },
}

// ---------------------------------------------------------------------------
// Pure resolution
// ---------------------------------------------------------------------------

/** "dm" | a channel name from the map | a raw C/G/D id. null = cannot resolve (never a guess). */
export function resolveSlackTarget(
  raw: string,
  channelMap: Record<string, string>,
  ownerUserId: string | null,
): SlackTarget | null {
  const t = raw.trim().replace(/^#/, '')
  if (!t) return null
  if (t.toLowerCase() === 'dm') return ownerUserId ? { kind: 'dm', userId: ownerUserId } : null
  if (SLACK_ID_RX.test(t)) return { kind: 'channel', id: t }
  const mapped = channelMap[t] ?? channelMap[t.toLowerCase()]
  return mapped && SLACK_ID_RX.test(mapped) ? { kind: 'channel', id: mapped } : null
}

export function parseChannelMap(raw: string | null): Record<string, string> {
  if (!raw) return {}
  try {
    const v = JSON.parse(raw) as unknown
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {}
    const out: Record<string, string> = {}
    for (const [k, id] of Object.entries(v as Record<string, unknown>)) {
      if (typeof id === 'string' && SLACK_ID_RX.test(id)) out[k] = id
    }
    return out
  } catch {
    return {}
  }
}

/** The owner's Slack user id: explicit setting first, else exactly one allowFrom entry. */
export function resolveOwnerUserId(explicit: string | undefined, accessJson: string | null): string | null {
  const e = (explicit ?? '').trim()
  if (USER_ID_RX.test(e)) return e
  if (!accessJson) return null
  try {
    const a = JSON.parse(accessJson) as { allowFrom?: unknown }
    const list = Array.isArray(a.allowFrom) ? a.allowFrom.filter((x): x is string => typeof x === 'string' && USER_ID_RX.test(x)) : []
    return list.length === 1 ? list[0] : null
  } catch {
    return null
  }
}

export function splitForSlack(text: string, size = SLACK_CHUNK): string[] {
  if (text.length <= size) return [text]
  const out: string[] = []
  let rest = text
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n', size)
    if (cut < size / 2) cut = size
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^\n/, '')
  }
  if (rest) out.push(rest)
  return out
}

// ---------------------------------------------------------------------------
// Paths (main agent's state dir resolved WITHOUT the env override: inside an
// agent session SLACK_STATE_DIR names that agent's dir, not the main one)
// ---------------------------------------------------------------------------

export function mainSlackStateDir(read: (p: string) => string | null = defaultDeps.readFile): string {
  const installScoped = join(PROJECT_ROOT, '.claude', 'channels', 'slack')
  const legacy = join(homedir(), '.claude', 'channels', 'slack')
  const has = (d: string) => read(join(d, '.env')) !== null
  return has(legacy) && !has(installScoped) ? legacy : installScoped
}

export function agentSlackStateDir(agent: string): string {
  return join(PROJECT_ROOT, 'agents', agent, '.claude', 'channels', 'slack')
}

/**
 * APPROVALSLACK1030 (Samu 66026, Dani 66016 (b)): before an owner message goes straight to a raw DM id (no
 * conversations.open: the bot lacks im:write, measured by Marveen 66022), is that channel really the owner's DM with
 * our bot? Read with im:history: among the last 50 messages, no human other than the owner wrote (our bot aside).
 * 'foreign': someone else wrote there, do not post. 'unknown': the check could not run (no token, no owner id, an API
 * error): the caller posts anyway, the id's source being protected (loosens + db-write-gate). Never throws.
 */
export async function ownerDmVerdict(channel: string, ownerUserId: string | null, deps: Partial<SlackDeps> = {}): Promise<'ok' | 'foreign' | 'unknown'> {
  const d: SlackDeps = { ...defaultDeps, ...deps }
  try {
    if (!/^D[A-Z0-9]{6,}$/.test(channel) || !ownerUserId) return 'unknown'
    const token = tokenFrom(mainSlackStateDir(d.readFile), d)
    if (!token) return 'unknown'
    const auth = await api(d, token, 'auth.test', {}) as { ok: boolean; user_id?: string }
    if (!auth.ok || !auth.user_id) return 'unknown'
    const h = await api(d, token, 'conversations.history', { channel, limit: 50 }) as { ok: boolean; messages?: Array<{ user?: unknown; bot_id?: unknown }> }
    if (!h.ok || !Array.isArray(h.messages)) return 'unknown'
    const humans = new Set(h.messages.filter((m) => typeof m.user === 'string' && !m.bot_id).map((m) => m.user as string))
    humans.delete(auth.user_id)
    humans.delete(ownerUserId)
    return humans.size === 0 ? 'ok' : 'foreign'
  } catch {
    return 'unknown'
  }
}

/** The main agent's bot token (xoxb), or null: the dashboard's own Slack calls use it (APPROVALSLACK1030 (2)). */
export function mainBotToken(deps: Partial<SlackDeps> = {}): string | null {
  const d: SlackDeps = { ...defaultDeps, ...deps }
  return tokenFrom(mainSlackStateDir(d.readFile), d)
}

function tokenFrom(dir: string, deps: SlackDeps): string | null {
  const raw = deps.readFile(join(dir, '.env'))
  if (!raw) return null
  const m = raw.match(/^SLACK_BOT_TOKEN=(.+)$/m)
  const tok = m ? m[1].trim() : ''
  return tok.startsWith('xoxb-') ? tok : null
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

export interface SendResult {
  ok: boolean
  channel?: string
  /** 'own' = the sender's bot; 'main' = fell back to the main agent's bot. */
  via?: 'own' | 'main'
  error?: string
}

async function api(deps: SlackDeps, token: string, method: string, body: Record<string, unknown>): Promise<{ ok: boolean; error?: string; channel?: { id?: string } }> {
  const resp = await deps.fetch(`https://slack.com/api/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  })
  if (!resp.ok) return { ok: false, error: `http_${resp.status}` }
  return (await resp.json()) as { ok: boolean; error?: string; channel?: { id?: string } }
}

/**
 * Slack's mandatory escape for text it must show as written (& < >): no <url|label> link, no @-mention, no channel
 * reference can come out of it. Exported for tests.
 */
export function slackEscape(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

async function postWith(deps: SlackDeps, token: string, target: SlackTarget, text: string, raw = false): Promise<SendResult> {
  let channel: string
  if (target.kind === 'dm') {
    const opened = await api(deps, token, 'conversations.open', { users: target.userId })
    if (!opened.ok || !opened.channel?.id) return { ok: false, error: opened.error ?? 'dm_open_failed' }
    channel = opened.channel.id
  } else {
    channel = target.id
  }
  // raw (APPROVALSLACK1030, Dani 55614 F1): text another agent wrote, shown as written: escaped, never turned into mrkdwn
  // links ([label](url) would become <url|label>, a link whose label lies about its address).
  for (const chunk of splitForSlack(raw ? slackEscape(text) : formatForSlackMrkdwn(text))) {
    const r = await api(deps, token, 'chat.postMessage', { channel, text: chunk, unfurl_links: false, unfurl_media: false })
    if (!r.ok) return { ok: false, channel, error: r.error ?? 'post_failed' }
  }
  return { ok: true, channel }
}

const FALLBACK_ERRORS = new Set(['not_in_channel', 'channel_not_found', 'dm_open_failed', 'cannot_dm_bot', 'user_not_found'])

/**
 * PWRESETPATH1205: whether sendSlackNotification(rawTarget, ..., { ownerUserId }) would find a target and the main
 * bot's token, computed without sending (the two checks it makes before posting). Never throws.
 */
export function slackSendReady(rawTarget: string, ownerUserId: string | undefined, deps: Partial<SlackDeps> = {}): boolean {
  const d: SlackDeps = { ...defaultDeps, ...deps }
  try {
    const mainDir = mainSlackStateDir(d.readFile)
    const owner = resolveOwnerUserId(ownerUserId, d.readFile(join(mainDir, 'access.json')))
    return resolveSlackTarget(rawTarget, parseChannelMap(d.readFile(slackChannelMapPath())), owner) !== null && tokenFrom(mainDir, d) !== null
  } catch {
    return false
  }
}

/**
 * Post `text` to `rawTarget` as `sender` (an agent name, or the main agent when
 * omitted). Never throws: a delivery failure comes back as { ok: false }.
 */
export async function sendSlackNotification(
  rawTarget: string,
  text: string,
  opts: { sender?: string; ownerUserId?: string; raw?: boolean; deps?: Partial<SlackDeps> } = {},
): Promise<SendResult> {
  const deps: SlackDeps = { ...defaultDeps, ...opts.deps }
  try {
    const mainDir = mainSlackStateDir(deps.readFile)
    const owner = resolveOwnerUserId(opts.ownerUserId, deps.readFile(join(mainDir, 'access.json')))
    const target = resolveSlackTarget(rawTarget, parseChannelMap(deps.readFile(slackChannelMapPath())), owner)
    if (!target) return { ok: false, error: `unresolved_target:${rawTarget}` }
    const sender = opts.sender && opts.sender !== MAIN_AGENT_ID ? opts.sender : null
    const mainToken = tokenFrom(mainDir, deps)
    const ownToken = sender ? tokenFrom(agentSlackStateDir(sender), deps) : mainToken
    if (ownToken) {
      const r = await postWith(deps, ownToken, target, text, opts.raw)
      if (r.ok) return { ...r, via: sender ? 'own' : 'main' }
      if (!sender || !FALLBACK_ERRORS.has(r.error ?? '')) return r
    }
    if (!mainToken) return { ok: false, error: 'no_slack_token' }
    const r = await postWith(deps, mainToken, target, sender ? `[${sender}] ${text}` : text, opts.raw)
    return r.ok ? { ...r, via: 'main' } : r
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

