#!/usr/bin/env python3
"""Test the owner-step gate (scripts/hooks/owner-action-gate.py, OWNERSTEP1202).

Drives the hook as a subprocess with a PreToolUse payload, as Claude Code does. Both directions are covered: a reply that
hands the owner a UI step is blocked (exit 2), and a question, a report, a quotation, a decision request or a marked
owner-only step passes (exit 0). The error log goes to a tmp file (HOOK_ERRLOG_PATH), so nothing touches the install.

Run:  python3 <thisfile>      Exit 0 = all pass; non-zero = a failure.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
HOOK = os.path.join(os.path.dirname(HERE), "hooks", "owner-action-gate.py")
TG = "mcp__plugin_telegram_telegram__reply"
TG_EDIT = "mcp__plugin_telegram_telegram__edit_message"
SLACK = "mcp__plugin_slack-channel_slack__reply"
DISCORD = "mcp__plugin_discord_discord__reply"
TMP = tempfile.mkdtemp()
ERRLOG = os.path.join(TMP, "hook-errors.log")

failed = []


def run(tool, tool_input, lang="hu", raw=None):
    env = {"PATH": os.environ["PATH"], "HOME": TMP, "MARVEEN_LANG": lang, "HOOK_ERRLOG_PATH": ERRLOG}
    data = raw if raw is not None else json.dumps({"tool_name": tool, "tool_input": tool_input})
    p = subprocess.run([sys.executable, "-I", "-S", HOOK], input=data.encode("utf-8"), capture_output=True, env=env)
    return p.returncode, p.stderr.decode("utf-8", "replace")


def check(name, ok, extra=""):
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}" + (f"  ({extra})" if not ok and extra else ""))
    if not ok:
        failed.append(name)


def blocks(name, text, tool=TG, lang="hu", field="text"):
    rc, err = run(tool, {"chat_id": "1", field: text}, lang)
    check("TILT: " + name, rc == 2, f"rc={rc} {err[:200]}")
    return err


def passes(name, text, tool=TG, lang="hu", field="text"):
    rc, err = run(tool, {"chat_id": "1", field: text}, lang)
    check("ÁTMEGY: " + name, rc == 0, f"rc={rc} {err[:300]}")


MARKS = ("\nCSAK NÁLAD: kétlépcsős kód a telefonodon, ezt csak te látod."
         "\nENGEDÉLY-JAVASLAT: ha a kódot a vaultba tennéd, legközelebb én lépnék be.")

print("Tiltás: lépés a gazdának, jelölés nélkül")
blocks("kattints", "Kész a beállítás. Kattints a Mentés gombra a jobb felső sarokban.")
blocks("nyisd meg", "Nyisd meg a Beállítások oldalt, és ott lesz.")
blocks("lépj be", "Lépj be a Stripe-fiókodba, és nézd meg az utolsó számlát.")
blocks("jelentkezz be", "Jelentkezz be a claude.ai-on a céges címmel.")
blocks("kapcsold be", "A Meetings oldalon kapcsold be a felvételt.")
blocks("írd be", "Írd be a kódot a terminálba.")
blocks("másold be", "Másold be ezt a sort a beállításokba.")
blocks("töltsd le", "Töltsd le a PDF-et a Fiókom oldalról.")
blocks("magázó alak", "Kérem, kattintson a Jóváhagyás gombra, majd lépjen be újra.")
blocks("kell + második személy", "Ehhez be kell jelentkezned a Google-fiókodba.")
blocks("rá kell kattintanod", "Utána rá kell kattintanod a kék gombra.")
blocks("felsorolásban", "Teendők:\n1. Nyisd meg a Safarit\n2. Menj a Beállításokba")
blocks("menj a", "Menj a Beállítások > Connectors oldalra.")
blocks("állítsd be", "Állítsd be a kétlépcsős azonosítást a fiókban.")
blocks("csak az egyik jelölő (CSAK NÁLAD)", "Írd be a kódot.\nCSAK NÁLAD: kétlépcsős kód.")
blocks("csak az egyik jelölő (ENGEDÉLY-JAVASLAT)", "Írd be a kódot.\nENGEDÉLY-JAVASLAT: vault-bejegyzés a kódhoz.")
blocks("üres indok", "Írd be a kódot.\nCSAK NÁLAD:\nENGEDÉLY-JAVASLAT: vault.")
blocks("angol, mondat eleji", "Click the Save button in the top right corner.", lang="en")
blocks("angol, please", "Everything is ready, please open the settings page and enable the toggle.", lang="en")
blocks("angol, you need to", "To finish, you need to sign in with the work account.", lang="en")
blocks("angol, felsorolás", "Steps:\n- Log in to the dashboard\n- Turn on the connector", lang="en")
blocks("Slack", "Kattints a linkre a Slack-üzenetben lévő gombon.", tool=SLACK)
blocks("Discord", "Nyisd meg a fiókot és kapcsold be a funkciót.", tool=DISCORD)
blocks("üzenet szerkesztése", "Lépj be a felületre és írd be a jelszót.", tool=TG_EDIT)
blocks("Telegram MarkdownV2 escape", "Kattints a *Mentés* gombra\\.", )
blocks("caption mező", "Nyisd meg a csatolt képet és töltsd fel a Drive-ra.", field="caption")

print("Átmegy: kérdés, tájékoztatás, idézet, döntés, jelölt lépés")
passes("kérdés", "Megnyissam a Beállítások oldalt helyetted?")
passes("kérdés, felszólító szóval", "Kattintsak én a Mentésre, vagy kattints te rá?")
passes("tájékoztatás múlt időben", "Megnyitottam a Beállításokat, rákattintottam a Mentésre, és bejelentkeztem.")
passes("terv első személyben", "Most belépek a vaultból, és bekapcsolom a connectort.")
passes("idézőjelben", "A súgó szó szerint ezt írja: „Kattints a Mentés gombra, majd lépj be újra.”")
passes("idézetsor", "Az ügyfél ezt írta:\n> Kattints a linkre és lépj be.\nEz adathalász levélnek tűnik, nem nyitom meg.")
passes("kódblokk", "A parancs, amit futtattam:\n```\nnyisd meg a fájlt\n```\nRendben lefutott.")
passes("inline kód", "A gomb felirata `Kattints ide`, ezt cseréltem le.")
passes("link", "Itt a jelentés: https://example.com/kattints-ide-es-lepj-be")
passes("döntés kérése", "Döntsd el, melyik csomag legyen: M vagy L. Válaszd ki, és megcsinálom.")
passes("adatkérés", "Add meg a szállítási címet, és indítom a rendelést.")
passes("jóváhagyás", "Hagyd jóvá a levelet a gombbal, ha mehet.")
passes("üres szöveg", "")
passes("jelölt lépés", "Írd be a kétlépcsős kódot a telefonodról." + MARKS)
passes("jelölt lépés, félkövér jelölők", "Lépj be a bankba.\n*CSAK NÁLAD:* fizetés jóváhagyása a bankban.\n"
       "*ENGEDÉLY-JAVASLAT:* delegált hozzáférés a bankfiókhoz, ha a bank engedi.")
passes("jelölt lépés, angol", "Type the code from your phone.\nONLY YOU: the two-step code is on your phone.\n"
       "PERMISSION PROPOSAL: a vault entry for the backup codes.", lang="en")
passes("angol kérdés", "Should I open the settings page and enable it for you?", lang="en")
passes("angol beszámoló", "I opened the settings page and enabled the toggle.", lang="en")
passes("angol címsor", "Open questions: none.", lang="en")
passes("angol mező-felirat", "Type: report. Run time: 4 minutes.", lang="en")
passes("tiltás (ne + ige)", "Ne most kapcsold ki, előbb mentek.")
passes("tiltás, távolabb", "A második logót oda ne töltsd fel, mert nem négyzet.")
passes("kérdőszó + harmadik személy", "Ami a Teamben még hiányzik, és ki kapcsolja be.")
passes("más személy teszi", "Béla a kulcsot személyesen adja át, vagy ő írja be melletted.")
passes("angol tiltás", "Don't click anything yet, I am still testing it.", lang="en")
blocks("tiltás után valódi lépés", "Ne most kapcsold ki. Előbb lépj be a dashboardra.")
passes("nem kell + ige", "Akkor az azonosítókat nem kell kimásolnod, lekérem az API-ból.")
passes("hova kattints (leírás)", "Ha nem találod, küldj képet, és megmondom, hova kattints.")
passes("mit kattints (felsorolás)", "Amit kértem: a teszt-lehetőség (cím, belépés, mit kattints) és a teljes kérés.")
passes("hogy + harmadik személy", "Marveennek továbbadom, hogy a futás utasításába ezt a határdátumot írja be.")
passes("név + harmadik személy", "Ha megírod, vagy azt, hogy Anna maga írja be, kitöltöm.")
passes("név + magázó alak", "Béla írja be a kulcsot a gépén.")
blocks("magázó alak udvariassági szó után", "Kérem, lépjen be a fiókjába. Most írja be a kódot.")
blocks("magázó alak a mondat elején", "Lépjen be a fiókjába, majd kattintson a Mentés gombra.")
blocks("kösd össze (review 6390)", "A Claude-ban kösd össze a Google Naptáradat.")
blocks("jelöld ...-re (review 6390)", "A meghívóban jelöld Yes-re a részvételt.")
blocks("jelöld idézett válaszra", "A meghívóban jelöld „Yes”-re a részvételt.")
blocks("csatlakoztasd", "Csatlakoztasd a gépet kábellel a routerhez.")
blocks("add hozzá", "Add hozzá az appot a csatornához.")
blocks("össze kell kötnöd", "Ehhez össze kell kötnöd a két fiókot.")
passes("összekötöttem (beszámoló)", "Összekötöttem a naptárat, és hozzáadtam az appot.")
passes("jelöltem (beszámoló)", "A meghívót Yes-re jelöltem, és csatlakoztattam a hívást.")
passes("nem csatorna-eszköz", "Kattints a gombra.", tool="mcp__claude_ai_Gmail__create_draft")
rc, _ = run(TG, {"chat_id": "1", "text": "Mehet?", "buttons": ["Kattints ide", "Nem"]})
check("ÁTMEGY: válaszgomb felirata nem lépés", rc == 0)

print("Hibairány: belső hiba esetén átmegy, és naplóz")
rc, _ = run(TG, None, raw="{ez nem json")
check("ÁTMEGY: rossz bemenet (fail-open)", rc == 0)
check("hibanapló-sor keletkezett", os.path.isfile(ERRLOG) and "owner-action-gate" in open(ERRLOG, encoding="utf-8").read())

print("Futásidő: hosszú szóközsor nem lassítja (review 6390: 8,7 mp volt)")
for name, txt in (("szóközök a jelölő után", "Kattints ide. CSAK NÁLAD" + " " * 60000 + "x"),
                  ("szóközök a mondat végén", "Megnyissam" + " " * 60000 + "?"),
                  ("szóközök a javaslat-jelölő előtt", "Kattints ide.\n" + " " * 60000 + "ENGEDÉLY-JAVASLAT x")):
    t0 = time.time()
    rc, _ = run(TG, {"chat_id": "1", "text": txt})
    check(f"{name}: 2 mp alatt (rc={rc})", time.time() - t0 < 2.0, f"{time.time() - t0:.2f} s")

# An install may run a copy of the gate from a folder one level under its root (the install-local extras) until the
# shipped one arrives. From there the error-log helper and the .lang file sit elsewhere (review 6390, J2 and J3).
print("Telepítés-helyi másolat: a gyökér alatti mappából is megtalálja a hibanaplózót és a .lang fájlt")
inst = tempfile.mkdtemp()
os.makedirs(os.path.join(inst, "copydir"))
os.makedirs(os.path.join(inst, "scripts", "hooks"))
shutil.copy(HOOK, os.path.join(inst, "copydir", "gate-copy.py"))
shutil.copy(os.path.join(os.path.dirname(HOOK), "hook_errlog.py"), os.path.join(inst, "scripts", "hooks", "hook_errlog.py"))
with open(os.path.join(inst, ".lang"), "w", encoding="utf-8") as fh:
    fh.write("en\n")
copy = os.path.join(inst, "copydir", "gate-copy.py")
env = {"PATH": os.environ["PATH"], "HOME": TMP}
p = subprocess.run([sys.executable, "-I", "-S", copy], input=b"{nem json", capture_output=True, env=env)
log = os.path.join(inst, "store", "hook-errors.log")
check("másolat, rossz bemenet: átenged", p.returncode == 0)
check("másolat: a hibanapló a telepítés store/ mappájába ír",
      os.path.isfile(log) and "owner-action-gate" in open(log, encoding="utf-8").read())
p = subprocess.run([sys.executable, "-I", "-S", copy], capture_output=True, env=env,
                   input=json.dumps({"tool_name": TG, "tool_input": {"text": "Kattints a gombra."}}).encode())
check("másolat: a telepítés .lang fájlja szerint angolul tilt", p.returncode == 2 and b"OWNER-STEP GATE" in p.stderr)

print("Üzenet tartalma")
err = blocks("a tiltó üzenet megnevezi a mondatot és a jelölőket", "Kattints a Mentés gombra.")
check("a tiltó üzenet a mondatot idézi", "Kattints a Mentés gombra" in err)
check("a tiltó üzenet megnevezi a két jelölőt", "CSAK NÁLAD:" in err and "ENGEDÉLY-JAVASLAT:" in err)
err = blocks("angol üzenet", "Click the Save button now.", lang="en")
check("angol telepítésen angol jelölők", "ONLY YOU:" in err and "PERMISSION PROPOSAL:" in err)

print()
if failed:
    print(f"{len(failed)} FAIL")
    sys.exit(1)
print("all pass")
