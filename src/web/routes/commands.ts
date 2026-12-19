// Owner slash commands over HTTP (CMD920, ELSOKOR922 spec D-4).
//
//   POST /api/commands/dispatch   {text, chatId, messageId?} -> {handled, outcome, replies}
//   GET  /api/commands/menu       the Telegram command menu from the registry
//
// The caller is the main session's UserPromptSubmit hook
// (scripts/hooks/marveen-commands.py): it sees the owner's Telegram message
// BEFORE the model does, posts it here, sends `replies` back on the main bot
// and blocks the turn (exit 2) -- a registry command costs no model tokens.
//
// `handled: false` means "not ours, let the model have it": not a slash
// command, a slash word the registry does not know (/kanban, /ujchat -- the
// agent's own instruction-level commands), or a chat that is not the owner's.
// Nothing is run and nothing is replied in that case, so the hook can pass
// the prompt through unchanged.
//
// The dashboard token is the credential (the gate in web.ts answers 401
// without it). A call carrying an agent identity is refused (the same check
// as the custom-commands CRUD). That alone rests on the ABSENCE of a header,
// and every fleet agent shares the token, so a WRITE also needs positive
// evidence: `messageId`, the Telegram message it came in, must be on record in
// the channel plugin's own inbound log (write-evidence.ts; #1530 review).
// SLACKCMD1211: `provider: "slack"` is the owner's "!word" from the main bot's
// Slack DM (dispatchForSlack); there the evidence of a write is the message
// itself, read back from Slack by this server (slack-command-evidence.ts).

import type http from 'node:http'
import { json, readBody } from '../http-helpers.js'
import { parseCommand, resolveCommand, dispatchCommand, botCommandList, isHelpRequest, hasCommand, type DispatchOutcome } from '../commands.js'
import { resolveOwnerIdentity, readDiscordOwnerSetting, DISCORD_USER_ID_RX, OWNER_UNSET_REPLY, type OwnerIdentity,
  readSlackOwnerSetting, readSlackCommandWritesSetting, SLACK_USER_ID_RX, SLACK_COMMAND_WRITES_KEY } from '../../owner-identity.js'
import { checkWriteEvidence, WRITE_EVIDENCE_REPLY, type WriteEvidenceCheck } from '../write-evidence.js'
import { liveSlackWriteEvidence, liveSlackOwnerDm, normalizeDispatchedText, SLACK_DM_RX, SLACK_TS_RX, SLACK_WRITE_EVIDENCE_REPLY, type SlackWriteEvidenceCheck,
  type SlackOwnerDmCheck } from '../slack-command-evidence.js'
import { onMainTurnEnded } from '../main-model.js'
import { logger } from '../../logger.js'
import type { RouteContext } from './types.js'

const AGENT_BODY_FIELDS = ['agent_id', 'agent', 'from_agent', 'updated_by', 'requested_by'] as const
const AGENT_HEADERS = ['x-agent-id', 'x-agent-name', 'x-marveen-agent'] as const

// Non-null = the call is refused, with the reason.
export function agentIdentityOf(req: http.IncomingMessage, body: unknown, auth: RouteContext['auth']): string | null {
  if (auth?.kind === 'federation') return `federation peer ${auth.peer ?? '?'}`
  for (const h of AGENT_HEADERS) {
    const v = req.headers[h]
    if (typeof v === 'string' && v.trim()) return `${h}: ${v.trim()}`
  }
  if (body && typeof body === 'object') {
    for (const f of AGENT_BODY_FIELDS) {
      const v = (body as Record<string, unknown>)[f]
      if (typeof v === 'string' && v.trim()) return `${f}: ${v.trim()}`
    }
  }
  return null
}

// The hook's own identity claim, not an "agent identity" in the sense
// agentIdentityOf() above refuses -- that check is about a caller
// impersonating a fleet agent; this one is the same hook (main or
// sub-agent) telling the server which session it runs in, so a WRITE
// resolved for a sub-agent can be refused server-side (see dispatchForChat).
// Missing/non-boolean defaults to true (older hook builds that predate this
// field, or a manual call): the strict behaviour is to trust the caller,
// not to widen the refusal to callers that never claimed anything.
export function mainSessionFromBody(b: Record<string, unknown>): boolean {
  return typeof b.mainSession === 'boolean' ? b.mainSession : true
}

export interface DispatchResult {
  handled: boolean
  outcome: DispatchOutcome | 'not-owner' | 'owner-unset' | 'sub-agent-write-refused' | 'deferred' | 'forwarded-refused' | 'write-evidence-refused' | 'discord-write-refused'
    | 'not-dm' | 'not-main-session' | 'not-owner-dm' | 'owner-dm-unverified' | 'slack-writes-off' | 'slack-custom-refused'
  replies: string[]
}

