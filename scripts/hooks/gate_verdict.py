"""The verdict mark a gate leaves for the launcher (HOOKVERDICT1202). The python twin of gate-verdict.mjs.

Claude Code treats exit 0 with an empty stdout as "allow", and a gate whose main branch never ran looks exactly
like that. The launcher (gate-run.sh, switched on) lets an exit 0 through only when the gate also left this mark,
written as the first step of its main branch.

The mark goes to the file named by GATE_VERDICT_FILE, which only the launcher sets. It is written ONLY into an
existing, empty file called "verdict" inside a "gate-run.*" directory, never through a symlink and never created
here: a gate must not become a way to overwrite an arbitrary file. Not a hook: a helper the gates import.
"""
import os
import stat

GATE_VERDICT_ENV = "GATE_VERDICT_FILE"
# The launcher's one-time nonce, written into the mark: a mark without this run's nonce does not count.
GATE_VERDICT_NONCE_ENV = "GATE_VERDICT_NONCE"


def mark_entered(environ=None):
    """Mark that the gate's main branch started. Never raises; returns whether the mark was written."""
    env = os.environ if environ is None else environ
    path = env.get(GATE_VERDICT_ENV) or ""
    if os.path.basename(path) != "verdict" or not os.path.basename(os.path.dirname(path)).startswith("gate-run."):
        return False
    fd = -1
    try:
        fd = os.open(path, os.O_WRONLY | getattr(os, "O_NOFOLLOW", 0))
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size != 0:
            return False
        os.write(fd, ("entered %s\n" % (env.get(GATE_VERDICT_NONCE_ENV) or "")).encode("ascii", "replace"))
        return True
    except Exception:
        return False
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except Exception:
                pass
