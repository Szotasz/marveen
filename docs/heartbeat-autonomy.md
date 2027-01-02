# Heartbeat + fokozatos autonómia

> Az asszisztens nem vár arra hogy szólj neki. Ütemezetten körülnéz, és te szabod meg, mennyire engeded el a kezét.

---

## 🎯 Mit tud / miért érdekes

A legtöbb AI-asszisztens reaktív: kérdezel, válaszol. Marveen ezzel szemben **proaktív** — óránként/ütemezetten magától ellenőrzi a környezetét (kanban-tábla, naptár, memória, rendszer-állapot), és csak akkor szól, ha tényleg van mit jelenteni.

Ennek a viselkedésnek a kulcsa a **fokozatos autonómia**: egy bizalmi-létra, amin kategóriánként beállítod, mennyit cselekedhet az asszisztens egyedül:

- **1. szint — Csak jelez:** észreveszi a dolgot, és megkérdezi mielőtt bármit tenne.
- **2. szint — Javasol + jóváhagyás:** előkészíti a konkrét lépést, és egy kattintásra jóváhagyod.
- **3. szint — Autonóm + jelent:** alacsony kockázatú, előre engedélyezett feladatoknál magától megcsinálja, és utólag jelzi.

Egy dashboard-felületen, kategóriánként húzod feljebb-lejjebb a szintet — projekt-fázistól függően lazíthatsz vagy szigoríthatsz. Például a "régi, lezárt feladatok archiválása" mehet teljes autonómiára, miközben a "publikálás" vagy "pénzmozgás" mindig jóváhagyás-köteles marad.

**A biztonsági korlát beépített:** a visszafordíthatatlan, kifelé menő műveletek (email-küldés, publikálás, vásárlás, törlés, jogosultság-változtatás) **zárolva** vannak — akármit állítasz, ezek sosem válhatnak teljesen autonómmá. Ez nem opció, hanem kódba égetett határ.

**Kuriózum:** ez a minta lényegében az, amit az Anthropic 2025-ben hivatalosan "Routines" névvel mutatott be — proaktív, ütemezett ügynökök, kategóriánként állítható autonómiával. Marveen ezt a mintát már korábban élesben futtatta, saját ütemezett-feladat + heartbeat infrastruktúrán. Nem konceptként, hanem valódi termelési rendszerként, amely naponta fut.

---

## 🛠 Hogyan működik

### Komponensek

1. **Ütemezett feladatok (heartbeat-ek):** cron-szerű ütemezésű promptok (pl. memória-mentés, kanban-audit, déli/reggeli összefoglaló). Minden futás egy rövid, fókuszált ellenőrzés.
2. **Autonómia-config:** egy `store/autonomy-config.json` tárolja kategóriánként a szintet (`level: 1|2|3`), a zárolt (`locked`) flag-et és a `maxLevel`-t.
3. **Dashboard UI + API:** `GET/POST /api/autonomy` olvassa/írja a configot; a felület kategória-soronként szint-választót ad, a zárolt sorok szürkén, lakattal. A backend server-side tiltja a zárolt kategóriák szint-emelését. Szintet EMELNI a dashboard-bejelentkezéssel lehet, amint a gépen van dashboard-felhasználó: a közös tokent minden ügynök ismeri, ezért tokennel az emelés 403-at kap (`owner_session_required`). A csökkentés és ugyanannak a szintnek a beállítása tokennel is megy. Friss telepítésen, amíg nincs felhasználó, a token emelhet (az első beállítás útja).
4. **Heartbeat-bekötés:** minden ütemezett feladat a futás elején beolvassa a rá vonatkozó kategória szintjét, és aszerint viselkedik.

### Szint-logika (példa: kanban-audit)

```
level 3  → a 7+ napos lezárt kártyákat magától archiválja;
           beakadt feladatnál magától szól a felelősnek, és csak
           2 eredménytelen kör után eszkalál a felhasználóhoz
level 2  → nem cselekszik magától; üzenetben javasolja, és vár a jóváhagyásra
level 1  → csak listázza/jelzi, semmit nem tesz
```