// The route's decision, separated from HTTP for the tests. `ownerChatId` is
// the owner chat this install resolves (null = none configured: nothing runs).
// `mainSession` is the caller's own identity claim (the hook knows which
// session it runs in; the server does not) -- a WRITE resolved for a
// non-main caller is refused HERE, one line, without ever running it. A
// sub-agent's READ commands go through unchanged (ELSOKOR922 fix-forward
// (3): the old gate lived in the Python hook and blocked every non-/usage
// command for a sub-agent, reads included, sending them to the model at
// full token cost instead of the free hook round trip).
//
// `deferWrites`: the hook's first call. A runnable WRITE is not run now but
// answered `deferred` -- while the UserPromptSubmit hook is still running,
// Claude Code already shows the owner's own (about to be blocked) turn as
// live (spinner + `esc to interrupt`), so every write's quiet gate read its
// OWN turn as "pane-busy" and refused, every time (measured on the test bot,
// ELSOKOR922 Phase 7). The hook then re-sends the command once, from a
// detached watcher that wakes on the hook process's exit.
// `forwarded`: the Telegram message was forwarded (the plugin patch marks it,
// scripts/patch-telegram-plugin.py). The owner forwarding someone else's
// "/model opus keep" must not run it (ELSOKOR922 spec 5.; measured on the
// test bot before the patch: a forwarded /status ran).
// OWNERAUTHGUESS1106 (Samu 71849): with several paired DMs and no explicit owner id, a registry command is answered
// with one generic line (nothing about who the owner is) instead of being run for, or refused to, a guessed owner.
// Anything that is not a registry command passes as before.
export function ownerUnsetResult(text: string, identity: OwnerIdentity): DispatchResult | null {
  if (identity.chatId !== null || !identity.ambiguous) return null
  // recognised the way dispatchForChat recognises a registry command (resolveCommand)
  const parsed = parseCommand(text)
  if (!parsed || !resolveCommand(parsed.name, isHelpRequest(parsed.args) ? [] : parsed.args)) return null
  return { handled: true, outcome: 'owner-unset', replies: [OWNER_UNSET_REPLY] }
}

export const FORWARDED_REPLY = (name: string) => `Továbbított üzenetből nem futtatok parancsot: /${name}. Ha kell, írd be magad.`

// `messageId` / `evidence`: a WRITE runs only with evidence that the owner's
// chat really sent this message (write-evidence.ts). Checked where the write
// would run -- after the sub-agent refusal and the deferral, so the hook's
// first (deferred) call does not use the message up.
export async function dispatchForChat(
  text: string, chatId: string, ownerChatId: string | null, now = Date.now(), mainSession = true,
  deferWrites = false, forwarded = false, messageId: string | null = null,
  evidence: WriteEvidenceCheck = (r) => checkWriteEvidence(r),
): Promise<DispatchResult> {
  const parsed = parseCommand(text)
  // `/<name> ?` is a read for every command, a write's included: no defer, no
  // sub-agent refusal -- it only explains.
  const helpAsk = parsed !== null && isHelpRequest(parsed.args) && hasCommand(parsed.name)
  const spec = parsed ? resolveCommand(parsed.name, helpAsk ? [] : parsed.args) : null
  if (!parsed || !spec) {
    return { handled: false, outcome: parsed ? 'unknown' : 'not-command', replies: [] }
  }
  if (!ownerChatId || chatId !== ownerChatId) {
    return { handled: false, outcome: 'not-owner', replies: [] }
  }
  if (forwarded) {
    return { handled: true, outcome: 'forwarded-refused', replies: [FORWARDED_REPLY(spec.name)] }
  }
  if (helpAsk) {
    const replies: string[] = []
    await dispatchCommand(text, { reply: async (t: string) => { replies.push(t) }, ownerId: Number(ownerChatId), now })
    return { handled: true, outcome: 'ran', replies }
  }
  if (spec.kind === 'write' && !mainSession) {
    return {
      handled: true,
      outcome: 'sub-agent-write-refused',
      replies: [`/${spec.name} csak a fő chatből írható; ez a parancs mást állítana, és ez a session nem a fő session.`],
    }
  }
  if (spec.kind === 'write' && !spec.planned && deferWrites) {
    return { handled: true, outcome: 'deferred', replies: [] }
  }
  if (spec.kind === 'write' && !spec.planned) {
    const v = evidence({ chatId, messageId, text, now })
    if (!v.ok) {
      logger.warn({ command: spec.name, messageId, reason: v.reason }, 'commands: write refused, no inbound evidence for the message')
      return { handled: true, outcome: 'write-evidence-refused', replies: [WRITE_EVIDENCE_REPLY(spec.name, v.reason)] }
    }
  }
  const replies: string[] = []
  const outcome = await dispatchCommand(text, {
    reply: async (t: string) => { replies.push(t) },
    ownerId: Number(ownerChatId),
    now,
  })
  return { handled: true, outcome, replies }
}

