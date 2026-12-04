---
name: idle-agent-round
description: 5 percenként fut, de modell-kör csak akkor, ha valami változott - a munka nélkül maradt al-ügynök kapja meg a következő feladatát
---

# Tétlen-ügynök kör

Opcionális, alapból kikapcsolva: a dashboard ütemezések nézetében kapcsold be.

## Mi jut el hozzád

A preCheck (`{{INSTALL_DIR}}/scripts/prechecks/idle-agent-precheck.sh`) már mért, modell-költség nélkül.
Csak akkor kapod meg ezt a kört, ha legalább egy al-ügynök tétlen (a legfrissebb átiratában 25+ perce nincs
`assistant` bejegyzés) vagy nem mérhető, az utolsó kör legalább 10 perce volt, és a helyzet (a tétlenek köre, a
tétlen ügynökök nyitott kártyái) eltér az utolsó kapott körétől, vagy az a kör 2 óránál régebbi.
Az az ügynök, amelyiknek a paneljén épp dolgozó kör vagy futó háttér-alügynök látszik, eleve kimarad.

A `[Pre-check]` blokk felsorolja az ügynököket a tétlen percekkel. A tétlen időt ne mérd újra, de mielőtt munkát
adsz, nézz rá az ügynök paneljére: a háttér-shell és a Monitor nincs benne a mérésben, és az az ügynök, amelyik
ilyenre vár, tétlennek látszik. A "not measurable" sor NEM azt jelenti, hogy senki nem tétlen: azokat az
ügynököket nézd meg kézzel. Ugyanazt a mérési hibát 2 óránként egyszer kapod meg; ha a mérés újra működik, egy
"measurable again" sort kapsz.

## Mit csinálj

Minden tétlen ügynöknél döntsd el, kap-e új munkát, és ha igen, küldj neki egy konkrét feladatot inter-agent
üzenetben (a saját kártyáján, határidővel, és azzal, hova menjen az eredmény).

**Kiosztási szabály (írd át a saját flottádra):**
1. Az ügynök saját következő nyitott kártyája, ami nem vár másra.
2. Különben semmi: egy ügynök maradhat tétlen. Ne találj ki munkát, és ne írj a gazdának, hacsak nem az ő döntése.

## Ügynök parkolása

Az az ügynök, amelyik külső bemenetre vár (válasz, belépés, review), ne számítson tétlennek. Parkold néhány
percre (a `--minutes 0` feloldja):

```bash
python3 {{INSTALL_DIR}}/scripts/prechecks/idle_agent_precheck.py --park AGENT_NAME --minutes 240
```

Egy lépésben írja a `{{INSTALL_DIR}}/store/precheck/idle-agent-round.parked.json` fájlt (ideiglenes fájl, majd
átnevezés), így a mérés sosem olvas félig megírt listát. A lejárt bejegyzést a mérés figyelmen kívül hagyja; az
ügynök újra számít.

## Beállítások

`{{INSTALL_DIR}}/store/precheck/idle-agent-round.config.json`, minden kulcs opcionális:
`{"idleMinutes": 25, "cooldownMinutes": 10, "fingerprintWindowMinutes": 120}`.
