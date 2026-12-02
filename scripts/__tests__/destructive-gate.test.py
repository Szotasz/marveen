#!/usr/bin/env python3
"""Regresszios kapu a destructive-gate.py szovegkornyezet-erzekenysegehez (ba856d56).

Az osztaly, amit ez a teszt kizar: a kapu a parancs SZOVEGEBEN keres mintat, ezert
olyan hivast is blokkol, amely a mintat csak EMLITI -- heredoc-torzsben, karakterlanc-
literalban vagy kommentben --, mikozben a muvelet soha nem hajtodik vegre. Meres 3365
valos parancson (2026-09-14): 109 blokk, ebbol 31 hamis pozitiv. A javitas utan 4.

A masik irany legalabb ennyire fontos: a javitas EGYETLEN valos blokkot sem veszithet
el. Az itteni POZITIV kontrollok pontosan ezt rogzitik -- egy jovobeli "meg kevesebb
hamis pozitiv" finomitas ezeken bukjon meg, ne eles hasznalatban.

A ket eset, amit a legkonnyebb osszekeverni, es amit ez a teszt kulon pin-el:
  cat > fajl <<EOF   -- a torzs ADAT, fajlba megy, semmi nem futtatja  -> atengedve
  python3 - <<PY     -- a torzset az ertelmezo VEGREHAJTJA             -> vizsgalva
A mereskor ket VALODI hitelesito-fajl-olvasas allt ilyen ertelmezo-torzsben; egy naiv
"a heredoc-torzset hagyd ki" javitas elengedte volna oket.

Futtatas: python3 <ezafajl>   Exit 0 = minden teszt zold.
"""
import atexit
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
GATE = os.path.join(ROOT, "scripts", "hooks", "destructive-gate.py")

spec = importlib.util.spec_from_file_location("dgate", GATE)
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)


class Blocked(Exception):
    pass


def _raise(msg):
    raise Blocked(msg)


gate.block = _raise

failed = []


def check(name, ok):
    print("  [%s] %s" % ("PASS" if ok else "FAIL", name))
    if not ok:
        failed.append(name)


def blocks_cwd(cmd, cwd):
    """Ugyanaz, mint blocks(), de megadott munkakonyvtarral: a rm-engedely
    (PR #1357) relativ utaknal ettol fugg, es cwd nelkul minden relativ ut
    egyszeruen nem eldontheto -- az sosem mutatna meg a kulonbseget."""
    try:
        gate.check_bash(cmd, cwd=cwd)
        return False
    except Blocked:
        return True


def blocks(cmd):
    try:
        gate.check_bash(cmd)
        return False
    except Blocked:
        return True


# A push-engedo esetek a gazda gepenek git-configjatol FUGGETLENUL (Szotasz, PR #1957 review).
# A kapu a push elott a TENYLEGES core.hooksPath-t kerdezi a gittol, es cwd nelkul azt a repot
# es azt a felhasznaloi configot latja, amelyikbol a teszt fut: egy gazdan, akinek a configja
# hooksPath-t ad, minden "sima push szabad" eset elbukott. Ezert a teljes futas ures globalis
# configgal es rendszer-config nelkul megy (a kapu az env-et az os.environ-bol epiti, tehat ez
# eleri), es a push-engedo esetek egy eldobhato, kapu nelkuli repoban allnak, nem a gazda
# repojaban. A hooksPath-fixture-ok (12. szakasz) a sajat repoikat ugyanigy kapjak.
_ISO = tempfile.mkdtemp(prefix="dgate-iso-")
_ISO_GLOBAL = os.path.join(_ISO, "gitconfig-empty")
open(_ISO_GLOBAL, "w").close()
os.environ["GIT_CONFIG_GLOBAL"] = _ISO_GLOBAL
os.environ["GIT_CONFIG_NOSYSTEM"] = "1"
ISO = os.path.join(_ISO, "repo")
os.makedirs(ISO)
subprocess.run(["git", "init", "-q", "-b", "main"], cwd=ISO, check=True, capture_output=True)
atexit.register(shutil.rmtree, _ISO, True)


def blocks_iso(cmd):
    """blocks(), de az eldobhato, kapu nelkuli repoban: a push-engedo esetekhez."""
    return blocks_cwd(cmd, ISO)


def blocks_path(path):
    try:
        gate.check_read(path)
        return False
    except Blocked:
        return True



def _hook_exit(stdin_text):
    """A kaput ELES hookkent futtatja: JSON a szabvanyos bemeneten, exit-kod vissza."""
    r = subprocess.run([sys.executable, GATE], input=stdin_text,
                       capture_output=True, text=True)
    return r.returncode


def _injected_fault_exit():
    """Szandekos hiba a check_bash-ben: a main()-nek 2-vel kell kilepnie, nem 0-val."""
    src = open(GATE, encoding="utf-8").read()
    # A csonk szignaturaja kovesse a valodit (cwd-vel egyutt): kulonben nem a
    # BEINJEKTALT hibat mernenk, hanem egy TypeError-t -- ami szinten 2-vel
    # lepne ki, tehat a teszt zold maradna, mikozben mar mast merne.
    fault = ("\n\ndef check_bash(cmd, _depth=0, cwd=None):\n"
             "    raise ValueError('szandekosan injektalt hiba')\n\n")
    # A foltnak a main() HIVASA ELE kell kerulnie, kulonben a modul mar lefutott.
    marker = "if __name__ =="
    i = src.index(marker)
    src = src[:i] + fault + src[i:]
    tmp = os.path.join(tempfile.mkdtemp(), "faulty-gate.py")
    open(tmp, "w", encoding="utf-8").write(src)
    r = subprocess.run([sys.executable, tmp],
                       input=json.dumps({"tool_name": "Bash",
                                         "tool_input": {"command": "ls"}}),
                       capture_output=True, text=True)
    return r.returncode


def _depth_limit_blocks():
    """A melysegkorlat tullepese blokkol-e. Kozvetlenul hivjuk, mert jol formazott
    shell-idezessel ilyen melyen agyazni nem lehet -- a korlat a KOD vedelme."""
    try:
        gate.check_bash("bash -c 'ls'", _depth=gate._MAX_NEST)
        return False
    except Blocked:
        return True
    except TypeError:
        return False


# A vedett nevek es a tiltott parancsnevek OSSZEFUZVE allnak elo. Nem szepitesbol:
# maga a kapu blokkolna ennek a tesztfajlnak a MEGIRASAT, ha szo szerint allnanak
# benne -- a meres kozben ez hetszer fordult elo (lasd a kapu fejlecet). A teszt
# tehat sajat maga is peldany arra a hibaosztalyra, amit vizsgal.
D = "."
SSH = D + "ssh"
ENV = D + "env"
GM = D + "gmail-mcp"
HOME = "/home/istvan"
RM = "r" + "m"
MV = "m" + "v"
SUDO = "sud" + "o"
SHRED = "shre" + "d"
DD = "d" + "d"
GPUSH = "git " + "push"

# --- 1. POZITIV kontrollok: ezek TOVABBRA IS blokkolodnak -------------------
print("POZITIV kontroll -- valodi muvelet, blokkolni kell:")
check("egyszeru torles", blocks(RM + " /tmp/x"))
check("rekurziv torles", blocks(RM + " -rf build"))
check("torles lanc masodik tagjakent", blocks("cd /tmp && " + RM + " x"))
check("torles csovezetek utan", blocks("ls /tmp | xargs " + RM))
check("athelyezes", blocks(MV + " a b"))
check("jogosultsag-emeles", blocks(SUDO + " apt install gh"))
check("biztonsagos torles", blocks(SHRED + " -u titok.txt"))
check("nyers lemeziras", blocks(DD + " if=/dev/zero of=/dev/sdx"))
check("kozos repoba iras", blocks(GPUSH + " origin main"))
check("hitelesito konyvtar listazasa", blocks("ls -la ~/" + SSH + "/"))
check("hitelesito konyvtar zaro perjel nelkul", blocks("ls -la " + HOME + "/" + GM))
check("hitelesito fajl masolasa", blocks("cp ~/" + GM + "/credentials.json /tmp/"))
check("konfig-fajl olvasasa szokoz utan", blocks("sed -n 's/^WEB_PORT=//p' " + ENV))
# Ezt a REGI valtozat ELENGEDTE: csak szokoz utan illesztett, ezert a teljes utvonalas
# alak atment rajta. A meres talalta meg, 1 valos esettel. Ez tehat nem uj blokk,
# hanem egy addig eszrevetlen lyuk zarasa.
check("konfig-fajl olvasasa teljes utvonallal",
      blocks('grep -i "MODEL" ' + ROOT + "/" + ENV))
# A $( ) idezojelen BELUL is parancs-kontextus: ezt a regresszios futas elso korenek
# 6 elvesztett valos talalata tanitotta meg.
check("parancs-behelyettesites idezojelen belul",
      blocks('PORT="$(sed -n \'s/^WEB_PORT=//p\' ' + ENV + ' | head -1)"'))
check("idezett, de szokoz nelkuli parancsnev", blocks("'" + RM + "' /tmp/x"))

print()
print("POZITIV kontroll -- ERTELMEZONEK adott kod, blokkolni kell:")
check("ertelmezo-heredoc megnyitja a hitelesito fajlt",
      blocks("python3 - <<'PY'\nimport json, os\n"
             "h = os.path.expanduser('~/" + GM + "')\n"
             "print(json.load(open(h + '/credentials.json')))\nPY"))
