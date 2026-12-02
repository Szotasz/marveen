#!/usr/bin/env python3
"""destructive-gate.py -- PreToolUse kapu a valoban visszafordithatatlan muveletekre.

MIERT LETEZIK (2026-09-08): az agensek atalltak engedelylistas (strict) modrol
permissive modra, mert az engedelylista sosem lehet teljes -- egy nap alatt haromszor
NEM a jogosultsag bukott el, hanem a HIVAS ALAKJA (relativ ut, cd-prefix, heredoc), es
hetbol negy agens allt egyszerre jovahagyasi kepernyon trivialis dolgokon (python3, cd,
tmux list-sessions, a sajat konyvtara olvasasa).

DE: a permissive mod a `--dangerously-skip-permissions` kapcsoloval indul, ami a
settings.json DENY listajat is hatalytalanitja. Ott pedig olyan tiltasok alltak, amelyek
TUDATOS dontesek voltak, nem veletlenek:
  - Istvan dontese 2026-09-07: a sub-agensek NEM kapnak mv/rm jogot. Indok: aznap a
    duplikacio MENTETTE MEG az adatot, tehat a torles ara bizonyitottan magas.
  - Hitelesito adatok olvasasanak tiltasa.
  - A kozos repoba valo push: kifele mutato, visszafordithatatlan.

KET SZABALY AZOTA SZUKULT (PR #1357 review, Szabolcs; Istvan mind az ot pontot
jovahagyta). Nem enyhites, hanem a hatar athelyezese oda, ahol a kockazat tenylegesen
van -- ugyanaz az indok, ami 2026-09-14-en a szovegkornyezet-erzekenyseget kikenyszeritette:

  - TORLES: a munkakonyvtar (PROJECT_ROOT) ALATT engedett. Kivul, valamint a vedett
    utvonalakon (.git, store/, scripts/hooks/, backups/) tovabbra sem. Az agens a sajat
    munkaterulete szemetet takaritja; a verziotortenetet es az eles allapotot nem. Ami
    nem eldontheto (behelyettesites, csovezetekbol jovo lista, cwd nelkuli relativ ut),
    az tovabbra is BLOKK. ES: ez az egesz engedely csak ELDOBHATO masolatban (worktree,
    CI-klon) all -- ELES telepites gyokeren nem, lasd _live_install() (be8ef9f1).
  - PUSH: a sajat munkaagra valo push engedett. Tiltott marad az eroltetett push
    (--force es tarsai, '+' refspec), a tavoli ag torlese, a --all, es a vedett agakra
    (main/master) iranyulo push. Cel-ag nelkuli `git push` szinten blokk: az upstream
    nem latszik a parancsbol, tehat nem eldontheto, hova menne.

  Miert nem maradt a szigorubb alak: egy tiltas, amit a mindennapi munka naponta
  beleutkozik, nem kockazatot csokkent, hanem megkerulest tanit -- ezt a kapu sajat
  merese mar egyszer kimutatta (lasd lentebb). A dontes az operatore: a kapu egeszet
  a biztonsagi profil kapcsolja be (`destructiveGate`), es alapbol KI van kapcsolva.

A HOOK a permission-modtol FUGGETLENUL fut. Ezert ami tenyleg tilos, az ide kerul, nem a
deny listara. A deny lista permissive modban disz; a hook nem az.

Ez a kapu SZANDEKOSAN SZUK. Nem azt sorolja fel, mi szabad (az volt a regi, elbukott
modell), hanem azt a nehany dolgot, amit nem szabad.

MIERT LETT SZOVEGKORNYEZET-ERZEKENY (2026-09-14, kartya ba856d56, lean-chief dontese):
A kapu eredetileg a parancs TELJES SZOVEGEBEN keresett mintat. Meres 3365 egyedi, valos
parancson: 109 blokk, ebbol 31 HAMIS POZITIV (28,4%) -- a minta heredoc-torzsben,
karakterlanc-literalban vagy kommentben allt, a muvelet SOHA nem hajtodott vegre. A
merest vegzo agens maga hatszor akadt el rajta egyetlen feladat kozben, es harom esetben
epp a hamis pozitivok DOKUMENTALASA, JELENTESE, illetve MAGA EZ A JAVITAS volt a
blokkolt muvelet. Ez nem kenyelmi kerdes: amig az atfogalmazas olcsobb, mint a jelentes,
a kapu nem kockazatot csokkent, hanem egyre ugyesebb megkeruleseket tanit.

A javitas NEM lazitja a szabalyokat (a lean-chief kifejezetten elvetette a "jelzes
blokkolas helyett" iranyt). Csak azt valtoztatja meg, HOL keres:
  1. a shell- es kod-KOMMENTSOROK nem futnak le -> kimaradnak;
  2. az ADAT-heredoc torzse ("cat > fajl <<EOF") fajlba megy -> kimarad;
  3. az ERTELMEZONEK adott heredoc torzse ("python3 - <<PY") FUT -> BENNE MARAD.
     Ez a kulonbsegtetel kotelezo elem volt: a mereskor ket VALODI hitelesito-fajl-
     olvasas allt ilyen torzsben, es egy naiv "heredoc kihagyasa" elengedte volna oket;
  4. a szokozt tartalmazo idezojeles szoveg proza vagy adat (uzenet-torzs, JSON-payload,
     regex-minta, teszt-eset), nem utvonal -> kimarad. A szokoz NELKULI idezojeles
     szoveg lehet utvonal, ezert az BENNE MARAD. Ugyanez all a beagyazott kodra: egy
     utvonal-literal szokoz nelkuli, egy magyarazo mondat nem az;
  5. a szegmensekre bontas es a parancsnev-felismeres IDEZOJEL-TUDATOS lett: egy '|'
     vagy ';' egy idezett grep-mintan belul nem vag uj szegmenst, es egy szokozt
     tartalmazo idezett szoveg (peldaul egy teszteset leirasa) nem parancsnev.

ISMERT, TUDATOSAN VALLALT KORLAT: ha egy utvonal SZOKOZT tartalmaz es idezojelben all,
a Bash-ag nem veszi eszre. A fajl-eszkoz ag (Read/Edit/Write) viszont igen, es azon a
meres 0 hamis pozitivot mutatott, ezert ott nem valtozott semmi.

Meres es reprodukcio: docs/destruktiv-kapu-hamis-pozitiv-meres.md
Regresszios teszt: scripts/__tests__/destructive-gate.test.py

Blokkolas: exit 2 + indoklas a stderr-re (a Claude Code ezt visszaadja az agensnek).
"""
import fnmatch, json, os, re, sys

# Parancsok, amelyeket nem az agens dont el. Nem stilus-kerdes: mindegyik adatot vagy
# allapotot semmisit meg visszafordithatatlanul.
BANNED_CMDS = {'rm', 'mv', 'shred', 'sudo', 'mkfs', 'dd'}
# 'rm' a listan marad, de NEM feltetel nelkul: sajat, szukebb szabalya van lentebb
# (_rm_allowed). A halmazban azert all, hogy egy jovobeli szerkesztes ne felejtse el:
# ez tovabbra is destruktiv parancs, csak nem mindig tiltott.
# DESTRUNLINK1130: ugyanazt a torlest mas nev is elvegzi. Ezek az rm SZABALYA ala esnek
# (_rm_allowed: a munkakonyvtar alatt szabad, kivul es a vedett utakon nem), nem uj tiltas.
# Az rmdir szandekosan NINCS itt: csak ures konyvtarat torol, adat nem vesz el (a teszt
# artalmatlan parancskent pin-eli).
RM_LIKE_CMDS = {'rm', 'unlink'}
# Tobbfunkcios binarisok: az elso argumentum a valodi parancsnev (busybox rm x).
MULTICALL_CMDS = {'busybox', 'toybox'}

# A telepites gyokere. A sajat helyzetebol szarmazik -- <ROOT>/scripts/hooks/ezafajl --,
# nem konfigbol: egy kapunak nem lehet olyan bemenete, amit a vizsgalt fel is at tud irni.
PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
# A munkakonyvtar alatt is vedett alkonyvtarak. A 'rm' engedelye a MUNKARA szol, nem a
# verziotortenetre es nem a futo allapotra: a .git ujrairhatatlan, a store/ pedig az
# eles adatbazist, a tokent es a vault-ot tartalmazza -- pont az, aminek az elvesztese
# 2026-09-07-en a tiltast egyaltalan indokolta.
# Utvonal-ELOTAGOK, komponensekre bontva. Az illeszkedes MINDKET iranyban szamit:
# a 'scripts' torlese ugyanugy megoli a kaput, mint a 'scripts/hooks'-e, ezert ha a
# torlendo ut egy vedett elotag OSE, az is blokk. (Merve 2026-09-25, be8ef9f1: elotte
# az `rm -rf <root>/scripts/hooks` -- maga a kapu -- ATMENT.)
RM_PROTECTED = (
    ('.git',),                # ujrairhatatlan verziotortenet
    ('store',),               # eles DB, token, vault
    ('scripts', 'hooks'),     # MAGA EZ A KAPU. Enelkul a kapu megkerulese egy rm.
    ('backups',),             # a mentesek; a torlesuk pont akkor derul ki, amikor mar kellenenek
)


def _live_install(root):
    """Eles telepites-e ez a gyoker, vagy eldobhato masolat (worktree, CI-klon)?

    Miert kell (be8ef9f1): a PROJECT_ROOT a FAJL helyebol szarmazik, tehat ugyanez a
    szabaly mast jelent minden peldanyban. Amig a fajl egy worktree-ben ul, a
    munkakonyvtar alatti torles egy eldobhato masolatot erint. Amint a PR beolvad es a
    fajl az ELES gyokerbe kerul, PONTOSAN UGYANAZ a szabaly az eles telepitesre
    vonatkozik -- ez nem uj kockazat bevezetese, hanem egy meglevo szabaly athelyezese
    oda, ahova nem szantak.

    A jelolo a store/ ket, TELEPITESKOR keletkezo allomanya. A store/ gitignore-olt
    (.gitignore:17), tehat sem CI-klonban, sem worktree-ben nincs meg -- merve
    2026-09-25-en mindharom helyen. Ezert a PR sajat tesztjei (amelyek a munkakonyvtar
    alatti torlest ENGEDETTNEK varjak) valtozatlanul zoldek maradnak, mikozben az eles
    gyokeren a szabaly nem alkalmazhato.

    A nem-eldontheto eset itt a SZIGORU fele esik: ha a jelolot nem tudjuk megnezni
    (jogosultsag, I/O), eles telepitesnek vesszuk.
    """
    for marker in ('claudeclaw.db', '.dashboard-token'):
        try:
            if os.path.exists(os.path.join(root, 'store', marker)):
                return True
        except OSError:
            return True
    return False
