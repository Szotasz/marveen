---
name: kanban-audit
description: Kanban board audit every 4 hours. Cleanup (archive done cards older than 7 days) + follow-up on stuck tasks (started, not moved since -> ping the assignee).
---

# Kanban 4-hour audit

## When it runs
- 8:00, 12:00, 16:00, 20:00 (kanban-audit cron 0 8,12,16,20)

## Autonomy level (config-driven, MANDATORY FIRST)

Read it (with python3, because `jq` is NOT installed on an average Linux machine):
```bash
python3 -c "
import json
d=json.load(open('{{INSTALL_DIR}}/store/autonomy-config.json'))
for c in d.get('categories',[]):
    if c.get('key') in ('kanban_archive_done','kanban_stuck_nudge'):
        print(c['key'], c.get('level'))
" 2>/dev/null
```

The levels of the two categories control steps 2 and 4:
- **`kanban_archive_done`** (step 2): level 3 → archive on your own. level 2 → do NOT archive, propose it on Telegram ("X done cards older than 7 days are waiting to be archived, OK to go ahead?") and wait for approval. level 1 → only report the number.
- **`kanban_stuck_nudge`** (step 4): level 3 → ping the assignee on your own, and escalate to the owner ({{OWNER_NAME}}) ONLY after 2 unsuccessful audit rounds (the comment history shows how many times you pinged). level 2 → do not ping on your own, propose it to the owner ({{OWNER_NAME}}) on Telegram. level 1 → only list the stuck tasks.

If the config is missing, unreadable, or the key is not in it (the command above prints nothing) → level 1: only report, do not archive and do not ping. This is the level of `seed-config`; a missing config must not switch on the most permissive behavior.

## Data access: the dashboard API, through the helper (NO `sqlite3`, NO token on the command line)

Do NOT open the database (`store/claudeclaw.db`) directly, neither with the `sqlite3` command nor with the
python `sqlite3` module: the `sqlite3` command is not installed on every machine, and the governance gate
also forbids the agent direct database access. EVERY step's queries and writes (the Pitfalls' ones too) go
through the `bash {{INSTALL_DIR}}/scripts/marveen-api.sh <verb>` helper; the helper resolves the token and
the port itself, the token never goes on the command line. The blocks below run under `python3 -I -` and
call the helper.
The helper's exit code: 0 ok, 1 the server returned an error, 2 bad call, 3 the dashboard did not answer.
The blocks stop at the first non-zero code with an `ERROR: ...` line: the step is then NOT measured, and
the report says `not measured`, not zero.

The verbs this round uses:
- `kanban-list --json`: the cards that are not archived, every field (`created_at`, `updated_at`,
  `last_status_at` in seconds); it has no status filter, the blocks filter themselves;
- `kanban-stuck --planned-days 7 --active-days 3 --json`: the raw answer of the stuck detector
  (`examined`, `stuck[]`, `waiting{examined, overdue[], without_deadline}`);
- `kanban-archive <card-id> --actor {{MAIN_AGENT_ID}}`: archive one card (`--actor` names who archived);
- `kanban-comment <card-id> {{MAIN_AGENT_ID}} <file> --automated`: an automated comment (the text FROM A
  FILE, written there first with the Write tool); because of `--automated` the stuck detector never counts it
  as work;
- `kanban-comments <card-id> --json`: one card's comments as a JSON list, in ascending `created_at` order
  (an unknown card is an error, not an empty list); without `--json` it prints rows for reading (`#id author
  time`, then the whole text), do not `json.loads` that;
- `messages-list <agent> --limit 200 [--before <message-id>]`: the agent's conversation (what it sent OR
  received), newest first, at most 200 per call; `--before` gives the older page;
- `agents-list`: the sub-agents (`name` field); the main agent (`{{MAIN_AGENT_ID}}`) is NOT in it;
- `message {{MAIN_AGENT_ID}} <recipient> <file>`: an inter-agent message (the text FROM A FILE); only the
  `OK id=<n>` output means it went out.

## Procedure

