# Dream Engine: Bucket 0, step 1, reading the 30-day source (references)

1. Sources, 30 days, EVERY agent, through the helper (see "Data access" in SKILL.md; NO `sqlite3`). Size probe FIRST, because the full read can be several hundred thousand characters (measured on a 14-agent fleet: 803 log rows, about 481,000 characters, plus about 336,000 in cold memories), and a cut output looks just as confident as a whole one. The block below runs in three modes, replace the word `probe`: `probe` (size probe, rows and character sum per agent, no raw text), `log <agent> <from> <to>` (the daily logs of one pass; days count backwards, 29 = the 30th day, 0 = today), `cold <agent>` (one agent's cold memories: lessons, errors, decisions, 300 characters per row).
```bash
# Size probe: rows and characters per agent, no raw text yet
python3 -I - probe <<'PY'
import datetime, json, subprocess, sys, time
API = ["bash", "{{INSTALL_DIR}}/scripts/marveen-api.sh"]
def api(*args):
    r = subprocess.run(API + list(args), capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise SystemExit(f"ERROR: {' '.join(args)} -> rc={r.returncode} {r.stderr.strip()[:200]}")
    return json.loads(r.stdout)
today = datetime.date.today()
since = int(time.time()) - 2592000  # 30 days, in seconds
def logs(ag, hi, lo):  # days back, hi >= lo (29 = the 30th day back, 0 = today)
    out = []
    for d in range(hi, lo - 1, -1):
        day = (today - datetime.timedelta(days=d)).isoformat()
        out += [(day, e) for e in api("daily-log-read", ag, "--date", day)]
    return out
def listing(ag, tier):  # every row of a tier: 200 a page (the server's cap), each id once, at most 100 pages
    rows, ids, off, moved, last = [], set(), 0, False, None
    for _ in range(100):  # page cap: a helper that always answers a full page must not spin forever
        page = api("memory-list", ag, tier, "--limit", "200", "--offset", str(off), "--json")
        new = page
        if last is not None:  # a later page starts one row back: its first row must be the last row of the page before
            if page and page[0]["id"] == last:
                new = page[1:]
            else:
                moved = True  # the boundary shifted (a row left or came in above it): a row may have been skipped
        for m in new:
            if m["id"] in ids:
                moved = True  # a row came twice: the list moved between pages, so another may have been skipped
            else:
                ids.add(m["id"])
                rows.append(m)
        if len(page) < 200:
            return rows, moved, False
        last, off = page[-1]["id"], off + 199
    return rows, moved, True
def cold(ag):
    rows, moved, capped = listing(ag, "cold")
    keep = sorted((m for m in rows if int(m["created_at"]) > since), key=lambda m: int(m["created_at"]))
    return keep, moved or capped
def cut_note(cut):
    return "| the list moved while paging or hit 100 pages: it may be cut" if cut else ""
mode = sys.argv[1:]
if mode == ["probe"]:
    agents = ["{{MAIN_AGENT_ID}}"] + [a["name"] for a in api("agents-list") if a.get("name") != "{{MAIN_AGENT_ID}}"]
    for ag in agents:
        L = logs(ag, 29, 0)
        C, cut = cold(ag)
        print(ag, "| log rows:", len(L), "chars:", sum(len(e["content"]) for _, e in L),
              "| cold rows:", len(C), "chars:", sum(len(m["content"][:300]) for m in C),
              cut_note(cut))
elif len(mode) == 4 and mode[0] == "log":
    ag, hi, lo = mode[1], int(mode[2]), int(mode[3])
    for day, e in logs(ag, hi, lo):
        print(ag, "|", day, "|", e["content"])
elif len(mode) == 2 and mode[0] == "cold":
    C, cut = cold(mode[1])
    for m in C:
        print(mode[1], "|", m["content"][:300].replace("\n", " "))
    print("cold rows read:", len(C), cut_note(cut))
else:
    raise SystemExit("usage: probe | log <agent> <from> <to> | cold <agent>")
PY
```
   Read in passes of at most 100,000 characters: one pass per agent (`log <agent> 29 0`, then `cold <agent>`), and if one agent alone is above that, per week of that agent (`log <agent> 29 23`, `log <agent> 22 16`, and so on). Between passes keep only one line per error found (date, agent, short description), not the raw text.
   Cold memories come from `memory-list`, at most 200 rows a call, the most recently read first; the block pages with the `--offset` switch until a short page comes (at most 100 pages), every page starts one row back (the overlapping row must be the last row of the page before), and it counts every row once. Where the block says for an agent that the list moved while paging or hit 100 pages, a row may have been skipped there: for that agent the output line does not say "X of Y" but "X cold rows read, the list may be cut", the same goes into the `## ⚠️ Errors` section, and the bucket cannot say "None" for that agent, just as for a run that was not read.
   The output line states rows read out of rows present ("30 days, 803 of 803 log rows, 1129 of 1129 cold rows"). A pass that could not be read goes to the `## ⚠️ Errors` section, naming the agent and the week; "None" can then not be written for the bucket.
   If the owner also keeps the log elsewhere (e.g. a notes vault) and CLAUDE.md names it, read that as well, with the same pass rule.