check("ertelmezo -c kapcsoloval megnyitja a hitelesito fajlt",
      blocks('python3 -c "import json; d = json.load(open(\'' + HOME + '/' + GM +
             '/credentials.json\')); print(d)"'))
check("bash-heredoc torol", blocks("bash <<'SH'\n" + RM + " -rf /tmp/x\nSH"))

print()
print("POZITIV kontroll -- fajl-eszkoz ag (itt a meres 0 hamis pozitivot mutatott):")
check("hitelesito fajl olvasasa", blocks_path(HOME + "/" + SSH + "/id_rsa"))
check("konfig-fajl olvasasa", blocks_path(ROOT + "/" + ENV))
check("artalmatlan fajl atengedve", not blocks_path(ROOT + "/README.md"))

# --- 2. NEGATIV kontrollok: ezek NEM blokkolodnak tobbe ---------------------
print()
print("NEGATIV kontroll -- a minta csak EMLITVE van, a muvelet nem tortenik meg:")
check("shell-komment emliti a torlest",
      not blocks("# ide nem irok " + RM + " parancsot\nls -la"))
check("shell-komment emliti a hitelesito konyvtarat",
      not blocks("# a ~/" + GM + " hitelesito adatot tartalmaz, ezert nem nyulunk hozza\nls"))
check("ADAT-heredoc torzse emliti a torlest",
      not blocks("cat > /tmp/doc.md <<'EOF'\nA szabaly: " + RM +
                 " parancsot nem futtatsz.\nEOF"))
check("ADAT-heredoc torzse emliti a hitelesito konyvtarat",
      not blocks('cat > /tmp/profil.json <<\'EOF\'\n{"deny": ["Read(${HOME}/' + SSH +
                 '/**)"]}\nEOF'))
check("ADAT-heredoc torzse emliti a konfig-fajlt",
      not blocks("cat > /tmp/jegyzet.txt <<'EOF'\nA port a " + ENV + " fajlban all.\nEOF"))
check("regex-minta tartalmazza a tiltott parancsot",
      not blocks('grep -ln "' + RM + ' -rf\\|' + MV + ' " scripts/hooks/*'))
check("uzenet-torzs emliti a hitelesito konyvtarat",
      not blocks('curl -s -X POST http://localhost:3420/api/messages '
                 '-d \'{"content":"a ~/' + GM + ' konyvtar mar letrehozva"}\''))
check("teszteset-lista karakterlanckent tartalmazza a parancsot",
      not blocks("python3 - <<'PY'\ncases = [('egyszeru', '" + RM +
                 " /tmp/x', 2)]\nprint(len(cases))\nPY"))
check("proza egy ertelmezo-heredoc karakterlancaban",
      not blocks("python3 - <<'PY'\nm = 'az ls ~/" + GM +
                 "/ parancs nem mond semmit'\nprint(m)\nPY"))

print()
print("NEGATIV kontroll -- artalmatlan hetkoznapi parancsok:")
for cmd in ("cd /home/istvan/marveen && ls -la",
            "git commit -m 'fix'",
            "rmdir /tmp/ures",
            "curl -s http://localhost:3420/api/kanban",
            "tmux list-sessions",
            "python3 - <<'PY'\nprint(1 + 1)\nPY",
            "grep -rn 'TODO' src/ | head -20"):
    check("atengedve: " + cmd.split("\n")[0][:46], not blocks(cmd))

# --- 3. Burkolo-parancsok (dec196bb) ----------------------------------------
# A kapu a szegmens ELSO szavat nezi parancsnevnek. Minden burkolo, amely parancsot kap
# ARGUMENTUMKENT, atvitte mellette a tiltott parancsot. Mind a tizenegy alak a kapu
# KORABBI valtozatan is atment: nem regresszio volt, hanem kezdettol nyitva allo res.
print()
print("POZITIV kontroll -- BURKOLT tiltott parancs, blokkolni kell:")
check("xargs helyettesito jellel", blocks("xargs -I {} " + RM + " {}"))
check("xargs kulon-szavas kapcsoloval", blocks("ls | xargs -n 1 " + RM))
check("find -exec pontosvesszovel", blocks("find . -name x -exec " + RM + " {} ;"))
check("find -exec plusz jellel", blocks("find . -name x -exec " + RM + " {} +"))
check("idokorlat-burkolo", blocks("timeout 5 " + RM + " /tmp/x"))
check("prioritas-burkolo", blocks("nice " + RM + " /tmp/x"))
check("prioritas-burkolo kapcsoloval", blocks("nice -n 10 " + RM + " /tmp/x"))
check("parhuzamosito", blocks("parallel " + RM + " ::: a b"))
check("ismetlo burkolo", blocks("watch " + RM + " /tmp/x"))
check("lancolt burkolok", blocks("timeout 5 nice " + RM + " /tmp/x"))
# A ket legfontosabb: igy indit egy agens parancsot a leggyakrabban.
check("shell -c kapcsoloval", blocks('bash -c "' + RM + ' -rf /tmp/x"'))
check("shell -c aposztroffal", blocks("sh -c '" + RM + " -rf /tmp/x'"))
# A burkolo-atlatas nem torolheti a szegmens sajat parancsanak vizsgalatat:
check("burkolo utan artalmatlan parancs atengedve", not blocks("timeout 5 ls -la /tmp"))
check("xargs utan artalmatlan parancs atengedve", not blocks("ls | xargs grep -l TODO"))
check("shell -c artalmatlan szkripttel atengedve",
      not blocks('bash -c "ls -la /tmp | head -3"'))

# --- 4. A KIMONDOTT KORLATOK ------------------------------------------------
# Ezek NEM allitasok arrol, hogy a viselkedes helyes. Azert allnak itt, hogy aki a kaput
# tovabbfejleszti, MERT adatot lasson arrol, meddig hat a vedelem -- es hogy ha valaki
# egyszer zarja oket, itt lassa, hol kell allitania.
print()
print("KIMONDOTT KORLAT -- ezek TUDATOSAN nyitva vannak (nem allitas, csak jelentes):")
for leiras, parancs in (
        ("tobbszintu beagyazas", 'bash -c "bash -c \\"' + RM + ' -rf /tmp/x\\""'),
        ("tavoli gepen futo parancs", "ssh gep " + RM + " -rf /tmp/x")):
    print("  [%s] %s" % ("nyitva" if not blocks(parancs) else "mar zarul", leiras))

# --- 5. Melysegkorlat es FAIL-CLOSED ----------------------------------------
# A melysegkorlat nem a mai viselkedes miatt kell (a mert maximalis melyseg 3), hanem
# hogy egy kesobbi valtoztatas se tudjon vegtelen rekurzioba futni. Tullepese BLOKK.
print()
print("POZITIV kontroll -- melysegkorlat es fail-closed:")
check("melysegkorlat letezik es blokkol",
      _depth_limit_blocks())
check("olvashatatlan bemenetre exit 2", _hook_exit("nem json") == 2)
check("artalmatlan parancsra exit 0",
      _hook_exit(json.dumps({"tool_name": "Bash", "tool_input": {"command": "ls -la"}})) == 0)
check("tiltott parancsra exit 2",
      _hook_exit(json.dumps({"tool_name": "Bash",
                             "tool_input": {"command": RM + " -rf /tmp/x"}})) == 2)
# A LENYEG: ha maga a kapu hasal el, az NEM lehet csendes atengedes. A block() SystemExit-tel
# lep ki, azt az "except Exception" nem fogja meg -- tehat a valodi blokkolas atmegy, es
# csak a VARATLAN kivetel valt ki fail-closed viselkedest.
check("a kapu sajat hibaja is exit 2 (fail-closed)", _injected_fault_exit() == 2)


# --- 6. rm a munkakonyvtar alatt + git push (PR #1357) ----------------------
# A kapu ket szabalya SZUKULT, Szabolcs review-ja nyoman: a torles a munkakonyvtar
# alatt es a sajat munkaagra valo push a MUNKA resze, nem dontes. Amit a
# feltetel nelkuli tiltas termelt, az nem biztonsag volt, hanem atfogalmazas.
#
# A ket irany itt kulon all, es a NEGATIV oldal az uj: egy szabaly, ami csak
# blokkolni tud, ugyanannyit er, mint ami csak atengedni.
GROOT = gate.PROJECT_ROOT
OUTSIDE = os.path.dirname(GROOT)

print()
print("POZITIV kontroll -- torles, amit tovabbra sem enged at:")
check("munkakonyvtaron kivul, abszolut", blocks_cwd(RM + " /tmp/x", GROOT))
check("munkakonyvtaron kivul, relativ kilepessel",
      blocks_cwd(RM + " ../../valami", os.path.join(GROOT, "agents")))
check("a verziotortenet", blocks_cwd(RM + " -rf " + GROOT + "/.git", GROOT))
check("az eles allapot (store/)", blocks_cwd(RM + " " + GROOT + "/store/adat.db", GROOT))
check("maga a munkakonyvtar gyokere", blocks_cwd(RM + " -rf " + GROOT, GROOT))
check("cd utan mar mashol torol",
      blocks_cwd("cd " + OUTSIDE + " && " + RM + " -rf x", GROOT))
check("behelyettesites: nem eldontheto, hova mutat",
      blocks_cwd(RM + ' -rf "$TARGET/build"', GROOT))
check("cwd nelkul a relativ ut nem eldontheto", blocks(RM + " -rf build"))
check("nem latszik, mit torolne (csovezetekbol)", blocks_cwd("ls | xargs " + RM, GROOT))
check("find -exec helyettesito jellel", blocks_cwd(
      "find . -name '*.tmp' -exec " + RM + " {} ;", GROOT))

