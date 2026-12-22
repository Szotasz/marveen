---
name: kanban-audit
description: 4 óránkénti kanban-tábla audit. Tisztítás (7+ napos done archiválás) + beakadt task-ok számon kérése (megkezdett, azóta nem mozdult -> ping az assignee-nek).
---

# Kanban 4 órás audit

## Mikor fut
- 8:00, 12:00, 16:00, 20:00 (kanban-audit cron 0 8,12,16,20)

## Autonómia-szint (config-vezérelt, KÖTELEZŐ ELŐSZÖR)

Olvasd be (python3-mal, mert `jq` NINCS telepítve egy átlagos Linux gépen):
```bash
python3 -c "
import json
d=json.load(open('{{INSTALL_DIR}}/store/autonomy-config.json'))
for c in d.get('categories',[]):
    if c.get('key') in ('kanban_archive_done','kanban_stuck_nudge'):
        print(c['key'], c.get('level'))
" 2>/dev/null
```

A két kategória szintje szabályozza a 2. és 4. lépést:
- **`kanban_archive_done`** (2. lépés): level 3 → archiváld magától. level 2 → NE archiválj, Telegramon javasold ("X db 7+ napos done archiválásra vár, mehet?") és várj jóváhagyást. level 1 → csak jelezd a számot.
- **`kanban_stuck_nudge`** (4. lépés): level 3 → pingeld az assignee-t magától, és CSAK 2 eredménytelen audit-kör után eszkalálj a tulajdonoshoz ({{OWNER_NAME}}) (a komment-történetből látod hányszor pingelted). level 2 → ne pingelj magadtól, Telegramon javasold a tulajdonosnak ({{OWNER_NAME}}). level 1 → csak listázd a beakadt taskokat.

Ha a config hiányzik, nem olvasható, vagy a kulcs nincs benne (a fenti parancs semmit nem ír ki) → level 1: csak jelezz, ne archiválj és ne pingelj. Ez a `seed-config` szintje; egy hiányzó config ne a legmegengedőbb viselkedést élesítse.

## Adatelérés: a dashboard API, a segéden át (NINCS `sqlite3`, NINCS token a parancssorban)

Az adatbázist (`store/claudeclaw.db`) NE nyisd meg közvetlenül, se a `sqlite3` paranccsal, se a python
`sqlite3`-moduljával: a `sqlite3` parancs nincs minden gépen telepítve, és a governance-kapu az ügynök
közvetlen adatbázis-hozzáférését is tiltja. MINDEN lépés lekérdezése és írása (a Buktatókéi is) a
`bash {{INSTALL_DIR}}/scripts/marveen-api.sh <ige>` segéden megy; a tokent és a portot a segéd maga oldja
fel, a token a parancssorba soha nem kerül. A lenti blokkok `python3 -I -` alatt futnak, és a segédet hívják.
A segéd kilépési kódja: 0 rendben, 1 a szerver hibát adott, 2 rossz hívás, 3 a dashboard nem válaszolt.
A blokkok az első nem 0 kódnál egy `HIBA: ...` sorral megállnak: ilyenkor az adott lépés NEM mért, és a
jelentésben `nemmért`-ként szerepel, nem nullaként.

Az igék, amiket a kör használ:
- `kanban-list --json`: a nem archivált kártyák, minden mezővel (`created_at`, `updated_at`,
  `last_status_at` másodpercben); státusz-szűrője nincs, a blokkok maguk szűrnek;
- `kanban-stuck --planned-days 7 --active-days 3 --json`: a beakadás-detektor nyers válasza
  (`examined`, `stuck[]`, `waiting{examined, overdue[], without_deadline}`);
- `kanban-archive <kártya-id> --actor {{MAIN_AGENT_ID}}`: egy kártya archiválása (az `--actor` nevesíti, ki
  archivált);
- `kanban-comment <kártya-id> {{MAIN_AGENT_ID}} <fájl> --automated`: gépi komment (a szöveg FÁJLBÓL, a
  Write eszközzel előbb oda írva); az `--automated` miatt a beakadás-detektor nem számítja munkának;
- `kanban-comments <kártya-id> --json`: egy kártya kommentjei JSON-listaként, `created_at` szerint
  növekvő sorrendben (ismeretlen kártyára hiba, nem üres lista); `--json` nélkül olvasásra szánt sorokat ad
  (`#id szerző idő`, utána a teljes szöveg), azt ne `json.loads`-szal olvasd;