# Feloldhatatlan alakok egy torlendo utvonalban. A '*' es a '?' NEM szerepel: a shell
# glob nem lep at '/'-en, tehat egy munkakonyvtar alatti minta a munkakonyvtar alatt
# marad. A behelyettesites viszont barmive kiertekelodhet, azt nem latjuk elore.
#
# FIGYELEM, es ezt 2026-09-25-ig rosszul olvastuk (9e34a3b7): a fenti mondat a
# GYOKERBOL VALO KILEPESRE igaz, es CSAK arra. A vedett lista (RM_PROTECTED)
# viszont nem a gyokerbol kilepest tiltja, hanem a gyokeron BELULI neveket vedi --
# es oda a '*' nagyon is elerhet, mert a shell a kapu verdiktje UTAN terjeszti ki.
# Ezert a vedett-lista illesztese fnmatch-csel megy (_rm_allowed), nem '=='-vel.
# Ha valaki ujra azt merlegeli, hogy a '*' bekeruljon-e ebbe a listaba: az ITT
# helyes indoklas a kilepes, a vedett nevekre mar van valasz.
RM_UNRESOLVABLE = ('$', '`', '{', '}')
# Push-kapcsolok, amelyek a tavoli tortenetet irjak ujra vagy toroltetnek refet.
PUSH_FORCE_FLAGS = {'-f', '--force', '--force-with-lease', '--force-if-includes', '--mirror'}
PUSH_DELETE_FLAGS = {'-d', '--delete'}
# Ertekuket KULON szoban hozo push-kapcsolok (kulonben a szomszedjuk refspecnek latszik).
PUSH_VALUE_FLAGS = {'-o', '--push-option', '--receive-pack', '--exec', '--repo'}
# A vedett agak: ide kezzel, review-val megy valami, nem egy agens push-abol.
PROTECTED_BRANCHES = {'main', 'master'}
# Ut-elotagok, amelyek hitelesito adatot tartalmaznak.
PROTECTED_READ = ('.ssh', '.aws', '.gnupg', '.gmail-mcp')
# A hataroloval egyutt illesztunk: a puszta minta ELENGEDTE a zaro perjel nelkuli alakot,
# pedig pont az volt az eles eset 2026-09-08-an. A hatarolo azert kell, hogy a
# hasonlo kezdetu, de mas nevu konyvtar NE illeszkedjen.
PROTECTED_RE = re.compile(r'/\.(ssh|aws|gnupg|gmail-mcp)(?=/|\s|$|["\'])')
ENV_RE = re.compile(r'(?:^|[\s=:])(?:[^\s"\']*/)?\.env(?=$|[\s"\'`,;)\]}])')

# Amelyik parancs a heredoc-torzset VEGREHAJTJA, nem fajlba irja. Csak ezeknel marad
# bent a torzs a vizsgalt szovegben.
INTERPRETERS = {'python', 'python3', 'bash', 'sh', 'zsh', 'node', 'perl', 'ruby', 'php'}
SCRIPT_FLAGS = {'-c', '-e', '-E', '-p', '--command', '--eval'}
# -p is node's print-eval and -E is perl's feature-enabled -e. They are in the
# set only so the argument after them counts as CODE rather than prose. A flag
# that does not actually take a script (perl -pe, bash -p) is harmless here:
# _script_arg_ranges only records a range when a QUOTE follows the flag.

HOME = os.path.expanduser('~')

DELIMS = ('&&', '||', '$(', ';', '|', '\n', '`')


def block(msg):
    sys.stderr.write(
        'DESTRUKTIV-KAPU: BLOKKOLVA.\n' + msg +
        '\n\nEz nem jogosultsagi hiba, es nem is kell hozza jovahagyast kerned: '
        'ez a muvelet a Lean Chief dontese. Ha tenyleg szukseges, ird meg NEKI, '
        'hogy MIT es MIERT akarsz, es o elvegzi vagy engedelyezi.\n')
    sys.exit(2)


def _quote_map(text):
    """Minden karakterhez: idezojelen belul van-e (0=nem, 1=aposztrof, 2=idezojel).

    Toleransan kezeli a parositatlan idezojelet is: nem dob hibat, csak allapotot valt.
    """
    state = [0] * len(text)
    q = 0
    i = 0
    while i < len(text):
        ch = text[i]
        if ch == '\\' and q != 1 and i + 1 < len(text):
            state[i] = q
            state[i + 1] = q
            i += 2
            continue
        if q == 0 and ch in ("'", '"'):
            q = 1 if ch == "'" else 2
            state[i] = 0            # maga a nyito jel nincs "belul"
            i += 1
            continue
        if (q == 1 and ch == "'") or (q == 2 and ch == '"'):
            state[i] = 0            # a zaro jel sincs
            q = 0
            i += 1
            continue
        state[i] = q
        i += 1
    return state


def _blank_ranges(text, ranges):
    """A megadott tartomanyokat szokozre cvereli, a sortoreseket megtartva.
    Az offsetek igy valtozatlanok maradnak, ami a hibakeresest is olvashatova teszi."""
    if not ranges:
        return text
    out = list(text)
    for a, b in ranges:
        for i in range(max(0, a), min(len(out), b)):
            if out[i] != '\n':
                out[i] = ' '
    return ''.join(out)


def _heredoc_opener_runs_body(head):
    """A `<<` ELOTTI resz alapjan: a torzs PROGRAM lesz, vagy egy program BEMENETE?

    A kulonbseg nem az, hogy szerepel-e ertelmezo-nev a soron, hanem az, hogy az
    ertelmezo HONNAN veszi a programjat (79d8b59c):
      bash <<SH            -> nincs megnevezve program, marad a stdin  -> PROGRAM
      bash -s <<SH         -> a -s kifejezetten stdin                  -> PROGRAM
      python3 - <<PY       -> a '-' kifejezetten stdin                 -> PROGRAM
      bash szkript.sh <<EOF-> a program a FAJL, a torzs annak bemenete -> ADAT
      python3 -c "..." <<PY-> a program a -c utani szoveg              -> ADAT
      cat > fajl <<EOF     -> nem is ertelmezo                         -> ADAT

    A regi valtozat azt kerdezte, hogy a soron BARHOL all-e ertelmezo-nev. Ez minden
    `bash <valami>.sh <<EOF` alakra igaz, ezert egy tiltott parancs MEGEMLITESE egy
    uzenet-torzsben ugyanugy blokkolodott, mint a vegrehajtasa. 2026-09-24-en harom
    eles esetben akasztotta meg a csapat sajat dokumentaciojat, egyszer epp ennek a
    hibanak a jelenteset.
    """
    seg = re.split(r'\|\||&&|[;|&]', head)[-1]
    toks = [t for t in re.split(r'\s+', seg.strip()) if t]
    k = 0
    while k < len(toks) and (re.match(r'^[A-Za-z_][A-Za-z0-9_]*=', toks[k])
                             or os.path.basename(toks[k].strip('"\'')) in _TRANSPARENT):
        k += 1
    if k >= len(toks):
        return False
    base = os.path.basename(toks[k].strip('"\''))
    if base not in INTERPRETERS:
        # Ismeretlen burkolo mogott allo ertelmezo (timeout, strace, ...) ugyanugy
        # lefuttatja a torzset. A burkolo argumentum-alakjat nem talalgatjuk: marad
        # a regi, szelesebb olvasat. Igy ez a javitas SZIGORUAN szukebb valtozas --
        # csak a fenti, egyertelmu eset fordul at.
        return any(os.path.basename(t.strip('"\'')) in INTERPRETERS for t in toks[k:])
    for t in toks[k + 1:]:
        if t in ('-', '-s'):
            return True
        if t in SCRIPT_FLAGS:
            return False
        if t.startswith('-'):
            continue
        return False               # egy program-FAJL: a torzs annak a bemenete
    return True


def _heredoc_body_ranges(cmd):
    """(adat-torzsek, ertelmezo-torzsek) karaktertartomanyai.

    A kulonbseg az, hogy a nyito sor parancsa VEGREHAJTJA-e a torzset:
      cat > fajl <<EOF   -> adat      (fajlba megy, semmi nem futtatja)
      python3 - <<PY     -> ertelmezo (a python lefuttatja)
    """
    lines = cmd.split('\n')
    offs, pos = [], 0
    for ln in lines:
        offs.append(pos)
        pos += len(ln) + 1
    data, code = [], []
    i = 0
    while i < len(lines):
        m = re.search(r'<<-?\s*([\'"]?)([A-Za-z_][A-Za-z0-9_]*)\1', lines[i])
        if m:
            delim = m.group(2)
            is_code = _heredoc_opener_runs_body(lines[i][:m.start()])
            j = i + 1
            while j < len(lines) and lines[j].strip() != delim:
                j += 1
            if j > i:
                a = offs[i] + len(lines[i]) + 1
                b = offs[j] if j < len(lines) else len(cmd)
                (code if is_code else data).append((a, b))
            i = j
        i += 1
    return data, code


def _comment_ranges(text):
    """Sorok, amelyek elso nem-szokoz karaktere kettoskereszt. Shellben es beagyazott
    Python/Ruby kodban egyarant komment, tehat sosem hajtodik vegre.
    Sor vegi kommentet SZANDEKOSAN nem vagunk le: ott a jel lehet idezojelben."""
    out, pos = [], 0
    for ln in text.split('\n'):
        if ln.lstrip().startswith('#'):
            out.append((pos, pos + len(ln)))
        pos += len(ln) + 1
    return out


def _prose_quote_ranges(text, keep_ranges, code_ranges=()):
    """Szokozt tartalmazo idezojeles szovegek tartomanyai -- ezek proza vagy adat
    (uzenet-torzs, JSON-payload, regex-minta, teszt-eset), nem utvonal.

    A szokoz NELKULI idezett szoveg utvonal lehet, ezert marad. A `keep_ranges` az
    ertelmezonek atadott szkript-argumentum: annak a tartalma FUT, nem proza.
    """
    state = _quote_map(text)
    out = []
    i = 0
    while i < len(text):
        if state[i]:
            j = i
            while j < len(text) and state[j] == state[i]:
                j += 1
            span = text[i:j]
            inside_keep = any(a <= i < b for a, b in keep_ranges)
            # Parancs-behelyettesites idezojelen belul VEGREHAJTODIK -- a shell ott
            # visszalep parancs-kontextusba. Ezt sosem tekintjuk prozanak, kulonben
            # a mereskor 6 VALODI blokk veszett volna el (PORT="$(sed ... )" alak).
            # Az ertelmezo-heredoc TORZSEBEN a backtick es a $( nem parancs-
            # behelyettesites, hanem sima karakter egy Python/Node szovegben. A
            # kivetel ezert csak shell-kontextusban ervenyes.
            in_code_body = any(a <= i < b for a, b in code_ranges)
            runs_code = (not in_code_body) and ('$(' in span or chr(96) in span)
            if not inside_keep and not runs_code and re.search(r'\s', span):
                out.append((i, j))
            i = j
        else:
            i += 1
    return out


def _script_arg_ranges(text):
    """Az ertelmezonek -c/-e utan atadott idezett szkript tartomanyai: ez FUTO KOD.

    DESTRUNLINK1130 (Samu, #3259): a szkript-kapcsolo nem mindig az elso, es rovid kapcsolo-csoport vegen is allhat
    (`perl -ne '...'`, `perl -n -e '...'`, `bash -lc '...'`, `python3 -u -c '...'`). A kapcsolo-lanc vegigolvasva,
    az elso olyan kapcsolo utan, amely szkriptet var ES idezojel koveti, a szoveg kod.
    """
    out = []
    state = _quote_map(text)
    for m in re.finditer(r'(?<![\w-])(python3?|bash|sh|zsh|node|perl|ruby|php)(?=[ \t])', text):
        k = m.end()
        while True:
            while k < len(text) and text[k] in ' \t':
                k += 1
            f = re.match(r'--[A-Za-z][\w-]*|-[A-Za-z0-9]+', text[k:])
            if not f or state[k]:
                break
            flag = f.group(0)
            k += len(flag)
            takes_script = flag in SCRIPT_FLAGS or (not flag.startswith('--') and flag[-1] in 'ceEp')
            if not takes_script:
                continue
            j = k
            while j < len(text) and text[j] in ' \t':
                j += 1
            if j < len(text) and text[j] in ('"', "'"):
                j += 1
                e = j
                while e < len(text) and state[e]:
                    e += 1
                out.append((j, e))
            break
    return out


# marveen #2482: a burkolok PARANCSSZTRINGJE is futo kod, nem proza. `flock FILE -c '...'`,
# `env -S '...'`, es a `watch` / `parallel` maradek szavai (shell-sztringkent futnak).
# A rovid alak OSSZEIRVA is (flock -c'...', env -S"...", egy rovid-kapcsolo-csoport vegen is),
# a hosszu alak = jellel vagy kulon szoban (Samu review, #2484).
_WRAP_CMDSTR_FLAG_RE = re.compile(
    r'(?<![\w-])(?:-[A-Za-z0-9]*[cS](?:[ \t]+)?|(?:--command|--split-string)(?:=|[ \t]+))(?=[\'"])')
