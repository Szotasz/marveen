# Kanban + automatikus feladat-bontás

> Minden feladat egy kártyán él. Ha bedobsz egy nagy célt, az asszisztens magától részfeladatokra bontja.

---

## 🎯 Mit tud / miért érdekes

Nem kell mikromenedzselni a flottát — ez a kanban-rendszer lényege. Ha odadobsz egy nagy, homályos célt ("csináljuk meg X-et"), az ügynök magától részfeladat-hierarchiára bontja, kiosztja a megfelelő felelősnek, és nyomon követi. Te a végeredményt és a mérföldköveket látod, nem a belső lépéseket.

Két dolog teszi különlegessé:

1. **Automatikus bontás:** az LLM egy feladatból kártyák hierarchiáját csinálja (`parent_id`-vel összekötve), amit jóváhagyhatsz vagy finomíthatsz — nem kell fejből tartani a teendők sorát.
2. **Önjáró audit:** 4 óránként a rendszer maga átnézi a táblát — archiválja a régi lezárt kártyákat, és számon kéri a beakadt feladatokat a felelősön. Nem neked kell kopogtatni, hogy "na, hogy áll az a dolog?"

**Kuriózum:** a kártyák és státuszok automatikusan bekerülnek minden ügynök kontextusába. Nem kell külön tájékoztatni senkit arról, "hol tartunk" — mindenki látja a teljes képet, és ott folytatja, ahol a másik abbahagyta.

---

## 🛠 Hogyan működik

### Tárolás

SQLite (`store/`): `kanban_cards` (id, title, status, project, work_kind, priority, assignee, sort_order, archived_at, időbélyegek) + `kanban_comments` (kártya-szintű napló).

- **Státuszok:** `planned`, `in_progress`, `waiting`, `testing`, `done`
- **Prioritások:** `low`, `normal`, `high`, `urgent`
- **`test_steps`:** a tesztelő számozott, rövid lépései. Külön mező, nem a `description` egy bekezdése, mert a kettő más kérdésre válaszol: a leírás az, hogy MI a feladat, ez pedig az, hogy hogyan ellenőrizhető. A `POST`/`PUT` ugyanúgy írja, mint a többi mezőt, a dashboard a kártya-részletekben külön blokkban mutatja, és `testing` státuszban kiemeli.

### Automatikus bontás

Új nagy feladatnál egy LLM-hívás (headless `claude -p` a meglévő előfizetésen át, nem külső API-kulcs) részfeladat-hierarchiát javasol `parent_id`-vel összekötött kártyákként. A felhasználó/orchestrator jóváhagyja, finomítja vagy elveti.

### 4 órás audit

Ütemezett feladat (8/12/16/20 órakor) egy állapot-fájlra (`last_audit_at`) támaszkodva:
1. 7+ napos lezárt kártyák archiválása.
2. Beakadt feladat = `in_progress`, ami az előző audit óta nem mozdult (`updated_at < last_audit_at`) → a felelős ügynöknek üzenet.
3. A viselkedést a [fokozatos autonómia](heartbeat-autonomy.md) szintje szabályozza (3: magától; 2: javasol; 1: csak jelez).

### Kanban-first munkamód

Minden projekt-feladat kártyán fut: az orchestrator kártyaként rögzíti, onnan delegálja a felelős ügynöknek (`assignee`), aki ott státuszol és kommentál vissza. A meta-feladatok (pl. maga az audit) nem kerülnek kártyára.

### Ébresztés kihagyása (`KANBAN_DISPATCH_SKIP_AGENTS`)

Az `in_progress`-re húzás alapból felébreszti a kártya felelősét. Ha ezt egy ügynöknél nem szeretnéd (például azért, mert maga osztja tovább a munkát, vagy mert a feladatát más kézbesíti), vedd fel a nevét a `KANBAN_DISPATCH_SKIP_AGENTS` listába (vesszővel elválasztva, `.env` vagy a Beállítások oldal, újraindítás nem kell). A lista alapból üres, és üresen semmi nem változik. A névegyeztetés ugyanúgy megy, mint a felelősnél (kis- és nagybetű mindegy). A Beállítások oldalon csak betűkből, számokból, `_`, `.` és `-` jelekből álló név menthető; ha a fő ügynök megjelenített neve ettől eltér, írd be helyette a fő ügynök azonosítóját. A közvetlenül a `.env`-be írt értéket a rendszer nem ellenőrzi: egy szabálytalan elem (például a belsejében szóközt tartalmazó név) egyetlen névnek számít, amely egyik ügynökkel sem egyezik, ezért a kihagyni szánt ügynök továbbra is felébred. A rendszer a mozgatás pillanatában olvassa be az értéket. A lista nem visszamenőleges: a már felébresztett kártyára nincs hatása, és a lista ürítése után egy kihagyott, még `in_progress` kártya a következő mozgatáskor egyszer felébreszti a felelősét. A kihagyás nem jelöli a kártyát felébresztettnek, ezért egy későbbi átadás után az új felelőst a mozgatás egyszer felébreszti. A kihagyott ügynök leállt sessionje nem ad "nem kézbesült" riasztást. A feloldási értesítést (`[Kanban feloldva #…]`) a lista nem érinti. Egy elírt, de szabályos nevet a rendszer elfogad, a név pedig hatástalan marad.

