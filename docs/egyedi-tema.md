# Egyedi dashboard-téma (opcionális, telepítésenként)

A dashboard világos és sötét témával érkezik. Egy telepítés hozzáadhat egy harmadikat, a sajátját,
a `web/style.css` szerkesztése nélkül (azt a frissítés felülírná): egyetlen CSS-fájl a telepítés
`store/` mappájában. A fájl nélkül semmi nem változik.

## Használat

0. Az egyedi téma alapból ki van kapcsolva. Bekapcsolás: írd a telepítés `.env` fájljába a
   `DASHBOARD_CUSTOM_THEME=1` sort, és indítsd újra a dashboardot. Amíg ki van kapcsolva, a szerver
   az alábbi fájlt nem olvassa. Csak olyan telepítésen kapcsold be, ahol más helyi folyamat nem
   írhatja a `store/` mappát.
1. Hozd létre a `store/custom-theme.css` fájlt a telepítésben (a `store/claudeclaw.db` mellett).
2. Az első sora pontosan ez legyen: `/* marveen-custom-theme */`. A fájl legelső bájtján kell
   kezdődnie: nem lehet előtte szóköz, üres sor vagy BOM (a fájlt BOM nélküli UTF-8-ként mentsd).
   A mással kezdődő fájlt a szerver figyelmen kívül hagyja, és ezt egyszer a naplóba is beírja.
3. Írj alá egy `[data-theme="custom"] { ... }` blokkot, ami felülírja a színtokeneket (lista lent).
4. Töltsd újra a dashboardot. Az oldalsáv alján lévő témaváltó ettől kezdve körbejár:
   világos -> sötét -> egyedi (az egyedi állapotban paletta-ikon látszik). A választást a böngésző
   ugyanúgy megjegyzi, mint a világos/sötétet.

A fájl módosítása után újraindítás nem kell: a szerver minden oldalbetöltéskor megnézi a fájlt.
Kikapcsolás: töröld vagy nevezd át. Az a böngésző, amelyikben az egyedi téma volt kiválasztva, a rendszer világos/sötét
beállítására áll vissza, és a fájl visszatérésekor újra az egyedi témát mutatja.

## Minta, tokenek, biztonság

A teljes token-lista, egy semleges minta-téma és a biztonsági megjegyzések az angol leírásban
vannak: [en/custom-theme.md](en/custom-theme.md). A lényeg röviden:

- A fájl a világos téma `:root` tokenjeire ül rá, ezért egy sötét témának legalább a háttereket,
  a szöveget és a keretet meg kell adnia.
- `--theme-base: dark;` (vagy `light`) mondja meg a dashboard szkriptjeinek, milyen jellegű a téma.
- `--on-accent` az `--accent` hátterű gombok és jelvények szövegszíne (alapból fehér). Világos
  akcentszínnél sötétre kell állítani, különben a felirat olvashatatlan.
- A fájlt a szerver egyetlen rögzített útról olvassa, csak 1 bájt és 256 KiB közötti, szabályos
  fájlként, aminek ez az egyetlen neve (symlinket, hard linket, mappát, üres vagy nagyobb fájlt
  figyelmen kívül hagy), és csak akkor adja ki, ha a tartalma a fenti első sorral kezdődik.
  `text/css`-ként megy ki, nyilvánosan, mint a `/style.css`. Titok ne kerüljön
  bele. A tartalmát nem szűri: a gazda saját fájlja, ugyanakkora bizalommal, mint a `web/style.css`.
- **A téma megbízott kód.** A dashboard nem küld Content-Security-Policy fejlécet, így a téma CSS-e
  korlátozás nélkül hat a bejelentkezett dashboardra és a belépő képernyőre. Az `url(...)`-t
  használó attribútum-szelektorok az oldal értékeit más oldalra küldhetik, a `::before`/`::after`
  `content:`-tel (vagy `display: none`-nal) pedig megváltoztathatja, amit egy jóváhagyó oldalon
  olvasol. Csak olyan témát telepíts, amit te írtál, vagy soronként elolvastál.
