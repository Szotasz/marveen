#!/usr/bin/env python3
"""UserPromptSubmit hook: PULL the MAIN agent's inter-agent inbox into context.

The main agent's channel session is effectively always busy, so the message
router cannot reliably tmux-inject inter-agent messages into it -- they stall as
'pending' (the ~1h silent-delivery incidents). This hook delivers them the other
way: on each main-agent turn it runs a reserve + acknowledge protocol against
the dashboard endpoint /api/agents/<main>/drain-inbox (protocol 2):
  1. GET            -> the server states {"protocol": 2}; anything else and the
                       hook stops WITHOUT a POST (old server: nothing consumed)
  2. POST reserve   -> {"count": N, "text": "...", "receipt": R}; the server
                       LEASES the messages to this receipt for a short time
  3. print text     -> ALREADY WRAPPED (the trusted/untrusted/channel-inbound
                       security framing is single-sourced in TS -- never
                       duplicated here)
  4. POST ack R     -> only after stdout flushed successfully; the messages are
                       then marked delivered
Delivery is AT-LEAST-ONCE: if the print or the ack fails, or the ack is lost,
the lease expires and the SAME messages (same message ids) are offered again on
a later turn. A message is never dropped for a failed ack; it may repeat.

Main-agent ONLY: agent_id is derived from the session cwd; sub-agents keep the
router's tmux-push path (draining them here too would double-deliver). The
router skips main-agent delivery, so this is the main agent's sole inbound path.
Never blocks the prompt (always exit 0); a drain error just retries next turn.
"""
import sys
import os
import re
import json
import time
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ledger_lib  # noqa: E402
import command_prompt  # noqa: E402

PROTOCOL = 2
TOTAL_BUDGET_SECONDS = 8.0
MIN_REMAINING_SECONDS = 0.05
_RECEIPT_RX = re.compile(r"^[0-9a-f]{64}$")


def _web_port():
    """Dashboard port: WEB_PORT env, then the install .env, default 3420. Never
    hardcode an install-specific value (distribution rule)."""
    v = os.environ.get("WEB_PORT")
    if v and v.strip().isdigit():
        return v.strip()
    try:
        with open(os.path.join(ledger_lib._install_dir(), ".env")) as f:
            for line in f:
                if line.startswith("WEB_PORT="):
                    p = line.split("=", 1)[1].strip()
                    if p.isdigit():
                        return p
    except Exception:
        pass
    return "3420"


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Refuse every redirect: the bearer credential goes to the dashboard URL
    only, never to whatever a 3xx points at (a 3xx becomes an HTTPError)."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _build_opener():
    return urllib.request.build_opener(_NoRedirect())


def _is_int(v):
    return isinstance(v, int) and not isinstance(v, bool)


def _valid_protocol(data):
    return isinstance(data, dict) and _is_int(data.get("protocol")) and data.get("protocol") == PROTOCOL


def _valid_reserve(data):
    """True when a reserve reply satisfies the protocol exactly."""
    if not _valid_protocol(data):
        return False
    count = data.get("count")
    text = data.get("text")
    receipt = data.get("receipt")
    if not _is_int(count) or not 0 <= count <= 10:
        return False
    if not isinstance(text, str):
        return False
    if count > 0:
        return bool(text) and isinstance(receipt, str) and bool(_RECEIPT_RX.match(receipt))
    return text == "" and receipt is None


def _request(opener, url, headers, body, deadline, clock):
    """One HTTP request with the remaining time budget as its timeout. Returns
    the decoded JSON, or None when the request was skipped or failed."""
    remaining = deadline - clock()
    if remaining <= MIN_REMAINING_SECONDS:
        return None
    req = urllib.request.Request(
        url,
        data=body,
        method="POST" if body is not None else "GET",
        headers=headers,
    )
    with opener.open(req, timeout=remaining) as resp:
        raw = resp.read()
    try:
        return json.loads(raw.decode("utf-8"))
    except Exception:
        return None
    # Never logged: the body may carry message text.


def drain(agent_id, token, port, opener, out, clock):
    """Reserve, print, acknowledge. One monotonic budget covers every request.
    Nothing here raises to the caller and nothing is logged; an incomplete run
    simply leaves the lease to expire."""
    try:
        deadline = clock() + TOTAL_BUDGET_SECONDS
        url = "http://127.0.0.1:%s/api/agents/%s/drain-inbox" % (port, agent_id)
        headers = {"Authorization": "Bearer " + token, "Content-Type": "application/json"}

        # 1. Negotiation. No protocol-2 answer: no stdout, no POST.
        hello = _request(opener, url, headers, None, deadline, clock)
        if not _valid_protocol(hello):
            return

        # 2. Reserve.
        reserve_body = json.dumps({"protocol": PROTOCOL, "action": "reserve"}, separators=(",", ":")).encode("utf-8")
        batch = _request(opener, url, headers, reserve_body, deadline, clock)
        if not _valid_reserve(batch) or batch["count"] == 0:
            return

        # 3. Print. Deliberately NOT in a finally: a failed print must not ack.
        out.write(batch["text"])
        out.write("\n")
        out.flush()

        # 4. Acknowledge, only after a successful flush.
        _request(opener, url, headers, json.dumps(
            {"protocol": PROTOCOL, "action": "ack", "receipt": batch["receipt"]},
            separators=(",", ":")).encode("utf-8"),
            deadline, clock)
    except Exception:
        pass  # never block the prompt on a drain error -- the next turn retries


def main():
    try:
        payload = json.load(sys.stdin)
    except Exception:
        sys.exit(0)

    agent_id = ledger_lib.agent_id_from_payload(payload)
    if agent_id != ledger_lib.main_agent_id():
        sys.exit(0)  # sub-agents are delivered by the router push path
    if command_prompt.command_block(payload.get("prompt") or "") is not None:
        sys.exit(0)  # the command hook may block this prompt: do not drain into it

    try:
        token_path = os.path.join(ledger_lib._install_dir(), "store", ".dashboard-token")
        with open(token_path) as f:
            token = f.read().strip()
        if not token:
            sys.exit(0)
        port = _web_port()
        opener = _build_opener()
        drain(agent_id, token, port, opener, sys.stdout, time.monotonic)
    except Exception:
        pass  # never block the prompt on a drain error -- the next turn retries

    sys.exit(0)


if __name__ == "__main__":
    main()