### Foglalás (claim), feloldás, lezárási bizonyíték

Az `in_progress`-re húzás nem akadályozza meg, hogy két ügynök ugyanazt a kártyát vegye fel (ketten is láthatják szabadnak). Ahol erre garancia kell, ott van egy atomi foglalás. Ez opt-in, alapból ki van kapcsolva: a `KANBAN_CLAIM_LOCK=1` kapcsolja be (`.env` vagy a Beállítások oldal, újraindítás nem kell). Kikapcsolva a `/claim` és a `/release` 404-et ad (`reason: "claim_lock_disabled"`), `claim_warning` nem jön, és semmi nem kéri, hogy az ügynök foglaljon, mielőtt dolgozik. Bekapcsolva az `in_progress`-re húzott kártya kiosztó üzenete a munka előtti lépésként tartalmazza a foglaló hívást.

```
POST /api/kanban/:id/claim    {"agent":"NEV","ttl_seconds":7200}  -- 200 foglalva/megújítva, 409 más foglalja (a válasz megnevezi, ki és meddig)
POST /api/kanban/:id/release  {"agent":"NEV"}                     -- 200 elengedve (released: true|false), 409 ha más tartja; {"force":true} operátori felülírás
```

- A foglalás egyetlen feltételes UPDATE (compare-and-set), így párhuzamos kérésekből pontosan egy nyer.
- Lejárat: alapból 2 óra (`ttl_seconds`: 60 és 86400 között). A lejárt foglalást bárki átveheti; az átvételről rendszer-komment kerül a kártyára. Ugyanaz az ügynök újra foglalva megújítja.
- Bármely úton (API, drag, nyers SQL) elengedi a foglalást (trigger): a `done`, az archiválás, a `waiting`-be vagy `testing`-be lépés, és ha az `assignee` a foglalótól eltérő névre változik (átadás). Az `in_progress`-en belüli mozgás és a megújítás megtartja.
- A `GET /api/kanban` kártyáin látszik: `claimed_by`, `claimed_at`, `claim_expires_at`. Ezeket PUT nem írja.

Függőség-alapú feloldás: ha egy kártya a move/PUT útján `done` lesz, minden `waiting` kártya, amelynek ez volt az utolsó nyitott blokkolója (`/api/kanban/:id/blockers`), visszakerül `planned`-be, automatikus kommenttel. A válasz `unblocked` mezője listázza őket.

Lezárási bizonyíték (puha kapu): ha a kártya a move/PUT útján úgy lesz `done`, hogy az utolsó `in_progress` óta nincs rajta nem-`system` komment (ha sosem volt `in_progress`, a létrehozása óta), a válasz `evidence_warning` mezőt kap. A mozgatás ettől még sikeres. Bekapcsolt foglalásnál, ha egy másik ügynök által foglalt kártyát húznak `in_progress`-re, a válasz `claim_warning` mezőt kap.

