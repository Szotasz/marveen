#!/usr/bin/env python3
"""SMS kuldes a SeeMe (LINK Mobility) atjaron, BEEPITETT jovahagyas-kapuval.

>>> EZ SZANKCIONALT UT, NEM KIKENYSZERITETT KAPU. OLVASD EL, MIELOTT AZT HISZED,
    HOGY EZ A SZKRIPT MAGA A VEDELEM. <<<
Ez a fajl EGY HELYES modja annak, hogy egy fleet-agens SeeMe-n keresztul SMS-t
kuldjon -- NEM az EGYETLEN technikai ut. Egy agens ezutan is irhat nyers HTTP GET-et
a `https://seeme.hu/gateway`-re, es SEMMI nem allitja meg gepileg: a kredencialis
(store/seeme-gateway.env) olvashato annak, aki idaig eljut, es a SeeMe API maga nem
ismeri az `external_message` fogalmat. UGYANEZ A HIANY ALL FENN AZ `sms-send.py`
TESTVERENEL IS (sms-gate.app), es ott korabban nem lett kimondva -- itt potoljuk.
A kapu erteke tehat NEM az, hogy a rossz ut lehetetlen, hanem hogy VAN helyes ut, es
ha valaki azt hasznalja, a jovahagyas es a naplo garantalt. (marveen am#19092, kartya
`adbabf7f`, 1. kikotes.)

MIERT KuLoN FAJL, ES NEM AZ `sms-send.py` BoVITESE: az `sms-send.py` az sms-gate.app
(sajat, fizikai Android-telefon atjaro) API-jat beszeli (Basic auth, POST, JSON body,
opcionalis vegpontok-kozotti AES-titkositas). A SeeMe egy MASIK, felhos szolgaltato,
MAS API-alakkal (GET, kulcs a query-stringben, nincs kliens-oldali titkositasi
lehetoseg) -- ket kulonbozo protokoll egy fajlba eroltetese tobb elagazast adna, mint
ket olvashato fajl. A KoVETKEZo negy bekezdes minden atvett vedelmi elemet EGYENKENT
indokol -- ez a masodik kikotes (ne masold vakon).

ATVETT ELEMEK, ES MIERT (ellenorizve a sajat testverenel, nem feltetelezve):
  1. STDIN-rol jovo szoveg, nem argumentumkent. UGYANAZ A KOCKAZAT: a magyar szoveg
     idezojelet tartalmaz, arg-modban a shell szettori.
  2. Belso/kulso osztalyozas + default-deny lista. UGYANAZ AZ ELV (a `external_message`
     kategoria level=1 ES maxLevel=1, locked -- SOHA nem autonom), DE A LISTA MAGA
     KuLoN FAJL, MERT NEM oRoKoLHETo VALTOZATLANUL -- lasd store/seeme-internal-numbers.json
     sajat fejleceben, miert (a ket sms-gate.app-os bejegyzesbol csak EGY vonatkozik ide).
  3. `external_message` approval lekerdezese a `/api/approvals/<id>`-n: ugyanaz a
     kormanyzasi API, ugyanaz a kategoria. A jovahagyas ITT a szamhoz ES a pontos
     szoveghez kotott (SMSANCHOR1224): content_hash = sms_anchor(szam, szoveg), es a
     leirasban szo szerint ott all az sms_block(szam, szoveg).
  4. NINCS UJRAKuLDES (retry). VALTOZATLANUL atvett: egy kimeno SMS nem idempotens
     FUGGETLENuL attol, melyik gateway kuldi -- egy nema halozati hiba utani "biztos
     ami biztos" ujraprobalkozas itt is ket SMS-t jelenthet.
  5. Naplo egy sima fajlba (store/seeme-send.log). VALTOZATLANUL atvett: retry nelkul
     a nyom az EGYETLEN mod annak eldontesere utolag, mi tortent.
  6. Hosszkorlat (1600 karakter) vak kuldes ellen. VALTOZATLANUL atvett: ugyanaz a
     sanity-check, ha valaki veletlenul egy tobbezer karakteres szoveget csovezetne be.

TUDATOSAN NEM ATVETT ELEMEK, ES MIERT:
  - KLIENS-OLDALI TITKOSITAS (sms_crypto.py): az sms-gate.app tamogatja, mert egy
    HARMADIK FEL FELHOJEN at egy FIZIKAI telefonra jut el az uzenet, es a szolgaltato
    sajat specifikacioja szerint be lehet kotni vegpontok kozotti titkositast. A SeeMe
    API-nak NINCS ilyen funkcioja -- egy sima GET query-stringben viszi a szoveget,
    ES a Cirmi CRM SAJAT, MAR ELESBEN FUTo kodja (`src/lib/sms.ts`) IS igy kuld, ma is,
    minden ugyfelnek meno automatikus SMS-nel. Ha itt titkositast probalnank epiteni, a
    SeeMe oldal nem tudna dekodolni -- ez nem hianyossag, hanem MAS PROTOKOLL.
  - EGYEDI USER-AGENT Cloudflare-blokk ellen: az sms-gate.app-nal EZT MERVE talaltak meg
    (403 "error code: 1010" alapertelmezett urllib UA-val). A `seeme.hu/gateway`-re ez
    NINCS MERVE -- sem megerositve, sem cafolva. Ala teszek egy sajat, azonosithato
    User-Agentet ELoVIGYAZATOSSAGBOL (olcso, artalmatlan), DE HA EZ MEGIS ELoALL, NE
    ISMETELD A SMS-GATE.APP DIAGNoZISAT VAKON -- merd le UJRA erre a hostra.

HASZNALAT:
  printf '%s' "A szoveg" | python3 scripts/sms/seeme-send.py --to 36301234567 [--approval <uuid>]
  printf '%s' "A szoveg" | python3 scripts/sms/seeme-send.py --to 36305552860 --dry-run

  --dry-run    : a cimzett-alakot, az osztalyozast es a KAPUT ellenorzi, kiirja, van-e
                 credentials -- de NEM kuld, credentials nelkul is lefut.
  --approval   : kulso cimzettnel KOTELEZO. A szkript lekerdezi, es CSAK `approved`
                 statusznal kuld, ES csak ha a keres erre a szamra es beture erre
                 a szovegre szol (content_hash es leiras; a kesz kerest az
                 --approval nelkuli futas irja ki). Kuldes elott FELHASZNALJA (POST .../consume): egy
                 jovahagyas EGY kuldesre szol, a masodik kiserlet 409-et kap, es
                 nem kuld (APPROVALCONSUME1022). A dry-run nem fogyaszt.
  --reference  : sajat azonosito a SeeMe fele (opcionalis, alapertelmezetten
                 `fleet-adhoc-<unix-ido>`).

CREDENTIALS: store/seeme-gateway.env (0600), sorai:
  SEEME_API_KEY=...
  SEEME_SENDER=...              # a felado-azonosito, pl. 36305555091
  SEEME_BASE=https://seeme.hu/gateway   # opcionalis, alapertelmezett ugyanez
BELSO SZAMOK: store/seeme-internal-numbers.json -> {"internal": ["36305552860", ...]}
  Ami ITT nincs benne, az KULSO, es approval-kotelesse valik. Default-deny.
  A SZAMFORMATUM ITT ES A KULDESNEL IS: '+' NELKuLI nemzetkozi alak (36...), ahogy a
  SeeMe API varja -- lasd kaszap-crm/src/lib/sms.ts normalizeHungarianMobile().
"""
import argparse, hashlib, json, os, re, sys, time, urllib.error, urllib.parse, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
ENV_FILE = os.path.join(ROOT, "store", "seeme-gateway.env")
# INTERNAL_FILE es DASH_TOKEN_FILE felulirhato env-valtozoval -- KIZAROLAG a
# hermetikus teszt (seeme-send.test.sh) miatt, ami egy fris checkoutban (CI,
# uj worktree) SOSEM latja a valodi store/ tartalmat (gitignore-olt). Alapertelmezett
# viselkedes valtozatlan: eles hasznalatnal egyik env-valtozo sincs beallitva, tehat
# a ROOT-hoz kepesti utvonal marad ervenyben. Mert eset: script-tests-runner.test.ts
# a CI-n PIROSAT adott (`osztalyozas` mindig KULSO -- "a fajl NEM LETEZIK"), mert a
# +36305552860 teszt-szam csak az EN sajat, nem-committolt store/seeme-internal-
# numbers.json-omban szerepelt -- egy fris checkout ezt sosem latja.
INTERNAL_FILE = os.environ.get("SEEME_INTERNAL_FILE") or os.path.join(ROOT, "store", "seeme-internal-numbers.json")
DASH_TOKEN_FILE = os.environ.get("SEEME_DASH_TOKEN_FILE") or os.path.join(ROOT, "store", ".dashboard-token")
# Ugyanaz az ok (APPROVALCONSUME1022): a fogyasztas-teszt egy hamis dashboardot es egy
# hamis SeeMe-atjarot futtat, ezert a credentials-fajl, a naplo es a dashboard cime is
# atallithato. Eles hasznalatnal egyik sincs beallitva.
ENV_FILE = os.environ.get("SEEME_ENV_FILE") or ENV_FILE
LOG_FILE = os.environ.get("SEEME_LOG_FILE") or os.path.join(ROOT, "store", "seeme-send.log")
DASH_BASE = os.environ.get("SEEME_DASH_BASE") or "http://localhost:3420"
CONSUMER = "seeme-send.py"
DEFAULT_BASE = "https://seeme.hu/gateway"
# Elovigyazatossagbol, NEM mert protekcio -- lasd a fejlecet.
USER_AGENT = "kaszap-jobs-seeme-gateway/1.0 (+marveen)"

