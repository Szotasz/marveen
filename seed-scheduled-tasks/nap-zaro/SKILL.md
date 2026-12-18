---
name: nap-zaro
description: Esti napzáró. A napi naplóba beírja, ami az utolsó bejegyzés óta történt (új emlékek, mozgott kártyák), hogy a délután és az este ne maradjon ki a naplóból.
---

# Napzáró bejegyzés a napi naplóba

## Miért van ez a kör

A napi naplót a hajnali és reggeli körök írják (dream-engine, reggeli-napindító), ezért a
naplóban a nap délben véget ér, pedig délután és este is folyik a munka (NAPLODELUTAN916,
mért 2026-09-12..16: egyetlen napon sem volt bejegyzés 12:45 után). Az információ nem veszett
el, csak az emlékek és a kanban között szóródik szét. Ez a kör naponta egyszer összegyűjti és
egy bejegyzésben beírja.

**Csendes kör: a beállított csatornára NEM küld üzenetet, AKKOR SEM, ha a prompt elején
kézbesítési utasítás áll** (pl. "Az eredményt küldd el <csatorna>"). A kör terméke egy
`POST /api/daily-log` írás, nem egy üzenet, és a 3-4. lépésben nincs is jelentés-lépés.
Ez a bekezdés szándékosan NEM hivatkozik a `task-config.json`-ra: a frissítés a két fájlt
külön-külön cseréli, és a gazda által szerkesztett config (ütemezés, `enabled`) a régi
`"type"` értékkel maradhat, miközben ez a fájl frissül. A csendet ezért ennek a szövegnek kell
kimondania, függetlenül attól, mit mond a config. (A másik irány -- valódi esti jelentés a
gazdának -- védhető, de ahhoz a skillbe egy jelentés-lépés is kellene, és az termék-döntés,
nem dokumentáció-javítás.)

## Adatelérés: a dashboard API, a segéden át

Minden adat a `bash {{INSTALL_DIR}}/scripts/marveen-api.sh <ige>` segéden jön; a tokent a segéd maga
olvassa, a parancssorba soha nem kerül, és a portot is a segéd oldja fel. A segéd kilépési kódja: 0 rendben,
1 a szerver hibát adott, 2 rossz hívás, 3 a dashboard nem válaszolt. A `python3 -I -` blokkok az első nem 0
kódnál egy `HIBA: ...` sorral megállnak: ilyenkor az adott tároló NEM mért, és a bejegyzés ezt mondja ki,
nem nullát. Az igék, amiket a kör használ:
- `daily-log-read <ügynök> --date ÉÉÉÉ-HH-NN`: az adott nap naplóbejegyzései, nyers JSON-lista
  (`content`, `created_at` másodpercben);
- `memory-list <ügynök> <hot|warm|cold|shared> --limit 200 --offset <n> --json`: egy tier emlékei,
  laponként legfeljebb 200 (a szerver korlátja), a `--offset` a következő lapot adja;
- `kanban-list --json`: a nem archivált kártyák, minden mezővel;
- `task-runs --since <mp> [--limit <n>]`: a körök futásai;
- `daily-log <ügynök> <fájl>`: új naplóbejegyzés, a szöveg FÁJLBÓL.

## Eljárás

1. **Előkészítés, és kilépés, ha ma már lefutott.** Ez a kör NEM idempotens (a napló
   append-only), ezért egy kétszer kézbesített prompt két bejegyzést írna. Ha a mai naplóban
   már van `Napzáró` bejegyzés (vagy `Day close`: az angol változat címe, a telepítés nyelvváltásának
   napján), állj meg, és ne írj semmit.
   ```bash
TODAY="$(date +%F)"
bash {{INSTALL_DIR}}/scripts/marveen-api.sh daily-log-read {{MAIN_AGENT_ID}} --date "$TODAY" \
  | python3 -c "import json,sys; rows=json.load(sys.stdin); print('MAR_LEFUTOTT' if any('Napzáró' in r['content'] or 'Day close' in r['content'] for r in rows) else 'last_ts=%d' % max([r['created_at'] for r in rows] or [0]))"
   ```
   A dátumot MINDIG add meg (`--date "$TODAY"`): így a napló-olvasás és a 2. lépés `TODAY`-je biztosan
   ugyanaz a nap. Ha a kimenet sem `MAR_LEFUTOTT`, sem `last_ts=...` (a segéd `FAIL` sort írt, és a python
   nem kapott JSON-t), állj meg: a mai napló nem mért, és bejegyzést NE írj, mert nem tudod, lefutott-e
   már a kör.