A feloldás (`waiting` -> `planned`, a válasz `unblocked` mezője) és a lezárási bizonyíték CSAK ebben a két HTTP-útvonalban él (`POST /api/kanban/:id/move` és `PUT /api/kanban/:id`), nem a `moveKanbanCard`-ban és nem triggerben. Van egy harmadik belépési pont, a `POST /api/kanban/:id/notify-unblocked`, amelyet a kártya-szkript (`scripts/kartya-es-ertesites.py`) hív meg, miután közvetlenül az SQLite-ban lezárt egy kártyát. Ugyanazt a feloldási értesítést futtatja, mint a két útvonal: rendszer-kommentet minden felszabadult kártyára, és ahol a kiosztási szabályok engedik, üzenetet (a címzettekről a `src/kanban-dispatch.ts` `resolveKanbanDispatch` függvénye dönt). Nem teszi át a `waiting` kártyát `planned`-be, és `evidence_warning` sem keletkezik rajta. Nem `done` kártyára 409 a válasz. Ami úgy zár le egy kártyát, hogy a három közül egyiket sem hívja (egy későbbi belső hívó, vagy egy szkript, ami közvetlenül az SQLite-ot írja), az nem küld feloldási értesítést, nem old fel függő kártyát, és `evidence_warning` sem keletkezik. Ami csak a `notify-unblocked`-ot hívja, az megkapja az értesítést, de a `planned`-be való visszakerülést és az `evidence_warning`-ot nem: a visszakerüléshez a kártyát a `/move` vagy a PUT útján kell lezárnia, vagy magának kell `planned`-be tennie a várakozó függő kártyáit, az `evidence_warning` pedig csak ezen a két útvonalon keletkezik. (A foglalás elengedése ettől eltér: azt trigger végzi, bármelyik úton.)

### Hozzáférés

Közvetlen SQLite, vagy a dashboard kanban-felülete. A kártya-állapot minden ügynök kontextusába automatikusan bekerül.

### Szereptábla: ki milyen lapot kaphat

A `store/szereptabla.json` a gazda fájlja: ügynökönként megmondja, milyen munkafajtát melyik projekten végezhet. Fájl nélkül semmi nem változik, minden lap úgy megy, mint eddig.

```json
{
  "mod": "figyelmeztet",
  "munkafajtak": ["kód", "átnézés", "szöveg"],
  "projektek": ["projekt-egy", "projekt-kettő"],
  "ugynokok": {
    "agent-a": { "munka": { "kód": ["projekt-egy"], "átnézés": ["*"] }, "megjegyzes": "..." },
    "agent-b": { "munka": {} }
  }
}
```

- **`mod`:** `figyelmeztet` esetén a lap átmegy, és egy gépi komment kerül rá (`[SZEREP-FIGYELMEZTETÉS]`, laponként és szövegenként egyszer). `megállít` esetén a lap nem jön létre, illetve nem változik.
- **`"*"`** minden projektet jelent, a projekt nélküli lapot is. Az üres `munka` azt jelenti, hogy az ügynök nem kaphat lapot. Ugyanez áll arra az ügynökre, aki a fájlban nem szerepel. Aki nem ügynök (ember, külső szerző), azt a szabály nem érinti.
- **Mikor néz rá a lapra:** új lapnál, új felelősnél, munkafajta- vagy projektváltásnál, `in_progress`-be lépéskor, és amikor egy lezárt vagy archivált lap újra megnyílik. A cím, a komment, a lezárás és a futó munka nem számít.
- **Hol él:** az adatbázis triggereiben (`src/kanban-roles.ts`), ezért minden írásra érvényes: az API-ra, a kártya-szkriptre és a kézi SQL-re is.
- **Változás:** a dashboard néhány másodpercen belül betölti a fájlt. Hiányzó vagy hibás fájlnál a korábban betöltött tábla marad érvényben. A hiba a naplóban és a `GET /api/kanban/roles` `problem` mezőjében látszik.

**Az API-n** a `work_kind` és a `project` a létrehozásnál, a `PUT`-nál és a `/move`-nál is megadható. Az elutasítás `409`: `{"error": "...", "reason": "role_refused", "allowed": [...], "kinds": [...]}`, az `allowed` azokat sorolja fel, akik a lapot megkaphatják.

**A kártya-szkriptben** ugyanez a `--work-kind` és a `--project`. Elutasításnál semmi nem íródik, és új lapnál a szkript kiír egy kész parancsot, amely felelős nélkül veszi fel a lapot (`--nincs-felelos`). A figyelmeztetések listája: `python3 scripts/kartya-es-ertesites.py --szerep-figyelmeztetesek`.

**Kivétel egy lapra:** ha egy ügynöknek olyan lapot kell megkapnia, amelyet a tábla nem enged, a kivételt a gazda adja meg a Gromzo-appban. A kérés: `bash scripts/marveen-api.sh role-exception-request <kérő> <lap-azonosító> <ügynök> <indok-fájl>` (`POST /api/role-exceptions`), és csak olyan nyitott lapra megy, amelynek van munkafajtája. A jóváhagyás után a szerver írja be a kivételt, és kommentet tesz a lapra. A kivétel egy ügynökre és egy lapra szól, a lap lezárásáig, a tábla nem változik. Ha a lap címe, felelőse, munkafajtája vagy projektje a kérés óta megváltozott, a kivétel nem jön létre. A már beírt kivétel a munkafajtához és a projekthez kötött: ha valamelyik megváltozik, nem érvényes. A címhez nem kötött, egy később átírt című lapon is él a lap lezárásáig. Gromzo nélküli telepítésen kivétel nem kérhető: ott a táblát kell módosítani.

