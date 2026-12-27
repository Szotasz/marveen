#!/usr/bin/env python3
"""
disk-free-watch.py -- a model-free free-space watcher (DISKFREEWATCH1027).

Why: on 2026-10-27 the data volume filled up (117 MiB free) and the whole
fleet stopped (Bash, Slack, Gromzo, transcripts: ENOSPC) with no warning
before it. This runs as a `command` scheduled task (every 15 minutes, no LLM)
and tells the owner (Slack, through notify.sh) and the main agent (an
inter-agent message) when the free space falls below a threshold.

The measure is the volume's free space as df reports it (statvfs f_bavail),
never du: on APFS du counts clones in full (a Chrome code_sign_clone showed
177 GB in du for about 1 GB real). The sizes of the known growing folders in
the alert are du figures, marked as such: they say where to look, not what
deleting would free.

Levels: ok, warn (< DISK_WARN_GB, default 50), crit (< DISK_CRIT_GB, default
20). Hysteresis, so it never alerts every run:
  - an alert goes out when the level gets worse (ok -> warn, ok/warn -> crit);
  - while crit, it repeats at most every CRIT_REPEAT_S (60 min);
  - the level goes back to ok only above warn + RECOVER_MARGIN_GB (10 GB),
    with one "rendben" message; between warn and that margin nothing changes.

Mount watch (--mount PATH, empty by default, so another install does nothing): an
external volume can drop off without a sound. The watcher reads the mount table
(not the folder: after a drop an empty mount-point folder may stay) and tells
the owner and the main agent once when PATH stops being mounted and once when it
is back. The last seen state sits in the same state file under "mount"; it moves
only after the message went out, so a failed send is tried again at the next run.

Snapshot thinning (--thin-tm-snapshots, off by default, so another install deletes
nothing): on macOS the local Time Machine snapshots keep deleted files' space taken
until they rotate out (measured 2026-12-16: four of them held 67 GB at 27 GB free).
With the switch on, a run that measures less than the warn threshold reads the startup
volume's listing (tmutil listlocalsnapshots /), deletes every Time Machine snapshot
date in it except the newest one, measures again, and judges the level from the new
figure. The deletion goes by date, and tmutil deletes a date's local snapshots on
every mounted disk, not only on the startup volume: "the newest is kept" holds for the
startup volume, and another mounted volume with local snapshots of its own loses those
that carry a deleted date, its own newest among them if that is older than the startup
volume's newest. Only a date goes to tmutil: the com.apple.os.update-* rows (a pending
macOS update) and any name that is not a well-formed Time Machine snapshot name are
left alone. What it deleted is said in the
alert of that run, or in a note of its own when the deletion is what kept an alert
from going out; a run that deletes while the level stays the same says nothing.

Exit code: 0 whenever it measured (an alert is not a failure); 1 only when it
could not measure (free space or the mount table), could not send an alert, could
not save its state, or a snapshot deletion it tried failed, so the runner's failure
streak catches a broken watcher.
"""
import argparse, json, os, re, shutil, subprocess, sys, tempfile, time, urllib.request

GB = 1024 ** 3
CRIT_REPEAT_S = 3600
RECOVER_MARGIN_GB = 10
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HOME = os.path.expanduser("~")
# The known growing folders (the card): sizes only for the alert text.
KNOWN_DIRS = [os.path.join(ROOT, "agents", "iris", "workspace"), os.path.join(HOME, "Movies"), os.path.join(HOME, ".colima")]


def level_of(free_gb, warn_gb, crit_gb):
    if free_gb < crit_gb:
        return "crit"
    if free_gb < warn_gb:
        return "warn"
    return "ok"