2. **Mi történt az utolsó bejegyzés óta.** A határ a mai utolsó naplóbejegyzés `created_at`-ja;
   ha ma még nincs bejegyzés, a mai nap eleje. A memória-listázás `q` nélkül fut, így NEM
   frissíti az `accessed_at`-et (a keresés igen, azt itt ne használd). A listázás tierenként megy
   (a `memory-list` igének kötelező a tier), mind a négy tierre, lapozva.
   ```bash
SINCE=<az 1. lépés last_ts értéke; ha 0, akkor: $(date -d "$TODAY 00:00" +%s)>
SINCE="$SINCE" python3 -I - <<'PY'
import datetime as dt, json, os, subprocess, time
API = ["bash", "{{INSTALL_DIR}}/scripts/marveen-api.sh"]
def api(*args):
    r = subprocess.run(API + list(args), capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise SystemExit(f"HIBA: {' '.join(args)} -> rc={r.returncode} {r.stderr.strip()[:200]}")
    return json.loads(r.stdout)
MAIN = "{{MAIN_AGENT_ID}}"
since = int(os.environ.get("SINCE") or 0)  # seconds, from step 1
if since <= 0:
    since = int(time.mktime(dt.date.today().timetuple()))
    print("FIGYELEM: nincs SINCE, a mai nap elejétől mérek")
hhmm = lambda t: dt.datetime.fromtimestamp(t).strftime('%H:%M')
def listing(tier):  # every row of a tier: 200 a page (the server's cap), each id once, at most 100 pages
    rows, ids, off, moved, last = [], set(), 0, False, None
    for _ in range(100):  # page cap: a helper that always answers a full page must not spin forever
        page = api("memory-list", MAIN, tier, "--limit", "200", "--offset", str(off), "--json")
        new = page
        if last is not None:  # a later page starts one row back: its first row must be the last row of the page before
            if page and page[0]["id"] == last:
                new = page[1:]
            else:
                moved = True  # the boundary shifted: a row may have been skipped
        for m in new:
            if m["id"] in ids:
                moved = True  # a row came twice: the list moved between pages
            else:
                ids.add(m["id"])
                rows.append(m)
        if len(page) < 200:
            return rows, moved, False
        last, off = page[-1]["id"], off + 199
    return rows, moved, True
uj, frissitett = [], []
for tier in ("hot", "warm", "cold", "shared"):  # the listing sorts by accessed_at, so we filter on the whole set
    rows, moved, capped = listing(tier)
    if moved:
        print(f"FIGYELEM: {tier}: a lista lapozás közben elmozdult, egy sor kimaradhatott")
    if capped:
        print(f"CSONKA: {tier}: elérte a 100 lapot, {len(rows)} sor olvasva")
    for m in rows:
        if m.get('agent_id') != MAIN:
            continue
        if (m.get('created_at') or 0) > since:
            uj.append(m)
        elif (m.get('updated_at') or 0) > since:
            frissitett.append(m)
print(f'-- uj emlekek: {len(uj)}')
for m in sorted(uj, key=lambda m: m['created_at']):
    print(f"   {hhmm(m['created_at'])} [{m.get('category')}] {m['content'][:160]!r}")
print(f'-- frissitett emlekek: {len(frissitett)}')
for m in sorted(frissitett, key=lambda m: m['updated_at']):
    print(f"   {hhmm(m['updated_at'])} [{m.get('category')}] {m.get('updated_by')} {m['content'][:60]!r} ... {m['content'][-300:]!r}")
cards = [c for c in api("kanban-list", "--json") if (c.get('updated_at') or 0) > since]
print(f'-- mozgott kartyak: {len(cards)}')
for c in sorted(cards, key=lambda c: c['updated_at']):
    print(f"   {hhmm(c['updated_at'])} {c['id'][:8]} {c.get('status')} {(c.get('title') or '')[:70]!r}")
PY
   ```
   **Harmadik tároló: a módosított skill- és feladat-fájlok.** Az első éles futás (2026-09-16 21:47)
   mérte: az emlékek és a kártyák NULLÁT adtak, közben két skill-patch és egy nyilvántartó-javítás
   történt, amelyek csak fájl-módosításként hagytak nyomot. Ezért ezeket is listázd:
```bash
find ~/.claude/skills ~/.claude/scheduled-tasks {{INSTALL_DIR}}/.claude/skills -name 'SKILL.md' -newermt "@$SINCE" 2>/dev/null
```
   Ha a munkád más, tartós nyilvántartó fájlba is ír (pl. lelet-nyilvántartó a `store/` alatt), azt is nézd
   meg a módosítási idejével. A gyorsan változó állapot-fájlokat (`*-state.json`) ne sorold fel.

   **Negyedik tároló: a `task_runs` tábla -- KÜLÖNBEN A HEARTBEAT-MUNKA SZERKEZETILEG
   LÁTHATATLAN.** Egy csendes heartbeat-kör definíció szerint nem ír memóriát (nincs új lelet),
   nem mozdít kártyát (level 1 = csak jelzés) és nem módosít skill-fájlt (a patchek jóváhagyásra
   várnak). Az egyetlen nyoma a state-fájl, amit a fenti bekezdés KIFEJEZETTEN kizár -- vagyis
   pont az a munka esik ki a naplóból, amiből a legtöbb van. Ugyanaz a család, mint a
   NAPLODELUTAN916 hiány, ami miatt ez a kör létezik, csak most nem a napszak a vakfolt, hanem a
   munka TÍPUSA. A state-fájl kizárása maradhat: **nem a fájlt kell listázni, hanem a FUTÁST.**
   A futásokat a dashboard API adja, a `task-runs` igével (`--since` másodpercben, a válasz `ts` mezője
   ezredmásodperc); az adatbázist (`store/claudeclaw.db`) NE nyisd meg közvetlenül, se `sqlite3`
   paranccsal, se a python `sqlite3`-moduljával: a parancs nincs minden gépen, és a governance-kapu
   tiltja. A blokk az első nem 0 kilépési kódnál `HIBA: ...` sorral megáll; ha `CSONKA:` sort ír, a lista
   nem teljes, és ezt a bejegyzés mondja ki.
```bash
SINCE="$SINCE" python3 -I - <<'PY'
import datetime as dt, json, os, subprocess, time
from collections import defaultdict
API = ["bash", "{{INSTALL_DIR}}/scripts/marveen-api.sh"]
def api(*args):
    r = subprocess.run(API + list(args), capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise SystemExit(f"HIBA: {' '.join(args)} -> rc={r.returncode} {r.stderr.strip()[:200]}")
    return json.loads(r.stdout)
since = int(os.environ.get("SINCE") or 0)  # seconds, from step 1
if since <= 0:
    since = int(time.mktime(dt.date.today().timetuple()))
    print("FIGYELEM: nincs SINCE, a mai nap elejétől mérek")
d = api("task-runs", "--since", str(since), "--limit", "5000")
if d.get("truncated"):
    print("CSONKA: több futás volt, mint 5000, szűkebb ablak kell")
# WARNING: the run ts is in MILLISECONDS (as stored), every other time here is in seconds.
# This round's OWN rows are left out: its 'fired' row is written at dispatch, before the prompt,
# so it is always in the window, and the round would list itself.
groups = defaultdict(list)
for r in d.get("runs", []):
    if r.get("name") == "nap-zaro":
        continue
    groups[(r.get("name"), r.get("status"))].append(int(r["ts"]))
hm = lambda ms: dt.datetime.fromtimestamp(ms / 1000).strftime("%H:%M")
print(f"-- korok futasai: {len(d.get('runs', []))} sor, {len(groups)} nev-statusz par")
for (name, st), ts in sorted(groups.items(), key=lambda kv: (str(kv[0][0]), str(kv[0][1]))):
    print("%-26s %-16s %4d  elso %s, utolso %s" % (name, st, len(ts), hm(min(ts)), hm(max(ts))))
PY
```
   Ez megmutatja, MELYIK kör futott le az ablakban, akkor is, ha semmit nem írt. Egy sor
   egy név-státusz párt összegez: az időpontjai az első és az utolsó előfordulás, a köztes
   futások idejét nem mutatja.
   A `status` lista NYITOTT: a runner a későbbiekben új értéket is írhat. Ismeretlen értéket ne
   dobj el és ne találgass, hanem írd ki a nevével. Az ismert értékek két csoportba esnek:
   - **A kört KIKÜLDTÉK (ez számít futásnak):** `fired`, `fired_late`, `fired_busy`, és
     `sent-direct` (ágens-kör nélkül kézbesített összesítő). A kiküldés nem bizonyítja, hogy a
     kör végig is ment: `fired_busy`-nál a prompt foglalt panelbe ment, a kézbesítés épsége
     kérdéses, és egy kiküldés később `lost` sorral is lezárulhat.
   - **NEM futott:** `skipped`, `skipped-precheck`, `skipped-desktop-lock`, `missed`, `error`,
     `lost`, `lost-giveup`, `missing-retrying`.
   Egyik sem olvasható "elmaradt slot"-nak önmagában. A `missed` és a `fired_late` egy kiesés
   VÉGÉN, egyszerre keletkező visszatérés-bélyeg, és a timestampjük a visszatérés ideje, nem az
   elmaradt sloté. **A `skipped-precheck` sorokra külön figyelj: egy előszűrővel dolgozó, gyakran
   futó kör ELÁRASZTJA velük a kimenetet** (egy telepítésen mért eset, 2026-10-12, hét órás
   ablak: 211 `skipped-precheck` sor egyetlen körtől, szemben 28 `fired` sorral egy másiktól).
   Ha a bejegyzés olvasható marad, ezeket összevontan említsd.

   Ha a válasz alakja más, mint amit a szkript vár (hibaüzenet, üres lista a várt adat helyett),
   azt írd le, ne nullát: a „0 új emlék” csak akkor igaz, ha a lekérdezés sikerült. Egy `HIBA:` sor után
   az adott tároló a bejegyzésben „nem mért”, nem „0”.

