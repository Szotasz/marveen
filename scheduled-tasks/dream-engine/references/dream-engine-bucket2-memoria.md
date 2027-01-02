# Dream Engine: Bucket 2, memória-egészség (references)

## Tartalom
- Vektorizálás: a hiányzó vektorok pótlása (backfill)
- Antikvált hot-tier és pontos duplikátumok: a csak olvasó lekérdezés
- Mi dönti el, hogy egy sor antikvált
- Kötelező ellenőrzés a tömeges mozgatás előtt
- Műveletek és a mozgatás parancsa
- A siker bizonyítéka: visszaolvasás

```bash
# Vektorizálás: a backfill a hiányzó vektorú memóriákat embeddeli (Ollamával), és megmondja, hányat talált.
# attempted = ennyi memóriának nem volt vektora; embedded = ennyit pótolt most; failed = ennyi nem sikerült.
# 1-es kilépési kód (a szerver 502-t adott): volt pótolnivaló, de egy sem sikerült, vagyis az embedding-háttér
# nem működik. Ez hiba, nem "nincs teendő": a Hibák közé.
bash {{INSTALL_DIR}}/scripts/marveen-api.sh memory-backfill
```

Antikvált hot-tier (7 napnál régebben írt hot memóriák) és pontos duplikátumok, ügynökönként:
```bash
python3 -I - <<'PY'
import json, subprocess, time
from collections import defaultdict
API = ["bash", "{{INSTALL_DIR}}/scripts/marveen-api.sh"]
def api(*args):
    r = subprocess.run(API + list(args), capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise SystemExit(f"HIBA: {' '.join(args)} -> rc={r.returncode} {r.stderr.strip()[:200]}")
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
            print(f"FIGYELEM: {ag}/{tier}: a lista lapozás közben elmozdult, egy sor kimaradhatott")
        if capped:
            print(f"FIGYELEM: {ag}/{tier}: elérte a 100 lapot, {len(rows)} sor olvasva, a lista csonka")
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
            print("DUPLA", ag, "| megtartva:", keep["id"], "| cold-ba:", ",".join(str(m["id"]) for m in same if m is not keep))
print("ANTIKVALT hot:", len(stale), "| a legfrissebb utolsó írás:",
      time.strftime("%Y-%m-%d %H:%M", time.localtime(newest)) if newest else "-")
for m in sorted(stale, key=last_write):
    print(m["id"], "|", m["agent_id"], "|", time.strftime("%Y-%m-%d", time.localtime(last_write(m))), "|",
          m["content"][:120].replace("\n", " "))
PY
```
A szűrő az utolsó írás ideje (`updated_at`, ha üres, akkor `created_at`), nem az olvasottság
(DREAMHOTKOR916): az `accessed_at`-et a memória-kereső és a heartbeat minden olvasáskor frissíti, ezért
a gyakran olvasott sorok sosem öregednének ki (2026-09-16: 57 hot sorból 38 ilyen). Így a ma átírt régi
sor sem esik ki.

A fenti blokk csak olvas: minden ügynök minden lapját beolvassa, és csak utána írja ki a jelölteket. A
mozgatás a blokk lefutása UTÁN jön, a kiírt id-listán: egy saját áthelyezés a még be nem olvasott lapokon
eltolná a sorokat, és egy sor kimaradna.

**A TÖMEGES MOZGATÁS ELŐTT KÖTELEZŐ:** nézd meg a DARABSZÁMOT és a legfrissebb találat dátumát. Ha
az a mai nap, a szűrő hibás: állj meg. A mozgatás PONTOSAN a kiírt id-listán fusson, ne a szűrőt
ismételd meg (2026-07-30-án és 31-én egy hibás szűrő aznapi sorokat is cold-ba vitt, és id-lista nélkül
csak tartalmi mintára lehetett helyreállítani).

Műveletek:
1. Vektorizálatlan memóriák: jelezd, hányat talált és pótolt a backfill.
2. Antikvált hot → COLD-tier. Sosem törlés.
3. Pontos dupla-content: jelezd, a régebbi példányokat mozgasd cold-ba.

A mozgatás memóriánként a segéddel megy (category-only változtatás, a tartalom és a gazda nem változik):
```bash
bash {{INSTALL_DIR}}/scripts/marveen-api.sh memory-move <ID> cold {{MAIN_AGENT_ID}}
```
Egy sub-agent memóriájánál a válaszban `owner_mismatch` figyelmeztetés jöhet: ez várt, a sor nem a
fő-ágensé, a mozgatás attól még megtörtént.

**A SIKER BIZONYÍTÉKA A VISSZAOLVASÁS, nem a kilépési kód (2026-08-07, a régi SQL-es úton mérve: a
`changes()` 14 sikeres mozgatásra is 0-t mutatott).** Mozgatás után: `memory-get <ID>` minden
mozgatott id-re (`category` = `cold`), és a fenti lekérdezés újrafuttatása (a mozgatott id-k már nem
szerepelnek benne). A rossz műszer csendben hazudik, itt a pesszimista irányba is: ne futtasd újra a
mozgatást csak azért, mert egy szám 0-t mutatott.