1. **Read the state file**: `store/kanban-audit-state.json` holds the `last_audit_at` Unix timestamp. On the first run it is null -> do not ping anyone, only set the state.

   Use the helper to reach the board (see Data access above), NOT the `sqlite3` CLI and NOT a token call of
   your own (see Pitfalls). No separate preparation (port, token) is needed: the helper takes care of it.

2. **Cleanup**: archive done cards older than 7 days (list them first, then archive them one by one). By
   default the block ONLY lists; it archives only with `ARCHIVAL=1`, and give that only at level 3 (level 2
   and 1: the list and the number go into the proposal or the report):
   ```bash
ARCHIVAL="${ARCHIVAL:-0}" python3 -I - <<'PY'
import json, os, subprocess, time
API = ["bash", "{{INSTALL_DIR}}/scripts/marveen-api.sh"]
def api(*args, parse=True):
    r = subprocess.run(API + list(args), capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise SystemExit(f"ERROR: {' '.join(args)} -> rc={r.returncode} {r.stderr.strip()[:200]}")
    return json.loads(r.stdout) if parse else r.stdout
cut = int(time.time()) - 7*86400
d = [c for c in api("kanban-list", "--json") if c.get('status') == 'done' and not c.get('archived_at')]
o = [c for c in d if (c.get('updated_at') or 0) < cut]
print(f'Cleanup: examined={len(d)}, hits={len(o)}' + ('' if d else ' (could not measure)'))
for c in o:
    print(' ', c['id'])
if os.environ.get("ARCHIVAL") == "1":
    n = 0
    for c in o:
        api("kanban-archive", c['id'], "--actor", "{{MAIN_AGENT_ID}}", parse=False)
        n += 1
    print(f'Archived: {n}/{len(o)}')
PY
   ```
   If an `ERROR:` line comes during archiving, the cards before it are already archived, the failing one and
   the ones after it are not: the report gets the failing card's id and the `ERROR:` line.

3. **Stuck task detection** (started and not moved since, not only `in_progress`; the logic lives in `/api/kanban/stuck`, the `kanban-stuck` verb calls it):
   ```bash
python3 -I - <<'PY'
import json, subprocess, time
API = ["bash", "{{INSTALL_DIR}}/scripts/marveen-api.sh"]
def api(*args):
    r = subprocess.run(API + list(args), capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise SystemExit(f"ERROR: {' '.join(args)} -> rc={r.returncode} {r.stderr.strip()[:200]}")
    return json.loads(r.stdout)
d = api("kanban-stuck", "--planned-days", "7", "--active-days", "3", "--json")
print(f"Stuck: examined={d['examined']}, hits={len(d['stuck'])}" + ('' if d['examined'] else ' (could not measure)'))
now = int(time.time())
for c in sorted(d['stuck'], key=lambda c: -c['last_activity']):
    print(' ', c['id'], '|', (c.get('assignee') or '-'), '|', round((now - c['last_activity']) / 3600.0, 1), 'h |', c['title'])
w = d['waiting']
print(f"Waiting: {w['examined']}, overdue: {len(w['overdue'])}, without deadline: {w['without_deadline']}")
for c in w['overdue']:
    print(' ', c['id'], '|', (c.get('assignee') or '-'), '|', c['overdue_days'], 'days late |', c['title'])
PY
   ```
   Only the assignee's own, non-automated comment counts as a work trace. Write bulk or automated comments with the `--automated` switch: `bash {{INSTALL_DIR}}/scripts/marveen-api.sh kanban-comment <id> {{MAIN_AGENT_ID}} <file> --automated` (the body gets `"automated": true`; write the text into the file with the Write tool first). An automated comment bumps `updated_at` too (see the Pitfalls), the flag only speaks to the stuck detector. `waiting` is not idleness: report the overdue ones to the owner, do not ping them.

4. **Stuck task -> ping**: for every stuck card, send an inter-agent message to the assignee (except to {{MAIN_AGENT_ID}} and to an empty assignee):
   ```
   "Kanban audit: {card_id} ({title}) has been in_progress for {hours_stale}h without movement (since the previous audit). Update the status (done/waiting) or add a comment saying what is blocking it."
   ```
   Write the text of the message with the Write tool into the file `{{INSTALL_DIR}}/api-uzenet.txt`, and send it:
   `bash {{INSTALL_DIR}}/scripts/marveen-api.sh message {{MAIN_AGENT_ID}} <assignee> {{INSTALL_DIR}}/api-uzenet.txt`.
   Only the `OK id=<n>` output means it went out. One file, one send: write, send, and only then the next one.