Hiányzó, olvashatatlan config vagy hiányzó kulcs esetén a default az 1. szint (csak jelez): ugyanaz, amit a `seed-config` minden kategóriára szállít (egy kivétel, a `calendar_invite`: lent). Így egy törölt vagy sérült config nem a legmegengedőbb szintre billenti a feladatot. (A levélkapu, `scripts/hooks/email-approval-gate.py`, ugyanerre a 2. szintet adja: ott a kimenő levél jóváhagyással még elmehet.)

A legtöbb szintet az ágens promptja olvassa. Hármat a szerver vagy egy hook is kikényszerít: az `email_send`-et a levélkapu (`scripts/hooks/email-approval-gate.py`), a `data_delete`-et a memória-törlés végpontja (`DELETE /api/memories/:id`, 3-as szint alatt csak jóváhagyott, egyszer felhasználható azonosítóval, vagy `INTERNAL_APPROVALS=log` mellett az ügynök saját emlékére, naplózva; lásd `docs/security-hardening.md`), a `calendar_invite`-ot a naptár-kapu (`scripts/hooks/calendar-invite-gate.py`).

- `calendar_invite`: minden naptár-írás, vagyis a résztvevős esemény, a meglévő esemény módosítása vagy törlése, a meghívóra adott válasz, és sub-ügynök sessionjéből a résztvevő nélküli elsődleges-naptár esemény is. Mentes egyedül a fő ügynök sessionjéből létrehozott, résztvevő nélküli elsődleges-naptár esemény. A `seed-config` ezt egyedül 2-es szinten szállítja, mert a kapu tartaléka is 2: a kategória előtt minden ilyen hívás egyszeri gazda-jóváhagyást kért, és ez maradt a 2-es szint. Az 1-es szint tilt. A 3-as szinten a kapu jóváhagyás nélkül átengedi és egy `calendar_invite_sent` sort ír az action logba, de csak új esemény létrehozását (a módosítás, a törlés és a válasz a meglévő vendégeket is értesíti, akiket a hívás nem nevez meg, ezért ezek a 2-es és a 3-as szinten jóváhagyást kérnek), csak a fő ügynök sessionjének hívását (a fő indítók által exportált `MARVEEN_MAIN_SESSION_ID` egyezik a `.env` `MAIN_AGENT_ID`-jével, és a hívás munkakönyvtára a telepítés gyökere), és csak legfeljebb 10 résztvevővel; minden más hívás a 2-es szintre esik. A connectors.hu naptár- és Drive-író eszközei a 3-as szinten is mindig jóváhagyást kérnek. A Drive-megosztás (`permission_change`) nem a szint alatt van, mindig jóváhagyást kér.

A `permission_change` a google-drive MCP-n (GSHAREDFOLDERGATE1219): a megosztás-kapu a szerver minden eszközét a saját táblájából ítéli meg. Új fájl vagy mappa jóváhagyás nélkül csak akkor kerül egy Drive-mappába, ha a tartalmat maga a hívás adja, és a cél egy mappa-ID, pontosan úgy, ahogy a `store/drive-allowed-folders.json` listán áll. A listát ügynök nem írja; amíg üres, minden elhelyezés jóváhagyást kér. Mindig jóváhagyást kér: az útként, URL-ként megadott vagy hiányzó cél, a címet vagy +/@ említést tartalmazó megjegyzés, és a Google-fiók hozzáadása, eltávolítása vagy cseréje. Jóváhagyást kér a helyi fájl feltöltése és egy meglévő fájl áthelyezése, másolása vagy átalakítása is, kivéve, ha az `INTERNAL_APPROVALS` értéke `log` vagy a `DRIVE_WORK_WITHOUT_ASKING` értéke `on`, és a cél engedett mappa vagy a munkamappa; `subfolders` mellett ezek almappája is lehet (lent). A kapu táblájában nem szereplő eszköz tiltott, a táblán kívüli kulcs jóváhagyást kér. Kimondott korlát: a meglévő fájlt helyben szerkesztő eszközöket (például `updateGoogleDoc`, `insertText`, `appendSpreadsheetRows`, és a `fileId`-s `uploadFile`) a kapu nem nézi. Ezek egy már megosztott fájl tartalmát írják, a megosztásáról korábban született döntés. A drive-google szerverről csak a felmért olvasó eszközök futnak, a `request_access` jóváhagyást kér, minden más tiltott.