def decide(prev, free_gb, now, warn_gb, crit_gb, crit_repeat_s=CRIT_REPEAT_S):
    """-> (new_state, message_kind or None). Pure: prev is the saved state
    ({"level", "alerted_at"}), message_kind is "warn", "crit" or "recovered"."""
    prev_level = prev.get("level", "ok")
    alerted_at = prev.get("alerted_at", 0) or 0
    raw = level_of(free_gb, warn_gb, crit_gb)
    rank = {"ok": 0, "warn": 1, "crit": 2}
    if rank[raw] > rank[prev_level]:
        return {"level": raw, "alerted_at": now}, raw
    if raw == "crit":
        if now - alerted_at >= crit_repeat_s:
            return {"level": "crit", "alerted_at": now}, "crit"
        return {"level": "crit", "alerted_at": alerted_at}, None
    if prev_level != "ok" and free_gb >= warn_gb + RECOVER_MARGIN_GB:
        return {"level": "ok", "alerted_at": now}, "recovered"
    # Better than before but inside the margin: keep the worse level, say nothing.
    return {"level": prev_level, "alerted_at": alerted_at}, None


def du_gb(path, timeout_s=20):
    if not os.path.exists(path):
        return None
    try:
        out = subprocess.run(["du", "-sk", path], capture_output=True, text=True, timeout=timeout_s).stdout
        return int(out.split()[0]) / (1024 * 1024)
    except (subprocess.SubprocessError, ValueError, IndexError, OSError):
        return None


def message(kind, free_gb, total_gb, warn_gb, crit_gb, dirs):
    if kind == "recovered":
        return "Lemez: ismét rendben, %.0f GB szabad (%.0f GB-ból)." % (free_gb, total_gb)
    head = ("KRITIKUS: %.1f GB szabad a lemezen (küszöb %d GB). Ha elfogy, a flotta leáll." % (free_gb, crit_gb)) if kind == "crit" \
        else ("Figyelem: %.0f GB szabad a lemezen (küszöb %d GB)." % (free_gb, warn_gb))
    lines = [head, "Ismert növekvő mappák (du szerint, APFS-klónok miatt felülbecsülhet):"]
    for path, size in dirs:
        shown = path.replace(HOME, "~", 1)
        lines.append("- %s: %s" % (shown, "nincs meg" if size is None else "%.1f GB" % size))
    return "\n".join(lines)


MOUNT_COMMANDS = ["/sbin/mount", "/bin/mount", "/usr/bin/mount"]


def read_mount_table(table_file=None):
    """The text of the mount table, or None when it cannot be read. table_file: tests."""
    try:
        if table_file:
            with open(table_file) as f:
                return f.read()
        cmd = next((c for c in MOUNT_COMMANDS if os.access(c, os.X_OK)), None)
        if not cmd:
            return None
        r = subprocess.run([cmd], capture_output=True, text=True, timeout=30)
        return r.stdout if r.returncode == 0 else None
    except (OSError, subprocess.SubprocessError):
        return None


def is_mounted(path, table):
    """True when the mount table lists PATH as a mount point. A line reads "DEV on PATH (opts)" on
    macOS and "DEV on PATH type FS (opts)" from Linux mount(8); the match is the whole path, so
    "/mnt/x" is not "/mnt/x 2"."""
    target = os.path.normpath(path)
    return any((" on %s (" % target) in line or (" on %s type " % target) in line for line in table.splitlines())


def decide_mount(prev, path, mounted):
    """-> (new_mount_state, message_kind or None). Pure: prev is the saved "mount" entry, or None.
    No entry, or one for another path, counts as mounted, so a first run with the volume missing
    tells it. message_kind is "unmounted" or "remounted"."""
    was = prev.get("mounted", True) if isinstance(prev, dict) and prev.get("path") == path else True
    state = {"path": path, "mounted": mounted}
    if mounted == was:
        return state, None
    return state, ("remounted" if mounted else "unmounted")


def mount_message(kind, path):
    if kind == "remounted":
        return "Külső lemez: a %s kötet ismét csatolva." % path
    return ("Külső lemez: a %s kötet nincs csatolva. Ami rajta van, addig nem érhető el (adat nem vész el). "
            "Teendő: csatold újra a lemezt." % path)


TMUTIL = "/usr/bin/tmutil"
# [0-9], not \d: in a str pattern \d takes any Unicode digit, and such a row would sort as the newest.
TM_SNAPSHOT = re.compile(r"com\.apple\.TimeMachine\.([0-9]{4}-[0-9]{2}-[0-9]{2}-[0-9]{6})\.local")
THIN_BUDGET_S = 30  # the task's own timeout is 120 s, and the alert's du calls need their share
THIN_CALL_TIMEOUT_S = 30


