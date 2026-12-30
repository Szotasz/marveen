#!/bin/bash
# What limit-monitor.sh must catch -- and what it must stay quiet about.
#
# The monitor is the only thing that can report an exhausted Claude quota: the
# agent cannot, it is the one out of tokens. So a MISS here is silent, and that
# is the failure this file exists to prevent. Every case runs the real script in
# an isolated install dir, with HOME pointed at an empty directory so no bot
# token is found and the alert is logged instead of sent to the owner.
set -u

# Hermetic (#1555 review round 1): inside an agent session the inherited
# channel state dir points at a live access.json / bot token.
unset TELEGRAM_STATE_DIR SLACK_STATE_DIR DISCORD_STATE_DIR GOOGLECHAT_STATE_DIR TEAMS_STATE_DIR
INSTALL_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
BASE="$(mktemp -d)"
trap 'rm -rf "$BASE"' EXIT
FAILED=0
pass(){ echo "  PASS  $*"; }
fail(){ echo "  FAIL  $*"; FAILED=1; }

# Own tmux server (empty): otherwise the case would capture the real fleet's
# panes and every result would depend on what happens to be on screen.
#
# #1565 item 5: TMUX_TMPDIR ALONE DOES NOT ISOLATE. While $TMUX is set --
# and it always is, because the suite runs inside an agent's pane -- tmux takes
# the socket from $TMUX and ignores TMUX_TMPDIR entirely. Measured 2026-09-21:
# with TMUX_TMPDIR pointed at an empty directory, `tmux list-sessions` still
# returned all six live fleet sessions. So every case was reading the fleet's
# screens, and the verdict depended on what happened to be printed there at
# that second: a pane showing "Claude usage limit reached" turns every quiet
# case into a false alarm (measured on a separate server with planted text),
# and can also make a positive case pass for the wrong reason. That is the
# whole of the "red in the harness, green on its own" flake -- not the harness.
unset TMUX TMUX_PANE
export TMUX_TMPDIR="$BASE/tmux"; mkdir -p "$TMUX_TMPDIR"
# And prove the isolation instead of trusting it: this comment claimed it for
# months while it was false. An error here is FINE (no server = no panes); what
# must never happen is tmux answering with a session name.
if tmux list-sessions -F '#{session_name}' 2>/dev/null | grep -q .; then
  echo "  FAIL  tmux isolation BROKEN: the cases can see live sessions:"
  tmux list-sessions -F '#{session_name}' 2>/dev/null | sed 's/^/          /'
  echo "        Every result below would depend on what is on those screens."
  exit 1
fi

new_case() {
  local c="$BASE/$1"; mkdir -p "$c/scripts" "$c/store" "$c/fakehome"
  cp "$INSTALL_DIR/scripts/limit-monitor.sh" "$c/scripts/"
  # The monitor sources scripts/lib/send-telegram.sh, so a case dir without it
  # is not a smaller install -- it is a BROKEN one, and the difference would
  # only show up as a silently missing send. Copy what a real install has.
  mkdir -p "$c/scripts/lib"; cp "$INSTALL_DIR/scripts/lib/send-telegram.sh" "$c/scripts/lib/"
  # CHATID0: the owner-chat resolver, same reason -- its absence is a silently
  # broken install, not a smaller one.
  cp "$INSTALL_DIR/scripts/lib/owner-chat.sh" "$c/scripts/lib/"
  # MIOHEREDOC902: the measured quota path now lives in its own file.
  cp "$INSTALL_DIR/scripts/lib/quota-check.py" "$c/scripts/lib/"
  # Same reason as send-telegram.sh above, found 2026-09-21: the monitor sources
  # scripts/lib/content-hash.sh for the dedupe hash, and without it every tick
  # logged "content_hash UNAVAILABLE -- dedupe disabled ... (fail-open)". The
  # cases still passed, so the gap was invisible -- but the text-path dedupe was
  # never actually exercised: it was switched off in every single case.
  cp "$INSTALL_DIR/scripts/lib/content-hash.sh" "$c/scripts/lib/"
  printf 'MAIN_AGENT_ID=probe\nALLOWED_CHAT_ID=1\n' > "$c/.env"
  echo "$c"
}

