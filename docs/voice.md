# Hangüzenetek (per-agent voice)

> Az ügynök hangüzeneteket fogad és küld -- minden helyben fut, külső API és havidíj nélkül.

---

## 🎯 Mit tud / miért érdekes

Ha hangüzenetet küldesz egy ügynöknek Telegramon, vissza is kaphatsz hangot. Nem szöveg-választ egy hangra, hanem igazi oda-vissza hangkommunikációt.

Három dolog teszi ezt érdekessé:

1. **Teljesen helyi.** A szövegfelismerés (STT) és a hangszintézis (TTS) is a saját gépeden fut -- nincs külső API-hívás, nincs adatvédelmi aggály, nincs forgalmi díj.
2. **Agensenkénti beállítás.** Nem mindenkire egységesen: minden ügynöknek külön konfigurálható, hogy mikor és milyen hanggal válaszoljon. Egy ügynök maradhat szöveges, a másik mindig hangban válaszol.
3. **Átlátható működés.** Az átirat bekerül az ügynök kontextusába szövegként -- nem fekete doboz, hanem olvasható, naplózható, hibakeresésnél nem kell találgatni.

---

## 🛠 Hogyan működik

### A pipeline

```
Bejövő hangüzenet (Telegram)
  │
  ▼
Szerver-oldali STT (faster-whisper)
  ├─ átírja a hangot szöveggé
  └─ az átiratot injektálja az ügynök promptjába
        │
        ▼
Az ügynök szöveges választ készít
  │
  ▼
TTS (Piper) → OGG/Opus enkódolás → natív sendVoice
```

Az ügynök oldalán nincs külön lépés: a válasz szövege automatikusan hanggá alakul, és Telegram hangüzenetként megy ki.

Az ügynökök közötti belső üzenetek (nincs `chat_id`) kihagyják a hangpipeline-t -- nincs felesleges TTS a flotta belső forgalmára.

### Módok (agensenkénti beállítás)

| Mód | Viselkedés |
|-----|-----------|
| `text` | Mindig szöveg, soha nem hangol |
| `voice` | Mindig hang -- szöveges inputra is |
| `auto` | Csak akkor hangol, ha a bejövő üzenet is hang volt |

### Bejövő átirat (`transcribeInbound`)

A `voice` és `auto` módú ügynököknél a bejövő hangüzenet mindig átiratot kap: a router lefuttatja a faster-whispert, és a csatolmány helyére egy `[Hang átirat]: ...` sor kerül a promptba.

A `text` módú ügynököknél ez **alapból ki van kapcsolva** (az ügynök a nyers hang-csatolmányt kapja, mint eddig). Kifejezetten kell bekapcsolni:

- ügynökönként: `"voice": { "transcribeInbound": true }` az ügynök `agent-config.json`-jában (vagy `PUT /api/agents/:id/voice-config { "transcribeInbound": true }`);
- telepítés-szintű alapértelmezés: `VOICE_TRANSCRIBE_INBOUND=1` a `.env`-ben (a dashboard indulásakor olvasódik be). Egy ügynöknél a `"transcribeInbound": false` ezt felülírja.

Minden átirat egy helyi faster-whisper futás, tehát sok ügynökre bekapcsolva hangüzenetenként CPU-időbe kerül.

Az átirat alapból CPU-n fut, `int8` számítási típussal. NVIDIA GPU-s gépen ez a `.env`-ben átállítható (a dashboard indulásakor olvasódik be):

- `MARVEEN_WHISPER_DEVICE`: `cpu` (alapértelmezés), `cuda` vagy `auto`;
- `MARVEEN_WHISPER_COMPUTE_TYPE`: `int8` (alapértelmezés), vagy a CTranslate2 egy másik neve (`default`, `auto`, `int8_float32`, `int8_float16`, `int8_bfloat16`, `int16`, `float16`, `float32`, `bfloat16`). GPU-n tipikusan `int8_float16` vagy `float16`.

Ismeretlen értékre az alapértelmezés marad (az átíró ezt a hibakimenetére írja, amit a dashboard csak sikertelen átiratnál naplóz). A `cuda`-hoz a CUDA-könyvtáraknak (cuBLAS, cuDNN) elérhetőnek kell lenniük az átirat folyamatában; ha nincsenek, az átirat elmarad. A Discord hangcsatorna-démon ettől függetlenül CPU-n marad.

**Saját átíró a Whisper elé (nem kötelező).** Ha a gépen van futtatható `~/.local/share/marveen-voice/stt-engine` fájl, a csak magyarra állított ügynökök hangüzenetét előbb ez kapja meg: `stt-engine <hangfájl>`, a kimenetére csak az átirat kerül. Hibás kilépés, üres szöveg vagy 40 másodperc után a Whisper írja le az üzenetet. A program a környezetből csak a `PATH`-t és a `HOME`-ot kapja meg. A Marveen nem szállít ilyen fájlt; törlés vagy átnevezés után a következő üzenetet már a Whisper írja le.

### Hangmodellek

A TTS Piper ONNX modelleket használ. A modellek helye: `~/.local/share/marveen-voice/voices/`.

Alapból elérhető magyar hangok:
- `hu_HU-imre-medium` -- férfi hang (default)
- `hu_HU-anna-medium` -- női hang

Más nyelv vagy hang behúzható ugyanebbe a könyvtárba -- a rendszer automatikusan felkínálja a dashboardon.

### Telepítés

Dashboard → ügynök részletei → **Beállítások** fül → **Válaszmód (hang/szöveg)** → **Telepítés** gomb. Egy kattintással feltelepíti a Whisper és Piper toolkitet. Egyszeri, helyi, nem igényel root jogot.

### Konfiguráció

A mód és a hangmodell a dashboardon agensenkénti beállítható (ügynök részletei → Beállítások fül → Válaszmód (hang/szöveg)), vagy REST API-n:

```
GET  /api/agents/:id/voice-config
PUT  /api/agents/:id/voice-config   { responseMode, voiceModel, transcribeInbound, pitchSemitones, speed }
```

A beállítás az ügynök `agent-config.json`-jában perzisztál.

Hangszín ügynökönként: `pitchSemitones` (hangmagasság félhangban, -6..+6, alap 0) és `speed` (tempó, 0.8..1.25, alap 1.0). Ugyanaz a Piper-modell így ügynökönként eltérően szólhat (pl. Imre +2 félhang, 1.05 tempó). A tolást az ffmpeg végzi az ogg/opus konverziónál (`asetrate` + `aresample` + `atempo`, a mintavételi frekvencia a modell `.onnx.json`-jából). Csak a `?agent=` paraméterrel hívott TTS-re hat (a hang-direktíva így hív). A telepített `_vtools.py` frissítése kell hozzá (`scripts/install-voice.sh` újrafuttatása).

---

### Megjegyzés

A Piper modellek modellenkénti egynyelvűek. A magyar modellek (`hu_HU-*`) a szöveg minden szavát magyar betű-hang szabályokkal ejtik -- az angol szakszavak így rosszul hangozhatnak. Érdemes a TTS-be szánt szövegből kihagyni az angol terminusokat. A `speak()` a `scripts/voice/pronunciation-hu.json`-ban felsorolt szavakat szintézis előtt magyar fonetikus alakra írja át (egész szóra, kis-nagybetű függetlenül; a kötőjeles vagy ismert, egybeírt magyar rag megmarad, a domainen/útvonalon/címen belüli szó érintetlen). A telepítő a szótárat a telepített `_vtools.py` mellé másolja; módosítás után futtasd újra a telepítést.
