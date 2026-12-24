# Kanban audit: 6b. előre-datált cím-bélyeg (references)

6b. **ELŐRE-DATÁLT CÍM-BÉLYEG detektor** (2026-08-25-én vezetve be, mert a hiba negyedszer fordult elő):
   a kártyacímbe írt óra BECSÜLT lehet, és hosszú munkamenetben MONOTON NÖVEKVŐ eltérést halmoz
   (mért eset: 17 kártya, +16 perctől +189 percig). A `updated_at` hiteles, a címbe másolt idő nem --
   ez denormalizálás, és a másolat el tud csúszni.
   ```bash
python3 -I - <<'PY'
import datetime, json, re, subprocess, time
API = ["bash", "{{INSTALL_DIR}}/scripts/marveen-api.sh"]
def api(*args):
    r = subprocess.run(API + list(args), capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise SystemExit(f"HIBA: {' '.join(args)} -> rc={r.returncode} {r.stderr.strip()[:200]}")
    return json.loads(r.stdout)
# FONTOS: a mintának a 'HH:1x' alakra IS illeszkednie kell, különben néma nulla
pat = re.compile(r'(\d{4}-\d{2}-\d{2})\s+(\d{2}):(\d)[\dxX]')
def drift(c):  # minutes the title claims ahead of updated_at, or None
    if c.get('archived_at') or not c.get('updated_at'):
        return None
    real = datetime.datetime.fromtimestamp(c['updated_at']); m = pat.search(c.get('title') or '')
    if not m or m.group(1) != real.strftime('%Y-%m-%d'):
        return None
    d = (real.replace(hour=int(m.group(2)), minute=int(m.group(3))*10, second=0) - real).total_seconds() / 60
    return (m.group(0)[-5:], real.strftime('%H:%M'), d) if d > 10 else None
# positive control, no card is written: a fixed probe whose title claims 11:2x for an updated_at of 10:00
probe = {'id': 'KONTROLL', 'title': '2026-01-15 11:2x kontroll', 'updated_at': int(time.mktime((2026, 1, 15, 10, 0, 0, 0, 0, -1)))}
if not drift(probe):
    raise SystemExit("HIBA: a minta a kontroll-címet sem találja, a nulla nem mért")
cards = api("kanban-list", "--json")
hits = [(c, drift(c)) for c in cards if drift(c)]
print(f'Cím-bélyeg: vizsgált={len(cards)}, találat={len(hits)}, kontroll=rendben' + ('' if cards else ' (nem tudott mérni)'))
for c, (claim, real, d) in hits:
    print(c['id'], '| cim allit', claim, '| valodi', real, '| +%d perc' % d)
PY
   ```
   **Ha van találat:** a kör NEM javít, csak jelez: a jelentésbe a darabszám és a kártya-azonosítók
   kerülnek, a cím javítása kézi (a kártya felelőse vagy a tulajdonos dönt róla). Ok: a dashboard a cím
   bármely valódi változásakor az `updated_at`-ot is a módosítás idejére állítja (és a szülő-láncot meg a
   mező-történetet is írja), tehát "a címet javítom, az `updated_at`-ot nem mozdítom" az API-n nem
   lehetséges: a javított cím az írás pillanatában megint eltérne a frissült `updated_at`-tól, és a kártya
   tévesen frissnek látszana a kor-alapú detektoroknak. A kommenteket se írd át -- a történet maradjon
   olvasható.
   **Kontroll, hogy a nulla ne legyen vak:** a blokk minden futáskor egy beépített, rögzített
   kontroll-címen is lefuttatja a mintát (kártyát nem ír); ha az nem találat, `HIBA:` sorral megáll, és a
   lépés `nemmért`.
   Jelentsd: vizsgált=N,találat=K,0→nemmért.
