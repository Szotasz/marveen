# Kanban audit: 4b. waiting-kor ellenorzes (references)

4b. **WAITING-KOR ELLENORZES (2026-07-27-tol, ez eddig HIANYZOTT az eljarasbol)**: az audit
   eddig CSAK az `in_progress` beakadast nezte, a `waiting`-et sosem. Emiatt 12 kartya ult
   30+ napja eszrevetlenul, koztuk egy biztonsagi fix (34 nap) es egy kulso embernek jaro
   valasz (5 nap ota jovahagyasra varva).
   A lekérdezés a dashboard API-n megy (`kanban-list --json`, a szűrés pythonban; a DB-t közvetlenül
   ne nyisd meg, lásd a SKILL.md Adatelérés szakaszát). Egy futás a teljes 30+ napos listát ÉS az
   ÁTLÉPŐ jelölést is kiadja (az ÁTLÉPŐ szabálya lent, a 2026-08-19-i tanulságnál):
   ```bash
python3 -I - <<'PY'
import datetime, json, subprocess, time
API = ["bash", "{{INSTALL_DIR}}/scripts/marveen-api.sh"]
def api(*args):
    r = subprocess.run(API + list(args), capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise SystemExit(f"HIBA: {' '.join(args)} -> rc={r.returncode} {r.stderr.strip()[:200]}")
    return json.loads(r.stdout)
D30 = 2592000  # 30 days, in seconds
try:
    LAST = int(json.load(open("{{INSTALL_DIR}}/store/kanban-audit-state.json")).get("last_audit_at") or 0)
except Exception:
    LAST = 0
now = int(time.time())
waiting = [c for c in api("kanban-list", "--json") if not c.get("archived_at") and c.get("status") == "waiting"]
old = sorted((c for c in waiting if int(c.get("updated_at") or 0) < now - D30), key=lambda c: int(c.get("updated_at") or 0))
# ATLEPO: 30+ days old TODAY, but at the PREVIOUS audit it was not yet (updated_at >= LAST - 30 days)
atlepo = [c for c in old if LAST and int(c.get("updated_at") or 0) >= LAST - D30]
print(f"Waiting 30+ nap: vizsgált={len(waiting)}, találat={len(old)}, ebből ÁTLÉPŐ={len(atlepo)}"
      + ("" if waiting else " (nem tudott mérni)")
      + ("" if LAST else " (első futás: nincs LAST, az ÁTLÉPŐ nem mérhető)"))
for c in old:
    print(" ", "ÁTLÉPŐ" if c in atlepo else "      ", c["id"], "|", c.get("assignee") or "-", "|",
          datetime.datetime.fromtimestamp(int(c.get("updated_at") or 0)).strftime("%Y-%m-%d %H:%M"), "|",
          (c.get("title") or "")[:60])
PY
   ```
   - A puszta szamot NE jelentsd a tulajdonosnak minden korben (az is zajja valna). Akkor szolj, ha
     a szam NO az elozo audit ota, vagy ha van kozte olyan ami KULSO emberre/biztonsagra
     vonatkozik.
   - **DE A NOVEKEDESNEK KET KULON OKA LEHET, ES CSAK AZ EGYIK LELET (2026-08-08, merve).**
     A 16:00-as audit 3-rol 4-re novo szamot mert -- es a negyedik NEM uj problema volt: a
     `cbe2a240` (update-rendszer overhaul) AZNAP lepte at a 30 napot, valtozatlan tartalommal.
     Ha a puszta szam-novekedesre jelentesz, akkor minden alkalommal riasztasz, amikor egy regi
     kartya egyszeruen megoregszik -- a jelzes igy a naptartol fugg, nem a valosagtol.
     **ELJARAS: bontsd KET reszre, mielott jelentesz.** (a) UJ BELEPO: az elozo audit ota KERULT
     `waiting`-be es mar 30+ napos -- ritka, es valodi lelet. (b) ATLEPO: mar `waiting`-en ult,
     csak most erte el a 30 napot -- ez a naptar muve, nem valtozas. Jelentes CSAK az (a)-ra,
     illetve a kulso-ember/biztonsagi kiemelesre; az (b) a transzkriptbe megy, es a helye a
     kovetkezo prioritas-merlegeles. A megkulonboztetes egy lekerdezes: ha a kartya `updated_at`-ja
     REGEBBI mint az elozo `last_audit_at`, akkor ATLEPO.

     **DE A FENTI MONDATBOL EGY OLYAN LEKERDEZES KOVETKEZIK, AMI SOSEM TUD TUZELNI -- ELSULT NALAM
     (2026-08-19 11:5x, sajat hiba, elkapva a kor kozben).** A szoveget ugy olvastam, hogy az UJ BELEPO
     az, aminek az `updated_at`-ja az elozo audit UTANI, es ezt irtam: `updated_at >= LAST AND
     updated_at < now-30 days`. **Ez a ket feltetel egyszerre SOSEM igaz:** ami negy oraja frissult, az
     nem lehet 30 napja allo. A lekerdezes tehat MINDIG nullat ad, es a nulla ugy nez ki, mint egy
     megnyugtato mereseredmeny. Pontosan az a fajta metrika, amit semmilyen valosag nem tud megcafolni
     (lasd [[feedback_a_metric_needs_a_refuter]]).
     **A HELYES ATLEPO-FELTETEL** a fenti blokkban él (`atlepo`), a kóddal együtt: MA már 30+ napos
     (`updated_at < most - 30 nap`), ÉS az ELŐZŐ auditkor még nem volt az (`updated_at >= LAST - 30 nap`).
     A régi SQL-es úton mérve ez 2026-08-19-en ket kartyat adott (E728AE14, E3702858, mindketto 2026-07-20 11:25) -- vagyis a
     muszer tuzel, amikor van mit talalnia.
     **ES AZ (a) AG A GYAKORLATBAN MAJDNEM URES HALMAZ:** ahhoz, hogy egy kartya az elozo audit ota
     KERULJON `waiting`-be ES rogton 30+ napos legyen, az kellene, hogy a statusz-valtas NE frissitse
     az `updated_at`-ot. Nalunk frissiti. Ezert az (a)-t ne detektorral keresd, hanem a statusz-valtas
     pillanataban -- a jelentes valodi targya az ATLEPO-lista es a kulso-ember/biztonsagi kiemeles.
   - A backlog-metszes GAZDA-DONTES, ne csinald magadtol (lasd a deep-clean buktatot).
     A te dolgod a lista eloallitasa. Jelentsd: vizsgált=N,találat=K,0→nemmért.