# A case that can actually DELIVER: a bot token plus a curl stub standing in for
# the Bot API. Without this the dedupe assertions were passing for the wrong
# reason -- the old code stamped before sending, so "no token" still suppressed
# the second alert. Now the stamp depends on a real delivery, so the test has to
# provide one.
#   deliver_case <name> <ok|fail>
deliver_case() {
  local c; c="$(new_case "$1")"
  mkdir -p "$c/fakehome/.claude/channels/telegram" "$c/fakebin"
  printf 'TELEGRAM_BOT_TOKEN=123456:AAfake-token-for-tests\n' \
    > "$c/fakehome/.claude/channels/telegram/.env"
  if [ "$2" = "ok" ]; then
    printf '#!/bin/sh\nprintf %%s "{\\"ok\\":true,\\"result\\":{}}"\nexit 0\n' > "$c/fakebin/curl"
  else
    # An HTTP 200 carrying ok:false -- the exact shape that used to be invisible.
    printf '#!/bin/sh\nprintf %%s "{\\"ok\\":false,\\"error_code\\":400,\\"description\\":\\"Bad Request: chat not found\\"}"\nexit 0\n' > "$c/fakebin/curl"
  fi
  chmod +x "$c/fakebin/curl"
  echo "$c"
}
run_case() { (cd "$1" && HOME="$1/fakehome" PATH="$1/fakebin:$PATH" bash scripts/limit-monitor.sh >/dev/null 2>&1); }
# Same, with QUOTA_MAX_AGE_SEC set: that knob reaches the monitor through the
# process environment, not through .env like MAIN_AGENT_ID, so a case cannot
# set it by writing a file.
#   run_case_age <case_dir> <value>
run_case_age() { (cd "$1" && HOME="$1/fakehome" PATH="$1/fakebin:$PATH" QUOTA_MAX_AGE_SEC="$2" bash scripts/limit-monitor.sh >/dev/null 2>&1); }
# An alert was RAISED -- deliberately independent of whether it was delivered.
# The old form grepped only "ALERT wanted", the line for a case with no bot
# token, so the moment a case could actually deliver, the same true state read
# as "no alert". What these cases assert is that the monitor DECIDED to alert;
# whether the send succeeded is a separate question with its own cases below.
alerted() { grep -qE 'ALERT (wanted|sent|send FAILED)' "$1/store/limit-monitor.log" 2>/dev/null; }

echo "(a) text signals that MUST alert"
i=0
while IFS= read -r line; do
  [ -z "$line" ] && continue
  i=$((i+1)); C="$(new_case "pos$i")"
  printf '%s\n' "$line" > "$C/store/channels.log"
  run_case "$C"
  if alerted "$C"; then pass "$line"; else fail "missed: $line"; fi
done <<'LINES'
Claude usage limit reached. Your limit will reset at 10pm.
5-hour limit reached, resets 11pm
You've reached your weekly limit for Opus.
Approaching your usage limit
Approaching Opus weekly limit, 5% left
Session limit reached, resets at 2am
API Error: 429 Too Many Requests
rate_limit_error
Out of credits
You've hit your Fable limit · resets 10pm
You've hit your 5-hour limit · resets 10:30am (UTC)
LINES

echo "(b) noise that must stay quiet"
i=0
while IFS= read -r line; do
  [ -z "$line" ] && continue
  i=$((i+1)); C="$(new_case "neg$i")"
  printf '%s\n' "$line" > "$C/store/channels.log"
  run_case "$C"
  if alerted "$C"; then fail "false alarm: $line"; else pass "$line"; fi
done <<'LINES'
2026-08-18 20:00:00 [heartbeat] all agents healthy
API Error: 529 Overloaded. This is a server-side issue, usually temporary
Mailjet free tier: 200 email/nap limit
limit-monitor: signal unchanged, already alerted
  ⎿  $ cd /Users/alice/wt-modellimit && grep -n 'grep -iE "usage limit reached' scripts/limit-monitor.sh
$ grep -iE "usage limit reached|hit your" store/channels.log
$ echo "You've hit your 5-hour limit" >> notes.txt
LINES

echo "(c) the measured path: rate_limits from the status line"
now=$(date +%s); reset=$((now + 3600))

C="$(deliver_case quota_hit ok)"
printf '{"written_at":%d,"rate_limits":{"five_hour":{"used_percentage":94,"resets_at":%d}}}\n' "$now" "$reset" \
  > "$C/store/.claude-rate-limits.json"
run_case "$C"
if grep -q "quota:five_hour" "$C/store/limit-monitor.log" 2>/dev/null; then
  pass "94% of the 5-hour window alerts"
else
  fail "94% of the 5-hour window did not alert"
fi
# Same window twice must not alert twice; the dedupe key carries resets_at, so
# the NEXT window (new reset time) is free to alert again.
: > "$C/store/limit-monitor.log"
run_case "$C"
if grep -q "quota signal unchanged" "$C/store/limit-monitor.log" 2>/dev/null; then
  pass "the same window is not re-alerted"
else
  fail "the same window alerted twice"
fi
# Creeping up inside the SAME window must stay quiet: keying on the raw
# percentage would mean a fresh alert for every point between 90 and 100.
printf '{"written_at":%d,"rate_limits":{"five_hour":{"used_percentage":97,"resets_at":%d}}}\n' "$now" "$reset" \
  > "$C/store/.claude-rate-limits.json"
