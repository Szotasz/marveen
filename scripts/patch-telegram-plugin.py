#!/usr/bin/env python3
"""
Take /status and /help away from the Telegram channel plugin (ELSOKOR922 D-4),
mark forwarded messages in the inbound meta (forwarded="1"), carry the
excerpt a reply quotes (reply_to_message_id, reply_to_text), record every
inbound message the bot receives (the evidence owner WRITE commands need),
strip the invisible Unicode characters a pasted or forwarded text can carry
out of the text handed to the model, and -- only while
TELEGRAM_TOPICS_ENABLED is on -- carry the topic of a message in and the
answer back into it (see TOPICS_STEPS). While TELEGRAM_REPLY_BUTTONS is off
the reply tool sends no answer buttons (see KBD_OFF_CHECK).

The official plugin (claude-plugins-official/telegram/<ver>/server.ts) answers
/status ("Paired as ...") and /help itself, inside its bot poller -- those
messages never reach the session, so Marveen's command hook
(scripts/hooks/marveen-commands.py) cannot answer them. This script removes
the two handlers (and the plugin's own command menu, which would advertise
them with the plugin's meaning), leaving /start and everything else intact.
Without the handlers the two words arrive as ordinary text messages, exactly
like /usage does today, and the hook takes them.

Runs at every channel start (scripts/channels.sh), before the plugin is
spawned, over every cached plugin version in ONE cache: the one this install
launches from ($CLAUDE_CONFIG_DIR/plugins/cache, or ~/.claude/plugins/cache
when the variable is unset). Never both: an install with its own config dir
must not rewrite the user-level cache other Claude Code sessions load
(maintainer review on #1529, 2026-09-25).

- idempotent: a file carrying the marker is left alone;
- all-or-nothing per patch: if ANY anchor of a patch is missing (a plugin
  update changed the code), that patch is left out and one loud line says so
  -- /status and /help then fall back to the plugin's own answers, or a
  forwarded command is not refused; the channel itself is not touched;
- always exits 0: a failed patch must never stop the channel from starting
  (the one exception is a --topics, --buttons or --reactions value other than
  on or off, or a bad --buttons-max-age: exit 2, nothing patched; channels.sh
  passes none of them);
- the answer-buttons patch (c67f5f34: inline keyboard under the message, a
  tap comes back as an ordinary text message) inserts WHOLE LINES only, each
  carrying its marker, so taking it back is deleting the lines that carry
  "MARVEEN-PATCH(c67f5f34-kbd)" (the file is then byte-identical to the one
  patched without it; tested). It has its own apply function: a file carrying
  an older version of those lines (the reply keyboard) is rebuilt in place;
- with --state FILE, the outcome per file (and per patch) is written there as
  JSON, so /status can say in one line when a patch is missing
  (src/web/system-status.ts) instead of the command silently falling back.

Usage: patch-telegram-plugin.py [--state FILE] [--topics on|off] [--buttons on|off] [--buttons-max-age HOURS]
                                [--reactions on|off] [<plugins cache root>]
(default root: $CLAUDE_CONFIG_DIR/plugins/cache, else ~/.claude/plugins/cache;
without --topics the TELEGRAM_TOPICS_ENABLED setting of this install decides,
without --buttons the TELEGRAM_REPLY_BUTTONS setting, default on,
without --buttons-max-age the TELEGRAM_REPLY_BUTTONS_MAX_AGE_HOURS setting, default 0 = never expire,
without --reactions the TELEGRAM_REACTIONS_ENABLED setting, default off)
"""
import json
import os
import re
import sys
import time

MARKER = "// MARVEEN-PATCH(elsokor922-d4): /status and /help belong to the command hook"
FWD_MARKER = "// MARVEEN-PATCH(elsokor922-fwd): forwarded flag for the command hook"
EVID_MARKER = "// MARVEEN-PATCH(cmd920-evid): inbound evidence for owner write commands"
KBD_MARKER = "// MARVEEN-PATCH(c67f5f34-kbd): one-tap answer buttons"
QUOTE_MARKER = "// MARVEEN-PATCH(quote1101): quoted excerpt of a reply"
SILENT_MARKER = "// MARVEEN-PATCH(tgsilent): reply without a notification sound"

# Each anchor is the handler's full block, up to its closing `})` at column 0.
ANCHORS = [
    ("help handler", re.compile(r"^bot\.command\('help', async ctx => \{\n.*?^\}\)\n", re.DOTALL | re.MULTILINE)),
    ("status handler", re.compile(r"^bot\.command\('status', async ctx => \{\n.*?^\}\)\n", re.DOTALL | re.MULTILINE)),
    ("setMyCommands menu", re.compile(r"^( *)void bot\.api\.setMyCommands\(\n.*?\n\1\)\.catch\(\(\) => \{\}\)\n", re.DOTALL | re.MULTILINE)),
]

# The inbound meta says nothing about forwarding, so a forwarded message that
# carries a command is byte-identical to one the owner typed (measured on the
# test bot, 2026-09-23: a forwarded /status ran). One meta key more, right
# after user_id, and the hook refuses to run a forwarded command.
FWD_ANCHOR = ("inbound meta user_id", re.compile(r"^( *)user_id: String\(from\.id\),\n", re.MULTILINE))

# When the owner replies to an earlier message (Telegram "Reply", or a
# selected part of it), the update carries reply_to_message and, for a
# selection, quote -- but the meta drops both, so the session sees only "erre"
# with nothing to point at (owner report, 2026-11-01). Two meta keys more:
# reply_to_message_id, and reply_to_text, a single-line EXCERPT only (the
# selected part when there is one, else the start of the quoted message;
# whitespace collapsed, at most 300 characters), never the whole history.
# reply_to_selected="1" marks that the excerpt is the owner's own selection.
# The 300 counts code points (Array.from), so an emoji is never cut in half; an
# empty selection falls back to the quoted message (||, not ??); a reply to a
# message with no text or caption (sticker, voice) carries no reply_to_text.
QUOTE_ANCHOR = ("inbound meta ts", re.compile(r"^( *)ts: new Date\(\(ctx\.message\?\.date \?\? 0\) \* 1000\)\.toISOString\(\),\n", re.MULTILINE))
QUOTE_INSERT = (
    "{indent}...(ctx.message?.reply_to_message ? ((excerpt, selected) => ({{ "
    "reply_to_message_id: String(ctx.message.reply_to_message.message_id), "
    "...(excerpt ? {{ reply_to_text: excerpt }} : {{}}), ...(selected ? {{ reply_to_selected: '1' }} : {{}}) }}))("
    "Array.from((ctx.message.quote?.text || ctx.message.reply_to_message.text || ctx.message.reply_to_message.caption || '')"
    ".replace(/\\s+/g, ' ').trim()).slice(0, 300).join(''), !!ctx.message.quote?.text) : {{}}), "
    + QUOTE_MARKER + "\n"
)

# Owner WRITE commands (/model, /context clear, ...) run only when the message
# they came in is on record HERE, in the plugin process, the one place that
# only a real Telegram update reaches (#1530 review: the dashboard token is
# shared by every fleet agent, and the prompt text is not evidence -- anything
# typed into the session pane can carry a <channel> block). One JSON line per
# inbound message into <STATE_DIR>/inbound-evidence.jsonl, written just before
# the message is handed to Claude Code; the dashboard reads it
# (src/web/write-evidence.ts). Bounded: past 256 KiB the file becomes .1.
# Uses only names server.ts already imports (writeFileSync, statSync,
# renameSync, join) and the handler's own chat_id / msgId / text.
EVID_ANCHOR = ("channel notification", re.compile(
    r"^( *)mcp\.notification\(\{\n *method: 'notifications/claude/channel',\n", re.MULTILINE))
EVID_INSERT = (
    "{indent}try {{ const evidFile = join(STATE_DIR, 'inbound-evidence.jsonl'); "
    "try {{ if (statSync(evidFile).size > 262144) renameSync(evidFile, evidFile + '.1') }} catch {{}}; "
    "writeFileSync(evidFile, JSON.stringify({{ chat_id, message_id: msgId != null ? String(msgId) : null, "
    "text, at: Date.now() }}) + '\\n', {{ flag: 'a', mode: 0o600 }}) }} catch {{}} " + EVID_MARKER + "\n"
)

# The staff are asked one question at a time, with lettered options (A/B/C),
# and today they type the letter back (c67f5f34, owner request). The reply
# tool can send no button: its schema has no such field and the send passes
# only reply_parameters and parse_mode. First version: a reply keyboard, which
# the owner's client keeps collapsed until they start typing. Now an INLINE keyboard
# under the message: one button per label (callback_data kbd:<index>), and a
# tap comes back as the label in an ordinary text message, through the same
# gate, evidence log and channel notification as a typed letter. Six anchors:
# the optional `buttons` list in the reply schema (after `files`), its check
# before anything is sent (the tool-call handler turns the throw into a tool
# error), the inline keyboard on the LAST text chunk (an empty list removes a
# keyboard shown earlier), a module-level Set of answered messages, the kbd
# branch of the callback handler, and the ts of the inbound meta.
#
# The callback branch sits right AFTER the perm regex line, not before it: the
# apv patch (approval buttons) requires nothing but the `const data` line
# between the handler's opening line and the perm regex, and the Set sits
# after PERMISSION_REPLY_RE for the same reason (the apv block goes in front
# of the handler). The branch answers only the owner in a private chat (never
# gate(): its pairing path would write a pending code for a stranger), or, in a
# group or supergroup, a sender listed in THAT group's access entry, and only
# when the entry needs no mention (D-1204-M01: the expert's own messages go to a
# staff group). A group entry with an empty allowFrom (anyone in the group) gets
# no buttons and no taps; neither does a group that needs a mention, because
# gate() would drop the tap after the buttons were already taken off. Taking a
# permission request is not a kbd tap and keeps the top-level allowFrom. Takes
# the label from the keyboard of the message the button sits on (never from
# the data), lets one message be answered once, and takes the other buttons
# off BEFORE anything is delivered. A label never starts with a slash and is
# never a permission reply (checked when it is sent, and again on the label the
# tap brings back): the meta of a tap carries the QUESTION's message id, its
# evidence record carries none, so no owner write command can match it.
# The labels are outgoing text: the copy gate (scripts/hooks/outgoing-copy-gate.py)
# audits them together with `text`.


