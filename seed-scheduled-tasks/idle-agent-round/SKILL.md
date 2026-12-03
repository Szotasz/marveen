---
name: idle-agent-round
description: 5 percenként fut, de modell-kör csak akkor, ha valami változott - a munka nélkül maradt al-ügynök kapja meg a következő feladatát
---

# Tétlen-ügynök kör

Opcionális, alapból kikapcsolva: a dashboard ütemezések nézetében kapcsold be.

## Mi jut el hozzád

A preCheck (`{{PROJECT_ROOT}}/scripts/prechecks/idle-agent-precheck.sh`) már mért, modell-költség nélkül.
Csak akkor kapod meg ezt a kört, ha legalább egy al-ügynök tétlen (a legfrissebb átiratában 25+ perce nincs
`assistant` bejegyzés) vagy nem mérhető, az utolsó kör legalább 10 perce volt, és a helyzet (a tétlenek köre, a
tétlen ügynökök nyitott kártyái) eltér az utolsó kapott körétől, vagy az a kör 2 óránál régebbi.

A `[Pre-check]` blokk felsorolja az ügynököket a tétlen percekkel. Ne mérj újra. A "not measurable" sor NEM azt
jelenti, hogy senki nem tétlen: azokat az ügynököket nézd meg kézzel.

## Mit csinálj

Minden tétlen ügynöknél döntsd el, kap-e új munkát, és ha igen, küldj neki egy konkrét feladatot inter-agent
üzenetben (a saját kártyáján, határidővel, és azzal, hova menjen az eredmény).

**Kiosztási szabály (írd át a saját flottádra):**
1. Az ügynök saját következő nyitott kártyája, ami nem vár másra.
2. Különben semmi: egy ügynök maradhat tétlen. Ne találj ki munkát, és ne írj a gazdának, hacsak nem az ő döntése.

## Ügynök parkolása

Az az ügynök, amelyik külső bemenetre vár (válasz, belépés, review), ne számítson tétlennek. Parkold egy
időpontig, epoch másodpercben:

```bash
python3 - <<'PY'
import json, os, time
p = '{{PROJECT_ROOT}}/store/precheck/idle-agent-round.parked.json'
os.makedirs(os.path.dirname(p), exist_ok=True)
try: d = json.load(open(p))
except Exception: d = {}
d['AGENT_NAME'] = int(time.time()) + 4 * 3600
json.dump(d, open(p, 'w'))
PY
```

A lejárt bejegyzést a mérés figyelmen kívül hagyja; az ügynök újra számít.

## Beállítások

`{{PROJECT_ROOT}}/store/precheck/idle-agent-round.config.json`, minden kulcs opcionális:
`{"idleMinutes": 25, "cooldownMinutes": 10, "fingerprintWindowMinutes": 120}`.