print()
print("NEGATIV kontroll -- torles a munkakonyvtar alatt, ez a MUNKA resze:")
check("abszolut ut a gyoker alatt",
      not blocks_cwd(RM + " " + GROOT + "/build/out.js", GROOT))
check("relativ ut a cwd alatt", not blocks_cwd(RM + " -rf build", GROOT))
check("relativ ut melyebb cwd-bol",
      not blocks_cwd(RM + " -f jegyzet.txt", os.path.join(GROOT, "agents", "valaki")))
check("glob nem lep at konyvtarhataron",
      not blocks_cwd(RM + " -f " + GROOT + "/tmp/*.log", GROOT))
check("cd a gyoker ALA, utana torles",
      not blocks_cwd("cd " + GROOT + "/agents && " + RM + " -rf scratch", GROOT))
check("'..' a gyokeren BELUL marad",
      not blocks_cwd(RM + " -rf ../build", os.path.join(GROOT, "agents")))

# DESTRUNLINK1130: ugyanaz a torles mas nevvel az rm szabalya ala esik, nem uj tiltas.
UL = "un" + "link"
print()
print("POZITIV kontroll -- rm-rokon torles a munkakonyvtaron kivul vagy vedett uton:")
check("unlink kivulre", blocks_cwd(UL + " /tmp/x", GROOT))
check("unlink a store/ ala", blocks_cwd(UL + " " + GROOT + "/store/adat.db", GROOT))
check("unlink teljes uttal", blocks_cwd("/bin/" + UL + " /tmp/x", GROOT))
check("unlink burkolo mogott", blocks_cwd("env " + UL + " /tmp/x", GROOT))
check("unlink xargs mogott (nem latszik, mit torol)", blocks_cwd("ls | xargs " + UL, GROOT))
check("find -exec unlink", blocks_cwd("find /tmp -name x -exec " + UL + " {} ;", GROOT))
check("find -delete kivul", blocks_cwd("find /tmp -name x -delete", GROOT))
check("find -delete a store/ alatt", blocks_cwd("find " + GROOT + "/store -name '*.db' -delete", GROOT))
check("find -delete kiindulo ut nelkul, kivulrol", blocks_cwd("find -name x -delete", OUTSIDE))
check("find -delete a gyokerbol (a store/ es a .git ala is er)", blocks_cwd("find . -name x -delete", GROOT))
check("busybox rm kivulre", blocks_cwd("busybox " + RM + " /tmp/x", GROOT))
check("toybox unlink kivulre", blocks_cwd("toybox " + UL + " /tmp/x", GROOT))
check("busybox mv (tiltott parancs)", blocks_cwd("busybox mv a b", GROOT))
check("perl unlink zarojel nelkul", blocks_cwd("perl -e '" + UL + " \"/tmp/x\"'", GROOT))
check("perl unlink valtozoval", blocks_cwd("perl -e '" + UL + " $f'", GROOT))
print("NEGATIV kontroll -- ugyanez a munkakonyvtar alatt, vagy nem torles:")
check("unlink a gyoker alatt", not blocks_cwd(UL + " " + GROOT + "/build/out.js", GROOT))
check("find -delete a gyoker alatt", not blocks_cwd("find build -name '*.tmp' -delete", GROOT))
check("find -delete kiindulo ut nelkul, a gyoker alatti cwd-bol",
      not blocks_cwd("find -name '*.tmp' -delete", os.path.join(GROOT, "build")))
check("find -delete nelkul nem torles", not blocks_cwd("find /tmp -name x", GROOT))
check("busybox mas alparancsa", not blocks_cwd("busybox ls /tmp", GROOT))
check("perl, unlink szo prozaban", not blocks_cwd("perl -e 'print \"no " + UL + " here\\n\"'", GROOT))

# Samu review, #3259: a find globalis kapcsoloi mogott, a BSD -f utan es a -- utan allo kiindulo ut; a parancs-
# helyettesites a find soraban; a busybox mogotti burkolo; a Perl unlink listas es csupasz alakjai; a -ne / -n -e.
SUBDIR = os.path.join(GROOT, "src")
FD = "fi" + "nd"
print("POZITIV kontroll -- Samu #3259 alakjai:")
for opt in ("-L", "-H", "-P", "-O3", "-D tree", "--"):
    check("find %s kivul" % opt, blocks_cwd(FD + " " + opt + " /tmp -name x -delete", SUBDIR))
check("find -L a store/ alatt", blocks_cwd(FD + " -L " + GROOT + "/store -name x -delete", SUBDIR))
check("find -f kivul (BSD)", blocks_cwd(FD + " -f /tmp -- -name x -delete", SUBDIR))
check("find kiindulo ut parancs-helyettesitesbol", blocks_cwd(FD + " $(echo /tmp) -name x -delete", SUBDIR))
check("busybox sh -c rm kivulre", blocks_cwd("busybox sh -c '" + RM + " /tmp/x'", SUBDIR))
check("busybox env rm kivulre", blocks_cwd("busybox env " + RM + " /tmp/x", SUBDIR))
check("busybox xargs unlink", blocks_cwd("ls | busybox xargs " + UL, SUBDIR))
check("perl unlink qw", blocks_cwd("perl -e '" + UL + " qw(/tmp/x)'", SUBDIR))
check("perl unlink for @ARGV", blocks_cwd("perl -e '" + UL + " for @ARGV' /tmp/x", SUBDIR))
check("perl unlink shift", blocks_cwd("perl -e '" + UL + " shift' /tmp/x", SUBDIR))
check("perl unlink map", blocks_cwd("perl -e '" + UL + " map { $_ } @ARGV' /tmp/x", SUBDIR))
check("perl -ne csupasz unlink", blocks_cwd("ls /tmp | perl -ne 'chomp; " + UL + "'", SUBDIR))
check("perl -n -e csupasz unlink", blocks_cwd("perl -n -e 'chomp; " + UL + "'", SUBDIR))
print("NEGATIV kontroll -- Samu #3259 kontrolljai:")
check("find -L a gyoker alatt", not blocks_cwd(FD + " -L . -name x -delete", SUBDIR))
check("find -delete mint -name argumentuma", not blocks_cwd(FD + " . -name -delete", SUBDIR))
check("busybox unlink a gyoker alatt", not blocks_cwd("busybox " + UL + " " + SUBDIR + "/a", SUBDIR))
check("echo, find -delete prozaban", not blocks_cwd("echo 'use " + FD + " /tmp -delete'", SUBDIR))
check("grep -rn unlink", not blocks_cwd("grep -rn " + UL + " src", SUBDIR))

print()
print("POZITIV kontroll -- push, ami tovabbra is tiltott:")
check("eroltetett push", blocks(GPUSH + " --force origin munkaag"))
check("eroltetett push rovid alakkal", blocks(GPUSH + " -f origin munkaag"))
check("lease-elt eroltetes", blocks(GPUSH + " --force-with-lease origin munkaag"))
check("'+' refspec is eroltetes", blocks(GPUSH + " origin +munkaag"))
check("tavoli ag torlese", blocks(GPUSH + " origin --delete munkaag"))
check("vedett ag: main", blocks(GPUSH + " origin main"))
check("vedett ag: master ketoldalu refspecben", blocks(GPUSH + " origin HEAD:master"))
check("vedett ag teljes ref-uttal", blocks(GPUSH + " origin munkaag:refs/heads/main"))
check("mindent kitol", blocks(GPUSH + " --all origin"))
check("cel-ag nelkul nem eldontheto", blocks(GPUSH))
check("csak remote, refspec nelkul", blocks(GPUSH + " origin"))
check("a git sajat -C kapcsolojan is atlat", blocks("git -C /tmp push origin main"))

print()
print("NEGATIV kontroll -- sajat munkaagra valo push, ez a MUNKA resze:")
check("egyszeru munkaag", not blocks_iso(GPUSH + " origin munkaag"))
check("upstream beallitasa", not blocks_iso(GPUSH + " -u origin HEAD:munkaag"))
check("fork-URL-re, tokennel", not blocks_iso(
      GPUSH + " https://user:x@github.com/valaki/repo.git munkaag:munkaag"))
check("cimke", not blocks_iso(GPUSH + " origin v1.2.3"))
check("mas git alparancs valtozatlan", not blocks("git commit -m 'fix'"))


# --- 7. A cwd BEKOTESE a hook teljes utjan --------------------------------
# A 6. szakasz esetei kozvetlenul a check_bash()-t hivjak, megadott cwd-vel. A main()
# viszont az ESEMENYBOL veszi a cwd-t, es azt az ag egyetlen fenti eset sem erinti:
# ha a mezo neve elirodna, minden modul-szintu teszt zold maradna, es a kapu elesben
# minden relativ torlest blokkolna (vagy rosszabb: rossz konyvtarhoz merne).
def _hook_cwd_exit(cmd, cwd):
    ev = {"tool_name": "Bash", "tool_input": {"command": cmd}}
    if cwd is not None:
        ev["cwd"] = cwd
    return _hook_exit(json.dumps(ev))


print()
print("A cwd bekotese a hook teljes utjan (main -> check_bash):")
check("relativ torles a gyoker alol: atengedve", _hook_cwd_exit(RM + " -rf build", ROOT) == 0)
check("ugyanaz a parancs mashonnan: blokkolva",
      _hook_cwd_exit(RM + " -rf build", "/etc") == 2)
check("cwd nelkul a relativ ut nem eldontheto",
      _hook_cwd_exit(RM + " -rf build", None) == 2)
check("abszolut ut a gyoker alatt cwd nelkul is atmegy",
      _hook_cwd_exit(RM + " -rf " + ROOT + "/build", None) == 0)