// DCEXT1111 F1s: the same command from the owner's Discord DM (a slash command the Discord overlay turns into the
// "/word" text, answered by the same hook). The owner is the explicit DISCORD_OWNER_USER_ID only. Only READ commands
// run: a write needs the Telegram plugin's inbound evidence (write-evidence.ts), which Discord does not have yet, and a
// custom command (kind write) would answer on Telegram. Those get one line instead. No new command logic: the read
// runs through the same dispatchCommand as on Telegram (a parity test pins it).
export const DISCORD_WRITE_REPLY = (name: string) => `/${name} Discordról nem fut: ez a parancs állít vagy indít valamit, és ahhoz a Telegram-üzenet kell bizonyítéknak. Telegramon kiadhatod.`

export async function dispatchForDiscord(
  text: string, userId: string, ownerUserId: string | null, now = Date.now(), forwarded = false,
  telegramOwnerChatId: string | null = null,
): Promise<DispatchResult> {
  const parsed = parseCommand(text)
  const helpAsk = parsed !== null && isHelpRequest(parsed.args) && hasCommand(parsed.name, 'discord')
  const spec = parsed ? resolveCommand(parsed.name, helpAsk ? [] : parsed.args, 'discord') : null
  if (!parsed || !spec) {
    return { handled: false, outcome: parsed ? 'unknown' : 'not-command', replies: [] }
  }
  if (!ownerUserId || userId !== ownerUserId) {
    return { handled: false, outcome: 'not-owner', replies: [] }
  }
  if (forwarded) {
    return { handled: true, outcome: 'forwarded-refused', replies: [FORWARDED_REPLY(spec.name)] }
  }
  if (!helpAsk && (spec.kind === 'write' || spec.planned)) {
    return { handled: true, outcome: 'discord-write-refused', replies: [DISCORD_WRITE_REPLY(spec.name)] }
  }
  const replies: string[] = []
  const outcome = await dispatchCommand(text, {
    reply: async (t: string) => { replies.push(t) },
    ownerId: Number(telegramOwnerChatId ?? 0),
    now,
    channel: 'discord',
  })
  return { handled: true, outcome, replies }
}

// SLACKCMD1211 (the owner's decisions of 12-11): the owner's "!word" in the MAIN bot's Slack DM, handed over by the same
// hook as "/word" (scripts/hooks/marveen-commands.py run_slack). The gates, in order:
//   - not a registry command on Slack: handled false, the model gets it (an unknown "!word" is the owner's text);
//   - the owner is ONLY the explicit SLACK_OWNER_USER_ID (no allowFrom fallback); anyone else: handled false;
//   - a 1:1 DM only (D...): a channel or a group DM goes to the model untouched;
//   - the main session only (v1): a sub-agent's Slack DM is unchanged, so handled false;
//   - the chat is the main bot's IM with the owner, as Slack itself says (conversations.info, cached per chat;
//     slack-command-evidence.ts checkSlackOwnerDm). For EVERY command, reads too: the hook posts the answer into the
//     chat the prompt names, and a forged block could name another user's DM. Not the owner's IM, or Slack cannot be
//     asked: handled false, no reply (a reply would go to that chat), the model gets the message;
//   - a custom command does not run from Slack in v1 (a prompt command injects owner-voiced text): one line;
//   - a WRITE runs only with SLACK_OWNER_COMMAND_WRITES on (off by default, the owner's session switches it on), and,
//     after the hook's deferral, only when the dashboard read this exact message back from Slack
//     (slack-command-evidence.ts). Without either, one line, nothing runs.
// Reads run through the same dispatchCommand as on Telegram (a parity test pins it), with the channel 'slack'.
export const SLACK_WRITES_OFF_REPLY = (name: string) => `!${name} Slackről most nem fut: ez a parancs állít vagy indít valamit, és a Slackről kiadott író parancsok ki vannak kapcsolva (${SLACK_COMMAND_WRITES_KEY}). A gazda a dashboardon kapcsolhatja be.`
export const SLACK_CUSTOM_REPLY = (name: string) => `!${name} saját parancs, Slackről nem fut. Telegramon vagy a dashboardon kiadhatod.`
export const SLACK_HELP_NOTE = `Slacken a parancs elé ! kell, pl. !status, !board ?. A MODOSÍT parancsok csak bekapcsolt ${SLACK_COMMAND_WRITES_KEY} mellett futnak, a SAJÁT parancsok Slackről nem.`

