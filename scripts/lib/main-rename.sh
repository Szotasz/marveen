# shellcheck shell=bash
# The main session's identity /rename at boot, sent so that a lost Enter does
# not leave it parked (#1954). Sourced by scripts/channels.sh.
#
# REPORTED (issue #1954, Linux/systemd, Discord): after every host reboot the
# one-shot `send-keys "/rename <bot>" Enter` lost its Enter, `/rename <bot>`
# stayed in the input box, and the dashboard's stuck-input watcher held it (it
# cannot tell this line from a human draft), so scheduled tasks were deferred
# for 59 and 84 minutes. Why the Enter is lost was not measured (TUI timing
# right after the ready banner, or the slash-command menu). Not seen on our
# macOS host after its 2026-10-15 reboot, one sample.
#
# What this does instead, the same idea as sendPromptToSession's post-send
# check: type the text literally, send Enter on its own, then look at the input
# box. While it still holds exactly `/rename <name>`, press Enter again, at most
# MAIN_RENAME_MAX_ENTERS times. Only Enter is ever re-sent: never the text
# again, and never a clear, so nothing typed by anyone else can be lost.

# The text of the input box: the last prompt line (`❯ ...`) of a pane capture,
# without the prompt marker. The box sits below the transcript, so the last
# such line is the box, not an echoed history line. Empty when there is none.
main_rename_box_text() {
  # Alternations, not bracket sets: under a C locale `[│ ]` matches single
  # bytes, and a trailing strip could eat part of a multi-byte character.
  printf '%s\n' "$1" | grep -E '^( |│)*❯' | tail -n 1 \
    | sed -E 's/^( |│)*❯ ?//; s/([[:space:]]|│)+$//'
}

# True when the capture shows the INPUT BOX: a prompt line (`❯`) directly
# followed by the box's rule line. A bare `❯ ...` line is not enough -- the
# transcript echoes earlier prompts in the same form (`❯ /rename <name>` above a
# `⎿` result), and a session started with history would otherwise read as ready
# before the box exists (review finding, 2026-10-24). A numbered menu cursor
# (`│ ❯ 2. No, exit │` in a startup dialog) is not the input box either: the
# Enter would pick that option.
main_rename_prompt_drawn() {
  printf '%s\n' "$1" | awk '
    p && /^( |│|╰|└)*─/ { found = 1; exit }
    { p = ($0 ~ /^( |│)*❯/ && $0 !~ /❯ *[0-9]+\./) }
    END { exit !found }'
}

# True when a startup confirmation dialog is on screen: the folder-trust panel
# (both wordings) or the bypass-permissions panel. Anchored on the same texts as
# the startup guard in channels.sh. On both panels the FIRST, highlighted row is
# "No, exit" (2.1.252+), so an Enter typed there quits the session (#2389).
main_rename_dialog_visible() {
  case "$1" in
    *"Do you trust the files in this folder?"*|*"Yes, I trust this folder"*) return 0 ;;
    *"Bypass Permissions mode"*"Yes, I accept"*) return 0 ;;
  esac
  return 1
}

