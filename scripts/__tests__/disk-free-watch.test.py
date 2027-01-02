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


# The shape of the listing tmutil prints on macOS 26.5 (read 2026-12-16); the update row's id is made up.
OS_UPDATE = ("com.apple.os.update-" + "0A1B2C3D" * 12 + "\n"
             "com.apple.os.update-MSUPrepareUpdate\n")
ONE = "Snapshots for volume group containing disk /:\ncom.apple.TimeMachine.2026-12-16-093809.local\n" + OS_UPDATE
FOUR = ("Snapshots for volume group containing disk /:\n"
        "com.apple.TimeMachine.2026-12-16-073112.local\n"
        "com.apple.TimeMachine.2026-12-16-093809.local\n"
        "com.apple.TimeMachine.2026-12-16-053104.local\n"
        "com.apple.TimeMachine.2026-12-16-063108.local\n" + OS_UPDATE)
OLD_THREE = ["2026-12-16-053104", "2026-12-16-063108", "2026-12-16-073112"]


class ThinDecide(unittest.TestCase):
    def test_all_but_the_newest_oldest_first(self):
        self.assertEqual(dfw.snapshot_dates_to_delete(FOUR), OLD_THREE)

    def test_a_single_snapshot_is_kept(self):
        self.assertEqual(dfw.snapshot_dates_to_delete(ONE), [])
        self.assertEqual(dfw.snapshot_dates_to_delete(""), [])
        self.assertEqual(dfw.snapshot_dates_to_delete(OS_UPDATE), [])

    def test_only_a_whole_well_formed_name_counts(self):
        # Anything else must never reach tmutil: given a mount point it deletes every snapshot of the volume.
        odd = ("/\n"
               "com.apple.TimeMachine.2026-12-16-053104.local /\n"
               "com.apple.TimeMachine.2026-12-16-063108\n"
               "com.apple.TimeMachine./.local\n"
               "com.apple.TimeMachine.2026-12-16-0731.local\n"
               "x com.apple.TimeMachine.2026-12-16-073112.local\n"
               "com.apple.os.update-2026-12-16-083112.local\n"
               "com.apple.TimeMachine.2026-12-16-093809.local\n")
        self.assertEqual(dfw.snapshot_dates_to_delete(odd), [], "one well-formed row: it is the newest, nothing to delete")
        self.assertEqual(dfw.snapshot_dates_to_delete(odd + "  com.apple.TimeMachine.2026-12-16-103809.local  \n"), ["2026-12-16-093809"])

    def test_a_date_in_non_ascii_digits_is_not_a_snapshot_name(self):
        # Dani's review of #3577: such a row would sort after every real date, be kept as "the newest",
        # and the real newest would be deleted.
        for year in ("\u0662\u0660\u0662\u0666", "\uff12\uff10\uff12\uff16"):
            odd = "com.apple.TimeMachine.%s-12-15-080000.local\n" % year
            self.assertEqual(dfw.snapshot_dates_to_delete(odd + "com.apple.TimeMachine.2026-12-16-080000.local\n"), [])
            self.assertEqual(dfw.snapshot_dates_to_delete(odd + FOUR), OLD_THREE)

    def test_a_row_listed_twice_is_one_snapshot(self):
        twice = ONE + "com.apple.TimeMachine.2026-12-16-093809.local\n"
        self.assertEqual(dfw.snapshot_dates_to_delete(twice), [], "the newest is kept even when it is listed twice")

    def test_the_note_is_for_a_deletion_that_kept_an_alert_from_going_out(self):
        ok, warned = {}, {"level": "warn", "alerted_at": 1000}
        self.assertTrue(dfw.needs_own_note(ok, 45, 94, 2000, 50, 20))
        self.assertTrue(dfw.needs_own_note(ok, 12, 94, 2000, 50, 20))
        self.assertFalse(dfw.needs_own_note(ok, 45, 47, 2000, 50, 20), "the warn alert goes out and carries it")
        self.assertFalse(dfw.needs_own_note(warned, 45, 94, 2000, 50, 20), "the recovery message carries it")
        self.assertFalse(dfw.needs_own_note(warned, 40, 45, 2000, 50, 20), "already warned, still warn: nothing to say")

    def test_the_line_says_how_many_and_the_free_space_before_and_after(self):
        t = dfw.thin_line({"deleted": OLD_THREE, "failed": [], "left": 0, "list_failed": False}, 27.2, 94.4)
        self.assertIn("3 törölve", t)
        self.assertIn("a legfrissebb megmaradt", t)
        self.assertIn("előtte 27 GB, utána 94 GB", t)
        t = dfw.thin_line({"deleted": [], "failed": ["2026-12-16-053104"], "left": 0, "list_failed": False}, 27, 27)
        self.assertIn("1 Time Machine helyi pillanatkép törlése nem sikerült", t)
        self.assertNotIn("törölve", t)
        self.assertEqual(dfw.thin_line({"deleted": [], "failed": [], "left": 0, "list_failed": False}, 27, 27), "")
        self.assertEqual(dfw.thin_line(None, 27, 27), "")


