# Dream Engine: Bucket 2, memory health (references)

## Contents
- Vectorization: filling the missing vectors (backfill)
- Stale hot tier and exact duplicates: the read-only query
- What makes a row stale
- The mandatory check before the bulk move
- Operations and the move command
- The proof of success: reading back

```bash
# Vectorization: the backfill embeds the memories that have no vector yet (with Ollama), and says how many it found.
# attempted = this many memories had no vector; embedded = this many were filled now; failed = this many were not.
# Exit code 1 (the server answered 502): there was something to fill and none of it worked, i.e. the embedding
# backend is down. That is an error, not "nothing to do": into Errors.
bash {{INSTALL_DIR}}/scripts/marveen-api.sh memory-backfill
```

Stale hot tier (hot memories last written more than 7 days ago) and exact duplicates, per agent:
```bash
python3 -I - <<'PY'
import json, subprocess, time
from collections import defaultdict
API = ["bash", "{{INSTALL_DIR}}/scripts/marveen-api.sh"]
def api(*args):
    r = subprocess.run(API + list(args), capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise SystemExit(f"ERROR: {' '.join(args)} -> rc={r.returncode} {r.stderr.strip()[:200]}")
    return json.loads(r.stdout)
agents = ["{{MAIN_AGENT_ID}}"] + [a["name"] for a in api("agents-list") if a.get("name") != "{{MAIN_AGENT_ID}}"]
cut = int(time.time()) - 604800  # seven days, in seconds
def last_write(m):
    # the AGE decides, not how often it is read: updated_at, or created_at when updated_at is empty
    return int(m.get("updated_at") or m["created_at"])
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
stale, newest = [], 0
for ag in agents:
    hot, hot_moved, hot_capped = listing(ag, "hot")
    warm, warm_moved, warm_capped = listing(ag, "warm")
    for tier, rows, moved, capped in (("hot", hot, hot_moved, hot_capped), ("warm", warm, warm_moved, warm_capped)):
        if moved:
            print(f"WARNING: {ag}/{tier}: the list moved while paging, a row may have been skipped")
        if capped:
            print(f"WARNING: {ag}/{tier}: hit 100 pages, {len(rows)} rows read, the list is cut")
    for m in hot:
        if last_write(m) < cut:
            stale.append(m)
            newest = max(newest, last_write(m))
    seen = defaultdict(list)
    for m in hot + warm:
        seen[m["content"].strip()].append(m)
    for same in seen.values():
        if len(same) > 1:
            keep = max(same, key=last_write)
            print("DUPLICATE", ag, "| kept:", keep["id"], "| to cold:", ",".join(str(m["id"]) for m in same if m is not keep))
print("STALE hot:", len(stale), "| newest last write:",
      time.strftime("%Y-%m-%d %H:%M", time.localtime(newest)) if newest else "-")
for m in sorted(stale, key=last_write):
    print(m["id"], "|", m["agent_id"], "|", time.strftime("%Y-%m-%d", time.localtime(last_write(m))), "|",
          m["content"][:120].replace("\n", " "))
PY
```
The filter is the time of the last write (`updated_at`, or `created_at` when that is empty), not how often a
row is read (DREAMHOTKOR916): `accessed_at` is refreshed by the memory search and by the heartbeat on every
read, so frequently read rows would never age out (2026-09-16: 38 of 57 hot rows were like this). This way an
old row rewritten today does not drop out either.

The block above only reads: it reads every page of every agent, and only then prints the candidates. The
move comes AFTER the block has run, on the printed id list: a move of your own would shift the rows on the
pages not yet read, and a row would be skipped.

**BEFORE THE BULK MOVE IT IS MANDATORY:** look at the COUNT and the date of the newest match. If that is
today, the filter is wrong: stop. The move must run on EXACTLY the printed id list, do not repeat the filter
(on 2026-07-30 and 31 a wrong filter moved same-day rows to cold, and without an id list they could only be
restored from a content sample).

Operations:
1. Unvectorized memories: report how many the backfill found and filled.
2. Stale hot → the COLD tier. Never delete.
3. Exact duplicate content: report it, move the older copies to cold.

The move goes memory by memory through the helper (a category-only change; the content and the owner stay):
```bash
bash {{INSTALL_DIR}}/scripts/marveen-api.sh memory-move <ID> cold {{MAIN_AGENT_ID}}
```
For a sub-agent's memory the answer may carry an `owner_mismatch` warning: that is expected, the row is not
the main agent's, and the move still happened.

**THE PROOF OF SUCCESS IS READING BACK, not the exit code (2026-08-07, measured on the old SQL path:
`changes()` showed 0 for 14 successful moves).** After the move: `memory-get <ID>` for every moved id
(`category` = `cold`), and the query above run again (the moved ids no longer appear in it). The wrong
instrument lies silently, in the pessimistic direction too: do not run the move again just because a
number showed 0.