def _kbd_lines(lines):
    """Whole inserted lines, each carrying the marker; `{`/`}` are doubled
    because the insert goes through str.format (the {indent} field)."""
    return "".join("{indent}" + line.replace("{", "{{").replace("}", "}}") + " " + KBD_MARKER + "\n" for line in lines)


KBD_SCHEMA = ("reply schema files property", re.compile(
    r"^ *description: 'Absolute file paths to attach\. [^\n]*',\n( *)\},\n", re.MULTILINE), "insert-after",
    "{indent}buttons: {{ type: 'array', items: {{ type: 'string' }}, description: 'Optional one-tap answer buttons, "
    "shown under the message; after one tap the chosen one stays, marked with a check mark, and its label comes back "
    "as an ordinary text message from the user, quoting the question (reply_to_text). Also write the options into text, so the question can be answered by "
    "typing. At most 12 labels, each non-empty, at most 64 characters, not starting with a slash; a private chat with a "
    "paired user, or a group whose access entry lists its senders (allowFrom) and needs no mention. "
    "Editing the message with edit_message removes the buttons; with files the buttons sit under the last text part. "
    "An empty list removes a keyboard shown earlier under the input field.' }}, "
    "columns: {{ type: 'integer', minimum: 1, maximum: 4, description: 'Optional, with buttons: how many buttons "
    "stand in one row, 1 to 4 (default 1, one per row). 2 gives a compact grid for a menu of short labels.' }}, "
    + KBD_MARKER + "\n")
KBD_CHECK = ("reply chat check", re.compile(r"^( *)assertAllowedChat\(chat_id\)\n", re.MULTILINE), "insert-after",
    _kbd_lines([
        r"const kbdButtons = args.buttons == null ? undefined : Array.isArray(args.buttons) && args.buttons.length <= 12 "
        r"&& args.buttons.every(b => typeof b === 'string' && b.trim() !== '' && b.length <= 64 "
        r"&& !/^[^\p{L}\p{N}]*\//u.test(b) && !/[\u0000-\u001f\u007f-\u009f]/.test(b) && !PERMISSION_REPLY_RE.test(b)) "
        r"? (args.buttons as string[]) : (() => { throw new Error('buttons: a list of at most 12 non-empty labels, "
        r"each at most 64 characters, not starting with a slash, without control characters, not a permission reply') })(), "
        r"kbdColumns = args.columns == null ? 1 : Number.isInteger(args.columns) && (args.columns as number) >= 1 "
        r"&& (args.columns as number) <= 4 ? (args.columns as number) : (() => { throw new Error('columns: an integer "
        r"from 1 to 4 (buttons per row)') })()",
        r"if (kbdButtons?.length) { const kbdAccess = loadAccess(), kbdGroup = kbdAccess.groups?.[chat_id]; "
        r"if (!kbdAccess.allowFrom.includes(chat_id) && !(kbdGroup != null && kbdGroup.requireMention === false "
        r"&& (kbdGroup.allowFrom ?? []).length > 0)) throw new Error('buttons: only in a private chat with a paired "
        r"user, or in a group whose access entry lists its senders and needs no mention') }",
    ]))
KBD_SEND = ("reply send options", re.compile(
    r"^( *)\.\.\.\(parseMode \? \{ parse_mode: parseMode \} : \{\}\),\n",
    re.MULTILINE), "insert-after",
    _kbd_lines([
        "...(kbdButtons && i === chunks.length - 1 ? { reply_markup: kbdButtons.length ? { inline_keyboard: "
        "Array.from({ length: Math.ceil(kbdButtons.length / kbdColumns) }, (_, r) => kbdButtons.slice(r * kbdColumns, "
        "(r + 1) * kbdColumns).map((label, k) => ({ text: label, callback_data: 'kbd:' + (r * kbdColumns + k) }))) } : "
        "{ remove_keyboard: true as const } } : {}),",
    ]))
KBD_SET = ("permission reply regex", re.compile(r"^( *)const PERMISSION_REPLY_RE = [^\n]*\n", re.MULTILINE), "insert-after",
    _kbd_lines(["const marveenKbdAnswered = new Set<string>(), marveenKbdOpen = new Map<string, Set<number>>()"]))
KBD_CALLBACK_RX = re.compile(
    r"^( *)const m = /\^perm:\(allow\|deny\|more\):\(\[a-km-z\]\{5\}\)\$/\.exec\(data\)\n", re.MULTILINE)
# TELEGRAM_REPLY_BUTTONS_MAX_AGE_HOURS (owner request, 2026-11-08): a button on an old question can be tapped long
# after the conversation moved on. With a max age set, a tap on a question older than that delivers nothing: the
# toast says to type the answer, and the keyboard becomes ONE button saying the same (fire and forget, a message too
# old to edit keeps its buttons), the way an answered question keeps its "✓ label". Not an empty keyboard: measured
# on the owner's clients (2026-11-19), Telegram Desktop drops the toast when the whole keyboard goes (the phone showed
# it), and a bare question without buttons said nothing about what happened to them. The button's data, kbd:x, is
# no answer: a tap on it gets the existing dead-button toast and delivers nothing.
# The age is the question's own send time (Message.date), so it holds across a plugin restart without any list kept
# in memory. It runs after the "already answered" check (that toast stays the right one for an answered question)
# and before the tap is recorded. 0, the default, leaves the line out: the file is byte-identical to the one without
# the setting. The value goes into the file as seconds, so changing it is the usual in-place rebuild (apply_kbd).
KBD_MAX_AGE_SETTING = "TELEGRAM_REPLY_BUTTONS_MAX_AGE_HOURS"
KBD_MAX_AGE_HOURS_MAX = 8760  # a year; the registry has the same bound
# The toasts and the one "expired" label a tap can get, in the install's language (AGENT_TEXT_LANG, read the way the
# pairtext patch reads it: en or hu, anything else hu). Hungarian is the text the branch always had, so an hu install's
# file stays byte-identical; a language change is the usual in-place rebuild (apply_kbd). Each goes between single
# quotes in the plugin source: no apostrophe, no backslash (a test checks).
KBD_TEXT = {
    "hu": {
        "not_allowed": "Nem engedélyezett.",
        "answered": "Erre már válaszoltál.",
        "dead": "Ez a gomb már nem él, írd be a választ.",
        "failed": "Nem sikerült rögzíteni, írd be a választ.",
        "expired": "Ez a kérdés lejárt, írd be a választ.",
        "expired_button": "⏱ Lejárt, írd be a választ",
    },
    "en": {
        "not_allowed": "Not allowed.",
        "answered": "You already answered this.",
        "dead": "This button no longer works, type your answer.",
        "failed": "Could not record it, type your answer.",
        "expired": "This question has expired, type your answer.",
        "expired_button": "⏱ Expired, type your answer",
    },
}
KBD_EXPIRED_TOAST = KBD_TEXT["hu"]["expired"]
KBD_EXPIRED_BUTTON = KBD_TEXT["hu"]["expired_button"]


def _kbd_text(lang):
    return KBD_TEXT[lang if lang in KBD_TEXT else "hu"]


def _kbd_expiry_line(max_age_hours, lang="hu"):
    t = _kbd_text(lang)
    return ("  if ('date' in kbdMsg && kbdMsg.date > 0 && Math.floor(Date.now() / 1000) - kbdMsg.date > "
            + str(int(max_age_hours) * 3600) + ") { "
            "marveenKbdOpen.get(kbdMsg.chat.id + ('is_topic_message' in kbdMsg && kbdMsg.is_topic_message "
            "&& kbdMsg.message_thread_id != null ? '#' + kbdMsg.message_thread_id : ''))?.delete(kbdMsg.message_id); "
            "await kbdToast('" + t["expired"] + "'); "
            "void ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [[{ text: '" + t["expired_button"] + "', "
            "callback_data: 'kbd:x' }]] } }).catch(() => {}); return }")


def _kbd_callback(max_age_hours=0, lang="hu"):
    t = _kbd_text(lang)
    expiry = [_kbd_expiry_line(max_age_hours, lang)] if max_age_hours > 0 else []
    return ("callback perm regex", KBD_CALLBACK_RX, "insert-after", _kbd_lines([
        "if (data.startsWith('kbd:')) {",
        "  const kbdMsg = ctx.callbackQuery.message",
        "  const kbdToast = (text: string) => ctx.answerCallbackQuery({ text }).catch(() => {})",
        "  const kbdAccess = loadAccess(), kbdGroup = kbdMsg && (kbdMsg.chat.type === 'group' "
        "|| kbdMsg.chat.type === 'supergroup') ? kbdAccess.groups?.[String(kbdMsg.chat.id)] : undefined",
        "  if (!kbdMsg || !ctx.from || !(kbdMsg.chat.type === 'private' ? kbdMsg.chat.id === ctx.from.id "
        "&& kbdAccess.allowFrom.includes(String(ctx.from.id)) : kbdGroup != null && kbdGroup.requireMention === false "
        "&& (kbdGroup.allowFrom ?? []).includes(String(ctx.from.id)))) { await kbdToast('" + t["not_allowed"] + "'); return }",
        "  const kbdRows = 'reply_markup' in kbdMsg ? kbdMsg.reply_markup?.inline_keyboard : undefined",
        "  const kbdButton = /^kbd:(0|[1-9]|1[01])$/.test(data) "
        "? kbdRows?.flat().find(b => 'callback_data' in b && b.callback_data === data) : undefined",
        "  if (!kbdButton) { await kbdToast(data === 'kbd:-' ? '" + t["answered"] + "' "
        ": '" + t["dead"] + "'); return }",
        "  if (/^[^\\p{L}\\p{N}]*\\//u.test(kbdButton.text) || /[\\u0000-\\u001f\\u007f-\\u009f]/.test(kbdButton.text) "
        "|| PERMISSION_REPLY_RE.test(kbdButton.text)) { await kbdToast('" + t["dead"] + "'); return }",
        "  const kbdKey = kbdMsg.chat.id + ':' + kbdMsg.message_id",
        "  if (marveenKbdAnswered.has(kbdKey)) { await kbdToast('" + t["answered"] + "'); return }",
    ] + expiry + [
        "  if (marveenKbdAnswered.size >= 1000) marveenKbdAnswered.clear()",
        "  marveenKbdAnswered.add(kbdKey)",
        "  marveenKbdOpen.get(kbdMsg.chat.id + ('is_topic_message' in kbdMsg && kbdMsg.is_topic_message "
        "&& kbdMsg.message_thread_id != null ? '#' + kbdMsg.message_thread_id : ''))?.delete(kbdMsg.message_id)",
        "  try { await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: "
        "[[{ text: '✓ ' + kbdButton.text, callback_data: 'kbd:-' }]] } }) } "
        "catch { marveenKbdAnswered.delete(kbdKey); await kbdToast('" + t["failed"] + "'); return }",
        "  await kbdToast('✓ ' + kbdButton.text)",
        "  await handleInbound(ctx, kbdButton.text, undefined)",
        "  return",
        "}",
    ]))