**A gép által felvett lap** (ötletből készült lap, részfeladat, flotta-átvétel) nem vész el: ha a felelős nem kaphatja meg, felelős nélkül jön létre, és egy komment megmondja, kié lett volna, és miért nem lehet az övé. A részfeladat a szülő munkafajtáját és projektjét örökli.

### Kártya-előzmények

Két, csak hozzáírt tábla rögzíti, mi változott egy kártyán, és ki változtatta (a kérés `actor` mezője):

- `kanban_card_events`: valódi státusz-átmenetenként egy sor (`from_status`, `to_status`); a `/move` útvonal és a `PUT /api/kanban/:id` is írja. Olvasása: `GET /api/kanban/:id/events`.
- `kanban_card_field_events`: a `due_date`, az `assignee`, a `priority` vagy a `work_kind` valódi változásánként egy sor a `PUT /api/kanban/:id` útján, a `work_kind`-nál a `/move` útján is (`field`, `old_value`, `new_value`, szövegként; `null`, ha a mező üres volt vagy üres lett). A változatlanul visszaküldött érték nem ír sort. Olvasása: `GET /api/kanban/:id/field-events`.

Mindkét írás (`PUT /api/kanban/:id` és `POST /api/kanban/:id/move`) `actor`-a szöveg vagy `null`; más típust 400-zal utasít el, mielőtt bármit írna, és az írás a soraival egy tranzakció. Az üres vagy csak szóközből álló actor hiányzónak számít: ilyenkor a dashboard-munkamenet felhasználója kerül a sorba, a tokenes hívóé névtelen (`null`) marad.

A `POST /api/kanban/:id/move` opcionálisan `expected_status`-t is elfogad (compare-and-set). Ha meg van adva, a mozgatás csak akkor történik meg, ha a kártya aktuális státusza ezzel egyezik, az ellenőrzés és az írás egyetlen utasítás; különben semmi nem változik, és a válasz 409 `{error: "status_conflict", current_status, expected_status}`. Ismeretlen `expected_status` érték 400, hiányzó kártya továbbra is 404, a mező nélkül pedig a mozgatás feltétel nélküli, mint eddig.

A kettő szándékosan külön tábla: a `kanban_card_events` minden olvasója (köztük a beakadt kártyák jelzése és a státusz-kor lekérdezései) az ottani sort státusz-átmenetnek veszi. A flotta-átvitel a `kanban_card_events`-et átviszi, a `kanban_card_field_events`-et nem.

### WIP-limit (folyamatban lévő kártyák korlátja) -- technikai részletek

Minden kanban-oszlophoz beállítható egy maximális kártyaszám (Work In Progress limit). Ha a limit be van állítva, az oszlopfejlécben lévő kártyaszámláló `count/limit` formátumra vált, és a kihasználtság alapján változtatja a színét:

| Szint | Feltétel | Megjelenés |
|-------|---------|-----------|
| ok | < `WARN_PCT`% | sötétszürke, animáció nélkül |
| warn | >= `WARN_PCT`% (alapért. 80%) | sárga |
| full | pontosan 100% | narancs + enyhe pulzálás |
| over | > limit | piros + erős pulzálás + 10% méretnövekedés |

A badge az oszlopfejlécben lévő meglévő kártyaszámlálóba épül bele -- nincs külön HTML-elem.

**Konfigurációs kulcsok (`.env`):**

```
KANBAN_WIP_PLANNED=0        # 0 = korlát nélkül
KANBAN_WIP_IN_PROGRESS=0
KANBAN_WIP_WAITING=0
KANBAN_WIP_DONE=0
KANBAN_WIP_WARN_PCT=80      # %-os küszöb a sárga szinthez
KANBAN_WIP_OK_COLOR=#6b7280
KANBAN_WIP_WARN_COLOR=#c9a000
KANBAN_WIP_FULL_COLOR=#d46b00
KANBAN_WIP_OVER_COLOR=#c53030
```