: > "$C/store/limit-monitor.log"
run_case "$C"
if alerted "$C"; then
  fail "94% -> 97% in the same window alerted twice"
else
  pass "94% -> 97% in the same window stays at one alert"
fi
# Running out completely is a new level, and must be said out loud.
printf '{"written_at":%d,"rate_limits":{"five_hour":{"used_percentage":100,"resets_at":%d}}}\n' "$now" "$reset" \
  > "$C/store/.claude-rate-limits.json"
: > "$C/store/limit-monitor.log"
run_case "$C"
if alerted "$C"; then
  pass "100% alerts even though 90% already did"
else
  fail "100% was swallowed by the 90% alert"
fi
# A new window (new resets_at) starts clean.
printf '{"written_at":%d,"rate_limits":{"five_hour":{"used_percentage":94,"resets_at":%d}}}\n' "$now" "$((reset + 18000))" \
  > "$C/store/.claude-rate-limits.json"
: > "$C/store/limit-monitor.log"
run_case "$C"
if alerted "$C"; then
  pass "the next window alerts again"
else
  fail "the next window stayed silent"
fi

C="$(new_case quota_weekly)"
printf '{"written_at":%d,"rate_limits":{"seven_day":{"used_percentage":91,"resets_at":%d}}}\n' "$now" "$reset" \
  > "$C/store/.claude-rate-limits.json"
run_case "$C"
if grep -q "quota:seven_day" "$C/store/limit-monitor.log" 2>/dev/null; then
  pass "91% of the weekly window alerts"
else
  fail "91% of the weekly window did not alert"
fi

C="$(new_case quota_low)"
printf '{"written_at":%d,"rate_limits":{"five_hour":{"used_percentage":40,"resets_at":%d},"seven_day":{"used_percentage":12,"resets_at":%d}}}\n' "$now" "$reset" "$reset" \
  > "$C/store/.claude-rate-limits.json"
run_case "$C"
if alerted "$C"; then fail "alerted below the threshold"; else pass "40% / 12% stays quiet"; fi

# A window can roll over while the reading stays put: the numbers only move
# when a new API response brings them, so after the reset the same block sits
# there with resets_at in the past. Measured at the 22:00 rollover, 2026-08-18.
C="$(new_case quota_rolled_over)"
printf '{"written_at":%d,"rate_limits":{"five_hour":{"used_percentage":99,"resets_at":%d}}}\n' "$now" "$((now - 60))" \
  > "$C/store/.claude-rate-limits.json"
run_case "$C"
if alerted "$C"; then
  fail "alerted about a window that has already reset"
elif grep -q "already past their reset" "$C/store/limit-monitor.log" 2>/dev/null; then
  pass "a window past its reset is skipped, and says so"
else
  fail "the rolled-over window was skipped without a trace"
fi
# ...but a live window next to a rolled-over one must still get through.
C="$(new_case quota_mixed)"
printf '{"written_at":%d,"rate_limits":{"five_hour":{"used_percentage":99,"resets_at":%d},"seven_day":{"used_percentage":92,"resets_at":%d}}}\n' \
  "$now" "$((now - 60))" "$reset" > "$C/store/.claude-rate-limits.json"
run_case "$C"
if grep -q "quota:seven_day" "$C/store/limit-monitor.log" 2>/dev/null; then
  pass "the live weekly window still alerts beside a rolled-over one"
else
  fail "a rolled-over window silenced the live one next to it"
fi

# MIOHEREDOC902: a missing quota-check.py must be LOUD, never a silent skip --
# an empty quota reading and a healthy one look identical from the outside.
C="$(new_case quota_missing_py)"
rm -f "$C/scripts/lib/quota-check.py"
printf '{"written_at":%d,"rate_limits":{"five_hour":{"used_percentage":95,"resets_at":%d}}}\n' "$now" "$reset" \
  > "$C/store/.claude-rate-limits.json"
run_case "$C"
if grep -q "quota-check.py hianyzik" "$C/store/limit-monitor.log" 2>/dev/null; then
  pass "missing quota-check.py is logged loudly (fail-open, not silent)"
else
  fail "missing quota-check.py skipped SILENTLY"
fi
if alerted "$C"; then
  fail "missing quota-check.py must not raise a quota alert"
else
  pass "no phantom quota alert without the checker"
fi

C="$(new_case quota_stale)"
printf '{"written_at":%d,"rate_limits":{"five_hour":{"used_percentage":99,"resets_at":%d}}}\n' "$((now - 90000))" "$((now - 80000))" \
  > "$C/store/.claude-rate-limits.json"
run_case "$C"
if alerted "$C"; then
  fail "alerted on a day-old reading"
elif grep -q "quota file stale" "$C/store/limit-monitor.log" 2>/dev/null; then
  pass "a stale reading is skipped, and says so"
