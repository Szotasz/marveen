#!/bin/bash
# Contract tests for scripts/watchdog.sh and the own dashboard token of an agent on AGENT_TOKENS_FOR (AGENTTOKENS1104).
#
# Wanted: a restart from here decides and prepares the token with the dashboard's own code; a listed agent starts with
# MARVEEN_TOKEN_FILE on its own file or not at all; the main agent hears about a refusal once per reason, not once per
# tick; and with an empty list the relaunch command is what it was.
#
# HERMETIC, as watchdog-bash-sandbox.test.sh: a fixture install inside the project tree with its own copy of dist/, its own
# HOME and TMUX_TMPDIR; tmux / ps / claude / sleep and agent-msg.sh are stubs.
# Run: bash scripts/__tests__/watchdog-agent-tokens.test.sh

set -u

PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); echo "  PASS: $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL: $1 -- got: $2"; }
check() { if eval "$2"; then pass "$1"; else fail "$1" "$3"; fi; }

REPO_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
# Overridable so the suite can be pointed at a deliberately-broken copy to confirm it fails on the bug.
WATCHDOG="${WATCHDOG_BIN:-$REPO_DIR/scripts/watchdog.sh}"
HELPER="${TOKEN_HELPER_BIN:-$REPO_DIR/scripts/agent-token-prepare.mjs}"

if [ ! -f "$REPO_DIR/dist/web/agent-tokens.js" ]; then
  echo "dist/ not built -- building now (npm run build)..." >&2
  ( cd "$REPO_DIR" && npm run build ) >&2 || { echo "FAIL: npm run build failed" >&2; exit 1; }
fi

TMP="$(mktemp -d "$REPO_DIR/tmp.wdtokens.XXXXXX")"
trap 'chmod -R u+w "$TMP" 2>/dev/null; rm -rf "$TMP"' EXIT

FX="$TMP/install"; FH="$TMP/home"; STUBS="$FH/.local/bin"
CMDS="$TMP/new-session.cmds"; MSGS="$TMP/messages"; LOGF="$FX/logs/watchdog.log"
mkdir -p "$FX/scripts" "$FX/store" "$FX/logs" "$STUBS" "$TMP/tmux-sock"
cp "$WATCHDOG" "$FX/scripts/watchdog.sh"
cp "$HELPER" "$FX/scripts/agent-token-prepare.mjs"
cp "$REPO_DIR/scripts/bash-sandbox-sync.mjs" "$FX/scripts/"
cp -R "$REPO_DIR/dist" "$FX/dist"
echo '[]' > "$FX/store/agent-package-hidden.json"
printf '%s\n' "shared-token-of-the-fixture-0123456789abcdef" > "$FX/store/.dashboard-token"
printf 'MAIN_AGENT_ID=boss\n' > "$FX/.env"
WD="$FX/scripts/watchdog.sh"
NODE_DIR="$(dirname "$(command -v node)")"

for a in own free; do
  d="$FX/agents/$a"
  mkdir -p "$d/.claude/channels/telegram"
  echo "token: $FX/store/.dashboard-token" > "$d/CLAUDE.md"; echo "# $a" > "$d/SOUL.md"
  echo '{"model":"claude-test-model"}' > "$d/agent-config.json"
  echo "TELEGRAM_BOT_TOKEN=000:fixture" > "$d/.claude/channels/telegram/.env"
done
OWN="$FX/agents/own/.dashboard-token"

cat > "$STUBS/tmux" <<EOF
#!/bin/bash
case "\$1" in
  has-session) case "\$*" in *-channels:*) exit 0 ;; *) exit 1 ;; esac ;;
  new-session) printf '%s\t%s\n' "\$4" "\$5" >> "$CMDS"; exit 0 ;;