export interface SlackDispatchOptions {
  now?: number
  mainSession?: boolean
  deferWrites?: boolean
  /** The Slack ts of the message the command came in. */
  messageTs?: string | null
  /** The owner's switch for writes (SLACK_OWNER_COMMAND_WRITES). */
  writesOn?: boolean
  /** The Telegram owner chat, as the pending-write queue's owner id (the same as the Discord path). */
  telegramOwnerChatId?: string | null
  evidence?: SlackWriteEvidenceCheck
  /** Is the chat the owner's IM (default: the live, cached conversations.info check). */
  ownerDm?: SlackOwnerDmCheck
}

export async function dispatchForSlack(
  text: string, userId: string, chatId: string, ownerUserId: string | null, opts: SlackDispatchOptions = {},
): Promise<DispatchResult> {
  const now = opts.now ?? Date.now()
  // Slack stores & < > as entities and the plugin delivers that stored text (Claude Code may escape the <channel> body
  // once more), so "!stop a & b" arrives as "/stop a &amp; b". Decoded HERE, once, for everything below (the review's
  // F3): the command runs on the same normalized text the write evidence compares with Slack's copy, so the text that
  // was verified is the text that runs. Telegram and Discord deliver plain text and are not touched.
  const cmd = normalizeDispatchedText(text)
  const parsed = parseCommand(cmd)
  const helpAsk = parsed !== null && isHelpRequest(parsed.args) && hasCommand(parsed.name, 'slack')
  const spec = parsed ? resolveCommand(parsed.name, helpAsk ? [] : parsed.args, 'slack') : null
  if (!parsed || !spec) {
    return { handled: false, outcome: parsed ? 'unknown' : 'not-command', replies: [] }
  }
  if (!ownerUserId || userId !== ownerUserId) {
    return { handled: false, outcome: 'not-owner', replies: [] }
  }
  if (!SLACK_DM_RX.test(chatId)) {
    return { handled: false, outcome: 'not-dm', replies: [] }
  }
  if (opts.mainSession === false) {
    return { handled: false, outcome: 'not-main-session', replies: [] }
  }
  const dm = await (opts.ownerDm ?? liveSlackOwnerDm)(chatId, ownerUserId)
  if (!dm.ok) {
    logger.warn({ command: spec.name, reason: dm.reason, provider: 'slack' },
      'commands: Slack command in a chat not verified as the owner\'s IM, nothing run or posted, passed to the model')
    return { handled: false, outcome: dm.reason === 'not-owner-dm' ? 'not-owner-dm' : 'owner-dm-unverified', replies: [] }
  }
  if (!helpAsk && spec.source === 'custom') {
    return { handled: true, outcome: 'slack-custom-refused', replies: [SLACK_CUSTOM_REPLY(spec.name)] }
  }
  if (!helpAsk && spec.kind === 'write' && !spec.planned) {
    if (opts.writesOn !== true) {
      return { handled: true, outcome: 'slack-writes-off', replies: [SLACK_WRITES_OFF_REPLY(spec.name)] }
    }
    if (opts.deferWrites) return { handled: true, outcome: 'deferred', replies: [] }
    const v = await (opts.evidence ?? liveSlackWriteEvidence)({ chatId, ts: opts.messageTs ?? null, text: cmd, ownerUserId, now })
    if (!v.ok) {
      logger.warn({ command: spec.name, reason: v.reason, provider: 'slack' }, 'commands: Slack write refused, the message was not read back from Slack')
      return { handled: true, outcome: 'write-evidence-refused', replies: [SLACK_WRITE_EVIDENCE_REPLY(spec.name, v.reason)] }
    }
  }
  const replies: string[] = []
  const outcome = await dispatchCommand(cmd, {
    reply: async (t: string) => { replies.push(t) },
    ownerId: Number(opts.telegramOwnerChatId ?? 0),
    now,
    channel: 'slack',
  })
  if (parsed.name === 'help' && !helpAsk && replies.length > 0) replies[0] = `${SLACK_HELP_NOTE}\n\n${replies[0]}`
  return { handled: true, outcome, replies }
}