_WRAP_CMDSTR_HEAD_RE = re.compile(r'(?<![\w-])(?:[^\s;|&]*/)?(?:flock|env)[ \t]')
_WRAP_SHELL_RE = re.compile(r'(?<![\w-])(?:[^\s;|&]*/)?(?:watch|parallel)[ \t]')


def _wrapper_script_ranges(text):
    """A burkolok parancssztringjeinek tartomanyai (megtartando, nem proza)."""
    state = _quote_map(text)
    out = []

    def seg_start(pos):
        k = pos - 1
        while k >= 0:
            if not state[k] and text[k] in ';|&\n(`':
                return k + 1
            k -= 1
        return 0

    def quoted_from(k):            # k: a nyito idezojel indexe
        j = k + 1
        while j < len(text) and state[j]:
            j += 1
        return (k + 1, j)

    for m in _WRAP_CMDSTR_FLAG_RE.finditer(text):
        if state[m.start()]:
            continue
        head = text[seg_start(m.start()):m.start()]
        heads = list(_WRAP_CMDSTR_HEAD_RE.finditer(head))
        if not heads:
            continue
        # A kapcsolo a burkoloe, ne egy kesobbi parancse (`env X=1 grep -c '...'`): a burkolo
        # es a kapcsolo kozott csak kapcsolo, NAME=ertek, flocknal a lock-fajl (es egy
        # kapcsolo-ertek) allhat.
        last = heads[-1]
        wrapper = os.path.basename(last.group(0).strip())
        between = head[last.end():].split()
        loose = [w for w in between if not w.startswith('-')
                 and not re.match(r'^[A-Za-z_][A-Za-z0-9_]*=', w)]
        if (wrapper == 'env' and loose) or (wrapper == 'flock' and len(loose) > 2):
            continue
        out.append(quoted_from(m.end()))
    for m in _WRAP_SHELL_RE.finditer(text):
        if state[m.start()]:
            continue
        k = m.end()
        while k < len(text) and (state[k] or text[k] not in ';|&\n'):
            if not state[k] and text[k] in ('"', "'") and k + 1 < len(text) and state[k + 1]:
                rng = quoted_from(k)
                out.append(rng)
                k = rng[1] + 1
                continue
            k += 1
    return out


def scannable(cmd):
    """A parancs azon resze, amely TENYLEG lefut. Lasd a modul-fejlec 1-4. pontjat."""
    data, code = _heredoc_body_ranges(cmd)
    text = _blank_ranges(cmd, data)
    text = _blank_ranges(text, _comment_ranges(text))
    keep = _script_arg_ranges(text) + _wrapper_script_ranges(text)
    text = _blank_ranges(text, _prose_quote_ranges(text, keep, code))
    return text


def segments(text):
    """Logikai szegmensek (&&, ||, ;, |, ujsor, $(, backtick) -- IDEZOJEL-TUDATOSAN.

    A regi valtozat vakon vagott, ezert egy idezett grep-minta belsejeben levo '|'
    uj szegmenst nyitott, es a minta kovetkezo szava parancsnevnek latszott.
    """
    state = _quote_map(text)
    parts, start, i = [], 0, 0
    while i < len(text):
        if state[i]:
            i += 1
            continue
        hit = next((d for d in DELIMS if text.startswith(d, i)), None)
        if hit:
            parts.append(text[start:i])
            i += len(hit)
            start = i
            continue
        i += 1
    parts.append(text[start:])
    return [p.strip() for p in parts if p.strip()]


def _tokens(seg):
    """Idezojel-tudatos szavakra bontas. Elemek: (szoveg idezojel nelkul, volt-e benne
    idezojelen beluli szokoz)."""
    state = _quote_map(seg)
    toks, cur, had_space, i = [], [], False, 0
    while i < len(seg):
        ch = seg[i]
        if not state[i] and ch in ' \t':
            if cur:
                toks.append((''.join(cur), had_space))
                cur, had_space = [], False
            i += 1
            continue
        if not state[i] and ch in ('"', "'"):
            i += 1
            continue
        if state[i] and ch in ' \t':
            had_space = True
        cur.append(ch)
        i += 1
    if cur:
        toks.append((''.join(cur), had_space))
    return toks


# --- Burkolo-parancsok (dec196bb) --------------------------------------------
# A kapu a szegmens ELSO szavat nezi parancsnevnek. Enelkul minden burkolo, amely
# parancsot kap ARGUMENTUMKENT, atvinne mellette a tiltott parancsot:
#     ls /tmp | xargs <tiltott>          find . -exec <tiltott> {} ;
#     timeout 5 <tiltott> /tmp/x         bash -c "<tiltott> ..."
# Mind a tizenegy megmert alak a kapu KORABBI valtozatan is atment: ez nem regresszio
# volt, hanem kezdettol nyitva allo res. 3365 valos parancson megmerve a bovites 0 uj
# blokkot, 0 tort kontrollt es 0 elveszett blokkot hozott -- a koltseg MERT, nem becsult.
#
# A KORLAT, amit ki kell mondani: a beagyazott szkript vizsgalata CSAK EGY SZINTIG hat.
#     bash -c "<tiltott> -rf /tmp/x"              -> BLOKK
#     bash -c "bash -c \"<tiltott> -rf /tmp/x\""  -> ATENGED
# mert a token-kinyeres nem bontja vissza a visszaperjeles idezojel-vedest. Ez tehat a
# VELETLEN ellen ved, nem az elszant megkerules ellen -- ami illik a kapu jellegehez
# (egyuttmukodo agensek kormanyzasa), de ne higgye senki teljesnek.
# Tovabbra sem zarul: "ssh gep <tiltott>" -- az tavoli gepen fut, arra kulon szabaly
# kellene, nem burkolo-felismeres.
# SHELL-KULCSSZAVAK a parancsnev ELOTT. A `if rm -f /x; then ...` szegmens elso
# tokenje az `if`, ami nem tiltott parancsnev -- a kapu ezert a mogotte allo `rm`-et
# SOHA NEM NEZTE MEG. 2026-09-24-en merve az ELES kapun: `rm -f /tmp/x` -> exit 2,
# `if rm -f /tmp/x; then echo ok; fi` -> exit 0. A res azert sulyos, mert a hazi
# stilus (CLAUDE.md: "Minden ellenorzes if ... then ... else ... fi formaban") EPP
# ezt az alakot irja elo, tehat a leggyakoribb alak volt a vak folt.
# Az `if`/`while`/`!`/`{` elotag, a `fi`/`done`/`}` lezaro -- mindegyiket atlepjuk:
# a lezarok utan vagy nincs semmi, vagy a kovetkezo parancs all, es azt nezni kell.
_KEYWORDS = ('if', 'then', 'elif', 'else', 'fi', 'while', 'until', 'do', 'done',
             'case', 'esac', 'in', 'select', 'function', 'coproc',
             '!', '{', '}', '(', ')', '[[', ']]')
_FIND_EXEC = ('-exec', '-execdir', '-ok', '-okdir')
_SHELLS = ('sh', 'bash', 'zsh', 'dash', 'ksh')
# Explicit melysegkorlat a hurokvedelem (sub != cmd) MELLE. A mert maximalis melyseg 3;
# a korlat nem a mai viselkedes miatt kell, hanem hogy egy jovobeli valtoztatas se
# tudjon vegtelen rekurzioba futni. Tullepese BLOKK, nem atengedes: egy ennyire agyazott
# parancsot a kapu nem tud vegigkovetni, es amit nem lat at, azt nem engedi.
_MAX_NEST = 8

# ---- Burkolok: BURKOLONKENTI kapcsolo-ismeret (marveen #2482, ISSUE2482GATE1103) ----------
# A regi atlepes egyetlen lapos kapcsolo-tablaval (a xargs-ei) es egy szam-atlepessel dolgozott,
# a "lathatatlan" elotagok (env, time, command, exec) pedig EGYETLEN szot leptek at. Igy egy
# kapcsolo erteke (`ionice -c idle`, `stdbuf -o L`, `timeout --signal KILL`, `env -u FOO`),
# a flock lock-fajlja vagy a chroot gyokere lett "a parancs", es a mogotte allo torles rejtve
# maradt. Merve 2026-11-04-en a develop 0ae732db-n: 18 ilyen alak ment at.
#
# A szabaly most: minden burkolonak sajat leirasa van.
#   val   -- kapcsolok, amelyek ERTEKET kernek (rovidnel osszeirva is: -oL; hosszunal --x=v is)
#   flag  -- ertek nelkuli kapcsolok (es az OPCIONALIS erteku rovidek, amelyek csak osszeirva
#            visznek erteket: xargs -i[R], -e[EOF], -l[N])
#   ops   -- hany operandus all a parancs ELOTT (timeout: az idotartam, flock: a lock-fajl,
#            chroot: az uj gyoker)
#   cmd   -- kapcsolok, amelyek erteke egy PARANCSSZTRING (flock -c, env -S): ezt a kapu
#            ugyanugy vegignezi, mint egy `sh -c` szkriptet
#   nocmd -- kapcsolok, amelyek mellett nincs futtatott parancs (ionice -p PID, command -v)
#   shell -- a maradek szavak EGY shell-sztringkent futnak (watch -x nelkul, parallel)
# Ismeretlen kapcsolo: a kapu nem talalgat, BLOKKOL (fail-closed). Ugyanigy a vegtelen vagy
# tul hosszu burkolo-lanc.
_WRAPPERS = {
    'env': dict(val={'-u', '--unset', '-C', '--chdir', '-P'}, cmd={'-S', '--split-string'},
                flag={'-i', '--ignore-environment', '-0', '--null', '-v', '--debug',
                      '--block-signal', '--default-signal', '--ignore-signal',
                      '--list-signal-handling', '-'}),
    'time': dict(val={'-f', '--format', '-o', '--output'},
                 flag={'-p', '--portability', '-a', '--append', '-v', '--verbose', '-q', '--quiet'}),
    'command': dict(flag={'-p'}, nocmd={'-v', '-V'}),
    'exec': dict(val={'-a'}, flag={'-c', '-l'}),
    'nohup': dict(),
    'nice': dict(val={'-n', '--adjustment'}),
    'ionice': dict(val={'-c', '--class', '-n', '--classdata'}, flag={'-t', '--ignore'},
                   nocmd={'-p', '--pid', '-P', '--pgid', '-u', '--uid'}),
    'stdbuf': dict(val={'-i', '--input', '-o', '--output', '-e', '--error'}),
    'timeout': dict(val={'-s', '--signal', '-k', '--kill-after'},
                    flag={'--preserve-status', '--foreground', '-v', '--verbose'}, ops=1),
    'flock': dict(val={'-w', '--wait', '--timeout', '-E', '--conflict-exit-code'},
                  cmd={'-c', '--command'},
                  flag={'-s', '--shared', '-x', '-e', '--exclusive', '-u', '--unlock',
                        '-n', '--nb', '--nonblock', '-o', '--close', '-F', '--no-fork',
                        '--verbose'}, ops=1),
    'chroot': dict(val={'--userspec', '--groups'}, flag={'--skip-chdir'}, ops=1),
    'setsid': dict(flag={'-c', '--ctty', '-f', '--fork', '-w', '--wait'}),
    'unbuffer': dict(flag={'-p'}),
    'watch': dict(val={'-n', '--interval', '-q', '--equexit', '-s', '--shotsdir'},
                  flag={'-d', '--differences', '-g', '--chgexit', '-t', '--no-title', '-b',
                        '--beep', '-e', '--errexit', '-c', '--color', '-C', '--no-color',
                        '-p', '--precise', '-w', '--no-wrap', '-r', '--no-rerun', '-x', '--exec'},
                  shell=True),
    'xargs': dict(val={'-a', '--arg-file', '-d', '--delimiter', '-E', '-I', '-L', '-n',
                       '--max-args', '-P', '--max-procs', '-s', '--max-chars',
                       '--process-slot-var', '-J', '-R', '-S'},
                  flag={'-0', '--null', '-o', '--open-tty', '-p', '--interactive', '-r',
                        '--no-run-if-empty', '-t', '--verbose', '-x', '--exit', '--show-limits',
                        '-i', '--replace', '-e', '--eof', '-l', '--max-lines'}),
    'parallel': dict(val={'-j', '--jobs', '-n', '--max-args', '-N', '--max-replace-args',
                          '-I', '--halt', '--colsep', '-a', '--arg-file', '-d', '--delimiter',
                          '--delay', '--timeout', '-S', '--sshlogin', '--joblog', '--results',
                          '--tmpdir', '--retries', '-L', '--max-lines', '-E', '--memfree',
                          '--load', '--tagstring', '--workdir', '--wd'},
                     flag={'-k', '--keep-order', '-X', '-m', '-q', '--quote', '--tag', '--pipe',
                           '-0', '--null', '-v', '--dry-run', '--will-cite', '--bar',
                           '--progress', '--eta', '-u', '--ungroup', '--line-buffer', '-r',
                           '--no-run-if-empty', '--lb', '--group'},
                     shell=True),
}
# A regi nevek: a heredoc-ertelmezo-felismeres (fent) ezt a halmazt hasznalja.
_TRANSPARENT = ('exec', 'command', 'time', 'nohup', 'env')
_PREFIX_WRAPPERS = tuple(w for w in _WRAPPERS if w not in _TRANSPARENT)
# Ennel hosszabb burkolo-lancot a kapu nem kovet: blokk, nem "nincs parancs".
_MAX_WRAP_CHAIN = 16