def snapshot_dates_to_delete(listing):
    """Pure: the output of `tmutil listlocalsnapshots` -> the Time Machine snapshot dates to delete,
    oldest first: all of them except the newest of that listing. A line is taken only when the whole of it is a
    well-formed com.apple.TimeMachine.<date>.local name, so an os.update row, a header, or anything
    unexpected never reaches tmutil. This matters: `tmutil deletelocalsnapshots` given a mount
    point instead of a date deletes every snapshot of that volume."""
    dates = set()
    for line in listing.splitlines():
        m = TM_SNAPSHOT.fullmatch(line.strip())
        if m:
            dates.add(m.group(1))
    return sorted(dates)[:-1]


def thin_snapshots(tmutil, dry_run=False, clock=time.monotonic):
    """Deletes, by date, the local Time Machine snapshots listed for the startup volume, except the
    newest of that listing (a deletion by date reaches every mounted disk). -> None when there is nothing to
    work with (no tmutil on this system), else {"deleted": [dates], "failed": [dates], "left": n,
    "list_failed": bool}; "left" counts the ones the time budget did not reach. dry_run lists only."""
    if not os.access(tmutil, os.X_OK):
        return None
    result = {"deleted": [], "failed": [], "left": 0, "list_failed": False}
    try:
        r = subprocess.run([tmutil, "listlocalsnapshots", "/"], capture_output=True, text=True, timeout=THIN_CALL_TIMEOUT_S)
    except (OSError, subprocess.SubprocessError):
        r = None
    if r is None or r.returncode != 0:
        result["list_failed"] = True
        return result
    dates = snapshot_dates_to_delete(r.stdout)
    if dry_run:
        result["left"] = len(dates)
        return result
    start = clock()
    for i, date in enumerate(dates):
        remaining = THIN_BUDGET_S - (clock() - start)
        if remaining <= 0:
            result["left"] = len(dates) - i
            break
        try:
            ok = subprocess.run([tmutil, "deletelocalsnapshots", date], capture_output=True, text=True,
                                timeout=min(THIN_CALL_TIMEOUT_S, remaining)).returncode == 0
        except (OSError, subprocess.SubprocessError):
            ok = False
        result["deleted" if ok else "failed"].append(date)
    return result


def needs_own_note(prev, free_before, free_after, now, warn_gb, crit_gb):
    """Pure: True when the deletion is what kept an alert from going out, i.e. the figure before it
    would have raised one and the figure after it raises none. Then the run says what it did in a
    note of its own; otherwise the alert of the run carries it, or nothing is said."""
    _, kind_before = decide(prev, free_before, now, warn_gb, crit_gb)
    _, kind_after = decide(prev, free_after, now, warn_gb, crit_gb)
    return kind_before in ("warn", "crit") and kind_after is None


def thin_line(thin, free_before, free_after):
    """The sentence about the deletion, for an alert or for the note. Empty when nothing was tried."""
    if not thin or not (thin["deleted"] or thin["failed"]):
        return ""
    parts = []
    if thin["deleted"]:
        parts.append("Time Machine helyi pillanatképek: %d törölve, a legfrissebb megmaradt. Szabad hely előtte %.0f GB, utána %.0f GB."
                     % (len(thin["deleted"]), free_before, free_after))
    if thin["failed"]:
        parts.append("%d Time Machine helyi pillanatkép törlése nem sikerült." % len(thin["failed"]))
    return " ".join(parts)


def thin_note(thin, free_before, free_after, warn_gb):
    return "Lemez: %.0f GB szabadra esett (küszöb %d GB). %s" % (free_before, warn_gb, thin_line(thin, free_before, free_after))


def load_state(path):
    try:
        with open(path) as f:
            s = json.load(f)
    except (OSError, ValueError):
        return {}
    return s if isinstance(s, dict) else {}


def save_state(path, state):
    d = os.path.dirname(path)
    fd, tmp = tempfile.mkstemp(dir=d, prefix=".disk-free-watch-")
    with os.fdopen(fd, "w") as f:
        json.dump(state, f)
    os.replace(tmp, path)


