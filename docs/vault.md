# Vault & titkosítás

> Az API-kulcsok nem plaintext fájlokban hevernek. Titkosított széf, OS-kulcstárral.

---

## 🎯 Mit tud / miért érdekes

Az MCP-szerverek API-kulcsait, tokenjeit és jelszavait egy **titkosított vault** kezeli (AES-256-GCM). A Claude Code alapból **plaintext**-ben tárolja ezeket a `.mcp.json`-ben — ami biztonsági kockázat: bármely process olvashatja, prompt-injection kiszedheti, és véletlenül git-be is kerülhet.

A vault ezt úgy oldja meg, hogy a `.mcp.json`-ben csak `vault:SECRET_ID` referenciák állnak, a tényleges értékek titkosítva vannak, és csak induláskor, memóriában oldódnak fel. Az ügynökök a titok értékét sosem írják ki (logba, üzenetbe) — referenciaként használják.

**Kuriózum:** a beolvasáskor a rendszer a titkot a működő folyamatba injektálja anélkül, hogy az érték valaha is megjelenne a transzkriptben vagy egy fájlban — így egy kulcsot fel lehet használni úgy, hogy az asszisztens "nem is látja".

---

## 🛠 Hogyan működik

### Master key tárolás

- **macOS**: a master key a Keychain-ben (`com.<slug>.vault` service) — az OS titkosított kulcstára, a disk encryption része, a bejelentkezéshez kötött, transzparens. Korábbi fájl-alapú kulcs (`store/.vault-key`) első induláskor automatikusan a Keychain-be migrálódik.
- **Linux**: a Keychain nem elérhető → fájl-alapú master key (`store/.vault-key`, `chmod 600`). A titkosítás itt is AES-256-GCM; a kulcs védelme az OS fájljogosultságokra + disk encryption-re hárul (éles környezetben LUKS ajánlott).

### Keresés és import

A dashboard Vault-oldalán a **Keresés és import** megkeresi a `.mcp.json` fájlokban lévő plaintext titkokat és felajánlja az importálást. Utána a `.mcp.json`-ben `vault:SECRET_ID` referencia áll a plaintext helyett, és az MCP-parancs becsomagolódik a `vault-env-wrapper.sh`-val, ami induláskor feloldja a referenciákat.

A scanner a `.mcp.json` `env` szekciójának érzékeny kulcsait fogja (`_KEY`, `_TOKEN`, `_SECRET`, `_PASSWORD`, `API_*`, `AUTH_*`, `OAUTH_*` stb.). Az `args`-ban átadott titkokat (pl. `--api-key`) nem érzékeli — azokat manuálisan env-re kell állítani.

### Struktúra

```
store/vault.json               # titkosított titkok (AES-256-GCM)
store/vault-bindings.json      # titok ↔ MCP-szerver hozzárendelés
scripts/vault-env-wrapper.sh   # runtime feloldó wrapper
scripts/vault-resolve.mjs      # secret ID → plaintext feloldás
```

### Ügynök-használat

Az ügynökök programatikusan kiolvashatják a titkot (pl. egy press-CLI auth beállításához) a dist vault-modulon át — érték kiírása nélkül. A titkok címke (label) szerint azonosítva. A dashboard `/api/autonomy`-hoz hasonlóan Bearer-token védett API.

---

### Secret routes

- `GET/POST /api/vault` -- list secrets / create or replace one (`id`, `label`, `value`; re-syncs bound MCP configs). 403 for an `ssh-key-*` or `web-login-*` id, new or stored; the same on `POST /api/vault/import`.
- `GET /api/vault/:id` -- read a value (audited).
- `PATCH /api/vault/:id` with `{ "label": "..." }` -- change only the description. The value is never decrypted or re-sent and nothing is synced. An empty label falls back to the id; at most 200 characters; 404 for an unknown id; 403 for `ssh-key-*` entries.
- `DELETE /api/vault/:id` -- delete a secret and its bindings.

