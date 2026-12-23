# Dream Engine: Bucket 0, 1. lépés, a 30 napos forrás beolvasása (references)

1. Források, 30 nap, MINDEN ágensre, a segéden át (lásd a SKILL.md "Adatelérés" szakaszát; NINCS `sqlite3`). ELŐBB méret-próba, mert a teljes olvasás több százezer karakter lehet (14 ágenses flottán mérve: 803 naplósor, kb. 481 000 karakter, plusz kb. 336 000 a cold memóriákban), és a levágott kimenet ugyanolyan magabiztosnak látszik, mint az egész. A lenti blokk három módban fut, a `probe` szót cseréld: `probe` (méret-próba, ágensenként sorszám és karakterösszeg, nyers szöveg nélkül), `log <ágens> <tól> <ig>` (egy menet napi naplója; a napok visszafelé számolnak, 29 = a 30. nap, 0 = ma), `cold <ágens>` (egy ágens cold memóriái: tanulság, hiba, döntés, soronként 300 karakter).
```bash
# Méret-próba: sorok és karakterek ágensenként, még semmi nyers szöveg
python3 -I - probe <<'PY'
import datetime, json, subprocess, sys, time
API = ["bash", "{{INSTALL_DIR}}/scripts/marveen-api.sh"]
def api(*args):
    r = subprocess.run(API + list(args), capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise SystemExit(f"HIBA: {' '.join(args)} -> rc={r.returncode} {r.stderr.strip()[:200]}")
    return json.loads(r.stdout)
today = datetime.date.today()
since = int(time.time()) - 2592000  # 30 days, in seconds
def logs(ag, hi, lo):  # days back, hi >= lo (29 = the 30th day back, 0 = today)
    out = []
    for d in range(hi, lo - 1, -1):
        day = (today - datetime.timedelta(days=d)).isoformat()
        out += [(day, e) for e in api("daily-log-read", ag, "--date", day)]
    return out
def listing(ag, tier):  # every row of a tier: 200 a page (the server's cap), each id once, at most 100 pages
    rows, ids, off, moved, last = [], set(), 0, False, None
    for _ in range(100):  # page cap: a helper that always answers a full page must not spin forever
        page = api("memory-list", ag, tier, "--limit", "200", "--offset", str(off), "--json")
        new = page
        if last is not None:  # a later page starts one row back: its first row must be the last row of the page before
            if page and page[0]["id"] == last:
                new = page[1:]
            else:
                moved = True  # the boundary shifted (a row left or came in above it): a row may have been skipped
        for m in new:
            if m["id"] in ids:
                moved = True  # a row came twice: the list moved between pages, so another may have been skipped
            else:
                ids.add(m["id"])
                rows.append(m)
        if len(page) < 200:
            return rows, moved, False
        last, off = page[-1]["id"], off + 199
    return rows, moved, True
def cold(ag):
    rows, moved, capped = listing(ag, "cold")
    keep = sorted((m for m in rows if int(m["created_at"]) > since), key=lambda m: int(m["created_at"]))
    return keep, moved or capped
def cut_note(cut):
    return "| a lista lapozás közben elmozdult vagy elérte a 100 lapot: lehet csonka" if cut else ""
mode = sys.argv[1:]
if mode == ["probe"]:
    agents = ["{{MAIN_AGENT_ID}}"] + [a["name"] for a in api("agents-list") if a.get("name") != "{{MAIN_AGENT_ID}}"]
    for ag in agents:
        L = logs(ag, 29, 0)
        C, cut = cold(ag)
        print(ag, "| naplósor:", len(L), "kar:", sum(len(e["content"]) for _, e in L),
              "| cold sor:", len(C), "kar:", sum(len(m["content"][:300]) for m in C),
              cut_note(cut))
elif len(mode) == 4 and mode[0] == "log":
    ag, hi, lo = mode[1], int(mode[2]), int(mode[3])
    for day, e in logs(ag, hi, lo):
        print(ag, "|", day, "|", e["content"])
elif len(mode) == 2 and mode[0] == "cold":
    C, cut = cold(mode[1])
    for m in C:
        print(mode[1], "|", m["content"][:300].replace("\n", " "))
    print("cold sor olvasva:", len(C), cut_note(cut))
else:
    raise SystemExit("használat: probe | log <agent> <from> <to> | cold <agent>")
PY
```
   Legfeljebb 100 000 karakteres menetekben olvass: ágensenként egy menet (`log <ágens> 29 0`, utána `cold <ágens>`), és ha egyetlen ágens magában is nagyobb ennél, annak az ágensnek hetenként (`log <ágens> 29 23`, `log <ágens> 22 16`, és így tovább). A menetek között csak egy sort tarts meg talált hibánként (dátum, ágens, rövid leírás), a nyers szöveget nem.
   A cold memóriákat a `memory-list` adja, egy hívás legfeljebb 200 sort, a legutóbb olvasottakkal kezdve; a blokk a `--offset` kapcsolóval lapoz, amíg rövid lap nem jön (legfeljebb 100 lapot), minden lap egy sorral visszább kezdődik (az átfedő sornak az előző lap utolsó sorának kell lennie), és minden sort egyszer számol. Ha egy ágensnél a blokk azt írja, hogy a lista lapozás közben elmozdult vagy elérte a 100 lapot, akkor ott egy sor kimaradhatott: a kimeneti sorban ennél az ágensnél ne "X / Y" álljon, hanem "X cold sor olvasva, a lista lehet csonka", ugyanez a `## ⚠️ Hibák` szekcióba is bekerül, és erre az ágensre a bucketre "Nincs" nem írható, ugyanúgy, mint egy be nem olvasott menetnél.
   A kimeneti sor kimondja, hány sort olvastál a meglévőből ("30 nap, 803 / 803 naplósor, 1129 / 1129 cold sor"). Ha egy menetet nem sikerült beolvasni, az a `## ⚠️ Hibák` szekcióba kerül, az ágens és a hét megnevezésével; ilyenkor a bucketre "Nincs" nem írható.
   Ha a gazda a naplót máshol is vezeti (pl. egy jegyzet-vaultban), és a CLAUDE.md megnevezi, azt is olvasd, ugyanezzel a menet-szabállyal.
