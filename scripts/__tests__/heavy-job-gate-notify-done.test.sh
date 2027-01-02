#!/usr/bin/env bash
# Hermetic test of scripts/heavy-job-gate.sh --notify-done: a copy of the wrapper next to a FAKE gate
# (heavy-job-gate.py: records its argv, exits with $FAKE_RC) and a FAKE agent-msg.sh (records its argv).
# Run: bash scripts/__tests__/heavy-job-gate-notify-done.test.sh
set -u
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/heavy-job-gate.sh"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
cp "$SRC" "$T/heavy-job-gate.sh"
cat > "$T/heavy-job-gate.py" <<'PY'
import os, sys
open(os.environ["T"] + "/gate.argv", "w").write("\n".join(sys.argv[1:]) + "\n")
sys.exit(int(os.environ.get("FAKE_RC", "0")))
PY
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$@" > "$T/msg.argv"\n' > "$T/agent-msg.sh"
chmod +x "$T"/*.sh
export T; fail=0
ok() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: got [$2] want [$3]"; fail=1; fi; }
rm -f "$T"/*.argv; unset HEAVY_JOB_AGENT

# 1. without the flag: no message, args pass through unchanged, exit code kept
FAKE_RC=3 "$T/heavy-job-gate.sh" --agent a1 --label L -- true; rc=$?
ok "no flag: exit code passes" "$rc" 3
ok "no flag: no message" "$([ -e "$T/msg.argv" ] && echo sent || echo none)" none

# 2. with the flag: message from the agent to itself, flag stripped before the gate, exit code kept
FAKE_RC=7 "$T/heavy-job-gate.sh" --agent a1 --label L1 --notify-done -- echo --notify-done >/dev/null 2>&1; rc=$?
ok "flag: exit code passes" "$rc" 7
ok "flag: gate argv has no --notify-done before --" "$(sed -n '1,/^--$/p' "$T/gate.argv" | grep -c -- '--notify-done')" 0
ok "flag: the command after -- is untouched" "$(grep -c -- '--notify-done' "$T/gate.argv")" 1
ok "flag: from and to are the agent" "$(sed -n '1,2p' "$T/msg.argv" | tr '\n' ' ')" "a1 a1 "
ok "flag: text carries label and exit" "$(sed -n 3p "$T/msg.argv" | grep -c 'label=L1 exit=7')" 1

# 3. the flag without an agent: warning, gate still runs, no message
rm -f "$T"/*.argv
FAKE_RC=0 "$T/heavy-job-gate.sh" --notify-done -- true 2>/dev/null; rc=$?
ok "no agent: gate ran" "$([ -e "$T/gate.argv" ] && echo ran || echo not)" ran
ok "no agent: no message" "$([ -e "$T/msg.argv" ] && echo sent || echo none)" none

# 4. the agent from HEAVY_JOB_AGENT is enough
rm -f "$T"/*.argv
HEAVY_JOB_AGENT=a2 FAKE_RC=0 "$T/heavy-job-gate.sh" --label L4 --notify-done -- true >/dev/null 2>&1
ok "env agent: message goes to it" "$(sed -n '1,2p' "$T/msg.argv" | tr '\n' ' ')" "a2 a2 "

exit $fail
