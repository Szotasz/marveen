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

A legtöbb szintet az ágens promptja olvassa. Hármat a szerver vagy egy hook is kikényszerít: az `email_send`-et a levélkapu (`scripts/hooks/email-approval-gate.py`), a `data_delete`-et a memória-törlés végpontja (`DELETE /api/memories/:id`, 3-as szint alatt csak jóváhagyott, egyszer felhasználható azonosítóval; lásd `docs/security-hardening.md`), a `calendar_invite`-ot a naptár-kapu (`scripts/hooks/calendar-invite-gate.py`).

- `calendar_invite`: minden naptár-írás, vagyis a résztvevős esemény, a meglévő esemény módosítása vagy törlése, a meghívóra adott válasz, és sub-ügynök sessionjéből a résztvevő nélküli elsődleges-naptár esemény is. Mentes egyedül a fő ügynök sessionjéből létrehozott, résztvevő nélküli elsődleges-naptár esemény. A `seed-config` ezt egyedül 2-es szinten szállítja, mert a kapu tartaléka is 2: a kategória előtt minden ilyen hívás egyszeri gazda-jóváhagyást kért, és ez maradt a 2-es szint. Az 1-es szint tilt. A 3-as szinten a kapu jóváhagyás nélkül átengedi és egy `calendar_invite_sent` sort ír az action logba, de csak új esemény létrehozását (a módosítás, a törlés és a válasz a meglévő vendégeket is értesíti, akiket a hívás nem nevez meg, ezért ezek a 2-es és a 3-as szinten jóváhagyást kérnek), csak a fő ügynök sessionjének hívását (a fő indítók által exportált `MARVEEN_MAIN_SESSION_ID` egyezik a `.env` `MAIN_AGENT_ID`-jével, és a hívás munkakönyvtára a telepítés gyökere), és csak legfeljebb 10 résztvevővel; minden más hívás a 2-es szintre esik. A Drive-megosztás (`permission_change`) nem a szint alatt van, mindig jóváhagyást kér.

A `permission_change` a google-drive MCP-n (GSHAREDFOLDERGATE1219): a megosztás-kapu a szerver minden eszközét a saját táblájából ítéli meg. Új fájl vagy mappa jóváhagyás nélkül csak akkor kerül egy Drive-mappába, ha a tartalmat maga a hívás adja, és a cél egy mappa-ID, pontosan úgy, ahogy a `store/drive-allowed-folders.json` listán áll. A listát ügynök nem írja; amíg üres, minden elhelyezés jóváhagyást kér. Mindig jóváhagyást kér: az útként, URL-ként megadott vagy hiányzó cél, a helyi fájl feltöltése, egy meglévő fájl áthelyezése, másolása vagy átalakítása, a címet vagy +/@ említést tartalmazó megjegyzés, és a Google-fiók hozzáadása, eltávolítása vagy cseréje. A kapu táblájában nem szereplő eszköz tiltott, a táblán kívüli kulcs jóváhagyást kér. Kimondott korlát: a meglévő fájlt helyben szerkesztő eszközöket (például `updateGoogleDoc`, `insertText`, `appendSpreadsheetRows`, és a `fileId`-s `uploadFile`) a kapu nem nézi. Ezek egy már megosztott fájl tartalmát írják, a megosztásáról korábban született döntés. A drive-google szerverről csak a felmért olvasó eszközök futnak, a `request_access` jóváhagyást kér, minden más tiltott.

Az engedett mappák listáját csak a gazda tölti ki (Dani 47484); ügynök, eszköz vagy szkript nem írhatja, és amíg nincs rá gazda-oldali írási út, a lista üres. A mappa-ID a mappa böngészős címének utolsó része: `https://drive.google.com/drive/folders/<mappa-ID>`. A `store/drive-allowed-folders.json` alakja:

```json
{"folders": [{"id": "<mappa-ID>", "note": "mire való"}]}
```

Az `id` 10-100 karakter, csak betű, szám, `_` és `-`; a `note` szöveg, elhagyható. Egyetlen rossz elem (más kulcs, nem ID-alakú vagy ismétlődő `id`) az egész listát üressé teszi, és akkor minden elhelyezés jóváhagyást kér. Ha egy ügynöktől kapsz mappa-ID-t vagy kész sort a listába, beírás előtt nyisd meg a fenti címen a böngészőben, és nézd meg, hogy az a mappa, amelyre gondolsz, és úgy van megosztva, ahogy kell: a listán álló mappába a kapu jóváhagyás nélkül enged új fájlt, a fő ügynöknek és a sub-ügynököknek is.

A listán kívül a gazda munkamappája is engedett mappa: az `OWNER_DRIVE_FOLDER` beállítás értéke, ahogy a `store/config-overrides.json` tartja (a gazda döntése, 2026-12-20). Ez a kulcs csak a gazda dashboard-belépésével, vagy a gazda Gromzóban jóváhagyott `setting_change` kérésével állítható (ezt a fő ügynök adja be, a szerver írja be), a `.env`-ben álló értéke nem számít, és a kapu csak akkor veszi engedett mappának, ha az érték pontosan egy mappa-ID (fent); bármi más esetén a munkamappába helyezés is jóváhagyást kér. A kettőt a kapu külön olvassa: egy sérült lista nem veszi el a munkamappát, és fordítva.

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