- `messages-list <ügynök> --limit 200 [--before <üzenet-id>]`: az ügynök beszélgetése (amit küldött VAGY
  kapott), a legújabb elöl, hívásonként legfeljebb 200; a `--before` a régebbi lapot adja;
- `agents-list`: a sub-agentek (`name` mező); a fő-ágens (`{{MAIN_AGENT_ID}}`) NINCS benne;
- `message {{MAIN_AGENT_ID}} <címzett> <fájl>`: inter-agent üzenet (a szöveg FÁJLBÓL); csak az
  `OK id=<n>` kimenet jelenti, hogy elment.

## Eljárás

1. **State-fájl beolvasás**: `store/kanban-audit-state.json` tartalmazza `last_audit_at` Unix timestampet. Első futáskor null -> ne pingelj senkit, csak állítsd be a state-et.

   A tábla eléréséhez a segédet használd (lásd fent az Adatelérést), NE a `sqlite3` CLI-t és NE egy saját
   tokenes hívást (lásd a Buktatókat). Külön előkészítés (port, token) nem kell: ezt a segéd intézi.

2. **Tisztítás**: 7+ napos done kártyák archiválása (előbb listázd, aztán archiváld egyesével). A blokk
   alapból CSAK listáz; archiválni csak `ARCHIVAL=1`-gyel archivál, és ezt csak level 3-nál add meg
   (level 2 és 1: a lista és a szám megy a javaslatba vagy a jelentésbe):
   ```bash
ARCHIVAL="${ARCHIVAL:-0}" python3 -I - <<'PY'
import json, os, subprocess, time
API = ["bash", "{{INSTALL_DIR}}/scripts/marveen-api.sh"]
def api(*args, parse=True):
    r = subprocess.run(API + list(args), capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise SystemExit(f"HIBA: {' '.join(args)} -> rc={r.returncode} {r.stderr.strip()[:200]}")
    return json.loads(r.stdout) if parse else r.stdout
cut = int(time.time()) - 7*86400
d = [c for c in api("kanban-list", "--json") if c.get('status') == 'done' and not c.get('archived_at')]
o = [c for c in d if (c.get('updated_at') or 0) < cut]
print(f'Tisztítás: vizsgált={len(d)}, találat={len(o)}' + ('' if d else ' (nem tudott mérni)'))
for c in o:
    print(' ', c['id'])
if os.environ.get("ARCHIVAL") == "1":
    n = 0
    for c in o:
        api("kanban-archive", c['id'], "--actor", "{{MAIN_AGENT_ID}}", parse=False)
        n += 1
    print(f'Archiválva: {n}/{len(o)}')
PY
   ```
   Ha az archiválás közben `HIBA:` sor jön, az előtte álló kártyák már archiválva vannak, a hibás és az
   utána következők nem: a jelentésbe a hibás kártya id-je és a `HIBA:` sor kerül.

3. **Beakadt task detection** (megkezdett, nem mozdult -- nem csak `in_progress`; a logika a `/api/kanban/stuck`-ban él, a `kanban-stuck` ige azt hívja):
   ```bash
python3 -I - <<'PY'
import json, subprocess, time
API = ["bash", "{{INSTALL_DIR}}/scripts/marveen-api.sh"]
def api(*args):
    r = subprocess.run(API + list(args), capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise SystemExit(f"HIBA: {' '.join(args)} -> rc={r.returncode} {r.stderr.strip()[:200]}")
    return json.loads(r.stdout)
d = api("kanban-stuck", "--planned-days", "7", "--active-days", "3", "--json")
print(f"Beakadás: vizsgált={d['examined']}, találat={len(d['stuck'])}" + ('' if d['examined'] else ' (nem tudott mérni)'))
now = int(time.time())
for c in sorted(d['stuck'], key=lambda c: -c['last_activity']):
    print(' ', c['id'], '|', (c.get('assignee') or '-'), '|', round((now - c['last_activity']) / 3600.0, 1), 'h |', c['title'])
w = d['waiting']
print(f"Várakozó: {w['examined']}, határidőn túl: {len(w['overdue'])}, határidő nélkül: {w['without_deadline']}")
for c in w['overdue']:
    print(' ', c['id'], '|', (c.get('assignee') or '-'), '|', c['overdue_days'], 'nap késés |', c['title'])
PY
   ```
   Munka-nyom csak a felelős saját, nem gépi kommentje. Tömeges vagy gépi kommentet a `--automated` kapcsolóval írj: `bash {{INSTALL_DIR}}/scripts/marveen-api.sh kanban-comment <id> {{MAIN_AGENT_ID}} <fájl> --automated` (a törzsbe `"automated": true` kerül; a szöveget előbb a Write eszközzel írd a fájlba). Az `updated_at`-ot a gépi komment is frissíti (lásd a Buktatókat), a jel csak a beakadás-detektornak szól. A `waiting` nem tétlenség: a határidőn túliakat a tulajdonosnak jelezd, ne pingeld.