def _bare_tokens(seg):
    return [(t, sp) for t, sp in _tokens(seg.replace('(', ' ')) if t]


def _wrap_unknown(base, opt):
    block('A burkolo (%s) kapcsolojat (%s) a kapu nem ismeri, ezert nem tudja eldonteni, '
          'melyik szo a futtatott parancs, es nem engedi at. Irjad a parancsot a burkolo '
          'nelkul, vagy ismert kapcsoloval.' % (base, opt[:40]))


def _parse_wrapper(toks, i, base, scripts):
    """A burkolo (toks[i]) utani parancs indexe, a burkolo SAJAT kapcsolo-leirasa szerint.

    None: nincs futtatott parancs (pl. `ionice -p PID`, `command -v x`, a parancs hianyzik).
    A parancssztringet hordozo kapcsolok erteket a `scripts` listaba gyujti. Ismeretlen
    kapcsolo eseten blokkol.
    """
    spec = _WRAPPERS[base]
    val, flag = spec.get('val', set()), spec.get('flag', set())
    cmd, nocmd = spec.get('cmd', set()), spec.get('nocmd', set())
    ops = spec.get('ops', 0)
    j = i + 1
    while j < len(toks):
        t = toks[j][0]
        if t == '--':
            j += 1
            break
        if not t.startswith('-') or t == '-' and t not in flag:
            break
        if t == '-':                      # env - (ures kornyezet)
            j += 1
            continue
        if base == 'nice' and re.match(r'^-[0-9]+$', t):    # regi alak: nice -10 CMD
            j += 1
            continue
        if t.startswith('--'):
            name, eq, value = t.partition('=')
            if name in nocmd:
                return None
            if name in cmd:
                if eq:
                    scripts.append(value)
                    j += 1
                elif j + 1 < len(toks):
                    scripts.append(toks[j + 1][0])
                    j += 2
                else:
                    return None
                continue
            if name in val:
                j += 1 if eq else 2
                continue
            if name in flag:
                j += 1
                continue
            _wrap_unknown(base, t)
            return None           # block() mar kilepett; ide csak egy hibas block() jut
        # rovid kapcsolo(k): egyenkent, osszeirva is (-0r, -oL, -n5)
        k = 1
        consumed_next = False
        while k < len(t):
            o = '-' + t[k]
            if o in nocmd:
                return None
            if o in cmd:
                rest = t[k + 1:]
                if rest:
                    scripts.append(rest)
                elif j + 1 < len(toks):
                    scripts.append(toks[j + 1][0])
                    consumed_next = True
                else:
                    return None
                break
            if o in val:
                if k + 1 == len(t):       # az ertek a kovetkezo szo
                    consumed_next = True
                break                     # kulonben a szo maradeka az ertek
            if o in flag:
                if base == 'xargs' and o in ('-i', '-e', '-l'):
                    break                 # opcionalis, csak osszeirva vitt ertek
                k += 1
                continue
            _wrap_unknown(base, t)
            return None           # ld. fent
        j += 2 if consumed_next else 1
    # a parancs elotti operandusok (timeout: idotartam, flock: lock-fajl, chroot: gyoker)
    for _ in range(ops):
        if j >= len(toks):
            return None
        j += 1
    if base == 'flock' and j < len(toks):
        t = toks[j][0]
        if t in ('-c', '--command'):
            if j + 1 < len(toks):
                scripts.append(toks[j + 1][0])
            return None
        if t.startswith('--command='):          # flock FILE --command='...'
            scripts.append(t[len('--command='):])
            return None
        if t.startswith('-c') and len(t) > 2:   # flock FILE -c'...' (osszeirva)
            scripts.append(t[2:])
            return None
    if j >= len(toks):
        return None
    if spec.get('shell') and not (base == 'watch' and any(
            toks[x][0] in ('-x', '--exec') for x in range(i + 1, j))):
        # A maradek szavak egy shell-sztringkent futnak (watch 'rm -rf x'): a kapu a
        # teljes sztringet is vegignezi, nem csak az elso szot.
        rest = [toks[x][0] for x in range(j, len(toks)) if toks[x][0] != ':::']
        if base == 'parallel' and ':::' in [toks[x][0] for x in range(j, len(toks))]:
            rest = [toks[x][0] for x in range(j, len(toks))]
            rest = rest[:rest.index(':::')]
        if rest:
            scripts.append(' '.join(rest))
    return j


def _wrapper_walk(toks):
    """(a szegmens tenyleges parancsnevenek indexe, a burkolok parancssztringjei).

    A kornyezeti hozzarendelesek (FOO=bar), a kulcsszavak es a burkolok (env, time, xargs,
    timeout, flock, ...) atlepesre kerulnek, a burkolo SAJAT kapcsolo-leirasa szerint.
    """
    scripts = []
    i = 0
    for _ in range(_MAX_WRAP_CHAIN):
        while i < len(toks) and re.match(r'^[A-Za-z_][A-Za-z0-9_]*=', toks[i][0]):
            i += 1
        if i >= len(toks):
            return None, scripts
        base = os.path.basename(toks[i][0])
        if toks[i][0] in _KEYWORDS and not toks[i][1]:
            i += 1
            continue
        # DESTRUNLINK1130 (Samu): a multicall binary runs its next word as the command, so `busybox sh -c`,
        # `busybox env rm` and `busybox xargs unlink` are walked like the bare forms.
        if base in MULTICALL_CMDS and not toks[i][1] and i + 1 < len(toks) and not toks[i + 1][0].startswith('-'):
            i += 1
            continue
        if base in _WRAPPERS and not toks[i][1]:
            nxt = _parse_wrapper(toks, i, base, scripts)
            if nxt is None:
                return None, scripts
            i = nxt
            continue
        return i, scripts
    block('Tul hosszu burkolo-lanc (legalabb %d elem): a kapu nem koveti vegig, ezert nem '
          'engedi at.' % _MAX_WRAP_CHAIN)
    return None, scripts


def command_index(toks):
    """A szegmens TENYLEGES parancsnevenek indexe, a burkolokon atlatva. None, ha nincs."""
    return _wrapper_walk(toks)[0]


def _sub_scripts(toks, idx):
    """A szegmens shell-parancsanak -c kapcsoloval atadott szkriptje(i)."""
    if idx is None or os.path.basename(toks[idx][0]) not in _SHELLS:
        return []
    for k in range(idx + 1, len(toks)):
        if toks[k][0] in ('-c', '--command') and k + 1 < len(toks):
            return [toks[k + 1][0]]
    return []


def _under(path, root):
    """True, ha a (mar abszolut) path a root ALATT van. A root maga NEM szamit bele."""
    root = os.path.normpath(root)
    path = os.path.normpath(path)
    return path.startswith(root + os.sep)


def _resolve(arg, cwd):
    """A torlendo argumentum abszolut alakja, vagy None ha nem eldontheto.

    Symlinkre SZANDEKOSAN nem oldunk fel: az `rm link` magat a linket torli, tehat a
    cel helye nem szamit. A szulokonyvtar viszont szamit, ezert azt feloldjuk -- egy
    munkakonyvtarba mutato symlink-konyvtaron keresztul kulonben kifele lehetne torolni.
    """
    if not arg or any(c in arg for c in RM_UNRESOLVABLE):
        return None
    arg = os.path.expanduser(arg)
    if not os.path.isabs(arg):
        if cwd is None:
            return None
        arg = os.path.join(cwd, arg)
    arg = os.path.normpath(arg)
    parent, base = os.path.split(arg)
    try:
        parent = os.path.realpath(parent)
    except OSError:
        return None
    return os.path.normpath(os.path.join(parent, base))


def _rm_allowed(toks, argstart, cwd):
    """(engedett?, indoklas) -- a torles minden celpontja a munkakonyvtar alatt van-e.

    Alapertelmezesben ENGEDETT a PROJECT_ROOT alatti torles (PR #1357). A korabbi,
    feltetel nelkuli tiltas nem kockazatot csokkentett, hanem atfogalmazast tanitott:
    a sajat munkajat takarito agens megkerulesi alakokat keresett. Amit a kapu tovabbra
    sem enged at, az a ROOT-on KIVULRE mutato torles es minden alak, amirol nem tudja
    eldonteni, hova mutat -- ez utobbi nem szigor, hanem a kapu egyetlen tisztesseges
    valasza arra, amit nem lat at.
    """
    # The live-install check runs LAST, not first: the verdict is identical (a live
    # root never allows rm), but the REASON must name what actually stops this
    # command. Checked first, it reported "deletion UNDER the working dir" for a
    # target OUTSIDE the root too (measured 2026-10-07, card 67433099: an rm in the
    # session scratchpad under /tmp was blamed on the live root, which sent the
    # diagnosis the wrong way).
    paths, skip = [], 0
    for tok, quoted_space in toks[argstart:]:
        if skip:
            skip -= 1
            continue
        if quoted_space:              # szokozos idezett szoveg: nem utvonal (lasd ba856d56)
            return False, 'idezett, szokozt tartalmazo argumentum'
        if tok == '--':
            continue
        if tok.startswith('-') and tok != '-':
            continue
        paths.append(tok)
    if not paths:
        return False, 'nem latszik, MIT torolne (pl. csovezetekbol vagy -exec {}-bol jon a lista)'
    for raw in paths:
        abspath = _resolve(raw, cwd)
        if abspath is None:
            return False, 'nem eldontheto utvonal: %s' % raw[:60]
        if not _under(abspath, PROJECT_ROOT):
            return False, 'a munkakonyvtaron KIVULRE mutat: %s' % abspath
        rel = tuple(os.path.relpath(abspath, PROJECT_ROOT).split(os.sep))
        for prot in RM_PROTECTED:
            n = min(len(rel), len(prot))
            # fnmatch es nem ==: a shell a globot a kapu VERDIKTJE UTAN terjeszti ki,
            # tehat egy `rm -rf *` a vedett nevekre IS kiterjed. A '*' szegmens ezert
            # ugy szamit, mintha a vedett nevre illene -- kulonben a vedett lista egy
            # csillaggal megkerulheto. (Merve 2026-09-25, 9e34a3b7: a javitas elott
            # `rm -rf *` a gyoker alatt ATMENT, es vele a store/, a .git es maga a kapu.)
            if all(fnmatch.fnmatch(prot_seg, rel_seg)
                   for rel_seg, prot_seg in zip(rel[:n], prot[:n])):
                return False, 'vedett utvonal a munkakonyvtaron belul: %s' % '/'.join(prot)
    if _live_install(PROJECT_ROOT):
        return False, ('ez ELES telepites gyokere (%s), itt a munkakonyvtar alatti '
                       'torles nem szabad -- lasd _live_install()' % PROJECT_ROOT)
    return True, ''