4b. **WAITING ROUND CHECK** (since 2026-07-27, the full text is in the reference file): `~/.claude/scheduled-tasks/kanban-audit/references/kanban-audit-step4b-waiting.md`.
   **MANDATORY to read when executing step 4**: the query and the decision rules (CROSSER / NEW ENTRY) are there and must not be skipped.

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


5. **Update the state file** (at the END of the run): `store/kanban-audit-state.json` -> `{"last_audit_at": <current Unix timestamp>}`.

6. **Undelegated cards**: every non-archived, NOT `done` card (filter by exclusion, not by listing the statuses) whose assignee is NULL/empty -> log + Telegram only if there are 3+ of them.
   Report: examined=N,hits=K,0→notmeasured.

6a. **Cards with a status no detector covers** (KANBANSTATUSZVAK916, MANDATORY in every round): the other
   detectors filter on the four statuses `planned`, `in_progress`, `waiting`, `done`, but the board allows more
   (according to the CHECK in the `kanban_cards` schema, `testing` is also valid). Such a card does not show up in ANY
   detector (measured case 2026-09-16: `17d07456`, `testing`, since 2026-09-05); for the audit it does not exist.
   ```bash
python3 -I - <<'PY'
import json, subprocess, time
API = ["bash", "{{INSTALL_DIR}}/scripts/marveen-api.sh"]
def api(*args):
    r = subprocess.run(API + list(args), capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise SystemExit(f"ERROR: {' '.join(args)} -> rc={r.returncode} {r.stderr.strip()[:200]}")
    return json.loads(r.stdout)
COVERED = {'planned', 'in_progress', 'waiting', 'done'}
cards = [c for c in api("kanban-list", "--json") if not c.get('archived_at')]
hits = [c for c in cards if c.get('status') not in COVERED]
print(f'Uncovered status: examined={len(cards)}, hits={len(hits)}' + ('' if cards else ' (could not measure)'))
for c in hits:
    age = (time.time() - (c.get('updated_at') or 0)) / 86400
    print(c['id'][:8], '|', c.get('status'), '|', round(age, 1), 'days without movement |', (c.get('title') or '')[:50])
PY
   ```
   **If there is a hit:** it goes into the round's report with ID, status and age, and it also
   goes out on Telegram (point 7), because the stuck and the
   undelegated measurements do not apply to these cards. **If 0:** it appears as 0 in the report too, do not leave it out,
   otherwise it is not visible that the step ran. Extend the `COVERED` set only if
   a detector actually measures the new status, otherwise the extension hides the card again.
   Report: examined=N,hits=K,0→notmeasured.

