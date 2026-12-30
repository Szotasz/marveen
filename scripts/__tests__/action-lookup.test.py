#!/usr/bin/env python3
"""Behaviour tests for scripts/action-lookup.py (#2838).

Run: python3 scripts/__tests__/action-lookup.test.py

Every test builds its own temp install root (store/claudeclaw.db, a git repo
under a projects dir) and passes --root / --projects, so the live database
and the live repos are never touched.
"""
import contextlib
import importlib.util
import io
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SCRIPT = os.path.join(ROOT, "scripts", "action-lookup.py")

spec = importlib.util.spec_from_file_location("action_lookup", SCRIPT)
al = importlib.util.module_from_spec(spec)
spec.loader.exec_module(al)

UNTIL = "2026-09-25 07:00"
T_END = al.parse_local(UNTIL)
T_APPROVE = al.parse_local("2026-09-24 20:33")
T_LIVE = al.parse_local("2026-09-24 20:37")
T_LATE = al.parse_local("2026-09-25 07:45")  # after the cutoff
T_OLD = al.parse_local("2026-09-10 12:00")   # outside the 3 day window

FAKE_TOKEN = "sk-ant-" + "A1b2C3d4E5f6G7h8I9j0K1l2"


def build_db(path):
    con = sqlite3.connect(path)
    con.executescript("""
    CREATE TABLE agent_messages (id INTEGER PRIMARY KEY, from_agent TEXT, to_agent TEXT,
        content TEXT, status TEXT, result TEXT, created_at INTEGER);
    CREATE TABLE approvals (id TEXT, agent_id TEXT, category TEXT, action_description TEXT,
        requested_at INTEGER);
    CREATE TABLE kanban_comments (id INTEGER PRIMARY KEY, card_id TEXT, author TEXT,
        content TEXT, created_at INTEGER);
    CREATE TABLE kanban_cards (id TEXT, title TEXT, status TEXT, assignee TEXT,
        created_at INTEGER, updated_at INTEGER);
    CREATE TABLE daily_logs (id INTEGER PRIMARY KEY, agent_id TEXT, date TEXT, content TEXT,
        created_at INTEGER);
    CREATE TABLE memories (id INTEGER PRIMARY KEY, agent_id TEXT, category TEXT, content TEXT,
        created_at INTEGER);
    CREATE TABLE action_log (id INTEGER PRIMARY KEY, created_at INTEGER, type TEXT, agent_id TEXT,
        keys TEXT, summary TEXT, dedup TEXT);
    CREATE TABLE vault_ssh_keys (id INTEGER PRIMARY KEY, name TEXT, private_key TEXT,
        created_at INTEGER);
    """)
    rows = [
        (1310, "main", "web", "[1309] go ahead, deploy 99a09ce", "delivered", None, T_APPROVE),
        (1311, "web", "main", "1310: ELESBEN. 99a09ce, 20:34", "delivered", None, T_LIVE),
        (1312, "web", "main", "status update", "done", "result mentions 99a09ce here", T_LIVE + 60),
        (1425, "main", "web", "please rerun the gate for 99a09ce", "delivered", None, T_LATE),
        (1000, "main", "web", "very old 99a09ce", "delivered", None, T_OLD),
        (1500, "main", "x", "Betűbetöltés javítva", "delivered", None, T_APPROVE - 600),
        (1501, "main", "x", "secret leak 99a09ce " + FAKE_TOKEN, "delivered", None, T_APPROVE - 300),
    ]
    con.executemany("INSERT INTO agent_messages VALUES (?,?,?,?,?,?,?)", rows)
    con.execute("INSERT INTO approvals VALUES ('ap1','main','email_send','Mail about 99a09ce',?)", (T_APPROVE - 100,))
    con.execute("INSERT INTO kanban_comments VALUES (1,'c1','main','comment 99a09ce',?)", (T_APPROVE - 90,))
    con.execute("INSERT INTO kanban_cards VALUES ('c1','Card 99a09ce','done','main',?,?)", (T_APPROVE - 80, T_APPROVE - 80))
    con.execute("INSERT INTO daily_logs VALUES (1,'main','2026-09-24','log 99a09ce',?)", (T_APPROVE - 70,))
    con.execute("INSERT INTO memories VALUES (1,'main','hot','memory 99a09ce',?)", (T_APPROVE - 60,))
    con.execute("INSERT INTO action_log VALUES (1,?,'git_main',NULL,'{\"sha\": \"99a09ce\"}','merge feat: 99a09ce','r1')",
                (T_APPROVE - 50,))
    con.execute("INSERT INTO action_log VALUES (2,?,'mail_sent','main','{\"message_id\": \"<m-77@example.com>\"}',"
                "'mail to a@example.com: Hello',NULL)", (T_APPROVE - 40,))
    con.execute("INSERT INTO vault_ssh_keys VALUES (1,'k','99a09ce-VAULTSECRET',?)", (T_APPROVE,))
    con.commit()
    con.close()


class ActionLookupTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="action-lookup-test-")
        cls.root = os.path.join(cls.tmp, "root")
        cls.projects = os.path.join(cls.tmp, "projects")
        os.makedirs(os.path.join(cls.root, "store"))
        build_db(os.path.join(cls.root, "store", "claudeclaw.db"))
        # A token file that must never be read.
        with open(os.path.join(cls.root, "store", ".dashboard-token"), "w") as fh:
            fh.write("99a09ce-DASHTOKEN\n")
        repo = os.path.join(cls.projects, "site")
        os.makedirs(repo)
        with open(os.path.join(repo, "README.md"), "w", encoding="utf-8") as fh:
            fh.write("site\n")
        env = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1",
                   GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@example.com",
                   GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@example.com",
                   GIT_AUTHOR_DATE="@%d +0200" % int(T_APPROVE - 1200),
                   GIT_COMMITTER_DATE="@%d +0200" % int(T_APPROVE - 1200))
        run = lambda *a: subprocess.run(["git", "-C", repo] + list(a), env=env, check=True,
                                        capture_output=True)
        run("init", "-q", "-b", "main")
        run("add", "README.md")
        run("commit", "-q", "-m", "Font fallback calibrated gitkeyword")

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def run_cli(self, *args, projects=True, root=None, env=None):
        extra = ["--projects", projects if isinstance(projects, str) else self.projects] if projects else []
        p = subprocess.run([sys.executable, SCRIPT, *args, "--root", root or self.root, *extra],
                           capture_output=True, text=True, env=env)
        return p.returncode, p.stdout, p.stderr

    def test_sha_found_in_every_db_source(self):
        code, out, _ = self.run_cli("99a09ce", "--until", UNTIL)
        self.assertEqual(code, 0)
        self.assertIn("#1310 main->web", out)
        self.assertIn("#1311 web->main", out)
        for src in ("approvals", "kanban_comments", "kanban_cards", "daily_logs",
                    "memories", "agent_messages.result", "action_log"):
            self.assertIn("| %s |" % src, out, src)

    def test_action_log_key_only_hit(self):
        code, out, _ = self.run_cli("m-77@example.com", "--until", UNTIL)
        self.assertEqual(code, 0)
        self.assertIn("| action_log.keys | #2 mail_sent main |", out)

    def test_output_format_sorted_and_marked(self):
        _, out, _ = self.run_cli("99a09ce", "--until", UNTIL)
        lines = out.strip().splitlines()
        times = [l.lstrip("*")[:16] for l in lines]
        self.assertEqual(times, sorted(times))
        for l in lines:
            self.assertRegex(l, r"^\*?\d{4}-\d\d-\d\d \d\d:\d\d \| [^|]+ \| [^|]+ \| .+")
        self.assertTrue(next(l for l in lines if "#1310" in l).startswith("*2026-09-24 20:33"))  # deploy
        self.assertTrue(next(l for l in lines if "#1311" in l).startswith("*2026-09-24 20:37"))  # ELESBEN
        self.assertFalse(next(l for l in lines if "| memories |" in l).startswith("*"))
        # Whole words only: "deployment" and "elesitheto" do not mark.
        self.assertIsNone(al.MARK_RE.search(al.fold("a deployment of 99a09ce, elesitheto")))

    def test_window_excludes_old_rows(self):
        _, out, _ = self.run_cli("99a09ce", "--until", UNTIL)
        self.assertNotIn("#1000", out)
        _, out, _ = self.run_cli("99a09ce", "--until", UNTIL, "--days", "30")
        self.assertIn("#1000", out)

    def test_git_log_and_reflog_only_with_projects(self):
        code, out, _ = self.run_cli("gitkeyword", "--until", UNTIL)
        self.assertEqual(code, 0)
        self.assertIn("| git | site@", out)
        self.assertIn("| reflog | site:", out)
        # Without --projects only the install root is searched (it has no repo here).
        self.assertEqual(self.run_cli("gitkeyword", "--until", UNTIL, projects=False)[0], 1)

    def test_secrets_not_read_and_redacted(self):
        _, out, _ = self.run_cli("99a09ce", "--until", UNTIL, "--days", "30")
        self.assertNotIn("VAULTSECRET", out)
        self.assertNotIn("DASHTOKEN", out)
        self.assertNotIn(FAKE_TOKEN, out)
        self.assertIn("#1501", out)
        self.assertIn("[REDACTED]", out)

    def test_redaction_shapes(self):
        for secret in ("sk_live_" + "A1b2C3d4E5f6G7h8I9j0", "sk_test_" + "A1b2C3d4E5f6G7h8I9j0",
                       "whsec_" + "A1b2C3d4E5f6G7h8I9j0",
                       "eyJhbGciOiJIUzI1NiJ9" + ".eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXBhcnQ"):
            self.assertEqual(al.redact("x %s y" % secret), "x [REDACTED] y", secret)

    def test_token_cut_by_excerpt_window_is_redacted(self):
        # The excerpt window (key + 77 chars) ends 9 chars into the token: "ghp_A1b2C" alone is
        # under the 20-char minimum, so only redacting before the cut catches it.
        tok = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4"
        text = "cutkey " + "w" * 66 + " " + tok + " tail" * 40
        hits = al.Hits("cutkey", 0, 2e9)
        hits.add(1e9, "t", "1", text)
        ex = hits.items[0][4]
        self.assertIn("cutkey", ex)
        self.assertNotIn("ghp_A1", ex)
        # Key inside a redacted token: the hit is kept, the token is not shown.
        hits = al.Hits(al.fold("C3d4E5f6"), 0, 2e9)
        hits.add(1e9, "t", "1", "note " + tok)
        self.assertEqual(len(hits.items), 1)
        self.assertNotIn("C3d4E5f6", hits.items[0][4])

    def test_unreadable_or_missing_db_is_an_error(self):
        junk_root = os.path.join(self.tmp, "junkroot")
        os.makedirs(os.path.join(junk_root, "store"))
        with open(os.path.join(junk_root, "store", "claudeclaw.db"), "wb") as fh:
            fh.write(b"this is not a sqlite database" * 100)
        code, _, err = self.run_cli("99a09ce", "--until", UNTIL, root=junk_root, projects=False)
        self.assertEqual(code, 2)
        self.assertIn("DatabaseError", err)
        missing_root = os.path.join(self.tmp, "nodbroot")
        os.makedirs(missing_root)
        code, _, err = self.run_cli("99a09ce", "--until", UNTIL, root=missing_root, projects=False)
        self.assertEqual(code, 2)
        self.assertIn("no database", err)

    def test_git_failure_is_an_error_naming_the_repo(self):
        empty_bin = os.path.join(self.tmp, "empty-bin")
        os.makedirs(empty_bin, exist_ok=True)
        code, _, err = self.run_cli("gitkeyword", "--until", UNTIL, env=dict(os.environ, PATH=empty_bin))
        self.assertEqual(code, 2)
        self.assertIn(os.path.join(self.projects, "site"), err)
        broken = os.path.join(self.tmp, "broken-projects")
        os.makedirs(os.path.join(broken, "brokenrepo"))
        with open(os.path.join(broken, "brokenrepo", ".git"), "w") as fh:
            fh.write("gitdir: /nonexistent/gitdir\n")
        code, _, err = self.run_cli("gitkeyword", "--until", UNTIL, projects=broken)
        self.assertEqual(code, 2)
        self.assertIn("brokenrepo", err)

    def test_exit_codes(self):
        self.assertEqual(self.run_cli("nosuchkey", "--until", UNTIL)[0], 1)
        self.assertEqual(self.run_cli("99a09ce", "--until", "yesterday")[0], 2)
        self.assertEqual(self.run_cli("   ")[0], 2)

    def test_max_keeps_newest(self):
        code, out, err = self.run_cli("99a09ce", "--until", UNTIL, "--max", "2")
        self.assertEqual(code, 0)
        self.assertEqual(len(out.strip().splitlines()), 2)
        self.assertIn("omitted", err)

    def test_accent_insensitive_both_sides(self):
        _, out, _ = self.run_cli("betűbetöltés", "--until", UNTIL)
        self.assertIn("#1500", out)
        _, out, _ = self.run_cli("BETUBETOLTES", "--until", UNTIL)
        self.assertIn("#1500", out)

    def test_mutant_without_accent_folding_misses(self):
        # Mutant: fold() only lowercases. The same search must then lose the hit.
        db = os.path.join(self.root, "store", "claudeclaw.db")
        orig = al.fold
        try:
            al.fold = lambda s: s.casefold()
            hits = al.Hits(al.fold("BETUBETOLTES"), T_END - 3 * 86400, T_END)
            al.search_db(db, hits)
            self.assertEqual([h for h in hits.items if "#1500" in h[3]], [])
        finally:
            al.fold = orig
        hits = al.Hits(al.fold("BETUBETOLTES"), T_END - 3 * 86400, T_END)
        al.search_db(db, hits)
        self.assertTrue([h for h in hits.items if "#1500" in h[3]])

    def test_until_cutoff_matters(self):
        _, out, _ = self.run_cli("99a09ce", "--until", UNTIL)
        self.assertNotIn("#1425", out)
        _, out, _ = self.run_cli("99a09ce", "--until", "2026-09-25 08:00")
        self.assertIn("#1425", out)
        # Mutant: the window end pushed a day later. The same call must then show 1425.
        argv = ["99a09ce", "--until", UNTIL, "--root", self.root]
        orig = al.parse_local
        try:
            al.parse_local = lambda s: orig(s) + 86400
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                al.main(argv)
            self.assertIn("#1425", buf.getvalue())
        finally:
            al.parse_local = orig
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            al.main(argv)
        self.assertNotIn("#1425", buf.getvalue())

    def test_live_db_not_opened_for_write(self):
        db = os.path.join(self.root, "store", "claudeclaw.db")
        before = os.stat(db).st_mtime_ns
        self.run_cli("99a09ce", "--until", UNTIL)
        self.assertEqual(os.stat(db).st_mtime_ns, before)
        self.assertFalse(os.path.exists(db + "-journal"))

    def test_db_connection_refuses_writes(self):
        # Pins mode=ro: a write through the connection the script opens must be refused.
        db = os.path.join(self.root, "store", "claudeclaw.db")
        real, probes = sqlite3.connect, []

        def spy(*a, **kw):
            con = real(*a, **kw)
            try:
                con.execute("CREATE TABLE write_probe (a)")
                probes.append("written")
            except sqlite3.OperationalError as e:
                probes.append(str(e))
            return con

        al.sqlite3.connect = spy
        try:
            al.search_db(db, al.Hits("99a09ce", T_END - 86400, T_END))
        finally:
            al.sqlite3.connect = real
        self.assertEqual(len(probes), 1)
        self.assertIn("readonly", probes[0])


if __name__ == "__main__":
    unittest.main(verbosity=2)