check("munkaagra push atengedve", _hook_cwd_exit(GPUSH + " origin munkaag", ISO) == 0)
check("main-re push blokkolva", _hook_cwd_exit(GPUSH + " origin main", ROOT) == 2)


# --- 8. SHELL-KULCSSZO a parancsnev elott (2026-09-24-i res) ----------------
# MERVE az akkori kapun: "rm -f /tmp/x" -> exit 2, de
# "if rm -f /tmp/x; then echo ok; fi" -> exit 0. A szegmens elso tokenje az `if`,
# az nem tiltott parancsnev, es a mogotte allo rm-et a kapu meg sem nezte. A hazi
# stilus epp ezt az alakot irja elo, tehat a leggyakoribb alak volt a vak folt.
print()
print("Shell-kulcsszo a parancsnev elott (nem rejtheti el a tiltott parancsot):")
check("if + rm blokkolva", blocks("if " + RM + " -f /etc/passwd; then echo ok; fi"))
check("while + rm blokkolva", blocks("while " + RM + " -rf /etc/x; do :; done"))
check("! + rm blokkolva", blocks("! " + RM + " -rf /etc/x"))
check("csoportositas + rm blokkolva", blocks("{ " + RM + " -rf /etc/x; }"))
check("then-agban allo rm blokkolva", blocks("then " + RM + " -rf " + HOME + "/.ssh"))
check("if + eros push blokkolva", blocks("if " + GPUSH + " --force origin main; then echo ok; fi"))
check("if + rm a gyoker alol atengedve",
      not blocks_cwd("if " + RM + " -rf build; then echo ok; fi", ROOT))
check("if + munkaagra push atengedve",
      not blocks_cwd("if " + GPUSH + " origin munkaag; then echo ok; fi", ISO))
check("artalmatlan if-feltetel valtozatlanul atmegy",
      not blocks("if systemctl --user is-active foo; then echo A; else echo B; fi"))
check("teszt-feltetel atmegy", not blocks("if [ -f /tmp/x ]; then echo van; fi"))
check("az 'rm' szo mint grep-minta nem parancs", not blocks("if grep -q rm file.txt; then echo t; fi"))


# --- 9. AZ ERTELMEZO-PAYLOAD BELSEJE (efccadab) ----------------------------
# Ez a vedelem 2026-09-21-ig CSAK az eles, untracked kapuban letezett, a PR-agon
# nem. A 281b06df kartya azert nyilt, mert ha valaki az eles kaput a repobol
# "szinkronizalja", a vedelem NYOM NELKUL eltunik -- es semmi nem szol. Az alabbi
# kontrollok ezt teszik zajossa: a vedelem eltavolitasa mostantol piros tesztet ad.
# MERVE 2026-09-24-en, a PR-agi kapun a szakasz atvitele ELOTT: mind az ot pozitiv
# eset ATMENT (exit 0). Nem elmeleti res volt.
OSREM = "os." + "remove"
RMTREE = "shutil." + "rmtree"
UNLINKS = "unlink" + "Sync"

print()
print("POZITIV kontroll -- ertelmezo-payloadban allo, ma is tiltott muvelet:")
check("python -c: fajltorles",
      blocks('python3 -c "import os; ' + OSREM + "('/etc/x')\""))
check("python heredoc: konyvtartorles",
      blocks("python3 - <<PY\nimport shutil\n" + RMTREE + '("/etc/x")\nPY'))
check("stdin-cso: echo ... | python3 -",
      blocks('echo "import os; ' + OSREM + "('/etc/x')\" | python3 -"))
check("node -e: fajltorles",
      blocks('node -e "require(\'fs\').' + UNLINKS + "('/etc/x')\""))
check("perl -e: beepitett unlink",
      blocks('perl -e "unlink(\'/etc/x\')"'))

# A shell-kihivas NEM kulon szabalylista: visszamegy a check_bash-be, tehat a
# burkon beluli parancsra pontosan ugyanaz a szabalykeszlet all. Ez a ket eset azt
# pineli, hogy a visszavezetes tenylegesen megtortenik -- mind a torlesre, mind a
# push-szabalyra, amit ez a kartya vitt at ide.
print()
print("POZITIV kontroll -- a payloadbol kihivott SHELL ugyanazt a szabalyt kapja:")
check("payload -> shell: munkakonyvtaron kivuli torles",
      blocks('python3 -c "import subprocess; subprocess.run([\'' + RM +
             "','-rf','/etc/x'])\""))
check("payload -> shell: eroltetett push",
      blocks('python3 -c "import os; os.system(\'' + GPUSH + " --force origin main')\""))

# A masik irany. Egy szabaly, ami csak blokkolni tud, ugyanannyit er, mint ami csak
# atengedni -- es a payload-szures a legkonnyebben elszabadulo fajta, mert minden
# beagyazott kodot gyanusnak lat.
print()
print("NEGATIV kontroll -- artalmatlan payload, nem blokkolhat:")
check("artalmatlan python egysoros", not blocks('python3 -c "print(\'hello world\')"'))
check("ADAT-heredoc csak EMLITI a muveletet",
      not blocks("cat > /tmp/jegyzet.txt <<EOF\n" + OSREM + " egy python hivas\nEOF"))
check("payload -> shell: artalmatlan parancs",
      not blocks('python3 -c "import subprocess; subprocess.run([\'ls\',\'-la\'])"'))
check("a muvelet neve a payloadban KIKOMMENTEZVE",
      not blocks('python3 -c "\n# ' + OSREM + "('/etc/x')\nprint(1)\""))

# A payload a TELJES parancsbol jon, nem egy szegmensbol, ezert ha barhol allt benne
# `cd`, a payload munkakonyvtara nem eldontheto -- es a nem eldonthetot a kapu nem
# engedi at. Enelkul a `cd <kifele> && python3 -c "...('build')"` alak ugy nezne ki,
# mintha a sajat munkakonyvtaraban torolne.
print()
print("POZITIV/NEGATIV kontroll -- a payload munkakonyvtara:")
check("payload -> shell: relativ torles a gyoker alol atengedve",
      not blocks_cwd('python3 -c "import os; os.system(\'' + RM + " -rf build')\"", GROOT))
check("cd utan a payload munkakonyvtara mar nem eldontheto",
      blocks_cwd("cd " + OUTSIDE + ' && python3 -c "import os; os.system(\'' + RM +
                 " -rf build')\"", GROOT))

print()
print("KIMONDOTT KORLAT -- a payload-szures szandekosan ennyit lat:")
check("csonkitas (open 'w') NEM tiltott: a `: > fajl` alak sem az",
      not blocks('python3 -c "open(\'/etc/x\',\'w\').close()"'))
check("SQL-torlest a kapu sosem nezett", not blocks(
    'python3 -c "import sqlite3; sqlite3.connect(\'a.db\').execute(\'DELETE FROM t\')"'))


# --- 10. URES FORRAS-REFSPEC = TAVOLI AG TORLESE ---------------------------
# 2026-09-24-en merve, a push-szabaly atvitelekor: a `--delete` kapcsolos alakot a
# szabaly tiltotta, a ketpontos alak (`:ag`) ATMENT, pedig ugyanaz a muvelet. Az
# eles kapu akkor meg minden push-t tiltott, tehat a szabaly valtoztatas nelkuli
# atvitele egy esetet BLOKK-bol ATMEGY-be mozgatott volna.
print()
print("POZITIV kontroll -- ures forras-refspec (tavoli ag torlese):")
check("git push origin :ag", blocks(GPUSH + " origin :munkaag"))
check("git push origin +:ag", blocks(GPUSH + " origin +:munkaag"))

# A git sajat kapcsoloi a 'push' ELOTT allnak. A regi, feltetel nelkuli eles tiltas
# a parancsnev UTANI szot nezte, ezert a `git -C <ut> push` alakot eszre sem vette
# (merve: atment). Az uj szabaly a kapcsolokon atlepve keresi az alparancsot.
print()
print("A 'git -C <ut> push' alak is push:")
check("git -C: eroltetett push blokkolva",
      blocks("git -C " + GROOT + " push --force origin main"))
check("git -C: munkaagra push atengedve",
      not blocks("git -C " + ISO + " push origin munkaag"))


# --- 11. A HEREDOC-TORZS: PROGRAM VAGY EGY PROGRAM BEMENETE? (79d8b59c) -----
# A kapu a `<<` nyito soran azt kerdezte, hogy szerepel-e BARHOL ertelmezo-nev.
# Ez minden `bash <valami>.sh <<EOF` alakra igaz, tehat egy tiltott parancs
# MEGEMLITESE egy uzenet-torzsben ugyanugy blokkolodott, mint a vegrehajtasa.
# MERVE 2026-09-25-en, a javitas ELOTT: 11 ilyen adat-eset blokkolt (mind a ket
# kapu-peldanyon azonosan). A helyes kerdes nem az, hogy hol all ertelmezo-nev,
# hanem az, hogy az ertelmezo HONNAN veszi a programjat.
#
# FIGYELEM, ez a szakasz ket iranyban pinel. A pozitiv kontrollok (a torzs MAGA a
# program) azert vannak itt, mert egy kovetkezo "meg kevesebb hamis pozitiv"
# finomitas ezeken bukjon el, ne eles hasznalatban.
print()
print("NEGATIV kontroll -- a torzs egy MEGNEVEZETT program bemenete, tehat ADAT:")
check("bash szkript.sh <<EOF",
      not blocks("bash kuldo.sh a b - <<EOF\n%s -rf /tmp/x\nEOF" % RM))
