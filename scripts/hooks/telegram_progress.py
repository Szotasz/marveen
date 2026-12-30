#!/usr/bin/env python3
"""
UserPromptSubmit hook — Telegram "processing" indicator.

When an inbound Telegram channel message is delivered to the agent, this:
  1) reacts with ✍️ on the user's message (a persistent "received" marker), and
  2) posts a "✍️ Dolgozom rajta…" placeholder message,
then records the placeholder id so the Stop hook can delete it when the turn
ends. This is the honest alternative to a "typing…" action (which only lasts
~5s and lies, since the model is thinking, not typing).

MUST stay silent on stdout — stdout from UserPromptSubmit is injected into the
model prompt. All diagnostics go to a debug log file under the state dir.

Token/state dir resolution mirrors the telegram plugin: honor TELEGRAM_STATE_DIR
(set per-agent), else default to ~/.claude/channels/telegram. This keeps the
hook correct even if installed globally across agents with different bots.
"""
import sys, os, json, re, urllib.request

PLACEHOLDER = "✍️ Dolgozom rajta…"   # ✍️ Dolgozom rajta…
REACTION = "✍️"                            # ✍️

# A Telegram group or supergroup chat_id is negative: ledger_lib.GROUP_CHAT_SQL's rule (a test pins them together).
GROUP_CHAT_RX = re.compile(r"-[0-9]+")


def is_group(chat_id):
    return bool(GROUP_CHAT_RX.fullmatch(str(chat_id)))


def state_dir():
    # #915: env override, then the install-scoped dir once it holds the .env,
    # then the legacy shared path (unmigrated installs only).
    d = os.environ.get("TELEGRAM_STATE_DIR")
    if d:
        return d
    _root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    _inst = os.path.join(_root, ".claude", "channels", "telegram")
    if os.path.isfile(os.path.join(_inst, ".env")):
        return _inst
    return os.path.expanduser("~/.claude/channels/telegram")


def log(sd, msg):
    try:
        os.makedirs(os.path.join(sd, "progress"), exist_ok=True)
        with open(os.path.join(sd, "progress", "debug.log"), "a", encoding="utf-8") as f:
            f.write(msg + "\n")
    except Exception:
        pass


def token(sd):
    try:
        for line in open(os.path.join(sd, ".env"), encoding="utf-8"):
            line = line.strip()
            if line.startswith("TELEGRAM_BOT_TOKEN="):
                return line.split("=", 1)[1].strip()
    except Exception:
        return None
    return None


def api(tok, method, payload):
    base = os.environ.get("TELEGRAM_API_BASE", "https://api.telegram.org")
    url = f"{base}/bot{tok}/{method}"
    data = json.dumps(payload).encode()
    req = urllib.request.Request(url, data=data,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=8) as r:
        return json.loads(r.read().decode())