Adatfolyam: `src/config.ts` → `/api/marveen` (`kanbanWip` kulcs) → `window._marveen.kanbanWip` (frontend). A frontend statikus, nincs build lépés -- szerver HUP elegendő a limitek megváltoztatásához.

### Dashboard kanban felület

A webes dashboard (`http://localhost:3420`) kártyaszerkesztőjének főbb viselkedései:

- **Komment-szerző default:** az új komment szerzőjeként az elsődleges humán felelős jelenik meg előre kiválasztva (az `owner` típusú assignee), nem a bot.
- **Részfeladat hozzáadás:** szülő-kártyánál (nem részfeladatnál) „Új részfeladat" form jelenik meg. Az új részfeladat a szülő aktuális státuszát örökli. `done` státuszú szülőhöz nem lehet részfeladatot hozzáadni.
- **Részfeladat törlés:** részfeladatok soránál Törlés gomb jelenik meg, megerősítő párbeszéddel. `done` státuszú szülőnél a gomb nem jelenik meg.
- **Szülő-feladat szerkesztése:** részfeladat részletező nézetében (`planned` és `waiting` státusznál) legördülő menüből a szülő-hozzárendelés módosítható vagy leválasztható. A menü a szülőt a kártya-tulajdonságok sorában mutatja, teljes szélességben.

### Beakadt kártyák vizuális jelzése

Minden nem lezárt kártyán automatikusan megjelenik, ha a kártya régóta nem mozdult:

**Bal oldali színes csík** -- az első ránézésre feltűnik:

| Szín | Mit jelent |
|------|-----------|
| Sárga | 1 napja nem változott -- érdemes szemmel tartani |
| Narancs | 3 napja nem változott -- hamarosan beavatkozást igényel |
| Piros (villog) | 1 hete nem változott -- beakadt, azonnali figyelem kell |

**Homokóra + napszámláló** (jobb felső sarok) -- pl. `⏳ 4d` = 4 napja nem mozdult. Hover-re megjelenik a pontos időpont, amikor utoljára változott.

A `done` státuszú kártyákon nem jelenik meg semmilyen jelzés -- csak az aktív feladatok öregszenek.

**Mire figyelj?** Ha a kanban táblán sok piros vagy narancs kártyát látsz, azokat érdemes sorban megnézni: vagy beakadt a feladat (az ügynök nem kapta meg, vagy elakadt), vagy le kell zárni, vagy törölni.

### Kártya-öregedés -- technikai részletek

A dashboard minden nem-lezárt (`done` kivételével) kártyán kiszámítja az öregedési szintet a `updated_at` unix timestamp alapján.

**Három szint, mindkettő egyszerre jelenik meg:**

| Szint | Default küszöb | Bal csík + jelvény |
|-------|---------------|-------------------|
| `warn` | 24 h | sárga |
| `caution` | 72 h | narancs |
| `critical` | 168 h (7 nap) | piros, pulzál |

**Megjelenítés:**
- Bal 3px csík (`border-left`) -- felülírja a prioritás-csíkot, `--card-aging-color` CSS custom property-vel.
- Jobb felső `⏳ Xd` / `⏳ Xh` jelvény -- hover tooltip pontosan mikor módosult.
- Kritikus szintnél enyhe CSS `animation: aging-pulse` a jelvényen.
- `done` kártyákon nem jelenik meg semmilyen jelző.

**Konfiguráció (`.env`):**

```
KANBAN_AGING_WARN_H=24
KANBAN_AGING_CAUTION_H=72
KANBAN_AGING_CRITICAL_H=168
KANBAN_AGING_WARN_COLOR=#c9a000
KANBAN_AGING_CAUTION_COLOR=#d46b00
KANBAN_AGING_CRITICAL_COLOR=#c53030
```

Értékek forrása: `src/config.ts` → `/api/marveen` (`kanbanAging` kulcs) → `window._marveen.kanbanAging` (frontend). A frontend statikus (`web/app.js`), nincs build lépés a küszöb-értékek frissítésekor -- szerver HUP elegendő.

### Oszloponkénti WIP-limit

A WIP-limit (Work In Progress limit) megmutatja, ha egy oszlop túlterhelt -- azaz több aktív feladat van benne, mint amennyit célszerű egyszerre kezelni.

**Mit látsz az oszlopfejlécben?**

Minden oszlop tetején egy kerek badge jelzi az aktuális állapotot, pl. `4/5` (4 kártya van, a limit 5). A badge színe a kihasználtság szerint változik:

| Badge | Mit jelent |
|-------|-----------|
| Szürke | Bőven van hely, minden rendben |
| Sárga | Közeledik a limit -- érdemes figyelni |
| Narancs | Egy lépésre a limittől -- új kártyát ne tegyél ide |
| Piros, villog | Túllépve -- az oszlop túlterhelt, oldj meg valamit mielőtt újat veszel fel |

**Mire figyelj?**

Ha egy oszlop piros badge-dzsel villog, ne vegyél fel oda új feladatot. Először zárj le vagy helyezz át egy meglévőt. A limit nem tiltja meg az új kártyák felvételét -- figyelmeztetés, nem zár.

**Hogyan állítható a limit?**

A WIP-limit oszloponként konfigurálható a `.env` fájlban (részletek a technikai dokumentációban). Ha az oszlopnak nincs beállított limitje, a badge nem jelenik meg.
### Sávos nézet (Swimlane)

A swimlane nézet vízszintes sávokra bontja a táblát, hogy egy nagy oszlop helyett azonnal lásd, kinél vagy milyen prioritású kártyák torlódnak.

**Mit látsz?**

Csoportosítás bekapcsolásakor a kártyák oszlopok helyett (vagy azokon belül) vízszintes sávokba rendeződnek. Minden sáv elején egy "ragadó" (a görgetésnél mindig látható) fejléc áll:

- a felelős avatarja és neve (ha felelős szerint csoportosítasz), vagy a prioritás címkéje (ha prioritás szerint),
- a sávban lévő kártyák száma,
- egy kis nyíl (chevron) ikon, amivel a sáv összecsukható.

**Csoportosítás váltása**

A tábla feletti vezérlőben választhatsz, mi szerint bontsa sávokra a rendszer a kártyákat:

- **Felelős szerint** -- minden felelőshöz egy sáv, így egy pillantással látod, kinél mennyi van folyamatban.
- **Prioritás szerint** -- a kártyák `low`/`normal`/`high`/`urgent` sávokba kerülnek, így a sürgős feladatok nem tűnnek el a tömegben.

A választás a böngésződben megmarad, nem kell minden megnyitásnál újra beállítani.

**Sáv összecsukása**

Ha egy sáv jelenleg nem érdekes (pl. egy felelős minden kártyája lezárva), kattints a fejléc chevronjára -- a sáv összecsukódik, csak a fejléc (létszámmal) marad látható. Ugyanígy nyitható vissza.

**Mire jó?**

Nagy, sok kártyás táblánál a sima oszlopnézet könnyen átláthatatlanná válik. A swimlane nézet azonnal megmutatja a terheléseloszlást -- ha egy felelősnél (vagy egy prioritási szinten) feltorlódnak a kártyák, az első pillantásra látszik, mielőtt bele kellene olvasni mindegyikbe.

### Swimlane-ek -- technikai részletek

A kanban-tábla opcionálisan vízszintes sávokra (swimlane) bontható, két csoportosító mező közül választva: felelős (assignee) vagy prioritás. Alapállapotban (nincs csoportosítás) a tábla az 5 oszlopos elrendezést használja, változás nélkül.

**Felépítés csoportosított nézetben:**

Minden swimlane egy teljes szélességű sáv, amely a tábla mind az 5 státusz-oszlopát (tervezett/folyamatban/várakozik/tesztelés/kész) tartalmazza, de csak az adott csoportba tartozó kártyákkal. A swimlane előtt egy 44px magas fejléc-sáv jelenik meg:

- **Bal oldal:** 28px kör alakú avatar (a felelős típusa szerinti szín + kezdőbetű, vagy prioritás-szín jelölő, szöveg nélkül), majd a félkövér név/prioritás-címke.
- **Jobb oldal:** kártyaszám-badge (a swimlane összes kártyájának száma, az összes státuszban összesítve), majd egy chevron gomb (▼/▶) a sáv összecsukásához.

A fejléc `position: sticky` (top és left egyaránt), így vízszintes és függőleges görgetésnél is a látható területen marad. A swimlane-ek között 2px szaggatott elválasztó vonal van.

**Csoportosítás kulcsa:**

- **Felelős szerint:** a kártya `assignee` mezője alapján, a `/api/kanban/assignees` listával egyezés (kis- és nagybetű-érzéketlen), nem egyező vagy hiányzó felelős esetén "Nincs hozzárendelve" gyűjtő-sáv.
- **Prioritás szerint:** a kártya `priority` mezője alapján (`urgent` > `high` > `normal` > `low` sorrendben).

