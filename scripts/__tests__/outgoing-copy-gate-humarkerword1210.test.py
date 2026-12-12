#!/usr/bin/env python3
"""Pin HUMARKERWORD1210 in scripts/hooks/outgoing-copy-gate.py: is_hungarian() needs a marker at a word start.

The substring-only marker count took foreign customer letters for Hungarian, and the accent-ratio rule then blocked
them. Measured cases: an Italian letter (tramite, davanti) and German ones (einem, Familie, Marke, then 'es').
  I1-I6  foreign letters whose only Hungarian markers sit inside foreign words: pass (exit 0).
  L1     KNOWN LIMIT: Dutch, where 'van' is a whole word and 'nemen' starts with 'nem': still blocked. If this check
         fails, the gate changed: update the HUMARKERWORD1210 comment above is_hungarian().
  M1-M3  Hungarian controls, which must stay blocked:
         M1 a fully accentless Hungarian letter;
         M2 an accentless Hungarian text whose markers mostly sit inside words (kiirja, egyezteti, valami, elmarad),
            with one at a word start;
         M3 the KAPUES1018 H2 sentence (3 markers, 'es' named).
  OK1    a correctly accented Hungarian letter passes.
KONTROLL: I1 and I2 are re-run on a copy of the hook whose is_hungarian() is the old substring-only count. The copy
must block both, otherwise I1/I2 do not measure this change. The copy runs in a temporary directory with scripts/lib
and hooks/email_extract.py symlinked next to it. A copy that crashes, exits with anything but 0/2 or goes through the
FAIL-OPEN path is reported as not measurable, and a temporary directory left after cleanup is a FAIL.
Run: python3 scripts/__tests__/outgoing-copy-gate-humarkerword1210.test.py   (exit 0 = all pass, 1 = a failure)
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
HOOKS = os.path.join(os.path.dirname(HERE), "hooks")
HOOK = os.path.join(HOOKS, "outgoing-copy-gate.py")
FAILS = []

IDEGEN = [
    ("I1 olasz (tramite, davanti)",
     "Buongiorno Ugo, grazie per la sua richiesta. Il kit di guida automatica si monta sul suo trattore senza "
     "modifiche al volante, e la spedizione in Italia avviene tramite corriere in circa una settimana. L'antenna va "
     "montata sul tetto della cabina, davanti al centro dell'assale. Se vuole, le preparo una offerta con il prezzo "
     "finale e le condizioni di spedizione. Cordiali saluti"),
    ("I2 nemet (einem, Familie, Marke, damit, 'es')",
     "Hallo Vitus, es freut mich, dass das Lenksystem auf einem zweiten Traktor in der Familie laufen soll. Die Marke "
     "spielt keine Rolle, damit es funktioniert, brauchen wir nur das Modell und das Baujahr. Wenn es Fragen gibt, "
     "melde dich einfach. Viele Gruesse"),
    ("I3 nemet (Markt, Martin, einem, damit)",
     "Guten Tag Herr Martin, auf dem Markt gibt es viele Systeme, aber unseres ist offen und damit flexibel. Mit "
     "einem RTK Empfaenger erreichen Sie zwei Zentimeter Genauigkeit. Die Lieferung nach Deutschland dauert etwa "
     "eine Woche. Mit freundlichen Gruessen"),
    ("I4 olasz (Mario, davanti, tramite)",
     "Ciao Mario, il volante elettrico arriva lunedi. Ti consiglio di montarlo davanti al sedile, tramite la staffa "
     "inclusa nel kit. Il mercato italiano ha molte marche diverse, ma il nostro sistema funziona con quasi tutti i "
     "trattori. Se hai domande, scrivimi pure. Saluti"),
    ("I5 spanyol (mar, tenemos, camino)",
     "Hola Mario, gracias por tu mensaje. Tenemos el kit en stock y proponemos el envio por mar o por carretera, "
     "como prefieras. El camino mas rapido es la mensajeria, unos cinco dias. Un saludo"),
    ("I6 francia (avantage, abonnement, vous pouvez aussi)",
     "Bonjour Damien, l'avantage de notre kit est le fonctionnement sans abonnement. Vous pouvez aussi utiliser votre "
     "propre station de base, avant la livraison nous verifions le recepteur. Le suivant envoi part lundi. "
     "Cordialement"),
]
HOLLAND = ("Hallo Marco, bedankt voor uw bericht. De levering van het pakket duurt ongeveer een week. U kunt de antenne "
           "zelf monteren, het nemen van de maten is eenvoudig. Wij sturen ook een handleiding van de software mee. "
           "Met vriendelijke groet")
MAGYAR = [
    ("M1 teljesen ekezet nelkuli magyar level",
     "Kedves Peter, koszonjuk a megkereseset. A kormanyrendszer a traktorara modositas nelkul felszerelheto, es a "
     "szallitas korulbelul egy het. Ha szeretne, elkeszitem az arajanlatot a vegleges arral es a szallitasi "
     "feltetelekkel. A vevo a sajat bazisallomasaval is mukodik. Udvozlettel"),
    ("M2 ekezet nelkuli magyar, a jelzok tobbnyire szo belsejeben",
     "A program kiirja a kovetkeztetest, aztan egyezteti a tablazattal, es ha valami elmarad, a sort ujra beirja. "
     "A naplo a hianyzo tetelt is jelzi, igy a kovetkezo futas mar a javitott allapotbol indul, es a fajl a "
     "mappaban marad, amig a tulajdonos at nem nezi."),
    ("M3 KAPUES1018 H2 (3 jelzo, 'es')", "Örülünk, hogy már jöttök, es nem sietünk."),
]
HELYES = ("Kedves Péter, köszönjük a megkeresését. A kormányrendszer a traktorára módosítás nélkül felszerelhető, és a "
          "szállítás körülbelül egy hét. Ha szeretné, elkészítem az árajánlatot a végleges árral és a szállítási "
          "feltételekkel. Üdvözlettel")
REGI = ("def is_hungarian(text: str) -> bool:\n    low = text.lower()\n"
        "    return sum(1 for m in HU_MARKERS if m in low) >= 3\n")
UJ_KEZDET = "def is_hungarian(text: str) -> bool:\n"
UJ_VEG = "    return any(r.search(low) for r in _HU_WORD_START)\n"


def check(nev, ok, reszlet=""):
    print("  [%s] %s%s" % ("PASS" if ok else "FAIL", nev, "" if ok or not reszlet else " (%s)" % reszlet[:300]))
    if not ok:
        FAILS.append(nev)


def run(hook, text):
    p = subprocess.run([sys.executable, hook], input=json.dumps(
        {"tool_name": "mcp__plugin_telegram_telegram__reply", "tool_input": {"text": text}}),
        capture_output=True, text=True, timeout=30, env=dict(os.environ, PYTHONDONTWRITEBYTECODE="1"))
    return p.returncode, p.stdout + p.stderr


def fail_open(ki):
    return "FAIL-OPEN" in ki or "belso hiba" in ki


def atment(kod, ki):
    return kod == 0 and not fail_open(ki)


def ekezet_blokk(kod, ki):
    return kod == 2 and ("HIANYZO EKEZETEK" in ki or "GYAKORLATILAG EKEZET NELKUL" in ki)


def main():
    src = open(HOOK, encoding="utf-8").read()
    for nev, t in IDEGEN:
        kod, ki = run(HOOK, t)
        check(nev + ": atmegy (0)", atment(kod, ki), ki)
    kod, ki = run(HOOK, HOLLAND)
    check("L1 ISMERT HATAR: holland ('van' egesz szo, 'nemen'): tiltva", ekezet_blokk(kod, ki), ki)
    for nev, t in MAGYAR:
        kod, ki = run(HOOK, t)
        check(nev + ": tiltva az ekezet miatt", ekezet_blokk(kod, ki), ki)
    kod, ki = run(HOOK, "Örülünk, hogy már jöttök, es nem sietünk.")
    check("M3 a kimenet megnevezi az 'es'-t", "es -> " in ki, ki)
    kod, ki = run(HOOK, HELYES)
    check("OK1 helyesen ekezetes magyar level atmegy (0)", atment(kod, ki), ki)

    i, j = src.find(UJ_KEZDET), src.find(UJ_VEG)
    if src.count(UJ_KEZDET) != 1 or src.count(UJ_VEG) != 1 or not 0 <= i < j:
        print("  [FAIL] A KONTROLL NEM MERHETO: az uj is_hungarian() nem talalhato pontosan egyszer")
        FAILS.append("kontroll-merhetetlen")
    else:
        tmp = tempfile.mkdtemp(prefix="humarkerword1210-")
        try:
            hooks = os.path.join(tmp, "scripts", "hooks")
            os.makedirs(hooks)
            os.symlink(os.path.join(os.path.dirname(HOOKS), "lib"), os.path.join(tmp, "scripts", "lib"))
            os.symlink(os.path.join(HOOKS, "email_extract.py"), os.path.join(hooks, "email_extract.py"))
            mutans = os.path.join(hooks, "outgoing-copy-gate.py")
            with open(mutans, "w", encoding="utf-8") as fh:
                fh.write(src[:i] + REGI + src[j + len(UJ_VEG):])
            for nev, t in IDEGEN[:2]:
                kod, ki = run(mutans, t)
                if "Traceback" in ki or kod not in (0, 2) or fail_open(ki):
                    print("  [FAIL] A KONTROLL NEM MERHETO: a mutans kapu nem futott rendben (kilepes %d)" % kod)
                    FAILS.append("kontroll-merhetetlen")
                elif ekezet_blokk(kod, ki):
                    print("KONTROLL-BUKOTT: a regi, reszszavas szamlalassal %s tiltva" % nev.split(" ")[0])
                else:
                    print("  [FAIL] A KONTROLL NEM BUKOTT: a regi szamlalassal is atmegy %s" % nev.split(" ")[0])
                    FAILS.append("kontroll")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
            if os.path.exists(tmp):
                print("  [FAIL] az ideiglenes mappa nem torolheto: %s" % tmp)
                FAILS.append("tmp-szivargas")

    print("ITELET: %s" % ("minden eset a vart" if not FAILS else "%d eset elter: %s" % (len(FAILS), FAILS)))
    return 1 if FAILS else 0


if __name__ == "__main__":
    sys.exit(main())