def _cd_target(toks, argstart, cwd):
    """A `cd` uj munkakonyvtara, vagy None ha nem kovetheto.

    Miert kell: a szegmensekre bontas utan a `cd /etc && rm foo` masodik fele ugy nezne
    ki, mintha az agens sajat konyvtaraban torolne. Ez nem elmeleti -- ez AZ eset,
    amiert a munkakonyvtar-alapu engedely kulonben egy sorban megkerulheto lenne.
    """
    args = [t for t, _sp in toks[argstart:] if not t.startswith('-')]
    if not args:
        return HOME                  # a puszta `cd` a HOME-ba visz
    tgt = _resolve(args[0], cwd)
    return tgt


def _git_push_index(toks, argstart):
    """A 'push' alparancs indexe, a git sajat kapcsoloin (-C ut, -c kulcs=ertek) atlepve."""
    i = argstart
    while i < len(toks):
        t = toks[i][0]
        if t in ('-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path'):
            i += 2
            continue
        if t.startswith('-'):
            i += 1
            continue
        return i if t == 'push' else None
    return None


# A `git push` HOSSZU kapcsoloi (git 2.46). A git minden EGYERTELMU roviditest elfogad
# (`--force-w` = `--force-with-lease`), a kapu pedig eddig pontos nevre illesztett: a rovidites
# athaladt. Egy ketertelmu rovidites (`--no-ver`: verify/verbose) a gitnel hiba, tehat nincs push.
_PUSH_BOOL_LONG = ['all', 'branches', 'prune', 'mirror', 'delete', 'tags', 'follow-tags',
                   'atomic', 'dry-run', 'porcelain', 'force', 'force-with-lease',
                   'force-if-includes', 'thin', 'progress', 'verbose', 'quiet', 'set-upstream',
                   'signed', 'verify', 'recurse-submodules']
PUSH_LONG_OPTIONS = set(_PUSH_BOOL_LONG) | {'no-' + o for o in _PUSH_BOOL_LONG} | {
    'repo', 'receive-pack', 'exec', 'push-option', 'ipv4', 'ipv6'}


def _resolve_push_long(flag):
    """A `--kapcsolo[=ertek]` teljes neve, vagy None, ha ismeretlen/ketertelmu."""
    name = flag[2:].split('=', 1)[0]
    if name in PUSH_LONG_OPTIONS:
        return name
    cands = [o for o in PUSH_LONG_OPTIONS if o.startswith(name)]
    return cands[0] if len(cands) == 1 else None


# A `.git/hooks` MUTALASA: a push-kapuk fajljai (pre-push, pre-push.d/*, pre-commit.d/*). A
# dispatcher ma mar hibanak veszi a nem futtathato tagot, de a tag TORLESE/atirasa/lecserelese
# ugyanazt a kapu-kikapcsolast jelenti, ezert azokat a parancsokat tiltja a kapu, amelyek
# fajlt irnak, mozgatnak, torolnek vagy jogot valtoztatnak. Olvasas (cat, ls, grep) szabad.
HOOKS_MUTATORS = {'chmod', 'chown', 'chattr', 'mv', 'rm', 'cp', 'ln', 'install', 'truncate',
                  'tee', 'sed', 'dd', 'touch', 'rmdir', 'unlink', 'rsync', 'patch', 'perl', 'awk'}
# A kapuk fajljai, ES minden fajl, amelybe a core.hooksPath-t be lehet irni: a repo configja
# (`.git/config`, `config.worktree`) es a felhasznaloi gitconfig. A `printf ... >> .git/config`
# ugyanolyan tartos kikapcsolas, mint a `git config core.hooksPath X`, csak a parancsnev nem
# `git` (Sam, SULYOS 2).
_GITCFG = (r'(\.git/(hooks(/|$|[\s\'"])|config($|[\s\'"]|\.worktree))'
           r'|\.gitconfig($|[\s\'"])|\.config/git/config($|[\s\'"]))')
_HOOKS_PATH = re.compile(r'(^|[\s/\'"=])' + _GITCFG)
_HOOKS_REDIRECT = re.compile(r'>{1,2}\s*[^\s;|&<>]*(\.git/(hooks/|config)|\.gitconfig|\.config/git/config)')
_FIND_ACTIONS = {'-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprintf', '-fls'}


_REDIRECT_TARGET = re.compile(r'>{1,2}\s*([^\s;|&<>]+)')


def _is_gate_path(tok, cwd):
    """Mutat-e ez az argumentum a kapuk fajljaira (.git/hooks, a git config fajlok)?

    A nyers szoveg ES a munkakonyvtarhoz kepest feloldott ut is szamit: a `cd .git && ... >> config`
    es a `cd .git/hooks/pre-push.d && find . -delete` alakban az ut relativ, a szoveg onmagaban
    nem tartalmazza a `.git/...` reszt (Sam, 2. kor). Ismeretlen cwd + relativ ut: csak a nyers
    szoveg illesztese tortenik meg.
    """
    if _HOOKS_PATH.search(' ' + tok + ' '):
        return True
    if tok.startswith('-') or not tok:
        return False
    resolved = _resolve(tok, cwd)
    return bool(resolved and _HOOKS_PATH.search(' ' + resolved + ' '))


def _check_hooks_dir(base, toks, argstart, seg, cwd=None):
    for target in _REDIRECT_TARGET.findall(seg):
        if _is_gate_path(target, cwd):
            block('Atiranyitas a .git/hooks vagy egy git config fajl ala: a push/commit kapuk '
                  'fajljainak atirasa. Nem az ugynok dontese.')
    args = [t for t, _sp in toks[argstart:]]
    touches = any(_is_gate_path(t, cwd) for t in args)
    if base == 'find' and touches and any(t in _FIND_ACTIONS for t in args):
        block('find ... -delete/-exec a .git/hooks vagy a git config fajlokon: a push/commit kapuk '
              'eltavolitasa vagy atirasa. Nem az ugynok dontese.')
    if base in HOOKS_MUTATORS and touches:
        block('%s a .git/hooks alatt: a push/commit kapuk (force-guard, szemelyes-adat kapu, '
              'secret-gate) fajljainak modositasa vagy eltavolitasa. Nem az ugynok dontese.' % base)


_READ_CONFIG_FLAGS = {'--get', '--get-all', '--get-regexp', '--unset', '--unset-all', '--list', '-l'}


_CONFIG_VALUE_FLAGS = {'--file', '-f', '--blob', '--type', '-t', '--default'}
_TAMPER_KEYS = ('core.hookspath', 'include.path', 'includeif.')


def _hooks_tamper_git(toks, argstart=0):
    """core.hooksPath BARMELY git-hivasban: a pre-push/pre-commit kapuk kikapcsolasa.

    A korabbi szabaly csak a `git push` szegmensen BELUL lato `-c core.hooksPath=` alakot fogta;
    a `git config core.hooksPath X` kulon parancs TARTOSAN kikapcsolta a kapukat, utana a sima
    push mar tiszta volt (Sam, 013b1bb9). Olvasas es a beallitas TOROLESE (visszaallitas) szabad:
    `git config core.hooksPath` (csak a kulcs), `git config get ...`, `--get`, `--unset`, `--list`.
    """
    text = ' '.join(t for t, _sp in toks).lower()
    # Az `include.path` / `includeIf.*` ugyanazt tudja, mint a core.hooksPath: egy MASIK fajlbol
    # huzza be, tehat a `git config include.path /tmp/g` tartosan, kozvetve kapcsolja ki a kapukat
    # (Sam, 2. kor).
    if not any(k in text for k in _TAMPER_KEYS):
        return
    # a git sajat globalis kapcsoloi: `-c core.hooksPath=X` mindig iras (arra az egy hivasra is)
    i = argstart
    while i < len(toks):
        t = toks[i][0]
        if t == '-c' and i + 1 < len(toks) and any(k in toks[i + 1][0].lower() for k in _TAMPER_KEYS):
            block('git -c core.hooksPath=...: a pre-push/pre-commit kapukat kikapcsolo alak. '
                  'Nem az ugynok dontese.')
        if t in ('-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path'):
            i += 2
            continue
        if t.startswith('-'):
            i += 1
            continue
        break
    if i < len(toks) and toks[i][0] == 'config':
        pos, skip = [], False
        for t, _sp in toks[i + 1:]:
            if skip:
                skip = False
                continue
            if t in _CONFIG_VALUE_FLAGS:
                skip = True
                continue
            if not t.startswith('-'):
                pos.append(t)
        if (pos and pos[0] in ('get', 'list')) or len(pos) == 1:
            return                      # olvasas: csak a kulcs, vagy `get`/`list`
    if any(t in _READ_CONFIG_FLAGS for t, _sp in toks):
        return
    block('git + core.hooksPath / include.path: a pre-push/pre-commit kapukat (force-guard, '
          'szemelyes-adat kapu, secret-gate) kikapcsolo beallitas. Nem az ugynok dontese.')


# A pre-push dispatcher jelolo sora: scripts/install-secret-gate-hook.sh PUSH_MARK irja a
# <common-dir>/hooks/pre-push fajlba. Ebbol tudja a kapu, hogy a repo-ban EGYALTALAN telepitve
# vannak-e a push-kapuk, es hogy a git tenylegesen hasznalt hook-konyvtara az-e, amelyikben.
_PUSH_DISPATCHER_MARK = 'marveen-pre-push-dispatcher'


def _dispatcher_installed(hooks_dir):
    """True / False: all-e a dispatcher a <hooks_dir>/pre-push-ban; None: a fajl van, de nem olvashato."""
    try:
        with open(os.path.join(hooks_dir, 'pre-push'), 'r', errors='replace') as fh:
            return _PUSH_DISPATCHER_MARK in fh.read()
    except (FileNotFoundError, NotADirectoryError, IsADirectoryError):
        return False
    except OSError:
        return None