esac
exit 0
EOF
printf '#!/bin/bash\necho "501 4242 1 0 0:00 ?? 0:00.00 node dist/index.js"\n' > "$STUBS/ps"
printf '#!/bin/bash\nexit 0\n' > "$STUBS/claude"
printf '#!/bin/bash\nexit 0\n' > "$STUBS/sleep"
# agent-msg.sh: records one line per call; fails while $TMP/msg-down exists
printf '#!/bin/bash\n[ -e %q ] && exit 1\nprintf "%%s|%%s|%%s\\n" "$1" "$2" "$3" >> %q\n' "$TMP/msg-down" "$MSGS" > "$FX/scripts/agent-msg.sh"
chmod +x "$STUBS"/*

list() { printf '{"AGENT_TOKENS_FOR":"%s"}\n' "$1" > "$FX/store/config-overrides.json"; }
piece() { HOME="$FH" PATH="$NODE_DIR:/usr/bin:/bin" bash "$WD" --token-env "$1"; }
tick() { : > "$CMDS"; : > "$LOGF"; env -u TMUX -u MARVEEN_TOKEN_FILE HOME="$FH" TMUX_TMPDIR="$TMP/tmux-sock" PATH="$STUBS:$NODE_DIR:/usr/bin:/bin" bash "$WD" >/dev/null 2>&1; }
cmd_of() { awk -F'\t' -v s="agent-$1" '$1 == s { print $2 }' "$CMDS"; }
messages() { [ -f "$MSGS" ] && wc -l < "$MSGS" | tr -d ' ' || echo 0; }

echo "watchdog own-token contract:"

# ── The piece ────────────────────────────────────────────────────────────
OUT="$(piece own)"
check "empty list: no piece, no token file" '[ "$OUT" = "env=" ] && [ ! -e "$OWN" ]' "$OUT"
list "own"
OUT="$(piece own)"
check "listed: the own file is made and named" '[ "$OUT" = "env=export MARVEEN_TOKEN_FILE='"'$OWN'"' && " ] && [ -s "$OWN" ]' "$OUT"
check "listed: its CLAUDE.md names the own file" 'grep -qxF "token: $OWN" "$FX/agents/own/CLAUDE.md"' "$(cat "$FX/agents/own/CLAUDE.md")"
OUT="$(piece free)"
check "not listed beside a listed one: the variable is unset" '[ "$OUT" = "env=unset MARVEEN_TOKEN_FILE && " ] && [ ! -e "$FX/agents/free/.dashboard-token" ]' "$OUT"
printf 'not json\n' > "$FX/store/config-overrides.json"
OUT="$(piece own)"
check "an unreadable settings file: the agent with a token file is refused, the reason named" 'case "$OUT" in "env=REFUSED:"*config-overrides.json*) true ;; *) false ;; esac' "$OUT"
list ""
OUT="$(piece own)"
check "taken off: the token file is gone, CLAUDE.md is back on the shared one, no piece" '[ "$OUT" = "env=" ] && [ ! -e "$OWN" ] && grep -qxF "token: $FX/store/.dashboard-token" "$FX/agents/own/CLAUDE.md"' "$OUT / $(cat "$FX/agents/own/CLAUDE.md")"
mv "$FX/dist" "$FX/dist.off"
OUT="$(piece own)"
check "no dashboard build: refused" 'case "$OUT" in "env=REFUSED:the token step did not run"*) true ;; *) false ;; esac' "$OUT"
mv "$FX/dist.off" "$FX/dist"

# ── The real relaunch ────────────────────────────────────────────────────
RESOLVED="$(HOME="$FH" bash -c 'export PATH="$HOME/.local/bin:$PATH"; command -v tmux'):$(HOME="$FH" bash -c 'export PATH="$HOME/.local/bin:$PATH"; command -v claude')"
if [ "$RESOLVED" != "$STUBS/tmux:$STUBS/claude" ]; then
  fail "stubs resolve first (refusing to run the whole script)" "$RESOLVED"
else
  tick
  check "relaunch, empty list: both start and the command does not name the variable" '[ -n "$(cmd_of own)" ] && [ -n "$(cmd_of free)" ] && ! grep -q MARVEEN_TOKEN_FILE "$CMDS"' "$(cat "$CMDS")"

  list "own"; tick
  check "relaunch, listed: starts on its own token" 'case "$(cmd_of own)" in *"export MARVEEN_TOKEN_FILE='"'$OWN'"' && cd "*) true ;; *) false ;; esac' "$(cmd_of own)"
  check "relaunch: the token value is not on the command line or in the log" '! grep -qF "$(cat "$OWN")" "$CMDS" "$LOGF"' "$(cat "$CMDS")"

  # A CLAUDE.md that is a link cannot be rewritten, so the listed agent would still name the shared token: refused.
  mv "$FX/agents/own/CLAUDE.md" "$TMP/linked.md"
  echo "token: $FX/store/.dashboard-token" > "$TMP/linked.md"; ln -s "$TMP/linked.md" "$FX/agents/own/CLAUDE.md"
  touch "$TMP/msg-down"; tick
  check "refused: not started, the others are, the log has the reason" '[ -z "$(cmd_of own)" ] && [ -n "$(cmd_of free)" ] && grep -q "own: not started: CLAUDE.md still names .*AGENT_TOKENS_FOR" "$LOGF"' "$(cat "$CMDS" "$LOGF")"
  rm -f "$TMP/msg-down"; tick
  check "the message that could not be sent goes on the next tick, to the main agent, with the reason" '[ "$(messages)" = 1 ] && grep -q "^boss|boss|\[watchdog\] Agent own was not started: CLAUDE.md still names" "$MSGS"' "$(cat "$MSGS" 2>&1)"
  tick; tick
  check "the same refusal again: no new message" '[ "$(messages)" = 1 ]' "$(cat "$MSGS")"
  rm -f "$FX/agents/own/CLAUDE.md"; echo "# own" > "$FX/agents/own/CLAUDE.md"; tick
  check "fixed: it starts" '[ -n "$(cmd_of own)" ]' "$(cat "$LOGF")"
  rm -f "$FX/agents/own/CLAUDE.md"; ln -s "$TMP/linked.md" "$FX/agents/own/CLAUDE.md"; tick
  check "refused again after a start that worked: a new message" '[ "$(messages)" = 2 ]' "$(cat "$MSGS")"

  # A build that does not know the step (an update between the scripts and dist): one message for all agents.
  cp "$FX/dist/web/agent-tokens.js" "$TMP/agent-tokens.js"; echo 'throw new Error("older build")' > "$FX/dist/web/agent-tokens.js"
  printf 'process.stdout.write("settings=\\n")\n' > "$FX/scripts/bash-sandbox-sync.mjs"
  tick; tick
  check "the step does not run: nobody starts, one message for all of them" '[ ! -s "$CMDS" ] && [ "$(messages)" = 3 ] && tail -1 "$MSGS" | grep -q "Stopped agents are not started: the token step did not run"' "$(cat "$CMDS" "$MSGS")"
  cp "$TMP/agent-tokens.js" "$FX/dist/web/agent-tokens.js"; tick
  check "the step runs again: the unlisted agent starts, the mark is gone" '[ -n "$(cmd_of free)" ] && [ ! -e "$FX/store/agent-token-refused/.step" ]' "$(cat "$CMDS")"
fi

echo "watchdog-agent-tokens: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
