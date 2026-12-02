#!/usr/bin/env bash
# The update finalizer names where it was when it disappeared (FINSTAGE930, #1740).
#
# The verdict went missing on installs where the detached finalizer reached the
# restart and then was simply gone: nothing told "killed" apart from "never got
# to _write". The finalizer now logs a `stage=` line before each step and traps
# TERM/HUP/INT with the stage it was in. These tests RUN the generated finalizer
# (extracted from update.sh, as felugyeleti-riasztas.test.sh does) against fake
# stop/start/curl/systemctl, and pin:
#   1. the order of the stage= lines on the success path;
#   2. the order on the rollback path (the dashboard never answers);
#   3. a TERM delivered during the restart prints the trap line naming that stage,
#      and (the trap is non-fatal on purpose) the finalizer still writes the verdict.
#
# Run:  bash scripts/__tests__/update-finalize-stages.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
FAILS=0
N=0

check() { N=$((N+1)); if [ "$2" = "0" ]; then echo "PASS  $1"; else echo "FAIL  $1${3:+  -- $3}"; FAILS=$((FAILS+1)); fi; }

SANDBOX="$(mktemp -d "${TMPDIR:-/tmp}/finstage.XXXXXX")"
trap 'rm -rf "$SANDBOX"' EXIT

F="$SANDBOX/fin"; mkdir -p "$F/store" "$F/scripts" "$F/bin"
python3 - "$ROOT/update.sh" "$F/finalize.sh" <<'EXTRACT'
import sys
src = open(sys.argv[1], encoding='utf-8').read()
i = src.index("cat > \"$FINALIZE_SCRIPT\" <<'FINALIZE_EOF'")
j = src.index("\nFINALIZE_EOF\n", i)
open(sys.argv[2], 'w', encoding='utf-8').write(src[i:j].split('\n', 1)[1] + '\n')
EXTRACT

printf 'MAIN_AGENT_ID=teszt\n' > "$F/.env"
printf '#!/usr/bin/env bash\nexit 0\n' > "$F/scripts/stop.sh"
# start.sh can deliver a TERM to its caller (the finalizer) on request, which is
# what a reaper does to the finalizer in the field.
cat > "$F/scripts/start.sh" <<'ST'
#!/usr/bin/env bash
[ "${SEND_TERM:-0}" = "1" ] && kill -TERM "$PPID"
exit 0
ST
# curl: optionally count attempts, fail forever, or answer after LATE_UP failures.
cat > "$F/bin/curl" <<'CU'
#!/usr/bin/env bash
if [ -n "${CURL_COUNT:-}" ]; then
  n=0
  [ -f "$CURL_COUNT" ] && read -r n < "$CURL_COUNT"
  n=$((n+1))
  echo "$n" > "$CURL_COUNT"
  [ "$n" -le "${LATE_UP:-0}" ] && exit 7
fi
[ "${HEALTH_DOWN:-0}" = "1" ] && exit 7
exit 0
CU
printf '#!/usr/bin/env bash\nexit 0\n' > "$F/bin/sleep"     # keep the failing health poll fast
printf '#!/usr/bin/env bash\nexit 1\n' > "$F/bin/pidof"     # no systemd: _unit_drift is a no-op
chmod +x "$F/scripts/stop.sh" "$F/scripts/start.sh" "$F/bin/curl" "$F/bin/sleep" "$F/bin/pidof"

fin_run() {  # fin_run VAR=value... ; prints the finalizer's combined output
  ( cd "$F" && env PATH="$F/bin:$PATH" "$@" \
      bash "$F/finalize.sh" "$F" "" "" 3420 "$F/store/res.json" "$F/store/built" "" "" 0 ) 2>&1
}
stages() { sed -n 's/^\[finalize\] stage=\([a-z-]*\) .*/\1/p' | paste -sd' ' -; }

# 1. success path
out="$(fin_run HEALTH_DOWN=0)"
got="$(stages <<<"$out")"
check "1 success path: stage order is restart unit-drift health write-verdict" \
  "$([ "$got" = "restart unit-drift health write-verdict" ] && echo 0 || echo 1)" "got: $got"
check "1 success path still writes the verdict" \
  "$(grep -q '"status":"success"' "$F/store/res.json" 2>/dev/null && echo 0 || echo 1)"
check "1 no signal line when nothing signals the finalizer" \
  "$(grep -q 'SIGNAL caught' <<<"$out" && echo 1 || echo 0)"
check "1 the verdict is renamed into place: no temp file is left next to it" \
  "$(ls -A "$F/store" | grep -q '\.tmp$' && echo 1 || echo 0)" "$(ls -A "$F/store")"
