#!/usr/bin/env python3
"""Tests for scripts/remote-disk-watch.py (GCHATDISKWATCH1223). Hermetic: a stand-in ssh, no network, tmp directories only."""
import contextlib, importlib.util, io, json, os, sys, tempfile, unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("rdw", os.path.join(HERE, "..", "remote-disk-watch.py"))
rdw = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rdw)

HEADER = "Filesystem     1024-blocks      Used Available Capacity Mounted on\n"
GB = 1024 ** 2  # df -k


def df(free_gb, total_gb=150):
    return HEADER + "/dev/sda1 %d %d %d 8%% /\n" % (total_gb * GB, (total_gb - free_gb) * GB, free_gb * GB)


class ParseDf(unittest.TestCase):
    def test_reads_available_and_total(self):
        self.assertEqual(rdw.parse_df(df(139)), (139, 150))

    def test_anything_else_is_no_measurement(self):
        row = df(139).splitlines()[1]
        for out in ["", "\n", HEADER, row, "hello\n" + row, df(139) + row + "\n", HEADER + "/dev/sda1 1 1 / /\n",
                    HEADER + "/dev/sda1 100 1 -5 8% /\n", HEADER + "none 0 0 0 0% /\n", HEADER + row + " extra\n"]:
            self.assertIsNone(rdw.parse_df(out), out)


class Step(unittest.TestCase):
    def run_steps(self, readings, start=1_000_000, gap=3600):
        """Each reading is the free GB, or None for a failed measurement. -> [(kind of recipients, text), ...] per run."""
        state, out = {}, []
        for i, free in enumerate(readings):
            state, messages = rdw.step(state, None if free is None else (free, 150), start + i * gap, "Chat", 40, 20)
            out.append([("owner" if owner else "agent", text) for text, owner in messages])
        return state, out

    def told(self, readings, **kw):
        return [[who for who, _ in run] for run in self.run_steps(readings, **kw)[1]]

    def test_the_thresholds(self):
        self.assertEqual(self.told([40]), [[]])
        self.assertEqual(self.told([39.9]), [["agent"]])
        self.assertEqual(self.told([20]), [["agent"]])
        self.assertEqual(self.told([19.9]), [["owner"]])

    def test_a_warning_is_told_once_and_ends_only_above_the_margin(self):
        self.assertEqual(self.told([139, 39, 38, 41, 49, 50, 60]), [[], ["agent"], [], [], [], ["agent"], []])

    def test_crit_goes_to_the_owner_every_hour_and_so_does_its_end(self):
        self.assertEqual(self.told([39, 15, 15, 15, 55]), [["agent"], ["owner"], ["owner"], ["owner"], ["owner"]])
        self.assertEqual(self.told([15, 30, 55]), [["owner"], [], ["owner"]], "through the warn band too")
        self.assertEqual(self.told([15, 15], gap=600), [["owner"], []], "not at every run")
        self.assertEqual(self.told([15, 15], gap=3590), [["owner"], ["owner"]], "an hourly run may start a little early")

    def test_the_owner_hears_of_the_end_only_after_a_crit(self):
        self.assertEqual(self.told([15, 55, 39, 55]), [["owner"], ["owner"], ["agent"], ["agent"]])

    def test_two_failures_in_a_row_are_an_alert_one_is_not(self):
        self.assertEqual(self.told([None, 139, None, 139]), [[], [], [], []])
        state, out = self.run_steps([139, None, None, None, 139, 139])
        self.assertEqual([[w for w, _ in r] for r in out], [[], [], ["agent"], [], ["agent"], []])
        self.assertIn("nem mérhető, 2 mérés óta", out[2][0][1])
        self.assertIn("ismét mérhető", out[4][0][1])
        self.assertNotIn("blind", state)

    def test_a_long_outage_is_told_once_a_day(self):
        told = self.told([None] * 50)
        self.assertEqual([i for i, r in enumerate(told) if r], [1, 25, 49])

    def test_a_failure_keeps_the_level(self):
        state, _ = self.run_steps([39, None])
        self.assertEqual(state["level"], "warn")
        self.assertEqual(self.told([39, None, 38]), [["agent"], [], []])

    def test_the_texts(self):
        texts = [r[0][1] for r in self.run_steps([39, 12.34, 55])[1]]
        self.assertEqual(texts[0], "Figyelem, Chat: 39 GB szabad a lemezen (150 GB-ból, küszöb 40 GB).")
        self.assertTrue(texts[1].startswith("SÜRGŐS, Chat: csak 12.3 GB szabad a lemezen (150 GB-ból, küszöb 20 GB)."))
        self.assertEqual(texts[2], "Chat, lemez: ismét rendben, 55 GB szabad (150 GB-ból).")