6b. **PRE-DATED TITLE STAMP detector** (introduced on 2026-08-25, because the error happened for the fourth time):
   the time written into a card title may be ESTIMATED, and in a long session it accumulates a MONOTONICALLY GROWING drift
   (measured case: 17 cards, from +16 minutes to +189 minutes). `updated_at` is authoritative, the time copied into the title is not:
   this is denormalization, and the copy can drift.
   ```bash
python3 -I - <<'PY'
import datetime, json, re, subprocess, time
API = ["bash", "{{INSTALL_DIR}}/scripts/marveen-api.sh"]
def api(*args):
    r = subprocess.run(API + list(args), capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise SystemExit(f"ERROR: {' '.join(args)} -> rc={r.returncode} {r.stderr.strip()[:200]}")
    return json.loads(r.stdout)
# IMPORTANT: the pattern must ALSO match the 'HH:1x' form, otherwise you get a silent zero
pat = re.compile(r'(\d{4}-\d{2}-\d{2})\s+(\d{2}):(\d)[\dxX]')
def drift(c):  # minutes the title claims ahead of updated_at, or None
    if c.get('archived_at') or not c.get('updated_at'):
        return None
    real = datetime.datetime.fromtimestamp(c['updated_at']); m = pat.search(c.get('title') or '')
    if not m or m.group(1) != real.strftime('%Y-%m-%d'):
        return None
    d = (real.replace(hour=int(m.group(2)), minute=int(m.group(3))*10, second=0) - real).total_seconds() / 60
    return (m.group(0)[-5:], real.strftime('%H:%M'), d) if d > 10 else None
# positive control, no card is written: a fixed probe whose title claims 11:2x for an updated_at of 10:00
probe = {'id': 'CONTROL', 'title': '2026-01-15 11:2x control', 'updated_at': int(time.mktime((2026, 1, 15, 10, 0, 0, 0, 0, -1)))}
if not drift(probe):
    raise SystemExit("ERROR: the pattern does not even find the control title, the zero is not measured")
cards = api("kanban-list", "--json")
hits = [(c, drift(c)) for c in cards if drift(c)]
print(f'Title stamp: examined={len(cards)}, hits={len(hits)}, control=ok' + ('' if cards else ' (could not measure)'))
for c, (claim, real, d) in hits:
    print(c['id'], '| title claims', claim, '| actual', real, '| +%d min' % d)
PY
   ```
   **If there is a hit:** the round does NOT fix it, it only reports: the count and the card IDs go into the
   report, fixing the title is manual (the card's assignee or the owner decides about it). Why: on any real
   change of the title the dashboard also sets `updated_at` to the time of the change (and stamps the parent
   chain and the field history too), so "fix the title, do not move `updated_at`" is not possible through the
   API: the fixed title would differ again from the bumped `updated_at` at the moment of the write, and the
   card would wrongly look fresh to the age-based detectors. Do not rewrite the comments either -- the
   history must stay readable.
   **Control, so the zero is not blind:** in every run the block also runs the pattern on a built-in, fixed
   control title (it writes no card); if that is not a hit, it stops with an `ERROR:` line, and the step is
   `not measured`.
   Report: examined=N,hits=K,0→notmeasured.


7. **Only write on Telegram if** (the first two conditions are COUNTED by their own block, do not decide them in your
   head; both measure against the previous `last_audit_at`, so run them BEFORE the state write of step 5):
   - **there are 3+ stuck tasks that COUNT (critical).** Not every stuck card counts. Step 4 never pings the main
     agent ({{MAIN_AGENT_ID}}) about its own stuck card, and such a card typically waits on the owner: if it counted,
     the condition would fire on the same list in every round, and nobody would read the alert. A stuck card goes
     into the count if it is NOT the main agent's, OR it became stuck since the previous audit (new). The main
     agent's old stuck cards go only into the report; the main agent decides about them itself in this same round
     (see the Pitfalls).
     ```bash
python3 -I - <<'PY'
import json, subprocess
API = ["bash", "{{INSTALL_DIR}}/scripts/marveen-api.sh"]
def api(*args):
    r = subprocess.run(API + list(args), capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise SystemExit(f"ERROR: {' '.join(args)} -> rc={r.returncode} {r.stderr.strip()[:200]}")
    return json.loads(r.stdout)
PLANNED_DAYS,ACTIVE_DAYS=7,3  # the same two numbers as in the call (and in step 3)
GRACE=900  # the state is written at the END of the run, the measurement runs earlier: a change in between would never be new
MAIN='{{MAIN_AGENT_ID}}'.strip().lower()
try: last=int(json.load(open('{{INSTALL_DIR}}/store/kanban-audit-state.json')).get('last_audit_at') or 0)
except Exception: last=0
d=api("kanban-stuck", "--planned-days", "7", "--active-days", "3", "--json")
counted=[]; own_old=[]
for c in d['stuck']:
    limit=(ACTIVE_DAYS if c['status'] in ('in_progress','testing') else PLANNED_DAYS)*86400
    new=last>0 and c['last_activity']+limit>=last-GRACE  # it was not stuck yet at the previous audit
    own=(c.get('assignee') or '').strip().lower()==MAIN
    (own_old if own and not new else counted).append(c)
print(f"Stuck alert: examined={d['examined']}, stuck={len(d['stuck'])}, counted={len(counted)}, main agent old={len(own_old)}" + ('' if d['examined'] else ' (could not measure)') + ('' if last else ' (first run: no previous audit, new cannot be measured)'))
for c in own_old:
    print('  report only:', c['id'], '|', c['status'], '|', c['idle_days'], 'days |', c['title'])
print('OWNER ALERT: yes (3+ counted stuck)' if len(counted)>=3 else 'OWNER ALERT: no')
PY
     ```
   - **NEW blocker (waiting > 48h).** "New" is the point, not the 48 hours: `waiting` cards stand for a long time
     (they wait on the owner, on an outside person, on hardware), so the bare "waiting older than 48 hours" condition
     would report the same cards in every round. Only a card that CROSSED the 48 hours since the PREVIOUS audit
     counts; this way every card speaks once, and in the other rounds only the number goes into the report. Measure
     the age from `last_status_at` (how long it has been in this column), not from `updated_at`: a comment bumps
     that one too (see the Pitfalls).
     ```bash
python3 -I - <<'PY'
import json, subprocess, time
API = ["bash", "{{INSTALL_DIR}}/scripts/marveen-api.sh"]
def api(*args):
    r = subprocess.run(API + list(args), capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise SystemExit(f"ERROR: {' '.join(args)} -> rc={r.returncode} {r.stderr.strip()[:200]}")
    return json.loads(r.stdout)
H48=48*3600
GRACE=900  # as above: a crossing between the measurement and the state write must not be lost (rather twice than never)
try: last=int(json.load(open('{{INSTALL_DIR}}/store/kanban-audit-state.json')).get('last_audit_at') or 0)
except Exception: last=0
now=int(time.time())
w=[c for c in api("kanban-list", "--json") if c.get('status')=='waiting' and not c.get('archived_at')]
since=lambda c: c.get('last_status_at') or c.get('updated_at') or 0
old=[c for c in w if now-since(c)>H48]
new=[c for c in old if last>0 and since(c)+H48>=last-GRACE]  # it was still within 48 hours at the previous audit
print(f'Waiting > 48h: examined={len(w)}, over 48h={len(old)}, new={len(new)}' + ('' if w else ' (could not measure)') + ('' if last else ' (first run: no previous audit, new cannot be measured)'))
for c in new:
    print(' ', c['id'], '|', (c.get('assignee') or '-'), '|', round((now-since(c))/3600.0,1), 'h |', c['title'])
print('OWNER ALERT: yes (new blocker)' if new else 'OWNER ALERT: no')
PY
     ```
   - Card with a status no detector covers (6a): at most once a day about the same card, in the other rounds only in the report
   - **A HARD BLOCKER WAITING ON THE OWNER, regardless of status and age.**
     The two thresholds above are narrow, because both look at STATE or AGE, but
     a blocker can be fresh, and it can be `planned` too. 2026-08-11: a
     card saying that a provider's prepaid balance had run out and
     every call returned 429, in `planned` status, had existed for 100 minutes,
     so NEITHER "3+ stuck" NOR "waiting > 48h" caught it.
     Meanwhile it had stopped four threads, and only the owner could resolve it,
     because it was billing.
     The rule: if a card (a) describes a hard stop, (b) its assignee is the
     owner, or according to its description only the owner can do it, and (c) there is no
     sign that anyone told them, then it goes out on Telegram.
     Checking (c): look at whether anyone asked for it to be forwarded in an inter-agent
     message, and skim your own outgoing messages
     (`bash {{INSTALL_DIR}}/scripts/marveen-api.sh messages-list {{MAIN_AGENT_ID}} --limit 200`, for older ones
     `--before <the oldest id of the page>`). If in doubt, rather
     speak up: a blocker said twice is cheaper than a fleet standing still for four hours.
   - Otherwise stay quiet (heartbeat style)

## Pitfalls

The detailed list of pitfalls: `~/.claude/scheduled-tasks/kanban-audit/references/kanban-audit-buktatok.md`.

## Verification
- The state file was updated at the end of the run.
- Inter-agent messages succeeded (`OK id=<n>` in the output).