3. **Bejegyzés írása.** Ha 0 új emlék, 0 frissített emlék, 0 mozgott kártya, 0 módosított
   skill-fájl ÉS 0 lefutott kör a `task_runs`-ban (lefutott = a fenti KIKÜLDÖTT csoport; a
   lekérdezés ennek a körnek a saját sorát már kizárja, a `skipped-precheck` és a többi NEM-futott
   státusz itt nem számít), akkor is írj egy egysoros bejegyzést
   (`nincs új tétel az utolsó bejegyzés óta`), mert így látszik, hogy a kör lefutott, és a csend
   nem kimaradás. Egyébként témák szerint csoportosíts, ne emlékenként listázz: minden téma egy
   rövid bekezdés, időponttal, az eredménnyel, és a kártya-azonosítóval, ha van. Ne találj ki
   olyat, ami nincs az emlékekben vagy a kártyákon.
   A bejegyzés szövegét előbb a Write eszközzel írd a `{{INSTALL_DIR}}/api-naplo.txt` fájlba (szöveg soha
   nem kerül a parancssorba), ebben az alakban:
   ```
   ## HH:MM -- Napzáró (utolsó bejegyzés óta: HH:MM)
   <témák szerinti összefoglaló>
   ```
   Utána küldd el:
   ```bash
bash {{INSTALL_DIR}}/scripts/marveen-api.sh daily-log {{MAIN_AGENT_ID}} {{INSTALL_DIR}}/api-naplo.txt
   ```
   A segéd sikeres küldés után kiüríti a fájlt, és üres fájlra hibával megáll: egy véletlen második
   küldés így nem ír második bejegyzést. Ha a kilépési kód 3 (a dashboard nem válaszolt), a kérés már
   elmehetett: NE küldd újra, előbb a 4. lépés szerint olvasd vissza a naplót.

4. **Ellenőrzés.** Kérd le újra a mai naplót, és nézd meg, hogy PONTOSAN egy `Napzáró` (vagy
   `Day close`) bejegyzés van benne. Ha kettő, jelezd a kör végén, és NE töröld magadtól.
   ```bash
bash {{INSTALL_DIR}}/scripts/marveen-api.sh daily-log-read {{MAIN_AGENT_ID}} --date "$TODAY" \
  | python3 -c "import json,sys; print('napzaro bejegyzesek:', sum(1 for r in json.load(sys.stdin) if 'Napzáró' in r['content'] or 'Day close' in r['content']))"
   ```