check "1 _write renames its temp file over the result file" \
  "$(awk 'index($0, "_write() {") == 1 {p=1} p {print} p && /^}/ {exit}' "$F/finalize.sh" | grep -qF 'mv -f "$RESULT_FILE.$$.tmp" "$RESULT_FILE"' && echo 0 || echo 1)"

# 2. rollback path (the dashboard never answers)
rm -f "$F/store/res.json"
out="$(fin_run HEALTH_DOWN=1 CURL_COUNT="$F/curl-count")"
got="$(stages <<<"$out")"
check "2 rollback path: stage order is restart unit-drift health rollback" \
  "$([ "$got" = "restart unit-drift health rollback" ] && echo 0 || echo 1)" "got: $got"
check "2 rollback path writes the failed verdict" \
  "$(grep -q '"status":"failed"' "$F/store/res.json" 2>/dev/null && echo 0 || echo 1)"
check "2 both health checks exhaust 120 attempts each" \
  "$([ "$(cat "$F/curl-count")" = 240 ] && echo 0 || echo 1)" "calls: $(cat "$F/curl-count")"

# 3. TERM during the restart
rm -f "$F/store/res.json"
out="$(fin_run SEND_TERM=1)"
check "3 TERM during the restart prints the trap line with stage=restart" \
  "$(grep -q '^\[finalize\] SIGNAL caught in stage=restart ' <<<"$out" && echo 0 || echo 1)" "$(grep SIGNAL <<<"$out")"
check "3 the trap line comes after stage=restart and before stage=unit-drift" \
  "$(awk '/^\[finalize\] stage=restart /{r=NR} /SIGNAL caught/{s=NR} /^\[finalize\] stage=unit-drift /{u=NR} END{if (r && s>r && u>s) exit 0; exit 1}' <<<"$out" && echo 0 || echo 1)"

check "3 the finalizer survives the TERM and still writes the success verdict" \
  "$(grep -q '"status":"success"' "$F/store/res.json" 2>/dev/null && echo 0 || echo 1)"

# 4. a slow dashboard answers on attempt 31, within the extended health window
rm -f "$F/store/res.json" "$F/curl-count"
out="$(fin_run LATE_UP=30 CURL_COUNT="$F/curl-count")"
got="$(stages <<<"$out")"
check "4 late dashboard writes the success verdict" \
  "$(grep -q '"status":"success"' "$F/store/res.json" 2>/dev/null && echo 0 || echo 1)"
check "4 late dashboard: stage order is restart unit-drift health write-verdict" \
  "$([ "$got" = "restart unit-drift health write-verdict" ] && echo 0 || echo 1)" "got: $got"
check "4 late dashboard succeeds on attempt 31" \
  "$([ "$(cat "$F/curl-count")" = 31 ] && echo 0 || echo 1)" "calls: $(cat "$F/curl-count")"

# 5. A TERM while the verdict is being written. Under bash 5.2 a trapped signal that arrives while
# the shell runs a $(...) ends with "unexpected EOF", abandons the `if _health; then ... _finish` block and goes on
# to the rollback: a good update rolled back, no verdict (seen in the field). The verdict path now runs no
# $(...). Injection: a python3 on PATH that TERMs the finalizer (its grandparent through the $(...) subshell) on
# its first call -- the helper the old _write ran inside $(...). A _write without a helper is not reached by it.
B5="$SANDBOX/bin5"; mkdir -p "$B5"
cat > "$B5/python3" <<'PY'
#!/usr/bin/env bash
if [ ! -e "$SIGNAL_ONCE" ]; then : > "$SIGNAL_ONCE"; pp=$(ps -o ppid= -p "$PPID" 2>/dev/null || awk '{print $4}' "/proc/$PPID/stat"); kill -TERM "${pp// /}"; fi
s=$(cat); printf '"%s"\n' "$s"
PY
chmod +x "$B5/python3"
rm -f "$F/store/res.json" "$F/curl-count"
out="$( ( cd "$F" && env PATH="$B5:$F/bin:$PATH" SIGNAL_ONCE="$SANDBOX/once5" \
  bash "$F/finalize.sh" "$F" "" "" 3420 "$F/store/res.json" "$F/store/built" "" "" 0 ) 2>&1 )"
got="$(stages <<<"$out")"
check "5 a TERM during the verdict write: no 'unexpected EOF'" \
  "$(grep -q 'unexpected EOF' <<<"$out" && echo 1 || echo 0)" "$(grep 'unexpected EOF' <<<"$out" | head -2 | tr '\n' ' ')"
check "5 a TERM during the verdict write: stage order is restart unit-drift health write-verdict (no rollback)" \
  "$([ "$got" = "restart unit-drift health write-verdict" ] && echo 0 || echo 1)" "got: $got"
check "5 a TERM during the verdict write: the success verdict is written" \
  "$(grep -q '"status":"success"' "$F/store/res.json" 2>/dev/null && echo 0 || echo 1)"

# 5b. The same rule as source: no $(...) (arithmetic $((...)) is fine) in _write, _escv, the trap, the stage line
# or the clock helpers they use.
body_of() { awk -v start="$1" 'index($0, start) == 1 {p=1} p {print} p && /^}/ {exit}' "$F/finalize.sh"; }
comsub() { grep -E '\$\([^(]'; }
for fn in '_write() {' '_escv() {' '_hms() {'; do
  check "5b ${fn%% *} runs no \$(...)" "$(body_of "$fn" | comsub >/dev/null && echo 1 || echo 0)" "$(body_of "$fn" | comsub)"
done
check "5b the trap, _stage and _epoch run no \$(...)" \
  "$(grep -E '^(trap |_stage\(\)|_epoch\(\))' "$F/finalize.sh" | comsub >/dev/null && echo 1 || echo 0)" "$(grep -E '^(trap |_stage\(\)|_epoch\(\))' "$F/finalize.sh" | comsub)"
# the clock helpers (from _PT=0 up to _stage) and the two writers, run on their own
{ sed -n '/^_PT=0/,/^_stage()/p' "$F/finalize.sh"; body_of '_escv() {'; body_of '_write() {'; } > "$SANDBOX/write5b.sh"
( cd "$F" && RESULT_FILE="$SANDBOX/res5b.json" REBASE="" OLD_SHORT=o NEW_SHORT=n WARN_MSG=$'say "hi" \\ \n\ttab \001 end' \
    bash -c '. "$1"; _write warning restart 0 "$WARN_MSG"' _ "$SANDBOX/write5b.sh" ) > "$SANDBOX/write5b.out" 2>&1
check "5b the verdict JSON is valid with quotes, backslashes, newlines and control characters in the message" \
  "$(python3 -c 'import json,sys,time; d=json.load(open(sys.argv[1])); assert d["message"] == "say \"hi\" \\ \n\ttab   end", d; assert abs(d["ts"] - time.time()) < 60, d' "$SANDBOX/res5b.json" >/dev/null 2>&1 && echo 0 || echo 1)" \
  "$(cat "$SANDBOX/res5b.json" "$SANDBOX/write5b.out" 2>/dev/null)"

# 6. update.sh puts the finalizer in place by a rename, so a finalizer that is still running keeps
# its own text. Runs the generating block of update.sh (from FINALIZE_SCRIPT_PATH= to the line that points
# FINALIZE_SCRIPT back at it) while a script at that path is running, and checks the running one is untouched.
I6="$SANDBOX/inst6"; mkdir -p "$I6/store"
printf 'sleep 1\necho six-old-1\necho six-old-2\n' > "$I6/store/update-finalize.sh"
ino0="$(ls -i "$I6/store/update-finalize.sh" | awk '{print $1}')"
( bash "$I6/store/update-finalize.sh" > "$SANDBOX/run6.out" 2>&1 ) &
p6=$!
python3 - "$ROOT/update.sh" "$SANDBOX/gen6.sh" <<'EXTRACT'
import sys
src = open(sys.argv[1], encoding='utf-8').read()
i = src.index('FINALIZE_SCRIPT_PATH="$INSTALL_DIR/store/update-finalize.sh"')
j = src.index('FINALIZE_SCRIPT="$FINALIZE_SCRIPT_PATH"\n', i)
open(sys.argv[2], 'w', encoding='utf-8').write(src[i:j] + 'FINALIZE_SCRIPT="$FINALIZE_SCRIPT_PATH"\n')
EXTRACT
( INSTALL_DIR="$I6" RESULT_PHASE="" RESULT_MSG="" bash -c 'set -e; source "$1"' _ "$SANDBOX/gen6.sh" ) > "$SANDBOX/gen6.out" 2>&1
gen_rc=$?
wait "$p6"
ino1="$(ls -i "$I6/store/update-finalize.sh" | awk '{print $1}')"
check "6 the generating block ran" "$([ "$gen_rc" = 0 ] && echo 0 || echo 1)" "$(cat "$SANDBOX/gen6.out")"
check "6 the new finalizer is in place (the inode changed, no temp file left)" \
  "$([ "$ino0" != "$ino1" ] && grep -q 'Detached update finalizer' "$I6/store/update-finalize.sh" && [ -z "$(ls "$I6/store" | grep '\.tmp$')" ] && echo 0 || echo 1)" "inode $ino0 -> $ino1"
check "6 the finalizer that was running kept its own text" \
  "$([ "$(cat "$SANDBOX/run6.out")" = "$(printf 'six-old-1\nsix-old-2')" ] && echo 0 || echo 1)" "$(cat "$SANDBOX/run6.out")"

echo
if [ "$FAILS" -gt 0 ]; then echo "$FAILS FAILED of $N" >&2; exit 1; fi
echo "OK: $N checks passed."