Az üres (kártya nélküli) swimlane-ek nem jelennek meg.

**Perzisztencia:**

A csoportosítás-választás `localStorage`-ban (`marveen.kanbanGroupBy` kulcs) tárolódik, így a felhasználó utolsó választása böngészőnkénti újratöltés után is megmarad, és felülírja a `.env`-ben konfigurált alapértéket. A sáv-összecsukás állapota viszont csak a böngészőlap memóriájában él (oldal-frissítésnél törlődik), a táblafrissítések (pl. kártya mozgatás, 30 másodperces auto-refresh) azonban nem törlik.

**Drag & drop:**

A meglévő kártyamozgatás logika (státusz + sorrend) swimlane-nézetben is működik, oszloponként -- a kártya az adott swimlane adott státusz-oszlopába húzható. Más swimlane-be húzás nem módosítja a kártya felelősét/prioritását, csak a státuszát.

**Konfigurációs kulcsok (`.env`):**

```
KANBAN_SWIMLANE_DEFAULT_GROUP=none         # none (alapért.) | assignee | priority
KANBAN_SWIMLANE_SEPARATOR_COLOR=           # üres = CSS alapszín (var(--border))
```

Adatfolyam: `src/config.ts` → `/api/marveen` (`kanbanSwimlanes` kulcs) → `window._marveen.kanbanSwimlanes` (frontend). A frontend statikus, nincs build lépés -- szerver HUP elegendő a beállítások megváltoztatásához.

### Gyors-szűrők és címkék

A kártyák elláthatók színes címkékkel, amik egyrészt vizuálisan csoportosítják a táblát, másrészt egy kattintással szűrhetők.

**Címke hozzáadása/levétele**

Nyiss meg egy kártyát, és a részletező nézet "Címkék" szekciójában:

- a legördülő menüből válassz egy meglévő címkét a kártyához rendeléshez,
- vagy hozz létre új címkét (név + szín a felkínált palettából),
- a hozzárendelt címkék mellett egy gombbal bármelyik levehető a kártyáról.

**Mit jelentenek a kártyák alján a pillék?**

Minden kártya alján legfeljebb 3 hozzárendelt címke jelenik meg hideg-tónusú "pilleként" (`#cimke-nev` formában, a címke saját színével). Ha egy kártyához 3-nál több címke van rendelve, a maradékot egy "+N" jelvény jelzi. Egy pillére kattintva azonnal rá is szűrhetsz -- a kártya összes többi, ugyanazzal a címkével ellátott kártyája is megjelenik a szűrt nézetben.

**Szűrés a fejléc chip-sorával**

A tábla feletti vezérlősorban minden létező címkéhez megjelenik egy chip, a saját színével és egy darabszámmal (hány kártyára illik a címke a jelenleg aktív többi szűrő mellett). Kattintásra a chip aktívvá válik, és csak az adott címkével ellátott kártyák látszanak. Több chip is kiválasztható egyszerre -- ezek "VAGY" kapcsolatban kombinálódnak (bármelyik kiválasztott címkével ellátott kártya megjelenik). Az × ikon egy aktív chipen levonja az adott szűrést, a "Szűrők törlése" gomb az összes aktív címke-szűrőt egyszerre üríti.

**Hogyan kombinálódik a többi szűrővel?**

A címke-szűrő a projekt- és felelős-szűrővel "ÉS" kapcsolatban van: a látható kártyáknak egyszerre meg kell felelniük a projekt-szűrőnek, a felelős-szűrőnek, ÉS legalább egy aktív címke-szűrőnek (ha van ilyen). Swimlane-nézetben a sávok már a megszűrt kártyahalmazból épülnek fel, így a két funkció zökkenőmentesen együttműködik.

A választott címke-szűrők a böngésződben megmaradnak, nem kell minden megnyitásnál újra beállítani.

### Gyors-szűrők és címkék -- technikai részletek

**Adatmodell:**

A címkék külön regiszterben élnek (`labels` tábla: `id`, `name`, `color`, `created_at`), és egy join táblán (`kanban_card_labels`: `card_id`, `label_id`, `created_at`) keresztül kapcsolódnak a kártyákhoz. Ez lehetővé teszi, hogy ugyanaz a címke több kártyán is szerepeljen, és egy helyen átszínezhető/átnevezhető legyen. Kártya vagy címke törlésekor a kapcsoló sorok tranzakcióban törlődnek, így nem marad árva join-bejegyzés.

