#!/usr/bin/env python3
"""
remote-disk-watch.py -- a model-free free-space watcher for a server reached over ssh (GCHATDISKWATCH1223).

Runs as an hourly `command` scheduled task. It only reads: one `df` on the server, nothing else. The
ssh alias, the ssh config and the path come from the arguments, so no host detail is in the repo:

  python3 scripts/remote-disk-watch.py --host <ssh alias> --ssh-config <file> --path / --label "<name>"

Levels and hysteresis are disk-free-watch.py's (decide): warn below --warn-gb (40), crit below
--crit-gb (20), back to ok 10 GB above warn, crit repeats every hour. Who is told: the main agent
always; the owner (notify.sh) too when it is crit, and when a crit is over.

A measurement that failed (ssh error, timeout, anything but one well-formed df row) is never "ok":
the level stays as it was, and the second failure in a row is an alert of its own, repeated once a
day while it lasts, with one message when the server can be measured again.

The saved state moves only after every recipient got the message, so a failed send is tried again at
the next run. Exit code: 0 when it measured and could tell what it had to; 1 otherwise.
"""
import argparse, importlib.util, json, os, re, subprocess, sys, time, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
_spec = importlib.util.spec_from_file_location("disk_free_watch", os.path.join(HERE, "disk-free-watch.py"))
dfw = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(dfw)

TAG = "[GCHATDISKWATCH1223] "
KIB_PER_GB = 1024 ** 2
SSH_TIMEOUT_S = 60
# The task runs hourly; a run may start a little earlier than the last one did.
CRIT_REPEAT_S = 50 * 60
BLIND_AFTER = 2
BLIND_REPEAT_S = 24 * 3600 - 600
# Both go onto a command line (the path onto the server's shell): plain characters only.
HOST = re.compile(r"[A-Za-z0-9_][A-Za-z0-9._-]*")
REMOTE_PATH = re.compile(r"/[A-Za-z0-9._/-]*")
DF_ROW = re.compile(r"\S+\s+([0-9]+)\s+[0-9]+\s+([0-9]+)\s+[0-9]+%\s+(/\S*)")


def parse_df(out):
    """Pure: the output of `df -Pk PATH` -> (free_gb, total_gb), or None unless it is the header and
    exactly one well-formed row of a volume that has a size."""
    lines = out.strip().splitlines()
    if len(lines) != 2 or not lines[0].startswith("Filesystem"):
        return None
    m = DF_ROW.fullmatch(lines[1].strip())
    if not m or int(m.group(1)) == 0:
        return None
    return int(m.group(2)) / KIB_PER_GB, int(m.group(1)) / KIB_PER_GB


def measure(ssh, ssh_config, host, path):
    """-> (free_gb, total_gb), or None when the server could not be measured."""
    cmd = [ssh] + (["-F", ssh_config] if ssh_config else []) + ["-o", "BatchMode=yes", "-o", "ConnectTimeout=20", host, "LC_ALL=C df -Pk " + path]
    try:
        r = subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=SSH_TIMEOUT_S)
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    return parse_df(r.stdout) if r.returncode == 0 else None


def decide_blind(prev, now):
    """Pure, after a failed measurement -> (new_blind_state, alert?). prev: {"failures", "alerted_at"}."""
    failures = prev.get("failures", 0) + 1
    alerted_at = prev.get("alerted_at", 0)
    if failures >= BLIND_AFTER and now - alerted_at >= BLIND_REPEAT_S:
        return {"failures": failures, "alerted_at": now}, True
    return {"failures": failures, "alerted_at": alerted_at}, False


def level_message(kind, label, free_gb, total_gb, warn_gb, crit_gb):
    if kind == "recovered":
        return "%s, lemez: ismét rendben, %.0f GB szabad (%.0f GB-ból)." % (label, free_gb, total_gb)
    if kind == "crit":
        return ("SÜRGŐS, %s: csak %.1f GB szabad a lemezen (%.0f GB-ból, küszöb %d GB). Az adatbázis is ezen a lemezen van: "
                "ha betelik, a szolgáltatás leáll." % (label, free_gb, total_gb, crit_gb))
    return "Figyelem, %s: %.0f GB szabad a lemezen (%.0f GB-ból, küszöb %d GB)." % (label, free_gb, total_gb, warn_gb)


def send_agent(text, root):
    """An inter-agent message to the main agent, as disk-free-watch.py sends it; the token reaches no argv."""
    try:
        with open(os.path.join(root, "store", ".dashboard-token")) as f:
            token = f.read().strip()
        body = json.dumps({"from": "marveen", "to": "marveen", "content": TAG + text}).encode("utf-8")
        req = urllib.request.Request("http://localhost:3420/api/messages", data=body, method="POST",
                                     headers={"Content-Type": "application/json", "Authorization": "Bearer " + token})
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status == 200
    except (OSError, ValueError):
        return False