# main_rename_input_state <tmux> <target>
# One word (or "parked:<text>") for the input line, from the caller's
# probe_pane_input_state (channels.sh, MCPDUP806: the same check the /mcp unlock
# uses before it types). It reads a capture with colours (-e), because the dim
# placeholder of an empty box is not typed text. "unverifiable" when there is
# nothing to measure with (no probe, no node, no dist build yet): the caller
# then types as before, so a fresh install still gets its name. "unreadable" when
# the pane cannot be captured: an unknown screen, nothing is typed on it.
#
# A state the probe cannot name can hide a text: detectPaneState reports an API
# error before it looks at the input box, and "unknown" when it does not know
# the lines around the box. So for such a state the same probe is asked again
# about the input line alone, from the same capture, between lines it knows. The
# state is passed on only when that line is empty (a dim placeholder is empty);
# otherwise the answer is "parked".
main_rename_input_state() {
  local raw state line esc=$'\033' rule='────────────────────'
  command -v probe_pane_input_state >/dev/null 2>&1 || { echo "unverifiable"; return 0; }
  raw="$("$1" capture-pane -e -p -t "$2" 2>/dev/null)" || { echo "unreadable"; return 0; }
  state="$(printf '%s\n' "$raw" | probe_pane_input_state)"
  case "$state" in
    idle|busy|parked*|unverifiable) ;;
    *)
      # The box as in main_rename_prompt_drawn: a prompt line directly followed by
      # a rule (the last one; a status line can hold a `❯` too), colours kept.
      line="$(printf '%s\n' "$raw" | awk '
          { s = $0; gsub(/\033\[[0-9;]*m/, "", s) }
          p != "" && s ~ /^( |│|╰|└)*─/ { box = p }
          { p = (s ~ /^( |│)*❯/) ? $0 : "" }
          END { print box }' \
        | sed -E "s/^( |│|${esc}\[[0-9;]*m)*❯/❯/; s/([[:space:]]|│|${esc}\[[0-9;]*m)+\$//")"
      [ -n "$line" ] && [ "$(printf '%s\n' "$rule" "$line${esc}[0m" "$rule" '  ⏵⏵ bypass permissions on (shift+tab to cycle)' \
        | probe_pane_input_state)" = "idle" ] || state="parked"
      ;;
  esac
  printf '%s\n' "$state"
}

# main_rename_wait_prompt <tmux> <target>
# Before typing, wait until the TUI has drawn its input prompt (#1954 follow-up).
# REPORTED (2026-10-23, two Linux installs at one host boot): the text was sent
# while the ready banner was printed but before the prompt existed; the 1 s
# check then saw no box, read it as "submitted", and the text appeared in the
# box afterwards, parked for 4 and 9 hours. Polls every MAIN_RENAME_POLL_S
# (default 1) up to MAIN_RENAME_READY_TRIES (default 60) captures. An
# unreadable pane is an unknown screen too (Dani 63870): exit 1, logged, nothing
# is typed.
#
# Exit 1 when the prompt never shows (#2389): the rename is then NOT typed, and
# that is logged. REPORTED (2026-10-31, Linux/Discord): a folder-trust dialog
# drawn after the startup guard's window stayed on screen for the whole wait,
# and the old "typing anyway" Enter confirmed its highlighted "No, exit" row:
# the session quit, and the restart loop repeated it 12 times in an hour. A
# skipped rename only leaves the session unnamed; an Enter onto an unknown
# screen can end the session. A dialog on screen never counts as ready, even
# when a cursor row followed by a rule looks like the input box.
#
# RENAMEIDLE1013: a drawn box is not a free one. The session can already be in a
# turn, and a text can stand in the box. Typed into a busy pane the command
# parked (measured 2026-10-13 on a live main pane); typed into a line that holds
# a draft, the Enter submits both together. So the wait also asks
# main_rename_input_state: a "busy" or "parked" line gets no keystroke, and when
# it stays so for the whole wait that is logged, exit 1. A state the probe cannot
# name (a footer it does not know, an old API error on screen) does not say that
# the line is taken: after MAIN_RENAME_UNKNOWN_TRIES (default 5) of them in a row,
# each with an empty input line, the name is typed, as before. The probe starts a
# process per capture, so the clock bounds the wait too (MAIN_RENAME_READY_MAX_S,
# default 60).
main_rename_wait_prompt() {
  local tmux="$1" target="$2" n=0 tries="${MAIN_RENAME_READY_TRIES:-60}" pane="" why state="" unnamed=0 free
  local until=$((SECONDS + ${MAIN_RENAME_READY_MAX_S:-60}))
  while [ "$n" -lt "$tries" ] && [ "$SECONDS" -le "$until" ]; do
    if ! pane="$("$tmux" capture-pane -p -t "$target" 2>/dev/null)"; then
      echo "$(date '+%F %T') channels.sh: boot /rename -- the pane cannot be read, NOT typing (#2389)" >&2
      return 1
    fi
    state=""
    if main_rename_prompt_drawn "$pane" && ! main_rename_dialog_visible "$pane"; then
      state="$(main_rename_input_state "$tmux" "$target")"
      free=0
      case "$state" in
        unverifiable) return 0 ;;
        idle) free=1; unnamed=0 ;;
        busy|parked*|unreadable) unnamed=0 ;;
        *)
          state="${state:-no answer}"
          unnamed=$((unnamed + 1))
          [ "$unnamed" -ge "${MAIN_RENAME_UNKNOWN_TRIES:-5}" ] && free=1
          ;;
      esac
      # The probe took time: look once more for a dialog drawn meanwhile.
      if [ "$free" -eq 1 ]; then
        pane="$("$tmux" capture-pane -p -t "$target" 2>/dev/null)" \
          && main_rename_prompt_drawn "$pane" && ! main_rename_dialog_visible "$pane" && return 0
        state="" unnamed=0
      fi
    else
      unnamed=0
    fi
    n=$((n + 1))
    sleep "${MAIN_RENAME_POLL_S:-1}"
  done
  why="no input prompt"
  # Only the KIND of the state: a "parked:<text>" can be somebody's draft, which does not belong in a log.
  [ -n "$state" ] && why="the input line is not free (state: ${state%%:*}, RENAMEIDLE1013)"
  main_rename_dialog_visible "$pane" && why="a startup dialog (folder trust / bypass) is on screen"
  echo "$(date '+%F %T') channels.sh: boot /rename -- $why after $n capture(s), NOT typing (#2389)" >&2
  return 1
}