KBD_CALLBACK = _kbd_callback()
# A tap has no ctx.message: the meta would say ts 1970 (the staleness guard then warns on every tap) and carry no
# message_id. A later spread wins over the earlier `ts` key; message_id is the id of the QUESTION the button sits on
# (the conversation ledger keys the tapped answer by it). Before the imagePath line, not after the ts line: the topics
# patch inserts after the ts line, and both orders must give the same file.
# The tap also carries the question itself, the same way a typed reply carries the message it quotes (quote1101):
# reply_to_message_id is the question's id and reply_to_text a single-line excerpt of it (whitespace collapsed, at
# most 300 code points; its caption when the question is a captioned file). Before, a tap arrived as the bare label
# ("Egyik sem"), and once the session had moved on (a restart, a tap days later) nothing said which question it
# answered (owner report, 2026-11-08). No reply_to_selected: the excerpt is never the owner's own selection.
# So for a tap reply_to_message_id equals the row's own message_id: the ledger row points at itself. Nothing follows
# reply chains today (only the column is stored); a reader that ever does must stop at a self-reference, and must not
# attribute the excerpt to the owner (it is the bot's question).
KBD_TS = ("inbound meta imagePath", re.compile(
    r"^( *)\.\.\.\(imagePath \? \{ image_path: imagePath \} : \{\}\),\n", re.MULTILINE), "insert-before",
    _kbd_lines([
        "...(ctx.callbackQuery?.message ? ((kbdQ, kbdQText) => ({ ts: new Date().toISOString(), "
        "message_id: String(kbdQ.message_id), reply_to_message_id: String(kbdQ.message_id), "
        "...(kbdQText ? { reply_to_text: kbdQText } : {}) }))(ctx.callbackQuery.message, "
        "Array.from((('text' in ctx.callbackQuery.message && ctx.callbackQuery.message.text) "
        "|| ('caption' in ctx.callbackQuery.message && ctx.callbackQuery.message.caption) || '')"
        ".replace(/\\s+/g, ' ').trim()).slice(0, 300).join('')) : {}),",
    ]))
# ISSUE2398KBD (marveen#2398): a question answered by TYPING kept its live buttons. The question's message id is
# remembered per chat when the keyboard goes out (the last text chunk of the reply), and the next typed text message
# from that chat takes the buttons off every open question there and marks them answered BEFORE the edit goes out,
# so a late tap (an update already on its way) gets the "already answered" toast and delivers nothing. A tap takes
# its own question off the open list. A permission reply ("yes abcde") returns earlier and leaves them alone; so does
# a photo, voice or file. The open list is keyed by chat AND topic (chat_id, plus '#<message_thread_id>' for a
# topic message, the topics patch's own rule: is_topic_message), so a text typed into ANOTHER topic of the same chat
# closes nothing (Dani 64318, Samu 64325). The edit is fire and forget: a message too old to edit keeps its buttons, the Set still
# refuses the tap. Both containers are bounded like the Set (emptied past 1000 chats).
KBD_OPEN = ("reply text chunk sent", re.compile(
    r"^( *)sentIds\.push\(sent\.message_id\)\n(?= *\}\n *\} catch \(err\) \{\n)", re.MULTILINE), "insert-after",
    _kbd_lines([
        "if (kbdButtons?.length && i === chunks.length - 1) { const kbdOpenKey = chat_id + (sent.is_topic_message "
        "&& sent.message_thread_id != null ? '#' + sent.message_thread_id : ''); if (marveenKbdOpen.size >= 1000 "
        "&& !marveenKbdOpen.has(kbdOpenKey)) marveenKbdOpen.clear(); "
        "marveenKbdOpen.set(kbdOpenKey, (marveenKbdOpen.get(kbdOpenKey) ?? new Set<number>()).add(sent.message_id)) }",
    ]))
KBD_TYPED = ("inbound typing indicator", re.compile(r"^( *)// Typing indicator[^\n]*\n", re.MULTILINE), "insert-before",
    _kbd_lines([
        "const kbdOpenKey = chat_id + (ctx.message?.is_topic_message && ctx.message.message_thread_id != null "
        "? '#' + ctx.message.message_thread_id : '')",
        "if (typeof ctx.message?.text === 'string' && marveenKbdOpen.has(kbdOpenKey)) {",
        "  if (marveenKbdAnswered.size >= 1000) marveenKbdAnswered.clear()",
        "  for (const kbdOpenId of marveenKbdOpen.get(kbdOpenKey)!) {",
        "    marveenKbdAnswered.add(chat_id + ':' + kbdOpenId)",
        "    void bot.api.editMessageReplyMarkup(chat_id, kbdOpenId, { reply_markup: { inline_keyboard: [] } }).catch(() => {})",
        "  }",
        "  marveenKbdOpen.delete(kbdOpenKey)",
        "}",
    ]))
KBD_ANCHORS = [KBD_SCHEMA, KBD_CHECK, KBD_SEND, KBD_SET, KBD_CALLBACK, KBD_TS, KBD_OPEN, KBD_TYPED]
KBD_PATCH = {"name": "kbd", "marker": KBD_MARKER, "anchors": KBD_ANCHORS, "mode": "insert-after",
             "apply": lambda text, buttons=True, max_age_hours=0, lang="hu": apply_kbd(text, buttons, max_age_hours, lang),  # defined below
             "fallback": "the reply tool has no buttons: a question goes out without them and is answered by typing"}

# TELEGRAM_REPLY_BUTTONS off: an owner may not want answer buttons at all (owner request, 2026-11-03: no buttons
# to anyone, from any agent). The same kbd patch with three lines different, so switching either way is the usual
# rebuild in place (apply_kbd): the schema says the field sends nothing; the check keeps only an EMPTY list (it
# still takes off a keyboard the first kbd version left under the input field), so a non-empty list sends no
# reply_markup at all; and the tool result tells the agent that its buttons were dropped. Nothing is refused: the
# message still goes out, with the options in its text. The callback branch, the Set and the open-question lines
# stay, so a button sent before the switch still answers once and is taken off when the answer is typed.
KBD_OFF_NOTE = ("buttons disabled on this install (TELEGRAM_REPLY_BUTTONS off): the message went out WITHOUT "
                "buttons; ask in plain text and let the user type the answer")
KBD_OFF_SCHEMA = (KBD_SCHEMA[0], KBD_SCHEMA[1], "insert-after",
    "{indent}buttons: {{ type: 'array', items: {{ type: 'string' }}, description: 'Answer buttons are DISABLED on this "
    "install (the owner decided against them): do not pass a non-empty list. If you do, the message is still sent, "
    "WITHOUT buttons, and the result says so. Write the options into text and let the user type the answer. An empty "
    "list only removes a keyboard left earlier under the input field.' }}, " + KBD_MARKER + "\n")
KBD_OFF_CHECK = (KBD_CHECK[0], KBD_CHECK[1], "insert-after",
    _kbd_lines([
        "const kbdDropped = Array.isArray(args.buttons) && args.buttons.length > 0",
        "const kbdButtons = args.buttons == null || kbdDropped ? undefined : Array.isArray(args.buttons) ? ([] as string[]) "
        ": (() => { throw new Error('buttons: a list (answer buttons are disabled on this install)') })()",
    ]))
KBD_OFF_RESULT = ("reply result", re.compile(r"^( *)return \{ content: \[\{ type: 'text', text: result \}\] \}\n", re.MULTILINE),
    "insert-before", _kbd_lines(["if (kbdDropped) return { content: [{ type: 'text', text: result + ' -- " + KBD_OFF_NOTE + "' }] }"]))
KBD_OFF_ANCHORS = [KBD_OFF_SCHEMA, KBD_OFF_CHECK, KBD_SEND, KBD_SET, KBD_CALLBACK, KBD_TS, KBD_OPEN, KBD_TYPED, KBD_OFF_RESULT]
KBD_OFF_PATCH = {**KBD_PATCH, "anchors": KBD_OFF_ANCHORS}

