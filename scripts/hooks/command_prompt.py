"""Is this UserPromptSubmit prompt an owner slash command from Telegram (or a Discord slash command, or an owner
command typed in a Slack DM)?

One definition for every hook that must agree on it. marveen-commands.py
blocks such a prompt (exit 2) when the dashboard answers it, so the model
never sees that turn. The hooks running ALONGSIDE it must not consume state
into it: inbox-drain.py marked an inter-agent message "delivered" and printed
it into a prompt the command hook then blocked, and the message was gone
(measured on the test bot, 2026-09-23: a custom /osszefoglalo prompt, agent
message #10, never reached the model). A drain skips these prompts; the next
prompt, or the inbox nudge watcher, delivers.
"""
import re

CHANNEL_RX = re.compile(r'<channel\s+([^>]*)>(.*?)</channel>', re.DOTALL)
COMMAND_RX = re.compile(r'^/([A-Za-z][A-Za-z0-9_]{0,31})(?:@[A-Za-z0-9_]+)?(?:\s|$)')
TELEGRAM_SOURCE_RX = re.compile(r'\bsource="[^"]*telegram[^"]*"', re.IGNORECASE)
DISCORD_SOURCE_RX = re.compile(r'\bsource="[^"]*discord[^"]*"', re.IGNORECASE)
SLACK_SOURCE_RX = re.compile(r'\bsource="[^"]*slack[^"]*"', re.IGNORECASE)


def attr(attrs, name):
    m = re.search(r'\b' + name + r'="([^"]*)"', attrs)
    return m.group(1) if m else None


# The attributes the Discord overlay puts on a slash command, and nothing else (the source is added by the host).
# Any other key (reply_to_text, attachments...) means it is not one: user-written text in an attribute value must
# not be able to look like slash="1".
DISCORD_SLASH_KEYS = frozenset({"source", "chat_id", "message_id", "user", "user_id", "ts", "slash"})
ATTR_PAIR_RX = re.compile(r'([A-Za-z_][A-Za-z0-9_]*)="([^"]*)"')
ATTRS_FULL_RX = re.compile(r'\s*(?:[A-Za-z_][A-Za-z0-9_]*="[^"]*"\s*)*')


def discord_slash(attrs):
    if not ATTRS_FULL_RX.fullmatch(attrs):
        return False
    pairs = ATTR_PAIR_RX.findall(attrs)
    keys = [k for k, _ in pairs]
    return len(keys) == len(set(keys)) and set(keys) <= DISCORD_SLASH_KEYS and dict(pairs).get("slash") == "1"


# SLACKCMD1211: the owner's command typed in the main bot's Slack DM. The prefix is "!" (the Slack client is expected
# to take a leading "/" as its own slash command and not send it; not measured yet); a literal "/word" is taken too, if
# Slack ever delivers one as text. The block must carry exactly the plugin's attributes for a plain message: any other
# key (attachment_count, via="answer_button" for a button press, ...) means it is not a typed command, and user-written
# text in an attribute value must not be able to add one. DM only: a 1:1 DM id starts with D; a channel or a group DM
# (C/G) never counts.
SLACK_COMMAND_RX = re.compile(r'^[!/]([A-Za-z][A-Za-z0-9_]{0,31})(?:\s|$)')
SLACK_MESSAGE_KEYS = frozenset({"source", "chat_id", "message_id", "user", "user_id", "ts", "thread_ts"})
SLACK_REQUIRED_KEYS = frozenset({"source", "chat_id", "message_id", "user_id", "ts"})
SLACK_DM_RX = re.compile(r'D[A-Z0-9]{6,}')
SLACK_TS_RX = re.compile(r'[0-9]{9,11}\.[0-9]{6}')
# Telegram's message cap. Slack takes ~40k characters, and the command hook sends the body to the dashboard as ASCII
# JSON (up to 12 bytes per character), so a longer one could pass the route's 64 KiB body cap, come back as an HTTP
# 400, and be answered as "the dashboard is down" with the turn blocked (the review's F5). A longer "!word ..." is not
# a command: the model gets it, as any message.
SLACK_MAX_COMMAND_CHARS = 4096


def slack_attrs(attrs):
    """The Slack block's attributes as a dict when they are exactly a plain DM message's, else None."""
    if not ATTRS_FULL_RX.fullmatch(attrs):
        return None
    pairs = ATTR_PAIR_RX.findall(attrs)
    keys = [k for k, _ in pairs]
    if len(keys) != len(set(keys)) or not set(keys) <= SLACK_MESSAGE_KEYS or not SLACK_REQUIRED_KEYS <= set(keys):
        return None
    d = dict(pairs)
    if not SLACK_DM_RX.fullmatch(d["chat_id"]) or not SLACK_TS_RX.fullmatch(d["ts"]) or d["message_id"] != d["ts"]:
        return None
    if "thread_ts" in d and not SLACK_TS_RX.fullmatch(d["thread_ts"]):
        return None
    return d


def slack_command(attrs, body):
    """(attrs, "/word ...") for a single-line "!word" (or "/word") in a Slack DM block, else None."""
    if len(body) > SLACK_MAX_COMMAND_CHARS or "\n" in body or not SLACK_COMMAND_RX.match(body) or slack_attrs(attrs) is None:
        return None
    return attrs, "/" + body[1:]


def provider(attrs):
    """'telegram', 'discord' or 'slack': which channel the block came from (command_block accepted it)."""
    if is_slack(attrs):
        return "slack"
    return "discord" if DISCORD_SOURCE_RX.search(attrs) and not TELEGRAM_SOURCE_RX.search(attrs) else "telegram"


def is_slack(attrs):
    return bool(SLACK_SOURCE_RX.search(attrs)) and not TELEGRAM_SOURCE_RX.search(attrs) and not DISCORD_SOURCE_RX.search(attrs)


def command_block(prompt):
    """(attrs, body) when the prompt is exactly one Telegram <channel> block
    whose body is a single-line /word command with a chat_id; else None.
    DCEXT1111 F1s: a Discord block counts only with slash="1", which the
    Discord overlay sets on a real slash command (an interaction, only from
    the owner's DM). A typed "/status" in Discord stays an ordinary message.
    SLACKCMD1211: a Slack DM block whose body is "!word ..." (slack_command); the body comes back as "/word ...", the
    form the registry parses. Which Slack user may run it is the command hook's and the dashboard's decision."""
    matches = list(CHANNEL_RX.finditer(prompt or ""))
    if len(matches) != 1:
        return None
    attrs, body = matches[0].group(1), matches[0].group(2).strip()
    if is_slack(attrs):
        return slack_command(attrs, body)
    if not COMMAND_RX.match(body) or "\n" in body:
        return None
    if not TELEGRAM_SOURCE_RX.search(attrs):
        if not (DISCORD_SOURCE_RX.search(attrs) and discord_slash(attrs)):
            return None
    if not attr(attrs, "chat_id"):
        return None
    return attrs, body
