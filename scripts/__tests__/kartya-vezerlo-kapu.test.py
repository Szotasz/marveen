#!/usr/bin/env python3
"""Test the control/bidi gate of scripts/kartya-es-ertesites.py (KANBANTEXTBIDI1203).

A kartya cime, leirasa es a komment a gazda tablajan jelenik meg. Egy iranyvalto (bidi) vezerlo
(pl. U+202E) ott atrendezi a szoveget; egy vezerlokarakter (a sortores, a tab es a kocsivissza
kivetelevel) nem valo bele. Az eszkoz KOZVETLENUL SQLite-ba ir, tehat a dashboard route-janak
szabalya nem fedi: ezert itt is all a kapu, ugyanazzal a halmazzal (a ket halmazt a
src/__tests__/board-text-parity.test.ts minden kodponton osszeveti).

Amit ez a teszt ALLIT:
  1. komment, letrehozott kartya cime/leirasa, a mozgato ag cime/leirasa: MEGTAGADVA, iras NELKUL;
  2. a dry-run ag UGYANUGY megtagad (paritas);
  3. a hibauzenet megnevezi a mezot es a kodpontot (a flotta ebbol javit);
  4. a sortores es a tab atmegy (nincs uj hamis pozitiv).
A tilto karaktereket chr()-rel epitjuk, hogy a forrasban se alljon nyers bidi-karakter.

Run:  python3 scripts/__tests__/kartya-vezerlo-kapu.test.py
Exit 0 = all pass; non-zero = a failure (message on stderr).
"""
import tmp_scratch  # noqa: F401  (scratch TMPDIR, removed at exit)
import os, sqlite3, subprocess, sys, tempfile, time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
SCRIPT = os.path.join(ROOT, 'scripts', 'kartya-es-ertesites.py')
SANDBOX_ROOT = tempfile.mkdtemp(prefix='kartya-vezerlo-sandbox-')
DB_PATH = None
FAILS = []
RLO, ESC, RLI = chr(0x202E), chr(0x1B), chr(0x2067)


def check(name, cond, detail=''):
    print(('PASS  ' if cond else 'FAIL  ') + name + (('  -- ' + detail) if detail and not cond else ''))
    if not cond:
        FAILS.append(name)


def fresh_db(path):
    db = sqlite3.connect(path)
    db.executescript('''
      CREATE TABLE kanban_cards (id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT,
        status TEXT NOT NULL DEFAULT 'planned'
          CHECK(status IN ('planned','in_progress','testing','waiting','done')),
        assignee TEXT,
        priority TEXT NOT NULL DEFAULT 'normal'
          CHECK(priority IN ('low','normal','high','urgent')),
        project TEXT, due_date INTEGER, sort_order REAL NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER,
        parent_id TEXT, dispatched_at INTEGER);
      CREATE TABLE kanban_comments (id INTEGER PRIMARY KEY AUTOINCREMENT, card_id TEXT NOT NULL,
        author TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE agent_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, from_agent TEXT NOT NULL,
        to_agent TEXT NOT NULL, content TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
        result TEXT, created_at INTEGER NOT NULL, delivered_at INTEGER, completed_at INTEGER);
    ''')
    db.commit(); db.close()


def seed(card_id, description=None):
    db = sqlite3.connect(DB_PATH)
    now = int(time.time())
    db.execute('INSERT INTO kanban_cards (id,title,description,status,assignee,priority,created_at,updated_at)'
               ' VALUES (?,?,?,?,?,?,?,?)', (card_id, f'teszt {card_id}', description, 'planned', 'boni', 'normal', now, now))
    db.commit(); db.close()


def write_tmp(text):
    d = tempfile.mkdtemp(prefix='kartya-v-')
    p = os.path.join(d, 'f.txt')
    with open(p, 'w', encoding='utf-8') as f:
        f.write(text)
    return p


def run(args):
    env = dict(os.environ)
    env['KARTYA_DB'] = DB_PATH
    env['CLAUDECLAW_ROOT'] = SANDBOX_ROOT
    return subprocess.run([sys.executable, SCRIPT, *args], capture_output=True, text=True, env=env, timeout=30)


def q(sql, *params):
    db = sqlite3.connect(DB_PATH)
    r = db.execute(sql, params).fetchall()
    db.close()
    return r