def _effective_hooks_path(toks, argstart, pi, cwd, cmd_idx):
    """A core.hooksPath TENYLEGES erteke ahhoz a pushhoz, amit a parancs inditana.

    A parancsszoveg-mintazas mindig egy irasmoddal le van maradva (Sam, 2. kor: alternativ
    config-fajl, include.path, cd utani relativ ut). Ez a lepes nem az IRAST nezi, hanem az
    EREDMENYT: ugyanazzal a `-C` / inline kornyezettel lekerdezi, mit latna a git.

    Nem minden hooksPath a kapuk kikapcsolasa (Szotasz, PR #1957 review): egy repo, amelyben
    a push-kapuk sosem voltak telepitve (husky `.husky/_`), vagy amelynek a hooksPath-ja a
    sajat `.git/hooks`-ara mutat, ugyanugy futtatja (vagy ugyanugy nem futtatja) a kapukat,
    mint hooksPath nelkul. Ezert ha van hooksPath, a kapu a gittol kerdezi meg, hol keresne
    TENYLEGESEN a hookokat (`rev-parse --path-format=absolute --git-path hooks`), es hol a
    kozos `.git` (`--git-common-dir`), ahova a telepito a dispatchert irja. Blokk CSAK akkor,
    ha a dispatcher a `<common>/hooks`-ban telepitve van, es a git egy MASIK konyvtarban
    keresne: akkor a telepitett kapuk nem futnanak. Egy masik konyvtarba masolt dispatcher
    nem oldja fel: a konyvtarnak kell egyeznie, nem a jelolo sornak. Ha a git valasza nem
    ertelmezheto (regi git, nem repo, hiba): blokk, mint eddig (fail-closed).

    Amit NEM lat: egy fajl, amely CSAK ugyanabban a parancsban jon letre (`printf > /tmp/g &&
    GIT_CONFIG_GLOBAL=/tmp/g git push`). Ezt a kornyezeti-valtozo szabaly fogja (a
    GIT_CONFIG_GLOBAL / _SYSTEM / XDG_CONFIG_HOME / HOME atiranyitas maga tiltott), ez a ketto egyutt zar.
    """
    env = dict(os.environ)
    if cmd_idx is not None:
        for t, _sp in toks[:cmd_idx]:
            m = re.match(r'^([A-Za-z_][A-Za-z0-9_]*)=(.*)$', t)
            if m:
                env[m.group(1)] = m.group(2)
    globalflags, i = [], argstart
    while i < pi:
        t = toks[i][0]
        if t in ('-C', '--git-dir', '--work-tree') and i + 1 < pi:
            globalflags += [t, toks[i + 1][0]]
            i += 2
            continue
        i += 1 if not t in ('-c', '--namespace', '--exec-path') else 2
    import subprocess
    try:
        r = subprocess.run(['git'] + globalflags + ['config', '--show-origin', '--get-all', 'core.hooksPath'],
                           cwd=cwd or None, env=env, capture_output=True, text=True, timeout=8)
    except (subprocess.TimeoutExpired, OSError):
        block('git push: a core.hooksPath tenyleges erteket nem sikerult lekerdezni, a kapu ezert '
              'nem tudja, futnanak-e a push-kapuk. Nem engedi at.')
        return
    if r.returncode != 0 or not r.stdout.strip():
        return                          # nincs hooksPath sehonnan: a git a <common>/hooks-ot hasznalja
    origin = r.stdout.strip().splitlines()[0].split('\t')[0][:80]
    # Van hooksPath. Hol keresne a git a hookokat, es hol a kozos .git (a telepito celja)?
    # `--path-format=absolute` kotelezo: nelkule a valasz a cwd-hez kepest relativ (merve git 2.53:
    # `../.git/hooks` egy alkonyvtarbol), es egy regi git a kapcsolot nem ismeri (rc 128 -> blokk).
    try:
        p = subprocess.run(['git'] + globalflags + ['rev-parse', '--path-format=absolute',
                                                     '--git-path', 'hooks', '--git-common-dir'],
                           cwd=cwd or None, env=env, capture_output=True, text=True, timeout=8)
    except (subprocess.TimeoutExpired, OSError):
        p = None
    lines = p.stdout.splitlines() if p is not None and p.returncode == 0 else []
    if len(lines) != 2 or not lines[0].strip() or not lines[1].strip():
        block('git push: a core.hooksPath BE VAN ALLITVA (%s), es a kapu nem tudta lekerdezni, hol '
              'keresne a git a hookokat (rev-parse --git-path hooks). Nem engedi at.' % origin)
        return
    effective = os.path.realpath(lines[0].strip())
    installed_dir = os.path.realpath(os.path.join(lines[1].strip(), 'hooks'))
    installed = _dispatcher_installed(installed_dir)
    if installed is None:
        block('git push: a core.hooksPath BE VAN ALLITVA (%s), es a telepitett pre-push (%s) nem '
              'olvashato, a kapu ezert nem tudja, futnanak-e a push-kapuk. Nem engedi at.'
              % (origin, installed_dir))
        return
    if not installed:
        return                          # ebben a repo-ban nincsenek push-kapuk: nincs mit kikapcsolni
    if effective == installed_dir:
        return                          # a hooksPath oda mutat, ahol a kapuk vannak: futnak
    block('git push: a core.hooksPath (%s) nem a push-kapuk konyvtarara mutat: a kapuk (force-guard, '
          'szemelyes-adat kapu) itt vannak telepitve: %s, a git viszont itt keresne: %s, tehat nem '
          'futnanak. Nem az ugynok dontese.' % (origin, installed_dir, effective))


def _check_git(toks, argstart, cwd=None, cmd_idx=None):
    """git push: nem tiltott onmagaban (PR #1357), de harom alakja igen.

    Amit a kapu MEGTART: a tortenet ujrairasat (--force es tarsai, '+' refspec), a
    tavoli ref torleset, es a vedett agakra (main/master) iranyulo push-t. Ezek
    kifele mutatnak es mas munkajat is elvihetik -- ezt nem egy agens donti el.
    Amit ELENGED: a sajat munkaag push-a, ami eddig is a munka resze volt, csak
    jovahagyason keresztul.
    """
    _hooks_tamper_git(toks, argstart)
    pi = _git_push_index(toks, argstart)
    if pi is None:
        return
    _effective_hooks_path(toks, argstart, pi, cwd, cmd_idx)
    args, skip = [], 0
    for tok, _sp in toks[pi + 1:]:
        if skip:
            skip -= 1
            continue
        if tok in PUSH_VALUE_FLAGS:
            skip = 1
            continue
        args.append(tok)
    flags = [a for a in args if a.startswith('-')]
    positional = [a for a in args if not a.startswith('-')]

    # A push-ellenorzo kapuk (pre-push.d: force-guard, szemelyes-adat kapu) git hookok;
    # a hookot kikapcsolo alak egy ugynok kezeben a kapu kikapcsolasa lenne. A szoveg-szintu
    # tiltas csak az ugynok sajat hivasait fogja; a hook maga (git-szint) minden egyeb alakot lat.
    # Mindketto kell. (A core.hooksPath-t a _hooks_tamper_git mar elbiralta.)
    for f in flags:
        base = f.split('=', 1)[0]
        resolved = _resolve_push_long(f) if f.startswith('--') else None
        if resolved == 'no-verify':
            block('git push %s: a pre-push kapukat (force-guard, szemelyes-adat kapu) '
                  'kihagyo kapcsolo. Nem az ugynok dontese; javitsd a talalatot.' % f[:20])
        # Egybeirt rovid kapcsolok (`-fu`, `-df`): a kapcsolo-csomag barmelyik betuje szamit.
        if (not f.startswith('--') and len(base) > 2 and not base.startswith('-o')
                and ('f' in base[1:] or 'd' in base[1:])):
            block('git push %s: egybeirt rovid kapcsolo, amelyben -f (eroltetett) vagy -d '
                  '(torles) van. Sima push szabad, eroltetett/torlo nem.' % base[:12])
        if resolved in ('force', 'force-with-lease', 'force-if-includes', 'mirror') \
                or base in PUSH_FORCE_FLAGS:
            block('git push %s: a tavoli tortenet ujrairasa mas munkajat is elviheti. '
                  'Sima push szabad, eroltetett nem.' % base)
        if resolved in ('delete', 'prune') or base in PUSH_DELETE_FLAGS:
            block('git push %s: tavoli ag torlese. A torles nem az agens dontese.' % base)
        if resolved == 'all' or base == '--all':
            block('git push --all: minden agat kitolja, a vedetteket is. '
                  'Nevezd meg, melyik agra pusholsz.')

    refspecs = positional[1:]          # az elso pozicionalis a remote (vagy URL)
    if not refspecs:
        block('git push cel-ag nelkul: a kapu nem tudja eldonteni, melyik agra menne '
              '(az upstream nem latszik a parancsbol). Nevezd meg: '
              'git push <remote> HEAD:<ag>.')
    for spec in refspecs:
        # Az ures forras-refspec (`:ag`) ugyanaz a muvelet, mint a --delete: torli a
        # tavoli agat. 2026-09-24-en merve, a szabaly atvitelekor: a kapcsolos alakot
        # tiltotta, a ketpontosat atengedte. Ugyanaz a dontes, ugyanaz a verdikt.
        if spec.startswith(':') or spec.startswith('+:'):
            block('git push %s: ures forras-refspec, azaz tavoli ag torlese. '
                  'A torles nem az agens dontese.' % spec[:40])
        if spec.startswith('+'):
            block('git push +%s: a "+" eloterjesztes eroltetett push. '
                  'Eroltetett push nem az agens dontese.' % spec[1:][:40])
        dest = spec.split(':', 1)[1] if ':' in spec else spec
        if dest.rsplit('/', 1)[-1] in PROTECTED_BRANCHES and not dest.startswith('refs/tags/'):
            block('git push a(z) "%s" agra: vedett ag, ide review-n keresztul megy '
                  'valami. Pusholj sajat munkaagra.' % dest)


# A lathatosag-valtas (privat -> publikus) a repo TELJES tortenetet kiteszi, nem egy
# push-nyi valtoztatast. A push-kapu (szemelyes-adat) csak azt latja, ami egy pushban
# megy ki; a valtas utan mar az egesz regi tortenet nyilvanos. Ezert a valtas maga
# nem az ugynok dontese (013b1bb9, the owner's decision 4181). A "privatra" valtas biztonsagos irany,
# az atmegy. A PUBLIKUS letrehozas ugyanez: uj, mar nyilvanos repo.
GH_PUBLIC_VALUES = {'public', 'internal'}
# Kapcsolok, amelyek erteke KULON szoban all: kulonben az ertek (PATCH, a mezo) pozicionalis
# szonak latszana, es a `gh api <ut>` utat eltolna.
GH_VALUE_FLAGS = {'-R', '--repo', '--hostname', '-X', '--method', '-f', '-F', '--field',
                  '--raw-field', '-H', '--header', '--input', '--jq', '-q', '--template',
                  '-t', '--cache'}
GH_FIELD_FLAGS = {'-f', '-F', '--field', '--raw-field'}
_VIS_FIELD = re.compile(r'(^|[&\s])(private\s*=\s*false|visibility\s*=\s*(public|internal))\b', re.I)


def _flag_value(args, name):
    """A kapcsolo erteke (`--x v` vagy `--x=v`), vagy None, ha a kapcsolo nincs jelen."""
    for k, a in enumerate(args):
        if a == name:
            return args[k + 1] if k + 1 < len(args) else ''
        if a.startswith(name + '='):
            return a.split('=', 1)[1]
    return None


def _check_gh(toks, argstart):
    raw = [t for t, _sp in toks[argstart:]]
    # Az egybeirt rovid kapcsolo (`-XPATCH`, `-Fprivate=false`, `-X=PATCH`) ugyanaz, mint a
    # kulon szavas: a pflag igy is elfogadja (tipp, gh-val nem futtattam), a kapu pedig ne.
    args = []
    for a in raw:
        m = re.match(r'^(-[XfFHqt])=?(.+)$', a)
        if m and not a.startswith('--'):
            args.extend([m.group(1), m.group(2)])
        else:
            args.append(a)
    words, skip = [], False
    for a in args:
        if skip:
            skip = False
            continue
        if a in GH_VALUE_FLAGS:
            skip = True
            continue
        if a.startswith('-'):
            continue
        words.append(a)

    if words[:2] == ['repo', 'edit']:
        vis = _flag_value(args, '--visibility')
        if vis is not None:
            v = vis.strip().lower()
            if v in GH_PUBLIC_VALUES or not v or any(c in v for c in RM_UNRESOLVABLE):
                block('gh repo edit --visibility %s: a lathatosag-valtas a repo teljes '
                      'tortenetet kiteszi. Nem az ugynok dontese.' % (vis[:20] or '(ures)'))
        return
    if words[:2] == ['repo', 'create']:
        if '--public' in args or '--internal' in args:
            block('gh repo create --public/--internal: uj, azonnal nyilvanos repo. '
                  'Nem az ugynok dontese; privatkent szabad.')
        return
    if words[:1] == ['api'] and len(words) >= 2:
        path = words[1].lstrip('/')
        method = _flag_value(args, '-X')
        if method is None:
            method = _flag_value(args, '--method')
        fields = [args[k + 1] for k, a in enumerate(args[:-1]) if a in GH_FIELD_FLAGS]
        fields += [a.split('=', 1)[1] for a in args
                   if a.startswith(('--field=', '--raw-field='))]
        has_input = _flag_value(args, '--input') is not None
        if method is None:
            method = 'POST' if (fields or has_input) else 'GET'
        if method.upper() == 'GET':
            return
        if re.match(r'^repos/[^/]+/[^/]+/?$', path):
            if has_input:
                block('gh api %s %s --input: a torzset a kapu nem latja, es ez a vegpont '
                      'a repo lathatosagat is allitja. Mezokkel (-f) add meg.' % (method, path[:40]))
            for f in fields:
                if _VIS_FIELD.search(f):
                    block('gh api %s %s: lathatosag-valtas (publikus/internal). '
                          'Nem az ugynok dontese.' % (method, path[:40]))