else
  fail "a stale reading was skipped without a trace"
fi
if grep -q "no usable written_at" "$C/store/limit-monitor.log" 2>/dev/null; then
  fail "a genuinely old stamp was reported as unstamped"
else
  pass "a genuinely old stamp is still reported as an age"
fi

# A missing / null / zero / non-numeric stamp, or a file that is not an object,
# used to become an age counted from 1970 ("stale (1790511588s)") or a
# traceback -- indistinguishable in the log from a truly old reading, or silent
# on stdout. Each must skip the measured path AND name the missing stamp.
for nostamp in 'missing|{"rate_limits":{"five_hour":{"used_percentage":99,"resets_at":%d}}}' \
               'null|{"written_at":null,"rate_limits":{"five_hour":{"used_percentage":99,"resets_at":%d}}}' \
               'zero|{"written_at":0,"rate_limits":{"five_hour":{"used_percentage":99,"resets_at":%d}}}' \
               'string|{"written_at":"abc","rate_limits":{"five_hour":{"used_percentage":99,"resets_at":%d}}}' \
               'bool|{"written_at":true,"rate_limits":{"five_hour":{"used_percentage":99,"resets_at":%d}}}' \
               'array|[%d]'; do
  name="${nostamp%%|*}"; fmt="${nostamp#*|}"
  C="$(new_case "quota_nostamp_$name")"
  # shellcheck disable=SC2059
  printf "$fmt\n" "$((now + 3600))" > "$C/store/.claude-rate-limits.json"
  run_case "$C"
  if alerted "$C"; then
    fail "nostamp/$name: alerted on a reading with no usable written_at"
  elif grep -q "quota file has no usable written_at" "$C/store/limit-monitor.log" 2>/dev/null \
       && ! grep -q "quota file stale" "$C/store/limit-monitor.log" 2>/dev/null; then
    pass "nostamp/$name: skipped, and logged as unstamped, not as an age"
  else
    fail "nostamp/$name: not logged as unstamped: $(grep -i quota "$C/store/limit-monitor.log" 2>/dev/null | tr '\n' ' ')"
  fi
done

echo "(d) a FAILED delivery must not suppress the retry"
# This is the case the whole honest-send contract exists for. The Bot API can
# answer HTTP 200 with {"ok":false} -- bad chat_id, blocked bot, mangled .env --
# and the old code could not tell that from a delivered alert: it stamped the
# dedupe key BEFORE sending and logged "ALERT sent" unconditionally. The result
# was the worst possible one: the alert nobody received, silenced forever by its
# own suppression stamp, on the one signal that cannot be reported any other way.
CF="$(deliver_case quota_fail fail)"
printf '{"written_at":%d,"rate_limits":{"five_hour":{"used_percentage":94,"resets_at":%d}}}\n' "$now" "$reset" \
  > "$CF/store/.claude-rate-limits.json"
run_case "$CF"
if grep -q "ALERT send FAILED" "$CF/store/limit-monitor.log" 2>/dev/null; then
  pass "an ok:false response is reported as a failure, not as a send"
else
  fail "an ok:false response was logged as a successful send"
fi
if [ -s "$CF/store/.limit-monitor-quota-state" ]; then
  fail "the dedupe stamp was written despite the delivery failing"
else
  pass "no dedupe stamp after a failed delivery"
fi
# ...and therefore the next tick must try again rather than call it old news.
: > "$CF/store/limit-monitor.log"
run_case "$CF"
if grep -q "quota signal unchanged" "$CF/store/limit-monitor.log" 2>/dev/null; then
  fail "the next tick suppressed an alert that was never delivered"
else
  pass "the next tick retries an undelivered alert"
fi

# The mirror case, so the pair above cannot pass for the wrong reason: with a
# delivering stub the stamp MUST appear. Without this, a bug that never stamps
# at all would look like a perfect result.
CO="$(deliver_case quota_ok_stamp ok)"
printf '{"written_at":%d,"rate_limits":{"five_hour":{"used_percentage":94,"resets_at":%d}}}\n' "$now" "$reset" \
  > "$CO/store/.claude-rate-limits.json"
run_case "$CO"
if [ -s "$CO/store/.limit-monitor-quota-state" ]; then
  pass "a delivered alert does write the dedupe stamp"
else
  fail "a delivered alert left no dedupe stamp -- alerts would repeat forever"
fi

echo "(e) QUOTAFELSOHATAR910: the staleness window must have a CEILING, not just a floor"
# The floor already behaved: any too-small or negative value made a fresh
# reading look stale, which is loud and harmless. The missing side was the
# ceiling, and it fails the dangerous way -- one mistyped zero and a DEAD
# reading passes as fresh, so the monitor alerts on numbers that describe a
# window which has since rolled over, or stays quiet about a real one. Measured
# 2026-09-10: QUOTA_MAX_AGE_SEC=216000000 produced no output at all.
# The fixture below is the shape that actually hurts: a day-old file that still
# claims a reset in the FUTURE, so with the guard switched off it alerts.
old_written=$((now - 90000))

