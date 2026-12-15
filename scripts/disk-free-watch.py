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

Exit code: 0 whenever it measured (an alert is not a failure); 1 only when it
could not measure (free space or the mount table), could not send an alert, or
could not save its state, so the runner's failure streak catches a broken watcher.
"""
import argparse, json, os, shutil, subprocess, sys, tempfile, time, urllib.request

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


def decide(prev, free_gb, now, warn_gb, crit_gb):
    """-> (new_state, message_kind or None). Pure: prev is the saved state
    ({"level", "alerted_at"}), message_kind is "warn", "crit" or "recovered"."""
    prev_level = prev.get("level", "ok")
    alerted_at = prev.get("alerted_at", 0) or 0
    raw = level_of(free_gb, warn_gb, crit_gb)
    rank = {"ok": 0, "warn": 1, "crit": 2}
    if rank[raw] > rank[prev_level]:
        return {"level": raw, "alerted_at": now}, raw
    if raw == "crit":
        if now - alerted_at >= CRIT_REPEAT_S:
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
    if prev_all is None:
        prev_all = load_state(args.state)
    prev = prev_all
    state, kind = decide(prev, free_gb, int(time.time()), warn_gb, crit_gb)
    if "mount" in prev_all:
        state["mount"] = prev_all["mount"]
    if kind:
        dirs = [] if kind == "recovered" else [(p, du_gb(p)) for p in KNOWN_DIRS]
        text = message(kind, free_gb, usage.total / GB, warn_gb, crit_gb, dirs)
        if args.dry_run:
            print(text)
        elif not send(text, args.root):
            # Nothing went out: the state stays, so the next run tries again, and exit 1 lets the
            # runner's failure streak see it (Dani 50671 (2)).
            print("disk-free-watch: %.1f GB free, level %s, the alert could NOT be sent" % (free_gb, state["level"]), file=sys.stderr)
            return 1
    try:
        save_state(args.state, state)
    except OSError as e:
        print("disk-free-watch: cannot save state: %s" % e, file=sys.stderr)
        return 1
    print("disk-free-watch: %.1f GB free, level %s%s" % (free_gb, state["level"], (", sent " + kind) if kind else ""))
    if mount_failed:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