4. **Beakadt task -> ping**: minden beakadt kártyához küldj inter-agent message-t az assignee-nek (kivéve {{MAIN_AGENT_ID}}-nek és üres assignee-nek):
   ```
   "Kanban-audit: a {card_id} ({title}) {hours_stale}h-ja in_progress mozgás nélkül (előző audit óta). Frissítsd a státuszt (done/waiting) vagy adj komment-et hogy mit blokkol."
   ```
   Az üzenet szövegét a Write eszközzel írd a `{{INSTALL_DIR}}/api-uzenet.txt` fájlba, és küldd el:
   `bash {{INSTALL_DIR}}/scripts/marveen-api.sh message {{MAIN_AGENT_ID}} <assignee> {{INSTALL_DIR}}/api-uzenet.txt`.
   Csak az `OK id=<n>` kimenet jelenti, hogy elment. Egy fájl, egy küldés: írd, küldd, és csak utána a
   következőt.

4b. **WAITING-KOR ELLENORZES** (2026-07-27-tol, a teljes szoveg a referenciafajlban): `~/.claude/scheduled-tasks/kanban-audit/references/kanban-audit-step4b-waiting.md`.
   **KOTELEZO beolvasni a 4. lepes vegrehajtasakor** -- a lekérdezés és a döntési szabályok (ÁTLÉPŐ/ÚJ BELÉPŐ) ott vannak, nem hagyhatók ki.

