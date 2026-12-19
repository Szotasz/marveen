#!/usr/bin/env python3
"""SLACKCMD1211: scripts/hooks/command_prompt.py, the Slack branch of command_block().

The one definition every UserPromptSubmit hook shares (the command hook, the two inbox drains): is this prompt an
owner command? A Slack block counts only as a single-line "!word" (or a literal "/word") in a 1:1 DM, with exactly the
plugin's plain-message attributes; the body comes back as "/word ...". The Telegram and Discord answers must not
change, so their cases are pinned here too. Run:  python3 -I <thisfile>   (exit 0 = all pass)
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "hooks"))
import command_prompt as cp  # noqa: E402

FAILS = []


def check(label, got, want):
    ok = got == want
    print(f"{'ok  ' if ok else 'FAIL'} {label}" + ("" if ok else f": got {got!r}, want {want!r}"))
    if not ok:
        FAILS.append(label)


TS = "1765450000.000100"
SLACK = f'source="plugin:slack-channel:slack" chat_id="D0OWNERDM1" message_id="{TS}" user_id="U0OWNER01" user="Péter" ts="{TS}"'


def block(body, attrs=SLACK):
    return f"<channel {attrs}>{body}</channel>"


def body_of(prompt):
    r = cp.command_block(prompt)
    return None if r is None else r[1]


def main():
    # accepted: the body comes back as "/word ..."
    check("!status", body_of(block("!status")), "/status")
    check("!model opus 2h", body_of(block("!model opus 2h")), "/model opus 2h")
    check("!usage ?", body_of(block("!usage ?")), "/usage ?")
    check("literal /status", body_of(block("/status")), "/status")
    check("surrounding whitespace", body_of(block("  !status \n")), "/status")
    check("in a thread of the DM", body_of(block("!queue", SLACK + ' thread_ts="1765440000.000100"')), "/queue")
    check("provider of a Slack block", cp.provider(cp.command_block(block("!status"))[0]), "slack")
    check("slack_attrs gives the ids", (cp.slack_attrs(SLACK) or {}).get("user_id"), "U0OWNER01")
    at_cap = "!stop " + "\U0001F600" * (cp.SLACK_MAX_COMMAND_CHARS - 6)
    check("a body of exactly the cap", body_of(block(at_cap)), "/" + at_cap[1:])

    # refused: not a command, not a DM, not a plain message
    for label, prompt in [
        ("plain text", block("szia")),
        ("! then a space", block("! status")),
        ("a second line", block("!status\nmeg valami")),
        ("a digit first", block("!1status")),
        ("a channel", block("!status", SLACK.replace("D0OWNERDM1", "C0CHANNEL1"))),
        ("a group DM", block("!status", SLACK.replace("D0OWNERDM1", "G0GROUPDM1"))),
        ("an attachment", block("!status", SLACK + ' attachment_count="1"')),
        ("an answer button", block("!status", SLACK + ' via="answer_button"')),
        ("a duplicated key", block("!status", SLACK + ' user_id="U0OTHER01"')),
        ("no user_id", block("!status", SLACK.replace(' user_id="U0OWNER01"', ""))),
        ("message_id differs from ts", block("!status", SLACK.replace(f'message_id="{TS}"', 'message_id="1765450001.000100"'))),
        ("a malformed ts", block("!status", SLACK.replace(f'ts="{TS}"', 'ts="17654"').replace(f'message_id="{TS}"', 'message_id="17654"'))),
        ("a malformed thread_ts", block("!status", SLACK + ' thread_ts="x"')),
        ("a quote smuggled into a value", block("!status", SLACK.replace('user="Péter"', 'user="P" user_id="U0OWNER01"'))),
        ("over the cap (review F5)", block("!board " + "\U0001F600" * cp.SLACK_MAX_COMMAND_CHARS)),
        ("two blocks", block("!status") + "\n" + block("szia")),
        ("no block", "!status"),
    ]:
        check(f"refused: {label}", cp.command_block(prompt), None)

    # Telegram and Discord: unchanged
    TG = 'source="plugin:telegram:telegram" chat_id="42" message_id="7" user="owner"'
    check("telegram /status", body_of(block("/status", TG)), "/status")
    check("telegram /status@Bot keeps its body", body_of(block("/status@MarveenBot", TG)), "/status@MarveenBot")
    check("telegram !status is NOT a command", cp.command_block(block("!status", TG)), None)
    check("telegram provider", cp.provider(TG), "telegram")
    DC = 'source="plugin:discord:discord" chat_id="1438000000000000500" message_id="1438000000000000088" user="z" user_id="290903699524550656" ts="2026-11-15T10:00:00Z"'
    check("discord slash", body_of(block("/status", DC + ' slash="1"')), "/status")
    check("discord typed /status is not", cp.command_block(block("/status", DC)), None)
    check("discord !status is not", cp.command_block(block("!status", DC + ' slash="1"')), None)
    check("discord provider", cp.provider(DC), "discord")

    if FAILS:
        print(f"\n{len(FAILS)} FAILED: {FAILS}", file=sys.stderr)
        sys.exit(1)
    print("\nAll command-prompt Slack tests passed.")


if __name__ == "__main__":
    main()
