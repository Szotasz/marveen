#!/usr/bin/env python3
"""REPLAYTOOL924: the SessionStart replay names the reply tool of the channel the
open question came FROM, not always Telegram.

Measured 2026-09-24: a respawned session was told to answer a Discord DM with
mcp__plugin_telegram_telegram__reply. The ledger records the envelope source
(PROVIDERVAK908); the replay now derives the tool from it, and on an unknown
source falls back to provider-agnostic wording instead of inventing a name.

Run: python3 <thisfile>   Exit 0 = all pass.
"""
import importlib.util
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
HOOKS = os.path.join(os.path.dirname(HERE), "hooks")
sys.path.insert(0, HOOKS)
spec = importlib.util.spec_from_file_location("replay", os.path.join(HOOKS, "ledger-replay.py"))
replay = importlib.util.module_from_spec(spec)
spec.loader.exec_module(replay)

OPEN_Q = ("100", "200", "Köszönöm", "2026-09-24T13:39:11Z", None, None)
TRANSCRIPT = ['  [2026-09-24T13:37:09Z] Gazda: "kerdes"']


def directive(reply_tool):
    out = replay._build_output(TRANSCRIPT, OPEN_Q, "Gazda", reply_tool)
    text = json.dumps(out, ensure_ascii=False)
    start = text.find("NYITOTT")
    return text[start:start + 400]


failed = []


def check(name, ok):
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}")
    if not ok:
        failed.append(name)


d = directive("mcp__plugin_discord_discord__reply")
check("a Discord source names the Discord reply tool", "mcp__plugin_discord_discord__reply" in d)
check("a Discord source does NOT name the Telegram tool", "telegram" not in d.lower())

d = directive("mcp__plugin_telegram_telegram__reply")
check("a Telegram source still names the Telegram tool", "mcp__plugin_telegram_telegram__reply" in d)

d = directive(None)
check("an unknown source names NO tool (no invented name)", "mcp__plugin_" not in d)
check("an unknown source says: the channel it came from", "ahonnan jött" in d)

sig = replay._fit_output.__code__.co_varnames[:replay._fit_output.__code__.co_argcount]
check("_fit_output threads reply_tool through to _build_output", "reply_tool" in sig)


# End-to-end through main(): the helper checks above pass reply_tool by hand, so
# on their own they stay green even if main() never derives it. Write real
# ledger rows (a sourced inbound, no outbound after it = an open question), run
# the hook as the harness does, and read the tool name off its real output.
import subprocess
import tempfile

def replay_output(source, chat_id="4242", then_group=False):
    # A tmp install (<tmp>/scripts linked to the repo's): the hooks' ledger DB is
    # <tmp>/store/claudeclaw.db; no environment variable picks it (ENVRELAXGATE1104).
    with tempfile.TemporaryDirectory() as tmp:
        os.makedirs(os.path.join(tmp, "store"))
        os.symlink(os.path.dirname(HOOKS), os.path.join(tmp, "scripts"))
        tmp_hooks = os.path.join(tmp, "scripts", "hooks")
        REPLAY = os.path.join(tmp_hooks, "ledger-replay.py")
        env = dict(os.environ, MARVEEN_AGENT_ID="replay-e2e", MAIN_AGENT_ID="replay-e2e")
        env.pop("LEDGER_DB_PATH", None)
        seed = (
            "import sys; sys.path.insert(0, sys.argv[1]); import ledger_lib;"
            "src = sys.argv[2] or None;"
            "ledger_lib.log_inbound('replay-e2e', sys.argv[3], '1', 'nyitott kerdes',"
            " '2026-09-25T10:00:00Z', source=src);"
            "sys.argv[4] == '1' and ledger_lib.log_inbound('replay-e2e', '-1001654782309', '2', 'csoport utana',"
            " '2026-09-25T10:01:00Z', source=src)"
        )
        subprocess.run([sys.executable, "-c", seed, tmp_hooks, source or "", chat_id, "1" if then_group else "0"],
                       env=env, check=True, cwd=tmp)
        res = subprocess.run([sys.executable, REPLAY], input=json.dumps({"cwd": tmp}),
                             env=env, cwd=tmp, capture_output=True, text=True, timeout=60)
        return res.returncode, res.stdout


rc, out = replay_output("plugin:discord:discord")
check("main(): the hook exits 0 on a sourced open question", rc == 0)
check("main(): a Discord-sourced open question names the Discord reply tool",
      "mcp__plugin_discord_discord__reply" in out)
check("main(): a Discord-sourced open question does NOT name the Telegram tool",
      "mcp__plugin_telegram_telegram__reply" not in out)

rc, out = replay_output("plugin:telegram:telegram")
check("main(): a Telegram-sourced open question names the Telegram reply tool",
      "mcp__plugin_telegram_telegram__reply" in out)

rc, out = replay_output(None)
check("main(): the open question is replayed at all (control for the checks above)",
      "nyitott kerdes" in out)
check("main(): an unsourced open question names NO tool", "mcp__plugin_" not in out)

# FORCEDREPLY1209: a Telegram GROUP message (negative chat_id) is never the open question: it owes no reply, so the
# replay does not say "answer NOW" for it, and it must not hide an earlier private question (Dani, review 6267891804).
rc, out = replay_output("plugin:telegram:telegram", "-1001654782309")
check("main(): a group message alone: the hook exits 0", rc == 0)
check("main(): a group message alone is no open question, no 'answer NOW'",
      "NYITOTT KÉRDÉS" not in out and "Válaszolj rá" not in out)
check("main(): a group message alone still shows among the recent turns", "nyitott kerdes" in out)
rc, out = replay_output("plugin:telegram:telegram", "4242")
check("main(): private control on the same path keeps 'answer NOW'", "NYITOTT KÉRDÉS" in out and "Válaszolj rá MOST" in out)
rc, out = replay_output("plugin:telegram:telegram", "4242", then_group=True)
check("main(): private then group: the private question is the open one",
      "NYITOTT KÉRDÉS" in out and "chat 4242, message_id 1" in out and "Válaszolj rá MOST" in out)
check("main(): private then group: the group message is not the open one", "chat -1001654782309" not in out)

print()
if failed:
    print(f"{len(failed)} FAILED: {failed}", file=sys.stderr)
    sys.exit(1)
print("All ledger-replay reply-tool tests passed.")