4c. **KIKULDES-DETEKTOR A FRISS KARTYAKRA (2026-08-24-tol, AUDITKIKULD823 -- ez eddig HIANYZOTT,
   es egy ugyfel-bejelentes 4,5 orat ult miatta).** A fenti harom halo (done-archivalas, beakadt
   `in_progress`, 30+ napos `waiting`) EGYIKE SEM fogja meg azt a kartyat, ami MA keletkezett,
   `planned`-en all, MEGNEVEZETT flotta-gazdaja van, es SOSEM lett kikuldve neki. A kivalto eset:
   a 01ABD89F connectors-bejelentes 15:12-kor keletkezett `planned/samu`-n, 19:4x-ig nulla uzenet
   ment rola, es a GAZDA kerdezett ra Telegramon, nem mi vettuk eszre.
   A detektor (friss ablak: `created_at >= LAST`; a pozitív kontrollhoz `KIKULD_TELJES=1`-gyel a teljes
   nyitott halmaz):
   ```bash
KIKULD_TELJES="${KIKULD_TELJES:-0}" python3 -I - <<'PY'
import datetime, json, os, re, subprocess
API = ["bash", "{{INSTALL_DIR}}/scripts/marveen-api.sh"]
def api(*args):
    r = subprocess.run(API + list(args), capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise SystemExit(f"HIBA: {' '.join(args)} -> rc={r.returncode} {r.stderr.strip()[:200]}")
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
print(f"Kiküldés-detektor ({'teljes nyitott halmaz' if FULL else 'friss ablak'}): vizsgált={len(cards)}, találat={len(hits)}"
      + ("" if cards else " (vizsgált=0: üres az ablak, a pozitív kontroll dönti el, mért-e a műszer)")
      + ("" if LAST or FULL else " (első futás: nincs LAST, a friss ablak a teljes halmaz)"))
print("  bontva: " + ", ".join(f"{s} {h}/{n}" for s, (n, h) in per.items()))
for c in hits:
    print(" ", c["id"], "|", c["status"], "|", c["assignee"], "|",
          datetime.datetime.fromtimestamp(int(c["created_at"])).strftime("%Y-%m-%d %H:%M"), "|", (c.get("title") or "")[:60])
PY
   ```
   **A keresés korlátja, mondd ki a jelentésben, ha számít:** a nyomot a felelős ÉS a fő-ágens
   beszélgetésében keresi (amit küldtek vagy kaptak). Két MÁS ügynök egymás közti üzenetét (pl. egy
   sub-agent a másiknak ír a kártyáról) ez nem látja. A tévedés iránya a hamis pozitív (kiküldetlennek
   jelez), ami a biztonságos irány: a találatot küldés előtt egy pillantással ellenőrizd a kártya
   kommentjein (`kanban-comments <id>`).

   **A `NOT IN` SZURO NEM ELEG, ALLOWLIST KELL -- ES EZT A SAJAT SZOVEGEM MAR KIMONDTA, A LEKERDEZES MEGSEM
   KOVETTE (2026-08-26 08:00, merve).** A lenti bekezdes 2026-08-10 ota irja, hogy KULSO szerzonel a nulla
   inter-agent uzenet a VART allapot (nekik PR-komment vagy email megy). A lekerdezesben viszont
   `NOT IN ('', '<fo-agens>', '<tulajdonos>')` alaku kizaro lista allt, vagyis minden kulso nev ATCSUSZOTT rajta. A 08:00-s teljes-halmazos
   futas OT `waiting` tetelt jelentett kikuldetlennek, es MIND AZ OT kulso emberhez tartozott
   (zollak, stivi1g-gif, tekt, szuszupaks, zsuzsa). Nulla valodi lelet, ot sor zaj -- pont az a fajta,
   ami mellett a valodi lelet elveszne.
   Jelentsd: vizsgált=N,találat=K,0→nemmért.
   **A TAGABB TANULSAG: egy leirt szabaly, ami mellett a LEKERDEZES a regi marad, annyit er, mint a le nem
   irt szabaly.** A szoveget es a kodot EGYSZERRE kell javitani, kulonben a skill sajat maganak mond ellent.
   Talalat eseten a kartya NEM keszult el magatol: kuldd ki a gazdajanak, es a kartyara menjen
   komment, hogy a kikuldes az auditbol pótolva lett (`kanban-comment <id> {{MAIN_AGENT_ID}} <fájl> --automated`).
   **A NULLA TALALAT ONMAGABAN NEM BIZONYITEK -- FUTTASS POZITIV KONTROLLT (2026-08-23 20:2x, merve).**
   A friss ablak tipikusan ures, es az ures halmaz ugyanugy nez ki, mint egy sosem-tuzelo lekerdezes.
   Ezert a detektort a TELJES nyitott halmazon is futtasd le egyszer (`KIKULD_TELJES=1`-gyel, a friss
   ablak szurese nelkul): ha ott sem talal semmit, a MUSZER a hibas, nem a vilag. A detektor 2026-08-24
   05:5x-kor (a régi SQL-es úton) lefuttatva: friss ablak 0 talalat, teljes halmaz `planned` 77 + `waiting` 9 -- tehat a
   detektor tuzel, es a friss nulla VALODI nulla.
   **DE A KARTYA-ID-RE ILLESZTES MINDEN PR-KARTYARA HAMIS POZITIVOT AD (2026-08-24 16:0x, merve).**
   A detektor a kartya ID-jet keresi az uzenetek tartalmaban, a PR-kartyak
   ID-je viszont `PR1059` alaku -- mi viszont a PR-t a beszelgetesben SOHA nem igy hivjuk, hanem
   `#1059`-kent. Emiatt a mai kor a `PR1058`-at es a `PR1059`-et kikuldetlennek jelentette, holott
   mindkettorol irtam az assignee-nek ugyanabban az oraban. A hamis pozitiv itt dragabb a szokasosnal:
   ELREJTI A VALODI LELETET -- aznap egy 30 napos, tenylegesen kikuldetlen kartyat (`9D766E19`) --,
   mert a lista tele lesz zajjal, es a zajos listat az ember atfutja.
   **JAVITAS: PR-kartyanal a `#<szam>` alakot IS fogadd el.** Ez a fenti blokk `needles()` függvényében
   él, a kóddal együtt: a `cid[2:]` a `PR` előtagot vágja le, és a `PR[0-9]` minta nélkül egy nem-PR
   kártya azonosítójának töredéke is véletlenül illeszkedne.

   **DE A SAJAT HEARTBEAT-DIGESTEM IS "EMLITI" A KARTYA-ID-T -- ES EZ HAMIS POZITIV (2026-08-25, merve).**
   Az orankenti digest felsorolja a kartya-azonositokat (az `urgent` lista ES a 8 legfrissebb `waiting`),
   tehat minden ilyen kartyara talal az azonosito-illesztes, es a detektor kikuldesnek olvassa.
   A MERT ESET: az INSTPWURES825 (urgent, holnapi hataridovel) harom oraig allt kikuldetlenul, es a
   uzenet-nyoma NEM nulla volt, hanem NEGY -- mind a negy a sajat digestem, ami visszaolvasta nekem a
   kartya ID-jet. A nyom tehat letezett, csak nem a gazdahoz vezetett.
   **JAVITAS, egy sor:** a `heartbeat` feladoju uzenet kihagyasa az illesztesben (a blokk `traced()`
   fuggvenyeben: `from_agent == "heartbeat"` -> `continue`). Ez NEM mond ellent a
   lenti "barmilyen uzenet" szabalynak: a digest nem egy ember vagy agens emlitese, hanem egy automatikus
   visszaolvasas NEKEM.
   **A HATOKORE SZUK, ES EZT IS MERD, NE FELTETELEZD:** a 2026-08-25 20:00-s korben a ket valtozat
   (heartbeat-tel es nelkule) AZONOS eredmenyt adott, mert az akkori talalat `planned` volt, a digest
   pedig csak az `urgent` es a legfrissebb `waiting` kartyakat sorolja. Vagyis a vaksag CELZOTT: pont
   a legfontosabb kartyakra all fenn.

   **KET TOVABBI RES UGYANEBBEN A DETEKTORBAN (2026-08-25, ugyanaz a kor):**
   1. **A STATUSZ-VALTAS KIEJTI AZ ABLAKBOL.** A detektor csak a `planned` es `waiting` kartyakat nezi. Ha egy
      kikuldetlen kartyat barki `in_progress`-re allit, a detektor TOBBE nem keresi -- pont az a kartya
      esik ki, amirol a tabla azt allitja, hogy valaki EPP dolgozik rajta. Ha a kikuldes-nyom hianyzik,
      az `in_progress` allitas maga a gyanus.
   2. **A FRISS ABLAK EGYSZERI ESELYT AD.** A `created_at >= LAST` szuro a backlog-zaj miatt indokolt
      (a regi `planned` halmazon a nulla uzenet a VART allapot), de ha egy kartya EGY kort atcsuszik,
      soha tobbe nem kerul a lathatoba. **Kell melle egy ritkabb, TELJES halmazos futas** (napi egyszer,
      pl. a 08:00-s korben, `KIKULD_TELJES=1`), es annak a kimenete NE a puszta szam legyen: 2026-08-25-en a teljes halmaz
      76 `planned` + 5 `waiting` kikuldetlent adott, es ebbol a 76 nagy resze legitim backlog. A lelet a
      MEGNEVEZETT GAZDAS, FRISS kartya, nem a darabszam.

   **A FELTETEL SZANDEKOSAN BARMILYEN uzenetet elfogad, ami a kartya ID-jet emliti, nem csak a
   marveen -> gazda iranyt.** Ha a gazda MAGA hozta szoba (sajat kartyazas, visszajelzes), akkor tud
   rola, es a kikuldes celja teljesult. Ne "javitsd" ki kimeno-only szuresre: azzal a sajat maga
   altal felvett kartya minden korben hamis riasztast adna.
   **DE A 117-ET NE JELENTSD LELETKENT: SZETBONTVA MAST MOND (ugyanaz a meres).** `planned` 110/244,
   `waiting` 7/98. A regi `planned` halmaz BACKLOG -- ott a nulla uzenet a VART allapot, nem mulasztas.
   Ezert szur a lekerdezes a friss ablakra: a lelet az UJ kartya megnevezett gazdaval, nem a backlog.


