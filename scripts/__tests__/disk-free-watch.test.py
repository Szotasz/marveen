#!/usr/bin/env python3
"""Tests for scripts/disk-free-watch.py (DISKFREEWATCH1027): levels, hysteresis, exit codes."""
import importlib.util, json, os, subprocess, sys, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "..", "disk-free-watch.py")
spec = importlib.util.spec_from_file_location("dfw", SCRIPT)
dfw = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dfw)


def run(prev, free, now, warn=50, crit=20):
    return dfw.decide(prev, free, now, warn, crit)


class Decide(unittest.TestCase):
    def test_levels(self):
        self.assertEqual(dfw.level_of(60, 50, 20), "ok")
        self.assertEqual(dfw.level_of(49.9, 50, 20), "warn")
        self.assertEqual(dfw.level_of(19.9, 50, 20), "crit")
        self.assertEqual(dfw.level_of(20, 50, 20), "warn")

    def test_alerts_only_when_it_gets_worse(self):
        s, k = run({}, 100, 1000)
        self.assertEqual((s["level"], k), ("ok", None))
        s, k = run(s, 45, 1100)
        self.assertEqual((s["level"], k), ("warn", "warn"))
        s, k = run(s, 40, 1200)
        self.assertEqual((s["level"], k), ("warn", None), "still warn: no repeat")
        s, k = run(s, 15, 1300)
        self.assertEqual((s["level"], k), ("crit", "crit"))

    def test_crit_repeats_at_most_hourly(self):
        s, _ = run({}, 10, 1000)
        s, k = run(s, 9, 1000 + dfw.CRIT_REPEAT_S - 1)
        self.assertIsNone(k)
        s, k = run(s, 9, 1000 + dfw.CRIT_REPEAT_S)
        self.assertEqual(k, "crit")
        self.assertEqual(s["alerted_at"], 1000 + dfw.CRIT_REPEAT_S)

    def test_recovery_needs_the_margin_and_is_said_once(self):
        s, _ = run({}, 45, 1000)
        s, k = run(s, 55, 1100)
        self.assertEqual((s["level"], k), ("warn", None), "inside the margin: no flapping")
        s, k = run(s, 50 + dfw.RECOVER_MARGIN_GB, 1200)
        self.assertEqual((s["level"], k), ("ok", "recovered"))
        s, k = run(s, 90, 1300)
        self.assertEqual((s["level"], k), ("ok", None))
        # From crit up to warn: no message, the level stays crit until the margin.
        s, _ = run({}, 10, 2000)
        s, k = run(s, 30, 2100)
        self.assertEqual((s["level"], k), ("crit", None))

    def test_message_names_the_folders_as_du(self):
        t = dfw.message("crit", 12.3, 1800, 50, 20, [("/x/a", 5.0), ("/x/b", None)])
        self.assertIn("KRITIKUS: 12.3 GB", t)
        self.assertIn("du szerint", t)
        self.assertIn("/x/b: nincs meg", t)