def refused(name, r, field, cp):
    out = r.stdout + r.stderr
    check(f'{name}: MEGTAGADVA', r.returncode != 0 and 'MEGTAGADVA' in out, f'rc={r.returncode} {out[:200]}')
    check(f'{name}: a mezo ({field}) es a kodpont ({cp}) a hibauzenetben', field in out and cp in out, out[:300])


def main():
    global DB_PATH
    d = tempfile.mkdtemp(prefix='kartya-vezerlo-db-')
    DB_PATH = os.path.join(d, 'test.db')
    fresh_db(DB_PATH)

    # 1. komment RLO-val: elo es dry-run ag is megtagad, sor nem keletkezik
    seed('VEZ1')
    for extra in ((), ('--dry-run',)):
        r = run(['--id', 'VEZ1', '--comment-file', write_tmp(f'rendben {RLO}forditva'), '--author', 'Boni', *extra])
        refused(f'komment RLO {"dry-run" if extra else "elo"}', r, 'komment', 'U+202E')
    check('a megtagadott komment NEM keletkezett meg', q('SELECT COUNT(*) FROM kanban_comments WHERE card_id=?', 'VEZ1')[0][0] == 0)

    # 2. komment ESC-pel (ANSI-szin): a C0 vezerlo is tiltott
    r = run(['--id', 'VEZ1', '--comment-file', write_tmp(f'piros {ESC}[31mszoveg'), '--author', 'Boni'])
    refused('komment ESC', r, 'komment', 'U+001B')

    # 3. komment sortoressel es tabbal: atmegy, es bekerul
    r = run(['--id', 'VEZ1', '--comment-file', write_tmp('első sor\n\tmásodik sor'), '--author', 'Boni'])
    check('sortores es tab atmegy', r.returncode == 0, f'rc={r.returncode} {r.stderr[:200]}')
    check('a sortoreses komment bekerult', q('SELECT COUNT(*) FROM kanban_comments WHERE card_id=?', 'VEZ1')[0][0] == 1)

    # 4. mozgato ag: cim es leiras, elo es dry-run ag, a kartya valtozatlan
    seed('VEZ2', 'régi leírás')
    for extra in ((), ('--dry-run',)):
        tag = 'dry-run' if extra else 'elo'
        r = run(['--id', 'VEZ2', '--comment-file', write_tmp('cím csere'), '--author', 'Boni',
                 '--title', f'VEZ2 új{RLI} cím', *extra])
        refused(f'mozgato cim RLI {tag}', r, 'cim', 'U+2067')
        r = run(['--id', 'VEZ2', '--comment-file', write_tmp('leírás csere'), '--author', 'Boni',
                 '--desc-file', write_tmp(f'új leírás {RLO}'), *extra])
        refused(f'mozgato leiras RLO {tag}', r, 'leiras', 'U+202E')
    check('a mozgatott kartya valtozatlan', q('SELECT title, description FROM kanban_cards WHERE id=?', 'VEZ2')
          == [('teszt VEZ2', 'régi leírás')])
    check('a mozgato ag megtagadott hivasai kommentet sem irtak', q('SELECT COUNT(*) FROM kanban_comments WHERE card_id=?', 'VEZ2')[0][0] == 0)

    # 5. letrehozo ag: cim es leiras, dry-run es elo, kartya nem keletkezik
    for extra in (('--dry-run',), ()):
        tag = 'dry-run' if extra else 'elo'
        r = run(['--id', 'VEZ3', '--assignee', 'boni', '--title', f'VEZ3 cím{RLO}', '--author', 'Boni',
                 '--no-msg', '--nincs-ertesites-szandekos', *extra])
        refused(f'letrehozo cim RLO {tag}', r, 'cim', 'U+202E')
        r = run(['--id', 'VEZ3', '--assignee', 'boni', '--title', 'VEZ3 cím', '--author', 'Boni',
                 '--desc-file', write_tmp(f'leírás {ESC}x'), '--no-msg', '--nincs-ertesites-szandekos', *extra])
        refused(f'letrehozo leiras ESC {tag}', r, 'leiras', 'U+001B')
    check('a megtagadott kartya NEM keletkezett meg', q('SELECT COUNT(*) FROM kanban_cards WHERE id=?', 'VEZ3')[0][0] == 0)

    if FAILS:
        print(f'\n{len(FAILS)} FAIL', file=sys.stderr)
        sys.exit(1)
    print('\nall pass')


if __name__ == '__main__':
    main()