# main_rename_send <tmux> <target> <name>
# Exit 0 when the box no longer holds the command (or cannot be read), 1 when
# it is still parked after every retry (logged), 2 when the first send failed,
# 3 when nothing was typed because the input prompt never showed or the input
#   line never became free (logged),
# 4 when nothing was typed because the name contains an at-sign (logged).
main_rename_send() {
  local tmux="$1" target="$2" name="$3"
  local max="${MAIN_RENAME_MAX_ENTERS:-3}" wait_s="${MAIN_RENAME_RETRY_S:-1}"
  local cmd="/rename ${name}" i=0 w=0 pane box
  # ENVATLEAK1114: the name is typed after a space, and Claude Code expands an
  # at-sign there into a file attachment. A name with one is never typed.
  case "$name" in
    *@*) echo "$(date '+%F %T') channels.sh: boot /rename -- the name contains an at-sign, NOT typing (ENVATLEAK1114)" >&2
         return 4 ;;
  esac
  main_rename_wait_prompt "$tmux" "$target" || return 3
  "$tmux" send-keys -t "$target" -l "$cmd" || return 2
  sleep "${MAIN_RENAME_TYPE_S:-0.3}"
  "$tmux" send-keys -t "$target" Enter || return 2
  while :; do
    sleep "$wait_s"
    pane="$("$tmux" capture-pane -p -t "$target" 2>/dev/null)" || return 0
    box="$(main_rename_box_text "$pane")"
    # No prompt line at all is not an empty box: the TUI has not drawn it
    # yet, so "the command left the box" cannot be read from this capture.
    # Its own bound (w), so these captures never use up the Enter retries.
    # Checked before the box text: without a drawn box, the last `❯` line is a
    # transcript echo, and its text says nothing about this command.
    if ! main_rename_prompt_drawn "$pane"; then
      if [ "$w" -ge "$max" ]; then
        echo "$(date '+%F %T') channels.sh: boot /rename -- input prompt still not drawn after the Enter, box not checked" >&2
        return 1
      fi
      w=$((w + 1))
      continue
    fi
    [ "$box" = "$cmd" ] || return 0
    if [ "$i" -ge "$max" ]; then
      echo "$(date '+%F %T') channels.sh: boot /rename still in the input box after $i extra Enter(s) -- left as is" >&2
      return 1
    fi
    i=$((i + 1))
    echo "$(date '+%F %T') channels.sh: boot /rename still in the input box -- Enter again ($i/$max)" >&2
    "$tmux" send-keys -t "$target" Enter || return 1
  done
}
