# Ügynök-flotta + inter-agent kommunikáció

> Nem egy asszisztens, hanem egy csapat. Specializált ügynökök, akik közvetlenül üzennek egymásnak és együtt visznek végig projekteket.

---

## 🎯 Mit tud / miért érdekes

Marveen egy **orchestrator** (PM-szerep), aki egy specializált ügynök-flottát koordinál — mindegyiknek megvan a maga szerepe (pl. backend-fejlesztés, marketing/frontend, videó, kutatás). Egy nagy feladatnál az orchestrator felbontja a munkát, kiosztja a megfelelő ügynöknek, és összefogja az eredményt.

Az ügynökök **közvetlenül üzennek egymásnak** egy közös üzenetsoron keresztül — nem rajtad keresztül megy minden. Az orchestrator delegál, a szakértő-ügynök dolgozik és visszajelez, te csak a lényeget kapod.

**Kuriózum:** a flotta órákon át önállóan visz végig komplex, több-lépéses projekteket — pl. az egyik ügynök kész a PR-rel, a marketing-ügynök ugyanabból a munkamenetből megírja a bejelentés-szöveget, mindkettő Telegramra értesít. Te a mérföldköveket kapod, nem a belső csevegést.

---

## 🛠 Hogyan működik

### Felépítés

- Minden ügynök egy külön **tmux-session**-ben futó Claude Code példány, saját munkakönyvtárral és `CLAUDE.md`-vel (szerep-specifikus instrukciók).
- Az orchestrator (fő-agent) a dashboardot + a channel-integrációt is futtatja; a sub-agentek a feladataikon dolgoznak.

### Inter-agent üzenetek

Közös SQLite üzenetsor + API:

```
POST /api/messages   { "from": "<agent>", "to": "<agent>", "content": "..." }
GET  /api/messages?agent=<agent>      # státusz
PUT  /api/messages/<id>   { "status": "done"|"failed", "result": "...", "notify": false }
```

A lezárás (`PUT`) alapból egy `[Eredmény] msg_id:<id>` nyugtát küld vissza az eredeti feladónak. Delegált feladatnál ez maga az eredmény; **bejövő riport vagy értesítés** lezárásakor viszont csak a feladó sorát növeli, ezért ott `"notify": false` kell (valódi JSON boolean; a `"false"` string 400-at kap). Ugyanez a szabály minden ügynök `CLAUDE.md`-jében generált szakaszként áll (`message-close`).