def claim(progress_dir, sid, src_mid):
    """Atomic per-inbound-message guard. Returns True if THIS invocation claimed
    the message (proceed), False if another already did (skip). Prevents double
    placeholders if the hook is ever registered at two scopes (global + project)
    that both fire for the same prompt. O_EXCL makes the claim race-safe."""
    if not src_mid:
        return True
    try:
        os.makedirs(progress_dir, exist_ok=True)
        marker = os.path.join(progress_dir, f"seen-{sid}-{src_mid}.marker")
        fd = os.open(marker, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        os.close(fd)
        return True
    except FileExistsError:
        return False
    except Exception:
        return True  # never let the guard block the indicator


def main():
    raw = sys.stdin.read()
    try:
        ev = json.loads(raw)
    except Exception:
        return
    prompt = ev.get("prompt") or ""
    sid = ev.get("session_id") or "default"
    # Stash the transcript path so the standalone watchdog (which gets no hook
    # event) can read the agent's final answer + detect a hung reply tool call
    # for a placeholder that never got cleared. Absent on some CC versions ->
    # the watchdog just falls back to its generic-error behavior.
    transcript_path = ev.get("transcript_path") or ""
    sd = state_dir()

    blocks = re.findall(r'<channel\b[^>]*\bsource="[^"]*telegram[^"]*"[^>]*>', prompt)
    if not blocks:
        return  # not a telegram turn — stay silent
    log(sd, f"[submit] sid={sid} blocks={len(blocks)} state_dir={sd}")

    tok = token(sd)
    if not tok:
        log(sd, "[submit] no token found")
        return

    pending = []
    for b in blocks:
        cid = re.search(r'\bchat_id="([^"]+)"', b)
        mid = re.search(r'\bmessage_id="([^"]+)"', b)
        # A topic message (TELEGRAM_TOPICS_ENABLED): the placeholder goes into
        # the same topic, and the entry remembers it for the fallback senders.
        tid = re.search(r'\bmessage_thread_id="(\d+)"', b)
        if not cid:
            continue
        # An owner reaction (TELEGRAM_REACTIONS_ENABLED; the plugin patch tags it reaction="..."): it is no message
        # to answer, so no placeholder and no pending entry, or the Stop hook would demand a reply to every emoji.
        if re.search(r'\breaction="', b):
            log(sd, "[submit] reaction, no placeholder")
            continue
        chat_id = cid.group(1)
        # A group message owes no reply (telegram-reply-directive.py says so to the agent), so nothing is promised there
        # either: a placeholder nobody answers would only be left behind, and a pending entry would demand a reply.
        if is_group(chat_id):
            log(sd, "[submit] group message, no placeholder")
            continue
        src_mid = mid.group(1) if mid else None
        thread = {"message_thread_id": int(tid.group(1))} if tid else {}
        # Dedup: skip if a sibling invocation already handled this inbound msg.
        if not claim(os.path.join(sd, "progress"), sid, src_mid):
            log(sd, f"[submit] dedup skip src={src_mid}")
            continue
        # Note: no reaction on the user's message — the "Dolgozom rajta…"
        # placeholder already signals receipt, so a reaction would be redundant
        # (per user preference 2026-06-07).
        try:
            resp = api(tok, "sendMessage", {"chat_id": chat_id, "text": PLACEHOLDER, "disable_notification": True, **thread})
            pmid = resp.get("result", {}).get("message_id")
            if pmid:
                entry = {"chat_id": chat_id, "message_id": pmid, "src_mid": src_mid, **thread}
                if transcript_path:
                    entry["transcript_path"] = transcript_path
                pending.append(entry)
        except Exception as e:
            log(sd, f"[submit] placeholder failed: {e}")

    if pending:
        path = os.path.join(sd, "progress", f"{sid}.json")
        old = []
        try:
            old = json.load(open(path))
        except Exception:
            old = []
        try:
            json.dump(old + pending, open(path, "w"))
            log(sd, f"[submit] stored {len(pending)} placeholder(s)")
        except Exception as e:
            log(sd, f"[submit] store failed: {e}")
        drop_handled(sd, tok, sid, path)


def drop_handled(sd, tok, sid, path):
    """The other half of a handshake with marveen-commands.py. Both run as
    parallel UserPromptSubmit hooks on the same prompt; when the command hook
    answers a registry command itself it writes progress/cmd-<sid>-<src>.handled
    BEFORE clearing our stored placeholder. If it cleared before we stored (the
    race that left "Dolgozom rajta…" hanging after a /model -- ELSOKOR922 Phase
    7 A-smoke), its marker is already there now, because we look only AFTER
    storing: either it saw our entry, or we see its marker."""
    try:
        pend = json.load(open(path))
    except Exception:
        return
    keep = []
    for p in pend:
        marker = os.path.join(sd, "progress", f"cmd-{sid}-{p.get('src_mid')}.handled")
        if p.get("src_mid") and os.path.exists(marker):
            try:
                api(tok, "deleteMessage", {"chat_id": p["chat_id"], "message_id": p["message_id"]})
                log(sd, f"[submit] command-handled, placeholder removed src={p.get('src_mid')}")
            except Exception as e:
                log(sd, f"[submit] command-handled delete failed: {type(e).__name__}")
            try:
                os.remove(marker)
            except Exception:
                pass
        else:
            keep.append(p)
    try:
        if keep:
            json.dump(keep, open(path, "w"))
        else:
            os.remove(path)
    except Exception:
        pass


if __name__ == "__main__":
    main()