C="$(new_case quota_age_too_big)"
printf '{"written_at":%d,"rate_limits":{"five_hour":{"used_percentage":99,"resets_at":%d}}}\n' "$old_written" "$((now + 3600))" \
  > "$C/store/.claude-rate-limits.json"
run_case_age "$C" 216000000
if alerted "$C"; then
  fail "an out-of-range QUOTA_MAX_AGE_SEC let a day-old reading raise an alert"
else
  pass "an out-of-range QUOTA_MAX_AGE_SEC cannot switch the staleness guard off"
fi
if grep -q "felso hatarnal" "$C/store/limit-monitor.log" 2>/dev/null; then
  pass "the rejected value is named in the log, with what is used instead"
else
  fail "the value was rejected SILENTLY -- the operator still believes it applies"
fi

C="$(new_case quota_age_not_a_number)"
printf '{"written_at":%d,"rate_limits":{"five_hour":{"used_percentage":99,"resets_at":%d}}}\n' "$old_written" "$((now + 3600))" \
  > "$C/store/.claude-rate-limits.json"
run_case_age "$C" abc
# NOT "did it stay quiet": on the pre-fix code it stayed quiet too, because the
# checker died before printing anything. Silence is what both the fallback and
# the crash look like, so asserting silence would pass for the wrong reason
# (measured: this exact assertion was green against the old source). What
# separates them is whether the run reached a VERDICT with the default in
# force -- the day-old reading must come out stale.
if grep -q "quota file stale" "$C/store/limit-monitor.log" 2>/dev/null; then
  pass "a non-numeric QUOTA_MAX_AGE_SEC falls back to the default, and the default is applied"
else
  fail "a non-numeric QUOTA_MAX_AGE_SEC left the round without a verdict"
fi
if alerted "$C"; then
  fail "a non-numeric QUOTA_MAX_AGE_SEC let a day-old reading raise an alert"
else
  pass "and no alert is raised from the day-old reading"
fi
if grep -q "nem szam" "$C/store/limit-monitor.log" 2>/dev/null; then
  pass "a non-numeric value is reported instead of dying into /dev/null"
else
  fail "a non-numeric value killed the checker silently (traceback swallowed)"
fi

# QUOTAMAXAGE1229: the likeliest typo is a SMALL one. One zero too many on the
# default is 216000 (2.5 days), and the first ceiling (604800) let it through:
# the day-old reading below then passed as fresh and raised an alert.
C="$(new_case quota_age_one_zero)"
printf '{"written_at":%d,"rate_limits":{"five_hour":{"used_percentage":99,"resets_at":%d}}}\n' "$old_written" "$((now + 3600))" \
  > "$C/store/.claude-rate-limits.json"
run_case_age "$C" 216000
if ! alerted "$C" && grep -q "quota file stale" "$C/store/limit-monitor.log" 2>/dev/null; then
  pass "one zero too many (216000) is refused: the day-old reading is stale"
else
  fail "QUOTA_MAX_AGE_SEC=216000 was accepted: a day-old reading passed as fresh"
fi
if grep -q "felso hatarnal" "$C/store/limit-monitor.log" 2>/dev/null; then
  pass "and the log names the refused value"
else
  fail "216000 was refused SILENTLY"
fi

# Empty is not a mistake (the default, without a note); a negative value is one.
C="$(new_case quota_age_empty)"
printf '{"written_at":%d,"rate_limits":{"five_hour":{"used_percentage":99,"resets_at":%d}}}\n' "$old_written" "$((now + 3600))" \
  > "$C/store/.claude-rate-limits.json"
run_case_age "$C" ""
if grep -q "quota file stale" "$C/store/limit-monitor.log" 2>/dev/null \
   && ! grep -q "quota-check.py uzenete" "$C/store/limit-monitor.log" 2>/dev/null; then
  pass "an empty QUOTA_MAX_AGE_SEC means the default, without a note"
else
  fail "an empty QUOTA_MAX_AGE_SEC did not end at the quiet default"
fi

C="$(new_case quota_age_negative)"
printf '{"written_at":%d,"rate_limits":{"five_hour":{"used_percentage":99,"resets_at":%d}}}\n' "$old_written" "$((now + 3600))" \
  > "$C/store/.claude-rate-limits.json"
run_case_age "$C" -21600
if grep -q "nem pozitiv" "$C/store/limit-monitor.log" 2>/dev/null \
   && grep -q "quota file stale" "$C/store/limit-monitor.log" 2>/dev/null; then
  pass "a negative QUOTA_MAX_AGE_SEC is refused with a note, and the default is applied"