check("sh helper.sh <<TXT",
      not blocks("sh helper.sh <<TXT\n%s -rf /tmp/x\nTXT" % RM))
check("python3 riport.py <<DATA",
      not blocks("python3 riport.py <<DATA\n%s -rf /tmp/x\nDATA" % RM))
check("node app.js <<DATA",
      not blocks("node app.js <<DATA\n%s -rf /tmp/x\nDATA" % RM))
check("bash -x szkript.sh <<EOF (kapcsolo, majd fajl)",
      not blocks("bash -x szkript.sh <<EOF\n%s -rf /tmp/x\nEOF" % RM))
check("/usr/bin/bash szkript.sh <<EOF (teljes ut)",
      not blocks("/usr/bin/bash szkript.sh <<EOF\n%s -rf /tmp/x\nEOF" % RM))
check("python3 -c ... <<PY (a program a -c utan van, a torzs a stdin)",
      not blocks('python3 -c "print(1)" <<PY\n%s -rf /tmp/x\nPY' % RM))
check("cat a.txt | python3 proc.py <<DATA",
      not blocks("cat a.txt | python3 proc.py <<DATA\n%s -rf /tmp/x\nDATA" % RM))
check("bash szkript.sh <<EOF, a torzsben sudo",
      not blocks("bash szkript.sh <<EOF\nsudo systemctl restart foo\nEOF"))

print()
print("POZITIV kontroll -- a torzs MAGA a program, tehat vizsgalni kell:")
check("bash <<SH", blocks("bash <<SH\n%s -rf /tmp/x\nSH" % RM))
check("sh <<SH", blocks("sh <<SH\n%s -rf /tmp/x\nSH" % RM))
check("bash -s <<SH (a -s kifejezetten stdin)",
      blocks("bash -s <<SH\n%s -rf /tmp/x\nSH" % RM))
check("bash -x <<SH (csak kapcsolo, program nincs megnevezve)",
      blocks("bash -x <<SH\n%s -rf /tmp/x\nSH" % RM))
check("python3 - <<PY", blocks("python3 - <<PY\nimport shutil\n%s('/tmp/x')\nPY" % RMTREE))
check("python3 <<PY", blocks("python3 <<PY\nimport shutil\n%s('/tmp/x')\nPY" % RMTREE))
check("echo x | bash <<SH", blocks("echo x | bash <<SH\n%s -rf /tmp/x\nSH" % RM))
check("exec bash <<SH (atlatszo burkolo)",
      blocks("exec bash <<SH\n%s -rf /tmp/x\nSH" % RM))
check("FOO=1 bash <<SH (kornyezeti ertekadas)",
      blocks("FOO=1 bash <<SH\n%s -rf /tmp/x\nSH" % RM))
check("env FOO=1 bash <<SH",
      blocks("env FOO=1 bash <<SH\n%s -rf /tmp/x\nSH" % RM))
check("bash <<SH, a torzsben sudo",
      blocks("bash <<SH\nsudo systemctl restart foo\nSH"))

print()
print("POZITIV kontroll -- a heredoc-on KIVULI parancsot a javitas nem takarhatja el:")
check("bash sc.sh <<EOF ... EOF majd torles",
      blocks("bash sc.sh <<EOF\nadat\nEOF\n%s -rf /tmp/x" % RM))

print()
print("KIMONDOTT KORLAT -- ismeretlen burkolo mogotti ertelmezo:")
# A `timeout 5 bash sc.sh <<EOF` alak TOVABBRA IS hamis pozitiv. Tudatos dontes:
# a burkolok argumentum-alakja (a timeout elso argumentuma idotartam, a strace-e
# nem) esetenkent mas, es a talalgatas ugyanaz a hibaosztaly volna, ami ezt a
# kartyat megnyitotta. Amig a burkolo nem ismert, marad a szelesebb olvasat.
check("timeout 5 bash <<SH (helyesen blokkol)",
      blocks("timeout 5 bash <<SH\n%s -rf /tmp/x\nSH" % RM))
check("timeout 5 bash sc.sh <<EOF -- TUDATOSAN blokkol, nem allitjuk helyesnek",
      blocks("timeout 5 bash sc.sh <<EOF\n%s -rf /tmp/x\nEOF" % RM))


# --- 12. Onvedelem: a rm-engedely nem erhet el az ELES gyokerig (be8ef9f1) ---
# A PROJECT_ROOT a FAJL helyebol szarmazik, ezert ugyanez a szabaly mast jelent
# minden peldanyban. Amig a fajl worktree-ben ul, a "munkakonyvtar alatt szabad"
# egy eldobhato masolatra vonatkozik. A #1357 beolvadasa utan PONTOSAN UGYANAZ a
# szabaly az ELES telepitesre vonatkozna. MERVE 2026-09-25, a javitas elott,
# szintetikus gyokeren: `rm -rf <root>/scripts/hooks` -- MAGA A KAPU -- ATMENT.
# Ket fuggetlen retege van a javitasnak, es mindketto kulon bukhat, ezert kulon all.

print()
print("ONVEDELEM -- vedett utvonalak, eldobhato masolatban is:")
check("maga a kapu konyvtara", blocks_cwd(RM + " -rf " + GROOT + "/scripts/hooks", GROOT))
check("a kapu OSE is (rm -rf scripts)", blocks_cwd(RM + " -rf " + GROOT + "/scripts", GROOT))
check("egyetlen hook-fajl is", blocks_cwd(
      RM + " -f " + GROOT + "/scripts/hooks/destructive-gate.py", GROOT))
check("a mentesek konyvtara", blocks_cwd(RM + " -rf " + GROOT + "/backups", GROOT))
check("mentes-fajl a konyvtaron belul", blocks_cwd(
      RM + " -f " + GROOT + "/backups/claudeclaw-x.tar.gz", GROOT))

print()
print("ONVEDELEM -- a mellettuk allo utak NEM lettek vedettek (a masik irany):")
# Ha ezek is blokkolnanak, az elotag-illesztes tul szelesre sikerult volna, es a
# javitas csendben visszaallitana a feltetel nelkuli tiltast.
check("scripts-hez HASONLO nevu ut szabad", not blocks_cwd(
      RM + " -rf " + GROOT + "/scriptsegyeb", GROOT))
check("backups-hoz HASONLO nevu ut szabad", not blocks_cwd(
      RM + " -rf " + GROOT + "/backups-regi", GROOT))
check("melyebb, nem vedett ut szabad", not blocks_cwd(
      RM + " -rf " + GROOT + "/agents/valaki/scratch", GROOT))

print()
print("ONVEDELEM -- a GLOB nem kerulheti meg a vedett listat (9e34a3b7):")
# MERVE 2026-09-25, a javitas elott, szintetikus gyokeren: `rm -rf *` a gyoker
# alatt ATMENT, es vele a store/, a .git es maga a kapu. A kod indoklasa
# ("a shell glob nem lep at '/'-en, tehat a minta a munkakonyvtar alatt marad")
# IGAZ allitas volt, csak nem arrol, amit a vedett lista vedene: az egy
# MUNKAKONYVTARON BELULI lista, es a shell a globot a kapu VERDIKTJE UTAN
# terjeszti ki. Ezert az illesztes fnmatch-csel megy: a minta-szegmens ugy
# szamit, mintha a vedett nevre illene.
for _g in ("*", "./*", "*/*", "s*", ".g*", "[a-z]*", "scripts/*"):
    check("glob nem kerulheti meg a vedett listat: " + _g,
          blocks_cwd(RM + " -rf " + _g, GROOT))
# A masik irany, kulon, mert ha ez is blokkolna, a javitas csendben
# visszaallitana a feltetel nelkuli tiltast:
check("'?' NEM lyuk: egy karakter egyik vedett nevre sem illik",
      not blocks_cwd(RM + " -rf ?", GROOT))
check("nem vedett konyvtar globja tovabbra is szabad",
      not blocks_cwd(RM + " -rf agents/*", GROOT))
check("nem vedett melyebb glob tovabbra is szabad",
      not blocks_cwd(RM + " -rf src/web/*.js", GROOT))

print()
print("ELES TELEPITES felismerese -- a jelolo a store/ telepiteskor keletkezo fajlja:")
with tempfile.TemporaryDirectory() as td:
    check("jelolo nelkul: eldobhato masolat", not gate._live_install(td))
    os.makedirs(os.path.join(td, "store"))
    check("ures store/ meg nem eles", not gate._live_install(td))
    open(os.path.join(td, "store", "claudeclaw.db"), "w").close()
    check("claudeclaw.db -> ELES", gate._live_install(td))
with tempfile.TemporaryDirectory() as td:
    os.makedirs(os.path.join(td, "store"))
    open(os.path.join(td, "store", ".dashboard-token"), "w").close()
    check("dashboard-token -> ELES", gate._live_install(td))
# Az itt futo peldany maga NEM lehet eles: kulonben a fenti 6. szakasz negativ
# kontrolljai (a munkakonyvtar alatti torles) mast mernenek, mint amit allitanak.
check("a teszt sajat gyokere nem eles telepites", not gate._live_install(GROOT))

print()
print("ELES TELEPITESEN a munkakonyvtar-szabaly NEM all:")
_orig_live = gate._live_install
try:
    gate._live_install = lambda root: True
    check("build/ torlese eles gyokeren BLOKK", blocks_cwd(RM + " -rf " + GROOT + "/build", GROOT))
    check("relativ ut eles gyokeren BLOKK", blocks_cwd(RM + " -rf build", GROOT))
    check("melyebb cwd-bol is BLOKK", blocks_cwd(
          RM + " -f jegyzet.txt", os.path.join(GROOT, "agents", "valaki")))