def send(text, root):
    """Slack to the owner (notify.sh), and an inter-agent message to the main agent. True if at
    least one went out. The token never reaches an argv (Dani 50671 (1)): urllib, no subprocess."""
    try:
        slack = subprocess.run([os.path.join(root, "scripts", "notify.sh"), text], capture_output=True, text=True, timeout=60).returncode == 0
    except (OSError, subprocess.SubprocessError):
        slack = False
    agent = False
    try:
        token = open(os.path.join(root, "store", ".dashboard-token")).read().strip()
        # The main agent's self-notice form (CLAUDE.md, level 1): an unregistered sender id would be refused.
        body = json.dumps({"from": "marveen", "to": "marveen", "content": "[DISKFREEWATCH1027] " + text}).encode("utf-8")
        req = urllib.request.Request("http://localhost:3420/api/messages", data=body, method="POST",
                                     headers={"Content-Type": "application/json", "Authorization": "Bearer " + token})
        with urllib.request.urlopen(req, timeout=30) as r:
            agent = r.status == 200
    except (OSError, ValueError):
        agent = False
    if not (slack and agent):
        print("disk-free-watch: sent slack=%s agent=%s" % (slack, agent), file=sys.stderr)
    return slack or agent


def main(argv=None):
    ap = argparse.ArgumentParser(description="free-space watcher")
    ap.add_argument("--path", default=HOME, help="a path on the watched volume")
    ap.add_argument("--state", default=os.path.join(ROOT, "store", "disk-free-watch.json"))
    ap.add_argument("--free-gb", type=float, help="tests: use this instead of measuring")
    ap.add_argument("--dry-run", action="store_true", help="print the message instead of sending it")
    ap.add_argument("--root", default=ROOT, help="tests: the install root (notify.sh, store/.dashboard-token)")
    ap.add_argument("--mount", default="", help="a volume that must stay mounted (e.g. /Volumes/External); empty: no mount watch")
    ap.add_argument("--mount-table", help="tests: read the mount table from this file instead of mount(8)")
    ap.add_argument("--thin-tm-snapshots", action="store_true",
                    help="macOS: below the warn threshold delete the local Time Machine snapshot dates listed for the startup volume, except its newest; "
                         "tmutil deletes a date on every mounted disk (off by default)")
    ap.add_argument("--tmutil", default=TMUTIL, help="tests: the tmutil to call")
    ap.add_argument("--free-gb-after", type=float, help="tests: the free space after the snapshots were deleted")
    ap.add_argument("--settle-s", type=float, default=10, help="seconds to wait after deleting snapshots before measuring again")
    args = ap.parse_args(argv)
    # The mount watch first and on its own: a free-space failure below must not hide a dropped volume.
    mount_failed = False
    mount_state = None  # the "mount" entry to save; None keeps the saved one
    # Without --mount the state is read where it always was, after the free-space measure.
    prev_all = load_state(args.state) if args.mount else None
    if args.mount:
        table = read_mount_table(args.mount_table)
        if table is None:
            print("disk-free-watch: cannot read the mount table for %s" % args.mount, file=sys.stderr)
            mount_failed = True
        else:
            new_mount, mount_kind = decide_mount(prev_all.get("mount"), args.mount, is_mounted(args.mount, table))
            if mount_kind:
                text = mount_message(mount_kind, args.mount)
                if args.dry_run:
                    print(text)
                    mount_state = new_mount
                elif send(text, args.root):
                    mount_state = new_mount
                else:
                    print("disk-free-watch: %s %s, the alert could NOT be sent" % (args.mount, mount_kind), file=sys.stderr)
                    mount_failed = True
            else:
                mount_state = new_mount
    if mount_state is not None and mount_state != prev_all.get("mount"):
        # Saved now, so a free-space failure below cannot make the next run say it again.
        try:
            save_state(args.state, dict(prev_all, mount=mount_state))
        except OSError as e:
            print("disk-free-watch: cannot save state: %s" % e, file=sys.stderr)
            return 1
        prev_all = dict(prev_all, mount=mount_state)
    warn_gb = float(os.environ.get("DISK_WARN_GB", "50"))
    crit_gb = float(os.environ.get("DISK_CRIT_GB", "20"))
    try:
        usage = shutil.disk_usage(args.path)
    except OSError as e:
        print("disk-free-watch: cannot measure %s: %s" % (args.path, e), file=sys.stderr)
        return 1
    free_gb = args.free_gb if args.free_gb is not None else usage.free / GB
    # Snapshot thinning before the level is judged: the alert then speaks about what is left to do.
    free_before = free_gb
    thin = None
    thin_failed = False
    if args.thin_tm_snapshots and free_gb < warn_gb:
        thin = thin_snapshots(args.tmutil, dry_run=args.dry_run)
        if thin is None:
            print("disk-free-watch: --thin-tm-snapshots is set but %s is not there, nothing deleted" % args.tmutil, file=sys.stderr)
        elif args.dry_run:
            print("disk-free-watch: dry run, %d Time Machine local snapshot(s) would be deleted" % thin["left"])
        else:
            if thin["list_failed"]:
                print("disk-free-watch: cannot list the local snapshots", file=sys.stderr)
            if thin["failed"]:
                print("disk-free-watch: could not delete %d local snapshot(s): %s" % (len(thin["failed"]), " ".join(thin["failed"])), file=sys.stderr)
            thin_failed = thin["list_failed"] or bool(thin["failed"])
            if thin["left"]:
                print("disk-free-watch: %d local snapshot(s) left for the next run (time budget)" % thin["left"], file=sys.stderr)
            if thin["deleted"]:
                if args.free_gb_after is not None:
                    free_gb = args.free_gb_after
                elif args.free_gb is None:
                    time.sleep(max(0.0, args.settle_s))  # APFS may give the space back with a delay
                    try:
                        usage = shutil.disk_usage(args.path)
                        free_gb = usage.free / GB
                    except OSError as e:
                        print("disk-free-watch: cannot measure %s again: %s" % (args.path, e), file=sys.stderr)
                        thin_failed = True
    if prev_all is None:
        prev_all = load_state(args.state)
    prev = prev_all
    now = int(time.time())
    state, kind = decide(prev, free_gb, now, warn_gb, crit_gb)
    if "mount" in prev_all:
        state["mount"] = prev_all["mount"]
    line = thin_line(thin, free_before, free_gb)
    note_failed = False
    if kind:
        dirs = [] if kind == "recovered" else [(p, du_gb(p)) for p in KNOWN_DIRS]
        text = message(kind, free_gb, usage.total / GB, warn_gb, crit_gb, dirs)
        if line:
            text += "\n" + line
        if args.dry_run:
            print(text)
        elif not send(text, args.root):
            # Nothing went out: the state stays, so the next run tries again, and exit 1 lets the
            # runner's failure streak see it (Dani 50671 (2)).
            print("disk-free-watch: %.1f GB free, level %s, the alert could NOT be sent%s"
                  % (free_gb, state["level"], (" (" + line + ")") if line else ""), file=sys.stderr)
            return 1
    elif thin and thin["deleted"] and needs_own_note(prev, free_before, free_gb, now, warn_gb, crit_gb):
        # The deletion kept an alert from going out: say what was done. It cannot be tried again at
        # the next run (the snapshots are gone), so a failed send is an exit 1, and the state moves on.
        if not send(thin_note(thin, free_before, free_gb, warn_gb), args.root):
            print("disk-free-watch: the note about the deleted snapshots could NOT be sent", file=sys.stderr)
            note_failed = True
    try:
        save_state(args.state, state)
    except OSError as e:
        print("disk-free-watch: cannot save state: %s" % e, file=sys.stderr)
        return 1
    done = ""
    if thin and thin["deleted"]:
        done = ", deleted %d local snapshot(s), %.1f GB free before" % (len(thin["deleted"]), free_before)
    print("disk-free-watch: %.1f GB free, level %s%s%s" % (free_gb, state["level"], (", sent " + kind) if kind else "", done))
    if mount_failed or thin_failed or note_failed:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