else
  fail "a negative QUOTA_MAX_AGE_SEC was not refused out loud"
fi

# Positive control, so neither case above can pass for the wrong reason: a value
# INSIDE the range must be accepted, and must add no line to the log. Without
# this a checker that rejected everything would look perfect.
C="$(new_case quota_age_in_range)"
printf '{"written_at":%d,"rate_limits":{"five_hour":{"used_percentage":99,"resets_at":%d}}}\n' "$old_written" "$((now + 3600))" \
  > "$C/store/.claude-rate-limits.json"
run_case_age "$C" 7200
if grep -qE "nem szam|felso hatarnal|nem pozitiv" "$C/store/limit-monitor.log" 2>/dev/null; then
  fail "an in-range QUOTA_MAX_AGE_SEC was rejected -- the guard rejects everything"
else
  pass "an in-range QUOTA_MAX_AGE_SEC is accepted without noise"
fi
if grep -q "quota file stale" "$C/store/limit-monitor.log" 2>/dev/null; then
  pass "and it is the value actually in force (the day-old reading is stale)"
else
  fail "an in-range value was accepted but not applied"
fi

echo "(f) CHATID0: ALLOWED_CHAT_ID=0 resolves via the owner-chat helper"
# Portable in-place edit: BSD sed reads `-i 's/..'` as a backup suffix and
# leaves the file unchanged (#1555 review round 1), so rewrite through a temp.
set_placeholder_chat() {
  sed 's/^ALLOWED_CHAT_ID=1$/ALLOWED_CHAT_ID=0/' "$1/.env" > "$1/.env.tmp" && mv "$1/.env.tmp" "$1/.env"
}
# Real signal, real token, but ALLOWED_CHAT_ID=0 (the installer placeholder)
# with a paired access.json in the channel state dir -- must still send, to
# the REAL resolved id, never to "0".
C="$(deliver_case chatid0_paired ok)"
set_placeholder_chat "$C"
printf '{"allowFrom":["9999999"]}\n' > "$C/fakehome/.claude/channels/telegram/access.json"
: > "$C/fakebin/curl.log"
cat > "$C/fakebin/curl" <<'STUB'
#!/bin/bash
for a in "$@"; do
  case "$a" in
    chat_id=*) echo "SEEN_CHAT_ID:${a#chat_id=}" >> "$(dirname "$0")/curl.log" ;;
  esac
done
printf '%s' '{"ok":true,"result":{}}'
STUB
chmod +x "$C/fakebin/curl"
printf '%s\n' "You've reached your weekly limit for Opus." > "$C/store/channels.log"
run_case "$C"
if grep -q "SEEN_CHAT_ID:9999999" "$C/fakebin/curl.log" 2>/dev/null; then
  pass "ALLOWED_CHAT_ID=0 + paired access.json -> alerts the real resolved id"
else
  fail "ALLOWED_CHAT_ID=0 + paired access.json -> expected chat_id=9999999, log: $(cat "$C/fakebin/curl.log" 2>/dev/null)"
fi

# No access.json at all -> the monitor must stay silent, not send to "0".
# A Telegram install (bot token present). Without the token and with the
# dashboard outbox switched on, the monitor would queue instead (QUOTANOTICE1126,
# case (g)).
C="$(deliver_case chatid0_no_access ok)"
set_placeholder_chat "$C"
run_case "$C"
if grep -q "no ALLOWED_CHAT_ID in .env" "$C/store/limit-monitor.log" 2>/dev/null; then
  pass "ALLOWED_CHAT_ID=0, no access.json, Telegram bot -> exits quietly (no owner chat)"
else
  fail "ALLOWED_CHAT_ID=0, no access.json -> expected the no-owner-chat log line: $(cat "$C/store/limit-monitor.log" 2>/dev/null)"
fi

# Two paired DM entries -> the first one would be a guess, and a quota warning
# must not reach a stranger: no send, and the log says why (review round 1).
C="$(deliver_case chatid0_two_dm ok)"
set_placeholder_chat "$C"
printf '{"allowFrom":["9999999","8888888"]}\n' > "$C/fakehome/.claude/channels/telegram/access.json"
: > "$C/fakebin/curl.log"
printf '#!/bin/sh\necho sent >> "$(dirname "$0")/curl.log"\nprintf %%s "{\\"ok\\":true,\\"result\\":{}}"\n' > "$C/fakebin/curl"
chmod +x "$C/fakebin/curl"
printf '%s\n' "You've reached your weekly limit for Opus." > "$C/store/channels.log"
run_case "$C"
if [ ! -s "$C/fakebin/curl.log" ] && grep -q "2 DM entries" "$C/store/limit-monitor.log" 2>/dev/null; then
  pass "ALLOWED_CHAT_ID=0 + two DM entries -> no send, reason logged"