Az engedett mappák listáját csak a gazda tölti ki (Dani 47484); ügynök, eszköz vagy szkript nem írhatja, és amíg nincs rá gazda-oldali írási út, a lista üres. A mappa-ID a mappa böngészős címének utolsó része: `https://drive.google.com/drive/folders/<mappa-ID>`. A `store/drive-allowed-folders.json` alakja:

```json
{"folders": [{"id": "<mappa-ID>", "note": "mire való"}]}
```

Az `id` 10-100 karakter, csak betű, szám, `_` és `-`; a `note` szöveg, elhagyható. Egyetlen rossz elem (más kulcs, nem ID-alakú vagy ismétlődő `id`) az egész listát üressé teszi, és akkor minden elhelyezés jóváhagyást kér. Ha egy ügynöktől kapsz mappa-ID-t vagy kész sort a listába, beírás előtt nyisd meg a fenti címen a böngészőben, és nézd meg, hogy az a mappa, amelyre gondolsz, és úgy van megosztva, ahogy kell: a listán álló mappába a kapu jóváhagyás nélkül enged új fájlt, a fő ügynöknek és a sub-ügynököknek is.

Mappa a listáról a gazda Gromzo-jóváhagyásával is levehető (DRIVELISTLEVETEL1224): a fő ügynök a `marveen-api.sh drive-folder-allow` igével kéri (`"op": "remove"`), a szerver írja a fájlt. Ugyanígy vehető le egy sor a helyi forrásmappák listájáról (`store/drive-upload-sources.json`). Ha a listafájl a kérés és a jóváhagyás között megváltozik, semmi nem íródik, a kérést újra be kell adni. A titok-mappák listájáról (`store/upload-secret-folders.json`) kéréssel levenni nem lehet, mert az lazítás lenne.

A listán kívül a gazda munkamappája is engedett mappa: az `OWNER_DRIVE_FOLDER` beállítás értéke, ahogy a `store/config-overrides.json` tartja (a gazda döntése, 2026-12-20). Ez a kulcs csak a gazda dashboard-belépésével, vagy a gazda Gromzóban jóváhagyott `setting_change` kérésével állítható (ezt a fő ügynök adja be, a szerver írja be), a `.env`-ben álló értéke nem számít, és a kapu csak akkor veszi engedett mappának, ha az érték pontosan egy mappa-ID (fent); bármi más esetén a munkamappába helyezés is jóváhagyást kér. A kettőt a kapu külön olvassa: egy sérült lista nem veszi el a munkamappát, és fordítva.

#### `DRIVE_WORK_WITHOUT_ASKING`: munka a gazda Drive-ján fájlonkénti gomb nélkül (DRIVEALTALANOS1229)

Alapból `off`. A gazda egyetlen Gromzo-jóváhagyással kapcsolja `on`-ra, `subfolders`-re vagy vissza: a fő ügynök kéri (`marveen-api.sh setting-propose <ügynök> DRIVE_WORK_WITHOUT_ASKING on`), a szerver írja be. A Beállítások oldalon `on`-ra vagy `subfolders`-re csak bejelentkezett gazda-session állíthatja, a `.env` értéke nem számít.

`on` mellett minden ügynöktől gomb nélkül lefut, egy `drive_internal` sorral a tett-naplóban: helyi fájl feltöltése, és meglévő fájl áthelyezése, másolása, PDF átalakítása és parancsikon létrehozása, ha a cél egy engedett mappa vagy a munkamappa. Ha a sor nem íródik ki, a hívás gombot kér. Ha a célmappa másokkal meg van osztva, a bele kerülő fájlt ők is látják.

Továbbra is gombot kér: megosztás, nyilvános link, említés, fiókváltás, másik fiók, meglévő fájl felülírása feltöltéssel (`uploadFile` `fileId`-vel és mappával), helyi kép beszúrása egy dokumentumba, elem a lomtárba, hozzáférés elvétele, és minden más mappa. A kapu a mappa azonosítóját nézi, ezért `on` mellett egy engedett mappa almappája is más mappa. A connectors.hu Drive-eszközeire a beállítás egyik értéke sem hat. A titkos helyekről való feltöltést a `db-write-gate` ettől függetlenül tiltja ([db-write-gate](db-write-gate.md)).