5. **State-fájl frissítés** (a futás VÉGÉN): `store/kanban-audit-state.json` -> `{"last_audit_at": <current Unix timestamp>}`.

6. **Delegálatlan kártyák**: minden nem archivált, NEM `done` kártya (kizárással szűrj, ne a státuszok felsorolásával), aminek assignee NULL/üres -> log + Telegram csak akkor ha 3+ ilyen van.
   Jelentsd: vizsgált=N,találat=K,0→nemmért.

6a. **Detektorral nem fedett státuszú kártyák** (KANBANSTATUSZVAK916, KÖTELEZŐ minden körben): a többi
   detektor a `planned`, `in_progress`, `waiting`, `done` négyesre szűr, a tábla viszont ennél többet enged
   (a `kanban_cards` séma CHECK-je szerint a `testing` is érvényes). Az ilyen kártya SEMELYIK detektorban
   nem jelenik meg (mért eset 2026-09-16: `17d07456`, `testing`, 2026-09-05 óta), az audit számára nem létezik.
   ```bash
python3 -I - <<'PY'
import json, subprocess, time
API = ["bash", "{{INSTALL_DIR}}/scripts/marveen-api.sh"]
def api(*args):
    r = subprocess.run(API + list(args), capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise SystemExit(f"HIBA: {' '.join(args)} -> rc={r.returncode} {r.stderr.strip()[:200]}")
    return json.loads(r.stdout)
COVERED = {'planned', 'in_progress', 'waiting', 'done'}
cards = [c for c in api("kanban-list", "--json") if not c.get('archived_at')]
hits = [c for c in cards if c.get('status') not in COVERED]
print(f'Nem fedett státusz: vizsgált={len(cards)}, találat={len(hits)}' + ('' if cards else ' (nem tudott mérni)'))
for c in hits:
    age = (time.time() - (c.get('updated_at') or 0)) / 86400
    print(c['id'][:8], '|', c.get('status'), '|', round(age, 1), 'napja nem mozdult |', (c.get('title') or '')[:50])
PY
   ```
   **Ha van találat:** a kör jelentésébe ID-vel, státusszal és korral kerüljön bele, és Telegramon is
   menjen ki (7. pont), mert ezekre a kártyákra a stuck- és a
   delegálatlan-mérés nem érvényes. **Ha 0:** a jelentésben is 0-ként szerepeljen, ne maradjon ki,
   különben nem látszik, hogy a lépés lefutott. A `COVERED` halmazt csak akkor bővítsd, ha
   az új státuszt egy detektor ténylegesen méri, különben a bővítés újra elrejti a kártyát.
   Jelentsd: vizsgált=N,találat=K,0→nemmért.