# A forwarded or pasted text can carry characters a person cannot see but the
# model reads (Unicode tag characters, "ASCII smuggling") or that reorder what
# the reader sees (bidi controls). Exactly the Teams plugin's rule: walk the
# text by code point and drop them, counting per class, so the meta says how
# many went. Only the three RGI subdivision flags (England, Scotland, Wales)
# stay whole; any other tag character is removed and counted. ZWJ, ZWNJ and the
# variation selectors stay too, they carry meaning in visible text.
# Four anchors, the first and third shared with evid and fwd: the const line
# goes in before the channel notification (AFTER the evid line, so the evidence
# log keeps the RAW text), the content spread overrides `content: text` (text
# itself is never reassigned), the meta spread adds the invisible_* keys, and
# the attachment_name line gets the same strip (its hidden characters are not counted).
# No new import: only the language, over the handler's own `text`.
INVIS_MARKER = "// MARVEEN-PATCH(invis1024): invisible characters stripped from inbound text"
# One line of plain TypeScript Bun runs: __invisStrip(s) returns { text: <stripped>, meta: <counts> },
# and __invis is that function applied to the inbound `text`.
# Braces are doubled because apply_patch passes the insert through str.format.
INVIS_COMPUTE = (
    "const __invisStrip = (s: string) => {{ const cps = Array.from(s); "
    "const n: Record<string, number> = {{ invisible_tag: 0, invisible_zwsp: 0, invisible_bidi: 0, invisible_bom: 0 }}; "
    "const kept: string[] = []; "
    "for (let i = 0; i < cps.length; i++) {{ const cp = cps[i].codePointAt(0)!; "
    "if (cp === 0x1f3f4) {{ const rgi = [[0xe0067, 0xe0062, 0xe0065, 0xe006e, 0xe0067, 0xe007f], "
    "[0xe0067, 0xe0062, 0xe0073, 0xe0063, 0xe0074, 0xe007f], "
    "[0xe0067, 0xe0062, 0xe0077, 0xe006c, 0xe0073, 0xe007f]]; "
    "if (rgi.some(seq => seq.every((c, k) => cps[i + 1 + k] != null && cps[i + 1 + k].codePointAt(0) === c))) "
    "{{ kept.push(cps.slice(i, i + 7).join('')); i = i + 6; continue }} "
    "kept.push(cps[i]); continue }} "
    "if (cp >= 0xe0000 && cp <= 0xe007f) {{ n.invisible_tag++; continue }} "
    "if (cp === 0x200b || (cp >= 0x2060 && cp <= 0x2064)) {{ n.invisible_zwsp++; continue }} "
    "if (cp === 0xfeff) {{ n.invisible_bom++; continue }} "
    "if ((cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069)) {{ n.invisible_bidi++; continue }} "
    "kept.push(cps[i]) }} "
    "const meta: Record<string, string> = {{}}; "
    "for (const k of Object.keys(n)) if (n[k] > 0) meta[k] = String(n[k]); "
    "return {{ text: kept.join(''), meta }} }}; "
    "const __invis = __invisStrip(text); "
)
INVIS_CONTENT_ANCHOR = ("channel content", re.compile(r"^( *)content: text,\n", re.MULTILINE))
INVIS_ATTACHMENT_ANCHOR = ("inbound meta attachment_name", re.compile(
    r"^( *)\.\.\.\(attachment\.name \? \{ attachment_name: attachment\.name \} : \{\}\),\n", re.MULTILINE))

# A status / done / summary message should be able to go out without a
# notification sound (Bot API disable_notification). The reply tool gets an
# optional `silent` boolean: schema field (after `files`), a check before
# anything is sent, and the option on every text chunk. The file sends are the
# catch: the topics patch (below, run AFTER the PATCHES) REPLACES the three-line
# `const opts = reply_to != null ...` block, so this patch must touch neither
# that block nor the two send-call lines. Instead it captures the outer `opts`
# in replyFileOpts before the if, and declares a new `const opts` as the first
# line inside the if / else blocks, which shadows the outer one (legal block
# scoping) and adds disable_notification when silent.
_SIL_OPTS = ("{indent}const opts = silentReply ? {{ ...replyFileOpts, disable_notification: true as const }} : "
             "replyFileOpts " + SILENT_MARKER + "\n")
SIL_SCHEMA = ("reply schema files property", KBD_SCHEMA[1], "insert-after",
    "{indent}silent: {{ type: 'boolean', description: 'Optional. true sends without a notification sound (the message "
    "still arrives and shows up in the chat). Use it for status, progress, done and summary messages that need nothing "
    "from the user right now; leave it off for a question, a decision or anything urgent.' }}, " + SILENT_MARKER + "\n")
SIL_CHECK = ("reply chat check", KBD_CHECK[1], "insert-after",
    "{indent}const silentReply = args.silent === undefined ? false : typeof args.silent === 'boolean' ? args.silent : "
    "(() => {{ throw new Error('silent: true or false') }})() " + SILENT_MARKER + "\n")
SIL_SEND = ("reply send options", KBD_SEND[1], "insert-after",
    "{indent}...(silentReply ? {{ disable_notification: true as const }} : {{}}), " + SILENT_MARKER + "\n")
SIL_FILE_CAPTURE = ("reply file branch", re.compile(r"^( *)if \(PHOTO_EXTS\.has\(ext\)\) \{\n", re.MULTILINE),
    "insert-before", "{indent}const replyFileOpts = opts " + SILENT_MARKER + "\n")
SIL_PHOTO = ("reply photo send", re.compile(
    r"^ *if \(PHOTO_EXTS\.has\(ext\)\) \{\n(?=( *)const sent = await bot\.api\.sendPhoto\(chat_id, input, opts\)\n)",
    re.MULTILINE), "insert-after", _SIL_OPTS)
SIL_DOC = ("reply document send", re.compile(
    r"^ *\} else \{\n(?=( *)const sent = await bot\.api\.sendDocument\(chat_id, input, opts\)\n)",
    re.MULTILINE), "insert-after", _SIL_OPTS)

# Contact and location (2026-12-21): the plugin registers no handler for message:contact or
# message:location, so a contact card or a location the owner shares never reaches the session.
# These lines add the two handlers; each turns the message into plain text and
# hands it to the plugin's own handleInbound, so the gate, the evidence, the invisible-character strip and
# the inbound meta apply exactly as for a typed message. Whole lines only, each carrying the marker: taking
# the patch back is deleting the lines that carry "MARVEEN-PATCH(contact1221)".
CONTACT_MARKER = "// MARVEEN-PATCH(contact1221): a shared contact or location reaches the agent as text"
# Only name, phone and the Telegram user id of a contact: its vcard is text the contact's author wrote and the sharer never sees
# (Revizor k682b J1), so it is left out. Every field is folded onto one line (C0/C1 control characters, so NEL, VT, FF too, and
# U+2028/2029) and cut by code point, so no field can start a line of its own. Live location updates arrive as edited messages
# and are not handled: only the first point reaches the agent, and the label says so.
CONTACT_LINES = [
    r"function marveenOneLine(s: unknown, max = 200): string { return Array.from(String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim()).slice(0, max).join('') }",
    r"bot.on('message:contact', async ctx => {",
    r"  const c = ctx.message.contact",
    r"  const lines = ['(contact)', `name: ${marveenOneLine([c.first_name, c.last_name].filter(Boolean).join(' '))}`, `phone: ${marveenOneLine(c.phone_number, 40)}`]",
    r"  if (Number.isSafeInteger(c.user_id)) lines.push(`telegram_user_id: ${c.user_id}`)",
    r"  await handleInbound(ctx, lines.join('\n'), undefined)",
    r"})",
    r"bot.on('message:location', async ctx => {",
    r"  const l = ctx.message.location, v = ctx.message.venue",
    r"  if (!Number.isFinite(l?.latitude) || !Number.isFinite(l?.longitude)) return",
    r"  const lines = [`(${l.live_period ? 'live location, first point only' : 'location'}) ${l.latitude}, ${l.longitude}`]",
    r"  if (v) lines.push(`venue: ${marveenOneLine(v.title)}`, `address: ${marveenOneLine(v.address)}`)",
    r"  await handleInbound(ctx, lines.join('\n'), undefined)",
    r"})",
]
CONTACT_INSERT = "".join("{indent}" + line.replace("{", "{{").replace("}", "}}") + " " + CONTACT_MARKER + "\n" for line in CONTACT_LINES)
CONTACT_ANCHOR = ("mcp server declaration", re.compile(r"^()const mcp = new Server\(\n", re.MULTILINE))   # top level, after bot; handleInbound is a function declaration further down (hoisted)

# Independent patches: each has its own marker and is all-or-nothing on its
# own, so a plugin update that moves one anchor does not undo the other.
PATCHES = [
    {"name": "d4", "marker": MARKER, "anchors": ANCHORS, "mode": "remove",
     "fallback": "/status and /help fall back to the plugin's own answers"},
    {"name": "fwd", "marker": FWD_MARKER, "anchors": [FWD_ANCHOR], "mode": "insert-after",
     "insert": "{indent}...(ctx.message?.forward_origin ? {{ forwarded: '1' }} : {{}}), " + FWD_MARKER + "\n",
     "fallback": "forwarded messages are not marked, a forwarded command runs like a typed one"},
    {"name": "evid", "marker": EVID_MARKER, "anchors": [EVID_ANCHOR], "mode": "insert-before",
     "insert": EVID_INSERT,
     "fallback": "no inbound evidence is recorded, owner write commands are refused"},
    {"name": "quote", "marker": QUOTE_MARKER, "anchors": [QUOTE_ANCHOR], "mode": "insert-before",
     "insert": QUOTE_INSERT,
     "fallback": "a quoted reply arrives without the quoted excerpt"},
    # an anchor may carry its own mode and insert (name, regex, mode, insert): the kbd lines differ.
    # "apply" replaces apply_patch for a patch that must also rebuild an older version of itself.
    # silent shares three anchors with kbd and runs BEFORE it: apply_kbd strips and rebuilds its own
    # lines right after each anchor, so a silent line inserted after kbd's would be reordered (and the
    # file rewritten) on the next run. Placed first, both runs give the same text.
    {"name": "silent", "marker": SILENT_MARKER,
     "anchors": [SIL_SCHEMA, SIL_CHECK, SIL_SEND, SIL_FILE_CAPTURE, SIL_PHOTO, SIL_DOC], "mode": "insert-after",
     "fallback": "the reply tool has no silent option: every reply plays the notification sound"},
    KBD_PATCH,
    # the four invis lines differ too, and share two regexes with evid and fwd
    {"name": "invis", "marker": INVIS_MARKER, "mode": "insert-after",
     "anchors": [
         ("channel notification", EVID_ANCHOR[1], "insert-before", "{indent}" + INVIS_COMPUTE + INVIS_MARKER + "\n"),
         (*INVIS_CONTENT_ANCHOR, "insert-after", "{indent}...{{ content: __invis.text }}, " + INVIS_MARKER + "\n"),
         ("inbound meta user_id", FWD_ANCHOR[1], "insert-after", "{indent}...__invis.meta, " + INVIS_MARKER + "\n"),
         (*INVIS_ATTACHMENT_ANCHOR, "insert-after",
          "{indent}...(attachment.name ? {{ attachment_name: __invisStrip(attachment.name).text }} : {{}}), " + INVIS_MARKER + "\n"),
     ],
     "fallback": "inbound text reaches the model with its invisible characters"},
    {"name": "contact", "marker": CONTACT_MARKER, "anchors": [CONTACT_ANCHOR], "mode": "insert-before", "insert": CONTACT_INSERT,
     "fallback": "a shared contact or location does not reach the agent (the plugin has no handler for it)"},
]