`subfolders`: minden, amit az `on` enged, és ugyanez az engedett mappák és a munkamappa almappáira is, az új fájl és az új mappa létrehozása is. Hogy egy mappa almappa-e, azt nem az ügynök mondja meg: a kapu a szervert kérdezi (`GET /api/drive-subfolder`), a szerver a Google-t. Gomb nélkül csak akkor megy, ha mind igaz:

- a mappából felfelé, legfeljebb 10 szinten belül, egy engedett mappa vagy a munkamappa áll, és a köztes elemek mind valódi mappák, egyetlen szülővel, nem a lomtárban és nem közös meghajtón;
- a mappa megosztásai (fajta, kinek, milyen jog) pontosan egyeznek annak az engedett mappának a megosztásaival, amely a legközelebb van fölötte. Bármi eltérés gombot kér, a kisebb jog és a hiányzó megosztás is.

Bármi más esetben a hívás gombot kér: hiba, leállt szerver, nem olvasható megosztás, vagy ha a válasz 7 másodpercen belül nem jön meg. Az eredményt semmi nem tárolja, minden hívás újra megnézi. A naplósorban az engedett mappa azonosítója is benne van. A listán álló mappához és a munkamappához a kapu a szervert nem kérdezi.

A szerver a google-drive MCP belépésével olvas: a `~/.claude.json` bejegyzése mondja meg, hol a kliens-fájl és a token-fájl (alapból `~/.config/google-drive-mcp/`). Csak a mappa helyét és a megosztásait olvassa, a fájlokba nem ír, és a belépéshez csak `subfolders` mellett nyúl. Ha az MCP más belépéssel megy (szolgáltatásfiók vagy környezeti változóban adott token), az almappák gombot kérnek. A dashboard naplójában minden kérdéshez egy rövid ok-kód áll (`shared_differently`, `not_inside`, `timeout` és a többi), ebből látszik, miért kért gombot.

Korlátok: ha a mappát a nézés és a feltöltés közti pillanatban osztják meg, azt a kapu nem látja. Ha egy listáról levett mappa egy engedett mappa alatt van, oda `subfolders` mellett továbbra is gomb nélkül mehet fájl.

#### `INTERNAL_APPROVALS`: belső lépés gomb nélkül (INTERNALAPPROVALS1222)

Beállítások, Biztonság fül; csak bejelentkezett gazda-session állíthatja `log`-ra, a `.env` értéke nem számít. Alapból `ask`: minden marad a gazda gombján.

| Lépés | `log` mellett |
|---|---|
| Meglévő ütemezett feladat módosítása (`schedule_change`) | a fő ügynöktől lefut, kivéve, ha a módosításban `command` vagy `preCheck` (minden eszköz-kapun kívül fut), `telegramChatId` vagy `channelProvider` (a kimenet címzettje, tehát üzenet) is változik: akkor az egész gombot kér. Al-ügynöktől lefut, de ezeket a szerver visszautasítja (403), és a fő ügynökhöz küldi: `command`, a `command` típusra és típusról váltás, `preCheck`, `preCheckTimeoutSeconds`, `targetSession`, `telegramChatId`, `channelProvider`, `agent`, és a `prompt`, ha a feladat egy megnevezett panelbe megy |
| Drive: feltöltés, áthelyezés, másolás, PDF átalakítása (egy fájl vagy egy mappa PDF-jei) és parancsikon egy engedett mappába vagy a munkamappába; elem a lomtárba | lefut; ha az engedett mappa másokkal meg van osztva, a bele kerülő fájlt ők is látják. Meglévő fájl felülírása (`uploadFile` `fileId`-vel és mappával) gombot kér |
| Ügynök saját emlékének törlése | lefut, a szöveg előbb a tett-naplóba kerül; csak a közös tokennel, bejelentett névvel (az al-ügynök saját tokenje a `DELETE /api/memories/:id`-t nem hívhatja) |
| Csak a fő ügynök sessionjéből: más ügynök emlékének törlése; ügynök törlése; csatorna leválasztása, engedélyezett feladó vagy meghívó visszavonása, csatorna-kérés elutasítása; ügynök automatikus újraindítása, kontextus-őre, hangja; skill karanténból élesítése, elutasítása, szerkesztése, kiosztása; egyedi parancsok; MCP-szerver és GitHub-repó eltávolítása, külső projektút; Gromzo-ügynökök; modell-listák, CLI-leltár frissítése; a telepítés nyelve; a kvóta-értesítők és a `ROOT_CLAUDEMD_EXCLUDE_AGENTS` beállítás | lefut. Amit a gomb nélküli út törölne, a `backups/deleted-without-button/` alá kerül (a telepítés mappájában), és semmi nem üríti magától. Erős biztonsági leletű skill gombot kér |
| Csak a fő ügynök sessionjéből: Drive-hozzáférés elvétele; vendég nélküli új esemény egy csoport-naptárban (`...@group.calendar.google.com`) | lefut. Egy ember címével megadott naptár gombot kér: az az ő naptára, tehát meghívó |
| Megosztás, nyilvános link, említés, fiókváltás, más Drive-mappa; Slack-app jogkörének bővítése | gombot kér, mint eddig |

