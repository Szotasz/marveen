#!/usr/bin/env python3
"""UserPromptSubmit hook: inject a reply-tool directive whenever an inbound
Telegram TEXT message arrives.

This is the salience half of the Telegram-reply enforcement (the Stop hook
telegram-reply-guard.py is the guarantee half). It mirrors the existing
voice-reply-directive.py -- voice messages already got a hook-injected directive,
plain text messages did not. Injecting the reminder at the TOP of the turn means
the model rarely reaches the Stop-hook block at all.

Claude Code injects a UserPromptSubmit hook's stdout directly into the model
prompt (plain text, no JSON wrapper). This hook is silent for any prompt that
does not carry a Telegram channel tag, so it never disturbs non-channel turns
(e.g. scheduled heartbeats). Never blocks: any error -> silent exit(0).
"""
import sys
import os
import json
import re

CHANNEL_RX = re.compile(
    r'<channel\s+source="plugin:telegram:telegram"([^>]*)>',
    re.DOTALL,
)


# FORCEDREPLY1209: a Telegram group or supergroup chat_id is negative (the envelope names no chat type). The same rule
# as ledger_lib.GROUP_CHAT_SQL, which the reply guard, the live drain and the replay use (a test pins the two).
GROUP_CHAT_RX = re.compile(r"^-[0-9]+$")


def _attr(attrs, name):
    m = re.search(name + r'="([^"]*)"', attrs)
    return m.group(1) if m else None


# A reaction is the weakest consent there is: one tap, no message id or evidence row of its own, and it does not say
# what it approves. Next to reply_to_text a model would read a thumbs-up on "Mehet?" as a yes, so the note says it is
# not one (#2958 security review, R1). The formal approvals go through the approvals API, which a reaction never reaches.
NOT_CONSENT = (
    "A reakció nem jóváhagyás: ha a lépéshez a tulajdonos kifejezett engedélye kell (jóváhagyás, kifelé ható vagy "
    "visszafordíthatatlan lépés), kérd írásban, és várd meg a szöveges választ."
)


def main():
    try:
        payload = json.load(sys.stdin)
    except Exception:
        sys.exit(0)
    prompt = payload.get("prompt") or ""
    blocks = list(CHANNEL_RX.finditer(prompt))
    if not blocks:
        sys.exit(0)  # not a Telegram message -> stay silent
    # An owner reaction (TELEGRAM_REACTIONS_ENABLED; the plugin patch tags it reaction="...") is no message: nothing
    # is owed for it (no placeholder, no ledger row, so neither Stop hook asks for a reply). The first block that is
    # a message gets the directive; a delivery of reactions only gets a short note instead of "reply is mandatory".
    messages = [b for b in blocks if _attr(b.group(1), "reaction") is None]
    if not messages:
        sys.stdout.write(
            "[TELEGRAM-REAKCIÓ] Ez egy emoji-reakció egy korábbi üzenetre (reply_to_message_id, és ha megvan, "
            "reply_to_text), nem kérdés: választ nem vár. Csak akkor írj a reply toollal, ha a reakció miatt "
            f"tenned kell valamit. {NOT_CONSENT}\n"
        )
        sys.exit(0)
    m = messages[0]
    chat_id = _attr(m.group(1), "chat_id") or "<a bejövő chat_id>"
    # Only a topic message carries this (TELEGRAM_TOPICS_ENABLED, plugin patch);
    # without it the directive is exactly the plain one.
    thread = _attr(m.group(1), "message_thread_id")
    target = f"chat_id={chat_id}, message_thread_id={thread}" if thread else f"chat_id={chat_id}"
    if GROUP_CHAT_RX.match(chat_id):
        # FORCEDREPLY1209: in a group a reply is not owed. "Mandatory" made an agent that only records there send
        # whatever it had, its own working notes included, into the group.
        sys.stdout.write(
            f"[TELEGRAM-DIREKTÍVA] Ez az üzenet egy Telegram-CSOPORTBÓL érkezett ({target}). Válaszolni "
            f"NEM kötelező: ha a szabályaid szerint ebben a csoportban nincs mit mondanod (például csak rögzítesz), "
            f"ne hívd a reply toolt. Ha válaszolsz, a mcp__plugin_telegram_telegram__reply toolon keresztül "
            f"menjen ki ({target}), mert a sima assistant-szöveg nem jut el a csoportba. Belső munkaszöveget, "
            f"gondolatmenetet vagy eszköz-kimenetet soha ne küldj ki: csak a csoportnak szánt kész választ.\n"
        )
        if len(messages) < len(blocks):
            sys.stdout.write(f"[TELEGRAM-REAKCIÓ] Ebben a kézbesítésben reakció is van. {NOT_CONSENT}\n")
        sys.exit(0)
    sys.stdout.write(
        f"[TELEGRAM-DIREKTÍVA] Ez az üzenet a Telegram csatornáról érkezett "
        f"({target}). A válaszod KÖTELEZŐEN a "
        f"mcp__plugin_telegram_telegram__reply toolon keresztül menjen ki "
        f"({target}) -- a sima assistant-szöveg NEM jut el hozzá, csak a "
        f"tmux-ba. Ha csak nyugtázás kell (ok/köszi), akkor sem baj, de érdemi "
        f"választ MINDIG a reply toollal küldj.\n"
    )
    # A reaction next to the message is just as weak a yes as one on its own (#2958 security review, R1).
    if len(messages) < len(blocks):
        sys.stdout.write(f"[TELEGRAM-REAKCIÓ] Ebben a kézbesítésben reakció is van. {NOT_CONSENT}\n")
    sys.exit(0)


if __name__ == "__main__":
    main()