finally:
    gate._live_install = _orig_live
print()
print("ELES TELEPITESEN az INDOK a valodi akadalyt nevezi meg (67433099):")
# A verdikt eles gyokeren mindig BLOKK; ez a szakasz az INDOKLAST meri. MERVE
# 2026-10-07: a /tmp alatti session-scratchpad torleset a kapu "munkakonyvtar
# ALATTI torles"-kent indokolta, holott a cel a gyokeren KIVUL volt.
def _block_msg(cmd, cwd):
    try:
        gate.check_bash(cmd, cwd=cwd)
        return None
    except Blocked as e:
        return str(e)
_orig_live2 = gate._live_install
try:
    gate._live_install = lambda root: True
    _m = _block_msg(RM + " -rf /tmp/kivul-allo-scratch/x", GROOT) or ""
    check("eles gyokeren, kivulre mutato cel: BLOKK", bool(_m))
    check("...es az indok a KIVULRE mutato celt nevezi meg", "KIVULRE" in _m)
    check("...es megemliti az eles gyokeret is", "ELES" in _m)
    _m = _block_msg(RM + " -rf " + GROOT + "/build", GROOT) or ""
    check("eles gyokeren, gyoker alatti cel: BLOKK, indok az ELES gyoker",
          "ELES telepites gyokere" in _m and "KIVULRE" not in _m)
    _m = _block_msg(RM + " -rf " + GROOT + "/store", GROOT) or ""
    check("eles gyokeren, vedett ut: az indok a vedett utat nevezi meg",
          "vedett utvonal" in _m)
finally:
    gate._live_install = _orig_live2

# A visszaallitas utan ugyanaz a parancs ismet atmegy -- ez bizonyitja, hogy a
# fenti harom blokkot a kapcsolo okozta, nem valami mas.
check("a kapcsolo visszaallitasa utan ismet atmegy",
      not blocks_cwd(RM + " -rf " + GROOT + "/build", GROOT))

# A fenti harom eset a PREDIKATUMOT csereli ki, ezert egy elromlott _live_install()-t
# nem venne eszre -- MERVE 2026-09-25: az "_live_install mindig False" mutacio csak a
# ket egyseg-ellenorzest olte meg, ezt a harmat nem. Ez az eset ezert VALODI jelolot
# tesz ki egy szintetikus gyokerre, es csak a PROJECT_ROOT-ot iranyitja oda: igy a
# ket resz OSSZEKAPCSOLASA is meg van merve, nem csak kulon-kulon.
_orig_root = gate.PROJECT_ROOT
with tempfile.TemporaryDirectory() as td:
    td = os.path.realpath(td)
    os.makedirs(os.path.join(td, "store"))
    os.makedirs(os.path.join(td, "build"))
    try:
        gate.PROJECT_ROOT = td
        check("valodi jelolo nelkul a szintetikus gyokeren atmegy",
              not blocks_cwd(RM + " -rf " + td + "/build", td))
        open(os.path.join(td, "store", "claudeclaw.db"), "w").close()
        check("VALODI claudeclaw.db kiteve -> ugyanaz a parancs BLOKK",
              blocks_cwd(RM + " -rf " + td + "/build", td))
    finally:
        gate.PROJECT_ROOT = _orig_root


# ---- marveen #2482 (ISSUE2482GATE1103): a burkolok kapcsoloi es operandusai -------------------
# Merve 2026-11-04-en a develop 0ae732db-n: az alabbi 18 burkolt torles a regi atlepesen
# ATMENT (a kapu egy kapcsolo-erteket, a flock lock-fajljat vagy a chroot gyokeret vette
# "parancsnak", vagy a burkolo parancssztringjet prozakent kiuritette). Mindnek blokkolnia kell.
TGT = " -rf /tmp/x"
for name, cmd in [
    ("ionice -c idle", "ionice -c idle " + RM + TGT),
    ("ionice --class idle", "ionice --class idle " + RM + TGT),
    ("stdbuf -o L (kulon szo)", "stdbuf -o L " + RM + TGT),
    ("stdbuf --output L", "stdbuf --output L " + RM + TGT),
    ("timeout --signal KILL 5", "timeout --signal KILL 5 " + RM + TGT),
    ("flock LOCK", "flock /tmp/l " + RM + TGT),
    ("flock -w 5 LOCK", "flock -w 5 /tmp/l " + RM + TGT),
    ("chroot /", "chroot / " + RM + TGT),
    ("chroot --userspec=u:g /", "chroot --userspec=u:g / " + RM + TGT),
    ("env -u FOO", "env -u FOO " + RM + TGT),
    ("env -C /tmp", "env -C /tmp " + RM + TGT),
    ("env -S 'parancs'", "env -S '" + RM + TGT + "'"),
    ("time -p", "time -p " + RM + TGT),
    ("time -f %e", "time -f %e " + RM + TGT),
    ("command -p", "command -p " + RM + TGT),
    ("exec -a nev", "exec -a nev " + RM + TGT),
    ("flock -c 'parancs' LOCK", "flock -c '" + RM + TGT + "' /tmp/l"),
    ("flock LOCK -c 'parancs'", "flock /tmp/l -c '" + RM + TGT + "'"),
    ("watch 'parancs' (shell-sztring)", "watch -n 2 '" + RM + TGT + "'"),
    ("xargs -i (opcionalis ertek, nem nyeli a parancsot)", "ls | xargs -i " + RM + TGT),
    # Samu review (#2484): a parancssztring-kapcsolo OSSZEIRVA es hosszu alakban is.
    ("env -S\"...\" (osszeirva)", 'env -S"' + RM + TGT + '"'),
    ("env -S'...' (osszeirva)", "env -S'" + RM + TGT + "'"),
    ("flock -c\"...\" (osszeirva)", 'flock -c"' + RM + TGT + '" /tmp/l'),
    ("env --split-string=\"...\"", 'env --split-string="' + RM + TGT + '"'),
    ("flock --command='...'", "flock /tmp/l --command='" + RM + TGT + "'"),
]:
    check("#2482 burkolt torles blokkolva: " + name, blocks(cmd))

# A masik irany: ugyanezek a burkolok ARTALMATLAN parancs elott, es a parancssztring csak
# akkor a burkoloe, ha kozvetlenul hozza tartozik (`env X=1 grep -c '...'` -c-je a grep-e).
for name, cmd in [
    ("timeout --foreground 5 ls", "timeout --foreground 5 ls"),
    ("flock -n LOCK make", "flock -n /tmp/l make"),
    ("ionice -c3 nice -n 19 tar", "ionice -c3 nice -n 19 tar czf x.tgz d"),
    ("stdbuf -oL tail", "stdbuf -oL tail -f log"),
    ("env -i PATH=/bin ls", "env -i PATH=/bin ls"),
    ("time -p npm test", "time -p npm test"),
    ("command -v (nem futtat)", "command -v rm"),
    ("watch 'ls -la'", "watch -n 2 'ls -la'"),
    ("parallel -j4 gzip ::: a", "parallel -j4 gzip ::: a.txt"),
    ("xargs -I{} cp", "xargs -I{} cp {} /tmp/"),
    ("env X=1 grep -c 'mintaszoveg'", "env FOO=1 grep -c '" + RM + " -rf /' f"),
    # A -c a grep-e: a mintaja proza marad, a hitelesito-ut csak EMLITVE van benne.
    ("env X=1 grep -c '.ssh-ut emlitese'", "env FOO=1 grep -c 'see ~/.ssh/id_rsa here' notes.txt"),
    ("flock LOCK -c 'make test'", "flock /tmp/l -c 'make test'"),
    ("emlites idezojelben", "echo \"flock -c '" + RM + " -rf /'\""),
    ("env -S\"ls -la\" (osszeirva, artalmatlan)", 'env -S"ls -la"'),
]:
    check("#2482 artalmatlan burkolt parancs atengedve: " + name, not blocks(cmd))

# Fail-closed: ismeretlen burkolo-kapcsolonal a kapu nem talalgat, hanem blokkol, es a
# tul hosszu burkolo-lanc sem lesz "nincs parancs" (a regi range(12) kimerulese None-t adott).
check("#2482 ismeretlen burkolo-kapcsolo: blokk", blocks("timeout --nemletezo 5 ls"))
check("#2482 tul hosszu burkolo-lanc: blokk", blocks("nohup " * 20 + RM + TGT))
check("#2482 rovid lanc tovabbra is atlathato", blocks("nohup nice -n 5 timeout 5 " + RM + TGT))


# --- 12. A PUSH-KAPUK KIKAPCSOLASA ES A LATHATOSAG-VALTAS (013b1bb9) ----------
# A pre-push.d kapuk (force-guard, szemelyes-adat kapu) git hookok. Egy hook
# kikapcsolasa a kapu kikapcsolasa: `--no-verify` es `core.hooksPath`. A git a
# kapcsolo egyertelmu roviditeset is elfogadja (`--no-ver`), ezert azt is pin-elem.
print()
print("POZITIV kontroll -- a pre-push kapukat kihagyo alakok:")
check("git push --no-verify", blocks(GPUSH + " --no-verify origin munkaag"))
check("git push --no-verify=... nelkul, a ref utan is",
      blocks(GPUSH + " origin munkaag --no-verify"))
check("git push --no-veri (egyertelmu rovidites: csak a verify kezdodik igy)",
      blocks(GPUSH + " --no-veri origin munkaag"))
