# Kanban audit: 6b. pre-dated title stamp (references)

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