---

## 🔑 SSH Vault (szerver- és kulcskezelés)

> Központi SSH szerver- és kulcsnyilvántartás a flottának -- külön a generikus titkosított titkoktól.

A generikus secret-vault mellett a dashboard egy dedikált **SSH Vault** modult is biztosít, ami a flotta által elért SSH szervereket és a hozzájuk tartozó kulcsokat tartja nyilván.

### Adatmodell

- `vault_ssh_servers`: nyilvántartott szerverek (host, user, opcionális `ssh_key_id` hivatkozás).
- `vault_ssh_keys`: megosztott SSH kulcs-készlet (label, username, publikus kulcs, fingerprint, kulcstípus). Egy kulcs **több szerverhez** is hozzárendelhető (many-servers-to-one-key modell).
- A privát kulcsok a generikus `vault.ts` titkosított tárolóban élnek (`ssh-key-<id>` prefixű bejegyzésként), de a generikus `/api/vault` listázásból ki vannak szűrve -- kizárólag az SSH-kulcstároló saját endpointján (`/api/vault/ssh-keys`) érhetők el, hogy ne duplikálódjanak a UI-n.

### API végpontok

- `GET/POST /api/vault/ssh-servers`, `PUT/DELETE /api/vault/ssh-servers/:id` -- szerver CRUD.
- `GET/POST /api/vault/ssh-keys` -- kulcs-készlet listázás/generálás (új ed25519 pár).
- `POST /api/vault/ssh-keys/import` -- meglévő privát kulcs importálása (publikus kulcs + fingerprint automatikus levezetéssel, `ssh-keygen -y`).
- A címke egy kulcsot nevez meg: generálásnál és importnál egy már létező címke (kis- és nagybetűtől függetlenül) `409`-et kap, `code: "label_taken"`. A szerverhez generáló `POST /api/vault/ssh-servers/:id/generate-key` maga adja a címkét, foglalt címkénél sorszámmal (`… 2`, `… 3`).
- `GET /api/vault/ssh-keys/:id/public-key` -- publikus kulcs + telepítési (`authorized_keys`) instrukció lekérése.
- `DELETE /api/vault/ssh-keys/:id` -- kulcs törlése; a hozzárendelt szerverek referenciája is törlődik, és a mögöttes titkosított secret is takarítva (`deleteSecret`), nincs árva bejegyzés.

### UI

A dashboard Vault oldalán külön szekció (SSH-kulcstároló) mutatja a kulcs-készletet (lista/másolás/törlés), és a SSH Szerverek szekció (kártya- és táblázat-nézet) a szerverekhez rendelt kulcsot egy legördülőben lehet váltani. Új szerver felvételekor egy önálló, csak-kulcsválasztós info-modal mutatja a telepítési parancsokat -- szerver-kiválasztás nélkül, mivel az új szerver még nincs felvéve.

---

## 🌐 Webes belépések: kezdő oldal (`startUrl`)

Egy webes belépés (`/api/vault/web-logins`) egy pontos origóhoz tartozik: a felhasználónevet és a jelszót a kitöltő CSAK ezen az origón írja be (a felső oldalt, a mező kereteit és a kitöltés előtti és utáni állapotot is ehhez méri).

Van olyan oldal, amelynek a belépő űrlapja csak az alkalmazás saját átirányításán át érhető el. Példa: a KRÉTA e-napló OIDC-vel léptet be. Az iskola címe (`https://<intézmény>.e-kreta.hu`) átirányít a `https://idp.e-kreta.hu/Account/Login?ReturnUrl=...` oldalra, a `ReturnUrl` egyszer használható `state`/`nonce` értéket hordoz, az `idp.e-kreta.hu` közvetlen megnyitása pedig űrlap nélküli oldalra visz. Ilyenkor nincs stabil, azonos origójú belépő oldal.