class Cli(unittest.TestCase):
    def test_dry_run_writes_state_and_exits_zero(self):
        with tempfile.TemporaryDirectory() as d:
            st = os.path.join(d, "s.json")
            r = subprocess.run([sys.executable, SCRIPT, "--path", d, "--state", st, "--free-gb", "10", "--dry-run"], capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertIn("KRITIKUS", r.stdout)
            self.assertEqual(json.load(open(st))["level"], "crit")
            r = subprocess.run([sys.executable, SCRIPT, "--path", d, "--state", st, "--free-gb", "10", "--dry-run"], capture_output=True, text=True)
            self.assertNotIn("KRITIKUS", r.stdout, "no repeat within the hour")

    def _root(self, d, notify_rc):
        os.makedirs(os.path.join(d, "scripts"))
        os.makedirs(os.path.join(d, "store"))
        n = os.path.join(d, "scripts", "notify.sh")
        with open(n, "w") as f:
            f.write("#!/bin/sh\nexit %d\n" % notify_rc)
        os.chmod(n, 0o755)
        return d

    def test_a_send_that_fails_everywhere_keeps_the_state_and_exits_1(self):
        # Dani 50671 (2): the alert must not be counted as sent when nothing went out.
        with tempfile.TemporaryDirectory() as d:
            root = self._root(d, 1)  # notify.sh fails, and there is no token for the agent message
            st = os.path.join(d, "s.json")
            r = subprocess.run([sys.executable, SCRIPT, "--path", d, "--state", st, "--free-gb", "10", "--root", root], capture_output=True, text=True)
            self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
            self.assertIn("could NOT be sent", r.stderr)
            self.assertFalse(os.path.exists(st), "the state did not move")

    def test_a_send_that_goes_out_on_one_channel_moves_the_state(self):
        with tempfile.TemporaryDirectory() as d:
            root = self._root(d, 0)
            st = os.path.join(d, "s.json")
            r = subprocess.run([sys.executable, SCRIPT, "--path", d, "--state", st, "--free-gb", "10", "--root", root], capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
            self.assertEqual(json.load(open(st))["level"], "crit")

    def test_the_token_never_reaches_an_argv(self):
        # Dani 50671 (1): no subprocess carries the token; the agent message goes through urllib.
        src = open(SCRIPT).read()
        self.assertNotIn('"curl"', src)
        self.assertIn("urllib.request.Request(", src)

    def test_cannot_measure_is_exit_1(self):
        r = subprocess.run([sys.executable, SCRIPT, "--path", "/no/such/volume/path", "--dry-run"], capture_output=True, text=True)
        self.assertEqual(r.returncode, 1)


VOL = "/Volumes/Ext"
UP = "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)\n/dev/disk5s1 on %s (apfs, local, nodev, nosuid, journaled, noowners)\n" % VOL
DOWN = "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)\n"


class MountDecide(unittest.TestCase):
    def test_reads_the_mount_table_by_the_whole_path(self):
        self.assertTrue(dfw.is_mounted(VOL, UP))
        self.assertTrue(dfw.is_mounted(VOL + "/", UP), "a trailing slash is the same mount point")
        self.assertFalse(dfw.is_mounted(VOL, DOWN))
        self.assertFalse(dfw.is_mounted(VOL, "/dev/disk6s1 on %s 2 (apfs, local)\n" % VOL), "another volume whose name starts the same")
        self.assertFalse(dfw.is_mounted(VOL, "/dev/disk6s1 on %s/sub (apfs, local)\n" % VOL), "a mount below it")
        self.assertTrue(dfw.is_mounted("/mnt/ext", "/dev/sdb1 on /mnt/ext type ext4 (rw,relatime)\n"), "Linux mount(8) form")

    def test_one_message_per_change(self):
        s, k = dfw.decide_mount(None, VOL, True)
        self.assertEqual((s, k), ({"path": VOL, "mounted": True}, None))
        s, k = dfw.decide_mount(s, VOL, False)
        self.assertEqual((s["mounted"], k), (False, "unmounted"))
        s, k = dfw.decide_mount(s, VOL, False)
        self.assertIsNone(k, "still down: no repeat")
        s, k = dfw.decide_mount(s, VOL, True)
        self.assertEqual((s["mounted"], k), (True, "remounted"))

    def test_first_run_or_another_path_counts_as_mounted(self):
        self.assertEqual(dfw.decide_mount(None, VOL, False)[1], "unmounted")
        self.assertEqual(dfw.decide_mount({"path": "/Volumes/Old", "mounted": False}, VOL, False)[1], "unmounted")
        self.assertIsNone(dfw.decide_mount({"path": "/Volumes/Old", "mounted": False}, VOL, True)[1])

    def test_message_names_the_volume(self):
        self.assertIn("%s kötet nincs csatolva" % VOL, dfw.mount_message("unmounted", VOL))
        self.assertIn("%s kötet ismét csatolva" % VOL, dfw.mount_message("remounted", VOL))


class MountCli(unittest.TestCase):
    _root = Cli._root

    def _run(self, d, table, *extra):
        t = os.path.join(d, "mounts.txt")
        with open(t, "w") as f:
            f.write(table)
        return subprocess.run([sys.executable, SCRIPT, "--path", d, "--state", os.path.join(d, "s.json"),
                               "--free-gb", "100", "--mount-table", t, *extra], capture_output=True, text=True)

    def test_drop_and_return_are_said_once_each(self):
        with tempfile.TemporaryDirectory() as d:
            r = self._run(d, UP, "--mount", VOL, "--dry-run")
            self.assertEqual((r.returncode, "kötet" in r.stdout), (0, False), r.stderr)
            r = self._run(d, DOWN, "--mount", VOL, "--dry-run")
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertIn("nincs csatolva", r.stdout)
            r = self._run(d, DOWN, "--mount", VOL, "--dry-run")
            self.assertNotIn("kötet", r.stdout, "still down: no repeat")
            r = self._run(d, UP, "--mount", VOL, "--dry-run")
            self.assertIn("ismét csatolva", r.stdout)
            r = self._run(d, UP, "--mount", VOL, "--dry-run")
            self.assertNotIn("kötet", r.stdout, "still up: no repeat")
            self.assertEqual(json.load(open(os.path.join(d, "s.json")))["mount"], {"path": VOL, "mounted": True})

    def test_an_empty_mount_point_folder_is_not_mounted(self):
        with tempfile.TemporaryDirectory() as d:
            folder = os.path.join(d, "Ext")
            os.makedirs(folder)
            r = self._run(d, DOWN, "--mount", folder, "--dry-run")
            self.assertIn("nincs csatolva", r.stdout)

    def test_a_volume_that_drops_while_in_use_leaves_an_empty_or_missing_mount_point(self):
        # Mounted and in use, then gone: the mount point stays as an empty folder, or disappears
        # too. Both are one drop, said once, and the folder coming and going says nothing more.
        with tempfile.TemporaryDirectory() as d:
            vol = os.path.join(d, "Ext")
            os.makedirs(vol)
            up = "/dev/disk5s1 on %s (apfs, local, nodev, nosuid, journaled)\n" % vol
            with open(os.path.join(vol, "half-written.tmp"), "w") as f:
                f.write("x")
            r = self._run(d, up, "--mount", vol, "--dry-run")
            self.assertNotIn("kötet", r.stdout)
            os.remove(os.path.join(vol, "half-written.tmp"))  # the drop: the folder is left empty
            r = self._run(d, DOWN, "--mount", vol, "--dry-run")
            self.assertIn("%s kötet nincs csatolva" % vol, r.stdout)
            os.rmdir(vol)  # later the empty mount point is gone as well
            r = self._run(d, DOWN, "--mount", vol, "--dry-run")
            self.assertNotIn("kötet", r.stdout, "the same drop, not a new one")
            self.assertEqual(json.load(open(os.path.join(d, "s.json")))["mount"]["mounted"], False)

    def test_a_failed_send_is_tried_again_at_the_next_run(self):
        with tempfile.TemporaryDirectory() as d:
            root = self._root(os.path.join(d, "fail"), 1)  # notify.sh fails, no token for the agent message
            r = self._run(d, DOWN, "--mount", VOL, "--root", root)
            self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
            self.assertIn("could NOT be sent", r.stderr)
            self.assertNotIn("mount", json.load(open(os.path.join(d, "s.json"))) if os.path.exists(os.path.join(d, "s.json")) else {})
            ok = self._root(os.path.join(d, "ok"), 0)
            r = self._run(d, DOWN, "--mount", VOL, "--root", ok)
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
            self.assertEqual(json.load(open(os.path.join(d, "s.json")))["mount"]["mounted"], False)

    def test_a_sent_drop_is_kept_when_the_free_space_alert_fails(self):
        with tempfile.TemporaryDirectory() as d:
            st = os.path.join(d, "s.json")
            t = os.path.join(d, "mounts.txt")
            with open(t, "w") as f:
                f.write(DOWN)
            # notify.sh fails on its second call: the mount message goes out, the free-space one does not
            root = self._root(os.path.join(d, "root"), 0)
            with open(os.path.join(root, "scripts", "notify.sh"), "w") as f:
                f.write('#!/bin/sh\nc="$(dirname "$0")/.calls"; echo x >> "$c"; [ "$(wc -l < "$c")" -le 1 ]\n')
            r = subprocess.run([sys.executable, SCRIPT, "--path", d, "--state", st, "--free-gb", "10", "--mount-table", t,
                                "--mount", VOL, "--root", root], capture_output=True, text=True)
            self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
            s = json.load(open(st))
            self.assertEqual(s["mount"]["mounted"], False, "the drop that went out is not said again")
            self.assertNotIn("level", s, "the free-space level did not move")

    def test_an_empty_setting_does_nothing(self):
        with tempfile.TemporaryDirectory() as d:
            r = self._run(d, DOWN, "--dry-run")
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertNotIn("kötet", r.stdout)
            self.assertNotIn("mount", json.load(open(os.path.join(d, "s.json"))))

    def test_a_saved_mount_entry_survives_a_free_space_run(self):
        with tempfile.TemporaryDirectory() as d:
            self._run(d, DOWN, "--mount", VOL, "--dry-run")
            r = subprocess.run([sys.executable, SCRIPT, "--path", d, "--state", os.path.join(d, "s.json"), "--free-gb", "10", "--dry-run",
                                "--mount", VOL, "--mount-table", os.path.join(d, "mounts.txt")], capture_output=True, text=True)
            self.assertIn("KRITIKUS", r.stdout)
            self.assertNotIn("kötet", r.stdout, "the drop is not said again by the free-space run")
            s = json.load(open(os.path.join(d, "s.json")))
            self.assertEqual((s["level"], s["mount"]["mounted"]), ("crit", False))

    def test_an_unreadable_mount_table_is_exit_1_and_free_space_still_runs(self):
        with tempfile.TemporaryDirectory() as d:
            r = subprocess.run([sys.executable, SCRIPT, "--path", d, "--state", os.path.join(d, "s.json"), "--free-gb", "10", "--dry-run",
                                "--mount", VOL, "--mount-table", os.path.join(d, "no-such-file")], capture_output=True, text=True)
            self.assertEqual(r.returncode, 1)
            self.assertIn("cannot read the mount table", r.stderr)
            self.assertIn("KRITIKUS", r.stdout)


if __name__ == "__main__":
    unittest.main()
