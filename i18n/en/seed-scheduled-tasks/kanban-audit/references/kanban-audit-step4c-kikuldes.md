# Kanban audit: 4c. send-out detector (references)

4c. **SEND-OUT DETECTOR FOR FRESH CARDS (since 2026-08-24, AUDITKIKULD823: this was MISSING until now,
   and a customer report sat for 4.5 hours because of it).** None of the three nets above (done archiving, stuck
   `in_progress`, `waiting` older than 30 days) catches a card that was created TODAY, sits in
   `planned`, has a NAMED fleet assignee, and was NEVER sent to them. The triggering case:
   the 01ABD89F connectors report was created at 15:12 as `planned/samu`, zero messages
   went out about it until 19:4x, and the OWNER asked about it on Telegram; we did not notice it ourselves.
   The detector (fresh window: `created_at >= LAST`; for the positive control, with `KIKULD_TELJES=1`, the
   whole open set):
   ```bash
KIKULD_TELJES="${KIKULD_TELJES:-0}" python3 -I - <<'PY'
import datetime, json, os, re, subprocess
API = ["bash", "{{INSTALL_DIR}}/scripts/marveen-api.sh"]
def api(*args):
    r = subprocess.run(API + list(args), capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise SystemExit(f"ERROR: {' '.join(args)} -> rc={r.returncode} {r.stderr.strip()[:200]}")
    return json.loads(r.stdout)
MAIN = "{{MAIN_AGENT_ID}}"
FULL = os.environ.get("KIKULD_TELJES") == "1"  # positive control: the whole open set, no LAST filter
try:
    LAST = int(json.load(open("{{INSTALL_DIR}}/store/kanban-audit-state.json")).get("last_audit_at") or 0)
except Exception:
    LAST = 0
# ALLOWLIST, not "NOT IN": the sub-agents of this install, lower case (the main agent is not in agents-list)
subs = {a["name"].lower(): a["name"] for a in api("agents-list") if a.get("name") and a["name"].lower() != MAIN.lower()}
cards = [c for c in api("kanban-list", "--json")
         if not c.get("archived_at") and c.get("status") in ("planned", "waiting")
         and (FULL or int(c["created_at"]) >= LAST)
         and (c.get("assignee") or "").strip().lower() in subs]
CONV = {}  # agent -> {"msgs": [...], "end": bool}: one paged conversation per agent, reused across cards
def conversation(agent, oldest_needed):
    st = CONV.setdefault(agent, {"msgs": [], "end": False})
    # page back with --before until the oldest message is older than the card, or a page comes back empty
    while not st["end"] and (not st["msgs"] or min(int(m["created_at"]) for m in st["msgs"]) >= oldest_needed):
        args = ["messages-list", agent, "--limit", "200"]
        if st["msgs"]:
            args += ["--before", str(min(int(m["id"]) for m in st["msgs"]))]
        page = api(*args)
        if not page:
            st["end"] = True
        st["msgs"].extend(page)
    return st["msgs"]
def needles(cid):
    # the card id anywhere in the text (case-insensitive, like the old SQL LIKE); a PR card (PR<number>)
    # is called #<number> in conversation, so that form counts too. cid[2:] cuts the PR prefix; without
    # the PR[0-9] test a fragment of a non-PR id would match by chance.
    out = [cid.lower()]
    if re.match(r"PR[0-9]", cid):
        out.append("#" + cid[2:].lower())
    return out
def traced(card):
    ns, since = needles(card["id"]), int(card["created_at"])
    for who in {subs[card["assignee"].strip().lower()], MAIN}:
        for m in conversation(who, since):
            if m.get("from_agent") == "heartbeat" or int(m["created_at"]) < since:
                continue  # the heartbeat digest reads ids back to me: not a delivery
            text = (m.get("content") or "").lower()
            if any(n in text for n in ns):
                return True
    return False
hits = [c for c in sorted(cards, key=lambda c: int(c["created_at"])) if not traced(c)]
per = {s: (sum(1 for c in cards if c["status"] == s), sum(1 for c in hits if c["status"] == s)) for s in ("planned", "waiting")}
print(f"Send-out detector ({'full open set' if FULL else 'fresh window'}): examined={len(cards)}, hits={len(hits)}"
      + ("" if cards else " (examined=0: the window is empty, the positive control decides whether the instrument measured)")
      + ("" if LAST or FULL else " (first run: no LAST, the fresh window is the whole set)"))
print("  by status: " + ", ".join(f"{s} {h}/{n}" for s, (n, h) in per.items()))
for c in hits:
    print(" ", c["id"], "|", c["status"], "|", c["assignee"], "|",
          datetime.datetime.fromtimestamp(int(c["created_at"])).strftime("%Y-%m-%d %H:%M"), "|", (c.get("title") or "")[:60])
PY
   ```
   **The limit of the search, say it in the report when it matters:** it looks for the trace in the
   conversation of the assignee AND of the main agent (what they sent or received). Messages between two
   OTHER agents (e.g. one sub-agent writing to another about the card) are not visible to it. It errs
   toward the false positive (it reports a card as not sent out), which is the safe direction: before you
   send, check the hit quickly against the card's comments (`kanban-comments <id>`).

   **THE `NOT IN` FILTER IS NOT ENOUGH, AN ALLOWLIST IS NEEDED, AND MY OWN TEXT ALREADY SAID SO, YET THE QUERY
   DID NOT FOLLOW IT (2026-08-26 08:00, measured).** The paragraph below has said since 2026-08-10 that for an EXTERNAL
   author zero inter-agent messages is the EXPECTED state (they get a PR comment or an email). The query, however,
   had an exclusion list of the form `NOT IN ('', '<main-agent>', '<owner>')`, so every external name SLIPPED THROUGH it. The 08:00 full-set
   run reported FIVE `waiting` items as not sent out, and ALL FIVE belonged to external people
   (zollak, stivi1g-gif, tekt, szuszupaks, zsuzsa). Zero real findings, five rows of noise: exactly the kind
   next to which a real finding would get lost.
   Report: examined=N,hits=K,0→notmeasured.
   **THE BROADER LESSON: a written rule next to which the QUERY stays the old one is worth as much as an
   unwritten rule.** The text and the code must be fixed AT THE SAME TIME, otherwise the skill contradicts itself.
   If there is a hit, the card did not get done by itself: send it to its assignee, and add a
   comment to the card saying the send-out was made up for by the audit (`kanban-comment <id> {{MAIN_AGENT_ID}} <file> --automated`).
   **ZERO HITS ALONE IS NOT PROOF: RUN A POSITIVE CONTROL (2026-08-23 20:2x, measured).**
   The fresh window is typically empty, and the empty set looks exactly like a query that never fires.
   So also run the detector once on the FULL open set (with `KIKULD_TELJES=1`, without the fresh-window filter):
   if it finds nothing there either, the INSTRUMENT is broken, not the world. The detector, run on 2026-08-24
   at 05:5x (on the old SQL path): fresh window 0 hits, full set `planned` 77 + `waiting` 9, so the
   detector fires and the fresh zero is a REAL zero.
   **BUT MATCHING ON THE CARD ID GIVES A FALSE POSITIVE FOR EVERY PR CARD (2026-08-24 16:0x, measured).**
   The detector looks for the card ID in the message content, but PR card
   IDs have the form `PR1059`, and in conversation we NEVER call the PR that, we call it
   `#1059`. Because of this, today's round reported `PR1058` and `PR1059` as not sent out, although
   I had written to the assignee about both in the same hour. The false positive is more expensive than usual here:
   IT HIDES THE REAL FINDING (that day a 30-day-old card that really was not sent out, `9D766E19`),
   because the list fills up with noise, and a person skims a noisy list.
   **FIX: for a PR card, also accept the `#<number>` form.** This lives in the `needles()` function of the
   block above, together with the code: `cid[2:]` cuts off the `PR` prefix, and without the `PR[0-9]` test a
   fragment of a non-PR card ID could also match by accident.

   **BUT MY OWN HEARTBEAT DIGEST ALSO "MENTIONS" THE CARD ID, AND THAT IS A FALSE POSITIVE (2026-08-25, measured).**
   The hourly digest lists card IDs (the `urgent` list AND the 8 most recent `waiting` cards),
   so the ID match finds every such card, and the detector reads it as a send-out.
   THE MEASURED CASE: INSTPWURES825 (urgent, deadline tomorrow) sat unsent for three hours, and its
   message trace was NOT zero but FOUR: all four were my own digest reading the
   card ID back to me. So the trace existed, it just did not lead to the assignee.
   **FIX, one line:** skip the messages from `heartbeat` in the match (the `traced()` function of the block:
   `from_agent == "heartbeat"` -> `continue`). This does NOT contradict the
   "any message" rule below: the digest is not a mention by a person or an agent, but an automated
   read-back TO ME.
   **ITS SCOPE IS NARROW, AND MEASURE THIS TOO, DO NOT ASSUME IT:** in the 2026-08-25 20:00 round the two variants
   (with and without heartbeat) gave the SAME result, because the hit at the time was `planned`, and the digest
   only lists the `urgent` cards and the most recent `waiting` ones. In other words the blindness is TARGETED: it exists exactly for
   the most important cards.

   **TWO MORE GAPS IN THE SAME DETECTOR (2026-08-25, same round):**
   1. **A STATUS CHANGE KNOCKS IT OUT OF THE WINDOW.** The detector looks only at `planned` and `waiting` cards. If anyone sets an
      unsent card to `in_progress`, the detector NO LONGER looks for it: exactly the card drops out
      that the board claims someone is working on RIGHT NOW. If the send-out trace is missing,
      the `in_progress` setting itself is the suspicious part.
   2. **THE FRESH WINDOW GIVES ONE CHANCE ONLY.** The `created_at >= LAST` filter is justified by backlog noise
      (on the old `planned` set zero messages is the EXPECTED state), but if a card slips through one round,
      it never becomes visible again. **It needs a less frequent FULL-SET run alongside it** (once a day,
      e.g. in the 08:00 round, `KIKULD_TELJES=1`), and its output must NOT be the bare number: on 2026-08-25 the full set gave
      76 `planned` + 5 `waiting` unsent cards, and a large part of the 76 is legitimate backlog. The finding is the
      FRESH card WITH A NAMED ASSIGNEE, not the count.

   **THE CONDITION DELIBERATELY ACCEPTS ANY message that mentions the card ID, not only the
   marveen -> assignee direction.** If the assignee raised it THEMSELVES (their own card, feedback), then they know
   about it, and the purpose of the send-out is met. Do not "fix" it into outgoing-only filtering: then a card
   the assignee created themselves would raise a false alarm in every round.
   **BUT DO NOT REPORT THE 117 AS A FINDING: BROKEN DOWN, IT SAYS SOMETHING ELSE (same measurement).** `planned` 110/244,
   `waiting` 7/98. The old `planned` set is BACKLOG: there zero messages is the EXPECTED state, not an omission.
   That is why the query filters on the fresh window: the finding is the NEW card with a named assignee, not the backlog.