export async function tryHandleCommands(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method, auth } = ctx
  if (path === '/api/commands/menu' && method === 'GET') {
    // ?channel=discord: the Discord slash list (scripts/patch-discord-plugin.py); without it the Telegram menu.
    const channel = ctx.url.searchParams.get('channel')
    if (channel !== null && channel !== 'telegram' && channel !== 'discord') {
      json(res, { error: 'unknown channel', known: ['telegram', 'discord'] }, 400)
      return true
    }
    json(res, { commands: botCommandList(channel ?? 'telegram') })
    return true
  }
  // The main session's Stop hook (marveen-commands.py --stop): a turn ended.
  // Only acts when a model hold is past its expiry (the session was busy
  // then); it arms one revert retry -- nothing else reads this.
  if (path === '/api/commands/turn-ended' && method === 'POST') {
    json(res, { armed: onMainTurnEnded(Date.now()) })
    return true
  }
  if (path !== '/api/commands/dispatch') return false
  if (method !== 'POST') {
    json(res, { error: 'Method not allowed' }, 405)
    return true
  }
  let body: unknown
  try {
    body = JSON.parse((await readBody(req, { maxBytes: 64 * 1024 })).toString())
  } catch {
    json(res, { error: 'invalid JSON body' }, 400)
    return true
  }
  const refused = agentIdentityOf(req, body, auth)
  if (refused) {
    logger.warn({ refused }, 'commands: dispatch refused, the call carries an agent identity')
    json(res, { error: `agent identity refused (${refused})` }, 403)
    return true
  }
  const b = (body ?? {}) as Record<string, unknown>
  const text = typeof b.text === 'string' ? b.text : ''
  const chatId = typeof b.chatId === 'string' || typeof b.chatId === 'number' ? String(b.chatId) : ''
  const mainSession = mainSessionFromBody(b)
  if (!text || !chatId) {
    json(res, { error: 'text and chatId are required' }, 400)
    return true
  }
  if (b.provider === 'discord') {
    const userId = typeof b.userId === 'string' ? b.userId : ''
    if (!DISCORD_USER_ID_RX.test(userId)) {
      json(res, { error: 'userId (a Discord user id) is required for provider discord' }, 400)
      return true
    }
    const result = await dispatchForDiscord(text, userId, readDiscordOwnerSetting(), Date.now(), b.forwarded === true, resolveOwnerIdentity().chatId)
    if (result.handled) logger.info({ command: parseCommand(text)?.name, outcome: result.outcome, provider: 'discord' }, 'commands: dispatched')
    else if (result.outcome === 'not-owner') logger.warn({ provider: 'discord' }, 'commands: registry command from a non-owner Discord user, passed to the model')
    json(res, result)
    return true
  }
  if (b.provider === 'slack') {
    const userId = typeof b.userId === 'string' ? b.userId : ''
    if (!SLACK_USER_ID_RX.test(userId)) {
      json(res, { error: 'userId (a Slack user id) is required for provider slack' }, 400)
      return true
    }
    const messageTs = typeof b.messageId === 'string' && SLACK_TS_RX.test(b.messageId) ? b.messageId : null
    const result = await dispatchForSlack(text, userId, chatId, readSlackOwnerSetting(), {
      now: Date.now(), mainSession, deferWrites: b.deferWrites === true, messageTs,
      writesOn: readSlackCommandWritesSetting(), telegramOwnerChatId: resolveOwnerIdentity().chatId,
    })
    if (result.handled) logger.info({ command: parseCommand(text)?.name, outcome: result.outcome, provider: 'slack' }, 'commands: dispatched')
    else if (result.outcome === 'not-owner') logger.warn({ provider: 'slack' }, 'commands: registry command from a non-owner Slack user, passed to the model')
    json(res, result)
    return true
  }
  const deferWrites = b.deferWrites === true
  const messageId = typeof b.messageId === 'string' || typeof b.messageId === 'number' ? String(b.messageId) : null
  // OWNERAUTHGUESS1106: who the owner is comes from the strict identity resolver, never from a delivery guess
  const identity = resolveOwnerIdentity()
  const unset = ownerUnsetResult(text, identity)
  if (unset) {
    logger.warn({ command: parseCommand(text)?.name }, 'commands: refused, several paired DMs and no TELEGRAM_OWNER_USER_ID -- nobody is guessed as the owner')
    json(res, unset)
    return true
  }
  const result = await dispatchForChat(text, chatId, identity.chatId, Date.now(), mainSession, deferWrites, b.forwarded === true, messageId)
  if (result.handled) logger.info({ command: parseCommand(text)?.name, outcome: result.outcome }, 'commands: dispatched')
  else if (result.outcome === 'not-owner') logger.warn({ chatId }, 'commands: registry command from a non-owner chat, passed to the model')
  json(res, result)
  return true
}