# Topics (TELEGRAM_TOPICS_ENABLED, default off). A private chat with topic mode
# enabled in BotFather, or a forum, delivers each message with the topic it was
# written in -- but the plugin drops that id from the inbound meta and its reply
# tool cannot address a topic, so every answer lands outside the topic. This
# patch carries message_thread_id in (meta, only for a real topic message) and
# back out (reply text chunks, attached files, the typing indicator).
#
# Unlike the patches above it is switchable, so it must also come OFF again:
# every line it adds ends with TOPICS_TAG, and every line it replaces is kept
# verbatim behind TOPICS_ORIG at column 0. Removing all TOPICS_TAG lines and
# the TOPICS_ORIG prefixes gives back the unpatched text byte for byte.
# Without a topic every changed call gets exactly the arguments it gets today.
TOPICS_TAG = "// MARVEEN-PATCH(tgtopics)"
TOPICS_ORIG = "// MARVEEN-PATCH(tgtopics-orig) "
TOPICS_SETTING = "TELEGRAM_TOPICS_ENABLED"
BUTTONS_SETTING = "TELEGRAM_REPLY_BUTTONS"
# The values src/config.ts reads as on; the Settings page itself writes "1".
TRUTHY = ("1", "true", "yes", "on")
# What JavaScript's String.prototype.trim() removes. Python's own strip() set
# differs both ways: it keeps U+FEFF (a BOM) and removes U+001C-U+001F and U+0085.
JS_TRIM = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"

_INBOUND_THREAD = "ctx.message?.is_topic_message && ctx.message.message_thread_id != null"
TOPICS_STEPS = [
    ("inbound meta ts", "insert-after",
     re.compile(r"^( *)ts: new Date\(\(ctx\.message\?\.date \?\? 0\) \* 1000\)\.toISOString\(\),\n", re.MULTILINE),
     ["...(" + _INBOUND_THREAD + " ? { message_thread_id: String(ctx.message.message_thread_id) } : {}),"]),
    ("typing indicator", "replace",
     re.compile(r"^( *)void bot\.api\.sendChatAction\(chat_id, 'typing'\)\.catch\(\(\) => \{\}\)\n", re.MULTILINE),
     ["void bot.api.sendChatAction(chat_id, 'typing', ...(" + _INBOUND_THREAD
      + " ? [{ message_thread_id: ctx.message.message_thread_id }] : [])).catch(() => {})"]),
    ("instructions inbound tag", "insert-after",
     re.compile(r"^( *)'Messages from Telegram arrive as <channel source=\"telegram\" [^\n]*\n", re.MULTILINE),
     ["'In a topic (a private chat with topics enabled, or a forum) the tag also has message_thread_id: "
      "pass it back to reply as message_thread_id, so the answer lands in the same topic.',"]),
    ("reply schema files", "insert-before",
     re.compile(r"^( *)files: \{\n *type: 'array',\n *items: \{ type: 'string' \},\n *description: 'Absolute file paths",
                re.MULTILINE),
     ["message_thread_id: {",
      "  type: 'string',",
      "  description: 'Topic to post into. Pass message_thread_id from the inbound <channel> block when it has one; omit it otherwise.',",
      "},"]),
    ("reply args", "insert-after",
     re.compile(r"^( *)const reply_to = args\.reply_to != null \? Number\(args\.reply_to\) : undefined\n", re.MULTILINE),
     ["const message_thread_id = args.message_thread_id != null && args.message_thread_id !== '' ? Number(args.message_thread_id) : undefined",
      "if (message_thread_id !== undefined && !(Number.isSafeInteger(message_thread_id) && message_thread_id > 0)) "
      "throw new Error(`invalid message_thread_id: ${String(args.message_thread_id)}`)"]),
    ("reply text options", "insert-after",
     re.compile(r"^( *)\.\.\.\(shouldReplyTo \? \{ reply_parameters: \{ message_id: reply_to \} \} : \{\}\),\n", re.MULTILINE),
     ["...(message_thread_id != null ? { message_thread_id } : {}),"]),
    ("reply file options", "replace",
     re.compile(r"^( *)const opts = reply_to != null && replyMode !== 'off'\n *\? \{ reply_parameters: \{ message_id: reply_to \} \}\n *: undefined\n",
                re.MULTILINE),
     ["const replyOpts = reply_to != null && replyMode !== 'off' ? { reply_parameters: { message_id: reply_to } } : undefined",
      "const opts = message_thread_id != null ? { ...replyOpts, message_thread_id } : replyOpts"]),
]
TOPICS_FALLBACK = "replies and the typing indicator land outside the topic the message came from"

# TELEGRAM_REACTIONS_ENABLED (owner request, 2026-11-09): an emoji reaction the owner puts on a message never reached the
# agent. The plugin polls without allowed_updates, which grammY sends as [] (Telegram's default set), and that set
# leaves message_reaction out. With the switch on:
# - the polling asks for grammY's own default set plus message_reaction. grammY's constant, not a copied list, so an
#   update type a later grammY adds is not lost; with the switch off the line is gone and grammY sends [] again, which
#   resets Telegram's stored setting to the default (nothing stays behind);
# - a handler takes a reaction from the PAIRED owner in their PRIVATE chat only (the kbd tap's own rule: chat id = user
#   id, in allowFrom), then the plugin's own gate (a disabled dmPolicy still drops it). Only an emoji ADDED by this
#   update goes on (taking one away, or the same set again, says nothing); a custom emoji shows as "(custom emoji)";
# - it reaches the agent as "(reaction 👍)", the plugin's own "(sticker 😀)" shape, with the message it is on:
#   reply_to_message_id, and reply_to_text, a single-line excerpt (at most 300 code points) of that message when it is
#   one the reply tool sent since the plugin started (a bounded map, 500 entries, oldest out first; lost on a restart,
#   then the id only). ts is the reaction's own date (a missing one would say 1970).
# A reaction has no message id of its own, so the meta has none: no inbound-evidence line is written (it can never be
# evidence for an owner write command, which needs the same message id and text), the inbound replay never sees it,
# and the conversation ledger, which keys inbound rows by message id, does not record it. Every reaction is one more
# turn for the agent, hence the switch, off by default. Every added line ends with REACT_TAG; removing them gives the
# file back byte for byte.
REACT_TAG = "// MARVEEN-PATCH(tgreact1119)"
REACT_SETTING = "TELEGRAM_REACTIONS_ENABLED"
REACT_STEPS = [
    ("polling start", "insert-before",
     re.compile(r"^( *)onStart: info => \{\n", re.MULTILINE),
     ["allowed_updates: [...(await import('grammy')).API_CONSTANTS.DEFAULT_UPDATE_TYPES, 'message_reaction'],"]),
    ("reply files comment", "insert-before",
     re.compile(r"^( *)// Files go as separate messages[^\n]*\n", re.MULTILINE),
     ["for (let n = 0; n < sentIds.length; n++) { if (marveenReactSent.size >= 500) "
      "marveenReactSent.delete(marveenReactSent.keys().next().value!); marveenReactSent.set(chat_id + ':' + sentIds[n], "
      "Array.from(chunks[n].replace(/\\s+/g, ' ').trim()).slice(0, 300).join('')) }"]),
    ("polling loop", "insert-before",
     re.compile(r"^()void \(async \(\) => \{\n(?= *for \(let attempt = 1; ; attempt\+\+\) \{\n)", re.MULTILINE),
     ["const marveenReactSent = new Map<string, string>()",
      "bot.on('message_reaction', async ctx => {",
      "  const r = ctx.messageReaction",
      "  if (!r.user || r.chat.type !== 'private' || r.chat.id !== r.user.id "
      "|| !loadAccess().allowFrom.includes(String(r.user.id))) return",
      "  if (gate(ctx).action !== 'deliver') return",
      "  const reactKey = (x: { type: string; emoji?: string; custom_emoji_id?: string }) => "
      "x.type === 'emoji' ? 'e:' + x.emoji : x.type === 'custom_emoji' ? 'c:' + x.custom_emoji_id : x.type",
      "  const was = new Set(r.old_reaction.map(reactKey))",
      "  const added = r.new_reaction.filter(x => !was.has(reactKey(x))).map(x => "
      "x.type === 'emoji' ? x.emoji : x.type === 'custom_emoji' ? '(custom emoji)' : '(paid)')",
      "  if (!added.length) return",
      "  const chat_id = String(r.chat.id)",
      "  const excerpt = marveenReactSent.get(chat_id + ':' + r.message_id)",
      "  void mcp.notification({ method: 'notifications/claude/channel', params: { content: '(reaction ' + added.join(' ') + ')', "
      "meta: { chat_id, user: r.user.username ?? String(r.user.id), user_id: String(r.user.id), reaction: added.join(' '), "
      "reply_to_message_id: String(r.message_id), ...(excerpt ? { reply_to_text: excerpt } : {}), "
      "ts: new Date(r.date * 1000).toISOString() } } }).catch(err => { "
      "process.stderr.write(`telegram channel: failed to deliver a reaction to Claude: ${err}\\n`) })",
      "})"]),
]
REACT_FALLBACK = "reactions do not reach the agent"

