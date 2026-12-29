# Marveen — Funkció-dokumentáció

Marveen egy önfejlesztő, proaktív AI-asszisztens rendszer Claude Code alapokon. Nem chatbot: ügynök-flotta, amely magától észreveszi a tennivalót, emlékszik, tanul, és a háttérben dolgozik.

Minden lap két szemszögből mutatja be a funkciót:
- **🎯 Mit tud / miért érdekes** — közérthető bemutatás, kuriózumok, használati példák
- **🛠 Hogyan működik** — technikai felépítés, hogyan bővíthető

## Funkciók

| Funkció | Leírás |
|---------|--------|
| [Heartbeat + fokozatos autonómia](heartbeat-autonomy.md) | Önjáró ütemezett ellenőrzések + kategóriánként állítható bizalmi-létra (jelez → javasol → autonóm) |
| [Memória-rendszer](memory-system.md) | 3-tier (hot/warm/cold) FTS5 + napi salience decay + napi napló |
| [Kanban + auto-breakdown](kanban.md) | Feladatkezelés LLM-es részfeladat-bontással |
| [Ügynök-flotta + inter-agent kommunikáció](agent-fleet.md) | Több specializált ügynök közös üzenetsoron keresztül ([EN](en/agent-fleet.md)) |
| [Ügynök-létrehozás jóváhagyással](agent-create-approval.md) | Egy ügynök kérheti új ügynök létrehozását; a szerver tárolja és hash-eli a specifikációt, és csak a gazda jóváhagyása után hozza létre, ugyanazon a kódon, mint a dashboard (alapból KI) |
| [Claude-csomag váltása jóváhagyással](plan-switch-approval.md) | A fő ügynök kérheti, hogy al-ügynökök másik Claude-csomagra kerüljenek; csak a gazda jóváhagyása után a szerver állítja át és indítja újra őket (alapból KI) |
| [Föderáció](federation.md) | Több Marveen-példány összekötése: rendszer-minősített címzés (`teodor/backend-dev`) + HTTPS-híd, dashboard-menü, per-társ tokenek, automatikus ügynök-felkészítés, **képesség-alapú auto-routing** (LLM-katalógus) + fő-ügynök auto-drain, beépített rollback — opt-in, fail-closed |
| [Skill-factory (öntanulás)](skill-factory.md) | Visszatérő munkafolyamatokból újrahasznosítható skill-ek |
| [Channels (Telegram / Slack)](channels.md) | Natív üzenetküldő-integráció proaktív értesítésekkel ([EN](en/channels.md)) |
| [Hangüzenetek (voice)](voice.md) | Per-agent STT+TTS: helyben futó hang oda-vissza Telegramon, ügynökönként állítható móddal |
| [Printing-press CLI-k](printing-press-cli.md) | API nélküli oldalakhoz is agent-natív CLI generálás |
| [CLI-nyilvántartás](cli-inventory.md) | A flotta parancssori eszközei a Kapcsolatok > CLI oldalon: parancsok, hitelesítés, hivatkozó skillek; a talált binárist leíró hívással futtatja ([EN](en/cli-inventory.md)) |
| [Skool CLI](skool-cli.md) | Közösségi platform kezelése parancssorból (API nélkül) |
| [connectors.hu](connectors-hu.md) | Üzleti API-átjáró (NAV, Billingo, Wise, fal.ai) MCP-n |
| [Egy Google-jóváhagyás minden fogyasztónak](google-consent.md) | Egy telefonos jóváhagyás, egy refresh token a Gmail/Calendar/Drive MCP-knek és az API-szkripteknek, mindegyik a saját fájlformátumában; scope-hiány és 7 napos "Testing" token hangos jelzése ([EN](en/google-consent.md)) |
| [Vault & titkosítás](vault.md) | Titkosított titok-tár (AES-256-GCM) OS-kulcstárral ([EN](en/vault.md)) |
| [Egyéni model-providerek](custom-providers.md) | Nem-főágens ágensek bármilyen Anthropic Messages API-kompatibilis végponton, a dashboardból konfigurálva ([EN](en/custom-providers.md)) |
| [Bash-sandbox ágensenként](bash-sandbox.md) | A listázott ügynökök Bash-parancsai a Claude Code sandboxában futnak: kifelé csak az engedélyezett hosztok és a helyi hálózat ([EN](en/bash-sandbox.md)) |
| [Belépés-visszaút & vészreset](dashboard-auth-recovery.md) | Elfelejtett jelszó, kizárás, `security:reset` pánikgomb -- HTTP-független break-glass CLI |
| [Dream-engine](dream-engine.md) | Éjszakai tudás-konszolidáció + reggeli prioritás-javaslatok |
| [Proaktív hírszerző (intel registry)](intel-registry.md) | Óránkénti gyűjtő + napi brief közös SQLite tény-registry-vel, dedup + tény-életciklus |
| [Háttér-feladatok](background-tasks.md) | Leválasztott, hosszú feladatok futtatása + értesítés |
| [Piros gomb: a flotta fagyasztása](fleet-freeze.md) | Egy mozdulattal leállítható flotta: eszközhívás-tiltás, álló háttér-ciklusok, feloldás csak a gazdának |
| [Perjeles parancsok a Gromzóból](gromzo-commands.md) | A gazda `/status`, `/stop`, `/new` és társai a fő ágens Gromzo-beszélgetéséből, modellkör nélkül: az út, az eltérések, ki küldhet (angolul) |
| [Meta Graph olvasó](meta-graph-olvasas.md) | Csak olvasó Facebook/Instagram Graph-hívások egy paranccsal: kizárólag GET, a token a store-ból, közös hívásszám-szünet ([EN](en/meta-graph-read.md)) |
| [Hook-metaadatok és env-kapcsolók](hook-metaadatok.md) | Oldalfájl a settings.json hookjai mellett: a CI megfogja a csendes hook-átírást, átrendezést és a hiányzó szkriptet; naplózó hook env-ből kikapcsolható, kapu soha ([EN](en/hook-metadata.md)) |
| [Nehéz-feladat kapu](heavy-job-gate.md) | Egyszerre egy nehéz feladat (render, teljes tesztsor, build) érkezési sorrendben, memória-padló és saját cgroup-memóriakeret; opt-in, csak Linuxon |
| [Egyedi dashboard-téma](egyedi-tema.md) | Opcionális harmadik téma a témaváltóban egyetlen telepítés-helyi fájlból (`store/custom-theme.css`); a fájl nélkül semmi nem változik ([EN](en/custom-theme.md)) |
| [macOS: Spotlight és a System Data](macos-spotlight.md) | Ha a „System Data” nő: a Spotlight-index a sok napló/jsonl/sqlite írástól; ellenőrzés, javítás a Keresési adatvédelem listával |

*A dokumentáció él; javításokat/bővítéseket szívesen fogadunk.*