# --- Az ERTELMEZO-PAYLOAD belseje (efccadab) ---------------------------------
# Istvan jovahagyta 2026-09-21 04:01, a lean-chief eloterjesztesere. A kapu eddig a
# PARANCSNEVET es az UTVONAL-MINTAT nezte; ha ugyanaz a torles egy `python3 -c`
# egysoron vagy egy `python3 - <<PY` torzsben allt, a kapu nem latott bele. A modul
# fejlece ezt 2026-09-20 ota ISMERT es NYITOTT resként nevezi meg -- ez a szakasz
# zarja be.
#
# A SCOPE-OT A LEAN CHIEF SZABTA MEG, es szandekosan szuk: "ne vezess be uj
# tiltasokat azon tul, amit a kapu ma is tilt. A cel ugyanaz a szabalykeszlet, csak
# az interpreter-burok mogott is." Ezert a tabla minden sora egy MA IS TILTOTT
# parancs megfeleloje, es a sor ki is mondja, MELYIKE:
#     os.remove / shutil.rmtree / fs.unlinkSync / File.delete ...  ->  rm
#     os.rename / shutil.move  / fs.renameSync  / FileUtils.mv ...  ->  mv
# Ami ma NEM tiltott, az itt sem lesz az. Kifejezetten KIMARAD, noha a 2026-09-20-as
# probaban atment es kezenfekvo volna felvenni:
#     open(f,'w')      csonkitas -- a `: > fajl` alak ma is atmegy, tehat nem szabaly
#     sqlite3 DELETE   DB-tartalom -- a kapu sosem nezett SQL-t
#     urllib POST      kifele iranyulo forgalom -- az az egress-deny dolga, mas kapu
#     .ssh ut darabolt osszefuzessel -- obfuszkacio, kulon dontes kell hozza
# Ez nem feledekenyseg: mindegyik UJ tiltas volna, es a kartya kifejezetten tiltja.
#
# A shell-kihivast (os.system, subprocess, child_process, Ruby backtick...) NEM kulon
# szabalylistaval kezeljuk, hanem VISSZAVEZETJUK a check_bash-re. Igy a burkon beluli
# parancsra pontosan ugyanaz a szabalykeszlet all, es nem keletkezik egy masodik,
# lassan elkulonbozo lista. Ez a kartya kovetelmenyenek szo szerinti alakja.
_PAYLOAD_RULES = (
    # (minta, a ma is tiltott parancs, amelynek ez a megfeleloje)
    (r'\bos\.(remove|unlink|rmdir|removedirs)\s*\(',            'rm'),
    (r'\bshutil\.rmtree\s*\(',                                  'rm'),
    (r'\bos\.(rename|renames|replace)\s*\(',                    'mv'),
    (r'\bshutil\.(move|copyfile)\s*\(',                         'mv'),
    (r'\.unlink\s*\(',                                          'rm'),   # pathlib.Path
    (r'\bPath\([^)]*\)\.(rmdir|rename|replace)\s*\(',           'mv'),
    # Node. A `Sync` vegu nevek maguktol is egyertelmuek, ezert NEM kerul ele
    # pont-tilto elonezet: a leggyakoribb alak `require('fs').rmSync(...)`, ahol a
    # nevet epp egy pont elozi meg. Merve: pont-tiltassal mind a harom node-alak
    # atment a kapun. A pont NELKULI nevek (`rm`, `unlink`, `rename`) tul altalanosak,
    # azok tovabbra is megnevezett fs-objektumot vagy require-t kernek.
    (r'(?<![\w$])(?:rmSync|unlinkSync|rmdirSync)\s*\(',          'rm'),
    (r'(?<![\w$])renameSync\s*\(',                               'mv'),
    (r'\b(?:fs|fsp|fsPromises)\.(?:promises\.)?(?:rm|unlink|rmdir)\s*\(', 'rm'),
    (r'\b(?:fs|fsp|fsPromises)\.(?:promises\.)?rename\s*\(',    'mv'),
    (r'require\(\s*[\'"]fs(?:/promises)?[\'"]\s*\)\s*\.\s*(?:rm|unlink|rmdir)\s*\(', 'rm'),
    (r'require\(\s*[\'"]fs(?:/promises)?[\'"]\s*\)\s*\.\s*rename\s*\(', 'mv'),
    (r'\bFile(?:Utils)?\.(delete|unlink|rm|rm_r|rm_rf|remove_entry|remove_entry_secure)\b', 'rm'),
    (r'\bDir\.(delete|rmdir|unlink)\b',                         'rm'),
    (r'\bFile(?:Utils)?\.(rename|mv|move)\b',                   'mv'),
    (r'\b(rmtree|remove_tree)\s*\(',                            'rm'),   # Perl File::Path
    # Perl builtin, zarojellel vagy anelkul (unlink "x", unlink $f, unlink @l, unlink <*.t>,
    # unlink glob ...): DESTRUNLINK1130, a zarojel nelkuli alak atment.
    (r'(?<![\w.])unlink(?:\s*[(\'"$@<]|\s+glob\b)',             'rm'),
    # ... and without a visible argument or with a list form (Samu, #3259): `unlink qw(...)`, `unlink for @ARGV`,
    # `unlink map {...} @ARGV`, `unlink shift`, a bare `unlink` ($_) at the end of a statement.
    (r'(?<![\w.])unlink(?:\s+(?:qw|for|foreach|map|grep|shift|pop|sort|reverse|keys|values)\b|\s*(?:[;}),\x27\x22]|$))', 'rm'),
    (r'(?<![\w.])rename\s*\(',                                  'mv'),   # Perl builtin
)
_PAYLOAD_RE = tuple((re.compile(p), c) for p, c in _PAYLOAD_RULES)

# Ahonnan a payload SHELLT hiv. A zarojeles argumentumbol kiszedjuk a
# karakterlanc-literalokat, szokozzel osszefuzzuk, es visszaadjuk a check_bash-nek.
# A lista-alak (`subprocess.run(['rm','-rf',p])`) igy "rm -rf" lesz -- a parancsnev
# az ELSO szo marad, tehat a meglevo felismeres valtozatlanul all ra.
_SHELLOUT_RE = re.compile(
    # Ket elonezet-osztaly, szandekosan kulon. A megkulonboztetheto nevek (`execSync`,
    # `spawnSync`, `execFileSync`) elott allhat pont -- `require('child_process').execSync`
    # a leggyakoribb node-alak, es a pont-tilto elonezet EPP ezt engedte at (merve).
    # A puszta `system`, `exec`, `qx` viszont tul altalanos: azok elott a pont-tiltas marad,
    # kulonben minden `foo.exec(` talalat lenne.
    r'(?:(?<![\w$])(?:execSync|spawnSync|execFileSync)|'
    r'require\(\s*[\'"]child_process[\'"]\s*\)\s*\.\s*'
    r'(?:exec|execFile|spawn|execSync|execFileSync|spawnSync)|'
    r'(?<![\w.])(?:os\.system|os\.popen|os\.exec[lv]?[pe]*|subprocess\.(?:run|call|'
    r'check_call|check_output|Popen|getoutput)|child_process\.(?:exec|execSync|'
    r'execFile|execFileSync|spawn|spawnSync)|IO\.popen|'
    r'Open3\.(?:capture2|capture3|popen3)|system|exec|qx))\s*\(')
_STR_LIT_RE = re.compile(r"(['\"])((?:\\.|(?!\1).)*)\1")


def _balanced_arg(text, open_idx):
    """A nyito zarojeltol a hozza tartozo zarojelig terjedo szoveg. Ha nincs parja
    (csonka payload), a szoveg vegeig -- egy le nem zart hivast nem engedunk at
    csak azert, mert elgepeltek."""
    depth, i = 0, open_idx
    while i < len(text):
        if text[i] == '(':
            depth += 1
        elif text[i] == ')':
            depth -= 1
            if depth == 0:
                return text[open_idx + 1:i]
        i += 1
    return text[open_idx + 1:]


def interpreter_payloads(cmd):
    """Minden szovegdarab, amit egy ERTELMEZO fog vegrehajtani.

    Harom forras, mind a harom a kartyan nevesitve:
      1. `-c` / `-e` / `-E` / `-p` utani idezett szkript,
      2. az ertelmezonek adott heredoc TORZSE (`python3 - <<PY`), amit a
         _heredoc_body_ranges mar ma is megkulonboztet az adat-heredoctol,
      3. a `-` STDIN-alak csovon at (`echo "..." | python3 -`): ilyenkor az ELOZO
         csoszakasz idezett szovegei a kod. A prozaszures kulonben pont ezeket
         mosna ki, mert szokozt tartalmaznak.
    A kommentsorok es az ADAT-heredocok itt is ki vannak fehérítve, mielott
    barmit kinyernenk: egy kikommentezett sor a payloadon belul sem fut le.
    """
    data, code = _heredoc_body_ranges(cmd)
    text = _blank_ranges(cmd, data)
    text = _blank_ranges(text, _comment_ranges(text))
    out = [text[a:b] for a, b in code]
    out += [text[a:b] for a, b in _script_arg_ranges(text)]
    out += [text[a:b] for a, b in _stdin_pipe_ranges(text)]
    return [p for p in out if p.strip()]


def _stdin_pipe_ranges(text):
    """`echo "<kod>" | python3 -` -- az ertelmezo a STDIN-rol olvas.

    Csak akkor ad vissza tartomanyt, ha a cso EGYIK szakaszanak parancsa ertelmezo
    ES a szakaszban ott all a puszta `-`. Enelkul minden idezett szoveget kodnak
    kellene tekinteni, ami a prozaszures ellentetje volna.
    """
    state = _quote_map(text)
    bars = [i for i in range(len(text)) if not state[i] and text[i] == '|'
            and not text.startswith('||', i) and not (i and text[i - 1] == '|')]
    if not bars:
        return []
    bounds = [0] + [b + 1 for b in bars] + [len(text)]
    parts = [(bounds[k], bounds[k + 1] - (1 if k + 1 <= len(bars) else 0))
             for k in range(len(bounds) - 1)]
    out = []
    for k, (a, b) in enumerate(parts):
        toks = [t for t, _sp in _tokens(text[a:b])]
        if not toks or k == 0:
            continue
        if os.path.basename(toks[0]) in INTERPRETERS and '-' in toks[1:]:
            pa, pb = parts[k - 1]
            prev_state = _quote_map(text[pa:pb])
            i = 0
            while i < pb - pa:
                if prev_state[i]:
                    j = i
                    while j < pb - pa and prev_state[j] == prev_state[i]:
                        j += 1
                    out.append((pa + i, pa + j))
                    i = j
                else:
                    i += 1
    return out


def check_payload(payload, _depth=0, cwd=None):
    """A ma is tiltott muveletek az ertelmezo-burkon BELUL."""
    for rx, equivalent in _PAYLOAD_RE:
        m = rx.search(payload)
        if m:
            block('Ertelmezo-payloadban allo, visszafordithatatlan muvelet: "%s" -- ez a '
                  '"%s" megfeleloje, amit a kapu a shellben is tilt. A burok nem valtoztat '
                  'a dontesen.\n(a payload reszlete: %s)'
                  % (m.group(0).strip(), equivalent, payload[:160]))
    for m in _SHELLOUT_RE.finditer(payload):
        arg = _balanced_arg(payload, payload.index('(', m.end() - 1))
        words = [g2 for _g1, g2 in _STR_LIT_RE.findall(arg)]
        if not words:
            continue
        inner = ' '.join(words).strip()
        if not inner or _depth >= _MAX_NEST:
            continue
        # Ugyanaz a szabalykeszlet, nem egy masodik lista: a kihivott parancs
        # visszamegy a check_bash-be.
        check_bash(inner, _depth + 1, cwd)