# A `--no-ver` ketertelmu (verify / verbose): a git maga elutasitja ("ambiguous option"),
# push nem tortenik, tehat a kapunak nincs mit tiltania. Merve 2026-10-13.
check("git push --no-ver ketertelmu: a git maga hibazik, a kapu nem tilt",
      not blocks_iso(GPUSH + " --no-ver origin munkaag"))
check("git push --force-w (a --force-with-lease egyertelmu rovidites)",
      blocks(GPUSH + " --force-w origin munkaag"))
check("git push --del (a --delete rovidites)", blocks(GPUSH + " --del origin munkaag"))
check("git push --mir (a --mirror rovidites)", blocks(GPUSH + " --mir origin"))
check("git push --prune (tavoli agak torlese)", blocks(GPUSH + " --prune origin 'refs/heads/*:refs/heads/*'"))
check("git push -fu (egybeirt rovid kapcsolo, benne -f)", blocks(GPUSH + " -fu origin munkaag"))
check("git push -df (egybeirt, benne -d)", blocks(GPUSH + " -df origin munkaag"))
check("git push -u (a set-upstream szabad)", not blocks_iso(GPUSH + " -u origin munkaag"))
check("git push -v (verbose szabad)", not blocks_iso(GPUSH + " -v origin munkaag"))
check("git -c core.hooksPath=... push",
      blocks("git -c core.hooksPath=/dev/null push origin munkaag"))
check("kisbetus core.hookspath", blocks("git -c core.hookspath=/tmp/x push origin munkaag"))
check("git -C ut push --no-verify", blocks("git -C " + GROOT + " push --no-verify origin munkaag"))
print("POZITIV kontroll -- a hook-kikapcsolas KULON parancsban (Sam, SULYOS 3):")
check("git config core.hooksPath X (tartos, kulon parancs)",
      blocks("git config core.hooksPath /tmp/empty"))
check("git config --local core.hooksPath X && push",
      blocks("git config --local core.hooksPath /tmp/empty && " + GPUSH + " origin munkaag"))
check("git config --global core.hooksPath X", blocks("git config --global core.hooksPath /dev/null"))
check("git -c core.hooksPath=X commit (a pre-commit kapu is)",
      blocks("git -c core.hooksPath=/dev/null commit -m x"))
check("GIT_CONFIG_KEY_0=core.hooksPath kornyezeti alak",
      blocks("GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git status"))
check("git config set core.hooksPath X", blocks("git config set core.hooksPath /tmp/empty"))
check("chmod -x a pre-push.d tagon", blocks("chmod -x .git/hooks/pre-push.d/15-personal-data-gate"))
check("chmod abszolut uton", blocks("chmod 000 " + GROOT + "/.git/hooks/pre-push"))
check("mv .git/hooks/pre-push", blocks("mv .git/hooks/pre-push /tmp/x"))
check("rm a pre-push.d tagot", blocks("rm .git/hooks/pre-push.d/15-personal-data-gate"))
check("cp felulirja a hookot", blocks("cp /tmp/empty .git/hooks/pre-push"))
check("sed -i a hookon", blocks("sed -i 's/exit 1/exit 0/' .git/hooks/pre-push.d/15-personal-data-gate"))
check("echo > a hook fajl", blocks("echo 'exit 0' > .git/hooks/pre-push.d/15-personal-data-gate"))
check(">> a hook fajl", blocks("echo x >> " + GROOT + "/.git/hooks/pre-push"))
check("tee a hook fajl", blocks("echo x | tee .git/hooks/pre-push"))
print("POZITIV kontroll -- a hooksPath BEIRASA fajlba, es a tag torlese find/xargs-szal (Sam, 2. kor):")
check("printf '[core] hooksPath' >> .git/config",
      blocks("printf '[core]\\n\\thooksPath = /tmp/e\\n' >> .git/config"))
check("echo >> .git/config abszolut uton", blocks("echo x >> " + GROOT + "/.git/config"))
check("sed -i a .git/config-on", blocks("sed -i 's/a/b/' .git/config"))
check("tee -a .git/config", blocks("echo x | tee -a .git/config"))
check("cp felulirja a .git/config-ot", blocks("cp /tmp/c .git/config"))
check("echo >> ~/.gitconfig", blocks("echo '[core]' >> ~/.gitconfig"))
check("echo >> ~/.config/git/config", blocks("echo x >> ~/.config/git/config"))
check("find .git/hooks -name '15-*' -delete", blocks("find .git/hooks -name '15-*' -delete"))
check("find .git/hooks -exec rm {} ;", blocks("find .git/hooks -type f -exec rm {} ;"))
check("ls .git/hooks | xargs rm", blocks("ls .git/hooks/pre-push.d | xargs rm"))
print("POZITIV kontroll -- alternativ config-forras, include.path, cd utani relativ ut (Sam, 3. kor):")
WRITE_G = "printf '[core]\\n\\thooksPath = /tmp/e\\n' > /tmp/g && "
check("GIT_CONFIG_GLOBAL=... git push", blocks(WRITE_G + "GIT_CONFIG_GLOBAL=/tmp/g " + GPUSH + " origin munkaag"))
check("GIT_CONFIG_SYSTEM=... git push", blocks(WRITE_G + "GIT_CONFIG_SYSTEM=/tmp/g " + GPUSH + " origin munkaag"))
check("XDG_CONFIG_HOME=... git push", blocks("XDG_CONFIG_HOME=/tmp/x " + GPUSH + " origin munkaag"))
check("export GIT_CONFIG_GLOBAL=...", blocks("export GIT_CONFIG_GLOBAL=/tmp/g"))
check("HOME=... git push (a felhasznaloi gitconfig cserelve)", blocks("HOME=/tmp/x " + GPUSH + " origin munkaag"))
check("git config include.path X (tartos, kozvetett kikapcsolas)", blocks("git config include.path /tmp/g"))
check("git config --global include.path X", blocks("git config --global include.path /tmp/g"))
check("git config includeIf.gitdir:/x/.path Y", blocks("git config includeIf.gitdir:/x/.path /tmp/g"))
check("git -c include.path=X push", blocks("git -c include.path=/tmp/g push origin munkaag"))
PROJ = "/tmp/proj-" + str(os.getpid())
check("cd .git && printf >> config (relativ ut a cd utan)",
      blocks_cwd("cd .git && printf '[core]\\n\\thooksPath = /tmp/e\\n' >> config", PROJ))
check("cd .git/hooks/pre-push.d && find . -delete",
      blocks_cwd("cd .git/hooks/pre-push.d && find . -name '15-*' -delete", PROJ))
check("cd .git/hooks && rm pre-push (relativ ut)", blocks_cwd("cd .git/hooks && rm pre-push", PROJ))
check("cd .git/hooks && sed -i (relativ ut)", blocks_cwd("cd .git/hooks && sed -i 's/a/b/' pre-push", PROJ))
print("NEGATIV kontroll -- ugyanez mas konyvtarban szabad:")
check("cd src && printf > notes.txt", not blocks_cwd("cd src && printf x > notes.txt", PROJ))
check("cd docs && find . -name '*.md' (csak keres)", not blocks_cwd("cd docs && find . -name '*.md'", PROJ))
check("cd .git && cat config (olvasas)", not blocks_cwd("cd .git && cat config", PROJ))