else
  fail "ALLOWED_CHAT_ID=0 + two DM entries -> expected no send + reason: curl=$(cat "$C/fakebin/curl.log" 2>/dev/null) log=$(cat "$C/store/limit-monitor.log" 2>/dev/null)"
fi

echo "(g) QUOTANOTICE1126: no Telegram bot token -> the dashboard owner-alert outbox, only while QUOTA_NOTICE is on"
# A Discord/Slack install has no Telegram bot token: the alert used to be logged
# and dropped. While the dashboard's QUOTA_NOTICE is on it goes into
# store/owner-alert-outbox/ for the dashboard to deliver (src/web/quota-notice.ts),
# and counts as handled. The dashboard signals "on" with the .enabled marker
# (syncOutboxMarker); these cases plant it the way the dashboard would.
# HOME is the case's empty fakehome and TELEGRAM_STATE_DIR is unset at the top,
# so no real bot token can leak in.
enable_outbox() { mkdir -p "$1/store/owner-alert-outbox" && : > "$1/store/owner-alert-outbox/.enabled"; }

# Off (no marker): the old behaviour, logged and dropped, nothing queued, no stamp.
C="$(new_case outbox_off_quota)"
printf '{"written_at":%d,"rate_limits":{"five_hour":{"used_percentage":94,"resets_at":%d}}}\n' "$now" "$reset" \
  > "$C/store/.claude-rate-limits.json"
run_case "$C"
if grep -q "ALERT wanted but no bot token found: quota:" "$C/store/limit-monitor.log" 2>/dev/null \
   && ! grep -q "queued for the dashboard" "$C/store/limit-monitor.log" 2>/dev/null \
   && [ ! -e "$C/store/owner-alert-outbox" ] && [ ! -s "$C/store/.limit-monitor-quota-state" ]; then
  pass "QUOTA_NOTICE off (no marker): no outbox, the alert is logged as undeliverable as before, no stamp"
else
  fail "QUOTA_NOTICE off: expected the old no-token path: log=$(cat "$C/store/limit-monitor.log" 2>/dev/null) outbox=$(ls -A "$C/store/owner-alert-outbox" 2>&1)"
fi

# Off (no marker), no owner chat either: the old early exit.
C="$(new_case outbox_off_no_chat)"
set_placeholder_chat "$C"
printf '%s\n' "You've reached your weekly limit for Opus." > "$C/store/channels.log"
run_case "$C"
if grep -q "no ALLOWED_CHAT_ID in .env, monitor cannot alert -- exiting" "$C/store/limit-monitor.log" 2>/dev/null \
   && ! grep -q "dashboard outbox" "$C/store/limit-monitor.log" 2>/dev/null && [ ! -e "$C/store/owner-alert-outbox" ]; then
  pass "QUOTA_NOTICE off, no owner chat, no bot token -> the old early exit"
else
  fail "QUOTA_NOTICE off, no owner chat: expected the old exit: log=$(cat "$C/store/limit-monitor.log" 2>/dev/null)"
fi

C="$(new_case outbox_quota)"
enable_outbox "$C"
printf '{"written_at":%d,"rate_limits":{"five_hour":{"used_percentage":94,"resets_at":%d}}}\n' "$now" "$reset" \
  > "$C/store/.claude-rate-limits.json"
run_case "$C"
OB="$C/store/owner-alert-outbox"
OBF="$(find "$OB" -maxdepth 1 -type f -name '[0-9]*-*.txt' 2>/dev/null | head -1)"
if [ -n "$OBF" ] && grep -q "5 oras keret: 94%" "$OBF"; then
  pass "the quota alert is queued as an outbox file with the alert text"
else
  fail "no outbox file with the alert text: $(ls -la "$OB" 2>&1) log=$(cat "$C/store/limit-monitor.log" 2>/dev/null)"
fi
if grep -q "queued for the dashboard" "$C/store/limit-monitor.log" 2>/dev/null; then
  pass "the log says the alert was queued"
else
  fail "the queued alert left no log line"
fi
if [ -n "$OBF" ] && [ "$(stat -c '%a' "$OBF" 2>/dev/null || stat -f '%Lp' "$OBF")" = "600" ]; then
  pass "the outbox file is mode 600"
else
  fail "the outbox file is not mode 600"
fi
if find "$OB" -maxdepth 1 -name '.tmp.*' 2>/dev/null | grep -q .; then
  fail "a temp file was left behind"
else
  pass "no temp file left behind (atomic rename)"
fi
case "$(basename "${OBF:-x}")" in
  *[!A-Za-z0-9_.-]*) fail "the outbox file name carries characters outside [A-Za-z0-9_.-]: $(basename "$OBF")" ;;
  *) pass "the outbox file name is sanitized" ;;