class Main(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.state = os.path.join(self.dir.name, "state.json")
        self.ssh = os.path.join(self.dir.name, "ssh")
        self.sent = []
        self.agent_ok = self.owner_ok = True

    def fake_ssh(self, out, code=0):
        with open(self.ssh + ".out", "w") as f:
            f.write(out)
        with open(self.ssh, "w") as f:
            f.write('#!/bin/sh\nfor a in "$@"; do printf "%%s\\n" "$a"; done > "$0.args"\ncat "$0.out"\nexit %d\n' % code)
        os.chmod(self.ssh, 0o755)

    def run_main(self, *extra):
        def agent(text, root):
            self.sent.append(("agent", text))
            return self.agent_ok

        def owner(text, root):
            self.sent.append(("owner", text))
            return self.owner_ok
        self.sent = []
        with mock.patch.object(rdw, "send_agent", agent), mock.patch.object(rdw, "send_owner", owner), \
                contextlib.redirect_stdout(io.StringIO()) as out, contextlib.redirect_stderr(io.StringIO()) as err:
            code = rdw.main(["--host", "chat", "--ssh", self.ssh, "--state", self.state, "--root", self.dir.name, *extra])
        self.output = out.getvalue() + err.getvalue()
        return code, [who for who, _ in self.sent]

    def saved(self):
        with open(self.state) as f:
            return json.load(f)

    def test_the_ssh_call_is_one_df_and_never_asks(self):
        self.fake_ssh(df(139))
        self.assertEqual(self.run_main("--ssh-config", "/x/cfg", "--path", "/data"), (0, []))
        with open(self.ssh + ".args") as f:
            self.assertEqual(f.read().splitlines(), ["-F", "/x/cfg", "-o", "BatchMode=yes", "-o", "ConnectTimeout=20", "chat", "LC_ALL=C df -Pk /data"])

    def test_an_ssh_error_or_an_empty_answer_is_a_failure(self):
        for out, code in [("", 0), ("", 255), (df(139), 1)]:
            with contextlib.suppress(FileNotFoundError):
                os.remove(self.state)
            self.fake_ssh(out, code)
            self.assertEqual(self.run_main(), (1, []))
            self.assertEqual(self.run_main(), (1, ["agent"]), (out, code))
        self.ssh = "/nonexistent/ssh"
        self.assertEqual(self.run_main()[0], 1)

    def test_a_hanging_ssh_is_a_failure(self):
        with open(self.ssh, "w") as f:
            f.write("#!/bin/sh\nexec sleep 30\n")
        os.chmod(self.ssh, 0o755)
        with mock.patch.object(rdw, "SSH_TIMEOUT_S", 0.2):
            self.assertEqual(self.run_main(), (1, []))

    def test_a_crit_tells_both_and_a_failed_send_is_tried_again(self):
        self.fake_ssh(df(10))
        self.owner_ok = False
        self.assertEqual(self.run_main(), (1, ["agent", "owner"]))
        self.assertFalse(os.path.exists(self.state))
        self.owner_ok = True
        self.assertEqual(self.run_main(), (0, ["agent", "owner"]))
        self.assertEqual(self.saved()["level"], "crit")
        self.assertEqual(self.run_main(), (0, []))

    def test_a_failed_blind_alert_is_tried_again(self):
        self.fake_ssh("", 255)
        self.run_main()
        self.agent_ok = False
        self.assertEqual(self.run_main(), (1, ["agent"]))
        self.assertEqual(self.saved()["blind"], {"failures": 2, "alerted_at": 0})
        self.agent_ok = True
        self.assertEqual(self.run_main(), (1, ["agent"]))
        self.assertEqual(self.run_main(), (1, []))

    def test_a_failed_daily_repeat_does_not_forget_the_first_alert(self):
        self.fake_ssh("", 255)
        with open(self.state, "w") as f:
            json.dump({"level": "ok", "blind": {"failures": 30, "alerted_at": 1000}}, f)
        self.agent_ok = False
        self.assertEqual(self.run_main(), (1, ["agent"]))
        self.assertEqual(self.saved()["blind"], {"failures": 31, "alerted_at": 1000})
        self.agent_ok = True
        self.fake_ssh(df(139))
        self.assertEqual(self.run_main(), (0, ["agent"]), "the end of the outage is told")

    def test_the_default_thresholds(self):
        for free, who in [(40, []), (39, ["agent"]), (20, []), (19, ["agent", "owner"])]:
            self.fake_ssh(df(free))
            self.assertEqual(self.run_main(), (0, who), free)

    def test_a_dry_run_sends_and_saves_nothing(self):
        self.fake_ssh(df(10))
        self.assertEqual(self.run_main("--dry-run"), (0, []))
        self.assertIn("[agent+owner] SÜRGŐS", self.output)
        self.assertFalse(os.path.exists(self.state))

    def test_bad_arguments_are_refused(self):
        self.fake_ssh(df(139))
        for extra in [("--host", "-oProxyCommand=x"), ("--host", "a b"), ("--path", "/;id"), ("--path", "/$(id)"), ("--path", "data"),
                      ("--path", "/x\n"), ("--warn-gb", "20"), ("--crit-gb", "0")]:
            with self.assertRaises(SystemExit, msg=extra):
                self.run_main("=".join(extra))
        self.assertFalse(os.path.exists(self.ssh + ".args"))


class Send(unittest.TestCase):
    def test_the_agent_message_and_its_failures(self):
        with tempfile.TemporaryDirectory() as root:
            self.assertFalse(rdw.send_agent("x", root), "no token file")
            os.mkdir(os.path.join(root, "store"))
            with open(os.path.join(root, "store", ".dashboard-token"), "w") as f:
                f.write("tok\n")
            answer = mock.MagicMock()
            answer.__enter__.return_value.status = 200
            with mock.patch.object(rdw.urllib.request, "urlopen", return_value=answer) as call:
                self.assertTrue(rdw.send_agent("szöveg", root))
            req = call.call_args[0][0]
            self.assertEqual(json.loads(req.data), {"from": "marveen", "to": "marveen", "content": "[GCHATDISKWATCH1223] szöveg"})
            self.assertEqual(req.get_header("Authorization"), "Bearer tok")
            with mock.patch.object(rdw.urllib.request, "urlopen", side_effect=OSError):
                self.assertFalse(rdw.send_agent("x", root))

    def test_the_owner_message_is_notify_sh(self):
        with tempfile.TemporaryDirectory() as root:
            self.assertFalse(rdw.send_owner("x", root), "no notify.sh")
            os.mkdir(os.path.join(root, "scripts"))
            path = os.path.join(root, "scripts", "notify.sh")
            for code, ok in [(0, True), (1, False)]:
                with open(path, "w") as f:
                    f.write('#!/bin/sh\nprintf "%%s" "$1" > "$0.got"\nexit %d\n' % code)
                os.chmod(path, 0o755)
                self.assertEqual(rdw.send_owner("két szó", root), ok)
            with open(path + ".got") as f:
                self.assertEqual(f.read(), "két szó")


if __name__ == "__main__":
    unittest.main()