FAKE_TMUTIL = r"""#!/bin/sh
# A stand-in for tmutil: every call is logged, nothing real is touched.
here="$(dirname "$0")"
printf '%s\n' "$*" >> "$here/calls.log"
if [ "$1" = "listlocalsnapshots" ]; then
  [ -f "$here/list-fails" ] && exit 1
  cat "$here/listing.txt"
  exit 0
fi
if [ "$1" = "deletelocalsnapshots" ]; then
  grep -q -x "$2" "$here/fail-dates.txt" 2>/dev/null && exit 70
  exit 0
fi
exit 64
"""


class ThinCli(unittest.TestCase):
    def _setup(self, d, listing, prev=None, fail_dates=(), list_fails=False):
        os.makedirs(os.path.join(d, "scripts"))
        os.makedirs(os.path.join(d, "store"))
        n = os.path.join(d, "scripts", "notify.sh")
        with open(n, "w") as f:
            f.write("#!/bin/sh\nprintf '%s\\n---\\n' \"$1\" >> \"$(dirname \"$0\")/../sent.log\"\n")
        os.chmod(n, 0o755)
        t = os.path.join(d, "tmutil")
        with open(t, "w") as f:
            f.write(FAKE_TMUTIL)
        os.chmod(t, 0o755)
        with open(os.path.join(d, "listing.txt"), "w") as f:
            f.write(listing)
        with open(os.path.join(d, "fail-dates.txt"), "w") as f:
            f.write("".join(x + "\n" for x in fail_dates))
        if list_fails:
            open(os.path.join(d, "list-fails"), "w").close()
        if prev is not None:
            with open(os.path.join(d, "s.json"), "w") as f:
                json.dump(prev, f)

    def _run(self, d, free, after=None, *extra, thin=True):
        cmd = [sys.executable, SCRIPT, "--path", d, "--state", os.path.join(d, "s.json"), "--root", d,
               "--tmutil", os.path.join(d, "tmutil"), "--free-gb", str(free)]
        if after is not None:
            cmd += ["--free-gb-after", str(after)]
        if thin:
            cmd.append("--thin-tm-snapshots")
        return subprocess.run(cmd + list(extra), capture_output=True, text=True)

    def _read(self, d, name):
        p = os.path.join(d, name)
        if not os.path.exists(p):
            return ""
        with open(p, encoding="utf-8") as f:
            return f.read()

    def _calls(self, d):
        return self._read(d, "calls.log").splitlines()

    def _sent(self, d):
        return self._read(d, "sent.log")

    def _level(self, d):
        return json.loads(self._read(d, "s.json"))["level"]

    def test_without_the_switch_tmutil_is_never_called(self):
        with tempfile.TemporaryDirectory() as d:
            self._setup(d, FOUR)
            r = self._run(d, 10, thin=False)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertEqual(self._calls(d), [])
            self.assertIn("KRITIKUS", self._sent(d))
            self.assertNotIn("pillanatkép", self._sent(d))

    def test_at_or_above_the_threshold_tmutil_is_never_called(self):
        with tempfile.TemporaryDirectory() as d:
            self._setup(d, FOUR)
            for free in (50, 80):
                r = self._run(d, free)
                self.assertEqual(r.returncode, 0, r.stderr)
            self.assertEqual(self._calls(d), [])
            self.assertEqual(self._sent(d), "")

    def test_below_the_threshold_it_deletes_all_but_the_newest_and_nothing_else(self):
        with tempfile.TemporaryDirectory() as d:
            self._setup(d, FOUR)
            r = self._run(d, 27, 47)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertEqual(self._calls(d), ["listlocalsnapshots /"] + ["deletelocalsnapshots " + x for x in OLD_THREE])
            sent = self._sent(d)
            self.assertIn("Figyelem: 47 GB szabad", sent, "the level is judged from the figure after the deletion")
            self.assertIn("3 törölve, a legfrissebb megmaradt", sent)
            self.assertIn("előtte 27 GB, utána 47 GB", sent)
            self.assertEqual(sent.count("---"), 1, "one message")
            self.assertEqual(self._level(d), "warn")
            self.assertIn("deleted 3 local snapshot(s)", r.stdout)

    def test_every_delete_call_carries_one_well_formed_date(self):
        with tempfile.TemporaryDirectory() as d:
            self._setup(d, "/\n/Volumes/X\ncom.apple.TimeMachine.-rf.local\n" + FOUR)
            self._run(d, 27, 47)
            deletes = [c for c in self._calls(d) if c.startswith("deletelocalsnapshots")]
            self.assertEqual(len(deletes), 3)
            for c in deletes:
                self.assertRegex(c, r"^deletelocalsnapshots \d{4}-\d{2}-\d{2}-\d{6}$")
            self.assertNotIn("deletelocalsnapshots 2026-12-16-093809", deletes, "the newest stays")

    def test_a_single_snapshot_is_left_alone_and_the_alert_says_nothing_about_it(self):
        with tempfile.TemporaryDirectory() as d:
            self._setup(d, ONE)
            r = self._run(d, 27, 90)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertEqual(self._calls(d), ["listlocalsnapshots /"])
            self.assertIn("Figyelem: 27 GB szabad", self._sent(d), "nothing was deleted: the first figure stands")
            self.assertNotIn("pillanatkép", self._sent(d))

    def test_a_deletion_that_keeps_the_alert_from_going_out_is_said_in_a_note(self):
        with tempfile.TemporaryDirectory() as d:
            self._setup(d, FOUR)
            r = self._run(d, 27, 94)
            self.assertEqual(r.returncode, 0, r.stderr)
            sent = self._sent(d)
            self.assertEqual(sent.count("---"), 1)
            self.assertIn("Lemez: 27 GB szabadra esett (küszöb 50 GB)", sent)
            self.assertIn("3 törölve", sent)
            self.assertIn("előtte 27 GB, utána 94 GB", sent)
            self.assertNotIn("KRITIKUS", sent)
            self.assertEqual(self._level(d), "ok")

    def test_a_recovery_after_a_warning_carries_the_deletion(self):
        with tempfile.TemporaryDirectory() as d:
            self._setup(d, FOUR, prev={"level": "warn", "alerted_at": 1000})
            r = self._run(d, 40, 94)
            self.assertEqual(r.returncode, 0, r.stderr)
            sent = self._sent(d)
            self.assertEqual(sent.count("---"), 1)
            self.assertIn("ismét rendben, 94 GB szabad", sent)
            self.assertIn("3 törölve", sent)
            self.assertEqual(self._level(d), "ok")

    def test_already_warned_and_still_low_deletes_without_a_message(self):
        with tempfile.TemporaryDirectory() as d:
            self._setup(d, FOUR, prev={"level": "warn", "alerted_at": 1000})
            r = self._run(d, 40, 45)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertEqual(len(self._calls(d)), 4)
            self.assertEqual(self._sent(d), "")
            self.assertIn("deleted 3 local snapshot(s), 40.0 GB free before", r.stdout)

    def test_a_deletion_that_fails_is_exit_1_and_the_others_still_go(self):
        with tempfile.TemporaryDirectory() as d:
            self._setup(d, FOUR, fail_dates=["2026-12-16-063108"])
            r = self._run(d, 27, 40)
            self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
            self.assertIn("could not delete 1 local snapshot(s): 2026-12-16-063108", r.stderr)
            self.assertEqual(len(self._calls(d)), 4, "the one after the failed one was still tried")
            sent = self._sent(d)
            self.assertIn("2 törölve", sent)
            self.assertIn("1 Time Machine helyi pillanatkép törlése nem sikerült", sent)
            self.assertEqual(self._level(d), "warn", "the alert went out, so the state moved")

    def test_when_every_deletion_fails_the_first_figure_stands(self):
        with tempfile.TemporaryDirectory() as d:
            self._setup(d, FOUR, fail_dates=OLD_THREE)
            r = self._run(d, 27, 94)
            self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
            sent = self._sent(d)
            self.assertIn("Figyelem: 27 GB szabad", sent)
            self.assertIn("3 Time Machine helyi pillanatkép törlése nem sikerült", sent)
            self.assertNotIn("törölve", sent)

    def test_a_listing_that_fails_deletes_nothing_and_is_exit_1(self):
        with tempfile.TemporaryDirectory() as d:
            self._setup(d, FOUR, list_fails=True)
            r = self._run(d, 27, 94)
            self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
            self.assertIn("cannot list the local snapshots", r.stderr)
            self.assertEqual(self._calls(d), ["listlocalsnapshots /"])
            self.assertIn("Figyelem: 27 GB szabad", self._sent(d), "the alert still goes out")

    def test_no_tmutil_on_the_system_is_not_a_failure(self):
        with tempfile.TemporaryDirectory() as d:
            self._setup(d, FOUR)
            os.remove(os.path.join(d, "tmutil"))
            r = self._run(d, 27, 94)
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
            self.assertIn("nothing deleted", r.stderr)
            self.assertIn("Figyelem: 27 GB szabad", self._sent(d))

    def test_a_dry_run_lists_and_deletes_nothing(self):
        with tempfile.TemporaryDirectory() as d:
            self._setup(d, FOUR)
            r = self._run(d, 27, 94, "--dry-run")
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertEqual(self._calls(d), ["listlocalsnapshots /"])
            self.assertIn("3 Time Machine local snapshot(s) would be deleted", r.stdout)
            self.assertIn("Figyelem: 27 GB szabad", r.stdout)
            self.assertEqual(self._sent(d), "")

    def test_a_note_that_cannot_be_sent_is_exit_1(self):
        with tempfile.TemporaryDirectory() as d:
            self._setup(d, FOUR)
            with open(os.path.join(d, "scripts", "notify.sh"), "w") as f:
                f.write("#!/bin/sh\nexit 1\n")
            r = self._run(d, 27, 94)
            self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
            self.assertIn("the note about the deleted snapshots could NOT be sent", r.stderr)
            self.assertEqual(self._level(d), "ok", "the snapshots are gone: there is nothing to try again")

    def test_the_time_budget_stops_the_run_and_counts_what_is_left(self):
        with tempfile.TemporaryDirectory() as d:
            self._setup(d, FOUR)
            ticks = iter([0, 0, dfw.THIN_BUDGET_S + 1, dfw.THIN_BUDGET_S + 2])
            got = dfw.thin_snapshots(os.path.join(d, "tmutil"), clock=lambda: next(ticks))
            self.assertEqual(got["deleted"], OLD_THREE[:1])
            self.assertEqual(got["left"], 2)
            self.assertEqual(len(self._calls(d)), 2)

    def test_the_task_default_is_off(self):
        with open(SCRIPT, encoding="utf-8") as f:
            self.assertIn('ap.add_argument("--thin-tm-snapshots", action="store_true"', f.read())


if __name__ == "__main__":
    unittest.main()
