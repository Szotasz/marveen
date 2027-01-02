# Konfiguráció-referencia

> Melyik fájl mire jó, hol van, mit tartalmaz. Egy helyen az összes konfigurációs fájl áttekintése.

---

## store/ -- futásidejű állapot

Ezek a fájlok a dashboard által kezelt, futásidőben módosuló konfigurációk. Nem kerülnek be a gitbe (`.gitignore`).

| Fájl | Módosítható | Leírás |
|------|-------------|--------|
| `store/.dashboard-token` | nem | Dashboard Bearer token -- minden `/api/*` híváshoz kell |
| `store/federation.json` | dashboard UI (Föderáció menü) | Föderáció-konfiguráció: enabled, systemId, peers[] társankénti inbound/outbound tokenekkel (0600) -- ld. docs/federation.md |
| `store/autonomy-config.json` | dashboard UI | Heartbeat autonómia-szintek kategóriánként (1=jelz, 2=javasol, 3=autonóm) |
| `store/dashboard-settings.json` | dashboard UI | GitHub repo integráció, frissítési beállítások |
| `store/agents-desired.json` | dashboard UI | Melyik sub-ágenseket kell életben tartani (auto-restart lista) |
| `store/auto-restart.json` | dashboard UI | Ágensenként auto-restart konfiguráció (enabled, mode, dailyTime) |
| `store/vault.json` | dashboard UI | Titkosított titkos kulcsok (AES-256-GCM) |
| `store/.vault-key` | nem | Vault visszafejtési kulcs (OS keychain-be migrált, ha elérhető) |
| `store/schedule-last-run.json` | automatikus | Ütemezett feladatok utolsó futási időbélyege (crash-safe skip) |
| `store/kanban-audit-state.json` | automatikus | Kanban audit utolsó futása |
| `store/claudeclaw.db` | nem direktben | SQLite adatbázis -- memória, kanban, üzenetek, token-log, stb. |
| `store/custom-providers.json` | dashboard UI (Beállítások > Szolgáltatók) | Egyéni Anthropic Messages API-kompatibilis végpontok listája -- ld. docs/custom-providers.md |
| `store/config-overrides.json` | dashboard UI | Beállítások-oldal által mentett felülbírálatok (plain értékek, sosem tartalmaz titkokat) |
| `store/update.pid` | automatikus | Frissítési folyamat PID fájl (concurrency lock) |
| `store/telegram-topics.json` | `/topic new <név>` (Telegram) | A fő chat elnevezett témái: `{ "chatId", "topics": { "<név>": <message_thread_id> } }` (0600); csak `TELEGRAM_TOPICS_ENABLED` mellett íródik |
| `store/extra-hooks.json` | kézzel; a fő ágens csak `EXTRA_HOOKS_MAIN_AGENT_WRITE=on` mellett (opcionális) | Telepítés-helyi plusz hookok minden sub-ágens generált `settings.json`-jába, a beépített kapuk után -- ld. lent |
| `store/.extra-hooks-digest.json` | automatikus (a dashboard) | A plusz hookok legutóbb a gazdának bejelentett lenyomata (0600): a szinkron ehhez méri a `store/extra-hooks.json`-t és a `local-hooks/` fájljait, eltérésnél biztonsági értesítést küld. Egyik ágens sem írhatja (db-write-gate) |

### A dashboard nyelve

A sidebar bal alsó sarkában egy `HU / EN` feliratú gomb jelenik meg. Rákattintva a teljes felület azonnal vált -- a navigáció, a gombok, az üzenetek és a Dokumentáció oldal egyaránt az újonnan választott nyelven jelenik meg újra. A választás a böngésző session-jén belül megmarad.

Ha azt szeretnéd, hogy a dashboard minden új megnyitáskor alapból egy adott nyelvű legyen, a `DASHBOARD_LANG` értékét állítsd be a Beállítások oldal Rendszer moduljában (`hu` vagy `en`). A kliensoldali gomb a szerver-alapértelmezést felülírja; ha nincs kliensoldali beállítás, a `DASHBOARD_LANG` érvényesül.

A Dokumentáció oldal a globális beállítást követi -- nincs külön dokumentáció-váltó.

---

### Beállítások oldal

A dashboard bal oldali navigációjában a "Beállítások" menüpont megnyitja a konfigurációs felületet, ahol az env-alapú paramétereket közvetlenül a böngészőből lehet megtekinteni és módosítani -- `.env` szerkesztés vagy szerver-hozzáférés nélkül.

**Hogyan módosíts egy értéket?**

A beállítások modul-csoportokba rendezve jelennek meg (Kanban, Rendszer, Heartbeat). Minden sor tartalmaz:
- a kulcs nevét és leírását,
- a jelenlegi értéket egy szerkeszthető inputban (egész számoknál beviteli mező az érvényes tartomány jelzésével, színeknél színválasztó az aktuális szín előnézetével, enum-jellegü kulcsoknál legördülő lista).

Az input módosítása megjelöli a sort piszkosként (dirty). Az oldal alján egy rögzített mentési sáv jelenik meg, amely mutatja a módosított sorok számát, és két gombot kínál:
- **Mentés** -- az összes piszkos sort egyszerre menti. A sikertelen sorok (validációs hiba) jelzést kapnak, a többi elmentődik.
- **Visszaállítás** -- minden módosítást visszaállít az utoljára betöltött értékre, a mentési sáv eltűnik.

**Mit jelent a validációs hiba?**

Ha érvénytelen értéket adsz meg (pl. 150-et, ahol a maximum 100, vagy nem `#rrggbb` formátumú szín), a hibaüzenet közvetlenül a sor alatt jelenik meg mentés után. A többi sor elmentődik, csak a hibás sor marad piszkosként. Javítsd az értéket és kattints Mentés-re újra.

**Elhagyási figyelmeztetés**

Ha el szeretnéd hagyni a Beállítások oldalt (másik menüpontra kattintasz, vagy bezárod a böngésző fület) miközben van mentetlen módosítás, a böngésző megerősítési ablakot jelenít meg. Ha visszautasítod a navigációt, az oldal és a piszkos értékek megmaradnak.

**Mikor kell újraindítás?**

Egyes beállítások mellett "Újraindítást igényel" feliratú badge látható -- ha ilyen értéket módosítasz (pl. `DASHBOARD_PUBLIC_URL`, `OLLAMA_URL`, `HEARTBEAT_AGENT_ENABLED`), a változás csak a szerver következő újraindítása után lép életbe. A kanban és heartbeat időablak-beállítások (pl. `KANBAN_WIP_*`, `KANBAN_AGING_*`, `HEARTBEAT_START_HOUR`) azonnal hatnak, újraindítás nélkül.

Az oldalon elmentett érték felülírásként a `store/config-overrides.json`-be kerül. A felülírt sor mellett "felülírva" jelzés és egy **Alapértelmezés** gomb látszik: a gomb megerősítést kér, amelyben kulcsonként látszik a mostani érték, a visszaállás utáni érték és annak forrása (ugyanezt mutatja a fülenkénti **Mind alapértelmezés** gomb is), majd törli a felülírást, és az érték visszaáll az `.env`-ben megadottra, vagy ha ott nincs, a registry alapértékére. Ugyanez API-n: `DELETE /api/settings/<KULCS>`; a `GET /api/settings` soronként megmondja a forrást (`override` / `env` / `default`), és azt is, mivé válna az érték a felülírás nélkül (`resetValue`, `resetSource`).

**Mit állíthatsz be?**

A beállítások három modulba vannak csoportosítva:

*Kanban* -- a kanban-tábla viselkedése:
- WIP-limitek és badge-színek: melyik oszlop hány kártyáig zöld/sárga/piros (v1 óta elérhető)
- Kártya-öregedés: hány óra után jelenik meg a sárga/narancs/piros öregedési jelzés, és milyen színnel -- ha a csapat ritka iterációkban dolgozik, az alapértelmezett 24h/72h/168h küszöbök felfelé állíthatók
- Archiválás: hány nappal a lezárás után kerüljenek a "done" kártyák automatikusan az archívumba (alapértelmezett 30 nap)
- Swimlane alapértelmezés: a kanban tábla milyen csoportosításban nyíljon meg ("nincs", "felelős szerint", "prioritás szerint")

*Rendszer* -- infrastruktúra paraméterek:
- A dashboard nyilvánosan elérhető URL-je (webhookoknál és külső hivatkozásoknál használja a rendszer; újraindítás szükséges)
- Az Ollama embedding szerver URL-je (memória-kereséshez; újraindítás szükséges)
- Felület alapértelmezett nyelve (`DASHBOARD_LANG`): `hu` vagy `en` -- a sidebar gomb kliensoldali választása ezt felülírja, de ha nincs kliensoldali beállítás, ez az érték érvényesül minden új megnyitásnál (újraindítás nélkül hat)

*Heartbeat* -- a háttér összefoglaló ügynök:
- Be/kikapcsolás: "1" = aktív, "0" = leállítva (újraindítás szükséges)
- Aktív időablak: melyik óráktól meddig futhasson (pl. 9-23 = csak napközben)

---

### Beállítások rendszer (Settings)

A dashboard Beállítások oldala egy háromrétegű konfigurációs rendszert kezel.

**Feloldási sorrend (priority order, az első találat nyer):**
1. `store/config-overrides.json` -- a dashboard által mentett felülbírálatok
2. `.env` -- project szintű értékek (induláskor és minden lekérésnél frissen olvassa)
3. Registry alapértelmezett érték (`src/config-registry.ts`)

**`store/config-overrides.json` struktúra:**

```json
{
  "KANBAN_WIP_PLANNED": 10,
  "KANBAN_WIP_WARN_PCT": 80,
  "KANBAN_WIP_OK_COLOR": "#6b7280"
}
```

Csak a felülbírált kulcsok jelennek meg; a többi a registry alapértékét kapja. Az írás atomi (tmp fájl + rename), így részleges írás nem fordulhat elő.

**Beállítás-registry (`src/config-registry.ts`):**

Minden dashboard-szerkeszthető beállítás egy bejegyzésként szerepel a registry-ben, az alábbi mezőkkel:

| Mező | Típus | Leírás |
|------|-------|--------|
| `key` | string | ENV-kompatibilis kulcs (pl. `KANBAN_WIP_PLANNED`) |
| `type` | `int` / `color` / `string` / `boolean` | Érték típusa (validáció + UI widget). A `boolean` ki/be kapcsoló (checkbox), kanonikus `"1"`/`"0"` értékkel |
| `default` | any | Fallback érték, ha nincs override és nincs .env |
| `description` | string | Felhasználói leírás (UI-ban megjelenik) |
| `module` | string | Csoportosítás a Beállítások oldalon (pl. `kanban`) |
| `secret` | boolean | Ha `true`: az API nem adja vissza az értéket, POST sem engedélyezett |
| `requiresRestart` | boolean | Ha `true`: a badge jelzi, hogy az érték csak újraindítás után lép életbe |
| `min` / `max` | number? | Int típusnál határértékek |
| `valueSet` | string[]? | Ha megadott: csak ezek közül lehet választani (select widget) |

**Registry -- Kanban modul:**

| Kulcs | Típus | Alapérték | Korlát | Újraindítás |
|-------|-------|-----------|--------|-------------|
| `KANBAN_WIP_PLANNED` | int | 0 (korlátlan) | max 100 | nem |
| `KANBAN_WIP_IN_PROGRESS` | int | 0 | max 100 | nem |
| `KANBAN_WIP_WAITING` | int | 0 | max 100 | nem |
| `KANBAN_WIP_DONE` | int | 0 | max 100 | nem |
| `KANBAN_WIP_WARN_PCT` | int | 80 | min 1, max 100 | nem |
| `KANBAN_WIP_OK_COLOR` | color | `#6b7280` | #rrggbb | nem |
| `KANBAN_WIP_WARN_COLOR` | color | `#c9a000` | #rrggbb | nem |
| `KANBAN_WIP_FULL_COLOR` | color | `#d46b00` | #rrggbb | nem |
| `KANBAN_WIP_OVER_COLOR` | color | `#c53030` | #rrggbb | nem |
| `KANBAN_ARCHIVE_DONE_DAYS` | int | 30 | min 1, max 365 | nem |
| `KANBAN_DISPATCH_SKIP_AGENTS` | string | (üres) | ügynöknevek vesszővel elválasztva, pl. `pm,reviewer` (az itt felsorolt ügynököt a kártya `in_progress`-be húzása nem ébreszti, lásd `kanban.md`) | nem |
| `KANBAN_CLAIM_LOCK` | boolean | `0` | `0` vagy `1` (kártya-foglalás, lásd `kanban.md`) | nem |
| `KANBAN_AGING_WARN_H` | int | 24 | min 1, max 8760 | nem |
| `KANBAN_AGING_CAUTION_H` | int | 72 | min 1, max 8760 | nem |
| `KANBAN_AGING_CRITICAL_H` | int | 168 | min 1, max 8760 | nem |
| `KANBAN_AGING_WARN_COLOR` | color | `#c9a000` | #rrggbb | nem |
| `KANBAN_AGING_CAUTION_COLOR` | color | `#d46b00` | #rrggbb | nem |
| `KANBAN_AGING_CRITICAL_COLOR` | color | `#c53030` | #rrggbb | nem |
| `KANBAN_SWIMLANE_DEFAULT_GROUP` | string | `none` | `none`, `assignee`, `priority` | nem |
| `KANBAN_SWIMLANE_SEPARATOR_COLOR` | color | `#374151` | #rrggbb | nem |