6b. **ELŐRE-DATÁLT CÍM-BÉLYEG detektor** (2026-08-25-én vezetve be, mert a hiba negyedszer fordult elő):
   a kártyacímbe írt óra BECSÜLT lehet, és hosszú munkamenetben MONOTON NÖVEKVŐ eltérést halmoz
   (mért eset: 17 kártya, +16 perctől +189 percig). A `updated_at` hiteles, a címbe másolt idő nem --
   ez denormalizálás, és a másolat el tud csúszni.
   ```bash
python3 -I - <<'PY'
import datetime, json, re, subprocess, time
API = ["bash", "{{INSTALL_DIR}}/scripts/marveen-api.sh"]
def api(*args):
    r = subprocess.run(API + list(args), capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise SystemExit(f"HIBA: {' '.join(args)} -> rc={r.returncode} {r.stderr.strip()[:200]}")
    return json.loads(r.stdout)
# FONTOS: a mintának a 'HH:1x' alakra IS illeszkednie kell, különben néma nulla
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
probe = {'id': 'KONTROLL', 'title': '2026-01-15 11:2x kontroll', 'updated_at': int(time.mktime((2026, 1, 15, 10, 0, 0, 0, 0, -1)))}
if not drift(probe):
    raise SystemExit("HIBA: a minta a kontroll-címet sem találja, a nulla nem mért")
cards = api("kanban-list", "--json")
hits = [(c, drift(c)) for c in cards if drift(c)]
print(f'Cím-bélyeg: vizsgált={len(cards)}, találat={len(hits)}, kontroll=rendben' + ('' if cards else ' (nem tudott mérni)'))
for c, (claim, real, d) in hits:
    print(c['id'], '| cim allit', claim, '| valodi', real, '| +%d perc' % d)
PY
   ```
   **Ha van találat:** a kör NEM javít, csak jelez: a jelentésbe a darabszám és a kártya-azonosítók
   kerülnek, a cím javítása kézi (a kártya felelőse vagy a tulajdonos dönt róla). Ok: a dashboard a cím
   bármely valódi változásakor az `updated_at`-ot is a módosítás idejére állítja (és a szülő-láncot meg a
   mező-történetet is írja), tehát "a címet javítom, az `updated_at`-ot nem mozdítom" az API-n nem
   lehetséges: a javított cím az írás pillanatában megint eltérne a frissült `updated_at`-tól, és a kártya
   tévesen frissnek látszana a kor-alapú detektoroknak. A kommenteket se írd át -- a történet maradjon
   olvasható.
   **Kontroll, hogy a nulla ne legyen vak:** a blokk minden futáskor egy beépített, rögzített
   kontroll-címen is lefuttatja a mintát (kártyát nem ír); ha az nem találat, `HIBA:` sorral megáll, és a
   lépés `nemmért`.
   Jelentsd: vizsgált=N,találat=K,0→nemmért.


