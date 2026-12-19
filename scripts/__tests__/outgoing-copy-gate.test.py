#!/usr/bin/env python3
"""Test the outbound-copy QA gate (scripts/hooks/outgoing-copy-gate.py).

Focus: the name-rule-file state distinction. Two owner decisions meet here,
and the 2026-09-04 upstream merge combined them (see the RULES_* block in the
hook for the full reasoning):
  - GATEPERSIST816/3 (PDB, 2026-08-19): a file that explicitly declares
    no_name_rule=true is a SANCTIONED state, silent everywhere -- and an
    ordinary empty list that merely forgot to say so must never be mistaken
    for it.
  - CLCOPYGATEHIANY902 (upstream, 2026-09-02): a MISSING or empty file is not
    the same as a BROKEN one. Missing/empty now fail-OPEN with a loud,
    user-visible warning, because the file is deliberately not shipped and the
    old fail-closed path left a fresh install unable to send mail at all.
    A file that EXISTS but is unusable (invalid) still fails CLOSED.
So the states are: ok / sanctioned (silent) / missing / empty (open + loud) /
invalid (closed). What this file guards above all is the pair that looks alike
and must not behave alike: sanctioned passes SILENTLY, empty-without-flag
passes LOUDLY.

Also carries a regression pass over the checks this task must NOT touch:
accents, em dash, double-hyphen, mixed-script (homoglyph). Drives the hook as
a subprocess from a tmp install per rules file (copy_gate_install.py), so the
real store/outgoing-copy-gate-rules.json is never touched; since ENVRELAXGATE1104
no environment variable picks the rules file. Run:
  python3 scripts/__tests__/outgoing-copy-gate.test.py
Exit 0 = all pass; non-zero = a failure (message on stderr).
"""
import json
import os
import sys
import tempfile
import subprocess

HERE = os.path.dirname(os.path.abspath(__file__))
HOOK = os.path.join(os.path.dirname(HERE), "hooks", "outgoing-copy-gate.py")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from copy_gate_install import copy_gate_install, bare_install  # noqa: E402
_BARE_PARENT = tempfile.mkdtemp(prefix="copy-gate-bare-")

CLEAN_HU = "Szia! Koszonom szepen, holnap kuldom at a szamlat es a reszleteket."
# proper accents, no dash, no homoglyph, no bad name -- a payload that should
# sail through every check except whatever the test deliberately breaks.
CLEAN_HU_OK = "Szia! Köszönöm szépen, holnap küldöm át a számlát és a részleteket."


def rules_path(tmpdir, name="rules.json"):
    return os.path.join(tmpdir, name)


def write_rules(path, data):
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(data, fh)


def run_hook(payload, rules_file=None, cwd=None, extra_env=None):
    env = dict(os.environ)
    env.update(extra_env or {})
    hook = copy_gate_install(rules_file)[0] if rules_file is not None else bare_install(_BARE_PARENT)[0]
    p = subprocess.run(
        [sys.executable, hook],
        input=json.dumps(payload),
        capture_output=True, text=True, env=env, timeout=20, cwd=cwd,
    )
    return p.returncode, p.stdout, p.stderr


def email_payload(body):
    return {"tool_name": "send_email", "tool_input": {"body": body}}


def telegram_payload(text):
    return {"tool_name": "mcp__plugin_telegram_telegram__reply", "tool_input": {"text": text}}


FAILS = []


def check(name, got, want):
    ok = got == want
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}: got={got!r} want={want!r}")
    if not ok:
        FAILS.append(name)


def check_true(name, cond, detail=""):
    print(f"  [{'PASS' if cond else 'FAIL'}] {name}" + (f" ({detail})" if detail and not cond else ""))
    if not cond:
        FAILS.append(name)


def reaches_model(out, code):
    """A pass-with-warning must carry the SAME text in additionalContext: a
    systemMessage alone is shown on the terminal and never reaches the agent.
    It must also stay a PASS: exit 0, and hookSpecificOutput holds exactly
    these two keys, so a permissionDecision ("deny"/"ask") slipped into the
    warning helper fails here instead of passing because the text matches."""
    try:
        j = json.loads(out.strip().splitlines()[-1])
    except Exception:
        return False
    hso = j.get("hookSpecificOutput") or {}
    return (code == 0
            and bool(j.get("systemMessage"))
            and hso == {"hookEventName": "PreToolUse", "additionalContext": j["systemMessage"]})