Erre való az opcionális **kezdő oldal** (`startUrl`, oszlop: `start_url`):
- Más origón is lehet. https, kivéve a loopback címet (helyi tesztoldal), azon http is lehet; felhasználónév vagy jelszó nem lehet benne; legfeljebb 2048 karakter.
- Csak azt mondja meg, hol indul a böngésző. Sorrend: `startUrl`, ha meg van adva, különben a belépő oldal (`loginUrl`), különben az origó gyökere.
- Ha a kezdő oldal más origón van, a kitöltő legfeljebb 10 másodpercig vár, hogy az átirányítások az entry origójára érjenek. Ha nem oda érnek, az eredmény `origin-mismatch`, és semmi nem kerül beírásra (a kezdő oldal origóján sem).
- Csak a gazda állíthatja (dashboard), ugyanúgy, mint a `loginUrl`-t. Az ügynöki lista nem mutatja.

A KRÉTA-példa beállítása: origó `https://idp.e-kreta.hu`, kezdő oldal `https://<intézmény>.e-kreta.hu`.

---

## 🌐 Webes belépések: belépés saját programmal (`program`)

Ha egy oldalra nem böngészővel, hanem egy saját Python-programmal kell belépni, a gazda a bejegyzéshez megadhat egy programot. Az ügynök a `program-login <ügynök> <bejegyzés>` igével kéri a belépést: a szerver indítja a programot, és ő adja át neki a jelszót. Az ügynök csak az eredményt kapja meg.

A funkció alapból ki van kapcsolva. A `VAULT_PROGRAM_LOGIN` beállítás kapcsolja be, csak a gazda belépésével. Kikapcsolva a végpont 404-et ad, és programot beállítani sem lehet; a meglévőt levenni igen.

A beállítás a bejegyzés `program` mezője (`POST` / `PUT /api/vault/web-logins`, csak a gazda):

| mező | jelentése |
|---|---|
| `path` | a program teljes útja |
| `sha256` | a program pontos összege |
| `args` | a program argumentumai; titok nem kerülhet bele |
| `wrongCode` | ezzel a kilépési kóddal jelzi, hogy az oldal elutasította a jelszót |
| `notSentCode` | ezzel jelzi, hogy a jelszó biztosan nem ment ki; 1 és 2 nem lehet, mert egy hibára futó Python-program magától is ezekkel áll le |

A futás (`POST /api/vault/web-logins/:id/program-login`):
- Csak az engedélyezett ügynök SAJÁT tokenjével megy. A közös token akkor sem jó, ha megnevez egy ügynököt.
- A program rendes fájl legyen, a szerver felhasználójáé, mások által nem írható. A szerver egyszer olvassa be, ellenőrzi az összegét, és a beolvasott tartalmat futtatja egy eldobható mappából. Eltérésnél a jelszót elő sem veszi (`program-refused`).
- A felhasználónév és a jelszó két sorban, a program bemenetén érkezik. Parancssorba, környezeti változóba és naplóba nem kerül. Ha valamelyikben sortörés van, vagy a bejegyzésnek extra mezője van, a program nem indul.
- A program kimenetét a szerver eldobja. A naplóba az ügynök, a bejegyzés, a program összege, az eredmény és a kilépési kód kerül.
- 180 másodperc után a program a gyerekfolyamataival együtt leáll.

Az eredmény és a zárolás: a bejegyzés a jelszó átadása ELŐTT zárolódik. A zárat csak a 0-s kód (`success`), a `notSentCode` (`not-sent`, várakozási idővel) és a `program-refused` oldja fel. Minden más, az időtúllépés és a szerver leállása is, zárolva hagyja, amíg a gazda fel nem oldja. Ezért a program csak akkor adhat `notSentCode`-ot, ha a jelszót tartalmazó kérés küldését még el sem kezdte.

Ez hozzáférési szabály, nem elszigetelés: minden ügynök ugyanazzal a gépi felhasználóval fut.