7. **Telegram csak akkor írj ha** (az első két feltételt a saját blokkja SZÁMOLJA, ne fejben döntsd el; mindkettő az
   előző `last_audit_at`-hoz mér, ezért az 5. lépés state-írása ELŐTT futtasd őket):
   - **3+ SZÁMÍTÓ beakadt task van (kritikus).** Nem minden beakadt kártya számít. A fő-ágens ({{MAIN_AGENT_ID}})
     saját beakadt kártyáját a 4. lépés eleve nem pingeli, és az jellemzően a tulajdonosra vár: ha beleszámítana,
     a feltétel minden körben ugyanarra a listára tüzelne, és a riasztást senki nem olvasná el. A számlálásba az a
     beakadt kártya megy, amelyik NEM a fő-ágensé, VAGY az előző audit óta vált beakadttá (új). A fő-ágens régi
     beakadt kártyái csak a jelentésbe kerülnek; róluk a fő-ágens maga dönt még ebben a körben (lásd a Buktatókat).
     ```bash
python3 -I - <<'PY'
import json, subprocess
API = ["bash", "{{INSTALL_DIR}}/scripts/marveen-api.sh"]
def api(*args):
    r = subprocess.run(API + list(args), capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise SystemExit(f"HIBA: {' '.join(args)} -> rc={r.returncode} {r.stderr.strip()[:200]}")
    return json.loads(r.stdout)
PLANNED_DAYS,ACTIVE_DAYS=7,3  # ugyanaz a ket szam, mint a hivasban (es a 3. lepesben)
GRACE=900  # a state a futas VEGEN irodik, a meres elobb fut: a ketto koze eso valtas kulonben sosem lenne uj
MAIN='{{MAIN_AGENT_ID}}'.strip().lower()
try: last=int(json.load(open('{{INSTALL_DIR}}/store/kanban-audit-state.json')).get('last_audit_at') or 0)
except Exception: last=0
d=api("kanban-stuck", "--planned-days", "7", "--active-days", "3", "--json")
counted=[]; own_old=[]
for c in d['stuck']:
    limit=(ACTIVE_DAYS if c['status'] in ('in_progress','testing') else PLANNED_DAYS)*86400
    new=last>0 and c['last_activity']+limit>=last-GRACE  # az elozo auditkor meg nem volt beakadt
    own=(c.get('assignee') or '').strip().lower()==MAIN
    (own_old if own and not new else counted).append(c)
print(f"Beakadt-riasztás: vizsgált={d['examined']}, beakadt={len(d['stuck'])}, számít={len(counted)}, fő-ágens régi={len(own_old)}" + ('' if d['examined'] else ' (nem tudott mérni)') + ('' if last else ' (első futás: nincs előző audit, az új nem mérhető)'))
for c in own_old:
    print('  csak jelentés:', c['id'], '|', c['status'], '|', c['idle_days'], 'nap |', c['title'])
print('OWNER ALERT: yes (3+ számító beakadt)' if len(counted)>=3 else 'OWNER ALERT: no')
PY
     ```
   - **ÚJ blokker (waiting > 48h).** Az "új" a lényeg, nem a 48 óra: a `waiting` kártyák hosszan állnak (a
     tulajdonosra, külső emberre, hardverre várnak), tehát a puszta "48 óránál régebbi waiting" feltétel minden
     körben ugyanazokat jelentené. Csak az a kártya számít, amelyik az ELŐZŐ audit óta LÉPTE ÁT a 48 órát; így
     minden kártya egyszer szól, a többi körben csak a szám megy a jelentésbe. A kort a `last_status_at`-ből
     mérd (mióta áll ebben az oszlopban), ne az `updated_at`-ből: azt egy komment is frissíti (lásd a Buktatókat).
     ```bash
python3 -I - <<'PY'
import json, subprocess, time
API = ["bash", "{{INSTALL_DIR}}/scripts/marveen-api.sh"]
def api(*args):
    r = subprocess.run(API + list(args), capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise SystemExit(f"HIBA: {' '.join(args)} -> rc={r.returncode} {r.stderr.strip()[:200]}")
    return json.loads(r.stdout)
H48=48*3600
GRACE=900  # mint fent: a meres es a state-iras koze eso atlepes ne vesszen el (inkabb ketszer, mint soha)
try: last=int(json.load(open('{{INSTALL_DIR}}/store/kanban-audit-state.json')).get('last_audit_at') or 0)
except Exception: last=0
now=int(time.time())
w=[c for c in api("kanban-list", "--json") if c.get('status')=='waiting' and not c.get('archived_at')]
since=lambda c: c.get('last_status_at') or c.get('updated_at') or 0
old=[c for c in w if now-since(c)>H48]
new=[c for c in old if last>0 and since(c)+H48>=last-GRACE]  # az elozo auditkor meg 48 oran belul volt
print(f'Waiting > 48h: vizsgált={len(w)}, 48h felett={len(old)}, új={len(new)}' + ('' if w else ' (nem tudott mérni)') + ('' if last else ' (első futás: nincs előző audit, az új nem mérhető)'))
for c in new:
    print(' ', c['id'], '|', (c.get('assignee') or '-'), '|', round((now-since(c))/3600.0,1), 'h |', c['title'])
print('OWNER ALERT: yes (új blokker)' if new else 'OWNER ALERT: no')
PY
     ```
   - Detektorral nem fedett státuszú kártya (6a): ugyanarról a kártyáról naponta legfeljebb egyszer, a többi körben csak a jelentésben
   - **TULAJDONOSRA VÁRÓ KEMÉNY BLOKKOLÓ, státusztól és kortól függetlenül.**
     A fenti két küszöb szűk, mert mindkettő ÁLLAPOTOT vagy KORT néz, a
     blokkoló viszont lehet friss és lehet `planned` is. 2026-08-11: egy
     kártya arról, hogy elfogyott egy szolgáltató előrefizetett kerete és
     minden hívás 429-cel tér vissza, `planned` státuszban, 100 perce
     létezett, tehát SEM a "3+ beakadt", SEM a "waiting > 48h" nem fogta meg.
     Közben négy szálat állított meg, és csak a tulajdonos tudta feloldani,
     mert számlázás.
     A szabály: ha egy kártya (a) kemény megállást ír le, (b) az assignee-je a
     tulajdonos, vagy a leírása szerint csak ő tudja elvégezni, és (c) nem
     látszik, hogy szólt volna neki bárki, akkor kimegy Telegramon.
     A (c) ellenőrzése: nézd meg, kérte-e valaki inter-agent üzenetben a
     továbbítást, és fusd át a saját kimenő üzeneteidet
     (`bash {{INSTALL_DIR}}/scripts/marveen-api.sh messages-list {{MAIN_AGENT_ID}} --limit 200`, régebbre
     `--before <a lap legrégebbi id-je>`). Ha kétséges, inkább
     szólj: a kétszer elmondott blokkoló olcsóbb, mint a négy órát álló flotta.
   - Egyébként csendben (heartbeat-stílus)

## Buktatók

A buktatók részletes listája: `~/.claude/scheduled-tasks/kanban-audit/references/kanban-audit-buktatok.md`.

## Ellenőrzés
- A state-fájl frissült a futás végén.
- Inter-agent message-ek sikeresek (`OK id=<n>` a kimenetben).