# TGPAIRTEXT1108 (the owner's ask, Samu 73716): the plugin tells a pairing user "run in Claude Code: /telegram:access
# pair <code>", and its /start says the same, but on a Marveen install the code is approved in the dashboard. Two
# insert-only lines answer first and return, so the plugin's own lines stay byte-exact under them (stripping ours gives
# the original back) and never run. The text is the install's AGENT_TEXT_LANG (en | hu; anything else, or none: hu),
# and it says nothing the chat did not have before: no name, no URL, no agent list. A language change rebuilds the
# lines (strip, then insert again).
PAIRTEXT_MARKER = "// MARVEEN-PATCH(pairtext): the pairing text names the Marveen dashboard"
PAIRTEXT_REPLY = {
    "hu": "`${{result.isResend ? 'Még várakozik' : 'Párosítás szükséges'}}: ezt a párosítást a Marveen dashboardon lehet "
          "jóváhagyni ezzel a kóddal: ${{result.code}}`",
    "en": "`${{result.isResend ? 'Still pending' : 'Pairing required'}}: approve this pairing in the Marveen dashboard "
          "with this code: ${{result.code}}`",
}
PAIRTEXT_START = {
    "hu": "`Ez a bot egy Marveen-ügynökhöz kapcsol.\\n\\nPárosítás:\\n1. Írj nekem bármit, és kapsz egy 6 karakteres kódot.\\n"
          "2. A Marveen dashboardon hagyd jóvá ezzel a kóddal.\\n\\nUtána az ide írt üzeneteid az ügynökhöz jutnak.`",
    "en": "`This bot connects to a Marveen agent.\\n\\nTo pair:\\n1. DM me anything, and you get a 6-character code.\\n"
          "2. Approve it in the Marveen dashboard with that code.\\n\\nAfter that, DMs here reach the agent.`",
}
# The pair branch: the line ours goes after, and (lookahead) the plugin's own reply under it, exactly as published.
PAIRTEXT_REPLY_ANCHOR = ("pair reply", re.compile(
    r"^( *)const lead = result\.isResend \? 'Still pending' : 'Pairing required'\n"
    r"(?= *await ctx\.reply\(\n *`\$\{lead\} — run in Claude Code:\\n\\n/telegram:access pair \$\{result\.code\}`,\n *\)\n *return\n)",
    re.MULTILINE))
# /start: after its DM gate, with the plugin's own Claude Code wording under it.
PAIRTEXT_START_ANCHOR = ("start reply", re.compile(
    r"^bot\.command\('start', async ctx => \{\n( *)if \(!dmCommandGate\(ctx\)\) return\n"
    r"(?= *await ctx\.reply\(\n *`This bot bridges Telegram to a Claude Code session\.\\n\\n` \+\n(?:.*\n){2} *`2\. In Claude Code: /telegram:access pair <code>\\n\\n` \+\n)",
    re.MULTILINE))
PAIRTEXT_FALLBACK = "the pairing replies keep the plugin's own text, which sends the user to Claude Code"


def strip_pairtext(text):
    """The text without the lines the pairtext patch inserted (they all end with ' ' + PAIRTEXT_MARKER)."""
    return "".join(line for line in text.splitlines(keepends=True) if not line.rstrip("\n").endswith(" " + PAIRTEXT_MARKER))


def apply_pairtext(text, lang):
    """Returns (new_text, status). Both lines or none (all-or-nothing): a missing anchor leaves the file as it was.
    'already' when the lines are there in this language; a language change rewrites them ('patched')."""
    if PAIRTEXT_MARKER in text and strip_pairtext(text).count(PAIRTEXT_MARKER):
        return text, "damaged:pairtext marker"
    base = strip_pairtext(text)
    lang = lang if lang in PAIRTEXT_REPLY else "hu"
    out = base
    for (name, rx), body in ((PAIRTEXT_REPLY_ANCHOR, PAIRTEXT_REPLY[lang]), (PAIRTEXT_START_ANCHOR, PAIRTEXT_START[lang])):
        found = list(rx.finditer(out))
        if len(found) != 1:
            return text, f"anchor-missing:{name}"
        m = found[0]
        line = "{indent}await ctx.reply(" + body + "); return " + PAIRTEXT_MARKER + "\n"
        out = out[:m.end()] + line.format(indent=m.group(1)) + out[m.end():]
    if out == text:
        return text, "already"
    return out, "patched"


PAIRTEXT_PATCH = {"name": "pairtext", "fallback": PAIRTEXT_FALLBACK}


# The invitetext patch (INVITEPAIRCODE1120, card 500495b9): an invitee is let in by the dashboard's invite monitor
# (src/web/channel-invites.ts, every 3 s), which approves the oldest pending pairing while an invite is live. The plugin
# knows nothing of invites: the invite link's /start answered "write me anything, you get a code", the next message got
# a pairing code, the monitor approved it a few seconds later, and the user was left holding a code the dashboard no
# longer knew ("lejárt a párosító kód", Prorab and Gyula 2026-11-20). With this patch, while an invite in invites.json
# (next to access.json, the monitor's own sidecar) is live:
#   - /start with an invite-... payload creates the pending entry itself (the plugin's gate) and answers "letting you in"
#     instead of the pairing instructions, no code (an approved sender gets "you are already in");
#   - the pair branch answers "letting you in" instead of the code;
#   - the approval confirmation the plugin sends after the monitor's approved/ marker says "you are in, write" in the
#     install's language instead of "Paired! Say hi to Claude." (for a dashboard code approval too).
# Without a live invite /start and the pair branch are as before (the code and its text); only the confirmation text
# changes unconditionally (Revizor on #2994). Whole lines only, each carrying the
# marker, so taking it back is deleting those lines; the language is AGENT_TEXT_LANG, like the pairtext patch.
# Token binding (INVITETOKENBIND1120, card 1fff5453): the monitor used to approve ANY pending sender while an invite was
# live. Now /start invite-<token> acts only when <token> itself is a live invite in invites.json, and then leaves a claim,
# invite-claims/<senderId> = sha256(token) (0600, in a 0700 dir); the monitor approves a pending entry only with a claim
# that matches a live invite. The "letting you in" answer of the pair branch goes only to a sender with a claim; anyone
# else gets the ordinary pairing code (which only the dashboard approves).
INVITE_MARKER = "// MARVEEN-PATCH(invitetext): an invitee gets no pairing code"
INVITE_TEXT = {
    "hu": {"wait": "Meghívóval érkeztél, beengedlek. Pár másodperc, és szólok, hogy írhatsz.",
           "welcome": "Bent vagy, írhatsz. Amit ide írsz, az ügynökhöz jut.",
           "already": "Már bent vagy, írhatsz."},
    "en": {"wait": "You came with an invite, letting you in. Give it a few seconds, I will tell you when you can write.",
           "welcome": "You are in, go ahead and write. What you send here reaches the agent.",
           "already": "You are already in, go ahead and write."},
}
INVITE_HELPERS = [
    "const MARVEEN_INVITE_TEXT = {texts}",
    "function marveenInviteToken(t: string): boolean {{ if (!/^[A-Za-z0-9_-]{{16,64}}$/.test(t)) return false; try {{ "
    "const s = JSON.parse(readFileSync(join(STATE_DIR, 'invites.json'), 'utf8')); const i = s?.invites && Object.prototype.hasOwnProperty.call(s.invites, t) ? s.invites[t] : null; "
    "return !!i && i.used !== true && typeof i.expiresAt === 'number' && i.expiresAt >= Date.now() }} catch {{ return false }} }}",
    "function marveenInviteClaimed(id: string): boolean {{ if (!/^-?[0-9]{{1,20}}$/.test(id)) return false; "
    "try {{ return Date.now() - statSync(join(STATE_DIR, 'invite-claims', id)).mtimeMs <= 3600000 }} catch {{ return false }} }}",
    "async function marveenInviteStart(ctx: Context): Promise<boolean> {{ const p = typeof ctx.match === 'string' ? ctx.match.trim() : ''; const t = p.slice(7); "
    "if (!p.startsWith('invite-') || !ctx.from || !marveenInviteToken(t)) return false; const r = gate(ctx); if (r.action === 'drop') return true; "
    "if (r.action === 'pair') {{ try {{ const h = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t))), b => b.toString(16).padStart(2, '0')).join(''); "
    "const d = join(STATE_DIR, 'invite-claims'); mkdirSync(d, {{ recursive: true, mode: 0o700 }}); writeFileSync(join(d, String(ctx.from.id)), h + '\\n', {{ mode: 0o600 }}) }} catch {{ return false }} }} "
    "await ctx.reply(r.action === 'deliver' ? MARVEEN_INVITE_TEXT.already : MARVEEN_INVITE_TEXT.wait).catch(() => {{}}); return true }}",
]
INVITE_ANCHORS = [
    # helpers: before checkApprovals (module level, after gate(), STATE_DIR and the fs/path imports)
    ("approvals function", re.compile(r"^()function checkApprovals\(\): void \{\n", re.MULTILINE), "before", "helpers"),
    # the confirmation: our send first, then continue (the plugin's send under it is not reached)
    ("approval confirm", re.compile(r"^( *)void bot\.api\.sendMessage\(senderId, \"Paired! Say hi to Claude\.\"\)\.then\(\n", re.MULTILINE), "before",
     "void bot.api.sendMessage(senderId, MARVEEN_INVITE_TEXT.welcome).then(() => rmSync(file, { force: true }), err => { "
     "process.stderr.write(`telegram channel: failed to send approval confirm: ${err}\\n`); rmSync(file, { force: true }) }); continue"),
    # /start: right after its DM gate, before the pairtext line (if any)
    ("start gate", re.compile(r"^bot\.command\('start', async ctx => \{\n( *)if \(!dmCommandGate\(ctx\)\) return\n", re.MULTILINE), "after",
     "if (await marveenInviteStart(ctx)) return"),
    # the pair branch: first line inside it
    ("pair branch", re.compile(r"^( *)if \(result\.action === 'pair'\) \{\n", re.MULTILINE), "after",
     "  if (marveenInviteClaimed(String(ctx.from?.id ?? ''))) { await ctx.reply(MARVEEN_INVITE_TEXT.wait); return }"),
]
INVITE_FALLBACK = "an invite link lets nobody in (the monitor approves only a sender with a token claim); the dashboard pairing code still works"


def strip_invitetext(text):
    """The text without the lines the invitetext patch inserted (they all end with ' ' + INVITE_MARKER)."""
    return "".join(line for line in text.splitlines(keepends=True) if not line.rstrip("\n").endswith(" " + INVITE_MARKER))


def apply_invitetext(text, lang):
    """Returns (new_text, status). All four places or none: a missing anchor leaves the file as it was.
    'already' when the lines are there in this language; a language change rewrites them ('patched')."""
    if INVITE_MARKER in text and strip_invitetext(text).count(INVITE_MARKER):
        return text, "damaged:invitetext marker"
    base = strip_invitetext(text)
    lang = lang if lang in INVITE_TEXT else "hu"
    texts = "{ " + ", ".join("%s: %s" % (k, json.dumps(v, ensure_ascii=False)) for k, v in INVITE_TEXT[lang].items()) + " }"
    out = base
    for name, rx, where, body in INVITE_ANCHORS:
        found = list(rx.finditer(out))
        if len(found) != 1:
            return text, f"anchor-missing:{name}"
        m = found[0]
        indent = m.group(1)
        if body == "helpers":
            lines = "".join(h.format(texts=texts) + " " + INVITE_MARKER + "\n" for h in INVITE_HELPERS)
        else:
            lines = indent + body + " " + INVITE_MARKER + "\n"
        pos = m.start() if where == "before" else m.end()
        out = out[:pos] + lines + out[pos:]
    if out == text:
        return text, "already"
    return out, "patched"


