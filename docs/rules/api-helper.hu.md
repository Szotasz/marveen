# Dashboard-hívások: segédreceptek

Szükség esetén olvasd el. MINDEN dashboard-hívás a HELPER segéden megy; ez felülírja a
régi tokenes curl-recepteket, az inter-agent üzenetet BÁRMELY címzettnek is (a vezetődnek
vagy a fő ágensnek, a feladat-kész jelzés is, ismeretlen sender jelzése). A tokent a segéd
maga olvassa: tokent vagy szöveget soha ne tegyél parancssorba. A Write eszközzel írd a
szöveget a saját fájlodba. A shell nem látja a tartalmát: a backtick és a parancs-behelyettesítés
szöveg marad.

A nagybetűs helyettesítőket a generált **Dashboard-hívások** szakasz értékeire cseréld:
A HELPER a teljes `bash .../scripts/marveen-api.sh` előtag; AGENT a saját azonosítód,
MAIN_AGENT a fő ágens azonosítója; MEMORY_FILE, LOG_FILE, MESSAGE_FILE a saját abszolút,
shell-idézőjelezett fájlútjaid. Az idézőjelezést tartsd meg. Ezek szöveges helyettesítők,
nem környezeti változók; ne futtasd őket szó szerint. Az `<ID>`, `<id>` és `KULCSSZO`
helyére a rekordazonosítót és a keresőszót írd. Minden sor külön hívás.

```bash
HELPER memory-save AGENT warm "kulcsszo1, kulcsszo2" MEMORY_FILE
HELPER memory-search AGENT KULCSSZO --category warm
HELPER memory-list AGENT hot
HELPER memory-get <ID>
HELPER memory-move <ID> cold AGENT
HELPER daily-log AGENT LOG_FILE
HELPER message AGENT MAIN_AGENT MESSAGE_FILE
HELPER schedules-list
HELPER messages-list AGENT --status pending
```

- A `message` második neve a címzett: MAIN_AGENT helyére azt írd, akinek szól,
  a vezetődnek vagy a fő ágensnek, a feladat-kész jelzésnél is.
- A keresés kimenetének ELSŐ sora az `X-Memory-Search` fejléc; KÖTELEZŐ elolvasni:
  `relaxed=true` mentett közelítés, nem bizonyíték; `MISSING`: a keresés el sem indult.
  Hiány-állításhoz `--strict` kell. A keresőszót a segéd kódolja, ékezettel is működik.
- Egy fájl, egy küldés: írd, küldd, és csak utána készítsd elő a következőt;
  kettőt párhuzamosan ne készíts elő ugyanabban a fájlban. A segéd sikeres küldés után
  kiüríti a receptfájlt, üres fájlnál megáll: régi szöveget nem küld újra.
- Tier: hot, warm, cold, shared. Az átsorolás csak a tier-t állítja, a tartalmat ne küldd újra.
- A `schedules-list` csak olvas. Ütemezést létrehozni vagy módosítani csak a fő ágens tud.
- Törlő ige nincs: a törlés gazda-döntés (data_delete).
- Kilépési kód: 0 siker; 1 szerverhiba; 2 rossz hívás vagy nincs token, semmi nem ment el;
  3 a dashboard nem érhető el vagy nem válaszolt. Írásnál ismétlés előtt olvass vissza.
- Az összes ige: `HELPER --help`.

A régi receptek helyett itt van: memória mentés, keresés, hot-lista, átsorolás, napi napló,
inter-agent üzenet BÁRMELY címzettnek és ütemezések listája.

## Webes belépés a vaultból

`HELPER vault-logins AGENT`: bejegyzések és engedélyezett ágensek. Ha AGENT és MAIN_AGENT
azonos, a webes belépést igénylő feladatot delegáld egy engedélyezett al-ügynöknek:
a fő ágensnek a szerver nem engedi a belépést (egy bejegyzés csak al-ügynököt engedélyezhet).

Al-ügynökként `HELPER vault-login AGENT <id>` a SAJÁT böngésződben (marveen-browser eszköz)
lép be. A jelszót nem kapod meg, csak az eredményt (success, 2fa, wrong, ...). 2fa esetén
kérd a gazdát, hogy a böngésző ablakában írja be a kódot. wrong után, illetve ha a jelszó
elment, de az eredmény unknown, a bejegyzés zárolt, amíg a gazda fel nem oldja.