def send_owner(text, root):
    try:
        return subprocess.run([os.path.join(root, "scripts", "notify.sh"), text], capture_output=True, text=True, timeout=60).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def send(text, owner_too, root):
    """True only when everyone who had to be told was told."""
    agent = send_agent(text, root)
    owner = send_owner(text, root) if owner_too else True
    if not (agent and owner):
        print("remote-disk-watch: sent agent=%s owner=%s" % (agent, owner if owner_too else "-"), file=sys.stderr)
    return agent and owner


def step(state, reading, now, label, warn_gb, crit_gb):
    """Pure: one run. -> (new_state, [(text, owner_too)]). state: {"level", "alerted_at", "owner_told", "blind"}."""
    blind = state.get("blind") if isinstance(state.get("blind"), dict) else {}
    if reading is None:
        new_blind, alert = decide_blind(blind, now)
        text = ("%s: a lemez szabad helye nem mérhető, %d mérés óta. Ilyenkor a betelésére sem jön figyelmeztetés." % (label, new_blind["failures"]))
        return dict(state, blind=new_blind), [(text, False)] if alert else []
    free_gb, total_gb = reading
    messages = []
    if blind.get("alerted_at"):
        messages.append(("%s: a lemez szabad helye ismét mérhető, %.0f GB szabad." % (label, free_gb), False))
    new, kind = dfw.decide(state, free_gb, now, warn_gb, crit_gb, CRIT_REPEAT_S)
    new["owner_told"] = bool(state.get("owner_told"))
    if kind:
        messages.append((level_message(kind, label, free_gb, total_gb, warn_gb, crit_gb), kind == "crit" or (kind == "recovered" and new["owner_told"])))
        new["owner_told"] = kind == "crit" or (kind == "warn" and new["owner_told"])
    return new, messages


def main(argv=None):
    ap = argparse.ArgumentParser(description="free-space watcher for a server reached over ssh (read-only)")
    ap.add_argument("--host", required=True, help="the ssh alias of the server")
    ap.add_argument("--ssh-config", default="", help="the ssh config file that has the alias")
    ap.add_argument("--path", default="/", help="a path on the watched volume of the server")
    ap.add_argument("--label", default="Szerver", help="the server's name in the messages")
    ap.add_argument("--warn-gb", type=float, default=40)
    ap.add_argument("--crit-gb", type=float, default=20)
    ap.add_argument("--state", default=os.path.join(ROOT, "store", "remote-disk-watch.json"))
    ap.add_argument("--dry-run", action="store_true", help="print the messages; send nothing, save nothing")
    ap.add_argument("--ssh", default="/usr/bin/ssh", help="tests: the ssh to call")
    ap.add_argument("--root", default=ROOT, help="tests: the install root (notify.sh, store/.dashboard-token)")
    args = ap.parse_args(argv)
    if not HOST.fullmatch(args.host) or not REMOTE_PATH.fullmatch(args.path):
        ap.error("--host is a plain ssh alias, --path an absolute path of plain characters")
    if not 0 < args.crit_gb < args.warn_gb:
        ap.error("--crit-gb must be above 0 and below --warn-gb")

    reading = measure(args.ssh, args.ssh_config, args.host, args.path)
    saved = dfw.load_state(args.state)
    state, messages = step(saved, reading, int(time.time()), args.label, args.warn_gb, args.crit_gb)
    measured = "not measured, failure %d in a row" % state["blind"]["failures"] if reading is None else "%.1f GB free, level %s" % (reading[0], state["level"])
    if args.dry_run:
        for text, owner_too in messages:
            print("[%s] %s" % ("agent+owner" if owner_too else "agent", text))
        print("remote-disk-watch: %s (dry run)" % measured)
        return 1 if reading is None else 0
    if not all([send(text, owner_too, args.root) for text, owner_too in messages]):
        print("remote-disk-watch: %s, the alert could NOT be sent to everyone" % measured, file=sys.stderr)
        if reading is not None:
            return 1
        # Keep counting the failures, but not as told: the alert stays due.
        state["blind"]["alerted_at"] = (saved.get("blind") or {}).get("alerted_at", 0)
    try:
        dfw.save_state(args.state, state)
    except OSError as e:
        print("remote-disk-watch: cannot save state: %s" % e, file=sys.stderr)
        return 1
    print("remote-disk-watch: %s%s" % (measured, ", told %d" % len(messages) if messages else ""), file=sys.stderr if reading is None else sys.stdout)
    return 1 if reading is None else 0


if __name__ == "__main__":
    sys.exit(main())
