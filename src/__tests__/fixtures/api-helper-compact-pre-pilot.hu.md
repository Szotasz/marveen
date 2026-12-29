## Dashboard-hívások: a segéd
- Minden dashboard-hívás a segéden megy: `{{HELPER}} <ige>` (igék: `--help`). Ez felülírja a fájl tokenes curl-receptjeit: tokenes curl-t ne futtass.
- A szöveget csak fájlból adod át (Write a saját mappád api-memoria.txt, api-naplo.txt, api-uzenet.txt fájljába); egy fájl, egy küldés: kettőt párhuzamosan ne készíts elő.
- Gyakori: `memory-save {{NAME}} <tier> "<kulcsszavak>" <fájl>`, `memory-search {{NAME}} KULCSSZO [--strict]`, `memory-move <ID> <tier> {{NAME}}`, `daily-log {{NAME}} <fájl>`, `message {{NAME}} <címzett> <fájl>`. A keresés első sora az `X-Memory-Search` fejléc: `relaxed=true` közelítés, nem bizonyíték; `MISSING`: a keresés el sem indult.
- Ütemezést csak a fő ágens ír; törlő ige nincs (gazda-döntés). Kilépés: 0 rendben; 1 szerverhiba; 2 rossz hívás vagy nincs token, semmi nem ment el; 3 nem érhető el (írásnál ismétlés előtt olvass vissza).
Teljes szöveg: {{DETAILS}}, "{{HEADING}}" szakasz.