esac
# Queued = handled: the dedupe stamp is written, so the dashboard's own quota
# notice sees it, and the next tick does not queue the same window again.
if [ "$(cat "$C/store/.limit-monitor-quota-state" 2>/dev/null)" = "five_hour:90:$reset" ]; then
  pass "a queued alert writes the dedupe stamp (five_hour:90:<reset>)"
else
  fail "no / wrong dedupe stamp after queueing: $(cat "$C/store/.limit-monitor-quota-state" 2>/dev/null)"
fi
: > "$C/store/limit-monitor.log"
run_case "$C"
if [ "$(find "$OB" -maxdepth 1 -type f -name '*.txt' | wc -l | tr -d ' ')" = "1" ] && grep -q "quota signal unchanged" "$C/store/limit-monitor.log"; then
  pass "the same window is not queued twice"
else
  fail "the same window was queued again"
fi

# Oversize text is capped at 4000 bytes in the file.
C="$(new_case outbox_big)"
enable_outbox "$C"
python3 -c 'print("Claude usage limit reached. " + "x" * 9000)' > "$C/store/channels.log"
run_case "$C"
OBF="$(find "$C/store/owner-alert-outbox" -maxdepth 1 -type f -name '*.txt' 2>/dev/null | head -1)"
if [ -n "$OBF" ] && [ "$(wc -c < "$OBF" | tr -d ' ')" -le 4000 ]; then
  pass "a text-signal alert is queued too, capped at 4000 bytes"
else
  fail "the text-signal outbox file is missing or over 4000 bytes: $(wc -c < "${OBF:-/dev/null}")"
fi

# A Discord/Slack install has no Telegram owner chat either (ALLOWED_CHAT_ID is a
# Telegram setting): with no bot token and the outbox on, the monitor must not
# exit early, the alert still goes to the outbox.
C="$(new_case outbox_no_chat)"
set_placeholder_chat "$C"
enable_outbox "$C"
printf '%s\n' "You've reached your weekly limit for Opus." > "$C/store/channels.log"
run_case "$C"
OBF="$(find "$C/store/owner-alert-outbox" -maxdepth 1 -type f -name '*.txt' 2>/dev/null | head -1)"
if [ -n "$OBF" ] && grep -q "alerts go to the dashboard outbox" "$C/store/limit-monitor.log" 2>/dev/null \
   && ! grep -q "cannot alert -- exiting" "$C/store/limit-monitor.log" 2>/dev/null; then
  pass "no owner chat + no bot token -> still queued for the dashboard"
else
  fail "no owner chat + no bot token -> expected an outbox file: log=$(cat "$C/store/limit-monitor.log" 2>/dev/null)"
fi

# An outbox that cannot be written: the alert is NOT counted as handled. The
# final rename is made to fail with an mv stub (the directory itself has to
# exist for the marker).
C="$(new_case outbox_unwritable)"
enable_outbox "$C"
printf '{"written_at":%d,"rate_limits":{"five_hour":{"used_percentage":94,"resets_at":%d}}}\n' "$now" "$reset" \
  > "$C/store/.claude-rate-limits.json"
mkdir -p "$C/fakebin"; printf '#!/bin/sh\nexit 1\n' > "$C/fakebin/mv"; chmod +x "$C/fakebin/mv"
run_case "$C"
if grep -q "outbox could not be written" "$C/store/limit-monitor.log" 2>/dev/null && [ ! -s "$C/store/.limit-monitor-quota-state" ] \
   && [ "$(ls -A "$C/store/owner-alert-outbox")" = ".enabled" ]; then
  pass "an unwritable outbox is logged, leaves no stamp (the next tick retries) and no temp file"
else
  fail "an unwritable outbox: log=$(cat "$C/store/limit-monitor.log" 2>/dev/null) stamp=$(cat "$C/store/.limit-monitor-quota-state" 2>/dev/null)"
fi

# With a Telegram token nothing changes, even with the outbox on: sent through
# the Bot API, nothing queued.
C="$(deliver_case outbox_not_with_token ok)"
enable_outbox "$C"
printf '{"written_at":%d,"rate_limits":{"five_hour":{"used_percentage":94,"resets_at":%d}}}\n' "$now" "$reset" \
  > "$C/store/.claude-rate-limits.json"
run_case "$C"
if grep -q "ALERT sent" "$C/store/limit-monitor.log" && [ "$(ls -A "$C/store/owner-alert-outbox")" = ".enabled" ]; then
  pass "with a Telegram token the alert is sent as before, nothing queued"
else
  fail "with a Telegram token: log=$(cat "$C/store/limit-monitor.log" 2>/dev/null) outbox=$(ls "$C/store/owner-alert-outbox" 2>&1)"
fi

echo ""
if [ "$FAILED" = 0 ]; then echo "ALL PASS"; else echo "FAILURES"; fi
exit "$FAILED"