INVITE_PATCH = {"name": "invitetext", "fallback": INVITE_FALLBACK}


def log(msg):
    sys.stderr.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} patch-telegram-plugin: {msg}\n")


def apply_patch(text, patch):
    """Returns (new_text, status). status: 'patched' | 'already' | 'anchor-missing:<name>'."""
    if patch["marker"] in text:
        return text, "already"
    out = text
    for anchor in patch["anchors"]:
        name, rx = anchor[0], anchor[1]
        mode = anchor[2] if len(anchor) > 2 else patch["mode"]
        insert = anchor[3] if len(anchor) > 3 else patch.get("insert", "")
        found = list(rx.finditer(out))
        if len(found) != 1:
            return text, f"anchor-missing:{name}"
        m = found[0]
        indent = m.group(1) if rx.groups else ""
        if mode == "remove":
            out = out[:m.start()] + f"{indent}{patch['marker']} ({name} removed)\n" + out[m.end():]
        elif mode == "insert-before":
            out = out[:m.start()] + insert.format(indent=indent) + out[m.start():]
        else:
            out = out[:m.end()] + insert.format(indent=indent) + out[m.end():]
    return out, "patched"


def strip_kbd(text):
    """The text without the lines the kbd patch inserted (they all end with ' ' + KBD_MARKER)."""
    return "".join(line for line in text.splitlines(keepends=True) if not line.rstrip("\n").endswith(" " + KBD_MARKER))


def apply_kbd(text, buttons=True, max_age_hours=0, lang="hu"):
    """Returns (new_text, status) like apply_patch, but a file that already carries kbd lines is not skipped:
    the lines are taken out and rebuilt, so an older version (the reply keyboard), or the other side of the
    TELEGRAM_REPLY_BUTTONS switch, is replaced in place and a current one comes out byte-identical ('already').
    Status also: 'damaged:kbd markers' (a marker that is not at the end of a line; the file is left alone)."""
    patch = KBD_PATCH if buttons else KBD_OFF_PATCH
    if max_age_hours > 0 or _kbd_text(lang) is not KBD_TEXT["hu"]:
        callback = _kbd_callback(max_age_hours, lang)
        patch = {**patch, "anchors": [callback if a is KBD_CALLBACK else a for a in patch["anchors"]]}
    if KBD_MARKER not in text:
        return apply_patch(text, patch)
    base = strip_kbd(text)
    if KBD_MARKER in base:
        return text, "damaged:kbd markers"
    new, status = apply_patch(base, patch)
    if status != "patched":
        return text, status  # the old lines stay: they still work
    if new == text:
        return text, "already"
    log("kbd lines rebuilt (an older or edited version, the other side of TELEGRAM_REPLY_BUTTONS, another "
        "TELEGRAM_REPLY_BUTTONS_MAX_AGE_HOURS, or another AGENT_TEXT_LANG)")
    return new, "patched"


def apply_topics(text):
    """Returns (new_text, status), all-or-nothing like apply_patch."""
    if TOPICS_TAG in text:
        return text, "already"
    out = text
    for name, mode, rx, lines in TOPICS_STEPS:
        found = list(rx.finditer(out))
        if len(found) != 1:
            return text, f"anchor-missing:{name}"
        m = found[0]
        indent = m.group(1)
        added = "".join(f"{indent}{line} {TOPICS_TAG}\n" for line in lines)
        if mode == "insert-before":
            out = out[:m.start()] + added + out[m.start():]
        elif mode == "insert-after":
            out = out[:m.end()] + added + out[m.end():]
        else:
            kept = "".join(TOPICS_ORIG + line for line in m.group(0).splitlines(keepends=True))
            out = out[:m.start()] + kept + added + out[m.end():]
    return out, "patched"


def remove_topics(text):
    """Returns (new_text, 'removed'), or (text, None) when the patch is not there."""
    if TOPICS_TAG not in text and TOPICS_ORIG not in text:
        return text, None
    out = []
    for line in text.splitlines(keepends=True):
        if line.rstrip("\n").endswith(" " + TOPICS_TAG):
            continue
        out.append(line[len(TOPICS_ORIG):] if line.startswith(TOPICS_ORIG) else line)
    return "".join(out), "removed"


TOPICS_PATCH = {"name": "topics", "fallback": TOPICS_FALLBACK}


def apply_react(text):
    """Returns (new_text, status), all-or-nothing: 'already' when the tag is there, else every step found exactly
    once or none applied ('anchor-missing:<name>')."""
    if REACT_TAG in text:
        return text, "already"
    out = text
    for name, mode, rx, lines in REACT_STEPS:
        found = list(rx.finditer(out))
        if len(found) != 1:
            return text, f"anchor-missing:{name}"
        m = found[0]
        added = "".join(f"{m.group(1)}{line} {REACT_TAG}\n" for line in lines)
        at = m.start() if mode == "insert-before" else m.end()
        out = out[:at] + added + out[at:]
    return out, "patched"


def remove_react(text):
    """Returns (new_text, 'removed'), or (text, None) when the patch is not there."""
    if REACT_TAG not in text:
        return text, None
    return "".join(line for line in text.splitlines(keepends=True)
                   if not line.rstrip("\n").endswith(REACT_TAG)), "removed"


REACT_PATCH = {"name": "react", "fallback": REACT_FALLBACK}


PERMAPPROVERS_MARKER = "// MARVEEN-PATCH(permapprovers-1130)"
PERMAPPROVERS_PATCH = {
    "name": "permapprovers",
    "fallback": "permission prompts and replies retain the plugin's default allowFrom policy",
}
PERMAPPROVERS_HELPER = """// MARVEEN-PATCH(permapprovers-1130): paired users allowed to receive and answer permission prompts.
function permissionApprovers(a: Access): string[] {
  const configured = a.permissionApprovers
  if (configured === undefined || (Array.isArray(configured) && configured.length === 0)) return a.allowFrom
  if (!Array.isArray(configured)) return []
  return [...new Set(configured.filter((id): id is string => typeof id === 'string' && a.allowFrom.includes(id)))]
}

"""
PERMAPPROVERS_STEPS = [
    ("permission access config", re.compile(r"^  mentionPatterns\?: string\[\]\n", re.MULTILINE),
     lambda m: m[0] + "  permissionApprovers?: string[] " + PERMAPPROVERS_MARKER + "\n"),
    ("permission access projection", re.compile(r"^      mentionPatterns: parsed\.mentionPatterns,\n", re.MULTILINE),
     lambda m: m[0] + "      permissionApprovers: parsed.permissionApprovers, " + PERMAPPROVERS_MARKER + "\n"),
    ("permission pending map", re.compile(
        r"^const pendingPermissions = new Map<string, \{ tool_name: string; description: string; input_preview: string \}>\(\)\n",
        re.MULTILINE), lambda m: PERMAPPROVERS_HELPER + m[0]),
    ("permission request recipients", re.compile(r"^    for \(const chat_id of access\.allowFrom\) \{\n", re.MULTILINE),
     lambda m: "    for (const chat_id of permissionApprovers(access)) { " + PERMAPPROVERS_MARKER + "\n"),
    ("permission callback guard", re.compile(
        r"^  const access = loadAccess\(\)\n  const senderId = String\(ctx\.from\.id\)\n  if \(!access\.allowFrom\.includes\(senderId\)\) \{\n",
        re.MULTILINE), lambda m: m[0].replace("!access.allowFrom.includes(senderId)",
                                              "!permissionApprovers(access).includes(senderId)").rstrip("\n")
        + " " + PERMAPPROVERS_MARKER + "\n"),
    ("permission text intercept", re.compile(
        r"^  const permMatch = PERMISSION_REPLY_RE\.exec\(text\)\n  if \(permMatch\) \{\n", re.MULTILINE),
     lambda m: "  const permMatch = PERMISSION_REPLY_RE.exec(text)\n"
        "  if (permMatch && permissionApprovers(loadAccess()).includes(String(ctx.from!.id))) { "
        + PERMAPPROVERS_MARKER + "\n"),
]


def apply_permapprovers(text):
    """Patch all six permission hooks or none, independently of ordinary chat patches."""
    if PERMAPPROVERS_MARKER in text:
        return text, "already"
    for name, rx, _ in PERMAPPROVERS_STEPS:
        if len(list(rx.finditer(text))) != 1:
            return text, "anchor-missing:" + name
    out = text
    for _, rx, replacement in PERMAPPROVERS_STEPS:
        out = rx.sub(replacement, out, count=1)
    return out, "patched"


def patch_text(text, topics=False, buttons=True, lang="hu", max_age_hours=0, reactions=False):
    """Returns (new_text, [(patch, status), ...]). The topics entry (and the `reactions` one, TELEGRAM_REACTIONS_ENABLED) is there
    when the switch is on, or when switching it off took the patch out.
    `buttons` picks the side of the kbd patch (TELEGRAM_REPLY_BUTTONS); `lang` the language of the pairtext lines and
    of the button toasts;
    `max_age_hours` the age past which a button tap delivers nothing (TELEGRAM_REPLY_BUTTONS_MAX_AGE_HOURS, 0 = never)."""
    results = []
    for patch in PATCHES:
        text, status = patch["apply"](text, buttons, max_age_hours, lang) if "apply" in patch else apply_patch(text, patch)
        results.append((patch, status))
    # pairtext last: independent of the others (its own marker and anchors), all-or-nothing on its own.
    # invitetext's /start line sits right under the DM gate, ABOVE the pairtext line, where the pairtext anchor looks
    # for the plugin's own reply: so its lines come out first, pairtext runs on the plugin's shape, and they go back in.
    before = text
    text, status = apply_pairtext(strip_invitetext(text), lang)
    results.append((PAIRTEXT_PATCH, status))
    text, status = apply_invitetext(text, lang)
    results.append((INVITE_PATCH, "already" if status == "patched" and text == before else status))
    if topics:
        text, status = apply_topics(text)
        results.append((TOPICS_PATCH, status))
    else:
        text, status = remove_topics(text)
        if status:
            results.append((TOPICS_PATCH, status))
    if reactions:
        text, status = apply_react(text)
        results.append((REACT_PATCH, status))
    else:
        text, status = remove_react(text)
        if status:
            results.append((REACT_PATCH, status))
    text, status = apply_permapprovers(text)
    results.append((PERMAPPROVERS_PATCH, status))
    return text, results


