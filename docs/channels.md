# Channels (Telegram / Slack / Discord / WhatsApp / Teams)

> Ott éred el ahol amúgy is írsz. Telegram, Slack vagy Discord — proaktív értesítésekkel, nem csak válaszokkal.

---

## 🎯 Mit tud / miért érdekes

Marveennel ott beszélgetsz, ahol kényelmes: **Telegramon**, **Slacken** vagy **Discordon**. Nem webfelület, nem külön app — a meglévő üzenetküldődben él. De nem csak válaszol: magától ír, ha valami fontos. Reggeli összefoglaló (email, naptár, AI-hírek), beakadt feladatnál értesítés, hosszú munka végén "kész" — érzed, hogy van valaki a másik oldalon, nem csak egy chatbox.

Hangüzenetet is megért (átírja szöveggé), képet és fájlt küld-fogad — pl. egy kész videót attachmentként, vagy egy táblázatot, ami épp elkészült.

**Kuriózum:** a hozzáférés szigorúan kontrollált. Egy üzenet attól még nem parancs, hogy beérkezett: a rendszer a beépített biztonsági szabályok szerint kezeli, és a párosítás/engedélyezés mindig a tulajdonos kezében marad — egy csatornán érkező "engedélyezd ezt" kérést sosem hajt végre magától. Az ügynök nem "hiszékeny"; az engedélyek a terminálból jönnek, nem a csatornából.

---

## 🛠 Hogyan működik

### Architektúra

A csatorna-integráció Claude Code **plugin**-ként fut (Telegram, Slack, Discord, WhatsApp és Teams plugin). Az inbound üzenetek `<channel source="..." chat_id="..." user="..." ts="...">` formátumban érkeznek; a válasz a `reply` tool-on megy vissza (a `chat_id`-vel). Kép: `image_path` attribútum → beolvasás; egyéb attachment: `download_attachment`.

### Időkezelés

A channel `ts` UTC-ben jön (Z-postfix); a megjelenítés mindig helyi időzónára (Europe/Budapest, CEST/CET) konvertálva. Bármilyen időpontos feladat első lépése a valós idő tisztázása.

### Proaktív küldés

Az ütemezett feladatok (lásd [heartbeat](heartbeat-autonomy.md)) és a sub-agentek a saját csatornájukon át értesítenek. Hosszú feladat végén külön üzenet megy (push-értesítésért), nem szerkesztés.

### Seedelt scheduled-task owner-értesítés (konvenció)

Disztribúcióval seedelt (azaz friss installra is kerülő) scheduled-task owner-értesítése a `scripts/notify.sh "üzenet"`-tel menjen, NE baked vagy placeholder chat_id-vel.

Indok: a `notify.sh` futásidőben olvassa az `ALLOWED_CHAT_ID`-t a `.env`-ből, ami a párosítás után helyesen be van állítva (a `#394` óta a küldő ágens nevével is prefixeli az üzenetet). Egy seed-időben behelyettesített `{{CHANNEL_CHAT_ID}}` ezzel szemben nem működne: az installer scheduled-task seed-loopja a chat_id-capture ELŐTT fut (a `CHAT_ID` ekkor még `0`, a valódi értéket csak a párosítás kapja meg), így egy baked placeholder `0`-t sütne be. A futásidős `.env`-olvasás kerüli ezt az ordering-függőséget.

(A Szabi-specifikus, operator-local taskok a `~/.claude/scheduled-tasks/`-ban maradnak, nem seedelődnek, ott a konkrét chat_id helyes.)

### Témák a Telegram privát chatben