A közös token és a bemondott név nem bizonyítja, hogy a fő ügynök kér (mindkettőt minden al-ügynök használhatja): a szerver a kapcsolat másik végén álló folyamatot nézi, és csak a fő session első paneljéből indult hívás megy gomb nélkül (MAINCALLER1222; Linux, helyi kapcsolat). Ha ez nem állapítható meg, a gazda gombja kell, mint eddig. A Drive- és a naptár-lépésnél a kapu ugyanazt a jelet nézi, mint a naptár 3-as szintjén (fent). Az al-ügynökre vonatkozó kivételek oka: a parancs és a preCheck a dashboard folyamatában fut, minden eszköz-kapun kívül, tehát szabadon állítva a levél-, poszt- és fizetés-kaput is megkerülné, ezért a fő ügynök nézi át és adja be, és a gazda gombja kell hozzá; az `agent` átírásával pedig egy al-ügynök a saját szövegét a fő ügynöknek adná, a gazda feladataként. A commitolt szkript sem kivétel, mert egy ügynök saját, nem commitolt segédjét is indíthatja. A `preCheckTimeoutSeconds` azért van köztük, mert az időtúllépő preCheck után a feladat lefut, tehát 1 másodperc kikapcsolná a preChecket. Minden gomb nélküli lépés egy sor a tett-naplóban (`schedule`, `drive_internal`, `memory_delete`, `agent_delete`, `setting_change` és társaik): ki, mit, mikor. A sor azt jelenti, hogy a kérés átjutott a kapun; a végpont ezután még visszautasíthatja. Napló nélkül a Drive-lépés gombot kér, a törlés és az ütemezés módosítása nem fut le.

### Config-séma

```json
{
  "version": 1,
  "categories": [
    { "key": "kanban_archive_done", "label": "...", "level": 3, "locked": false, "maxLevel": 3 },
    { "key": "email_send",          "label": "...", "level": 1, "locked": false, "maxLevel": 3 },
    { "key": "payment",             "label": "...", "level": 1, "locked": true,  "maxLevel": 1 }
  ]
}
```

- `locked: true` + `maxLevel: 1` → hard-safety kategória, nem emelhető (publikálás, pénz, törlés, jogosultság, külső üzenet).
- `email_send` speciális: a kiinduló szint 1, a felső határ `maxLevel: 3` (a gazda döntése, 2026-11-15). A 2 vázlat + jóváhagyás; a 3-on a levélkapu jóváhagyás nélkül enged küldeni. A szintet emelni a dashboardon csak a gazda tudja (tulajdonosi bejelentkezés; a közös tokennel 403). A frissítés a meglévő telepítés `maxLevel`-jét csak akkor emeli 2-ről 3-ra, ha még a gyári 2 áll ott; a szinthez nem nyúl.

### Telepítés / frissítés

A default config a `seed-config/` mappában van; az install kimásolja `store/`-ba, ha még nincs. Frissítéskor a meglévő configot **nem írja felül** — csak a hiányzó (újonnan bevezetett) kategóriákat fűzi hozzá, a felhasználó által beállított szinteket érintetlenül hagyva.

### Bővítés

Új autonómia-kategória: vedd fel a `seed-config/autonomy-config.json`-ba (`key`, `label`, `level`, `locked`, `maxLevel`), és a releváns heartbeat-prompt olvassa be a szintet a cselekvés előtt. A hard-safety határt mindig tartsd: kifelé menő / visszafordíthatatlan művelet sosem kap `maxLevel > 1`-et (az email a kivétel, `maxLevel: 3`, a szint emelése a gazdáé).