def file_status(results):
    """One word for the file: 'already' when every patch was there,
    'patched' when this run wrote (or took out) one, else the first anchor-missing (or damaged)."""
    statuses = [st for _, st in results]
    if "patched" in statuses or "removed" in statuses:
        return "patched"
    if all(st == "already" for st in statuses):
        return "already"
    return next(st for st in statuses if st.startswith(("anchor-missing", "damaged")))


def patch_file(path, topics=False, buttons=True, lang="hu", max_age_hours=0, reactions=False):
    """Returns (file status, {patch name: status})."""
    try:
        with open(path, encoding="utf-8") as f:
            text = f.read()
    except Exception as e:
        log(f"cannot read {path}: {type(e).__name__}")
        return "unreadable", {}
    new, results = patch_text(text, topics, buttons, lang, max_age_hours, reactions)
    per_patch = {p["name"]: st for p, st in results}
    for patch, status in results:
        if status.startswith("anchor-missing"):
            log(f"LOUD: {status.split(':', 1)[1]} not found exactly once in {path} (plugin changed?) -- "
                f"the {patch['name']} patch left out, {patch['fallback']}")
        elif status.startswith("damaged"):
            log(f"LOUD: {status.split(':', 1)[1]} damaged in {path} (a marker not at the end of a line) -- "
                f"the {patch['name']} patch left alone, {patch['fallback']}")
    patched = [p["name"] + (" removed" if st == "removed" else "") for p, st in results if st in ("patched", "removed")]
    if not patched:
        return file_status(results), per_patch
    tmp = path + ".marveen-tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(new)
        os.replace(tmp, path)
    except Exception as e:
        log(f"cannot write {path}: {type(e).__name__} -- left unpatched ({', '.join(patched)})")
        try:
            os.remove(tmp)
        except Exception:
            pass
        return "unwritable", {n: ("unwritable" if st in ("patched", "removed") else st) for n, st in per_patch.items()}
    log(f"patched {path} ({', '.join(patched)})")
    return file_status(results), per_patch


def default_root():
    cfg = os.environ.get("CLAUDE_CONFIG_DIR")
    if cfg:
        return os.path.join(cfg, "plugins", "cache")
    return os.path.expanduser("~/.claude/plugins/cache")


def write_state(state_path, state):
    tmp = state_path + ".tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(state, f, indent=1)
        os.replace(tmp, state_path)
    except Exception as e:
        log(f"cannot write state {state_path}: {type(e).__name__}")


def parse_env_content(content):
    """src/env-parse.ts parseEnvContent, rule for rule: lines split on \\n only,
    trimmed like JS trim(), comments and blank lines skipped, the key trimmed
    around the first =, ONE pair of matching surrounding quotes stripped, and
    a later line for the same key wins."""
    result = {}
    for line in content.split("\n"):
        trimmed = line.strip(JS_TRIM)
        if not trimmed or trimmed.startswith("#"):
            continue
        eq = trimmed.find("=")
        if eq == -1:
            continue
        key = trimmed[:eq].strip(JS_TRIM)
        value = trimmed[eq + 1:].strip(JS_TRIM)
        if (value.startswith('"') and value.endswith('"')) or (value.startswith("'") and value.endswith("'")):
            value = value[1:-1]
        result[key] = value
    return result


def is_on(value):
    """src/setting-flag.ts isSettingValueOn."""
    return str(value).strip(JS_TRIM).lower() in TRUTHY


def flag_setting(install_dir, key, default):
    """A boolean setting as the dashboard settings store resolves it:
    store/config-overrides.json, then .env, then the registry default."""
    try:
        with open(os.path.join(install_dir, "store", "config-overrides.json"), encoding="utf-8") as f:
            overrides = json.load(f)
        if isinstance(overrides, dict) and key in overrides:
            return is_on(overrides[key])
    except Exception:
        pass
    try:
        # As Node's readFileSync(path, 'utf-8') reads it: no newline translation
        # (a lone \r does not end a line there), a bad byte becomes U+FFFD
        # instead of failing the whole file.
        with open(os.path.join(install_dir, ".env"), encoding="utf-8", errors="replace", newline="") as f:
            env = parse_env_content(f.read())
        if key in env:
            return is_on(env[key])
    except Exception:
        pass
    return default


def topics_setting(install_dir):
    """TELEGRAM_TOPICS_ENABLED, registry default off."""
    return flag_setting(install_dir, TOPICS_SETTING, False)


def reactions_setting(install_dir):
    """TELEGRAM_REACTIONS_ENABLED, registry default off."""
    return flag_setting(install_dir, REACT_SETTING, False)


def buttons_setting(install_dir):
    """TELEGRAM_REPLY_BUTTONS, registry default on (the answer buttons as they are)."""
    return flag_setting(install_dir, BUTTONS_SETTING, True)


def parse_max_age(value):
    """A max age in whole hours, 0..KBD_MAX_AGE_HOURS_MAX; None for anything else (a typo, a negative or a fraction)."""
    text = str(value).strip(JS_TRIM)
    if not re.fullmatch(r"[0-9]+", text):
        return None
    hours = int(text)
    return hours if hours <= KBD_MAX_AGE_HOURS_MAX else None


def max_age_setting(install_dir):
    """TELEGRAM_REPLY_BUTTONS_MAX_AGE_HOURS as the settings store resolves it (store/config-overrides.json, then .env),
    registry default 0 = buttons never expire. A value that is not a whole number of hours in range is logged and read
    as 0: an unreadable setting must not take a working button away."""
    raw = None
    try:
        with open(os.path.join(install_dir, "store", "config-overrides.json"), encoding="utf-8") as f:
            overrides = json.load(f)
        if isinstance(overrides, dict) and KBD_MAX_AGE_SETTING in overrides:
            raw = overrides[KBD_MAX_AGE_SETTING]
    except Exception:
        pass
    if raw is None:
        try:
            with open(os.path.join(install_dir, ".env"), encoding="utf-8", errors="replace", newline="") as f:
                raw = parse_env_content(f.read()).get(KBD_MAX_AGE_SETTING)
        except Exception:
            pass
    if raw is None or str(raw).strip(JS_TRIM) == "":
        return 0
    hours = parse_max_age(raw)
    if hours is None:
        log(f"{KBD_MAX_AGE_SETTING}={str(raw)[:40]!r} is not a whole number of hours between 0 and "
            f"{KBD_MAX_AGE_HOURS_MAX}; buttons do not expire")
        return 0
    return hours


def lang_setting(install_dir):
    """AGENT_TEXT_LANG from the install's .env, as src/web/agent-text-lang.ts reads it: en or hu. Unset, unreadable or
    anything else: hu (Samu 73716)."""
    try:
        with open(os.path.join(install_dir, ".env"), encoding="utf-8", errors="replace", newline="") as f:
            value = str(parse_env_content(f.read()).get("AGENT_TEXT_LANG", "")).strip().lower()
    except Exception:
        return "hu"
    return value if value in ("en", "hu") else "hu"


def main(argv):
    args = argv[1:]
    state_path = None
    topics = None
    buttons = None
    max_age_hours = None
    reactions = None
    while len(args) >= 2 and args[0] in ("--state", "--topics", "--buttons", "--buttons-max-age", "--reactions"):
        if args[0] == "--state":
            state_path = args[1]
        elif args[0] == "--buttons-max-age":
            max_age_hours = parse_max_age(args[1])
            if max_age_hours is None:
                print(f"patch-telegram-plugin.py: --buttons-max-age takes whole hours from 0 to {KBD_MAX_AGE_HOURS_MAX}, "
                      f"got {args[1]!r}; nothing patched", file=sys.stderr)
                return 2
        elif args[1] not in ("on", "off"):
            # An explicit switch: anything else is a typo, and reading it as
            # "off" would silently take a patch off (or the buttons away).
            print(f"patch-telegram-plugin.py: {args[0]} takes on or off, got {args[1]!r}; nothing patched", file=sys.stderr)
            return 2
        elif args[0] == "--topics":
            topics = args[1] == "on"
        elif args[0] == "--reactions":
            reactions = args[1] == "on"
        else:
            buttons = args[1] == "on"
        args = args[2:]
    install_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    if topics is None:
        topics = topics_setting(install_dir)
    if buttons is None:
        buttons = buttons_setting(install_dir)
    if max_age_hours is None:
        max_age_hours = max_age_setting(install_dir)
    if reactions is None:
        reactions = reactions_setting(install_dir)
    lang = lang_setting(install_dir)
    root = args[0] if args else default_root()
    files = []
    base = os.path.join(root, "claude-plugins-official", "telegram")
    if os.path.isdir(base):
        for ver in sorted(os.listdir(base)):
            path = os.path.join(base, ver, "server.ts")
            if os.path.isfile(path):
                status, patches = patch_file(path, topics, buttons, lang, max_age_hours, reactions)
                files.append({"version": ver, "path": path, "status": status, "patches": patches})
    if state_path:
        write_state(state_path, {"at": int(time.time()), "root": root, "topics": "on" if topics else "off",
                                 "buttons": "on" if buttons else "off", "buttons_max_age_hours": max_age_hours,
                                 "reactions": "on" if reactions else "off", "lang": lang, "files": files})
    return 0


if __name__ == "__main__":
    code = 0
    try:
        # Non-zero only for a mistyped --topics, --buttons, --buttons-max-age or --reactions, which channels.sh never
        # passes.
        code = main(sys.argv)
    except Exception as e:  # never stop the channel from starting
        log(f"unexpected {type(e).__name__}, nothing patched")
    sys.exit(code)