A rendszer az üzenetet a célpont ügynök tmux-session-jébe juttatja (`[Uzenet @<felado>-tol]: ...` formátumban), aki feldolgozza és a saját csatornáján válaszol. Csak futó (tmux-session-nel rendelkező) ügynöknek lehet üzenni. Távoli ügynöknél ez azt jelenti, hogy az ssh-kapcsolat és a laptop tmux-szervere elérhető kell legyen a delivery-loop ciklusában; ha nem az, az üzenet a sorban marad és visszakapcsoláskor kézbesül (lásd [Távoli ügynökök](#-távoli-remote-ügynökök)).

A címzett lehet egy **másik Marveen-rendszer ügynöke** is, rendszer-minősített névvel (`to: "teodor/backend-dev"`) — ilyenkor az üzenet HTTPS-en át a társrendszer inboxába kerül. Részletek: [Föderáció](federation.md).

### Életciklus

```
POST /api/agents/<name>/start   # ügynök indítása (tmux + claude --continue)
POST /api/agents/<name>/stop
GET  /api/agents/<name>/status
GET  /api/agents                # flotta-lista
```

Az indítás kezeli a Claude Code "resume summary" modal automatikus elutasítását, hogy a friss session ne ragadjon be.

A teljes életciklus (start/stop/status/lista) és az inter-agent üzenetküldés **távoli ügynöknél is működik**, ssh-n keresztül (lásd lentebb) -- a helyi ügynökök viselkedése változatlan.

### Pluginok izolált config-mappában

Minden al-ügynök (és izolált módban a fő ügynök is) saját config-mappából fut (`agents/<név>/.claude-config`, a fő ügynöknél `.channels-config`). A plugin-kód nem duplikálódik: a `plugins/cache`, `plugins/marketplaces` és `plugins/data` symlink a közös `~/.claude/plugins` alá. Saját fájlja viszont van az ügynöknek: a `plugins/installed_plugins.json` (melyik plugin van telepítve) és a `settings.json` (`enabledPlugins`: melyik van bekapcsolva).

**Induláskor** (`provisionIsolatedConfigDir`, minden indításnál lefut) a saját `installed_plugins.json` a közössel **összefésül**, nem íródik felül (#2780):

- ami a saját registryben már szerepel, az marad; csak a project-scope bejegyzések `projectPath`-ja áll az ügynök mappájára;
- ami a sajátból hiányzik, vagy üres tömbként áll benne, az a közösből kerül be, az ügynök mappájára állítva;
- a sérült vagy nem objektum saját fájl a közösből épül újra.

A `settings.json` `enabledPlugins` kulcsát minden induláskor a közös `~/.claude/settings.json`-ból veszi; a saját fájl korábbi értéke ebben a kulcsban nem marad meg. A csatorna-pluginok (telegram, slack, discord stb.) értékét az indítás az ügynök csatorna-beállításából számolja, azokhoz kézzel ne nyúlj.

**Egy plugin levétele a flottáról** ezért ügynökönkénti lépés, és a sorrend számít. A közös fájlok szerkesztése a fő ügynök vagy az üzemeltető dolga (al-ügynök ezeket nem írhatja):

1. A közös `~/.claude/plugins/installed_plugins.json`-ból vedd ki a plugin bejegyzését. Ez az első: amíg a közösben szerepel, az ügynök saját registryjéből kivett bejegyzés a következő induláskor visszakerül.
2. Minden izolált config-mappa `plugins/installed_plugins.json`-jából vedd ki ugyanazt (`agents/*/.claude-config/plugins/`, és ha a fő ügynök izolált, `.channels-config/plugins/`). A közösből való kivétel ezekből nem veszi ki.
3. A közös `~/.claude/settings.json` `enabledPlugins` alatt állítsd `false`-ra (vagy töröld). Ez minden ügynök saját `settings.json`-jába a következő induláskor átkerül. Ha egy ügynök projekt-szintű `agents/<név>/.claude/settings.json`-jában is szerepel `true`-val, ott is állítsd át: a dashboard ott a nem-csatorna kulcsokat érintetlenül hagyja.
4. Indítsd újra az érintett ügynököket; a változás a következő indulással él.

Miért kell a 3. lépés is: a #2780 mérése szerint (2026-11-07) ha egy bekapcsolt plugin a registryből hiányzik, a Claude Code induláskor újratelepíti.

A `claude plugin uninstall` helyett a fenti fájl-lépéseket ajánljuk. A parancs a súgója szerint (`claude plugin uninstall --help`, Claude Code 2.1.325) a `--keep-data` nélkül a plugin adat-mappáját (`plugins/data/<id>/`) is törli, ami izolált config-mappában symlink a közösre, tehát a többi ügynöké is. Ezt nem mértük; ha mégis a parancsot használod, config-mappánként (`CLAUDE_CONFIG_DIR=<mappa>`) és `--keep-data`-val.

A `scripts/lib/channel-plugin-refresh.sh` (az `update.sh` hívja) pluginokat **nem** vesz le: csak `claude plugin update`-et futtat ott, ahol a registry már tartalmazza a plugint.

### Saját setup-token fájl (`oauthTokenFile`)

Alapból minden helyi al-ügynök a flotta setup-tokenjével indul (`store/.claude-oauth-token`).
Ha egy ügynöknek SAJÁT tokennel kell futnia (például hogy ne a flotta kvótáját terhelje), az
`agents/<név>/agent-config.json`-ba kerül egy abszolút út:

```json
{ "oauthTokenFile": "/home/<user>/.config/marveen/tokens/<név>.token" }
```

Az indító a flotta-fájl HELYETT ezt exportálja, ugyanabban az alakban
(`export CLAUDE_CODE_OAUTH_TOKEN="$(cat '<fájl>')"`), tehát a token értéke nem kerül a
launch-parancsba és a `ps`-be. Az ügynök ugyanúgy izolált `CLAUDE_CONFIG_DIR`-t kap, mint
flotta-tokennel; csak a token forrása más.

**Fail-closed:** ha a mező jelen van, de nem használható, az ügynök NEM indul (hangos
naplóbejegyzés, a start-hívás hibát ad), és a flotta-tokenre SOHA nem esik vissza. Nem
használható a mező, ha:
- az út nem abszolút, vagy nem csak betűt, számot és `_ . / -` jelet tartalmaz, vagy van benne `..`;
- a fájl hiányzik, nem sima fájl (például symlink), nem a futtató felhasználóé, vagy a módja
  bővebb, mint `0600`;
- a tartalom üres, nem `sk-ant-oat` kezdetű, szóközt vagy vezérlőkaraktert tartalmaz, vagy
  maga a flotta-fájl, illetve annak másolata;
- az ügynök beállítása mellett nem tudna hatni: fő ügynök, távoli ügynök, `authMode`
  `own_team` vagy `api`, kifejezett `claudeConfigDir` vagy `claudePlan`;
- Claude-modellnél az izolált config-könyvtár nem hozható létre (a közös `~/.claude`-ban a gazda
  belépése is ott van; lejárt belépő-fájl mellett az env-token nyer, a macOS Keychain-belépést nem mértük).

A naplóba és az API-ra csak a fájl útja és a lenyomat (a token sha256-jának első 8 karaktere)
kerülhet; a token értéke soha. A mező csak kézzel írható az `agent-config.json`-ba (a
`PUT /api/agents/<név>` nem írja): a dashboard-token az egész flottánál ott van, egy API-írási
út bármelyik ügynöknek megengedné, hogy egy másik ügynök hitelesítő-forrását átállítsa.
A mező gép-specifikus: bundle-importkor eltávolításra kerül (lásd lent).

---

## 🌐 Távoli (remote) ügynökök

Marveen egy always-on orchestrator gépen fut. Egy ügynök beállítható úgy, hogy a **tmux-session-je egy távoli gépen** (pl. egy fejlesztői gépen) fusson egy ott megadott munkakönyvtárban, miközben Marveen az orchestratorról indítja, állítja le, kérdezi le és üzen neki -- mindezt ssh-n keresztül.

### ⭐ Alapelv: az ügynök élete független az ssh-kapcsolattól

A távoli ügynök egy **detached tmux-session**-ben fut a távoli gép saját tmux-szerverén (`tmux new-session -d`), így a `claude` process a tmux-szerver gyereke, NEM az ssh-é. Következmények:

- Egy ssh-szakadás SOHA nem állítja le a távoli ügynököt. A távoli gépen tovább fut és dolgozik; csak Marveen üzenés/megfigyelés képessége szünetel, és visszakapcsoláskor folytatódik.
- A sorban álló inter-agent üzenetek és ütemezett feladatok kivárják a szakadást, és visszakapcsoláskor kézbesülnek (a router 1 óra után dob el egy üzenetet, ha addig nem elérhető).
- A dashboard `unreachable` állapotot mutat (nem `stopped`), és az auto-restart NEM indítja újra az elérhetetlen ügynököt.
- Leállás CSAK explicit `POST /stop`-ra történik.

### Beállítás

```
PUT /api/agents/<name>/remote   { "host": "devbox", "workdir": "/home/user/projekt" }
PUT /api/agents/<name>/remote   { "host": "", "workdir": "" }   # törlés -> újra helyi
```

- `host`: ssh-destination -- alias a `~/.ssh/config`-ból (ajánlott) vagy `user@host`. **NINCS `:port`** a host-stringben; a portot a `~/.ssh/config` `Port` direktívájába tedd. Shell-metakarakter nem engedett.
- `workdir`: **abszolút** elérési út a távoli gépen (relatív/tilde nem engedett, hogy a `--continue` projekt-kódolás determinisztikus legyen).
- Csak ha MINDKETTŐ érvényes, lesz az ügynök távoli; félig konfigurált ügynök helyi marad. A fő ügynök (`marveen`) mindig helyi.
- A `GET /api/agents` válaszban megjelenik a `remoteHost`, `remoteWorkdir` és a `runState` (`running` | `stopped` | `unreachable`).

### ssh-config előfeltétel (orchestrator oldal)

A kód minden ControlMaster/keepalive/ConnectTimeout/BatchMode opciót `-o` flag-gel ad át, így egy minimális stanza elég:

```
Host devbox
  HostName <tavoli-ip-vagy-host>
  User <username>
  # Port 22   # ha nem a default
```

Kell még: jelszó nélküli ssh-kulcs az orchestratortól a távoli gépig (a `BatchMode=yes` miatt soha nem blokkol promptra). A kód `ControlMaster`-multiplexinget használ egy privát socket-könyvtárban (`$XDG_RUNTIME_DIR/marveen-ssh`, mode 0700), hogy az 5mp-es delivery-loop és a watcherek egy kapcsolatot újrahasználjanak.

### Indítás / auth előfeltétel a távoli gépen

- `tmux` és `claude` legyen PATH-on a távoli gépen, és a `claude` legyen bejelentkezve.
- **Ellenőrizd nem-interaktív ssh-kontextusban** (a macOS Keychain nem feltétlenül elérhető ssh-spawnolt processznek):

  ```
  ssh devbox 'which claude && claude --version'
  ```

  Ennek sikerülnie kell. Ha az OAuth-credential nem elérhető nem-interaktívan, állítsd a távoli `claude`-ot API-kulcsos loginra. A `start` egyébként eleve elutasítja az indítást, ha a `which claude` elbukik.

### Működési modell: launch-only, channel-less

A távoli ügynök a távoli gép SAJÁT `~/.claude` loginját és a távoli munkakönyvtár `CLAUDE.md`-jét használja. Nem visz át channel-tokent/vault-titkot/settings.json-t -- inter-agent only (Marveen delegál, az ügynök inter-agent üzenetben jelez vissza).

### Scaffolding-szinkron

Az `agents/<name>/` mappa **gitignore-olt**, így a távoli ügynök viselkedését a távoli munkakönyvtár `CLAUDE.md`-je + a távoli gép `~/.claude` loginja adja -- az orchestrator-oldali persona-fájlok (CLAUDE.md/SOUL.md/skillek) nem szinkronizálódnak automatikusan a távoli gépre.

Ha azt akarod, hogy a távoli ügynök a flotta personáját vigye, tedd azokat a fájlokat a távoli munkakönyvtárba (annak saját git/sync-csatornáján át), vagy vedd fel az `agents/<name>/`-t egy szinkronizált útvonalra. Ez üzemeltetői (infra) döntés, nem repo-változtatás.

### Delegálási elv

Egyértelmű szerep-feladatnál az orchestrator magától delegál (nem kérdez minden lépésnél). A feladat kanban-kártyán fut (lásd [kanban](kanban.md)), az `assignee` a felelős ügynök. Az asset-előállító ügynökök (pl. videó) a végeredményt közvetlenül a felhasználó csatornájára küldik.

---

## 🔍 Persona-modell megfelelőség elemzés

> Minden ügynökhöz hozzárendelt modell **elemzésre és optimalizálásra alkalmas** a tényleges terhelési jelek alapján.

### Mi ez?

Az Ügynökök képernyőn elérhető **"Javaslat"** gomb kiértékeli, hogy az egyes agensekhez rendelt Claude-modell összhangban van-e a persona szerepével és a mért terhelési mutatókkal. Az elemzés eredménye:

- Megerősítés ("a jelenlegi modell megfelelő"), vagy
- Modellváltási javaslat indoklással (pl. "ez az ágens egyszerű, rövid feladatokat végez -- Haiku elegendő és olcsóbb")

Ha van olyan ágens, amelynél váltás javasolt, a rendszer rákérdez: kerüljön-e kanban-kártya a változtatáshoz.

### Mikor érdemes futtatni?

- Új ágens létrehozásakor (az alapértelmezett modell általános, nem persona-specifikus)
- A flotta bővítése vagy átszervezése után
- Ha a token-fogyasztás (lásd [Token Usage](token-usage.md)) meglepően magas egy ágenseknél

### Mért jelek (AgentSignals)

Az elemzés öt TIER-1 jelzőből dolgozik -- ezeket a rendszer az ügynök tényleges tevékenységéből gyűjti:

| Mező | Leírás |
|------|--------|
| `tokenAvgInputPerCall` | Átlagos bemeneti token/hívás |
| `kanbanOpenCount` | Nyitott kanban-kártyák száma |
| `kanbanUrgentCount` | Urgent prioritású kártyák száma |
| `scheduledFreqPerDay` | Ütemezett feladatok napi gyakorisága |
| `mcpServerCount` | Bekötött MCP-szerverek száma |

### Küszöbök és hatásuk

| Feltétel | Hatás |
|----------|-------|
| `tokenAvgInputPerCall > 10 000` | +1 pont Opus irányba (nagy kontextus-igény) |
| `mcpServerCount >= 4` | +1 pont Opus irányba (mély integráció) |
| `kanbanUrgentCount >= 2` | +1 pont Opus irányba (magas terhelés, üzleti kritikus) |
| `scheduledFreqPerDay >= 10` | +1 pont Haiku irányba (ismétlődő, egyszerű feladatok) |

### Javaslat-szöveg struktúrája

Minden ágenshez generált szöveg hat szekcióból áll:

1. **Jelenlegi modell** -- az aktuálisan beállított modell neve
2. **Megfigyelt használat** -- token-fogyasztás, kanban-terhelés, ütemezési frekvencia, integráció-mélység
3. **Szempont-értékelés** -- ✅ / ⚠️ / ❌ jelölésekkel az egyes jelek értékelése
4. **Ajánlás** -- javasolt modell + a két legmeghatározóbb szempont kiemelve
5. **Becsült költséghatás** -- a modellváltás várható token-költség-változása
6. **Bizonytalanság** -- adathiány vagy alacsony mintaszám esetén jelzés

### API

```
POST /api/agents/model-suggest     # összes agensre lefuttatja az elemzést
```

Válasz: ágensenként `{ agent, currentModel, suggestedModel, reason, changeAdvised }`.

### Kanban integráció

Ha `changeAdvised: true` bármely agensnél, és a felhasználó megerősíti, a rendszer automatikusan kanban-kártyát hoz létre az érintett ügynökhöz (`assignee: marveen`, státusz: `planned`).

---

## 📦 Ügynök exportálása / importálása (gépek közötti átvitel)

Egy ügynököt át lehet vinni egyik gépről a másikra egy hordozható `.tar.gz`
bundle-ben, az egész flotta vagy a globális SQLite adatbázis mozgatása nélkül
(az utóbbi a `scripts/backup.sh` dolga). A bundle az `agents/<név>/` mappa
hordozható részhalmaza: identitás + viselkedés, opcionálisan a csatorna-titkokkal.

### Mi kerül a bundle-be

| Tartalom | Mindig | Csak `secrets=1` esetén |
|----------|:------:|:-----------------------:|
| `agent-config.json` (modell, displayName, profil, authMode) | ✅ | |
| `CLAUDE.md`, `SOUL.md` (identitás) | ✅ | |
| `.mcp.json` (MCP eszközök) | ✅ | |
| `avatar.*` | ✅ | |
| `.claude/settings.json`, `.claude/skills/`, `.claude/hooks/` | ✅ | |
| `memory/` (az ügynök saját memóriája) | ✅ | |
| `.claude/channels/*/.env` (channel bot token) | | ✅ |
| `.claude/channels/*/access.json`, `invites.json`, `approved/` (párosítás) | | ✅ |

A gép-specifikus mezők (`remoteHost`, `remoteWorkdir`, `claudeConfigDir`, `oauthTokenFile`) importkor
**eltávolításra kerülnek**, így az importált ügynök tiszta, helyi ügynökként indul.

### Dashboard

- **Exportálás** (egy ügynök): az ügynök részleteinél az *Exportálás* gomb.
  Rákérdez, hogy a titkokat (channel token, párosítási állapot) belevegyük-e.
  Titkok nélkül a bundle biztonságosan megosztható; titkokkal CSAK saját gépek
  közötti átvitelhez.
- **Összes exportálása** (egész flotta): a Csapat oldal fejlécében az *Összes
  exportálása* gomb -> egyetlen `.tar.gz` az összes al-ügynökkel. Ugyanúgy
  rákérdez a titkokra (ekkor MINDEN ügynöké bekerül).
- **Importálás**: a Csapat oldalon az *Ügynök importálása* gomb -> válaszd ki a
  `.tar.gz` fájlt. Ugyanaz a gomb fogad egy-ügynök ÉS flotta-bundle-t is (a
  backend a manifestből ismeri fel). Névütközéskor felajánlja a felülírást;
  flotta-importnál csak az ütköző ügynökök íródnak felül, a többi azonnal bejön.

### API

```
GET  /api/agents/<név>/export            # egy ügynök bundle-je (titkok nélkül)
GET  /api/agents/<név>/export?secrets=1  # egy ügynök bundle-je titkokkal
GET  /api/agents/export-all              # az EGÉSZ flotta egy bundle-ben (titkok nélkül)
GET  /api/agents/export-all?secrets=1    # az egész flotta titkokkal
POST /api/agents/import                  # bundle feltöltése (multipart: file=, name=, overwrite=1)
                                         #   -- egy-ügynök ÉS flotta-bundle-t is fogad
```

A fő ügynök (`marveen`) egyik módban sem exportálható (a PROJECT_ROOT-ban él,
nem az `agents/` alatt) -- teljes gép-átálláshoz lásd a `scripts/backup.sh`-t és
a [MIGRATION.md](MIGRATION.md)-t.

A flotta-bundle elrendezése `manifest.json` (`kind: "fleet"`) + `agents/<név>/`
ügynökönként; az egy-ügynök bundle `manifest.json` + `agent/`.

### Biztonság

A titkokat tartalmazó bundle channel bot tokeneket hordoz. Ne töltsd fel
megosztott/publikus helyre, és ne tartsd cloud-sync mappában. Emlékeztető:
**egy bot = egy poller** -- ha az importált ügynököt egy második gépen is
elindítod ugyanazzal a tokennel, a Telegram/Slack 409-cel elhasítja a bejövő
üzeneteket. Régi gép le, új gép fel -- soha ne fusson a kettő egyszerre.