**Registry -- Rendszer modul:**

| Kulcs | Típus | Alapérték | Leírás | Újraindítás |
|-------|-------|-----------|--------|-------------|
| `DASHBOARD_PUBLIC_URL` | string | (üres) | A dashboard nyilvánosan elérhető URL-je | igen |
| `OLLAMA_URL` | string | `http://localhost:11434` | Ollama API alap-URL | igen |
| `MEMORY_IMPORT_CATEGORIZE_MODEL` | string | (üres) | Memória-import besoroló Ollama modellje (felülbírálás); üres = telepített `gemma4` felismerése, olyan híján minden warm | igen |
| `MEMORY_CONTENT_FILTER_STRICT_COMMANDS` | boolean | `0` (ki) | A memória-tartalomszűrő szigorú parancs-szintaxis csoportja (curl http(s), bash -c, eval(, exec(, import subprocess, rm -rf) a memória POST/PUT/PATCH-en; ára: a parancsot csak idéző szöveg is 400-at kap | igen |
| `CLI_INVENTORY_DIRS` | string | (üres) | Vesszővel elválasztott abszolút vagy `~/` kezdetű mappák, amelyek almappáiból a CLI-nyilvántartás (Kapcsolatok > CLI oldal, `GET /api/cli-inventory`) az eszközöket olvassa (almappánként egy `manifest.json`), legfeljebb 16, szóköz és `..` nélkül, pl. `~/printing-press/library`. Üresen (alapállapot) a nyilvántartás ki van kapcsolva, semmi nem fut. A leltár az ott talált `*-pp-cli` fájlokat a dashboard jogával elindítja (`agent-context` vagy `--help`, időkorláttal, tisztított környezettel): csak megbízható mappát adj meg. A futást a gazda dashboard-munkamenete indítja (`INTERNAL_APPROVALS=log` mellett a fő ügynök saját sessionje is), más hívó a mentett leltárt kapja. Csak a gazda állíthatja (dashboard-belépés), a közös ügynök-token nem, és a .env-sor nem érvényesül, mert aki átírja, az dönti el, mit futtat a dashboard. Lásd [cli-inventory](cli-inventory.md) | nem |
| `OSS_INVENTORY_NOTES_DIRS` | string | `research` | Vesszővel elválasztott mappanevek az ügynök mappáján belül, amelyek `*.md` kutatási jegyzeteiből az átvett nyílt forrású projektek leltára (Kapcsolatok oldal, `GET /api/opensource-inventory`) a csillagszámot és a mért előtte/utána hatást olvassa, pl. `research,kutatas`; csak sima mappanév (nincs `/`, nincs `..`) | nem |
| `OSS_INVENTORY_OWN_OWNERS` | string | (üres) | Vesszővel elválasztott repó-tulajdonosnevek az átvett nyílt forrású projektek leltárához, pl. a saját GitHub-fiók(ok). A bejárás által elért, olvasható http(s)- vagy ssh-originű klónok a listán vannak, hacsak az origin-tulajdonosnevük nem szerepel az OSS_INVENTORY_OWN_OWNERS beállításban. A bejárás nem néz bele másik klónba, node_modules-ba, gyorsítótárakba, virtuális környezetekbe, kicsomagolt vendor-csomagokba és szimbolikus linkkel bekötött mappákba. A név a klón saját origin-címének első útvonal-tagja, bármelyik hoszton (a hosztot nem nézi); az egyező klónt, egy ilyen tulajdonosnál tartott, harmadik féltől származó forkot is, megszámolja (`summary.unlisted_clones`), nem listázza. A tulajdonjogot nem a telepítés remote-jaiból következteti ki. Az olvasható http(s)- vagy ssh-origin nélküli klónt megszámolja, nem listázza | nem |
| `AGENT_EFFORT_LEVEL` | string | (üres) | Az ügynökök munkamenetének effort-szintje (`low`, `medium`, `high`, `xhigh`, `max`). Üresen a dashboard nem nyúl hozzá. Egy szint minden ügynökre, vagy `név=szint` párok vesszővel, a `*` minden ügynök, a név szerinti pár erősebb (pl. `*=medium,uzemelteto=high`). Al-ügynöknél a projekt `settings.json` `effortLevel`-je és a config-gyökér `settings.json` `env.CLAUDE_CODE_EFFORT_LEVEL`-je kapja; a fő ágensnél csak a saját config-gyökér (`MAIN_AGENT_ISOLATED_CONFIG` / `MAIN_AGENT_CONFIG_DIR`), a közös `~/.claude` soha. A háttér-munkásokra (heartbeat, memória-kivonat, ügynök-létrehozás, feladatbontás) csak a kifejezett `worker=szint` pár hat, az egy szint és a `*` nem (pl. `*=high,worker=low`). A törlés nem veszi ki a beírt értéket: visszaállni a régi szint megadásával lehet | igen (az ügynök következő indításakor) |

**Registry -- Audit modul (részlet):**

| Kulcs | Típus | Alapérték | Leírás | Újraindítás |
|-------|-------|-----------|--------|-------------|
| `AGENT_TOKENS` | boolean | `0` (ki) | Saját dashboard-token minden al-ügynöknek (`agents/<név>/.dashboard-token`), szerveroldali hatókörrel és azonosság-kötéssel; lásd `agens-azonositas-api.md` 8. fejezet | nem (az al-ügynök következő indításakor lép életbe) |
| `AGENT_TOKENS_FOR` | szöveg | üres | Saját dashboard-token csak a felsorolt al-ügynököknek (név, vesszővel vagy szóközzel elválasztva). A listás ügynök érvényes saját token nélkül nem indul el. Módosítható a Beállítások oldalon gazda-belépéssel, vagy ügynökönként a gazda Gromzo-jóváhagyásával; a `.env` sora nem érvényesül; lásd `agens-azonositas-api.md` 8. fejezet | nem (az al-ügynök következő indításakor lép életbe) |
| `SKILL_QUARANTINE` | boolean | `0` (ki) | Skill-karantén. Be: minden új vagy javított skill (javaslat, generálás, import) a gazda jóváhagyásáig vár. Ki (alapértelmezés): azonnal élesedik, a scan, a hash-kötés és egy auditsor (`store/skills-audit.jsonl`) mellett; ami a scan számára nem mutatható teljesen (például mert a találati lista elérte a felső korlátját), vagy amiben a scan erős mintát talál (hamisított címke vagy fejléc, utasítás-felülírás, láthatatlan Unicode, letöltött kód futtatása, hosszú kódolt blob), az jóváhagyásra vár. Kikapcsolni az API-n csak a dashboard-belépéssel lehet | nem |

**Registry -- Biztonság modul (részlet):**

| Kulcs | Típus | Alapérték | Leírás | Újraindítás |
|-------|-------|-----------|--------|-------------|
| `INTERNAL_APPROVALS` | string | `ask` | A szerveren és a gazda saját fiókján belül maradó lépések jóváhagyása. `ask`: minden ilyen lépés a gazda gombjára vár. `log`: gomb nélkül lefut, és egy sort hagy a tett-naplóban; a legtöbbet csak a fő ügynök saját sessionje kérheti így. A levél, poszt, komment, üzenet, fizetés, vendéges meghívó, külső megosztás, egy ütemezés `command` és `preCheck` mezője és egy Slack-app jogkörének bővítése mindkét értéknél gombot kér. `log`-ra csak a gazda állíthatja (dashboard-belépés), a .env-sor nem érvényesül. Lépésenként: [heartbeat-autonomy](heartbeat-autonomy.md) | nem |
| `DRIVE_WORK_WITHOUT_ASKING` | string | `off` | Munka a gazda Google Drive-ján fájlonkénti gomb nélkül. `off`: helyi fájl feltöltése és meglévő fájl áthelyezése, másolása vagy átalakítása mindig a gazda gombjára vár. `on`: ezek lefutnak, és egy sort hagynak a tett-naplóban, ha a cél a munkamappa (`OWNER_DRIVE_FOLDER`) vagy egy engedett mappa. `subfolders`: ugyanez ezek almappáira is, ha az almappát pontosan azok érik el, akik a fölötte lévő engedett mappát. Megosztás, nyilvános link, felülírás, lomtár és minden más mappa (`on` mellett az almappa is) mindig gombot kér. `on`-ra és `subfolders`-re csak a gazda állíthatja (Gromzo-jóváhagyás vagy dashboard-belépés), a .env-sor nem érvényesül. Részletek: [heartbeat-autonomy](heartbeat-autonomy.md) | nem |

**Registry -- Ügynökök modul (részlet):**

| Kulcs | Típus | Alapérték | Leírás | Újraindítás |
|-------|-------|-----------|--------|-------------|
| `MODEL_UPGRADE_NOTIFY` | boolean | `1` (be) | Egyszeri üzenet a gazdának a dashboard indulása után, ha egy al-ügynök régebbi Claude-modellen fut, mint amit a családjából a dashboard kínál | igen (a dashboard következő indításakor) |

#### `MODEL_UPGRADE_NOTIFY`: jelzés újabb Claude-modellről

Ha egy al-ügynöknél konkrét Claude-modell van rögzítve (például `claude-sonnet-4-6`), és a
dashboard modellválasztójában ugyanabból a családból (Opus, Sonnet, Haiku, Fable) újabb is van,
az ügynök kártyáján egy „↑ Sonnet 5.5” jelvény jelenik meg, a beállításaiban pedig a modellválasztó
alatt egy sor „Átváltás” gombbal. A gomb csak kiválasztja az újabb modellt, a mentés a meglévő
Mentés gombbal megy. Ha a telepített Claude CLI az újabb modellt még nem tudja elindítani, a jelzés
ezt mondja, és gombot nem kínál; Telegram-üzenet ilyenkor nem megy, csak a CLI frissítése utáni
első induláskor. Ha az újabb modell elveszítené a mostani 1M-es kontextust, a sor ezt is kimondja.

Bekapcsolva (alapértelmezés) a dashboard indulása után két perccel egyetlen összesítő üzenet is
megy a gazdának (`notifyOwner`, a tulajdonosi üzenetek nyelvén). Minden ügynök és új modell
párosról csak egyszer szól: a már jelzett párokat a `store/model-upgrade-notified.json` tartja
nyilván. Ha a küldés nem sikerül, nem jegyzi fel, és a következő induláskor újra próbálja. Ha később
még újabb modell jelenik meg, arról ismét szól. A kapcsoló csak az üzenetet érinti, a kártya és a
beállítások jelzését nem.

Az az ügynök, amelyiknek a modellje „Mindig a legújabb Opus” vagy „Mindig a legújabb Sonnet”
(`latest:opus`, `latest:sonnet` az `agent-config.json`-ban), magától követi a családot:
minden indulásakor a legújabb olyan modellt kapja, amelyet a dashboard kínál és a telepített Claude
CLI el tud indítani. Távoli gépen futó ügynöknél az ottani Claude CLI verziója számít; ha az nem mérhető,
az ügynök a legutóbbi modelljén indul. Futás közben nem vált. Ha egy induláskor más modellt kapott, erről ugyanez a
kapcsoló szerint megy üzenet, ügynökönként és váltásonként egy. Ha a használati limit miatt a
modell-visszaváltás (fallback) átmenetileg másik modellre teszi, a beállítás megmarad, és utána
visszatér rá.

Nem kap jelzést a fő ügynök (a modellje a telepítés alapbeállítását követi), az öröklött (`inherit`)
modellű, a modellprofilt használó, a Codex-motoros és az egyéni szolgáltatón futó ügynök. A „Mindig a legújabb” értéken álló
ügynökökön kívül semmi nem vált át magától. Kikapcsolás: `.env`-ben `MODEL_UPGRADE_NOTIFY=0`, vagy a Beállítások oldalon.

**Registry -- Heartbeat modul:**

| Kulcs | Típus | Alapérték | Korlát | Újraindítás |
|-------|-------|-----------|--------|-------------|
| `HEARTBEAT_START_HOUR` | int | 9 | min 0, max 22 | nem |
| `HEARTBEAT_END_HOUR` | int | 23 | min 1, max 24 | nem |
| `HEARTBEAT_AGENT_ENABLED` | string | `1` | `0` vagy `1` | igen |
| `QUOTA_GATE_HARD_AT_PERCENT` | int | 0 (ki) | min 0, max 100 | nem |

`QUOTA_GATE_HARD_AT_PERCENT` a kvóta-kapu (`src/quota-gate.ts`) szintjeit kapcsolja be kis előfizetéshez. 0: a mai viselkedés (85%-tól minden háttér-heartbeat áll). Ha be van állítva (pl. 95): 85% és e határ között csak az `essential: true` jelölésű heartbeatek futnak (`scheduled-tasks.md`), a határon és fölötte egy háttérfeladat sem. 85 vagy annál kisebb érték mindenkire lejjebb hozza a vonalat (az essential sem fut). A 20 perc és 2 óra közötti régi pillanatképnél a kapu már nem tart vissza, de még nem riaszt; 2 óra után egyszer szól. A `task` és `command` típusú feladatokat nem érinti.
**Registry -- Ötletláda modul:**

| Kulcs | Típus | Alapérték | Korlát | Újraindítás |
|-------|-------|-----------|--------|-------------|
| `IDEA_BREAKDOWN_MAX_SUBTASKS` | int | 10 | min 2, max 20 | nem |
| `IDEA_STALE_DAYS` | int | 7 | min 1, max 365 | nem |

**Registry -- Csatornák modul:**

| Kulcs | Típus | Alapérték | Platform | Újraindítás |
|-------|-------|-----------|----------|-------------|
| `MAIN_AGENT_ISOLATED_CONFIG` | boolean | `0` (ki) | csak macOS | igen |
| `TELEGRAM_TOPICS_ENABLED` | boolean | `0` (ki) | mind | igen (csatorna-indítás) |
| `TELEGRAM_REACTIONS_ENABLED` | boolean | `0` (ki) | mind | igen (csatorna-indítás) |
| `TELEGRAM_REPLY_BUTTONS` | boolean | `1` (be) | mind | igen (csatorna-indítás) |
| `TELEGRAM_REPLY_BUTTONS_MAX_AGE_HOURS` | int (min 0, max 8760) | `0` (nem jár le) | mind | igen (csatorna-indítás) |
| `DISCORD_PLUGIN_EXT` | boolean | `1` (be) | mind | igen (csatorna-indítás) |
| `DISCORD_OWNER_USER_ID` | string | üres | mind | igen (csatorna-indítás) |
| `DISCORD_BACKFILL` | boolean | `1` (be) | mind | igen (csatorna-indítás) |
| `DISCORD_CHANNEL_POLICY` | string (JSON) | üres | mind | igen (csatorna-indítás) |
| `DISCORD_VOICE` | boolean | `0` (ki) | mind | igen (csatorna-indítás) |
| `DISCORD_VOICE_CHANNELS` | csatorna-ID lista | üres | mind | igen (csatorna-indítás) |
| `DISCORD_VOICE_WAKE_WORD` | szó vagy `off` | a `BOT_NAME` első szava | mind | igen (csatorna-indítás) |
| `DISCORD_VOICE_TTS_VOICE` | Piper hangnév | `hu_HU-anna-medium` | mind | igen (csatorna-indítás) |
| `DISCORD_VOICE_END_SILENCE_MS` | int (min 500, max 5000) | `800` | mind | igen (csatorna-indítás) |
| `DISCORD_VOICE_CONVERSATION_IDLE_S` | int (min 15, max 1800) | `120` | mind | igen (csatorna-indítás) |
| `DISCORD_VOICE_MERGE_MS` | int (min 0, max 10000) | `2200` | mind | igen (csatorna-indítás) |
| `DISCORD_VOICE_BARGE_IN` | boolean | `1` (be) | mind | igen (csatorna-indítás) |
| `DISCORD_VOICE_BARGE_DUCK_PCT` | int (min 0, max 100) | `25` | mind | igen (csatorna-indítás) |
| `DISCORD_VOICE_JOIN_NOTICE` | egy sor, max 300 karakter, `{name}` | üres (beépített szöveg) | mind | igen (csatorna-indítás) |

#### `MAIN_AGENT_ISOLATED_CONFIG` -- a fő agent config-izolációja (macOS)

**Mire szolgál.** Ki-be kapcsolható javítás a fő channels-agent macOS-en jelentkező
periodikus `401 Invalid authentication credentials` / „Please run /login" hibájára.
A tünet: a fő bot időnként elnémul, kézi `/login` kell, pár nap múlva megismétlődik --
miközben a sub-agentek sosem esnek ki.

**A gyökérok.** A fő channels-agent alapból a közös `~/.claude` config dir-t
használja. macOS-en ez a **rotálódó Keychain OAuth-sessionből** hitelesít, ami
periodikusan lejár → 401. A sub-agentek ezzel szemben saját, izolált
`CLAUDE_CONFIG_DIR`-rel és a hosszú élettartamú fleet setup-tokennel
(`store/.claude-oauth-token`) futnak, ezért ők stabilak.

**Mit csinál bekapcsolva.** A fő agent is megkapja a sub-agentekével AZONOS izolált
config dir-t (`<install>/.channels-config`, symlinkelt megosztott résekkel, de saját
`settings.json`/`plugins/` állapottal és `.credentials.json` NÉLKÜL). Így a fő agent
a stabil `CLAUDE_CODE_OAUTH_TOKEN`-ből hitelesít, nem a lejáró Keychainből.

**Egységes kapu.** A be/ki döntést egyetlen helper (`ensureMainAgentIsolatedConfigDir`)
hozza, ami az effektív beállítást olvassa (feloldás: `config-overrides.json` >
`.env` > default `0`). Ezt a helpert hívja MINDHÁROM fő-agent indítási út, így a
kapcsoló egységesen vezérli az összeset:
1. a `scripts/channels.sh` boot (indító helper),
2. a dashboard channel-monitor `--continue` resume respawn-ja,
3. a dashboard channel-monitor fresh hard-restart respawn-ja.

**Kapuk (mikor no-op).** Nincs hatása (marad a közös `~/.claude`), ha: nem macOS a
gép; nincs érvényes fleet setup-token; vagy nincs build-elt `dist/`. Linuxon a
rotálódó `credentials.json`-t ehelyett a külön credentials-guard kezeli.

**Bekapcsolás.** Dashboard: *Beállítások → Csatornák → `MAIN_AGENT_ISOLATED_CONFIG`*
(a kapcsoló a `store/config-overrides.json`-ba ír). Vagy kézzel: `.env`-ben
`MAIN_AGENT_ISOLATED_CONFIG=1`. A módosítás a channels session újraindításakor lép
életbe (a `requiresRestart` badge is ezt jelzi).

**Visszaállítás.** Kapcsold KI (dashboard) vagy `MAIN_AGENT_ISOLATED_CONFIG=0`
(`.env`), majd indítsd újra a channels sessiont -- mindhárom indítási út visszaáll
a közös `~/.claude` viselkedésre.

#### `TELEGRAM_TOPICS_ENABLED`: a válasz abba a témába megy, ahonnan az üzenet jött

**Mire szolgál.** A Telegram a bot privát chatjében is enged témákat (a BotFather-ben
kapcsolható be a botnál). Ilyenkor minden üzenet egy témában születik, de a Telegram
plugin a téma azonosítóját nem adja tovább az ügynöknek, és a `reply` tool nem tud
témát címezni: a válasz a témán kívülre kerül.

**Mit csinál bekapcsolva.** A csatorna indításakor a `scripts/patch-telegram-plugin.py`
(ugyanaz a script, ami a `/status`-t és a bejövő-naplót is intézi) egy kiegészítést
tesz a plugin forrására:
- a témából jött üzenet `<channel>` tagje `message_thread_id` attribútumot kap (csak
  valódi téma-üzenetnél, `is_topic_message`);
- a gépelés-jelzés a témában jelenik meg;
- a `reply` tool új, opcionális `message_thread_id` paramétere a szöveg minden darabját
  és minden csatolt fájlt a témába küldi; nem pozitív egész értékre hibát ad, és nem
  küld semmit;
- a plugin utasítása és a `telegram-reply-directive.py` hook kéri az ügynököt, hogy a
  témát adja vissza.

A Marveen saját válasz-útjai ugyanígy a témába mennek: a „Dolgozom rajta” helyőrző és
annak tartalék-küldései (`telegram_progress*.py`), a hookból megválaszolt parancsok
(`marveen-commands.py`, a futás közbeni parancsok is), és a tartalék-poller
(`channel-coordinator`) átadása.

Téma nélküli üzenetnél minden hívás pontosan ugyanaz, mint kikapcsolva.

**Közös plugin-cache.** A kiegészítés a plugin-cache-ben lévő forrást módosítja
(`$CLAUDE_CONFIG_DIR/plugins/cache`, ennek hiányában `~/.claude/plugins/cache`), és ebből
tölti a Telegram plugint minden Claude Code session, amely ugyanezt a cache-t használja, a
Marveen-en kívüliek is. Azokban is megjelenik a `reply` tool opcionális `message_thread_id`
paramétere és a témából jött üzenet tagjének attribútuma; amíg nem adják meg a paramétert,
a viselkedésük változatlan.

**Ami nem változik.** A `chat_id` ugyanaz marad, ezért a gazda-azonosítás, a parancsok
jogosultsága és a jóváhagyások nem érintettek. A riasztások, a jóváhagyás-kérések és a
hang-válasz továbbra is téma nélkül mennek ki; az ütemezett feladat eredménye csak akkor
megy témába, ha a feladat kéri (lent).

**Elnevezett témák (`/topic`).** Bekapcsolva a `/topic` megjelenik a `/help`-ben és a bot
menüjében, három alakban: a `/topic` felsorolja az elnevezett témákat, a `/topic new <név>` (író parancs,
csak a fő chatből) a Bot API `createForumTopic` hívásával új témát nyit, és a nevét a
kapott `message_thread_id`-vel a `store/telegram-topics.json`-ba menti. Erre azért van
szükség, mert ha a BotFather-ben a felhasználói témanyitás ki van kapcsolva, témát csak a
bot nyithat, és mert az azonosítót csak a Bot API adja ki. Egy már meglévő név nem nyit
új témát. Hibánál a parancs nem próbálkozik újra: egy időtúllépéses hívás a témát ettől
még megnyithatta, a válasz ezt meg is mondja. A `/topic remove <név>` (író) elfelejti a
nevet: csak a helyi sort törli, a Telegram-témát nem. Ha egy témát a Telegramban kézzel
törölnek, ez kell utána, különben az elavult sor miatt a név nem nyitható újra, és egy rá
mutató ütemezett feladat a már nem létező témába küld. A fájl annak a chatnek az azonosítóját is
tárolja, amelyikhez a témák tartoznak; ha a fő chat megváltozik, a régi témák a következő
íráskor elvesznek, és addig sem kerülnek elő. Kikapcsolva a `/topic` nem létezik (a
dashboard indításkor dönt róla), így a `/help`, a menü és a parancs-kezelés a mai.

**Ütemezett feladat eredménye témába (`telegramTopic`).** A feladat `task-config.json`-jában
a `"telegramTopic": "<név>"` egy `/topic new`-val elnevezett témát jelöl. A futtató a nevet
a `store/telegram-topics.json` alapján a téma azonosítójára fordítja, és a feladat
utasításába a `chat_id` mellé `message_thread_id`-t is ír; az ügynök így a számot kapja,
nem a névből találgat. Csak a fő ügynök Telegramon kézbesített feladatainál működik, mert
elnevezett téma csak a fő bot chatjében van, és egy téma-azonosító csak annak a botnak a
chatjében érvényes, amelyik a témát nyitotta. Ha a név nem található, a feladat egy
sub-ágensé, vagy nem Telegramon kézbesít, az eredmény téma nélkül megy a chatbe, és a
naplóban egy figyelmeztetés jelzi, miért. Kikapcsolt kapcsolónál a mezőt a futtató nem
nézi, az utasítás betűre a mai.

**Némítás.** Témás chatben a Telegram témánként némít: egy némított témából nem jön
értesítés, akkor sem, ha a chat többi része szól. Ha egy válasz „nem jött meg”, előbb a
téma némítását érdemes megnézni.

**Bekapcsolás.** Dashboard: *Beállítások → Csatornák → `TELEGRAM_TOPICS_ENABLED`*, vagy
`.env`-ben `TELEGRAM_TOPICS_ENABLED=1`. A csatorna következő indításakor lép életbe. A
`/status` „Telegram plugin-patch” sora bekapcsolva a kiegészítést is méri: ha hiányzik,
`HIÁNYZIK (témák)` sor jelzi.

**Visszaállítás.** Kapcsold KI, és indítsd újra a csatornát: a script leveszi a
kiegészítést, a plugin fájlja bájtra a kiegészítés előtti.

**Plugin-frissítés után.** Az új plugin-verziót a következő csatorna-indítás foltozza. Ha
a kiegészítés horgonyai nem illeszkednek, a kiegészítés egészében kimarad (egy hangos
sor a `store/channels-failures.log`-ban, és a `/status` is jelzi); a válaszok ilyenkor a
témán kívülre mennek, a csatorna maga működik tovább.

#### `TELEGRAM_REPLY_BUTTONS`: válasz-gombok a Telegramon

**Mire szolgál.** Bekapcsolva (alapértelmezés) az ügynök egy kérdés alá egy koppintással
választható gombokat tehet: ez a reply tool `buttons` mezője. Kikapcsolva egy ügynök sem
küld gombot. A nem üres `buttons` listát a csatorna eldobja, az üzenet gombok nélkül megy
ki, és a tool válasza figyelmezteti az ügynököt, hogy a választást sima szövegben kérje.
Az üres lista (`buttons: []`) ekkor is leveszi a korábban fent ragadt billentyűzetet. Egy
kapcsolás előtt kiküldött gombra koppintás egyszer még válaszol.

**Kikapcsolás.** Dashboard: *Beállítások → Csatornák → `TELEGRAM_REPLY_BUTTONS`*, vagy
`.env`-ben `TELEGRAM_REPLY_BUTTONS=0`. A csatorna következő indításakor a script átírja a
plugin forrását. Az ügynökök viszont addig a régi kóddal futnak, amíg a saját plugin-folyamatuk
újra nem indul: a session újraindítása hozza el náluk.

#### `TELEGRAM_REPLY_BUTTONS_MAX_AGE_HOURS`: a válasz-gombok lejárata

**Mire szolgál.** Egy régi kérdés gombjára akkor is rá lehet koppintani, amikor a beszélgetés
már rég továbblépett. Beállítva (például `24`) egy ennél régebbi kérdés gombjára koppintás nem
jut el az ügynökhöz: a felugró üzenet azt kéri, hogy a választ írd be, és a kérdés gombjai helyére
egyetlen „⏱ Lejárt, írd be a választ” gomb kerül (mint a megválaszolt kérdésnél a „✓ <felirat>”). A kor a kérdés elküldési idejétől számít (a Telegram-üzenet saját időbélyege),
így a plugin újraindítása után is érvényes. Egy már megválaszolt kérdésnél továbbra is az „Erre
már válaszoltál.” üzenet jön. A gombokat csak koppintáskor cseréli, magától nem. A felugró
üzenetek és ez a felirat a gombág többi felugró üzenetével együtt az `AGENT_TEXT_LANG` nyelvén
szólnak (`en`: angolul, „⏱ Expired, type your answer”; bármi más, vagy ha nincs beállítva:
magyarul, ahogy itt).

**Beállítás.** Dashboard: *Beállítások → Csatornák → `TELEGRAM_REPLY_BUTTONS_MAX_AGE_HOURS`*, vagy
`.env`-ben például `TELEGRAM_REPLY_BUTTONS_MAX_AGE_HOURS=24`. Egész óra 0 és 8760 között; a `0`
(alapértelmezés) kikapcsolja, és ilyenkor a plugin forrása pontosan a mai. Érvénytelen értéknél
a gombok nem járnak le, és a `store/channels-failures.log` egy sorban jelzi. A csatorna következő
indításakor lép életbe, a futó ügynököknél a session újraindításával.

#### `TELEGRAM_REACTIONS_ENABLED`: a Telegram-reakciók továbbítása

**Mire szolgál.** Ha a tulajdonos egy üzenetre emoji-reakciót tesz, az eddig nem jutott el az
ügynökhöz: a plugin a Telegram alapértelmezett frissítés-típusait kéri, és abban a reakció nincs
benne. Bekapcsolva a plugin a grammY saját alapértelmezett listáját kéri, és mellé a
`message_reaction`-t. A reakció csak a párosított tulajdonostól, a privát chatjéből megy tovább,
a plugin saját kapuján át. Az ügynök `(reaction 👍)` alakban kapja meg (mint a matricát:
`(sticker 😀)`), a `reply_to_message_id` mezőben a reagált üzenet azonosítójával. Ha az üzenetet
az ügynök küldte a plugin indulása óta, a `reply_to_text` mezőben egy egysoros kivonatot is kap
belőle (legfeljebb 300 karakter, az utolsó 500 elküldött üzenetből; újraindítás után csak az
azonosító marad). Csak a hozzáadott reakció megy tovább, a levétel nem; egyedi emoji
`(custom emoji)`-ként jelenik meg.

A reakciónak nincs saját üzenet-azonosítója, ezért nem kerül a bejövő bizonyíték-naplóba: írási
parancs (például `/model`) bizonyítéka nem lehet, a bejövő-újraküldés nem látja, és a
beszélgetés-napló (ledger) sem rögzíti. Választ sem vár rá semmi: a „Dolgozom rajta…” helyőrző
nem jelenik meg, a Stop hook nem követel rá Telegram-választ, és a kötelező-válasz direktíva
helyett az ügynök egy rövid jelzést kap, hogy ez reakció, nem kérdés.

A reakció jóváhagyás sem. A jelzés ezt is kimondja, akkor is, ha a reakció egy üzenettel együtt
érkezik: ha a lépéshez a tulajdonos kifejezett engedélye kell (jóváhagyás, kifelé ható vagy
visszafordíthatatlan lépés), az ügynök írásban kéri, és szöveges választ vár. Egy „Mehet?”-re
adott hüvelykujj egyetlen koppintás bizonyíték-sor nélkül, és nem mondja meg, mit hagy jóvá. A
hivatalos jóváhagyások az approvals API-n mennek, oda reakció nem jut el.

**Beállítás.** Dashboard: *Beállítások → Csatornák → `TELEGRAM_REACTIONS_ENABLED`*, vagy
`.env`-ben `TELEGRAM_REACTIONS_ENABLED=1`. Minden reakció egy újabb kör az ügynöknek, ezért
alapból ki van kapcsolva; kikapcsolva a plugin forrása pontosan a mai, és a Telegram a következő
indításkor visszaáll az alapértelmezett frissítés-típusokra. A csatorna következő indításakor lép
életbe, a futó ügynököknél a session újraindításával.

#### `DISCORD_PLUGIN_EXT`, `DISCORD_OWNER_USER_ID`, `DISCORD_BACKFILL`: a Marveen Discord-pluginja

**Mire szolgál.** A csatorna-indítás (`scripts/patch-discord-plugin.py`) a hivatalos Discord plugin
forrását a Marveen-változatra cseréli (`vendor/discord-plugin/<verzió>/overlay`, a különbség a
`VENDOR.md`-ben). Csak akkor, ha a telepített plugin pontosan az ismert verzió; plugin-frissítés
után a hivatalos plugin fut változatlanul, és a `store/channels-failures.log` egy `LOUD:` sorban jelzi.

**Kikapcsolás.** `DISCORD_PLUGIN_EXT=0` (csak a gazda: felülírás-kulcs, `.env`-sor nem kapcsolja ki).
A csatorna következő indításakor a hivatalos plugin áll vissza byte-azonosan.

**A gazda.** `DISCORD_OWNER_USER_ID`: csak ő kapja Discordon az eszköz-jóváhagyás kérését, és
csak az ő döntése érvényes. Üresen a fő bot egyetlen párosított DM-je; több DM mellett senki (a
kérés a terminálban marad). Felülírás-kulcs: `.env`-ből nem olvasódik.

**Pótlás.** `DISCORD_BACKFILL=0` kikapcsolja a kiesett üzenetek induláskori pótlását.

**Szerepek csatornánként.** `DISCORD_CHANNEL_POLICY` (csak a gazda, felülírás-kulcs), például
`{"<csatorna-ID>": {"allowRoles": ["<szerep-ID>"]}}`. Ahol szerep van megadva, ott a csatorna engedélyezett
felhasználói MELLETT a szerep birtokosai is írhatnak a botnak (üres felhasználói lista mellett csak ők).
A szerep **ID-ja** kell, nem a neve: a mentés a nem-ID tételt elutasítja, a csatorna-indítás pedig minden
eldobott tételt egy `LOUD` sorral jelez. Vigyázat: az `@everyone` szerep ID-ja a szerver (guild) ID-ja, érvényes
ID, tehát átmegy, és a csatornát a szerver MINDEN tagjának megnyitja.
Nem az `access.json`-ban él, mert a `/discord:access group add` a csatorna bejegyzését felülírja.
Ugyanitt kapcsolható be csatornánként a **csatorna-előzmény**: `{"<csatorna-ID>": {"history": true}}` (a
szerepekkel együtt is). Ilyenkor a botnak szóló üzenet elé bekerül, amit a csatornában a bot utolsó üzenete óta
írtak (legfeljebb 20 üzenet, csak azoktól, akik a botnak is írhatnának). Alapból ki van kapcsolva. Az értéke
idézőjel nélküli `true` vagy `false`; mást (`"true"`, `1`) és ismeretlen kulcsot (elírást) a mentés visszautasít.
Szintén itt kapcsolható be az **automatikus szál**: `{"<csatorna-ID>": {"autoThread": true}}`. Ilyenkor a botnak
szóló üzenet szálat nyit magán, és a válasz abba megy (csak olyan csatornán, ahol a botot meg kell szólítani).
Ha a szál nem nyitható meg, egy sor megy a csatornába, és az üzenet nem jut el a sessionig. Alapból ki van kapcsolva.
A `history`-hoz hasonlóan csak idézőjel nélküli `true` vagy `false` lehet.

**Másik bot üzenete.** Egy másik bot üzenete csak akkor jut el az ágenshez, ha a szövegében név szerint
megszólítja a botot (`<@bot-ID>`), egy engedélyezett szerver-csatornában, és az a bot az ID-jával szerepel a csatorna
engedélyezett felhasználói (`allowFrom`) között (üres lista mellett bot nem írhat). A `DISCORD_CHANNEL_POLICY` szerepe
botot nem enged be, csak embert. Ha az `allowFrom`-ban megnevezett bot mások szövegét teszi közzé (továbbító, idéző,
fordító bot), azok az emberek is elérik rajta át az ágenst. DM-ben soha. Hurokvédelem csatornánként: két bot-üzenet között legalább 30 mp,
10 percenként legfeljebb 3; ami fölötte jön, eldobódik, egy naplósorral.

**Kitűzés.** `DISCORD_ADMIN_ACTIONS=pin` (csak a gazda, felülírás-kulcs): az ágens kitűzhet és levehet egy üzenetet
az engedélyezett csatornákban. Üresen ezek az eszközök nem is látszanak. Üzenet törlése és szerep-módosítás nincs.

**Hangcsatorna.** `DISCORD_VOICE=1` (csak a gazda, felülírás-kulcs, alapból ki): a bot beszédet fogad és válaszol a
Discord hangcsatornáiban. Előfeltétel: `DISCORD_VOICE_DEPS=1 scripts/install-voice.sh` (a beszédfelismerő, a
felolvasó hang és a hangcsatorna-könyvtárak a `MARVEEN_VOICE_DIR` alá, alapból `~/.local/share/marveen-voice`).
- Automatikus belépés csak a `DISCORD_VOICE_CHANNELS`-ben felsorolt (vesszővel elválasztott ID-k) és az
  `access.json`-ban engedélyezett csatornákba, és csak akkor, ha párosított tag van bent. Szerverenként egy
  csatorna. Az utolsó párosított tag távozása után 30 mp-cel kilép. Üres lista: nincs automatikus belépés, csak a
  `voice_join` eszköz (a gazdának bent kell lennie).
- Csak a párosított felhasználók (`allowFrom`, és ha a csatornának saját listája van, az is) hangja jut el a
  felismerőig; másé nem is fogadódik.
- Névkapu: csak az a mondat jut el az ágensig, amelyben elhangzik a neve (`DISCORD_VOICE_WAKE_WORD`, alapból a
  `BOT_NAME` első szava). A név beszélgetést nyit az illetővel: amíg nyitva van, a mondatai név nélkül is
  átmennek, és ha a bot felolvasása közben belebeszél, a felolvasás elhalkul (`DISCORD_VOICE_BARGE_DUCK_PCT`, alapból
  25%), és csak akkor áll le, ha a leirat szót talál a beszédében; rövid hang (pl. „aha”) vagy szöveg nélküli zaj
  (forgalom, ventilátor) után visszahangosodik. `DISCORD_VOICE_BARGE_IN=0`: a felolvasás alatti beszéd nem hat rá. A beszélgetést az ágens zárja, ha a
  beszélő a nevével elköszön (a megfogalmazást az ágens ítéli meg, nincs szólista), vagy magától zárul
  `DISCORD_VOICE_CONVERSATION_IDLE_S` másodperc csend után. Egy mondat `DISCORD_VOICE_END_SILENCE_MS` csendnél
  zárul, de ha a beszélő `DISCORD_VOICE_MERGE_MS` ezredmásodpercen belül folytatja, a darabok egy üzenetként mennek
  tovább (a 15 mp-nél hosszabb beszéd is, darabolva leírva). Az eldobott mondat szövege nem kerül naplóba. `off`:
  minden mondat átmegy (kifejezett beállítás kell hozzá).
- A hangcsatorna szöveges csevegője a csatorna minden tagjának látszik: oda a leirat helyett csak a válasz megy,
  sima szövegként (fájl, gomb, embed nem), és ugyanezt fel is olvassa (`DISCORD_VOICE_TTS_VOICE`). Belépéskor egy
  sorban jelzi, hogy hallgat, és mire figyel (`DISCORD_VOICE_JOIN_NOTICE`, `{name}` a bot neve; üresen beépített szöveg).

**Kész-jel.** A megválaszolt üzenet a válasz kimenetele után ✅-t kap (sikertelen válasz után nem). Ha az
`access.json`-ban érkezés-jelző reakció is be van állítva (`/discord:access set ackReaction 👀`), az ugyanúgy megmarad.

**Slash-parancsok.** Ha a `DISCORD_OWNER_USER_ID` be van állítva, a dashboard parancslistája (ugyanaz, amiből a
Telegram-menü készül) Discord slash-parancsként is megjelenik, de csak a bottal folytatott DM-ben, és csak a
gazdának fut. A válasz ugyanaz, mint Telegramon (a parancs-hook adja, modell-kör nélkül). Discordról csak az
olvasó parancsok futnak (`/status`, `/usage`, `/board`...); egy állító parancs (`/model`, `/context clear`, a saját
parancsok) egy sorban jelzi, hogy Telegramon adható ki. A lista a csatorna indításakor frissül, és a Discordnál
csak akkor regisztrálódik újra, ha változott.

**Kapcsolat-figyelés.** A plugin 15 mp-enként nézi, él-e a Discord-kapcsolat; elakadásnál újra bejelentkezik,
de legfeljebb 5 percenként, egyre ritkábban (5-60 perc), és 24 óra alatt legfeljebb 20-szor
(`$DISCORD_STATE_DIR/reconnects.json`). A hosszú csend önmagában nem hiba, csak rossz heartbeattel együtt.

**API végpontok:**

`GET /api/settings` -- összes nem-titkos beállítás lekérése:

```bash
curl -s -H "Authorization: Bearer $(cat store/.dashboard-token)" \
  http://localhost:3420/api/settings
```

Válasz: `{ "settings": [ { "key", "type", "value", "default", "description", "module", "requiresRestart", "min", "max", "valueSet" }, ... ] }`

`POST /api/settings` -- egy beállítás mentése:

```bash
curl -s -X POST http://localhost:3420/api/settings \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $(cat store/.dashboard-token)" \
  -d '{"key": "KANBAN_WIP_WARN_PCT", "value": 75}'
```

Válasz siker esetén: `{ "ok": true, "key": "KANBAN_WIP_WARN_PCT", "value": 75, "requiresRestart": false }`

Hiba esetén: `{ "error": "..." }` (400 validációs hiba, 403 titkos kulcs, 404 ismeretlen kulcs)

**Hot-reload:** a POST sikeres mentés után a `/api/marveen` `kanbanWip` blokkja azonnal az új értékkel tér vissza (nincs szükség újraindításra, ha `requiresRestart: false`).

**Change-log:** minden sikeres POST audit-sort ír a `config_change_log` SQLite táblába (kulcs, régi érték, új érték, actor, timestamp). Titkos kulcsoknál az érték `null`-ként kerül rögzítésre. UI nincs hozzá; a tábla közvetlenül lekérdezhető.

```sql
SELECT key, old_value, new_value, actor, datetime(created_at, 'unixepoch', 'localtime')
FROM config_change_log ORDER BY created_at DESC LIMIT 20;
```

---

### autonomy-config.json struktúra

```json
{
  "version": 1,
  "categories": [
    {
      "key": "kanban_archive_done",
      "label": "7+ napos done kártya archiválás",
      "level": 2,
      "locked": false,
      "maxLevel": 3
    }
  ]
}
```

Autonómia szintek: `1` = csak jelez, `2` = javasol + jóváhagyás kell, `3` = autonóm + utólag jelent. `locked: true` esetén max szint 1 (hard safety szabály miatt nem emelhető).

### extra-hooks.json struktúra

Opcionális. Ha egy telepítés minden sub-ágensbe egy plusz hookot akar (saját PreToolUse-kapu,
műveletnapló), nem kell az `agent-scaffold.ts`-t foltozni: a bejegyzés ide kerül, és a scaffold
minden sub-ágens generált `agents/<név>/.claude/settings.json`-jába beírja, a spawnkor és a
dashboard indulásakor is (ilyenkor a meglévő ágensekre is, újraindítás nélkül).

```json
{
  "entries": [
    { "event": "PreToolUse", "matcher": "Bash", "script": "local-hooks/post-gate.py", "timeout": 120, "failClosed": true },
    { "event": "PostToolUse", "matcher": "Bash", "script": "local-hooks/action-log.py", "failClosed": false }
  ]
}
```

| Mező | Kötelező | Jelentés |
|------|----------|----------|
| `event` | igen | `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `UserPromptSubmit`, `Stop`, `SubagentStop`, `SessionStart`, `SessionEnd`, `PreCompact` vagy `Notification`. Bekapcsolt `EXTRA_HOOKS_MAIN_AGENT_WRITE` mellett csak `PreToolUse` és `PostToolUse` (ld. lent) |
| `matcher` | nem | A Claude Code matcher-e (regex), legfeljebb 500 karakter; hiányában minden hívásra fut |
| `script` | igen | Relatív út a projekt gyökeréhez képest, a `local-hooks/` mappán belül (gitignore-olt), `.py`, `.mjs` vagy `.js`; csak betű, szám és `_ . / @ + -`, `..` nélkül |
| `timeout` | nem | Másodperc, 1..600, alapból 10 |
| `failClosed` | igen | `true`: a beépített kapukkal azonos burok (hiányzó interpreter vagy a 0-tól és 2-től eltérő kilépés = tiltás, a határidő 2 mp-cel a timeout előtt). Csak `PreToolUse`-on engedett, mert `UserPromptSubmit`-en egy összeomlás minden promptot blokkolna. `false`: sima hívás, egy összeomlás nem blokkol. Egy `.py` szkript mindkét esetben `python3 -B`-vel fut (nem ír bájtkódot) |
| `scope` | nem | `"subagents"` (az alapértelmezés): minden sub-ügynök generált beállítása. `"main"`: a fő ügynök projekt-helyi `.claude/settings.local.json`-ja, amit a fő session betölt (a `--main-scope` egress-parser is ezt használja), minden parancs előtt `[ "$CLAUDE_PROJECT_DIR" = '<gyökér>' ] \|\| exit 0;`: egy sub-ügynök sessionje is betölti ezt a fájlt, és ott a hook nem csinál semmit. Csak a megjelölt extra bejegyzések cserélődnek, a fájl többi kulcsa marad. Más érték esetén a bejegyzés kimarad. Bekapcsolt `EXTRA_HOOKS_MAIN_AGENT_WRITE` mellett a `"main"` is kimarad |
| `description` | nem | Szabad szöveg, a scaffold nem használja |

Amit egy bejegyzés NEM tud: beépített hookot cserélni, törölni vagy átrendezni (a plusz hook az
eseménye beépített hookjai UTÁN kerül, és a scaffold csak a saját, `: extra-hook;` előtagú
bejegyzéseit veszi ki); a `<gyökér>/local-hooks/` mappán kívüli (a symlinkeket feloldva, így
ágenskönyvtár sem linkelhető be), ideiglenes (`/tmp`) vagy nem létező fájlra mutatni (ugyanaz a
regisztrációs őr, mint a beépített kapuknál); olyan utat vagy matchert használni, amelyben egy
`scripts/` vagy `scripts/hooks/` alatti fájlnév szerepel, mert ott élnek a beépített kapuk (a
beépített injektorok fájlnév alapján találják meg a saját bejegyzésüket); az ütköző nevű szkriptet
át kell nevezni.

Ki írhatja: a `store/extra-hooks.json` és a `local-hooks/` dönti el, mi fut MINDEN sub-ágens
sessionjében, kapu nélkül. Alapból csak a gazda, kézzel. A fő ágens csak akkor, ha a gazda ezen a
telepítésen bekapcsolta az `EXTRA_HOOKS_MAIN_AGENT_WRITE` kapcsolót (MAINEXTRAHOOKS1123):

| Kulcs | Érték | Alapérték | Hol |
|-------|-------|-----------|-----|
| `EXTRA_HOOKS_MAIN_AGENT_WRITE` | `on` / `off` | `off` | Beállítások, Agents fül, vagy a `store/config-overrides.json` kézzel |

- Csak felülírásból él (overrides-only): egy `.env` sor nem kapcsolja be. Bekapcsolni csak
  bejelentkezett gazda-session vagy teljes jogú eszközkulcs tudja, a közös tokennel nem.
- A `db-write-gate` a kapcsolót közvetlenül a `store/config-overrides.json`-ból olvassa, minden
  hívásnál, és csak az `"on"` szöveg nyitja meg (a szélső szóköz és a kis- vagy nagybetű nem számít).
  Hiányzó vagy hibás JSON-ú fájl, hiányzó kulcs, `"off"`, `true`, `"1"`, `"yes"`: KI.
- KI állásban a fő ágens a párt ugyanúgy nem írhatja, mint egy sub-ágens: a `db-write-gate`
  valódi útvonal szerint tiltja (fájleszköz, MCP-fájleszköz, Bash). BE állásban a fő ágens a gazda
  kérésére maga teszi be a bejegyzést és a szkriptet, natív eszközzel vagy Bash-sel.
- Sub-ágens egyik állásban sem írhatja a párt.
- Magát a kapcsolót egyik ágens sem írhatja: a `store/config-overrides.json` minden ágensre tiltott
  (APPROVALSLACK1030 óta), így a fő ágens a saját kapcsolóját nem tudja átállítani. Ugyanígy tiltott a
  bejelentett lenyomat (`store/.extra-hooks-digest.json`), hogy egy előre beírt lenyomat ne rejtsen el
  egy változást.
- A többi telepítési kapu-fájl (`.claude/settings*.json`, `scripts/hooks/`,
  `store/autonomy-config.json`, ...) mindkét állásban tiltott marad a fő ágensre is.

BE állásban a fájlt ágens is írhatja, ezért a dashboard csak kapu jellegű bejegyzést tölt be belőle:

- `PreToolUse` és `PostToolUse` eseményt. A többi (`UserPromptSubmit`, `SessionStart`,
  `PreCompact`, `Notification`, `Stop`, `SubagentStop`, `SessionEnd`, `PostToolUseFailure`) kimarad:
  a kontextusba író hook kimenete a sessionben gazdai visszajelzésként jelenik meg, nem egy
  megítélendő üzenetként, a többi pedig nem kapu.
- `"scope": "main"` bejegyzést sem: az a fő ágens saját `.claude/settings.local.json`-jába írna, amit
  egyik ágens sem változtathat. Ha egy korábbi szinkron írt be ilyet, a következő kiveszi.
- A kihagyott bejegyzés `error` szintű naplósort kap (`extra-hooks.json: invalid entries IGNORED`,
  az ok: `refused while EXTRA_HOOKS_MAIN_AGENT_WRITE is on`); a többi bejegyzés betöltődik.
- KI állásban a fájl a gazdáé, és a teljes eseménykészlet használható.
- Korlát: a kikapcsolás nem vizsgálja át, amit a fő ágens BE állásban írt. Kikapcsolás előtt nézd át
  a fájlt és a `local-hooks/` mappát.
- Egy `PreToolUse` vagy `PostToolUse` hook is szólhat a modellhez (tiltási ok, `additionalContext`),
  de csak egy eszközhíváshoz kötve.

A gazda minden változásról értesítést kap, a kapcsoló állásától függetlenül. Minden szinkronnál
(dashboard-indulás, sub-ágens spawn) a dashboard összeveti a fájl, az általa megnevezett szkriptek
és a `local-hooks/` minden további fájljának sha256-át (egy megnevezett szkript a `local-hooks/`
mappát az import-útján látja, így egy segédfájl is kód) a legutóbb bejelentett lenyomattal
(`store/.extra-hooks-digest.json`). Eltérésnél biztonsági értesítés megy a gazdának
(`notifySecurityEvent`, a Telegram vagy Slack riasztási csatornán): mi lett új, mi módosult, mi
tűnt el, és a kapcsoló állása. Változatlan fájlokkal egy újraindítás nem küld semmit; az első
szinkron egy nem üres fájllal egyszer bejelenti; egy törölt fájlt is bejelent. Elveszett vagy
olvashatatlan lenyomat csak értesítést okozhat, elhallgatni nem tud. A lefordított Python ugyanúgy
számít, mint bármely más fájl (`__pycache__/`, `*.pyc`: a Python ezeket futtatja, így egy becsempészett
is kód); csak a `.DS_Store` nem számít. A `.py` plusz hook `python3 -B`-vel indul, így egy szokásos
futás nem ír bájtkódot, és nem okoz értesítést. Ahol egy `.py` plusz hook már `-B` nélkül futott, ott
a frissítés utáni első szinkron az általa hagyott `__pycache__/` fájlokat egyszer bejelenti.

A gazdán és a fő ágensen a sub-ágensek self-pace kapuja nem fut. Amit ez a kapu a sub-ágensre
garantál, az szűkebb annál, hogy „a sub-ágens nem írhatja”, ezért pontosan:

- Tiltja a sub-ágens natív fájleszközös írását (`Write`, `Edit`, `MultiEdit`, `NotebookEdit`)
  bármelyikre, név és feloldott valódi útvonal szerint.
- Tiltja a sub-ágens olyan Bash-parancsát, amely **leírja** valamelyik védett nevet, kivéve, ha
  a parancs sima olvasás (`cat`, `grep`, `ls`, ...), és a kimenete nincs rá irányítva. A
  „leírja” ide érti:
  - az idézőjeles, backslash-es, `$'...'`, escape-elt és szó szerinti összefűzéses alakot
    (`lo''cal-hooks`, `ext""ra-hooks.json`, `'extra-'+'hooks.json'` egy `python3 -c`-ben);
  - az ugyanabban a parancsban szó szerinti értéket kapó változót (`D=local; ... $D-hooks`);
  - a glob-, kapcsos zárójeles vagy részben feloldatlan szót, amely a névre kibomolhat: ha a
    név saját karaktereiből legalább hármat tartalmaz (`*-hooks`, `$X-hooks`), vagy ha
    közvetlenül a valódi projektgyökér, illetve store-könyvtár alatt áll, akármennyit (a
    szó szerinti `cd`-t és a symlinkeket követi);
  - az olyan programot, amely maga nevezi el a létrehozott fájlokat (`cp`, `mv`, `ln`, `install`,
    `rsync`, `tar`, `unzip`, `cpio`, `patch`), ha magát a projektgyökeret vagy a store-könyvtárat
    kapja argumentumként.
  A szabály és az üzenete ugyanaz, mint a `store/egress-allowlist.json`-é.
- **Nem** állítja meg azt a sub-ágenst, amelyik meg akarja írni a fájlt. Átmegy minden név,
  amelyet a parancs nem ír le: a futás közben összerakott útvonal (`chr()`, `base64`, egy azt
  kiíró `$(...)`), egy korábban megírt, majd lefuttatott szkriptfájl, vagy egy másik program (egy
  értelmező, `git apply` / `git checkout`, egy build-eszköz), amely egy maga választotta könyvtár
  alá ír. Minden ágens ugyanazzal az OS-felhasználóval fut, így ezek a
  fájlok ugyanabban a bizalmi körben vannak, mint bármelyik ágens saját `settings.json`-ja,
  amelyet egy sub-ágens szintén szerkeszthet.
- A korlátot a változás láthatóvá tétele ellensúlyozza. A dashboard minden szinkronnál
  (dashboard-indulás, sub-ágens spawn) naplózza a fájl, az általa megnevezett összes
  `local-hooks/` szkript és a mappa többi fájljának sha256-át (`extra-hooks.json: sha256 of the
  file, of each script it names and of every other local-hooks/ file`). Egy tartalmat egyszer
  naplóz: az indulás utáni első szinkron mindig ír, a későbbiek csak változáskor. Egy még be nem
  jelentett tartalomról a gazda értesítést is kap (fent).

Ugyanezért nem lehet a szkript egy ágens saját könyvtárában (`agents/<név>/`): azt az ágens
semmilyen kapu nélkül írja.

Hiányzó, üres fájl vagy `{"entries": []}`: a generált beállítás bájtra azonos azzal, ami e
funkció nélkül készülne. Hibás JSON vagy rossz szerkezet: egyetlen plusz hook sem kerül be;
hibás bejegyzés: csak az marad ki. Mindkettő `error` szintű naplósor
(`extra-hooks.json: invalid entries IGNORED`), és egyik sem érinti a beépített kapukat. Ha egy
bejegyzést törölsz a fájlból, a következő spawn vagy dashboard-indulás kiveszi az ágensekből.

A fő ágens hookjai a repóban szállított `.claude/settings.json`-ban vannak, amit a scaffold nem ír
(#1305), ezért ez a fájl a fő ágensre nem hat.

A `scripts/hook-load-watch.py` a plusz `PreToolUse` hookot ugyanúgy betöltés-próbálja, mint a
beépítetteket, a `scripts/boot-hook-prune.py` pedig kiveszi, ha a szkriptje eltűnt.

---

## agents/<name>/ -- sub-ágensek konfigurációja

Minden sub-ágens mappája gitignore-olt (`agents/` mappa), így a titkos kulcsok biztonságban maradnak.

| Fájl | Módosítható | Leírás |
|------|-------------|--------|
| `agents/<name>/agent-config.json` | dashboard UI | Modell, team hierarchia, permission profil |
| `agents/<name>/.mcp.json` | kézzel | MCP szerverek listája az ágensnek (gitignore-olt!) |
| `agents/<name>/.claude/settings.json` | scaffold + kézzel | Claude Code jogosultságok, hook-ok, engedélyezett eszközök |
| `agents/<name>/CLAUDE.md` | kézzel | Az ágens instrukciói és személyisége |
| `agents/<name>/SOUL.md` | kézzel | Opcionális mélyebb személyiség-leíró |
| `agents/<name>/avatar.png` | kézzel | Az ágens Telegram bot profilképe |
| `agents/<name>/.dashboard-token` | automatikus (`AGENT_TOKENS=1` vagy `AGENT_TOKENS_FOR`) | Az al-ügynök saját dashboard-tokenje (0600); a szerver ezzel csak az ügynök-API-t engedi |

### agent-config.json struktúra

```json
{
  "model": "claude-sonnet-5",
  "profileId": "developer-senior",
  "displayName": "Kutató",
  "memoryIsolation": false,
  "team": {
    "role": "member",
    "reportsTo": "marveen",
    "delegatesTo": [],
    "autoDelegation": false,
    "trustFrom": []
  }
}
```

A `displayName` mező (opcionális) az ügynök megjelenített neve: ezt látja az ember a dashboardon, és ezt kapják a föderációs társgépek, a Gromzo és a generált Slack-manifeszt. Az ügynök azonosítója, a mappája és minden útvonal a mappanév marad. Hiányában a mappanév nagy kezdőbetűvel jelenik meg. A dashboardon az ügynök részletei ablakban, a név melletti ceruzával szerkeszthető, tulajdonosi bejelentkezéssel (`PUT /api/agents/<név>` `{"displayName": "..."}`; a megosztott token nem írhatja). A szöveg egy sorba kerül, vezérlőkarakter nélkül, legfeljebb 60 karakterre vágva; az üres név törli a mezőt.

A `memoryIsolation` mező (opcionális, alapértelmezés: kikapcsolva) az ágens fájl-alapú auto-memóriáját választja le a közös, telepítés-szintű memóriáról. Bekapcsolva az ágens indításkor saját git-gyökeret kap (stub .git az agents/<név> alatt), így a Claude Code auto-memory a saját projekt-kulcsa alá kerül, és az ágens nem látja a közös MEMORY.md-t. A megosztott SQLite-emlékek és a CLAUDE.md továbbra is elérnek hozzá. A mező bekapcsolásától a db-write-gate az ágensnek a közös jegyzet-mappa írását nem engedi (olvasni szabad); a saját mappája a következő indulásától él, addig a jegyzet a `marveen-api.sh memory-save` igével menthető (`docs/db-write-gate.md`).

Mikor kapcsold be: több-felhasználós (több megbízós) telepítésen, ágensenként, hogy az egyes megbízók memóriái ne szivárogjanak át egymáshoz. Egy-felhasználós telepítésen hagyd kikapcsolva: ott a közös MEMORY.md a flotta-szabályok szándékolt terítő-csatornája. Életbe lépés: az ágens következő (újra)indítása.

Átállítás a dashboardon, tulajdonosi bejelentkezéssel, vagy a tulajdonos Gromzo-jóváhagyásával: a fő ágens kéri (`setting-propose <ágens> AGENT_MEMORY_ISOLATION on|off <név> ...`), a kártya minden érintett nevet felsorol, és a szerver a jóváhagyás után írja be. Újraindítás nem történik. Codex-ágensre és távoli gépen futó ágensre nem kérhető, mert náluk a mezőnek nincs hatása. A rejtett `heartbeat` ágensre is kérhető: az ő `agent-config.json` fájlját a dashboard minden indulásakor újraírja, de ezt a mezőt megőrzi. Ha a mező be van kapcsolva, de a stub `.git` nem hozható létre, az ágens a közös MEMORY.md-vel indul, és a fő ágens üzenetet kap az okkal.

Visszavonás: a kapcsoló kikapcsolása. Az ágens következő indulásakor a szerver leszedi a stub `.git` mappát, de csak azt, amelyiket ő hozta létre (`.git/marveen-memory-boundary` jelölő), és amelyikbe azóta semmi nem került: nincs benne commit, index, objektum, távoli cím, saját beállítás vagy hook. Ha a jelölt stubot közben használták, a helyén marad, az ágens izolált marad, és a fő ágens üzenetet kap az okkal. Ugyanígy a helyén marad, ha az `agent-config.json` hiányzik, hibás vagy nem olvasható (ebből nem derül ki, hogy a mező ki van-e kapcsolva), és ha az ágens külön felhasználóval fut (ezt kézzel kell levenni). A jelölő nélküli `.git` mappához (az ágens saját repója, vagy a jelölő bevezetése előtti stub) a szerver nem nyúl: ezt kézzel kell megnézni és levenni. A fő ágensre nem alkalmazható (a dashboard el is rejti ott a kapcsolót).

A `skillOverrides` mező (opcionális) az ágens saját Claude Code skill-listázása: skill-név -> `"name-only"` (név leírás nélkül, a skill hívható marad), `"user-invocable-only"` vagy `"off"`. Indításkor skill-név szerint fésülődik a közös `~/.claude/settings.json` `skillOverrides`-ára, ütközésnél az ágensé nyer. Írása: `PUT /api/agents/<név>` `{"skillOverrides": {...}}` (null törli); csak `"name-only"` értékkel a közös tokennel is, `"off"` vagy `"user-invocable-only"` értékkel tulajdonosi bejelentkezéssel. A fő ágensre nem vonatkozik. Új indításkor lép életbe.

Az `env` mező (opcionális) az ügynök saját, NEM titkos környezeti változói: `{"NÉV": "érték"}`. Ezek az ügynök claude-folyamatába és minden alatta futó hook-parancsba eljutnak. A `.claude/settings.json` és a `settings.local.json` env-kulcsát a dashboard minden induláskor törli (#2497), ezért egy ügynökönkénti változónak ez a támogatott helye.
- Írása: `PUT /api/agents/<név>` `{"env": {...}}`, csak tulajdonosi bejelentkezéssel; a megosztott token és maga az ügynök nem írhatja. A `null` vagy a `{}` törli a mezőt.
- Tiltott nevek (fail-closed, a mentés ilyenkor egészében elutasítva, semmi nem íródik):
  - minden név, amit a telepítés saját kódja olvas vagy beállít (a lista a kódból generált: `src/web/agent-env-reserved.ts`, `node scripts/gen-agent-env-reserved.mjs`);
  - az útvonal- és betöltő-változók (`PATH`, `HOME`, `NODE_*`, `LD_*`, `DYLD_*` és társaik);
  - a proxy-változók bármilyen kis- és nagybetűvel;
  - minden `CLAUDE*`, `ANTHROPIC_*` és `MARVEEN_*`;
  - a csatornák, a git, az SSH és a TLS-bizalom változói.
- Az érték egy sor (sortörés, NUL és más vezérlőkarakter nélkül), legfeljebb 1024 karakter; legfeljebb 32 változó.
- Titok NEM ide való: az érték nyílt szövegként áll az `agent-config.json`-ban, és az ügynök olvashatja. A titok a Vaultba kerül (egy MCP-szerver env-jébe `vault:<id>` hivatkozással).
- Csak a helyi Claude-ügynök indítása exportálja: Codex- és távoli ügynökre a mentés elutasítva, a fő ügynökre nem vonatkozik.
- Az indító parancs ezeket közvetlenül a csatorna-állapot kerítése után, a többi fix exportja ELŐTT exportálja, így ütközésnél a dashboard értéke nyer. Indításkor újra ellenőrzi őket, és ami nem felel meg, azt kihagyja; a naplóban csak a neve áll.
- Nem titkos, és nem is rejtett: a mentett map a `GET /api/agents` válaszában is áll, tehát minden flotta-tokenes ügynök látja minden ügynök env-jét.
- Új indításkor lép életbe.

Az `extraPlugins` mező (opcionális) az ágens saját, nem-csatorna Claude Code pluginjei: `"<plugin>@<marketplace>"` azonosítók tömbje, pl. `"extraPlugins": ["shopify-ai-toolkit@claude-plugins-official"]`.
- Indításkor ezek `true`-ra kerülnek az ágens izolált `settings.json`-jának `enabledPlugins`-ében, a közös `~/.claude/settings.json`-ból örökölt lista fölé. Mindez a csatorna-szűkítés után történik.
- Erre azért van szükség, mert a saját `settings.json` `enabledPlugins`-e indításkor nem öröklődik. Ezért egy csak ennek az ágensnek futtatott `claude plugin install` bekapcsolása a következő indításkor elveszne.
- Csatorna-plugin nem adható meg (telegram, slack-channel, discord, googlechat, teams, gromzo-channel), azt a csatorna-beállítás, illetve a Gromzo-beállítás dönti el. A tiltás a plugin nevére szól, bármelyik marketplace-ről jön: egy másik marketplace-ről telepített `telegram@...` ugyanaz a kód, és bekapcsolva a saját pollerét indítaná. Ha a mező hibás (nem tömb, rossz azonosító vagy csatorna-plugin), az egész mező figyelmen kívül marad, és a napló figyelmeztet.
- A mező csak bekapcsol, telepíteni nem telepít. A plugint egyszer telepíteni kell az ágens config-mappájába: `CLAUDE_CONFIG_DIR=<agents/<név>/.claude-config> claude plugin install <id>`. Az ágens saját `installed_plugins.json`-ja ezt megőrzi.
- Kikapcsolás: töröld az azonosítót a listából, és a következő indításkor kikapcsol.
- Csak az izolált config-mappájú ágensekre hat: a saját `claudeConfigDir`-rel futó ágensre és a fő ágensre nem. Az írása az `agent-config.json` fájlban történik, a `PUT /api/agents/<név>` nem kezeli.
- A pluginon belüli egyetlen skill nem kapcsolható ki ezzel. A `skillOverrides` a marketplace-ről telepített pluginek skilljeire nem hat: a Claude Code dokumentációja szerint ezeket csak a plugin egészével lehet ki- és bekapcsolni.

---

## Linux OAuth-token race + CLAUDE_CREDENTIALS_GUARD

Linuxon a `~/.claude/.credentials.json` egy rövid életű, magától rotálódó OAuth tokent tárol, OS-szintű fájlzárolás nélkül. Ha több agent egyszerre ér a token lejáratához (jellemzően éjjel), a frissítő írásaik egymásra futnak és elrontják a fájlt, ezért reggelente minden agent `/login`-t kér. macOS-en a Keychain sorbarendezi az írásokat, ott nincs ez a hiba.

A megoldás: egy 1 éves, nem rotálódó setup-token (`claude setup-token`) a `store/.claude-oauth-token` fájlban, amit az agent-indító `CLAUDE_CODE_OAUTH_TOKEN`-ként exportál minden lokális agentnek. Ezzel a Claude Code-nak nincs szüksége a rotálódó `credentials.json`-ra. A `CLAUDE_CREDENTIALS_GUARD=1` flag bekapcsolja, hogy az indító a rotálódó `credentials.json`-t félretegye (`.credentials.json.bak`), így megszűnik a verseny.

- **Alapértelmezés: KIKAPCSOLVA.** A flag nélkül semmi nem történik (a jelenlegi viselkedés bájtra változatlan). Egy pilot-hoston kapcsold be a `.env`-ben (`CLAUDE_CREDENTIALS_GUARD=1`), ne mindenhol egyszerre.
- **Csak Linux**, macOS-en no-op (ott nincs is credentials.json).
- **Guardolt**: a rename CSAK akkor fut, ha van érvényes setup-token (formátum-ellenőrzés + egyszeri éles teszthívás, token-értékhez kötött cache-sel). Érvénytelen/hiányzó token esetén a credentials.json érintetlen marad, hogy egyetlen agent se essen ki.
- **Idempotens és visszaállítható**: a rename `.bak`-ra megy, visszavonás `mv .credentials.json.bak .credentials.json`.
- **Fontos install-konzisztencia**: a fő channels-agent a `.env` `CLAUDE_CODE_OAUTH_TOKEN`-jét használja, a sub-agentek a `store/.claude-oauth-token`-t. Bekapcsolás előtt győződj meg róla, hogy a kettő UGYANAZ az érvényes token, különben a fő agent kieshet.
- A token SOHA nem kerül logba, commitba vagy chatbe.

---

## templates/ -- ágens-létrehozási sablonok

Ezek a sablonok az ágens scaffold során töltődnek ki és kerülnek az `agents/<name>/` mappába.

| Fájl / Mappa | Leírás |
|--------------|--------|
| `templates/CLAUDE.md.template` | Alapértelmezett CLAUDE.md sablon új ágensekhez |
| `templates/SOUL.md.template` | Alapértelmezett SOUL.md sablon |
| `templates/settings.json.template` | Claude Code settings sablon (hook-ok, jogosultságok) |
| `templates/profiles/` | Permission profil sablonok (JSON fájlok) |
| `templates/scheduled-tasks/` | Beépített ütemezett feladatok (reggeli napindító, memoria-heartbeat, stb.) |

### Permission profilok (templates/profiles/)

| Profil | permissionMode | Leírás |
|--------|---------------|--------|
| `default.json` | permissive | Alapértelmezett fallback, minden engedélyezett |
| `developer-senior.json` | permissive | SSH/AWS/sudo tiltva, egyébként szabad |
| `developer-junior.json` | strict | Szigorú sandbox, csak engedélyezett útvonalak |
| `marketer.json` | strict | Marketing-specifikus hozzáférések |
| `researcher.json` | strict | Kutató profil, korlátozott írás |

A profil beállítása az ágens `agent-config.json` `profileId` mezőjével történik, és a dashboard "Ágensek" felületén módosítható.

Strict profilnál a Claude Code `dontAsk` módban fut: a parancs-behelyettesítést (`$(cat <token>)`)
az engedélylista sosem illeszti, ezért egy ilyen ágens a tokenes `curl`-recepteket nem tudja
futtatni (#2232). A dashboard-API-t a `scripts/marveen-api.sh` segéden éri el, amely maga olvassa
a tokent, és minden szöveget fájlból vesz (az igéket a `bash scripts/marveen-api.sh --help`
sorolja fel). A segéd és a `scripts/agent-msg.sh` a `developer-junior.json` engedélylistáján áll,
és a generált CLAUDE.md-blokkok strict ágensnél ezt a receptet adják; minden más ágensnél a
`curl`-recept marad változatlanul. A segéd a tokent csak loopback címre, vagy pontosan az install `.env`-jében álló
`AGENT_API_ORIGIN` / `DASHBOARD_PUBLIC_URL` címre küldi (`MARVEEN_API_BASE`), és csak `.dashboard-token` nevű fájlból olvassa.

### toolDeny -- ágensenkénti eszköz-tiltás (kontextus-fogantyú)

Az `agent-config.json` opcionális `toolDeny` mezője csupasz Claude Code eszköznevek listája
(pl. `"Artifact"`, `"Workflow"`, `"mcp__szerver__eszkoz"`), amit a scaffold MINDEN spawnkor
hozzáfűz a `.claude/settings.json` `permissions.deny` listájához. Egy egész eszköznévre szóló
deny nem csak tilt: a Claude Code az eszköz sémáját ki is hagyja a promptból, tehát ez a
per-ágens kontextus-terhelés egyik fogantyúja (egy kutató ágensnél a 7 soha nem használt eszköz
levétele -25% alapterhelést mért).

Fontos: a `.claude/settings.json` deny-listája a profilból SZÁRMAZTATOTT, a scaffold spawnkor
egészben újraírja. Egy kézzel oda írt eszköznév a következő újraindításkor nyomtalanul eltűnik;
a tartós hely a `toolDeny` mező. Minta-alakú szabály (`Bash(...)`, `Read(...)`) itt nem fogadható
el, csak eszköznév; a mező csak BŐVÍTENI tudja a tiltást, szűkíteni nem.

```json
{
  "securityProfile": "researcher",
  "toolDeny": ["Artifact", "Workflow", "AskUserQuestion", "ReportFindings", "SendFeedback", "ListAgents", "Skill"]
}
```

---

## Memória: napi napló tükör és dátumszűrő

Nincs hozzá beállítás: mindkettő mindig be van kapcsolva. Részletek: [memory-system.md](memory-system.md).

| Mi | Viselkedés |
|----|------------|
| Napló-tükör | Minden `POST /api/daily-log` bejegyzés egy `cold` tier-ű, `episodic` szektorú `memories` sort is létrehoz (`[Napló ÉÉÉÉ-HH-NN ÓÓ:PP] <szöveg>`, kulcsszó `napi-naplo, ÉÉÉÉ-HH-NN`), a kapcsolatot a `daily_log_memory` tábla tartja. A memória-tartalomszűrőn elbukó szöveg a naplóba ettől még bekerül, tükör nélkül (`memory_mirror: "skipped:content-filter"`). Az opcionális `date` (`ÉÉÉÉ-HH-NN`, a mai vagy korábbi nap) egy pótolt bejegyzést és a tükrét arra a napra teszi; hibás, nem létező vagy jövőbeli dátum 400, soha nem csendes visszaesés a mai napra. Egy korábbi napra pótolt bejegyzés tükrének címkéje óraidő nélküli (`[Napló ÉÉÉÉ-HH-NN] <szöveg>`), mert az írás ideje egy másik napé. A címke és a kulcsszó a pótolt napot viszi, a tükör `created_at`-je viszont az írás ideje, ezért a memória-keresés dátumszűrője (`date=`, `since`/`until`) a pótolt bejegyzést az írás napján találja meg; a pótolt napra a `napi-naplo, ÉÉÉÉ-HH-NN` kulcsszó vagy a `GET /api/daily-log?date=` keres. A válasz `date` mezője a ténylegesen tárolt nap. |
| Backfill | `npx tsx scripts/daily-log-backfill-memories.ts [--db <út>] [--apply]`. Alapból szárazon fut és nem ír semmit (csak olvasásra nyitja az adatbázist, migráció nélkül); `--apply` ír, idempotens. |
| Dátumszűrő | `GET /api/memories?...&date=<kifejezés>` vagy `&since=ÉÉÉÉ-HH-NN&until=ÉÉÉÉ-HH-NN`, telepítési időzóna (`APP_TZ`) szerinti naptári napokra. SQL-ben, a LIMIT előtt, minden keresési ágban. Érvénytelen érték 400. A `X-Memory-Search` fejléc `date=<tól>..<ig>` mezője mutatja a használt tartományt. |
| Relevancia | A hasonlósági küszöb (`MEMORY_VECTOR_MIN_MARGIN`, `MEMORY_VECTOR_BASELINE_MIN_ROWS`, `MEMORY_VECTOR_SMALL_CORPUS_MIN_SIMILARITY`) a dátumablakba eső jelöltekből számolódik; egy szűk ablak a kis-korpusz padlóra eshet. |
| Indexek | `memories(agent_id, created_at)`, `memories(category, created_at)` (indításkor, idempotensen). |

---

## ~/.claude/scheduled-tasks/ -- ütemezett feladatok

Minden feladat egy önálló mappa, benne két fájl. Részletes leírás: [scheduled-tasks.md](scheduled-tasks.md).

| Fájl | Leírás |
|------|--------|
| `SKILL.md` | YAML frontmatter (name, description) + a prompt törzse |
| `task-config.json` | Cron kifejezés, ágens, típus, viselkedési flagek |

---

## ~/.claude/channels/ -- csatorna-hozzáférés

| Fájl | Leírás |
|------|--------|
| `~/.claude/channels/telegram/access.json` | Telegram allowFrom lista, párosított senderek |
| `~/.claude/channels/slack/access.json` | Slack allowFrom lista |

---

## .mcp.json -- MCP szerverek

Az MCP konfigurációk scope-olva vannak: az ágensek `agents/<name>/.mcp.json` fájljaikban csak a számukra releváns szervereket tartalmazzák. A projekt gyökerében lévő `.mcp.json` a főágensre (marveen/Jarvis) vonatkozik.

```json
{
  "mcpServers": {
    "gitlab": {
      "command": "npx",
      "args": ["-y", "@zereight/mcp-gitlab"],
      "env": {
        "GITLAB_PERSONAL_ACCESS_TOKEN": "...",
        "GITLAB_API_URL": "https://gitlab.com/api/v4"
      }
    },
    "google-workspace": {
      "command": "npx",
      "args": ["-y", "google-workspace-mcp", "serve"]
    }
  }
}
```

**Fontos:** az `agents/` mappa gitignore-olt, így az `.mcp.json` titkos kulcsai nem kerülnek a repositoryba. A projekt gyökerében lévő `.mcp.json` gitignore-olt (ellenőrizd a `.gitignore`-t!).

---

## Környezeti változók (.env / launchd plist)

A főbb konfigurációs változók a launchd plist-ben (`~/Library/LaunchAgents/com.marveen.dashboard.plist`) vagy a `.env` fájlban élnek.

| Változó | Leírás |
|---------|--------|
| `CHANNEL_PROVIDER` | `telegram` vagy `slack` |
| `TELEGRAM_BOT_TOKEN` | Telegram bot API token |
| `ALLOWED_CHAT_ID` | Az egyetlen engedélyezett Telegram chat ID |
| `SLACK_BOT_TOKEN` | Slack bot token (ha Slack provider) |
| `SLACK_CHANNEL_ID` | Slack csatorna ID |
| `WEB_PORT` | Dashboard port (alapértelmezett: 3420). Telepítéskor megadható a `--port <N>` CLI flaggel (`./install-linux.sh --port 3421`) vagy env-változóként (`WEB_PORT=3421 ./install.sh`). |
| `ANTHROPIC_API_KEY` | Claude API kulcs |
| `OWNER_NAME` | A tulajdonos neve (pl. "Jónás Gergő") |
| `BOT_NAME` | A főágens neve (pl. "Jarvis") |
| `VOICE_TRANSCRIBE_INBOUND` | `1` = a text módú ügynököknél is átirat készül a bejövő hangüzenetről (alapból ki; az ügynökönkénti `voice.transcribeInbound` felülírja). Lásd `voice.md` |
| `MARVEEN_WHISPER_DEVICE` | A hangüzenet-átirat (faster-whisper) eszköze: `cpu` (alapból), `cuda` vagy `auto`. Ismeretlen értékre `cpu`. Lásd `voice.md` |
| `MARVEEN_WHISPER_COMPUTE_TYPE` | A hangüzenet-átirat számítási típusa: `int8` (alapból) vagy a CTranslate2 egy másik neve (pl. GPU-n `int8_float16`). Ismeretlen értékre `int8`. Lásd `voice.md` |
| `USAGE_LIMIT_NOTICE_ROUTE` | Hová menjen az ütemező usage-limit jelzése: `both` (alapból) = a gazda privát chatje (a képernyő-sorral) ÉS a fő ágens üzenetsora (képernyő-szöveg nélkül), `owner` = csak a gazda chatje, `main` = csak a fő ágens (ha az üzenet nem írható be, a gazda chatje). Ha maga a fő ágens fogyott ki, a gazda chatjébe megy. Azonnal hat. A `main` értéket csak a gazda állíthatja be (felülírás-kulcs); a `.env`-ben álló `main` nem hat, az `owner` igen. |
| `PERMISSION_ALERT_MARKS` | Mikor szóljon a figyelő egy megválaszolatlan engedélykérő dialógusról: vesszővel elválasztott időpontok a dialógus megjelenésétől (alapból `15m,30m,1h,2h,8h,24h`; egy al-ügynök kérdéséről a fő ügynök azonnal üzenetet kap, a gazda az első időponttól; `s`/`m`/`h`/`d`, a puszta szám perc). Az utolsó érték egyben az ismétlési idő; a `0` első értékként azonnali jelzés. Értelmezhetetlen értéknél az alapértelmezés marad, naplózva |
| `WEB_ONLY` | `true` = minden háttér-szolgáltatás ki (ütemező, router, monitorok, worker-előindítás). **Csak a folyamat környezetéből hat** (`WEB_ONLY=true node dist/index.js`); a `.env`-be írva hatástalan, mert nincs dotenv |
| `MARVEEN_ALLOW_SECOND_INSTANCE_SERVICES` | Egy második példány (git worktree, ideiglenes mappában álló klón) WEB_ONLY nélkül sem futtat háttér-szolgáltatást, mert az ütemezője a globális ütemezett feladatokat az élő sessionökbe lőné. `1` = mégis fusson (szándékos teszt-példány), és ezt indításkor figyelmeztetésként naplózza. **Csak a folyamat környezetéből hat**, mint a `WEB_ONLY`. Második példánynak a git worktree és az ideiglenes mappában (`/tmp`, `/private/tmp`, `/var/folders`, az OS tmpdir) álló klón számít: egy ezeken KÍVÜLI sima `git clone` telepítésnek számít, ott a szolgáltatások futnak, tehát ott a `WEB_ONLY=true` a védelem |
| `MARVEEN_CODEX_SANDBOX` | A dashboard a Codex-motoros ágens indításakor adja át az indítónak (`scripts/codex-agent.sh`), amely ebből állítja össze a codex CLI sandbox-profilját. Értéke az ágens `codexSandbox` beállítása a `store/agent-engine-boundary.json`-ból (ezt csak a dashboard írja; az ágens saját `agent-config.json`-ja nem dönti el): `full-access` vagy `relay` (a dashboard-hívások ilyenkor a sandboxon kívüli relay-démonon át mennek). Egy új Codex-ügynök a gazda-belépéssel létrehozva `full-access`, hacsak nem `relay`-t kér; gazda-belépés nélkül (az első futás tokenjével) létrehozva `relay`. A meglévő ügynök a tárolt profilját tartja (CODEXOPEN1214). **Nem kézzel állítandó**: a start mindig a beállított profilt írja bele (a folyamatörökölt értéket felülírja), ismeretlen értéknél az indítás hibával megáll |
| `MARVEEN_CODEX_BIN` | A Codex-motoros ágens indítója (`scripts/codex-agent.sh`) és a Codex-belépés ezt a codex binárist használja. Ha nincs beállítva, a dashboard a saját telepítését adja át (`.codex-cli/` a telepítés gyökerében), ha az megvan, különben a PATH-on talált `codex`-et (CODEXINSTALL1214). A saját telepítést az ágens-űrlap Codex-motor választásakor teszi fel vagy frissíti: `npm ci --ignore-scripts` a `scripts/codex-cli/` rögzített package.json-jából és package-lock.json-jából (verzió és integrity-hash), rendszergazdai jog nélkül, csak dashboard-belépéssel. Ha a gazda beállítja, az ő értéke érvényes, és a dashboard nem telepít |
| `MARVEEN_RELAY_DIR` | A `relay` sandbox-profilú Codex-ágens dashboard-shimje (`scripts/codex-relay/mcp-shim.mjs`) ebből a könyvtárból dolgozik: minden dashboard-hívás kérése fájlba íródik ide (`store/codex-relay/<ágensnév>/requests/`), és a sandboxon kívül futó relay-démon válaszol rájuk, így a sandboxban nem landol dashboard-token. A dashboard a generált codex-konfig `mcp_servers.marveen-dashboard.env` blokkjában állítja be, kézzel nem kell. A shim-bejegyzés akkor kerül a konfigba, ha az ágens `.mcp.json`-ja megnevezi a `marveen-dashboard` szervert, vagy ha az ágensnek `gromzo: true` van: a Gromzo-válasz (`marveen_gromzo_reply`) csak a shimen át megy ki. Egy korábban shim nélkül generált seat-konfigba a következő induláskor kerül be (CODEXGROMZOREPLY1214). A shim-bejegyzésben a `default_tools_approval_mode = "approve"` sor is ott áll: nélküle a Codex (0.177.4-en mérve) az `approval_policy = "never"` miatt minden shim-hívást megtagad. Egy e sor nélkül generált régebbi shim-bejegyzés a következő induláskor kapja meg, ha a fájlban pontosan a régebbi generált alak áll. Egy `full-access` ágens `gromzo: true` mellett ugyanezt a shim-bejegyzést kapja `marveen-dashboard` szerverként, a többi örökölt szervere mellé (az azonos nevű örökölt bejegyzés helyére), és neki is elindul a relay-démon és a Gromzo-bridge (CODEXOPEN1214). Az az ágens, amelynek csatornája a saját Telegram-botja, mindkét profilban ugyanezt a shim-bejegyzést és a relay-démont kapja, mert a válaszai (`marveen_telegram_reply`) csak a shimen át mennek ki; egy a csatorna előtt generált seat-konfig a következő induláskor kapja meg (CODEXTGREPLY1216). Full-access módban a shim nem véd tokent: az ágens a dashboard felhasználójaként maga is olvashatja. Ott a shim csak a válasz útja, ugyanazokkal a válasz-ellenőrzésekkel |
| `MARVEEN_SPAWN_BROKER` | A dashboard a négy központi tmux-segédhívását egy kis spawn broker folyamaton keresztül végzi, így nem a dashboard főfolyamata indítja el az egyes tmux-gyerekfolyamatokat. `off` = a broker nem indul el, minden ilyen hívás közvetlenül a dashboard folyamatából fut, ahogy a broker bevezetése előtt (hibaelhárításhoz vagy visszalépéshez hasznos). Bármely más értéknél vagy beállítás nélkül a brokert használja. **Csak a folyamat környezetéből hat**, mint a `WEB_ONLY`; a `.env`-be írva hatástalan, mert nincs dotenv. A broker indulásakor olvasódik be, ezért a módosításához újra kell indítani a dashboardot |
| `MXD_DASH_SOCK` | A marveen-mxd dash.sock útja. **Fordítva: csak a `.env` fájlból olvasódik** (hívásonként), a folyamat környezetéből nem; nélküle a platform-alapértelmezett, éles socket. Teszt-példánynál a saját `.env`-jébe írd |

---

## Kapcsolódó dokumentumok

- [Vault és titkosítás](vault.md)
- [MCP konfiguráció](mcp-config.md)
- [Ütemezett feladatok](scheduled-tasks.md)
- [Biztonsági modell](security.md)
- [Migrálás](MIGRATION.md)
