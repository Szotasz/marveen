# Kimenő domain engedélyezése jóváhagyással (EGRESSDOMAINAPPROVE1206)

Egy új domain a közvetlen lekéréshez két listára kell, hogy felkerüljön:

- `store/egress-allowlist.json` `domains`: a WebFetch és a quarantine-reader listája;
- `store/egress-vendor-hosts.json` `domains`: a Bash-curl (`bash-egress-parser`) és a Bash-sandbox listája.

Az ügynökök ezeket nem írhatják (permission_change, locked level 1). Ez így is marad: a döntés a gazdáé,
de már nem kell hozzá terminál.

## Az út

1. Az ügynök kérést ad le egy vagy több domainre, egysoros indokkal:
   ```bash
   bash scripts/marveen-api.sh egress-request <ágens> <indok-fájl> <domain> [<domain> ...]
   ```
   (`POST /api/egress-domain-requests`, törzs: `{"domains": [...], "reason": "..."}`.)
   A szerver minden domaint ellenőriz. Nem mehet: wildcard, puszta TLD, regiszter-utótag (`co.uk`, `com.au`,
   `org.hu`), IP-cím, séma, út, port, nagybetű, és a gyakori közös tárhely-utótagok (`github.io`, `workers.dev`,
   `vercel.app`, `s3.amazonaws.com` stb.). Ezek alatt minden bérlő oldala ott van, ezért a pontos hosztot kell kérni
   (`nev.github.io`). Ez egy válogatott lista, nem a teljes Public Suffix List: a listán kívüli, több bérlős
   utótagot a gazda a pontos névvel együtt látja, és ő dönt róla. Egy kérésben legfeljebb 25 domain lehet. Ha
   minden domain már mindkét listán van, a válasz 409.
2. A szerver `egress_domain` jóváhagyást nyit, a tárolt kérés hash-éhez kötve. Lejárat: 24 óra.
   A kategória a szerveré: a `POST /api/approvals` 403-mal utasítja el, a "chatben már jóváhagyta" úttal együtt.
3. A gazda dönt:
   - a külön jóváhagyó boton (APPROVALTGBOT1128) a Jóváhagyom / Elutasítom gombbal; az üzenet a domaineket,
     a kérő ügynököt és az indokot szó szerint mutatja;
   - vagy a dashboardon, gazda-sessionnel, a látott hash-sel.
   Delegált jóváhagyó, ügynök-token vagy más Telegram-felhasználó nem dönthet.
4. A jóváhagyás után a szerver egyszer fogyasztja el a kérést, és mindkét fájlba beírja a domaineket a régi
   kézi szkript formájában: a domain a `domains`-be kerül, mellé egy `_approved_<ÉÉÉÉ_HH_NN>_<domain>` jegyzet,
   ennek szövege: `<OWNER_NAME> <idő>, Telegram-jóváhagyás: <indok>` (vagy `dashboard-jóváhagyás`).
   A fájl többi kulcsa és a fájlmód megmarad. A fő ágens és a kérő ügynök egy rövid rendszerüzenetet kap.

## Az allowlist-figyelő (EGRESSSELFEDIT824)

A figyelő továbbra is minden változást elment a history-ba. A jóváhagyott írásra nem riaszt: a fogyasztó
az írás ELŐTT a kérés sorára jegyzi a fájl előtte és utána sha256-ját, és a figyelő csak ezt a pontos
átmenetet tekinti jóváhagyottnak, egyszer. Az egyezés felhasználja a párt (`allowlist_used_at`), ezért ugyanaz az
átmenet másodszor (például visszaállítás után újra beírva) már riaszt. Ha az írás elmarad vagy megszakad, a pár akkor
is lezárul, és később semmivel nem egyezik. Ha a fájl a jóváhagyás előtt rögzítetlenül megváltozott, a fogyasztó az
olvasás előtt riasztással rögzíti azt a változást. A jóváhagyott írás így nem mossa bele a saját változásába.
Minden más változás, előtte és utána is, ugyanúgy riaszt, mint eddig.

## Amit tudni kell

- A jóváhagyó bot be kell legyen kapcsolva (`APPROVAL_TELEGRAM_BOT=on`, `APPROVAL_TELEGRAM_OWNER_ID`, a külön
  bot tokenje a vaultban `approval-telegram-bot-token` néven). Ha nincs, a kérés csak a dashboardon dönthető el.
- A Bash-sandboxban futó ügynöknél a `egress-vendor-hosts.json` változása a következő session-indításkor hat
  (`docs/bash-sandbox.md`, "Menet közbeni csere"); a `bash-egress-parser` és a WebFetch-kapu azonnal látja.