A címke színe nem szabad szöveg: a `KANBAN_LABEL_COLORS` konfigurációs paletta egyik eleme lehet csak (szerver-oldali validáció, érvénytelen vagy hiányzó érték esetén a paletta első színére esik vissza). Ez biztosítja, hogy a szín-hozzárendelés egyetlen konfigurálható forrásból ered, nem egy kódba ágyazott leképezésből.

**API végpontok:**

```
GET    /api/kanban/labels              -- összes címke
POST   /api/kanban/labels              -- új címke ({ name, color })
PUT    /api/kanban/labels/:id          -- címke átnevezése/átszínezése
DELETE /api/kanban/labels/:id          -- címke törlése (+ minden kártya-kapcsolat)
GET    /api/kanban/:id/labels          -- egy kártya címkéi
POST   /api/kanban/:id/labels          -- címke hozzáadása a kártyához ({ labelId })
DELETE /api/kanban/:id/labels/:labelId -- címke levétele a kártyáról
```

A tábla-listázó `GET /api/kanban` minden kártyához becsomagolja a `labels` tömböt is, egyetlen bulk JOIN lekérdezéssel (nem N+1 kártyánkénti hívással), így a footer-pillek egyetlen körútból megkapják az adatot.

**Kártya-szerkesztő (CRUD UI):**

A kártya-részletező nézet "Címkék" szekciójában a hozzárendelt címkék eltávolítható pillékként jelennek meg, egy legördülő menü meglévő címkét ad hozzá, egy beágyazott form pedig új címkét hoz létre (név + paletta-színválasztó). A létrehozott címke azonnal hozzá is rendelődik a megnyitott kártyához.

**Gyors-szűrő (címke) chip-sor:**

A tábla feletti vezérlősorban, a projekt-szűrő mellett jobbra igazítva egy pill jelenik meg minden definiált címkéhez (`/api/kanban/labels` listából), a címke saját színével. Kattintásra a chip aktívvá válik (kitöltött szín + × ikon), és VAGY-kapcsolatban kombinálódik a többi aktív címke-chippel (több is kiválasztható egyszerre) -- ugyanaz a `kanbanLabelFilter` halmaz, amit a kártyák footer-pilljei is vezérelnek, csak két belépési ponttal. Minden chip mellett egy darabszám látható: hány kártya felelne meg ennek a címkének a JELENLEG aktív projekt/felelős szűrők mellett -- ez a szám független attól, hogy a chip maga aktív-e, így mindig informatív marad.

**Címke footer-pillek (kártyán):**

Minden kártya lábsorában megjelenik legfeljebb 3 hozzárendelt címke hideg-tónusú pilleként (`#címke-név` formátumban, a címke saját színével), a maradékot egy "+N" jelvény jelzi (nem kattintható). Egy konkrét pillére kattintás hozzáadja/leveszi az adott címkét az aktív címke-szűrőhöz -- ugyanazt a halmazt módosítva, amit a fejléc gyors-szűrő chip-sora is használ.

**Szűrő-kombináció szemantikája:**

Az összes szűrési dimenzió ÉS-kapcsolatban kombinálódik:

```
látható = projekt-szűrő ÉS felelős-szűrő ÉS (címke1 VAGY címke2 VAGY ...)
```

Egy üres címke-szűrő (nincs aktív címke kiválasztva) nem szűkít -- minden kártya megfelel ennek a dimenziónak. A swimlane-csoportosítás a már megszűrt kártyahalmazból dolgozik, így a gyors-szűrő és a swimlane-nézet automatikusan együttműködnek, külön integrációs kód nélkül. A vezérlősorban megjelenő "Szűrők törlése" gomb (csak akkor látható, ha legalább egy címke-szűrő aktív) üríti a halmazt.

**Perzisztencia:**

A címke-szűrő `localStorage`-ban tárolódik (`marveen.kanbanLabelFilter` kulcs, JSON-tömbként), ugyanazzal a mintával mint a swimlane-csoportosítás választása -- böngészőnkénti újratöltés után is megmarad.

**Konfigurációs kulcsok (`.env`):**

```
KANBAN_LABEL_COLORS=#3b82f6,#0ea5e9,#10b981,#14b8a6,#8b5cf6,#64748b  # választható paletta (hideg tónusok)
```

Adatfolyam: `src/config.ts` → `/api/marveen` (`kanbanLabels.colors` kulcs) → `window._marveen.kanbanLabels` (frontend).