# A SeeMe a magyar mobilszamot NEMZETKoZI ALAKBAN, '+' NELKuL varja: 36301234567.
# Ez SZANDEKOSAN MAS mintat hasznal, mint az sms-send.py E.164 (+...) ellenorzese --
# a ket gateway MAS vezetekes formatumot var, es ezt NEM eltus rossz iranyba tenne.
HU_MOBILE = re.compile(r"^36(20|30|31|50|70)\d{7}$")


def die(msg, code=1):
    print(f"FAIL: {msg}", file=sys.stderr)
    raise SystemExit(code)


def normalize_number(raw):
    """+36/06/36 barmely alakot 36XXXXXXXXX-re hoz, vagy None, ha nem magyar mobil."""
    digits = re.sub(r"[^\d]", "", raw)
    if raw.strip().startswith("+"):
        pass  # a '+' mar a digits-bol kiesett, digits maga a szam orszaghivoval
    if digits.startswith("00"):
        digits = digits[2:]
    elif digits.startswith("06"):
        digits = "36" + digits[2:]
    if not digits.startswith("36"):
        return None
    return digits if HU_MOBILE.match(digits) else None


def read_env():
    if not os.path.exists(ENV_FILE):
        die(f"nincs credentials-fajl: {ENV_FILE}\n"
            f"      A vaultban 'seeme SMS Gateway API kulcs' neven all a kulcs -- oda kell.")
    env = {}
    with open(ENV_FILE, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            env[k.strip()] = v.strip()
    for k in ("SEEME_API_KEY", "SEEME_SENDER"):
        if not env.get(k):
            die(f"a {k} hianyzik vagy ures a {ENV_FILE}-ben")
    return env


def load_internal():
    """A belso szamok listaja EBBEN a normalizalt (36...) alakban.
    HIANYZO FAJL = NINCS belso szam, tehat MINDEN cimzett kulsonek szamit -- szandekos,
    ugyanaz az indok, mint az sms-send.py-nal: a hianyzo allowlist ne nyisson kaput."""
    if not os.path.exists(INTERNAL_FILE):
        return set(), "a fajl NEM LETEZIK -> minden cimzett kulsonek szamit"
    try:
        d = json.load(open(INTERNAL_FILE, encoding="utf-8"))
    except Exception as exc:
        die(f"a {INTERNAL_FILE} nem olvashato ({exc}) -- ilyenkor NEM tippelek, megallok")
    nums = {str(x).strip() for x in d.get("internal", [])}
    return nums, f"{len(nums)} belso szam betoltve"


def sms_anchor(to_number, text):
    """A jovahagyas content_hash-e: a szam ES a pontos szoveg egyutt (SMSANCHOR1224).
    JSON-ban, hogy a ket mezo hatara egyertelmu legyen."""
    canon = json.dumps({"message": text, "number": to_number, "op": "seeme.sms"},
                       ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canon.encode("utf-8")).hexdigest()


def sms_block(to_number, text):
    """Ez all szo szerint a keres leirasaban: a gazda azt latja, ami kimegy."""
    return f"[SMS]\nCimzett: {to_number}\nSzoveg:\n{text}\n[/SMS]"


def approval_request_body(to_number, text):
    return {
        "agent_id": "<a neved>",
        "category": "external_message",
        "action_description": f"SMS kuldese (SeeMe).\n{sms_block(to_number, text)}\nIndok: <miert>",
        "content_hash": sms_anchor(to_number, text),
        "timeout_seconds": 3600,
    }


def check_approval(approval_id, to_number, text):
    if not os.path.exists(DASH_TOKEN_FILE):
        die(f"nincs dashboard-token ({DASH_TOKEN_FILE}), az approval nem ellenorizhető")
    tok = open(DASH_TOKEN_FILE, encoding="utf-8").read().strip()
    req = urllib.request.Request(
        f"{DASH_BASE}/api/approvals/{approval_id}",
        headers={"Authorization": f"Bearer {tok}"},
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            body = resp.read().decode("utf-8")
            code = resp.status
    except urllib.error.HTTPError as exc:
        die(f"az approval lekerdezese HTTP {exc.code} -- a kapu ZARVA marad")
    except Exception as exc:
        die(f"az approval lekerdezese nem sikerult ({exc}) -- a kapu ZARVA marad")
    if code != 200:
        die(f"az approval lekerdezese HTTP {code}")
    try:
        rec = json.loads(body)
    except Exception:
        die("az approval valasza nem JSON")
    if isinstance(rec, list):
        rec = rec[0] if rec else {}
    status = str(rec.get("status", "")).lower()
    if status != "approved":
        die(f"az approval statusza '{status or 'ISMERETLEN'}', nem 'approved' -- NEM kuldok.\n"
            f"      (pending eseten VARJ, ne kuldj; a level-1 kategoria sosem lesz autonom)")
    if str(rec.get("category")) != "external_message":
        die(f"az approval kategoriaja '{rec.get('category')}', nem 'external_message' -- "
            f"egy mas celra kapott engedely NEM ervenyes ide")
    if rec.get("content_hash") != sms_anchor(to_number, text):
        die("az approval nem erre a szamra es szovegre szol (content_hash) -- NEM kuldok.\n"
            "      Hash nelkuli vagy mas SMS-re adott jovahagyas nem ervenyes. Kerj ujat: a kesz\n"
            "      kerest az --approval nelkuli futas irja ki.")
    if sms_block(to_number, text) not in str(rec.get("action_description") or ""):
        die("az approval leirasaban NEM szerepel szo szerint ez az SMS (szam es szoveg) -- NEM kuldok.\n"
            "      A gazdanak azt kell latnia, ami kimegy. Kerj ujat a kiirt keres szerint.")
    return rec


def consume_approval(approval_id, rec, reference):
    """A jovahagyas EGYSZERI felhasznalasa, KozVETLENuL a kuldes elott (APPROVALCONSUME1022).
    A check_approval csak azt nezi, hogy a sor `approved`; egymagaban ugyanazzal az
    id-vel akarhany SMS kimehetett. A dashboard egyetlen feltetelES irassal allitja a
    consumed_at-ot, tehat ket kiseRletbol pontosan egy kap igent. CSAK 200 utan kuldunk:
    minden mas (409 elhasznalt/lejart, 404, halozati hiba) azt jelenti, hogy NEM."""
    tok = open(DASH_TOKEN_FILE, encoding="utf-8").read().strip()
    body = json.dumps({
        "category": "external_message",
        # Az approval sajat horgonya (vagy null): a szerver `content_hash IS ?`-vel veti ossze.
        "content_hash": rec.get("content_hash"),
        "consumer": CONSUMER,
        "ref": reference,
    }).encode("utf-8")
    req = urllib.request.Request(
        f"{DASH_BASE}/api/approvals/{approval_id}/consume", data=body, method="POST",
        headers={"Authorization": f"Bearer {tok}", "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            code = resp.status
            answer = resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        reason = ""
        try:
            reason = str(json.loads(exc.read().decode("utf-8", "replace")).get("reason") or "")
        except Exception:
            pass
        die(f"az approval felhasznalasa HTTP {exc.code}{f' ({reason})' if reason else ''} -- NEM kuldok.\n"
            f"      already_consumed: ezzel a jovahagyassal mar ment SMS; expired: a jovahagyas regi,\n"
            f"      kerj ujat. Egy jovahagyas EGY kuldesre szol.")
    except Exception as exc:
        die(f"az approval felhasznalasa nem sikerult ({exc}) -- NEM kuldok")
    if code != 200:
        die(f"az approval felhasznalasa HTTP {code} -- NEM kuldok")
    try:
        ok = json.loads(answer).get("ok") is True
    except Exception:
        ok = False
    if not ok:
        die("az approval felhasznalasanak valasza nem ok:true -- NEM kuldok")


def log(line):
    try:
        with open(LOG_FILE, "a", encoding="utf-8") as fh:
            fh.write(line.rstrip() + "\n")
    except Exception as exc:
        print(f"FIGYELEM: a naplo-iras nem sikerult ({exc})", file=sys.stderr)


def main():
    ap = argparse.ArgumentParser(add_help=True)
    ap.add_argument("--to", required=True, help="cimzett, magyar mobil, barmilyen szokasos alakban")
    ap.add_argument("--approval", default=None, help="approval UUID (kulso cimzettnel KOTELEZO)")
    ap.add_argument("--reference", default=None, help="sajat azonosito a SeeMe fele")
    ap.add_argument("--dry-run", action="store_true", help="mindent ellenoriz, de nem kuld")
    args = ap.parse_args()

    to = normalize_number(args.to)
    if not to:
        die(f"a cimzett nem magyar mobilszam ertelmezheto ({args.to!r}) -- "
            f"vart alak: 36301234567 (barmilyen bemeneti formabol normalizalva)")

    if sys.stdin.isatty():
        die("a szoveg STDIN-rol jon, nem argumentumkent.\n"
            "      pl.: printf '%s' \"A szoveg\" | python3 scripts/sms/seeme-send.py --to 3630...")
    text = sys.stdin.read()
    if not text.strip():
        die("ures a szoveg (STDIN)")
    if len(text) > 1600:
        die(f"a szoveg {len(text)} karakter -- 1600 folott nem kuldok el vakon, ossze kell vonni")

    # A KAPU ELoBB FUT, MINT A TITOK BETOLTESE -- ugyanaz a ket ok, mint az sms-send.py-ban:
    # (1) default-deny: egy tiltott kuldes ne is erjen hozza a credentialshoz;
    # (2) a kapu igy TESZTELHETo credentials nelkul is.
    internal, internal_note = load_internal()
    is_internal = to in internal

    print(f"cimzett     : {to}")
    print(f"osztalyozas : {'BELSO' if is_internal else 'KULSO'}  ({internal_note})")
    print(f"hossz       : {len(text)} karakter")

    if not is_internal:
        if not args.approval:
            die("KULSO cimzett, es nincs --approval.\n"
                "      Az `external_message` level=1 ES maxLevel=1 (locked), tehat ez SOHA nem\n"
                "      autonom. Elobb kerj jovahagyast PONTOSAN ezzel a keressel: csak a neved es az\n"
                "      indok irhato at, a content_hash es az [SMS] blokk nem\n"
                "      (idezett heredoc: a szovegben levo backtick vagy $(...) igy nem fut le):\n"
                f"        curl -s -X POST {DASH_BASE}/api/approvals -H \"Content-Type: application/json\" \\\n"
                "          -H \"Authorization: Bearer $(cat store/.dashboard-token)\" --data-binary @- <<'JSON'\n"
                f"        {json.dumps(approval_request_body(to, text), ensure_ascii=False, separators=(',', ':'))}\n"
                "        JSON\n"
                "      A valaszban kapott id-vel, ugyanezzel a szoveggel futtasd ujra: --approval <id>.")
        rec = check_approval(args.approval, to, text)
        print(f"approval    : {args.approval} -> approved "
              f"(kert: {rec.get('requested_at')}, dontott: {rec.get('resolved_at')})")
    elif args.approval:
        print("approval    : megadva, de a cimzett BELSO -- nem kotelezo, nem is hasznalom kapunak")

    if args.dry_run:
        creds = "megvan" if os.path.exists(ENV_FILE) else f"NINCS ({ENV_FILE})"
        print(f"credentials : {creds}")
        print("DRY-RUN: a kapu-ellenorzesek lefutottak, NEM kuldtem el.")
        return

    env = read_env()
    base = env.get("SEEME_BASE") or DEFAULT_BASE
    reference = args.reference or f"fleet-adhoc-{int(time.time())}"

    # A fogyasztas az UTOLSO lepes a kuldes elott: a dry-run, a hianyzo credentials es
    # minden korabbi elutasitas NEM eget el jovahagyast. Belso cimzettnel nincs mit fogyasztani.
    if not is_internal:
        consume_approval(args.approval, rec, reference)

    params = {
        "key": env["SEEME_API_KEY"],
        "sender": env["SEEME_SENDER"],
        "number": to,
        "message": text,
        "reference": reference,
        "format": "json",
    }
    url = f"{base}?{urllib.parse.urlencode(params)}"
    req = urllib.request.Request(url, method="GET", headers={"User-Agent": USER_AGENT})

    stamp = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    try:
        # IDoKORLAT KOTELEZo, ugyanaz az indok, mint az sms-send.py-ban: egy
        # valaszolatlan atjaro ne fagyassza be a hivo folyamatot vegtelenul.
        with urllib.request.urlopen(req, timeout=20) as resp:
            code_http, body = resp.status, resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", "replace")[:400]
        log(f"{stamp}\tFAIL\tHTTP {exc.code}\t{to}\treference={reference}\t{body}")
        die(f"HTTP {exc.code} -- NEM kuldtem el, es NEM probalom ujra.\n      valasz: {body}")
    except Exception as exc:
        # KETERTELMU AG: a kimeno kereslet UTAZOTT, de a valasz nem erkezett vissza
        # ertelmezhetoen. Ugyanaz a dontes, mint az sms-send.py-ban: NEM retry, ember dont.
        log(f"{stamp}\tKETERTELMU\t{exc}\t{to}\treference={reference}\t-")
        die(f"halozati hiba a kuldes kozben: {exc}\n"
            f"      KETERTELMU: nem tudom, kimen-e. NEM kuldok ujra (duplikatum-veszely).\n"
            f"      Ellenorizd a SeeMe portalon a `reference={reference}` alapjan, mielott "
            f"ujraprobalod.")

    try:
        payload = json.loads(body)
    except Exception:
        log(f"{stamp}\tFAIL\tnem-JSON\t{to}\treference={reference}\t{body[:400]}")
        die(f"a valasz nem JSON (HTTP {code_http}): {body[:400]}")

    # A SZOLGALTATO HIBAT IS HTTP 200-ZAL AD (a `code` mezoben) -- ugyanaz a szerzodes,
    # amit a Cirmi CRM sajat, elesben mukodo kliense (src/lib/sms.ts) mar hasznal es
    # MERT: code "0" vagy ures, VAGY result=="OK" jelenti a sikert.
    code = str(payload.get("code", ""))
    ok = code == "0" or code == "" or payload.get("result") == "OK"
    if not ok:
        message = str(payload.get("message") or payload.get("error") or json.dumps(payload)[:200])
        log(f"{stamp}\tFAIL\tcode={code}\t{to}\treference={reference}\t{message}")
        die(f"a SeeMe elutasitotta (code={code}): {message}")

    segments = payload.get("split")
    price = payload.get("price")
    log(f"{stamp}\tOK\t{to}\treference={reference}\trészek={segments}\tár={price}\tapproval={args.approval or '-'}\tlen={len(text)}")
    print(f"OK reference={reference} részek={segments} ár={price}")


if __name__ == "__main__":
    main()