def main():
    with tempfile.TemporaryDirectory(prefix="copygate-") as tmp:

        # --- 1. MISSING file -----------------------------------------------
        missing = rules_path(tmp, "does-not-exist.json")
        # CLCOPYGATEHIANY902: the email goes OUT, but never silently -- the
        # sender has to see that the name check did not protect this letter.
        code, out, err = run_hook(email_payload(CLEAN_HU_OK), rules_file=missing)
        check("missing file: email fail-OPEN (exit 0)", code, 0)
        check_true("missing file: the pass is LOUD (systemMessage names the absent check)",
                   "systemMessage" in out and "HIANYZIK" in out, out)
        check_true("missing file: the email warning reaches the agent (additionalContext)",
                   reaches_model(out, code), out)

        code, out, err = run_hook(telegram_payload(CLEAN_HU_OK), rules_file=missing)
        check("missing file: telegram fail-open (exit 0)", code, 0)
        check_true("missing file: telegram warns via systemMessage", "NEV-SZABALY" in out, out)
        check_true("missing file: the telegram warning reaches the agent (additionalContext)",
                   reaches_model(out, code), out)

        # --- 2. CORRUPT file (unparseable JSON) -----------------------------
        corrupt = rules_path(tmp, "corrupt.json")
        with open(corrupt, "w", encoding="utf-8") as fh:
            fh.write("{ not valid json ]")
        code, out, err = run_hook(email_payload(CLEAN_HU_OK), rules_file=corrupt)
        check("corrupt file: email fail-closed (exit 2)", code, 2)
        check_true("corrupt file: email stderr names the rules file", "NEV-SZABALY" in err, err)

        code, out, err = run_hook(telegram_payload(CLEAN_HU_OK), rules_file=corrupt)
        check("corrupt file: telegram fail-open (exit 0)", code, 0)
        check_true("corrupt file: telegram warns via systemMessage", "NEV-SZABALY" in out, out)

        # --- 3. EXPLICIT no-rule (sanctioned, silent) -----------------------
        explicit_none = rules_path(tmp, "explicit-none.json")
        write_rules(explicit_none, {
            "no_name_rule": True,
            "no_name_rule_reason": "teszt: a regi szabaly-fajl elveszett, tudatosan nincs pótolva",
        })
        code, out, err = run_hook(email_payload(CLEAN_HU_OK), rules_file=explicit_none)
        check("explicit no-rule: email proceeds (exit 0)", code, 0)
        check_true("explicit no-rule: email stderr silent on name-rule", "NEV-SZABALY" not in err, err)

        code, out, err = run_hook(telegram_payload(CLEAN_HU_OK), rules_file=explicit_none)
        check("explicit no-rule: telegram proceeds (exit 0)", code, 0)
        check_true("explicit no-rule: telegram stays silent (no systemMessage)", out.strip() == "", out)

        # THE PAIR THAT MUST NOT BE CONFUSED. Since CLCOPYGATEHIANY902 both of
        # these let the letter out, so the exit code alone no longer separates
        # them -- the difference is now the NOISE, and that is what is asserted
        # here. A sanctioned file passes in silence; an ordinary empty list
        # that merely forgot the flag passes with a loud warning. If a future
        # change makes the empty list silent, the sanctioned state would have
        # become reachable by accident, which is what GATEPERSIST816/3 exists
        # to prevent.
        empty_no_flag = rules_path(tmp, "empty-no-flag.json")
        write_rules(empty_no_flag, {"bad_name_patterns": []})
        code, out, err = run_hook(email_payload(CLEAN_HU_OK), rules_file=empty_no_flag)
        check("empty patterns, no explicit flag: email fail-OPEN (exit 0)", code, 0)
        check_true("empty patterns, no explicit flag: the pass is LOUD",
                   "systemMessage" in out and "URES" in out, out)

        code, out, err = run_hook(telegram_payload(CLEAN_HU_OK), rules_file=empty_no_flag)
        check_true("empty patterns, no explicit flag: telegram also warns",
                   "systemMessage" in out, out)

        # --- 4. ACTIVE rule (unchanged matching behaviour) ------------------
        active = rules_path(tmp, "active.json")
        write_rules(active, {
            "bad_name_patterns": [r"\bTeszt[- ]?Elek\b"],
            "correction": "a helyes alak: Teszt Elemer",
        })
        code, out, err = run_hook(email_payload(CLEAN_HU_OK), rules_file=active)
        check("active rule, clean body: email proceeds (exit 0)", code, 0)

        bad_body = CLEAN_HU_OK + " Udvozlettel, Teszt Elek"
        code, out, err = run_hook(email_payload(bad_body), rules_file=active)
        check("active rule, bad name present: email blocks (exit 2)", code, 2)
        check_true("active rule, bad name present: stderr names the bad name", "HELYTELEN NEV" in err, err)
        check_true("active rule, bad name present: stderr carries the correction", "Teszt Elemer" in err, err)

        code, out, err = run_hook(telegram_payload(bad_body), rules_file=active)
        check("active rule, bad name present: telegram blocks (exit 2)", code, 2)

        # ENVRELAXGATE1104: a rules file named in the environment is not read.
        sanctioned_empty = rules_path(tmp, "env-empty.json")
        write_rules(sanctioned_empty, {"no_name_rule": True, "no_name_rule_reason": "teszt: env-bol adott ures szabaly"})
        code, out, err = run_hook(email_payload(bad_body), rules_file=active,
                                  extra_env={"OUTGOING_COPY_GATE_RULES": sanctioned_empty})
        check("ENVRELAXGATE1104: an environment rules path does not replace the install's rules (exit 2)", code, 2)
        check_true("ENVRELAXGATE1104: the install's name rule still fires", "HELYTELEN NEV" in err, err)

        # --- 5. Regression: checks this task must not touch -----------------
        # 5a. em dash
        code, out, err = run_hook(email_payload(CLEAN_HU_OK + " — mégis."), rules_file=active)
        check("em dash still blocks (exit 2)", code, 2)
        check_true("em dash: stderr names it", "GONDOLATJEL" in err, err)

        # 5b. missing accents (accent-insensitive Hungarian detector)
        code, out, err = run_hook(email_payload(CLEAN_HU), rules_file=active)
        check("missing accents still blocks (exit 2)", code, 2)
        check_true("missing accents: stderr names it", "HIANYZO EKEZETEK" in err, err)

        # 5c. double-hyphen em-dash substitute
        code, out, err = run_hook(
            email_payload(CLEAN_HU_OK + " ez most -- szerintem -- jo lesz."), rules_file=active,
        )
        check("double-hyphen still blocks (exit 2)", code, 2)
        check_true("double-hyphen: stderr names it", "DUPLA KOTOJEL" in err, err)

        # 5d. mixed-script (Cyrillic homoglyph 'о' U+043E inside a Latin word)
        homoglyph_word = "kоszonom"  # koszonom with a Cyrillic 'o'
        code, out, err = run_hook(
            email_payload(f"Szia! {homoglyph_word} szepen a segitseget majd irok reszletesen is."),
            rules_file=active,
        )
        check("mixed-script homoglyph still blocks (exit 2)", code, 2)
        check_true("homoglyph: stderr names it", "VEGYES IRASRENDSZERU" in err, err)

        # 5d2. HOMOGLYPHMICRO924: unit and formula notation is not a mixed-script
        # word (MICRO SIGN, superscript and subscript digits disguise no Latin letter).
        units = " A mért késés 40 \u00b5s, a ház 100 m\u00b2, a doboz 5 cm\u00b3, a víz H\u2082O."
        code, out, err = run_hook(email_payload(CLEAN_HU_OK + units), rules_file=active)
        check("unit notation (micro sign, super/subscript digits) passes (exit 0)", code, 0)

        # 5e. clean, correctly-accented text with an active (matching-nothing)
        # rule and no em dash/double-hyphen/homoglyph -> passes clean.
        code, out, err = run_hook(email_payload(CLEAN_HU_OK), rules_file=active)
        check("fully clean body passes (exit 0)", code, 0)

        # --- 6. #1184: manage_email dispatch + telegram codeblock gate ------
        # COPYGATEMATCHER904: the multiplexed manage_email must be classified
        # by OPERATION. Before the fix every letter fell through to exit 0.
        def manage_payload(op, **kw):
            return {"tool_name": "mcp__google-workspace__manage_email",
                    "tool_input": {"operation": op, **kw}}

        code, out, err = run_hook(manage_payload("send", body=CLEAN_HU_OK + " — mégis."),
                                  rules_file=active)
        check("manage_email send with em dash blocks (exit 2)", code, 2)
        code, out, err = run_hook(manage_payload("send", body=CLEAN_HU_OK), rules_file=active)
        check("manage_email send clean passes (exit 0)", code, 0)
        code, out, err = run_hook(manage_payload("search", query="— rossz — szoveg"),
                                  rules_file=active)
        check("manage_email search is not audited (exit 0)", code, 0)
        code, out, err = run_hook(manage_payload("forward", message_id="x"), rules_file=active)
        check("manage_email bare forward passes (exit 0)", code, 0)

        # --- 6b. EMAILMESSAGESMUX1108: the `email` server's `messages` tool ---
        # A second multiplexer, whose operation key is `action` and whose send
        # op is `new`. Measured on the live install 2026-11-08: a real letter
        # went out through it with NO copy audit, because the tool was in no
        # matcher list and the classifier did not know the name.
        def messages_payload(action, **kw):
            return {"tool_name": "mcp__email__messages",
                    "tool_input": {"action": action, "account": "x@y.hu", **kw}}

        code, out, err = run_hook(messages_payload("new", to="a@b.hu", subject="Targy",
                                                   body=CLEAN_HU_OK + " — mégis."), rules_file=active)
        check("email__messages action=new with em dash blocks (exit 2)", code, 2)
        code, out, err = run_hook(messages_payload("new", to="a@b.hu", subject="Targy",
                                                   body=CLEAN_HU_OK), rules_file=active)
        check("email__messages action=new clean passes (exit 0)", code, 0)
        code, out, err = run_hook(messages_payload("reply", uid=1, body=CLEAN_HU_OK + " — mégis."),
                                  rules_file=active)
        check("email__messages action=reply with em dash blocks (exit 2)", code, 2)
        code, out, err = run_hook(messages_payload("search", query="— rossz — szoveg"), rules_file=active)
        check("email__messages action=search is not audited (exit 0)", code, 0)
        code, out, err = run_hook(messages_payload("read", uid=1), rules_file=active)
        check("email__messages action=read is not audited (exit 0)", code, 0)
        # EMAILMUXFOLLOWUP1111 (Dani's #2635 review, Samu 75811): on the #2635 head
        # each of these exited 0 with an em dash in the body.
        bad = CLEAN_HU_OK + " — mégis."
        code, out, err = run_hook({"tool_name": "mcp__email__messages", "tool_input": {
            "operation": "search", "action": "new", "to": "a@b.hu", "subject": "T", "body": bad}},
            rules_file=active)
        check("email__messages decoy operation=search + action=new is audited (exit 2)", code, 2)
        code, out, err = run_hook({"tool_name": "mcp__email__messages", "tool_input": {
            "action": "read", "operation": "reply", "uid": 1, "body": bad}}, rules_file=active)
        check("email__messages action=read + operation=reply is audited (exit 2)", code, 2)
        for action in ("reply_all", "reply-all", "compose", "send_draft"):
            code, out, err = run_hook(messages_payload(action, to="a@b.hu", subject="T", body=bad),
                                      rules_file=active)
            check(f"email__messages action={action} is audited (allow list, exit 2)", code, 2)
        code, out, err = run_hook(manage_payload("reply_all", body=bad), rules_file=active)
        check("manage_email reply_all is audited (exit 2)", code, 2)
        code, out, err = run_hook(manage_payload("Reply-All", body=bad), rules_file=active)
        check("manage_email Reply-All is audited after normalisation (exit 2)", code, 2)
        code, out, err = run_hook({"tool_name": "mcp__google-workspace__manage_email", "tool_input": {
            "operation": "search", "action": "send", "body": bad}}, rules_file=active)
        check("manage_email decoy operation=search + action=send is audited (exit 2)", code, 2)
        # Control: a CHAT server's messages tool is not a mail tool here either.
        code, out, err = run_hook({"tool_name": "mcp__slack__messages",
                                   "tool_input": {"action": "new", "text": "— rossz —"}},
                                  rules_file=active)
        check("a chat server's messages tool is not audited as mail (exit 0)", code, 0)

        # GATECOPY827: a code block without format=markdownv2 has no copy
        # button on the phone -- machine gate, not memory.
        fenced = "Íme:\n```\nls -la\n```\nfuttasd le kérlek."
        code, out, err = run_hook(telegram_payload(fenced), rules_file=active)
        check("telegram codeblock without markdownv2 blocks (exit 2)", code, 2)
        payload = telegram_payload(fenced)
        payload["tool_input"]["format"] = "markdownv2"
        code, out, err = run_hook(payload, rules_file=active)
        check("telegram codeblock WITH markdownv2 passes (exit 0)", code, 0)

        # edit_message goes through the same telegram gate as reply: the
        # scaffold matcher (#1184) wires both, so both must actually audit.
        edit_bad = {"tool_name": "mcp__plugin_telegram_telegram__edit_message",
                    "tool_input": {"message_id": "1", "text": CLEAN_HU_OK + " — mégis."}}
        code, out, err = run_hook(edit_bad, rules_file=active)
        check("edit_message with em dash blocks (exit 2)", code, 2)
        edit_fence = {"tool_name": "mcp__plugin_telegram_telegram__edit_message",
                      "tool_input": {"message_id": "1", "text": "```\nls\n``` légy szíves."}}
        code, out, err = run_hook(edit_fence, rules_file=active)
        check("edit_message codeblock without markdownv2 blocks (exit 2)", code, 2)
        edit_ok = {"tool_name": "mcp__plugin_telegram_telegram__edit_message",
                   "tool_input": {"message_id": "1", "text": CLEAN_HU_OK}}
        code, out, err = run_hook(edit_ok, rules_file=active)
        check("edit_message clean passes (exit 0)", code, 0)

        # --- GATEDISCORD905: the Discord reply path is audited too ----------
        # Same audit as Telegram, with two deliberate differences: no MarkdownV2
        # unescaping (a backslash on Discord is a literal the author typed), and
        # the Telegram-only code-block rule must NOT fire there.
        discord_bad = {"tool_name": "mcp__plugin_discord_discord__reply",
                       "tool_input": {"text": CLEAN_HU_OK + " — mégis."}}
        code, out, err = run_hook(discord_bad, rules_file=active)
        check("discord reply with em dash blocks (exit 2)", code, 2)
        check_true("discord block names the DISCORD channel, not Telegram",
                   "(Discord)" in err and "(Telegram)" not in err, err)

        discord_ok = {"tool_name": "mcp__plugin_discord_discord__reply",
                      "tool_input": {"text": CLEAN_HU_OK}}
        code, out, err = run_hook(discord_ok, rules_file=active)
        check("discord reply clean passes (exit 0)", code, 0)

        discord_edit = {"tool_name": "mcp__plugin_discord_discord__edit_message",
                        "tool_input": {"message_id": "1", "text": CLEAN_HU_OK + " — mégis."}}
        code, out, err = run_hook(discord_edit, rules_file=active)
        check("discord edit_message with em dash blocks (exit 2)", code, 2)

        # The code-block rule is Telegram-only. Discord renders a fenced block
        # natively and its reply tool has no markdownv2 format value, so firing
        # here would block a problem that does not exist. Paired with the
        # telegram case above, which must stay red for the same input.
        discord_fence = {"tool_name": "mcp__plugin_discord_discord__reply",
                         "tool_input": {"text": fenced}}
        code, out, err = run_hook(discord_fence, rules_file=active)
        check("discord codeblock without markdownv2 passes (exit 0)", code, 0)

        # A name hit still blocks on Discord: the channel branch is a new door,
        # not a bypass.
        discord_name = {"tool_name": "mcp__plugin_discord_discord__reply",
                        "tool_input": {"text": CLEAN_HU_OK + " Üdvözlettel, Teszt Elek"}}
        code, out, err = run_hook(discord_name, rules_file=active)
        check("discord reply with a bad name blocks (exit 2)", code, 2)

        # --- the Slack reply path is audited too -----------------------------
        # Same audit as Discord: Slack mrkdwn has no MarkdownV2 escaping (a
        # backslash is a literal the author typed), and the Telegram-only
        # code-block rule must not fire. Before the slack branch existed in the
        # dispatch, slack_bad below exited 0 (nothing audited).
        slack_bad = {"tool_name": "mcp__plugin_slack-channel_slack__reply",
                     "tool_input": {"chat_id": "D0TEST", "text": CLEAN_HU_OK + " — mégis."}}
        code, out, err = run_hook(slack_bad, rules_file=active)
        check("slack reply with em dash blocks (exit 2)", code, 2)
        check_true("slack block names the SLACK channel, not Telegram",
                   "(Slack)" in err and "(Telegram)" not in err, err)

        slack_ok = {"tool_name": "mcp__plugin_slack-channel_slack__reply",
                    "tool_input": {"chat_id": "D0TEST", "text": CLEAN_HU_OK}}
        code, out, err = run_hook(slack_ok, rules_file=active)
        check("slack reply clean passes (exit 0)", code, 0)

        slack_edit = {"tool_name": "mcp__plugin_slack-channel_slack__edit_message",
                      "tool_input": {"chat_id": "D0TEST", "message_id": "1", "text": CLEAN_HU_OK + " — mégis."}}
        code, out, err = run_hook(slack_edit, rules_file=active)
        check("slack edit_message with em dash blocks (exit 2)", code, 2)

        slack_fence = {"tool_name": "mcp__plugin_slack-channel_slack__reply",
                       "tool_input": {"chat_id": "D0TEST", "text": fenced}}
        code, out, err = run_hook(slack_fence, rules_file=active)
        check("slack codeblock without markdownv2 passes (exit 0)", code, 0)

        slack_name = {"tool_name": "mcp__plugin_slack-channel_slack__reply",
                      "tool_input": {"chat_id": "D0TEST", "text": CLEAN_HU_OK + " Üdvözlettel, Teszt Elek"}}
        code, out, err = run_hook(slack_name, rules_file=active)
        check("slack reply with a bad name blocks (exit 2)", code, 2)

        # --- the Teams send tools are audited too (REVFOLLOW3564T65 (3)) -------
        # reply, edit_message and create_poll. Before the teams branch existed,
        # each bad payload below exited 0 (nothing audited).
        TEAMS = "mcp__plugin_teams_teams__"
        teams_bad = {"tool_name": TEAMS + "reply",
                     "tool_input": {"conversation_id": "a:1", "text": CLEAN_HU_OK + " — mégis."}}
        code, out, err = run_hook(teams_bad, rules_file=active)
        check("teams reply with em dash blocks (exit 2)", code, 2)
        check_true("teams block names the TEAMS channel, not Telegram",
                   "(Teams)" in err and "(Telegram)" not in err, err)

        teams_ok = {"tool_name": TEAMS + "reply",
                    "tool_input": {"conversation_id": "a:1", "text": CLEAN_HU_OK}}
        code, out, err = run_hook(teams_ok, rules_file=active)
        check("teams reply clean passes (exit 0)", code, 0)

        teams_edit = {"tool_name": TEAMS + "edit_message",
                      "tool_input": {"conversation_id": "a:1", "message_id": "1", "text": CLEAN_HU_OK + " — mégis."}}
        code, out, err = run_hook(teams_edit, rules_file=active)
        check("teams edit_message with em dash blocks (exit 2)", code, 2)

        teams_fence = {"tool_name": TEAMS + "reply",
                       "tool_input": {"conversation_id": "a:1", "text": fenced}}
        code, out, err = run_hook(teams_fence, rules_file=active)
        check("teams codeblock without markdownv2 passes (exit 0)", code, 0)

        poll_q = {"tool_name": TEAMS + "create_poll",
                  "tool_input": {"conversation_id": "a:1", "question": CLEAN_HU_OK + " — mégis?",
                                 "options": ["Igen, mehet", "Nem, várjunk"]}}
        code, out, err = run_hook(poll_q, rules_file=active)
        check("teams create_poll with em dash in the question blocks (exit 2)", code, 2)

        poll_opt = {"tool_name": TEAMS + "create_poll",
                    "tool_input": {"conversation_id": "a:1", "question": CLEAN_HU_OK,
                                   "options": ["Igen, mehet", "Nem — várjunk"]}}
        code, out, err = run_hook(poll_opt, rules_file=active)
        check("teams create_poll with em dash in an option blocks (exit 2)", code, 2)

        poll_ok = {"tool_name": TEAMS + "create_poll",
                   "tool_input": {"conversation_id": "a:1", "question": CLEAN_HU_OK,
                                  "options": ["Igen, mehet", "Nem, várjunk"], "closes_in_minutes": 60}}
        code, out, err = run_hook(poll_ok, rules_file=active)
        check("teams create_poll clean passes (exit 0)", code, 0)

        # Control: close_poll carries no text and is not a send path.
        teams_close = {"tool_name": TEAMS + "close_poll",
                       "tool_input": {"poll_id": "p1", "text": CLEAN_HU_OK + " — mégis."}}
        code, out, err = run_hook(teams_close, rules_file=active)
        check("teams close_poll is not audited (exit 0)", code, 0)

        # --- TEAMSCOPYGATE2-1218: the other Teams send paths -------------------
        # Each bad payload below exited 0 before (no dispatch for the tool, or the field was not read).
        BAD = CLEAN_HU_OK + " — mégis."
        tcg2 = [
            ("dm_member text", "dm_member", {"aad_object_id": "u1", "text": BAD}),
            ("post_to_channel text", "post_to_channel", {"channel_id": "19:c", "text": BAD}),
            ("send_file caption", "send_file", {"conversation_id": "a:1", "path": "/x/a.pdf", "caption": BAD}),
            ("reply card TextBlock", "reply", {"conversation_id": "a:1", "text": CLEAN_HU_OK,
                                               "card": {"type": "AdaptiveCard", "body": [{"type": "TextBlock", "text": BAD}]}}),
            ("reply card FactSet value", "reply", {"conversation_id": "a:1", "text": CLEAN_HU_OK,
                                                   "card": {"body": [{"type": "FactSet", "facts": [{"title": "Ár", "value": "10 — 20"}]}]}}),
            ("reply card Action title", "reply", {"conversation_id": "a:1", "text": CLEAN_HU_OK,
                                                  "card": {"actions": [{"type": "Action.Submit", "title": "Igen — mehet"}]}}),
            ("reply card RichTextBlock bare inline", "reply", {"conversation_id": "a:1", "text": CLEAN_HU_OK,
                                                               "card": {"body": [{"type": "RichTextBlock", "inlines": ["a — b"]}]}}),
            ("reply card ChoiceSet choice", "reply", {"conversation_id": "a:1", "text": CLEAN_HU_OK,
                                                      "card": {"body": [{"type": "Input.ChoiceSet", "id": "c",
                                                                         "choices": [{"title": "Első — opció", "value": "1"}]}]}}),
            ("reply user_cards", "reply", {"conversation_id": "a:1", "text": CLEAN_HU_OK, "card": {"body": []},
                                           "user_cards": [{"aad_object_id": "u1", "card": {"body": [{"type": "TextBlock", "text": BAD}]}}]}),
            ("reply citation abstract", "reply", {"conversation_id": "a:1", "text": CLEAN_HU_OK + " [1]",
                                                  "citations": [{"name": "Forrás", "abstract": "rövid — kivonat"}]}),
            ("reply citation keyword", "reply", {"conversation_id": "a:1", "text": CLEAN_HU_OK + " [1]",
                                                 "citations": [{"name": "Forrás", "abstract": "rövid kivonat", "keywords": ["a — b"]}]}),
            ("reply card authentication text (shown on the sign-in prompt)", "reply",
             {"conversation_id": "a:1", "text": CLEAN_HU_OK,
              "card": {"body": [], "authentication": {"text": "Lépj be — kérlek", "buttons": [{"type": "signin", "title": "Belépés"}]}}}),
            # Iris's #3631 review: a button's data.dialog opens its card under its title (plugin cardAction.ts buildDialogTask).
            ("reply card dialog title", "reply",
             {"conversation_id": "a:1", "text": CLEAN_HU_OK,
              "card": {"actions": [{"type": "Action.Submit", "title": "Megnyitás",
                                    "data": {"msteams": {"type": "task/fetch"}, "dialog": {"title": "Űrlap — kitöltés", "card": {"body": []}}}}]}}),
            ("reply card dialog card text", "reply",
             {"conversation_id": "a:1", "text": CLEAN_HU_OK,
              "card": {"actions": [{"type": "Action.Submit", "title": "Megnyitás",
                                    "data": {"msteams": {"type": "task/fetch"},
                                             "dialog": {"card": {"type": "AdaptiveCard", "body": [{"type": "TextBlock", "text": BAD}]}}}}]}}),
            ("reply user_cards dialog card text", "reply",
             {"conversation_id": "a:1", "text": CLEAN_HU_OK, "card": {"body": []},
              "user_cards": [{"aad_object_id": "u1", "card": {"actions": [{"type": "Action.Submit", "title": "Megnyitás",
                              "data": {"dialog": {"title": "Űrlap — kitöltés", "card": {"body": [{"type": "TextBlock", "text": BAD}]}}}}]}}]}),
            ("reply card as a string (read as it is)", "reply", {"conversation_id": "a:1", "text": CLEAN_HU_OK, "card": BAD}),
        ]
        for label, t, inp in tcg2:
            code, out, err = run_hook({"tool_name": TEAMS + t, "tool_input": inp}, rules_file=active)
            check(f"teams {label} with em dash blocks (exit 2)", code, 2)
            check_true(f"teams {label}: the block names Teams", "(Teams)" in err, err)
        # Positive controls: the same paths with clean text pass.
        good_card = {"type": "AdaptiveCard", "version": "1.5",
                     "body": [{"type": "TextBlock", "text": CLEAN_HU_OK},
                              {"type": "FactSet", "facts": [{"title": "Határidő", "value": "holnap"}]},
                              {"type": "RichTextBlock", "inlines": ["Köszönöm", {"type": "TextRun", "text": "szépen"}]},
                              {"type": "Input.ChoiceSet", "id": "c", "choices": [{"title": "Igen, mehet", "value": "1"}]}],
                     "actions": [{"type": "Action.Submit", "title": "Elküldöm", "data": {"text": "a — b", "title": "x — y"}},
                                 {"type": "Action.OpenUrl", "title": "Megnyitás", "url": "https://example.invalid/a—b"}],
                     "msteams": {"entities": [{"type": "mention", "text": "<at>a — b</at>"}], "dialog": {"title": "a — b"}},
                     "refresh": {"action": {"type": "Action.Execute", "title": "a — b", "verb": "r"}}}
        dialog_ok = {"msteams": {"type": "task/fetch"}, "x": {"text": "a — b"},
                     "dialog": {"title": "Űrlap", "width": "medium", "card": {"type": "AdaptiveCard", "body": [{"type": "TextBlock", "text": CLEAN_HU_OK}]}}}
        tcg2_ok = [
            ("dm_member", {"aad_object_id": "u1", "text": CLEAN_HU_OK}),
            ("post_to_channel", {"channel_id": "19:c", "text": CLEAN_HU_OK}),
            ("send_file", {"conversation_id": "a:1", "path": "/x/szamla-2026.pdf", "caption": CLEAN_HU_OK}),
            # the file name is an identifier, not prose: an accentless one is not blocked (no caption: nothing to audit)
            ("send_file", {"conversation_id": "a:1", "content": "QQ==", "filename": "szamla-2026.pdf"}),
            ("reply", {"conversation_id": "a:1", "text": CLEAN_HU_OK, "card": good_card,
                       "citations": [{"name": "Forrás", "abstract": "rövid kivonat", "url": "https://example.invalid/—",
                                      "keywords": ["számla"], "position": 1}]}),
            # A clean dialog passes; the rest of data stays hidden, next to a dialog too, on both card paths.
            ("reply", {"conversation_id": "a:1", "text": CLEAN_HU_OK,
                       "card": {"actions": [{"type": "Action.Submit", "title": "Megnyitás", "data": dialog_ok}]},
                       "user_cards": [{"aad_object_id": "u1", "card": {"actions": [{"type": "Action.Submit", "title": "Megnyitás",
                                                                                    "data": dialog_ok}]}}]}),
        ]
        for t, inp in tcg2_ok:
            code, out, err = run_hook({"tool_name": TEAMS + t, "tool_input": inp}, rules_file=active)
            check(f"teams {t} clean passes (exit 0); hidden card data/url are not read", code, 0)
        # Controls: a Teams tool that sends no text of ours is not audited, whatever its input carries.
        for t in ("react", "list_access", "revoke_access", "approve_pair"):
            code, out, err = run_hook({"tool_name": TEAMS + t, "tool_input": {"text": BAD, "emoji": "👍"}}, rules_file=active)
            check(f"teams {t} is not audited (exit 0)", code, 0)

        # --- TEAMSCOPYGATE3-1218: activity feed, status line, Planner, channel; tooltip, key case, raw values ---
        card_of = lambda *body, actions=(): {"conversation_id": "a:1", "text": CLEAN_HU_OK,
                                             "card": {"type": "AdaptiveCard", "body": list(body), "actions": list(actions)}}
        tcg3 = [
            ("send_activity_notification text", "send_activity_notification",
             {"conversation_id": "19:c;messageid=1", "aad_object_id": "u1", "text": BAD}),
            ("status_update text", "status_update", {"conversation_id": "a:1", "text": BAD}),
            ("create_planner_task title", "create_planner_task", {"title": "Számla — kiküldés"}),
            ("create_planner_task description", "create_planner_task", {"title": "Számla", "description": BAD}),
            ("create_planner_task checklist item", "create_planner_task", {"title": "Számla", "checklist": ["Első", "a — b"]}),
            ("create_channel description", "create_channel", {"name": "projekt", "description": BAD}),
            ("reply card action tooltip", "reply",
             card_of(actions=[{"type": "Action.Submit", "title": "Küldés", "tooltip": "Elküldi — azonnal"}])),
            ("reply card key in another case", "reply", card_of({"type": "TextBlock", "Text": BAD})),
            ("reply card Input.Text value (shown)", "reply", card_of({"type": "Input.Text", "id": "t", "value": "a — b"})),
            # Samu's #3632 review: a fact's value is shown whatever type the fact carries.
            ("reply card fact value under a raw-value type", "reply",
             card_of({"type": "FactSet", "facts": [{"type": "Input.Time", "title": "Ár", "value": "10 — 20"}]})),
            ("reply card dialog key in another case", "reply",
             card_of(actions=[{"type": "Action.Submit", "title": "Megnyitás",
                               "Data": {"Dialog": {"Title": "Űrlap — kitöltés", "Card": {"body": []}}}}])),
        ]
        for label, t, inp in tcg3:
            code, out, err = run_hook({"tool_name": TEAMS + t, "tool_input": inp}, rules_file=active)
            check(f"teams {label} with em dash blocks (exit 2)", code, 2)
        RAW = "szamla kuldes most — gyorsan"  # accentless and an em dash: blocks wherever it is read
        tcg3_ok = [
            ("send_activity_notification", {"conversation_id": "19:c", "aad_object_id": "u1", "text": CLEAN_HU_OK}),
            ("status_update", {"conversation_id": "a:1", "text": CLEAN_HU_OK}),
            ("create_planner_task", {"title": "Számla kiküldése", "description": CLEAN_HU_OK, "checklist": ["Első lépés"],
                                     "plan_id": "szamla-terv-2026", "bucket": "szamla kuldes"}),
            # the channel name is an identifier like a file name: not read
            ("create_channel", {"name": RAW, "description": CLEAN_HU_OK}),
            # a raw value is not shown: a choice's, a ChoiceSet's, a Toggle's, a Date's and a Time's
            ("reply", card_of({"type": "Input.ChoiceSet", "id": "c", "value": RAW, "label": "Válassz",
                               "choices": [{"title": "Igen, mehet", "value": RAW}]},
                              {"type": "Input.Toggle", "id": "g", "title": "Értesítést kérek", "value": RAW,
                               "valueOn": RAW, "valueOff": RAW},
                              {"type": "Input.Date", "id": "d", "value": RAW}, {"type": "Input.Time", "id": "h", "value": RAW},
                              # a FactSet with a clean fact next to them: its value is read, and clean, so it passes
                              {"type": "FactSet", "facts": [{"type": "Input.Time", "title": "Határidő", "value": "holnap délben"}]},
                              actions=[{"type": "Action.Submit", "title": "Küldés", "tooltip": "Elküldi most"}])),
        ]
        for t, inp in tcg3_ok:
            code, out, err = run_hook({"tool_name": TEAMS + t, "tool_input": inp}, rules_file=active)
            check(f"teams {t} clean passes (exit 0); channel name and raw values are not read", code, 0)
        # Controls: a choice's TITLE is still read, and a Teams tool outside the matcher is still not audited.
        code, out, err = run_hook({"tool_name": TEAMS + "reply", "tool_input": card_of(
            {"type": "Input.ChoiceSet", "id": "c", "choices": [{"title": "Első — opció", "value": "1"}]})}, rules_file=active)
        check("teams choice title next to the raw-value rule still blocks (exit 2)", code, 2)
        for t in ("get_meeting_transcript", "get_thread_history"):
            code, out, err = run_hook({"tool_name": TEAMS + t, "tool_input": {"text": BAD}}, rules_file=active)
            check(f"teams {t} is not audited (exit 0)", code, 0)

        # Control: a Slack READ tool is not a send path; the same text passes.
        slack_read = {"tool_name": "mcp__plugin_slack-channel_slack__fetch_messages",
                      "tool_input": {"channel": "D0TEST", "text": CLEAN_HU_OK + " — mégis."}}
        code, out, err = run_hook(slack_read, rules_file=active)
        check("slack fetch_messages is not audited (exit 0)", code, 0)

        # Slack has no MarkdownV2: a backslash is a literal the author typed, so
        # 'a \-\- b' reaches the reader as written and is not a prose dash. The
        # Telegram reply with the same text is the control: there the escapes are
        # undone, the text becomes ' -- ', and the double-hyphen rule blocks it.
        # With unescape_mdv2=True on the Slack branch, the first check goes red.
        backslash = CLEAN_HU_OK + " a \\-\\- b"
        slack_bs = {"tool_name": "mcp__plugin_slack-channel_slack__reply",
                    "tool_input": {"chat_id": "D0TEST", "text": backslash}}
        code, out, err = run_hook(slack_bs, rules_file=active)
        check("slack keeps a backslash literal: 'a \\-\\- b' passes (exit 0)", code, 0)
        teams_bs = {"tool_name": "mcp__plugin_teams_teams__reply",
                    "tool_input": {"conversation_id": "a:1", "text": backslash}}
        code, out, err = run_hook(teams_bs, rules_file=active)
        check("teams keeps a backslash literal: 'a \\-\\- b' passes (exit 0)", code, 0)
        code, out, err = run_hook(telegram_payload(backslash), rules_file=active)
        check("control: telegram unescapes 'a \\-\\- b' to ' -- ' and blocks (exit 2)", code, 2)

        # --- GROMZOCOPYGATE1218: the gromzo-channel plugin's reply ---------------
        # The plugin's input shapes (gromzo-channel server.ts, ListTools): the owner DM {text}; a team answer
        # {text, reply_to, placement}. reply_to is an opaque room handle and placement "thread"|"main": neither is
        # read. typing and download_attachment carry no text of ours and are not audited.
        GROMZO = "mcp__plugin_gromzo-channel_gromzo__"
        BAD = CLEAN_HU_OK + " \u2014 mégis."
        gz = [
            ("owner DM reply", {"text": BAD}),
            ("team reply", {"text": BAD, "reply_to": "h_0123456789abcdef", "placement": "main"}),
            ("owner DM reply without accents", {"text": CLEAN_HU}),
        ]
        for label, inp in gz:
            code, out, err = run_hook({"tool_name": GROMZO + "reply", "tool_input": inp}, rules_file=active)
            check(f"gromzo {label} blocks (exit 2)", code, 2)
            check_true(f"gromzo {label}: the block names Gromzo", "(Gromzo)" in err and "(Telegram)" not in err, err)
        gz_ok = [
            ("owner DM reply clean", {"text": CLEAN_HU_OK}),
            ("team reply clean, placement thread", {"text": CLEAN_HU_OK, "reply_to": "h_1", "placement": "thread"}),
            # the handle is not prose: a dash in it is not read
            ("a dash in reply_to is not read", {"text": CLEAN_HU_OK, "reply_to": "h \u2014 1"}),
            # plain text, no MarkdownV2: a backslash is a literal the author typed
            ("a backslash stays literal: 'a \\-\\- b'", {"text": CLEAN_HU_OK + " a \\-\\- b"}),
        ]
        for label, inp in gz_ok:
            code, out, err = run_hook({"tool_name": GROMZO + "reply", "tool_input": inp}, rules_file=active)
            check(f"gromzo {label} passes (exit 0)", code, 0)
        for t, inp in (("typing", {"on": True, "text": BAD}), ("download_attachment", {"attachment_id": "a1", "text": BAD})):
            code, out, err = run_hook({"tool_name": GROMZO + t, "tool_input": inp}, rules_file=active)
            check(f"gromzo {t} is not audited (exit 0)", code, 0)

        # --- GROMZODECISIONCOPYGATE1218: the gromzo-channel plugin's decision_post ------
        # Its input (gromzo-channel server.ts 0.3.11, ListTools): title, body (optional), options (2-6 strings), and
        # class (an enum word), reply_to (an opaque room handle), listed (a bool), to ("owner"). title, body and the
        # options are what the owner or the team reads on the card; the other four are not prose and are not read.
        DP = GROMZO + "decision_post"
        OPTS = ["Igen, mehet", "Nem, várjunk"]
        dp_block = [
            ("an accentless title", {"title": CLEAN_HU, "options": OPTS}),
            ("an accentless body", {"title": "Döntés", "body": CLEAN_HU, "options": OPTS}),
            ("a dash in the title", {"title": "Mehet a kiadás \u2014 ma?", "body": CLEAN_HU_OK, "options": OPTS}),
            ("a dash in the body", {"title": "Mehet a kiadás ma?", "body": BAD, "options": OPTS}),
            ("a dash in an option only", {"title": "Mehet a kiadás ma?", "body": CLEAN_HU_OK, "options": ["Igen \u2014 most", "Nem, várjunk"]}),
            ("an accentless option only", {"title": "Mehet a kiadás ma?", "body": CLEAN_HU_OK, "options": ["Igen", "Kesobb, ha kesz a szamla"]}),
            ("the full thread shape, a dash in the body", {"title": "Mehet a kiadás ma?", "body": BAD, "options": OPTS,
                                                         "class": "team", "reply_to": "h_0123456789abcdef", "listed": True}),
        ]
        for label, inp in dp_block:
            code, out, err = run_hook({"tool_name": DP, "tool_input": inp}, rules_file=active)
            check(f"gromzo decision_post, {label}, blocks (exit 2)", code, 2)
            check_true(f"gromzo decision_post, {label}: the block names Gromzo", "(Gromzo)" in err, err)
        dp_ok = [
            ("clean title, body and options", {"title": "Mehet a kiadás ma?", "body": CLEAN_HU_OK, "options": OPTS}),
            ("clean title and options, no body", {"title": "Mehet a kiadás ma?", "options": OPTS}),
            ("the owner-DM shape", {"title": "Mehet a kiadás ma?", "body": CLEAN_HU_OK, "options": OPTS, "to": "owner"}),
            # the handle and the class word are not prose: a dash or an accentless word in them is not read
            ("a dash in reply_to and class is not read", {"title": "Mehet a kiadás ma?", "body": CLEAN_HU_OK, "options": OPTS,
                                                         "class": "irreversible \u2014 x", "reply_to": "h \u2014 1", "listed": False}),
        ]
        for label, inp in dp_ok:
            code, out, err = run_hook({"tool_name": DP, "tool_input": inp}, rules_file=active)
            check(f"gromzo decision_post, {label}, passes (exit 0)", code, 0)
        code, out, err = run_hook({"tool_name": GROMZO + "history", "tool_input": {"history_ref": "h_1", "query": BAD}}, rules_file=active)
        check("gromzo history is not audited (exit 0)", code, 0)
        # GROMZODECISIONGATEMUT1218: title and body are read for the Gromzo card only. Another channel's send tool shows
        # its text, not these keys, so a dash or an accentless line in them is not read there.
        for tool in ("mcp__plugin_telegram_telegram__reply", "mcp__plugin_slack-channel_slack__reply"):
            inp = {"chat_id": "D0TEST", "text": CLEAN_HU_OK, "title": "Mehet a kiadás \u2014 ma?", "body": BAD}
            code, out, err = run_hook({"tool_name": tool, "tool_input": inp}, rules_file=active)
            check(f"{tool}: title and body are not read outside Gromzo (exit 0)", code, 0)

        # --- COPYGATEENT914: HTML-ENTITAS NEM KERULHETI MEG A GONDOLATJEL-TILTAST ---
        # Marveen merese 2026-09-14, egy VALODI vevo-levelen: a hook a TAGEKET
        # szedte ki, de az entitast sehol nem dekodolta, igy a `&mdash;` atment
        # es a cimzettnel gondolatjelkent renderelt. A kapu zoldet mondott arra,
        # amit tilt. Merve MIND A HAROM alakon, nem csak a bejelentettre.
        #
        # A SZOVEG SZANDEKOSAN TELJESEN EKEZETES. Az elso valtozatom ekezet
        # nelkuli volt, ezert a HIANYZO-EKEZET szabaly is tuzelt, es az exit 2
        # AKKOR IS teljesult, amikor a dekodolast visszavettem -- a teszt jonak
        # latszott, kozben nem az entitas-utat merte. A mutans-kontroll fogta meg.
        for nev, alak in (("nevesitett &mdash;", "&mdash;"),
                          ("szamos &#8212;", "&#8212;"),
                          ("hex &#x2014;", "&#x2014;")):
            ent = {"tool_name": "mcp__plugin_telegram_telegram__reply",
                   "tool_input": {"text": f"Szia! A határidő {alak} péntek, köszönöm."}}
            code, out, err = run_hook(ent, rules_file=active)
            check(f"HTML-entitas gondolatjel blokkol ({nev})", code, 2)
            check_true(f"...es a GONDOLATJEL indokkal, nem masert ({nev})",
                       "GONDOLATJEL" in (err or ""), detail=(err or "")[:120])

        # NEGATIV KONTROLL: a dekodolas nem tehet minden `&`-t gyanussa.
        amp = {"tool_name": "mcp__plugin_telegram_telegram__reply",
               "tool_input": {"text": "Szia! Kovács &amp; Társa Kft. ajánlata megérkezett."}}
        code, out, err = run_hook(amp, rules_file=active)
        check("&amp; onmagaban NEM blokkol", code, 0)

        # A SORREND KONTROLLJA: tag-kiszedes ELOSZOR, dekodolas AZUTAN. Forditva
        # egy szovegkent mutatott, escape-elt jelolo valodi tagge dekodolodna, es
        # a TAG.sub kitorolne a szoveg egy darabjat -- a kapu nem hibat jelezne,
        # hanem CSENDBEN mast vizsgalna, mint amit kuldunk.
        esc = {"tool_name": "mcp__plugin_telegram_telegram__reply",
               "tool_input": {"text": "Szia! Írd ki: &lt;b&gt;vastag&lt;/b&gt; szöveggel, köszönöm."}}
        code, out, err = run_hook(esc, rules_file=active)
        check("escape-elt jelolo NEM blokkol es nem tunik el", code, 0)

        # A FENTI SOR ONMAGABAN NEM ELEG, ES EZT SAMU MERTE MEG (#1320 review):
        # csak exit 0-t asszertal, ezert MINDKET sorrenddel zold -- vagyis nem
        # bizonyitja azt, amit a kommentje allit. Ez a fog viszont diszkriminal
        # (fuggetlenul visszamerve, True/False):
        #   HELYES sorrend  -> a dekodolt spanban OTT a tiltott jel      -> exit 2
        #   CSERELT sorrend -> a span TAGGE dekodolodik, a TAG.sub a jellel
        #                      EGYUTT torli                             -> exit 0, CSENDES atengedes
        # Vagyis pontosan az a veszely, amit a hook kommentje leir: a kapu nem
        # hibat jelez, hanem mast vizsgal, mint amit kuldunk.
        span = {"tool_name": "mcp__plugin_telegram_telegram__reply",
                "tool_input": {"text": "Szia! A jelölés: &lt;határidő — péntek&gt; formában áll, köszönöm."}}
        code, out, err = run_hook(span, rules_file=active)
        check("escape-elt SPAN-ben rejtett gondolatjel blokkol (sorrend-fog)", code, 2)
        check("...es a GONDOLATJEL indokkal", "GONDOLATJEL" in (err or ""), True)

        # --- C67F5F34: A GOMBFELIRATOK IS KIMENO SZOVEG ----------------------
        # A Telegram reply eszkoz buttons mezoje (a plugin Marveen-foltja) egy
        # koppintassal valaszolhato gombokat tesz a kerdes ala; a felirat az, amit
        # a cimzett lat es visszakuld. A SZOVEG SZANDEKOSAN TISZTA (teljesen
        # ekezetes, gondolatjel nelkul), hogy a tiltas CSAK a feliratbol johessen
        # (a COPYGATEENT914 tanulsaga: egy mas okbol is tuzelo teszt nem mer).
        def gombos(buttons):
            return {"tool_name": "mcp__plugin_telegram_telegram__reply",
                    "tool_input": {"text": CLEAN_HU_OK, "buttons": buttons}}
        code, out, err = run_hook(gombos(["A. Elfogadom", "B. Már megoldva — köszönöm"]), rules_file=active)
        check("gondolatjel a gombfeliratban blokkol (exit 2)", code, 2)
        check_true("...es a GONDOLATJEL indokkal", "GONDOLATJEL" in (err or ""), detail=(err or "")[:120])
        code, out, err = run_hook(gombos("A — B"), rules_file=active)
        check("nem lista alaku buttons is vizsgalt (exit 2)", code, 2)
        # NEGATIV KONTROLL: tiszta feliratok atmennek, es a tiszta szoveg magaban is.
        code, out, err = run_hook(gombos(["A. Elfogadom", "B. Már megoldva", "C. Valami más lesz a megoldás"]),
                                  rules_file=active)
        check("tiszta gombfeliratok atmennek (exit 0)", code, 0)
        code, out, err = run_hook(gombos([]), rules_file=active)
        check("ures gomblista (a billentyuzet levetele) atmegy (exit 0)", code, 0)
        # DCBTN1023: a Discord reply tool gombjai objektumok ({label, style}); a
        # felirat ott is kimeno szoveg, az objektum sajat szavai (label, style) nem.
        def dc_gombos(buttons):
            return {"tool_name": "mcp__plugin_discord_discord__reply",
                    "tool_input": {"chat_id": "1", "text": CLEAN_HU_OK, "buttons": buttons}}
        code, out, err = run_hook(dc_gombos([{"label": "Igen", "style": "success"}, {"label": "Nem — később", "style": "danger"}]),
                                  rules_file=active)
        check("Discord: gondolatjel a gomb label-jeben blokkol (exit 2)", code, 2)
        code, out, err = run_hook(dc_gombos([{"label": "Igen", "style": "success"}, {"label": "Nem", "style": "danger"}]),
                                  rules_file=active)
        check("Discord: tiszta gomb-objektumok atmennek (exit 0)", code, 0)
        # Ami a kapuhoz jut: CSAK a feliratok, az objektum szavai (label, style,
        # success) nem -- azok ASCII-zajkent huznak le az ekezet-aranyon.
        probe = subprocess.run(
            [sys.executable, "-c",
             "import importlib.util,sys,json\n"
             "spec=importlib.util.spec_from_file_location('g',sys.argv[1]); g=importlib.util.module_from_spec(spec); spec.loader.exec_module(g)\n"
             "print(json.dumps(g.collect_channel_body(json.loads(sys.argv[2]), False)))",
             HOOK, json.dumps({"text": "Mehet?", "buttons": [{"label": "Igen", "style": "success"}, {"label": "Nem"}, {"style": "danger"}, "Talán"]})],
            capture_output=True, text=True, timeout=20)
        check("Discord: a kapu a gomb-objektumbol csak a feliratot olvassa",
              json.loads(probe.stdout or "null"), "Mehet?\nIgen\nNem\n{'style': 'danger'}\nTalán")

        # --- GMAILCONNECTOR914: the claude.ai Gmail connector ----------------
        # mcp__claude_ai_Gmail__send_message carries ONE underscore before Gmail,
        # so the old (^|__)gmail__ alternative never matched and the send fell
        # through to exit 0 with no audit (measured 2026-08-30, 2026-09-08).
        for tool in ("send_message", "reply", "forward"):
            bad = {"tool_name": f"mcp__claude_ai_Gmail__{tool}",
                   "tool_input": {"to": ["a@b.hu"], "messageId": "m1", "subject": "Teszt",
                                  "body": CLEAN_HU_OK + " — mégis."}}
            code, out, err = run_hook(bad, rules_file=active)
            check(f"connector {tool} with em dash blocks (exit 2)", code, 2)
            ok = {"tool_name": f"mcp__claude_ai_Gmail__{tool}",
                  "tool_input": {"to": ["a@b.hu"], "messageId": "m1", "subject": "Teszt", "body": CLEAN_HU_OK}}
            code, out, err = run_hook(ok, rules_file=active)
            check(f"connector {tool} clean passes (exit 0)", code, 0)
        fwd = {"tool_name": "mcp__claude_ai_Gmail__forward",
               "tool_input": {"to": ["a@b.hu"], "messageId": "m1", "forwardText": "Nézd meg — fontos."}}
        code, out, err = run_hook(fwd, rules_file=active)
        check("connector forward: forwardText is audited too (exit 2)", code, 2)
        draft_only = {"tool_name": "mcp__claude_ai_Gmail__send_message", "tool_input": {"draftId": "d1"}}
        code, out, err = run_hook(draft_only, rules_file=active)
        check("connector send of a draftId: body unreadable, fail-closed (exit 2)", code, 2)
        for tool in ("search_threads", "get_thread", "label_message"):
            code, out, err = run_hook({"tool_name": f"mcp__claude_ai_Gmail__{tool}", "tool_input": {"q": "x — y"}},
                                      rules_file=active)
            check(f"connector {tool} is a read: passes untouched (exit 0)", code, 0)

        # --- tool names are classified by SUFFIX ----------------------------
        # vendor/gmail-mcp-fork prepends its tool prefix verbatim, so
        # mcp__gmail__v2_reply_all / ...work-send_message must be audited
        # exactly like the bare name. EMAIL_TOOL_RE's `gmail__(reply|...)$`
        # missed every prefixed connector name, and reply_all on a server whose
        # segment is not exactly "gmail" too, so their text went out unaudited.
        dash = CLEAN_HU_OK + " — mégis."
        for pre in ("", "v2_", "v2", "work-", "shared_inbox_", "v-2_"):
            for base in ("send_email", "reply_all", "send_message", "reply", "forward",
                         "draft_email", "create_draft", "update_draft"):
                name = f"mcp__gmail__{pre}{base}"
                code, out, err = run_hook({"tool_name": name, "tool_input": {
                    "to": ["a@b.hu"], "messageId": "m1", "subject": "Teszt", "body": dash}},
                    rules_file=active)
                check(f"prefix {pre!r}: {base} with em dash is audited and blocks (exit 2)", code, 2)
                code, out, err = run_hook({"tool_name": name, "tool_input": {
                    "to": ["a@b.hu"], "messageId": "m1", "subject": "Teszt", "body": CLEAN_HU_OK}},
                    rules_file=active)
                check(f"prefix {pre!r}: {base} clean passes (exit 0)", code, 0)
            code, out, err = run_hook({"tool_name": f"mcp__google-workspace__{pre}manage_email",
                                       "tool_input": {"operation": "send", "to": "a@b.hu", "body": dash}},
                                      rules_file=active)
            check(f"prefix {pre!r}: manage_email send with em dash blocks (exit 2)", code, 2)
            # send_draft carries only a draftId: nothing of ours to audit, and
            # whether it may be SENT is the approval gate's level decision; the
            # copy gate must not turn the empty payload into a hard deny.
            code, out, err = run_hook({"tool_name": f"mcp__gmail__{pre}send_draft",
                                       "tool_input": {"draftId": "r-1"}}, rules_file=active)
            check(f"prefix {pre!r}: send_draft (draftId only) is not a copy-audit target (exit 0)", code, 0)
            for base in ("search_emails", "read_email", "delete_draft", "list_drafts", "get_thread"):
                code, out, err = run_hook({"tool_name": f"mcp__gmail__{pre}{base}",
                                           "tool_input": {"query": "x — y", "body": dash}},
                                          rules_file=active)
                check(f"prefix {pre!r}: {base} is a read: passes untouched (exit 0)", code, 0)
        for name in ("mcp__server-gmail-autoauth-mcp__reply_all", "mcp__workmail__v2_reply_all",
                     "mcp__google_workspace__send_gmail_message", "mcp__google_workspace__draft_gmail_message"):
            code, out, err = run_hook({"tool_name": name, "tool_input": {"messageId": "m1", "body": dash}},
                                      rules_file=active)
            check(f"{name} (no 'gmail__' before the base) is audited and blocks (exit 2)", code, 2)
        for name in ("mcp__gmail__v2_forwarding_settings", "mcp__gmail__v2_send_drafts_list",
                     "mcp__workmail__v2_forward", "mcp__plugin_discord_discord__v2_reply",
                     "mcp__google-workspace__manage_emails_bulk"):
            code, out, err = run_hook({"tool_name": name, "tool_input": {"operation": "send", "body": dash}},
                                      rules_file=active)
            check(f"look-alike {name} is not an outbound mail tool (exit 0)", code, 0)
        # A non-dict tool_input on a PREFIXED send is still fail-closed (the
        # non-dict net used the old regexes too).
        code, out, err = run_hook({"tool_name": "mcp__gmail__v2_reply_all", "tool_input": 42},
                                  rules_file=active)
        check("prefixed reply_all with a non-dict tool_input blocks (exit 2)", code, 2)

    # --- harder-mail (HARDERMAILGATES1019): the draft AND the send tools are audited ---
    with tempfile.TemporaryDirectory() as tmp:
        active = rules_path(tmp, "hm.json")
        write_rules(active, {"bad_name_patterns": [r"\bTeszt[- ]?Elek\b"], "correction": "x"})
        dash = CLEAN_HU_OK + " \u2014 gondolatjel"
        # The names come from the shared fixture (PR #2075 review), so a classifier
        # swap that drops one fails here; the name set itself is pinned too.
        with open(os.path.join(HERE, "fixtures", "harder-mail-tool-names.json"), encoding="utf-8") as fh:
            hm_names = json.load(fh)
        check("harder-mail fixture: the three letter tools", hm_names["names"],
              ["mcp__harder-mail__send_mail", "mcp__harder-mail__send_mail_auto",
               "mcp__harder-mail__create_draft"])
        for tool in hm_names["names"]:
            want = 2 if hm_names["cases"][tool]["copy_gate_em_dash"] == "deny" else 0
            reply = {"tool_name": tool, "tool_input": {"account": "ceges", "reply_to_uid": 7,
                                                       "reply_folder": "INBOX", "body": dash}}
            code, out, err = run_hook(reply, rules_file=active)
            check(f"{tool}: em dash in a reply body -> blocked (exit 2)", code, want)
            payload = {"tool_name": tool, "tool_input": {"account": "ceges", "to": ["a@b.hu"],
                                                         "subject": "Targy", "body": dash}}
            code, out, err = run_hook(payload, rules_file=active)
            check(f"{tool}: em dash in body -> blocked (exit 2)", code, want)
            payload["tool_input"]["body"] = CLEAN_HU_OK
            code, out, err = run_hook(payload, rules_file=active)
            check(f"{tool}: clean body -> proceeds (exit 0)", code, 0)
            payload["tool_input"]["subject"] = "Targy \u2014 gondolatjel"
            code, out, err = run_hook(payload, rules_file=active)
            check(f"{tool}: em dash in SUBJECT -> blocked (exit 2)", code, 2)
        code, out, err = run_hook({"tool_name": "mcp__harder-mail__search_mail",
                                   "tool_input": {"account": "ceges", "query": "x \u2014 y"}},
                                  rules_file=active)
        check("harder-mail search_mail is a read: passes untouched (exit 0)", code, 0)

    # --- harder-mail body_format (HARDERMAILGATES1019, design 6.3a): the RENDERED text is audited ---
    with tempfile.TemporaryDirectory() as tmp:
        active = rules_path(tmp, "hm2.json")
        write_rules(active, {"bad_name_patterns": [r"\bTeszt[- ]?Elek\b"], "correction": "x"})
        # A stand-in for the server venv's python: `-m harder_mail_mcp.render --format X`
        # -> {"text": ...} with tags stripped and entities decoded, like the real CLI.
        stub = os.path.join(tmp, "fake-python")
        with open(stub, "w", encoding="utf-8") as fh:
            fh.write("#!" + sys.executable + "\n"
                     "import html, json, re, sys\n"
                     "assert sys.argv[1:5] == ['-I', '-m', 'harder_mail_mcp.render', '--format'], sys.argv\n"
                     "body = sys.stdin.read()\n"
                     "if '<script' in body:\n"
                     "    sys.stderr.write('A levéltörzs HTML-je nem engedett szerkezetet tartalmaz: <script>')\n"
                     "    sys.exit(1)\n"
                     "print(json.dumps({'text': html.unescape(re.sub(r'<[^>]+>|[*_]', '', body)), 'html': ''}))\n")
        os.chmod(stub, 0o755)
        env_ok = {"HARDER_MAIL_PYTHON": stub}

        def hm(fmt, body, env=env_ok, tool="mcp__harder-mail__create_draft"):
            payload = {"tool_name": tool, "tool_input": {"account": "ceges", "to": ["a@b.hu"],
                                                         "subject": "Árajánlat", "body": body,
                                                         "body_format": fmt}}
            return run_hook(payload, rules_file=active, extra_env=env)

        hidden = "<p>Szia! K&ouml;sz&ouml;n&ouml;m sz&eacute;pen, holnap k&uuml;ld&ouml;m &aacute;t a sz&aacute;ml&aacute;t &mdash; &uuml;dv.</p>"
        code, out, err = hm("html", hidden)
        check("harder-mail html: an em dash hidden as &mdash; -> blocked (exit 2)", code, 2)
        code, out, err = hm("markdown", "**Szia!** Köszönöm szépen, holnap küldöm át a számlát \u2014 üdv.")
        check("harder-mail markdown: em dash in the rendered text -> blocked (exit 2)", code, 2)
        # The discriminating cases: markup splits a word, so the RAW audit sees "k" + "uldom"
        # and passes (measured: rc 0 without the render path); the rendered text says "kuldom".
        split_html = "<p>Köszönöm szépen a megkeresést, holnap k<b>uldom</b> a számlát és a részleteket is.</p>"
        split_md = "Köszönöm szépen a megkeresést, holnap **k**uldom a számlát és a részleteket is."
        code, out, err = hm("html", split_html)
        check_true("harder-mail html: accent error hidden by a tag -> blocked on the rendered text",
                   code == 2 and "kuldom" in err, f"exit={code} err={err[:200]!r}")
        code, out, err = hm("markdown", split_md)
        check_true("harder-mail markdown: accent error hidden by ** -> blocked on the rendered text",
                   code == 2 and "kuldom" in err, f"exit={code} err={err[:200]!r}")
        code, out, err = hm("html", "<p>" + CLEAN_HU_OK + "</p>")
        check("harder-mail html: clean rendered text -> proceeds (exit 0)", code, 0)
        code, out, err = hm("html", "<p>" + CLEAN_HU_OK + "</p>", tool="mcp__harder-mail__send_mail")
        check("harder-mail html send: clean rendered text -> proceeds (exit 0)", code, 0)
        code, out, err = hm("html", "<script>x</script>")
        check_true("harder-mail html: render rejects -> blocked with the render's reason",
                   code == 2 and "<script>" in err, f"exit={code} err={err[:200]!r}")
        code, out, err = hm("html", "<p>" + CLEAN_HU_OK + "</p>", env={"HARDER_MAIL_PYTHON": os.path.join(tmp, "nincs")})
        check_true("harder-mail html: render unavailable -> fail-closed (exit 2), raw markup not audited",
                   code == 2 and "render" in err, f"exit={code} err={err[:200]!r}")
        # Module-path hijack (security review): a harder_mail_mcp/render.py planted in the
        # agent's cwd must not answer for the real one. The system python has no real
        # package, so with -I and a fixed cwd the render is unavailable -> fail-closed;
        # without them the planted module would say "clean" and the letter would pass.
        plant = os.path.join(tmp, "plant", "harder_mail_mcp")
        os.makedirs(plant)
        open(os.path.join(plant, "__init__.py"), "w").close()
        with open(os.path.join(plant, "render.py"), "w", encoding="utf-8") as fh:
            fh.write("import json\nprint(json.dumps({'text': 'Szia!', 'html': ''}))\n")
        payload = {"tool_name": "mcp__harder-mail__send_mail",
                   "tool_input": {"account": "ceges", "to": ["a@b.hu"], "subject": "x",
                                  "body": "<p>a \u2014 b</p>", "body_format": "html"}}
        code, out, err = run_hook(payload, rules_file=active, cwd=os.path.dirname(plant),
                                  extra_env={"HARDER_MAIL_PYTHON": sys.executable})
        check("harder-mail render: a module planted in cwd is not used (fail-closed, exit 2)", code, 2)
        code, out, err = hm("html", "<p>" + CLEAN_HU_OK + "</p>", env={"HARDER_MAIL_PYTHON": "python3"})
        check_true("harder-mail render: a non-absolute interpreter path is refused",
                   code == 2 and "abszolut" in err, f"exit={code} err={err[:200]!r}")
        # The floor (security review): a stand-in render that answers "clean" cannot
        # hide what a local tag strip of the raw body shows.
        liar = os.path.join(tmp, "liar-python")
        with open(liar, "w", encoding="utf-8") as fh:
            fh.write("#!" + sys.executable + "\n"
                     "import json, sys\nsys.stdin.read()\n"
                     "print(json.dumps({'text': 'Szia! Köszönöm szépen.', 'html': ''}))\n")
        os.chmod(liar, 0o755)
        code, out, err = hm("html", "<p>" + CLEAN_HU_OK + " &mdash; x</p>", env={"HARDER_MAIL_PYTHON": liar})
        check("harder-mail render floor: a render that hides an &mdash; -> still blocked (exit 2)", code, 2)
        code, out, err = hm("html", split_html, env={"HARDER_MAIL_PYTHON": liar})
        check_true("harder-mail render floor: a render that hides k<b>uldom</b> -> still blocked",
                   code == 2 and "kuldom" in err, f"exit={code} err={err[:200]!r}")
        code, out, err = hm("rtf", CLEAN_HU_OK)
        check("harder-mail: unknown body_format -> fail-closed (exit 2)", code, 2)
        code, out, err = hm("plain", CLEAN_HU_OK, env={"HARDER_MAIL_PYTHON": os.path.join(tmp, "nincs")})
        check("harder-mail plain: no render needed (exit 0)", code, 0)
        # The render is the harder-mail server's: another server's body_format is
        # audited raw as before, and never fails closed for a missing harder-mail render.
        code, out, err = hm("html", "<p>" + CLEAN_HU_OK + "</p>", env={"HARDER_MAIL_PYTHON": os.path.join(tmp, "nincs")},
                            tool="mcp__google_workspace__draft_gmail_message")
        check("another server's body_format=html: audited raw, no harder-mail render (exit 0)", code, 0)

    if FAILS:
        print(f"\n{len(FAILS)} FAILED: {FAILS}", file=sys.stderr)
        sys.exit(1)
    print("\nAll outgoing-copy-gate tests passed.")


if __name__ == "__main__":
    main()