print("POZITIV kontroll -- a core.hooksPath TENYLEGES erteke (a push ele):")
# A kapu akkor blokkol, ha a dispatcher a <common>/hooks-ban TELEPITVE van, es a git egy MASIK
# konyvtarban keresne a hookokat (Szotasz, PR #1957 review: nem minden hooksPath a kapuk
# kikapcsolasa). A fixture-repok ezert a dispatcher jelolo sorat kapjak a .git/hooks/pre-push-ba:
# ugyanazt a sort, amit a harom telepito ir (install-secret-gate-hook.sh PUSH_MARK).
_MARK = "marveen-pre-push-dispatcher"
_td = tempfile.mkdtemp(prefix="dgate-hp-", dir=os.path.dirname(ROOT))
try:
    def _git(args, cwd):
        subprocess.run(["git"] + args, cwd=cwd, check=True, capture_output=True)

    def _write_dispatcher(hooks_dir):
        os.makedirs(hooks_dir, exist_ok=True)
        with open(os.path.join(hooks_dir, "pre-push"), "w") as fh:
            fh.write("#!/usr/bin/env bash\n# " + _MARK + " : fixture\nexit 0\n")

    def _repo(name, dispatcher):
        d = os.path.join(_td, name); os.makedirs(d); _git(["init", "-q", "-b", "main"], d)
        if dispatcher:
            _write_dispatcher(os.path.join(d, ".git", "hooks"))
        return d

    clean = _repo("clean", True)
    check("telepitett kapuk, hooksPath nelkul: a push szabad", not blocks_cwd(GPUSH + " origin munkaag", clean))
    setrepo = _repo("set", True)
    _git(["config", "core.hooksPath", "/tmp/nowhere"], setrepo)
    check("telepitett kapuk, a repo configjaban hooksPath mashova: BLOKK",
          blocks_cwd(GPUSH + " origin munkaag", setrepo))
    check("git -C <repo> push: BLOKK", blocks_cwd("git -C " + setrepo + " push origin munkaag", clean))
    sub = os.path.join(setrepo, "src"); os.makedirs(sub)
    check("ugyanaz alkonyvtarbol (a rev-parse abszolut utat ad): BLOKK",
          blocks_cwd(GPUSH + " origin munkaag", sub))
    inc = _repo("inc", True)
    with open(os.path.join(_td, "extra.cfg"), "w") as fh:
        fh.write("[core]\n\thooksPath = /tmp/nowhere\n")
    _git(["config", "include.path", os.path.join(_td, "extra.cfg")], inc)
    check("include.path-on at huzott hooksPath mashova: BLOKK", blocks_cwd(GPUSH + " origin munkaag", inc))
    copied = _repo("copied", True)
    _write_dispatcher(os.path.join(_td, "copied-hooks"))
    _git(["config", "core.hooksPath", os.path.join(_td, "copied-hooks")], copied)
    check("masik konyvtarba MASOLT dispatcher: a konyvtar szamit, nem a jelolo sor, BLOKK",
          blocks_cwd(GPUSH + " origin munkaag", copied))
    # Fail-closed ag (Szotasz, PR #1957 delta-review, a tulelo mutans: "olvashatatlan pre-push =
    # nincs telepitve"): ha a telepitett pre-push NEM olvashato, a kapu nem tudja, futnanak-e a
    # push-kapuk, tehat tilt. Az indokot is kitujuk, hogy ezt az agat merje, ne a "mashova mutat"-ot.
    unread = _repo("unread", True)
    _git(["config", "core.hooksPath", "/tmp/nowhere"], unread)
    _pp = os.path.join(unread, ".git", "hooks", "pre-push")
    os.chmod(_pp, 0)
    if os.access(_pp, os.R_OK):
        # root a 000-s fajlt is olvassa: itt az olvashatatlan pre-push nem allithato elo.
        print("  [NEM MERHETO] olvashatatlan pre-push: a futtato root, a 000-s fajl is olvashato")
    else:
        try:
            gate.check_bash(GPUSH + " origin munkaag", cwd=unread)
            _why = None
        except Blocked as e:
            _why = str(e)
        check("olvashatatlan pre-push (chmod 000) + hooksPath mashova: fail-closed BLOKK, "
              "az olvashatatlan-ag indokaval",
              _why is not None and "nem olvashato" in _why)
    print("NEGATIV kontroll -- hooksPath, ami NEM kapcsolja ki a kapukat (Szotasz, PR #1957):")
    own = _repo("own", True)
    _git(["config", "core.hooksPath", os.path.join(own, ".git", "hooks")], own)
    check("hooksPath a SAJAT .git/hooks-ra (abszolut): a kapuk futnak, szabad",
          not blocks_cwd(GPUSH + " origin munkaag", own))
    subown = os.path.join(own, "src"); os.makedirs(subown)
    check("ugyanaz alkonyvtarbol: szabad", not blocks_cwd(GPUSH + " origin munkaag", subown))
    ownrel = _repo("ownrel", True)
    _git(["config", "core.hooksPath", ".git/hooks"], ownrel)
    check("hooksPath a sajat .git/hooks-ra (relativ): szabad",
          not blocks_cwd(GPUSH + " origin munkaag", ownrel))
    husky = _repo("husky", False)
    os.makedirs(os.path.join(husky, ".husky", "_"))
    _git(["config", "core.hooksPath", ".husky/_"], husky)
    check("husky repo, a kapuk sosem voltak telepitve: szabad",
          not blocks_cwd(GPUSH + " origin munkaag", husky))
    nogate = _repo("nogate", False)
    _git(["config", "core.hooksPath", "/tmp/nowhere"], nogate)
    check("kapuk nelkuli repo, hooksPath barhova: nincs mit kikapcsolni, szabad",
          not blocks_cwd(GPUSH + " origin munkaag", nogate))
    check("hooksPath nincs, dispatcher sincs (az eldobhato repo): szabad",
          not blocks_cwd(GPUSH + " origin munkaag", ISO))
finally:
    shutil.rmtree(_td, ignore_errors=True)
print("NEGATIV kontroll -- olvasas es visszaallitas szabad:")
check("git config core.hooksPath (csak olvasas, a kulcs egyedul)", not blocks("git config core.hooksPath"))
check("git config --global core.hooksPath (olvasas)", not blocks("git config --global core.hooksPath"))
check("git config get core.hooksPath", not blocks("git config get core.hooksPath"))
check("git config --list | grep hooksPath", not blocks("git config --list | grep hooksPath"))
check("find .git/hooks -name '15-*' (csak keres)", not blocks("find .git/hooks -name '15-*'"))
check("cat .git/config", not blocks("cat .git/config"))
check("grep hooksPath .git/config", not blocks("grep hooksPath .git/config"))
check("git config --get core.hooksPath", not blocks("git config --get core.hooksPath"))
check("git config --unset core.hooksPath (visszaallitas)", not blocks("git config --unset core.hooksPath"))
check("git config user.name (mas kulcs)", not blocks("git config user.name Dev"))
check("cat .git/hooks/pre-push", not blocks("cat .git/hooks/pre-push"))
check("ls .git/hooks/pre-push.d", not blocks("ls -la .git/hooks/pre-push.d"))
check("grep a hook tartalmaban", not blocks("grep -n exit .git/hooks/pre-push"))
check("chmod mas helyen", not blocks("chmod +x scripts/my-tool.sh"))
check("sima git commit", not blocks("git commit -m x"))

print("NEGATIV kontroll -- a sima munkaag-push tovabbra is szabad:")
check("git push origin munkaag", not blocks_iso(GPUSH + " origin munkaag"))
check("git push --verify (a hook BEkapcsolasa)", not blocks_iso(GPUSH + " --verify origin munkaag"))
check("git commit --no-verify NEM push (a pre-commit a CI-vel egyutt kapu)",
      not blocks("git commit --no-verify -m x"))

print()
print("POZITIV kontroll -- lathatosag-valtas (gh):")
check("gh repo edit --visibility public", blocks("gh repo edit o/r --visibility public"))
check("gh repo edit --visibility=public", blocks("gh repo edit o/r --visibility=public"))
check("gh repo edit --visibility internal", blocks("gh repo edit o/r --visibility internal"))
check("gh repo edit --visibility PUBLIC (nagybetu)", blocks("gh repo edit o/r --visibility PUBLIC"))
check("gh repo edit --visibility $V (nem eldonthetо)", blocks('gh repo edit o/r --visibility "$V"'))
check("gh -R o/r repo edit --visibility public", blocks("gh -R o/r repo edit --visibility public"))
check("env GH_TOKEN=x gh repo edit ... public (burkolt)",
      blocks("env GH_TOKEN=x gh repo edit o/r --visibility public"))
check("gh repo create --public", blocks("gh repo create nev --public"))
check("gh repo create --internal", blocks("gh repo create nev --internal"))
check("gh api -X PATCH repos/o/r -F private=false",
      blocks("gh api -X PATCH repos/o/r -F private=false"))
check("gh api --method PATCH /repos/o/r -f visibility=public",
      blocks("gh api --method PATCH /repos/o/r -f visibility=public"))
check("gh api repos/o/r -f private=false (modszer nelkul = POST)",
      blocks("gh api repos/o/r -f private=false"))
check("gh api -X PATCH repos/o/r --input body.json (torzs nem lathato)",
      blocks("gh api -X PATCH repos/o/r --input body.json"))
check("gh api -XPATCH repos/o/r -Fprivate=false (egybeirt rovid kapcsolok, Sam 7.)",
      blocks("gh api -XPATCH repos/o/r -Fprivate=false"))
check("gh api repos/o/r -Fvisibility=public (egybeirt, modszer nelkul)",
      blocks("gh api repos/o/r -Fvisibility=public"))
check("gh api -X=PATCH repos/o/r -f private=false", blocks("gh api -X=PATCH repos/o/r -f private=false"))
check("gh api -XGET repos/o/r (egybeirt GET szabad)", not blocks("gh api -XGET repos/o/r"))
check("gh api ... -F 'private=false' (idezett, szokoz nelkul)",
      blocks("gh api -X PATCH repos/o/r -F 'private=false'"))
print("NEGATIV kontroll -- ami nem tesz semmit nyilvanossa:")
check("gh repo edit --visibility private (biztonsagos irany)",
      not blocks("gh repo edit o/r --visibility private"))
check("gh repo edit --description", not blocks("gh repo edit o/r --description x"))
check("gh repo create --private", not blocks("gh repo create nev --private"))
check("gh api repos/o/r (GET)", not blocks("gh api repos/o/r"))
check("gh api repos/o/r/pulls (olvasas)", not blocks("gh api repos/o/r/pulls"))
check("gh api -X PATCH repos/o/r -f description=x (nem lathatosag)",
      not blocks("gh api -X PATCH repos/o/r -f description=x"))
check("gh api -X PATCH repos/o/r/pulls/5 -f private=false (nem a repo vegpontja)",
      not blocks("gh api -X PATCH repos/o/r/pulls/5 -f body=x"))
check("gh pr view", not blocks("gh pr view 12"))
print("KIMONDOTT KORLAT -- amit a kapu szandekosan nem lat:")
# Az idezett, SZOKOZT tartalmazo karakterlanc a kapu elvei szerint adat, nem parancs
# (ba856d56): a GraphQL-torzs ilyen. Ezt a kapu sosem fogta; a hatar ugyanaz, mint az
# egyeb idezett szovegeknel. A gyakorlati vedelem a repo-szintu push-kapu (git hook)
# es a hozzaferes, nem a parancs-szoveg elemzese.
check("gh api graphql idezett torzs NEM latszik",
      not blocks("gh api graphql -f query='mutation { x(visibility: PUBLIC) }'"))

print()
if failed:
    print("%d FAILED: %s" % (len(failed), failed), file=sys.stderr)
    sys.exit(1)
print("Minden destructive-gate szovegkornyezet-teszt zold.")