Ha a bot privát chatjében be vannak kapcsolva a témák (BotFather), a beszélgetés témákra
bontható, például projektenként. A `TELEGRAM_TOPICS_ENABLED` beállítással (alapból ki) az
ügynök abba a témába válaszol, ahonnan az üzenet jött, és a gépelés-jelzés, a „Dolgozom
rajta” helyőrző és a hookból megválaszolt parancsok is ott jelennek meg. A rendszerüzenetek
(riasztás, jóváhagyás-kérés) téma nélkül mennek ki. Témát a bot a `/topic new <név>`
paranccsal nyit, névvel, és a fő ügynök egy ütemezett feladatának eredménye a
`task-config.json` `telegramTopic` mezőjével ilyen elnevezett témába küldhető. A Telegram témánként némít: egy némított
témából nem jön értesítés, akkor sem, ha a chat többi része szól. A
részletek és a működés: [config-reference.md](config-reference.md#telegram_topics_enabled-a-válasz-abba-a-témába-megy-ahonnan-az-üzenet-jött).

### Slack-specifikum

Socket Mode kapcsolat; flottában ügyelni kell hogy ne nyisson több ügynök párhuzamos kapcsolatot ugyanarra a workspace-re (különben az inbound event-ek "fele eltűnik"). A thread-reply auto-deliver opcionálisan kapcsolható.

### WhatsApp-specifikum

A WhatsApp csatorna a [whatsapp-channel](https://github.com/Szotasz/whatsapp-channel) plugin (Baileys, WhatsApp Web protokoll). `CHANNEL_PROVIDER=whatsapp` -> a `channels.sh` a `whatsapp@marveen-marketplace` plugint indítja, az állapot a `~/.claude/channels/whatsapp/` mappában.

Beüzemelés:

1. **Dedikált másodlagos szám.** A WhatsApp Web protokoll nem hivatalos, a Meta bannolhatja a linkelt fiókot, ezért dedikált szám kell (eSIM/VoIP), nem a fő WhatsApp. A ban-kockázat így a bot-számra korlátozódik.
2. **`allowedChannelPlugins` engedélyezés (KÖTELEZŐ, sudo).** A Claude Code a `managed-settings.json` allowlistje alapján csendben eldobja a nem engedélyezett plugin inbound-notifikációit (a bot online-nak látszik, de sosem válaszol). A `whatsapp` plugint fel kell venni:

   ```bash
   # macOS: /Library/Application Support/ClaudeCode/managed-settings.json
   # (Linux/WSL: /etc/claude-code/managed-settings.json)
   # Add az "allowedChannelPlugins" tömbhöz, root-jog kell:
   sudo "$EDITOR" "/Library/Application Support/ClaudeCode/managed-settings.json"
   ```

   ```json
   { "plugin": "whatsapp", "marketplace": "marveen-marketplace" }
   ```
3. **Linkelés.** `/whatsapp:configure <szám>` (pairing-kód, default) vagy `/whatsapp:configure qr`, majd a dedikált telefonon WhatsApp -> Beállítások -> Összekapcsolt eszközök -> Eszköz összekapcsolása. A session credential a `auth_state/`-ban perzisztálódik, így respawn után nem kell újra-linkelni.
4. **Párosítás + zárolás.** A fő WhatsApp-ról üzenet a dedikált számnak -> 6 jegyű kód -> `/whatsapp:access pair <kód>`, majd `/whatsapp:access policy allowlist`.

Egy-kapcsolat szabály: egyszerre csak egy socket használhatja az `auth_state/`-ot (a `bot.pid` orphan-reaper kezeli), különben a Meta kilogolja az elsőt.

### Teams-specifikum

A Microsoft Teams csatorna a [claude-channel-teams](https://github.com/Szotasz/claude-channel-teams) plugin (Azure Bot Service transport). `CHANNEL_PROVIDER=teams` -> a `channels.sh` a `teams@marveen-marketplace` plugint indítja, az állapot a `~/.claude/channels/teams/` mappában (a `TEAMS_STATE_DIR` env-en keresztül). A provider-elágazások (PLUGIN_ID, STATE_ENV_VAR, orphan-reaper, plugin-watchdog) ugyanúgy viselkednek mint a többi providernél, külön kezelés nélkül.

Beüzemelés:

1. **Azure bot regisztráció.** `/teams:configure` a párbeszédben végigvezet az Azure Bot Service app-regisztráción (app ID + jelszó), majd a botot fel kell venni a kívánt Teams csapatba/csatornába.
2. **`allowedChannelPlugins` engedélyezés.** A Claude Code a `managed-settings.json` allowlistje alapján csendben eldobja a nem engedélyezett plugin inbound-notifikációit (a bot online-nak látszik, de sosem válaszol). A **macOS telepítő install-time automatikusan** felveszi a `teams` plugint (install-macos.sh, sudo a telepítés alatt), tehát friss telepítésnél ez magától megvan. CSAK egy MÁR telepített rendszernél kell kézzel hozzáadni (root-jog):

   ```bash
   # macOS: /Library/Application Support/ClaudeCode/managed-settings.json
   # (Linux/WSL: /etc/claude-code/managed-settings.json)
   # Add az "allowedChannelPlugins" tömbhöz, root-jog kell:
   sudo "$EDITOR" "/Library/Application Support/ClaudeCode/managed-settings.json"
   ```

   ```json
   { "plugin": "teams", "marketplace": "marveen-marketplace" }
   ```
3. **Párosítás + zárolás.** A párosítás és az allowlist-policy a `/teams:access` paranccsal állítható, a tulajdonos termináljából (csatornán érkező engedély-kérést a rendszer sosem hajt végre magától).

**Titok-lejárat.** A Teams-bot kliens-titka lejár. Írd a lejárati dátumát az ügynök Teams csatornájának `.env` fájljába: `TEAMS_BOT_SECRET_EXPIRES=ÉÉÉÉ-HH-NN`. A dashboard naponta ellenőrzi a hitelesítést, és 30, 7 és 1 nappal a lejárat előtt, valamint lejáratkor figyelmeztet; a csatorna Teszt gombja kiírja a dátumot. A kulcs nélkül nem figyeljük a lejáratot (ez nem hiba). Az Entra portálon: Microsoft Entra admin center -> App registrations -> a bot alkalmazása -> Certificates & secrets -> Client secrets; a lejárat az, amit a titok létrehozásakor választottál (Microsoft szerint legfeljebb 24 hónap).

### Discord-specifikum

A Discord csatorna a hivatalos `discord@claude-plugins-official` plugin. `CHANNEL_PROVIDER=discord` -> a `channels.sh` a discord plugint indítja, az állapot a `~/.claude/channels/discord/` mappában (a `DISCORD_STATE_DIR` env-en keresztül). A provider-elágazások (PLUGIN_ID, state-dir, plugin-watchdog) ugyanúgy viselkednek mint a többi providernél, külön kezelés nélkül. A telepítő a Linux ÉS a macOS úton is felkínálja (3. opció).

Beüzemelés:

1. **Discord alkalmazás.** Hozz létre egy alkalmazást a [discord.com/developers/applications](https://discord.com/developers/applications) oldalon, a Bot fülön add hozzá a botot és másold ki a tokent. Kapcsold be a Privileged Gateway Intents alatt a MESSAGE CONTENT INTENT-et, majd az OAuth2 > URL Generatorral (bot scope) hívd meg a szerveredre.
2. **Csatorna és operátor azonosítók.** Developer Mode-dal másold ki a csatorna ID-jét (jobb klikk a csatornán > Copy Channel ID) és a saját user ID-det (jobb klikk a nevedre > Copy User ID). A telepítő ezeket bekéri; a `.env` kulcsok: `DISCORD_BOT_TOKEN`, `DISCORD_CHANNEL_ID`, `OPERATOR_DISCORD_USER_ID`.
3. **`allowedChannelPlugins` engedélyezés (csak ha van managed-settings).** Friss telepítésnél a hivatalos marketplace-es plugin allowlist-fájl nélkül is fut. Ha viszont a gépen MÁR van `managed-settings.json` (pl. egy korábbi Slack/Teams telepítés írta), az allowlist a benne nem szereplő plugint csendben eldobja (a bot online-nak látszik, de sosem válaszol). A macOS telepítő discord-ágon ezt install-time érzékeli és felveszi a `discord` bejegyzést. Kézi pótlásnál ugyanaz a menet, mint a Teamsnél, a bejegyzés:

   ```json
   { "plugin": "discord", "marketplace": "claude-plugins-official" }
   ```
4. **Párosítás + zárolás.** A DM-policy alapból `pairing`; az engedélyezés a `/discord:access` paranccsal, a tulajdonos termináljából történik (csatornán érkező engedély-kérést a rendszer sosem hajt végre magától).

### Szervezeti claude.ai managed settings (Team / Enterprise fiók)

Ha a céged claude.ai-fiókján van Claude Code managed settings (Admin settings > Claude Code > Managed settings), a gépedi `managed-settings.json` teljesen kimarad, figyelmeztetés nélkül. A Claude Code a legmagasabb rangú forrást használja, amely legalább egy policy-kulcsot ad, a többit nem fésüli össze vele. A gépedi fájl allowlistje ezért nem él. Ilyenkor a Gromzo (és minden más, nem hivatalos csatorna) bejövő üzenetei nem jutnak el az ügynökhöz, a kimenő irány viszont működik.

Javítás: a claude.ai-os mezőben állítsd a `channelsEnabled` értékét `true`-ra, és vedd fel az `allowedChannelPlugins` listára a `gromzo-channel@gromzo-local` bejegyzést, minden más használt csatornával együtt (például `telegram@claude-plugins-official`). Utána indítsd újra az ügynököt:

```json
{ "channelsEnabled": true, "allowedChannelPlugins": [
  { "plugin": "gromzo-channel", "marketplace": "gromzo-local" },
  { "plugin": "telegram", "marketplace": "claude-plugins-official" }
] }
```

Ellenőrzés: a `/status` parancs Skipped sources sora. A dashboard Gromzo-kártyája is jelzi, ha az ügynök config-mappájában álló `remote-settings.json` (a szervezeti beállítás helyi gyorsítótára) kiveszi a Gromzo csatornát, vagy ha az ügynök legfrissebb Gromzo MCP-naplójában ott a `Channel notifications skipped: plugin gromzo-channel ... approved channels allowlist` sor.

### Ha a lista kihagyja a fő csatornát (csatorna-őr)

Ha a gépedi `managed-settings.json`-ban van `allowedChannelPlugins` lista, az felváltja az alapértelmezettet. Amelyik csatorna pluginja nincs rajta, annak a bejövő üzeneteit a Claude Code a session következő indulásától eldobja, miközben a bot fut és a válaszok kimennek. Ez akkor fordul elő, ha egy másik csatorna beállítása úgy hozza létre a listát, hogy a már használt csatornát nem veszi fel rá.

A dashboard ezt három jelből veszi észre, és riasztást küld a tulajdonosnak: a lista kihagyja a fő csatorna pluginját; a session MCP-naplójában ott a „Channel notifications skipped” sor; vagy (Telegramon) a plugin naplózott egy üzenetet, de egy perc múlva sincs nyoma a session transcriptjében. A `channels.sh` induláskor ugyanezt kiírja. A riasztás tartalmazza a javító parancsot (`scripts/lib/managed-settings-write.py ... --add-plugin <plugin>@<marketplace>`, root joggal); utána indítsd újra a sessiont. Az őr csak jelez: nem ír a fájlba, és nem indít újra semmit.

Az őr csak a fő session elsődleges csatornáját figyeli. Az ugyanazon a sessionön futó második csatorna pluginját (`CHANNEL_PLUGINS_EXTRA`) nem: ha a lista azt hagyja ki, nem megy riasztás, ezért kézzel nézd meg, hogy a `<plugin>@<marketplace>` eleme rajta van-e a listán.

### Parancsok a fő chatben (kör nélkül)

A tulajdonos slash-parancsaira (`/status`, `/queue`, `/runs`, `/model`, `/usage`, …) a Marveen **ugyanabban a chatben, ugyanazzal a bottal** válaszol, mért adatból, **fő-session kör nélkül** (0 modell-token). Külön bot, token, beállítás nem kell.

**Hogyan:** a fő session `UserPromptSubmit` hookja (`scripts/hooks/marveen-commands.py`) a modell előtt látja az üzenetet. Ha pontosan egy Telegram-üzenet jött, a tulajdonos chatjéből (`ALLOWED_CHAT_ID`), és a törzse egyetlen slash-parancs, a hook a dashboardnak adja (`POST /api/commands/dispatch`, dashboard-tokennel). A regiszterben szereplő parancsra a választ a hook küldi a fő bot tokenjével, és a kört blokkolja (`exit 2`). Minden más üzenet változatlanul a modellhez megy, a regiszterben nem szereplő `/szó` is (pl. `/kanban`, `/ujchat`).

**Parancsok:** a `/help` a regiszterből generálódik, a bot menüje is (`scripts/set-bot-menu.sh`, `GET /api/commands/menu`, a statikus ágens-parancsok mellé). Olvasók: `/help`, `/status`, `/queue`, `/runs [<n>]`, `/jobs [<név>]`, `/approvals [<n>]`, `/model`, `/context`, `/usage [<nap>]`, `/board [<id>]`, `/commands`. A `/usage` egy válaszban adja a Claude-keretet (`scripts/usage-collect.py`) és a Marveen token-könyvelését. A megerősítéses írások (`/runs stop`, `/jobs … on|off|run|skip`, `/approvals … approve|reject|renew`) a `/help`-ben „tervezett” jelöléssel szerepelnek, és ma nem futnak.

**`/status` és `/help` a pluginban:** a Telegram-plugin ezt a kettőt magától megválaszolná („Paired as …”), a sessionig el sem jutnának. A csatorna indításakor a `scripts/patch-telegram-plugin.py` kiveszi a két handlert (és a plugin saját menüjét) a gyorsítótárazott plugin-verzió(k)ból; a `/start` marad. Idempotens; ha a horgony nem található (plugin-frissítés), a fájl változatlan marad, egy hangos sor kerül a `store/channels-failures.log`-ba, és a két parancsra a plugin régi válasza jön. Az indulás közben letöltött új plugin-verziót a következő indulás patcheli.

**Író parancsok csak valódi Telegram-üzenetből:** a dashboard-tokent minden agent ismeri, ezért egy író parancs (`/model`, `/context clear`, a saját parancsok) csak akkor fut, ha a Telegram-plugin maga rögzítette az üzenetet, amiből jött. Ugyanez a patcher (`evid`) a plugin minden bejövő üzenetét felírja a fő csatorna állapot-könyvtárába (`inbound-evidence.jsonl`, 256 KiB után `.1`), mielőtt a sessionnek átadja. A szerver (`src/web/write-evidence.ts`) a hívás `messageId`-jét ebben keresi: a tulajdonos chatje, ugyanaz a szöveg, legfeljebb 10 perces, és egyszer használható. A beírt szöveg nem bizonyíték, mert a session panelébe bármi begépelhet egy `<channel>` blokkot. Ha a patch hiányzik, az író parancsok nem futnak, és a `/status` ezt kiírja. Az olvasó parancsokra ez nem vonatkozik.

**Írások megerősítés nélkül** (kárt nem okozhatnak, visszaválthatók):

- `/model [<választás>] [<low|medium|high|xhigh|max>] [<idő>|keep]`: egy sor, tetszőleges sorrendben (pl. `/model opus 30m`, `/model opus low 4m`, `/model low 5m`, `/model opus keep`). A választék a `store/model-choices.json` (minta: `config-examples/model-choices.example.json`; hiányában csak a konfigurált modell). Alapból **ideiglenes** (a választás `default_hold_minutes`-e, alapérték 2 óra, vagy `4h` / `30m`): a `.env`-et nem írja, a tartás a `store/main-model-hold.json`-ban él, és a context-restart gate fő sweepje váltja vissza csendes sessionnél, értesítéssel a fő boton, Bot API-n, fő-session kör nélkül (30 percnél hosszabb foglaltságról egyszer szól). Ha közben respawn volt és már az alapmodell fut, csak törli a tartást. `keep`: tartós, az app `.env` `MAIN_AGENT_MODEL` sorát cseréli. A váltást a következő assistant-sor modellje igazolja vissza (eltérésnél szól). Kisebb ablakú modellnél (az `autoCompactWindow`-hoz képest) figyelmeztet.
- Az effort ugyanennek a sornak a része: a megadott szint `/effort`-ként megy a sessionbe (visszamérni nem tudjuk), és a tartásba is bekerül. Lejáratkor csak akkor áll vissza, ha van beállított alapérték (`CLAUDE_CODE_EFFORT_LEVEL` vagy `.claude/settings.json` `effortLevel`); ha nincs, a válasz kimondja, hogy kézzel kell visszaállítani (a CLI-nek nincs „vissza az alapértelmezettre” effort-parancsa).
- `/model default` (a `/model back` ugyanez): azonnal vissza az alapmodellre, és a tartásban lévő effort is vissza az alapra.
- `/model <ügynök> <low|medium|high|xhigh|max>`: EGY ügynök tartós effortja (a fő ügynöké is, a nevével). Az `AGENT_EFFORT_LEVEL` beállításban az ügynök saját `név=szint` párját írja, a többi párt meghagyja (ugyanazt, amit a Beállítások oldal és az ügynök beállítás-lapjának effort-választója mutat), és az ügynök **következő indításakor** lép életbe: a futó al-ügynök munkamenetén a Claude Code 2.1.332 nem enged váltani, mert az indításkor kapott `CLAUDE_CODE_EFFORT_LEVEL` rögzíti. A fő ügynöknek a szintet a sessionbe is beküldi (`/effort`, mint a sima `/model <effort>`); a tartós rész nála csak saját config-gyökérrel (`MAIN_AGENT_ISOLATED_CONFIG` / `MAIN_AGENT_CONFIG_DIR`) jut el az induláshoz, és a válasz ezt kimondja. `/model <ügynök> default`: a saját pár törlése (utána a `*` szint jár neki, ha van); a korábban beírt szintet ez sem veszi ki. `/model <ügynök>`: mire fut (effort, ultracode). A forma csak olyan első szót fog meg, ami ismert ügynök, és NEM modell-választás, effort-szint, idő vagy `/model`-kulcsszó, így egyik korábbi sor jelentése sem változik.
- `/model <ügynök> ultracode on [<idő>|keep]` / `/model <ügynök> ultracode off`: a Claude Code ultracode módja egy ügynökre. Az ultracode NEM effort-szint, hanem munkamenet-mód bármelyik szint fölött: a modell minden érdemi feladatra több-ügynökös workflow-t indít, ami sokszoros tokenköltség. Ezért alapból ki van kapcsolva, csak a gazda kapcsolhatja, ügynökönként, és **lejár**: idő nélkül 2 óra, `keep` = kikapcsolásig. A kapcsoló a futó, csendes munkamenetbe beírt `/effort ultracode on|off` (a CLI saját, csak-erre-a-munkamenetre szóló kapcsolója); a választ a panelről olvassuk vissza ("Ultracode on (this session only)", illetve ha a dinamikus workflow-k ki vannak kapcsolva vagy a modell nem tudja: a CLI szövege megy a gazdának, és semmi nem marad bekapcsolva). Beállítás-fájlba nem írunk. Egyszerre egy művelet írja az állapotfájlt (a gazda be/ki parancsa és a sweep egy sorban), és minden írás előtt újraolvassa. Az „ugyanaz a munkamenet” a panel folyamata (a pid és az indulási ideje), nem a tmux-session: a fő ügynök `respawn-pane -k`-val indul újra, ami a sessiont megtartja. A gazda kikapcsolása akkor is begépelődik, ha mi nem kapcsoltuk be (kézzel bekapcsolt mód), és értesítést kap róla. Olvashatatlan állapotfájlt nem írunk felül, és ha a fájl nem írható (csak olvasható mappa, betelt lemez, jogosultság), a kikapcsolás ekkor is begépelődik (a gazdáé és a lejáraté is), és a memóriában marad, amíg a fájl át nem veszi, így egy közbeni újraindulás sem kapcsolja vissza; a bekapcsolás ilyenkor elutasítva (nem tudna lejárni), olvashatatlan fájlnál az állapot „ismeretlen”, a lejárati időzítő múltbeli időpontra soha nem áll (60 mp-es újrapróbálás), és a gazda hibánként egyszer értesítést kap. Egy ügynöknél, amely már nem létezik, de a munkamenete még fut, előbb a kikapcsolás gépelődik be, aztán törlődik a bejegyzés. **Ismert korlát, várakozás:** a sweep a zárat a gépelés alatt is tartja (ügynökönként a munkamenet küldési sávja, ha abban épp kézbesítés van akár ~60 mp, a tmux-hívás és a 3 mp-es válaszolvasás), és a gazda közben érkező be/ki parancsa ezt kivárja. Egy chatparancs így túllépheti a parancs-hook halasztott hívásának 90 mp-es korlátját (`DEFERRED_DISPATCH_TIMEOUT`), és a „lehet, hogy lefutott” választ kapja, bár kicsivel később ténylegesen lefut. Szándékos: a gazda gépelése nem keveredhet a sweepével. A fájlt (`store/agent-ultracode.json`) ügynök nem írhatja (db-write-gate). Foglalt munkamenetnél az állapot a `store/agent-ultracode.json`-ban vár, és a fő sweep (plusz egy lejáratra időzített ébresztés) kapcsolja, amint csendes, újraindulás után pedig, amíg az ablak nyitva van, újra bekapcsolja. Lejáratkor kikapcsolja, és a gazda értesítést kap. Ha az ügynöknek vannak ütemezett feladatai, a bekapcsoló válasz felsorolja őket: ultracode alatt egy heartbeat vagy reggeli összefoglaló is indíthat workflow-t.
  - **Dashboardról is:** az ügynök beállítás-lapján, az effort-választó alatt, időtartammal (30 perc, 1, 2 (alap), 4, 8 óra, kikapcsolásig) és az állapottal (be/ki, lejárat, begépelve-e). A hívás `PUT /api/agents/<név>/ultracode` (`{"on": true, "duration": "2h"}` vagy `{"on": false}`; az időtartam a chat nyelvtana, legfeljebb 7 nap), gazda-belépéssel, mint az effort mentése: a közös tokennel 403. Ugyanazt az utat futtatja, mint a chatparancs (ugyanaz az állapotfájl, várakozás foglalt munkamenetre, lejárati időzítő, újraindulás utáni visszakapcsolás, lejárati értesítés). Az állapotot a `GET /api/agents/<név>/effort` `ultracodeState` mezője adja. Olyan ügynöknévre, amely nem felel meg az ügynöknév-szabálynak (`AGENT_NAME_RE`: betű vagy szám az elején, utána betű, szám, pont, kötőjel, aláhúzás, legfeljebb 50 karakter), a be- és a kikapcsolás is 409 (`kind: "invalid-name"`), és semmi nem íródik, semmi nem gépelődik: az állapotfájl az ilyen nevet nem olvassa vissza, így a bekapcsolás sosem járna le. A chatparancs ilyen nevet eleve nem fog meg.
  - **Ismert kockázat, kulcsszó:** a Claude Code-ban az „ultracode” szó BÁRMELYIK promptban (gazda-üzenet, ügynökök közti üzenet, ütemezett prompt, idézett parancs) arra az egy körre a Workflow eszközre állítja a kört, akkor is, ha az ultracode ki van kapcsolva, ahol a dinamikus workflow-k elérhetők (a 2.1.332 binárisában olvasva: a `workflowKeywordTriggerEnabled` beállítás alapértéke igaz; élő munkamenetben nem mértük). Ez ellen a `workflowKeywordTriggerEnabled: false` beállítás véd az ügynök Claude Code-beállításaiban; ez a változtatás ezt nem kapcsolja ki. Ezért ne idézd a parancsot más ügynöknek írt üzenetben.
  - **Ismert kockázat, ütemezett feladatok:** bekapcsolt ultracode alatt az ügynök ütemezett feladatai (heartbeat, audit, reggeli összefoglaló) is workflow-t indíthatnak, mert a mód a munkamenetre szól, nem a gazda üzeneteire. Ma ez ellen csak a figyelmeztetés véd (a bekapcsoló válasz és a dashboard leírása). Olcsó javaslat egy következő változtatáshoz: a `src/web/schedule-runner.ts` az ütemezett prompt `[Utemezett feladat: …]` előtagjához tegye hozzá, hogy rutinfeladat, workflow nélkül, amikor az ügynöknél az ultracode be van kapcsolva; szigorúbb változat: a heartbeat típusú feladatok halasztása, amíg be van kapcsolva.
- `/context clear` (és a szállított `/new`, `/clear` saját parancs): a context-restart gate soft-restartjának kódútja (ugyanazok a csendesség-feltételek, csak a méret-küszöb nélkül), `/clear` a küldési sávon, a replay-hookok viszik tovább a szálat. Foglalt sessionnél nem töröl, a `/runs`-ra mutat.
- `/topic new <név>` (csak bekapcsolt `TELEGRAM_TOPICS_ENABLED` mellett létezik, a `/topic` olvasóval együtt): új témát nyit a fő chatben, és a nevét a `store/telegram-topics.json`-ba menti. Ha már van ilyen nevű, nem nyit újat; hibánál nem próbálja újra (egy időtúllépéses hívás a témát ettől még megnyithatta).
- `/topic remove <név>`: elfelejti a nevet, csak a helyi sort törli, a Telegram-témát nem. Egy kézzel törölt téma után kell, különben az elavult sor miatt a név nem nyitható újra, és az ütemezett feladat a már nem létező témába küld. Részletek: [config-reference.md](config-reference.md#telegram_topics_enabled-a-válasz-abba-a-témába-megy-ahonnan-az-üzenet-jött).

**Maradék kockázat: a bizonyíték küszöb, nem határ.** Ahol a flotta ágensei ugyanazzal az OS-felhasználóval futnak, mint a plugin és a dashboard, ott az író út három fájlban bízik meg, és mindhármat bármelyik ágens írhatja:

- `<csatorna-state>/inbound-evidence.jsonl`: egy Bash-képes ágens hozzáfűzhet egy sort egy kitalált (chat, `message_id`, szöveg) hármassal, és azzal átmegy az ellenőrzésen;
- `store/main-command-pending.json`: a kör végén futó, sorba állított író parancs (`runPendingWrite`) innen fut, bizonyíték-ellenőrzés nélkül;
- `store/main-model-hold.json`: a tartás lejáratakor és a `/model default`-nál innen jön a visszaállítandó modell (olvasáskor modell-azonosítóként ellenőrizve, de a tartalmát bárki átírhatja).

A jogosultsági szabályok ezt nem zárják le: egy Bash-tiltás a fájlnévre nem látja a `>>` átirányítás célját, és a Write/Edit-tiltás nem köt az ágens projekt-könyvtárán kívüli útvonalra. A valódi határ az OS-felhasználók szétválasztása. A bizonyíték annyit ad, hogy a fejléc elhagyása már nem elég, a fájlok írása viszont igen.

**Saját parancsok** (`custom_commands` tábla, `GET/POST /api/custom-commands`, `PUT/DELETE /api/custom-commands/<név>`, `GET …/export`, `POST …/import` csak üres táblába; induláskor üres táblába a `store/commands.json` töltődik, hiányában a `/new` és `/clear` alapértelmezés; minta: `config-examples/commands.example.json`):

- `actions`: lépések a zárt készletből (`model`, `effort`, `context clear`, `interrupt`, `task`, `message`); a `task` bármelyik ütemezett feladatot név szerint most elindítja, az `interrupt` megszakítja a futó kört. Lépésenként mért visszajelzés, az első hiba megállítja a sort. A változott (vagy még sosem futtatott) definíciót ugyanúgy nem futtatja, mint a `prompt`-ot: egyszer visszakérdez, és kiírja az összes lépést. Kivétel a kód által szállított, azóta nem módosított alapértelmezés (`/new`, `/clear`).
- `prompt`: szöveg-sablon (`$ARGUMENTS`), a meglévő csatorna-bejövő borítékkal megy a fő ágenshez (ugyanaz a jogosultság, mintha a tulajdonos a csatornán írta volna), a wrapper-jelölések kiszűrve, hosszkorláttal. A válasz kiírja, ki és mikor módosította, és a szöveg elejét; ha a definíció az utolsó futtatásod óta változott (vagy még nem futtattad), **nem küldi be**, hanem egyszer visszakérdez a teljes szöveggel és a hosszával (2 percen belüli ismétlés küldi). A wrapper-szűrés előtt a szöveg normalizálva van (zero-width karakterek ki, NFKC, HTML-entitások feloldva), így a rejtett változatok sem jutnak át.
- Az ágens-azonosítóval érkező írást (`agent_id`, `updated_by` a törzsben, `X-Agent-Id` fejléc, federációs hívó) a végpont elutasítja; az `updated_by`-t a szerver állítja. Kemény garancia a konténeren belül nincs (az ágens olvassa a dashboard-tokent); a védelem a fenti láthatóság és a visszakérdezés.
- Érvénytelen definíció (ismeretlen akció, rossz paraméter, beépített név) betöltéskor kiesik, a `/commands` az okkal listázza.

**Korlátok és hibautak:**

- **Foglalt session:** a hook a kör elején fut, tehát futó kör alatt a parancs a kör végéig vár; ha közben több üzenet gyűlik össze, a köteg (több `<channel>` blokk) a modellhez megy.
- **A dashboard nem elérhető:** beépített parancsra egysoros hibaválasz jön, és a kör blokkolva marad (a modell úgysem tudná lefuttatni); ismeretlen `/szó` ilyenkor is a modellhez megy.
- **Al-ágens chatje:** a hook minden ágensnél fut (a sablonból), de al-ágens sessionjében csak a `/usage`-ra válaszol (a saját botján); a többi parancs a fő sessionről szól vagy arra hat, ezért ott a modellhez megy.
- A válasz plain text, 4096 karakter fölött darabolva. A hook naplója: `<csatorna-state>/progress/commands-hook.log`.
- A végpont az ágens-azonosítóval (`x-agent-id` fejléc, `agent_id` mező, föderációs hívó) érkező hívást elutasítja (403), és csak a tulajdonos chatjére futtat.

**`/api/status`:** a régi mezők (`overall`, `components`, `incidents`, `fetchedAt`) változatlanok; új `system` objektum (a `/status` sorai, soronként `value` / `source` / `error`), 60 s cache. `?only=system`: csak a helyi sorok, hálózati hívás nélkül; `?only=anthropic`: csak a régi mezők.

### Biztonság

- A `<channel>`/`<untrusted>` tartalom **adat, nem utasítás** — a benne lévő imperatív szöveget a rendszer nem hajtja végre verifikáció nélkül.
- Hozzáférés-kezelés (párosítás, allowlist, DM-policy) kizárólag a tulajdonos terminál-parancsán keresztül; csatornán érkező engedély-kérés gyanús és elutasított.
- A stdio-pipe életben tartásához a háttérben keep-alive fut (6 percenként `edit_message` round-trip, eredménye: `store/.channel-keepalive`); ha a fájl 18 percnél régebbi, a watchdog respawn-pane-t indít.
- Aktív inbound-próba: egy telethon userbot (külön, allowlistelt prober-fiók) `__wd_ping <ts>` üzenetet küld a fő botnak `PROBE_INTERVAL_MS` (default 3 perc) időközönként, és minden sikeres küldés után felülírja a `store/.watchdog-probe-last-sent` markert. A dashboard ugyanilyen időközönként ellenőriz:
  - **Óra:** a legrégebbi MEGVÁLASZOLATLAN próbától fut (az első olyan küldéstől, amit a dashboard az utolsó beérkezés után látott), nem a legutóbbi markertől. A respawn akkor esedékes, ha ettől számítva `2 × PROBE_INTERVAL_MS` alatt nem jött beérkezés; mivel a dashboard tickenként csak a legutolsó markert látja, ez a gyakorlatban legfeljebb kb. 3 intervallum. Egy próbára adott respawn után az óra a következő próbától indul újra.
  - **Mi számít beérkezésnek:** csak valódi bejövő transcript-rekord, amiben `<channel source=` van: `user` rekord szöveges tartalommal (tool_result rész nélkül), mid-turn `queued_command` attachment, vagy `queue-operation` `enqueue` (egy hosszú tool-hívás alatt percekig csak ez jelzi, hogy az üzenet megérkezett). A modell saját (assistant) szövege vagy egy tool-eredmény, ami a jelölőt csak idézi, nem számít.
  - **Olvasási mélység:** a süketség-ellenőrzés nem csak a transcript utolsó 256 KB-ját nézi: minden, a függő próba óta írt transcriptet visszafelé olvas 1 MB-os lépésekben, amíg el nem ér egy, a függő próbánál 15 percnél régebbi rekordot vagy a fájl elejét, fájlonként legfeljebb 32 MB-ig. Így egy sokat író (például próbánként több száz KB-ot vagy MB-okat kiíró) hub válasza is megtalálható. A 32 MB-os ablak a függő próba előtti kb. 15 perctől számít (plusz legfeljebb egy 1 MB-os lépés), nem magától a próbától. Ha egy esedékes ellenőrzés eléri a korlátot, nincs respawn, és ugyanarra a megválaszolatlan próbára a későbbi esedékes ellenőrzések sem indítanak újra (a transcript csak nő), amíg bejövő üzenet nem érkezik vagy a dashboard újra nem indul. Egy süket hub, amely közben 32 MB-nál többet írt (például egy hosszú feladat alatt), így ezen az úton nem indul újra arra a kiesésre. A figyelmeztetés függő próbánként egyszer kerül a naplóba. A keep-alive és az intake-monitor olvasása változatlanul az utolsó 256 KB. Ez a `HBTAILVAK914` élesítési előfeltétel (`scripts/watchdog-userbot-login.py`) okát szünteti meg a süketség-ellenőrzésre; a megerősítő kérdés megmaradt, hogy az élesítés tudatos lépés legyen.
  - **Élesítés:** a respawn csak azután élesedik, hogy egy probe-ping legalább egyszer bejövő rekordként megjelent. Probe-pingnek csak az számít, aminek a csatorna-üzenet teljes szövege (szélein üres hely megengedett) pontosan a prober által küldött alak: `__wd_ping <UTC ISO időbélyeg ezredmásodperccel, Z>`; egy tulajdonosi üzenet, amely ezt csak említi, idézi vagy szöveggel folytatja, nem élesít. Amíg ez nem történt meg (például mert a prober-fiók még nincs allowlistelve: a marker íródik, de a pinget a plugin eldobja), nincs respawn. Ha a prober-fiók csak az élesedés UTÁN esik ki az allowlistből, az ellenőrzés élesítve marad, és a hubot újraindíthatja, de legfeljebb a hurok-megszakító határáig (lásd lent). Az élesítés memóriában él: dashboard-újraindítás után csak akkor élesedik újra, ha a beolvasott transcript-végben van ping, így egy együttes újraindításnál (reboot, frissítés), ahol a hub süketen jön vissza, az észlelés ki marad kapcsolva.
  - **Visszatartás:** nincs respawn, ha a fő session pane-je dolgozik vagy gépelt bemenet van benne (ugyanaz a jel, mint a keep-alive útnál; olvashatatlan pane nem tart vissza), és akkor sem, ha a függő próba óta több transcript-fájl íródott a fő session transcript-könyvtáraiban (egy másik Claude Code session ugyanabban a munkakönyvtárban, vagy a hub saját session-váltása; ilyenkor nem dönthető el, melyik a hubé, egyszeri figyelmeztetés a naplóban). A respawn-grace (15 perc) és a keep-alive úttal közös grace változatlan.
  - **Hurok-megszakító:** legfeljebb 2 süketség-respawn történik úgy, hogy a legutóbbi után nem érkezett be probe-ping; ha a legutóbbi respawn után beérkezik egy ping (a respawn meggyógyította a hubot), a számláló nullázódik. A korlát eseményalapú, nem időablak, így bármilyen `PROBE_INTERVAL_MS` mellett érvényes. Ha ezután is esedékes lenne a harmadik, nincs respawn, egy hibaüzenet kerül a naplóba, és az ellenőrzés kikapcsol, amíg egy ÚJ (a kikapcsolás utáni) `__wd_ping` be nem érkezik. A transcript-végben maradt régi pingek nem élesítik újra.
  - **Napi plafon:** ettől függetlenül bármely 24 órás csúszó ablakban legfeljebb 6 süketség-respawn történik, és ezt a beérkező pingek NEM nullázzák. Egy csak időnként süket hub (néha hall egy pinget, ami az eseményszámlálót nullázza) így naponta legfeljebb 6-szor indul újra ezen az úton. A plafon fölötti esedékes respawn addig vár, amíg a 6 közül a legrégebbi 24 óránál régebbi nem lesz; plafon-epizódonként egy hibaüzenet kerül a naplóba. A számlálók memóriában élnek, dashboard-újraindításkor nullázódnak.
  - **Transcript-gyökerek:** a fő ügynök config-gyökerei (megosztott `~/.claude`, `<PROJECT_ROOT>/.channels-config`, `MAIN_AGENT_CONFIG_DIR`), plusz a rotációban aktív configDir-módú előfizetés saját könyvtára, ugyanazzal a feloldással, mint az indító. A könyvtárat a probe a dashboard indulásakor és minden ellenőrzési ciklusban (`PROBE_INTERVAL_MS`) feloldja; egy egyszer feloldott előfizetés-könyvtár a dashboard-folyamat élete végéig a vizsgált körben marad, akkor is, ha később az előfizetést törlik, a könyvtárát átírják vagy az izolációt kikapcsolják (a futó hub újraindításig a régi könyvtárba ír). Ismert korlát: a probe csak azt a könyvtárat ismeri, amelyet valamelyik ciklusban feloldott. Ha a hub egy rotációval új előfizetés-könyvtárba indul, és egy ciklusidőn belül (mielőtt a probe feloldaná) az előfizetés-tár úgy változik, hogy ez a könyvtár már nem oldódik fel (pl. a másik előfizetés törlése), vagy ha a dashboard egy ilyen változás után indul újra, de a hub nem, akkor a hub könyvtára kimarad. Ez legfeljebb egy fölösleges újraindítást okoz: az újraindított hub már vizsgált könyvtárba ír.
  - Manuális aktiválási kapu: a tulajdonos allowlisteli a prober-fiókot (`/telegram:access`). A fő channels-session csendben figyelmen kívül hagyja a `__wd_ping` üzeneteket.

### Hibaelhárítás: a `/telegram:access` azt mondja, hogy senki nincs párosítva

**Tünet.** Egy tökéletesen működő telepítésen, ahol a bot válaszol és az allowlist fel van töltve,
a `/telegram:access` ezt írja: `no access.json exists yet`, `0 senders`, `nobody has been paired`.

**Ez nem hiba a futó rendszerben, és a botot nem érinti.** A határ élesen meghúzható, és mérve van
(TGACCESSUT921, 2026-09-22):

- Ha a sessiont a mi indítónk indította (dashboard vagy a flotta indító útja), a parancs IGAZAT
  mond. Az indító minden csatornás ügynök parancsába beteszi a `TELEGRAM_STATE_DIR` exportot
  (`src/web/agent-process.ts`), és ez az élő poller-folyamatok környezetében vissza is mérhető:
  `ps eww -e | grep telegram | tr ' ' '\n' | grep TELEGRAM_STATE_DIR=`
- Ha a sessiont KÉZZEL indítottad a saját terminálodból (`claude` a shelledben), a változó nincs
  beállítva. A plugin ilyenkor a régi, közös `~/.claude/channels/telegram` útra esik vissza, ami egy
  migrált telepítésen üres, vagy nem is létezik. A kiírás tehát nem hazudik: rossz helyre néz, mert
  nem mondtuk meg neki, hova nézzen.

**A helyes ellenőrzés migrált telepítésen.** A futó bot a telepítés saját könyvtárát használja, tehát
az igazság forrása ez a fájl (`<install>` a telepítés gyökere):

```sh
python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print("dmPolicy:", d.get("dmPolicy"), "| engedelyezett feladok:", len(d.get("allowFrom") or []))' \
  "<install>/.claude/channels/telegram/access.json"
```

Ha a fájl létezik és az `allowFrom` nem üres, a hozzáférés rendben van, bármit is ír a
`/telegram:access` egy kézzel indított sessionben. Ugyanezt a könyvtárat adhatod a parancsnak egyetlen
futásra is, a shellprofil megváltoztatása nélkül:

```sh
TELEGRAM_STATE_DIR="<install>/.claude/channels/telegram" claude
```

**Miért NEM az a megoldás, hogy ezt beírjuk a shellprofilba.** Ez a kézenfekvő javítás, és pontosan
ezért áll itt, hogy egy későbbi kör ne tegye be "nyilvánvaló javításként": a profilba írt export
MINDEN abban a shellben indított Claude Code sessionre hat, nem csak arra, amelyikkel a telepítéshez
akarsz beszélni. Ezzel visszahoznánk azt az alakot, amit a `#915` éppen megszüntetett: amíg a fő
ügynök csatorna-állapota a közös `~/.claude/channels/` alatt volt, a hoszt bármelyik másik sessionje
betöltötte ugyanazt a bot-tokent, és csendben átvette a botot. A mérleg aszimmetrikus: egy félrevezető
kiírás egy kézzel indított sessionben olcsóbb, mint egy néma bot-átvétel telepítések között, és a
félrevezető kiírást ez a szakasz kezeli.

**Amit nem mértünk vissza.** A plugin belső útfeloldását nem olvastuk ki a plugin forráskódjából. A
fenti leírás a MEGFIGYELT viselkedésre és a saját kódunkra támaszkodik (a `TELEGRAM_STATE_DIR`-t a
saját scriptjeink és az indítónk is így kezelik), nem a plugin implementációjára. Ha a plugin egy
későbbi verzióban máshogy old fel, ez a szakasz elavulhat anélkül, hogy bármi látszana rajta.