# DESTRUNLINK1130 (Samu, #3259 review): the start paths of a find stand AFTER its global options. GNU: -H -L -P,
# -D <debugopts>, -O<level>; BSD: -E -X -d -s -x (combinable), and -f <path>, which names a start path itself.
# "--" ends the options. Without skipping them, `find -L /tmp -delete` was read as a find of the cwd.
_FIND_GLOBAL_FLAGS_RE = re.compile(r'^-[HLPEXdsx]+$')


def _find_start_paths(toks, argstart):
    """The start paths of a find whose arguments begin at argstart (empty: none given, the cwd)."""
    i, starts = argstart, []
    while i < len(toks):
        t = toks[i][0]
        if t == '--':
            i += 1
            break
        if t == '-f' and i + 1 < len(toks):
            starts.append(toks[i + 1])
            i += 2
            continue
        if t == '-D':
            i += 2
            continue
        if re.match(r'^-O\d*$', t) or _FIND_GLOBAL_FLAGS_RE.match(t):
            i += 1
            continue
        break
    while i < len(toks) and not toks[i][0].startswith(('-', '(', '!')):
        starts.append(toks[i])
        i += 1
    return starts


# The segmenter splits a command at a substitution, so `find $(echo /tmp) -delete` reaches the rule as a find with no
# start and a -delete in another segment. A find whose span holds a substitution and a -delete is not decidable here.
# A "find" right after a quote is text (a label, a test string), not a command: a quoted shell script is checked on
# its own (the -c payload), where its find stands at the start.
_FIND_DELETE_SUBST_RE = re.compile(r'(?<![\w/.\-"\x27])find\b[^;&|\n]*(?:\$\(|`)[^;&|\n]*-delete\b|'
                                   r'(?<![\w/.\-"\x27])find\b[^;&|\n]*-delete\b[^;&|\n]*(?:\$\(|`)')


def check_bash(cmd, _depth=0, cwd=None):
    text = scannable(cmd)
    if _FIND_DELETE_SUBST_RE.search(text):
        block('find -delete egy parancs-helyettesitessel ($(...) vagy backtick) a soraban: a kiindulo utat a kapu '
              'nem tudja eldonteni, ezert nem engedi at.')
    # A munkakonyvtar szegmensrol szegmensre valtozhat (`cd X && rm y`), ezert
    # vegigvisszuk. Ismeretlen (None) cwd eseten a relativ utak nem eldonthetok, es a
    # nem eldonthetot a kapu nem engedi at.
    if cwd is not None:
        cwd = os.path.normpath(os.path.expanduser(cwd))
    entry_cwd, saw_cd = cwd, False
    for seg in segments(text):
        toks = _bare_tokens(seg)
        idx, wrap_scripts = _wrapper_walk(toks)

        # A vizsgalando parancsnevek: a szegmens sajat parancsa, plusz a find -exec
        # utan allo parancs (az nem a szegmens elejen all, ezert kulon). Az argumentumok
        # kezdoindexe is kell, mert a feltetelesen engedett parancsok (rm, git) esetén
        # nem a nev, hanem az ARGUMENTUMOK dontik el a verdiktet.
        names = []
        # Az idezojelen belul SZOKOZT tartalmazo szo nem parancsnev, hanem karakterlanc
        # (teszteset-lista, uzenet-szoveg, regex-minta) -- lasd ba856d56.
        if idx is not None and not toks[idx][1]:
            names.append((toks[idx][0], idx + 1))
        for j, (t, _sp) in enumerate(toks):
            if t in _FIND_EXEC and j + 1 < len(toks) and not toks[j + 1][1]:
                names.append((toks[j + 1][0], j + 2))

        # A git config HELYET (vagy tartalmat) atiranyito kornyezeti valtozok: az atiranyitott fajl
        # barmit mondhat, es a tenyleges-ertek lekerdezes nem latja azt a fajlt, amelyet ugyanez a
        # parancs hoz letre. Sima munkafolyamathoz nem kellenek, ezert maguk tiltottak (Sam, 2. kor).
        if re.search(r'(^|[\s;&|(])(export\s+)?(GIT_CONFIG_(GLOBAL|SYSTEM|NOSYSTEM|COUNT|PARAMETERS'
                     r'|KEY_\d+|VALUE_\d+)|GIT_CONFIG|XDG_CONFIG_HOME)=', seg):
            block('GIT_CONFIG_* / XDG_CONFIG_HOME kornyezeti valtozo: a git config forrasat atiranyito '
                  'alak, a pre-push/pre-commit kapukat kikapcsolhatja. Nem az ugynok dontese.')
        if idx is not None and os.path.basename(toks[idx][0]) == 'git' and any(
                re.match(r'^HOME=', t) for t, _sp in toks[:idx]):
            block('HOME= atiranyitas a git elott: a felhasznaloi gitconfig helyet cserelne le. '
                  'Nem az ugynok dontese.')

        for name, argstart in names:
            base = os.path.basename(name)
            if base in MULTICALL_CMDS and argstart < len(toks) and not toks[argstart][1]:
                base, argstart = os.path.basename(toks[argstart][0]), argstart + 1
            if base == 'find' and any(t == '-delete' for t, _sp in toks[argstart:]):
                # DESTRUNLINK1130: a `find -delete` a kiindulo utak alatt torol, tehat azokra
                # all az rm szabalya. A kiindulo utak a kifejezes elso eleme elott allnak;
                # ha nincs ilyen, a find a cwd-bol indul.
                starts = _find_start_paths(toks, argstart) or [('.', False)]
                ok, why = _rm_allowed(starts, 0, cwd)
                if not ok:
                    block('find -delete, amit a kapu nem engedhet at: %s.\n(a teljes szegmens: %s)'
                          % (why, seg[:160]))
            _check_hooks_dir(base, toks, argstart, seg, cwd)
            if base == 'git':
                _check_git(toks, argstart, cwd, idx)
                continue
            if base == 'gh':
                _check_gh(toks, argstart)
                continue
            if base in RM_LIKE_CMDS:
                ok, why = _rm_allowed(toks, argstart, cwd)
                if not ok:
                    if _live_install(PROJECT_ROOT) and why.startswith('ez ELES'):
                        extra = ('Ez ELES telepites gyokere (%s): itt a torles nem a '
                                 'munkakonyvtar-szabaly ala esik.' % PROJECT_ROOT)
                    elif _live_install(PROJECT_ROOT):
                        extra = ('Raadasul ez ELES telepites gyokere (%s): itt a '
                                 'munkakonyvtar ALATTI torles sem engedett.' % PROJECT_ROOT)
                    else:
                        extra = ('A munkakonyvtar (%s) ALATTI torles alapbol szabad; ezen '
                                 'kivul, illetve a vedett utvonalakon (%s) nem.'
                                 % (PROJECT_ROOT,
                                    ', '.join('/'.join(p) for p in RM_PROTECTED)))
                    block('Torles, amit a kapu nem engedhet at: %s.\n%s\n'
                          '(a teljes szegmens: %s)' % (why, extra, seg[:160]))
                continue
            if base in BANNED_CMDS:
                block('A tiltott parancs: "%s" (a teljes szegmens: %s)' % (base, seg[:160]))

        # A `cd` a KOVETKEZO szegmensek munkakonyvtarat allitja. Nem eldontheto cel
        # eseten a cwd ismeretlenne valik, ami a kesobbi relativ torleseket blokkolja.
        if idx is not None and not toks[idx][1] and os.path.basename(toks[idx][0]) == 'cd':
            cwd = _cd_target(toks, idx + 1, cwd)
            saw_cd = True

        for sub in wrap_scripts + _sub_scripts(toks, idx):
            if not sub or sub == cmd:
                continue
            if _depth >= _MAX_NEST:
                block('Tul melyen agyazott parancs (%d szint): a kapu nem tudja '
                      'vegigkovetni, ezert nem engedi at.' % _depth)
            check_bash(sub, _depth + 1, cwd)

    # Az ertelmezo-burkon beluli payload (efccadab). A szegmens-ciklus UTAN fut,
    # mert nem a parancsnevrol szol: a burok parancsneve legitim (python3), a
    # payload tartalma nem. A payload a TELJES parancsbol jon, nem egy szegmensbol,
    # ezert ha barhol allt benne `cd`, a munkakonyvtar nem eldontheto -- None.
    for payload in interpreter_payloads(cmd):
        check_payload(payload, _depth, None if saw_cd else entry_cwd)

    # A mutalo parancs csovezetekbol kapja a listat: a hook-ut nem az o argumentuma.
    if _HOOKS_PATH.search(' ' + text + ' ') and re.search(r'\b(xargs|parallel)\b', text):
        block('xargs/parallel egy .git/hooks vagy git config utat tartalmazo parancsban: a push/commit '
              'kapuk eltavolitasa vagy atirasa lehet. Nem az ugynok dontese.')

    # Hitelesito fajlok kiolvasasa barmilyen parancson keresztul.
    m = PROTECTED_RE.search(text)
    if m:
        block('Hitelesito adatokat tartalmazo konyvtar: .%s' % m.group(1))
    if ENV_RE.search(text):
        block('.env fajl: hitelesito adatokat tartalmaz.')


def check_read(path):
    m = PROTECTED_RE.search(path if path.endswith('/') else path + '/')
    if m:
        block('Hitelesito adatokat tartalmazo konyvtar: .%s' % m.group(1))
    if os.path.basename(path) == '.env':
        block('.env fajl: hitelesito adatokat tartalmaz.')


def main():
    raw = sys.stdin.read()
    try:
        ev = json.loads(raw)
    except Exception:
        # A tobbi governance-kapu is fail-closed ebben a repoban: ha a kapu nem tudja
        # elolvasni, mit engedelyezne, akkor nem engedelyez.
        sys.stderr.write('DESTRUKTIV-KAPU: a bemenet nem olvashato, ezert BLOKKOL.\n')
        sys.exit(2)
    tool = ev.get('tool_name') or ''
    inp = ev.get('tool_input') or {}
    # FAIL-CLOSED a kapu SAJAT hibajara is. A block() SystemExit-tel lep ki, azt a
    # BaseException-kent az "except Exception" nem fogja meg, tehat a valodi blokkolas
    # atmegy. Minden mas kivetel (rekurzio, regex, elgepeles egy kesobbi javitasban)
    # eddig NEM 2-es kilepessel vegzodott volna, vagyis a muvelet ATMENT volna: egy
    # elhasalt kapu csendben engedelyezove valik. Ez az egyetlen hibamod, amit egy
    # kapunal nem szabad megengedni.
    try:
        if tool == 'Bash':
            # A PreToolUse esemeny cwd-je a relativ utak feloldasahoz kell. Ha
            # hianyzik vagy nem a telepites alatt van, NEM helyettesitjuk a gyokerrel:
            # akkor a relativ torlesek egyszeruen nem eldonthetok, es blokkolodnak.
            ev_cwd = ev.get('cwd')
            if not (isinstance(ev_cwd, str) and ev_cwd.strip()):
                ev_cwd = None
            check_bash(str(inp.get('command') or ''), cwd=ev_cwd)
        elif tool in ('Read', 'Edit', 'Write', 'NotebookEdit'):
            check_read(str(inp.get('file_path') or ''))
    except Exception as exc:
        sys.stderr.write('DESTRUKTIV-KAPU: a kapu maga hibara futott (%s: %s), ezert '
                         'BLOKKOL. Ez a kapu hibaja, nem a tied -- szolj a leandev-nek.\n'
                         % (type(exc).__name__, exc))
        sys.exit(2)
    sys.exit(0)


if __name__ == '__main__':
    # HOOKVERDICT1202: the main branch ran. The launcher lets an exit 0 through only with this mark. The own (protected)
    # hooks dir goes to the END of sys.path, so it shadows nothing the gate imports.
    # A missing helper leaves no mark (the launcher then denies); it never breaks the gate itself.
    import os, sys
    sys.path.append(os.path.dirname(os.path.realpath(__file__)))
    try:
        import gate_verdict
        gate_verdict.mark_entered()
    except Exception:
        pass
    main()
