---
name: kanban-audit
description: 4 óránkénti kanban-tábla audit. Tisztítás (7+ napos done archiválás) + beakadt task-ok számon kérése (megkezdett, azóta nem mozdult -> ping az assignee-nek).
---

# Kanban 4 órás audit

## Mikor fut
- 8:00, 12:00, 16:00, 20:00 (kanban-audit cron 0 8,12,16,20)

## Autonómia-szint (config-vezérelt, KÖTELEZŐ ELŐSZÖR)

Olvasd be `grep`-pel, KÜLÖN Bash-hívásban (a db-write-gate a fájl útját python3-nak átadó parancsot tiltja, `jq` pedig
nincs telepítve egy átlagos Linux gépen); a kulcs alatti `"level"` sor a szint:
```bash
grep -A4 -E '"(kanban_archive_done|kanban_stuck_nudge)"' "{{INSTALL_DIR}}/store/autonomy-config.json"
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
   Ha ez a fájl hiányzik, hagyd ki a lépést, és a jelentésben nevezd meg a lépést és a fájlt; fejből ne pótold.

4c. **KIKÜLDÉS-DETEKTOR A FRISS KÁRTYÁKRA** (AUDITKIKULD823; a lekérdezés és az esetek a referenciafájlban): `~/.claude/scheduled-tasks/kanban-audit/references/kanban-audit-step4c-kikuldes.md`.
   **KÖTELEZŐ beolvasni és lefuttatni minden körben**: azt a kártyát fogja meg, ami MA keletkezett, megnevezett
   flotta-gazdája van, és sosem lett kiküldve neki. Ezt a másik három háló nem látja.
   Ha ez a fájl hiányzik, hagyd ki a lépést, és a jelentésben nevezd meg a lépést és a fájlt; fejből ne pótold. A szabályai:
   - A nulla találat önmagában nem bizonyíték: naponta egyszer (a 08:00-s körben) `KIKULD_TELJES=1`-gyel, a teljes
     nyitott halmazon is futtasd. Ha ott sem talál semmit, a műszer a hibás.
   - Találat esetén előbb nézd meg a kártya kommentjeit (`kanban-comments <id>`), utána küldd ki a gazdájának, és írj a
     kártyára gépi kommentet, hogy a kiküldés az auditból lett pótolva.
   - A lelet a friss kártya megnevezett gazdával, nem a darabszám: a régi `planned` halmazon a nulla üzenet a várt állapot.
   Jelentsd: vizsgált=N,találat=K,0→nemmért.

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

6b. **ELŐRE-DATÁLT CÍM-BÉLYEG detektor** (a lekérdezés és a magyarázat a referenciafájlban): `~/.claude/scheduled-tasks/kanban-audit/references/kanban-audit-step6b-cimbelyeg.md`.
   **KÖTELEZŐ beolvasni és lefuttatni minden körben**: azt a kártyát keresi, amelynek a címébe írt óra későbbi, mint a
   kártya `updated_at` ideje. Ha van találat, a kör NEM javít, csak jelez (darabszám és kártya-azonosítók); a címet és
   a kommenteket ne írd át. Ha a beépített kontroll nem talál, a blokk `HIBA:` sorral megáll, és a lépés `nemmért`.
   Ha ez a fájl hiányzik, hagyd ki a lépést, és a jelentésben nevezd meg a lépést és a fájlt; fejből ne pótold.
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
