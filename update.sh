#!/bin/bash
# Marveen Updater

set -e

BOLD='\033[1m'
GREEN='\033[0;32m'
RED='\033[0;31m'
ORANGE='\033[0;33m'
DIM='\033[2m'
NC='\033[0m'

INSTALL_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$INSTALL_DIR"

# The updater hop (scripts/lib/updater-hop.sh). MARVEEN_UPDATER_HOP marks this update.sh as one that knows the hop,
# so scripts/lib/seed-lang.sh leaves it alone. A hop into this script brings the commit the update started from and
# whether the previous update.sh auto-stashed; they are taken over here and unset, so nothing below inherits them.
MARVEEN_UPDATER_HOP=1
UPDATE_HOPPED_FROM="${MARVEEN_UPDATE_HOP_FROM:-}"
UPDATE_HOP_STASHED="${MARVEEN_UPDATE_HOP_STASHED:-0}"
# A hop keeps the process (exec), so its pid matches; a stray variable in a manual shell does not, and is ignored.
if [ -n "$UPDATE_HOPPED_FROM" ] && [ "${MARVEEN_UPDATE_HOP_PID:-}" != "$$" ]; then
  echo "update.sh: MARVEEN_UPDATE_HOP_FROM is set, but this run did not come in by a hop; it is ignored." >&2
  UPDATE_HOPPED_FROM=""; UPDATE_HOP_STASHED=0
fi
unset MARVEEN_UPDATE_HOP_FROM MARVEEN_UPDATE_HOP_STASHED MARVEEN_UPDATE_HOP_PID

# HOSTINGERDOCKER1107: in the container the image owns the code (docker/code-sync.py) and the claude CLI version; a
# git pull here would be overwritten by the next start, or fail on a tree with no .git. Update with a new image.
if [ -f "$INSTALL_DIR/.env" ] && grep -qx 'MARVEEN_DEPLOYMENT=docker' "$INSTALL_DIR/.env"; then
  echo "This Marveen runs in a container, and its image owns the version: update it with a new image"
  echo "(docker compose pull && docker compose up -d). update.sh does nothing here."
  exit 3
fi
# ── Language (saved by installer, falls back to HU) ──────────────────────────
MARVEEN_LANG="$(cat "${INSTALL_DIR}/.lang" 2>/dev/null || echo hu)"
export MARVEEN_LANG
# shellcheck source=install-lang.sh
source "$(dirname "$0")/install-lang.sh"

# --- Outcome reporting (kills the false-success UI) ---------------------------
RESULT_STATUS="failed"
RESULT_PHASE="init"
RESULT_MSG=""
RESULT_FILE="$INSTALL_DIR/store/update.last-result"
# Once the restart is handed off to the detached finalizer, that process owns
# the outcome file. update.sh may be reaped mid-restart on Linux (dashboard
# cgroup teardown), so its EXIT trap must NOT clobber the finalizer's verdict.
FINALIZE_LAUNCHED=0

_json_escape() { printf '%s' "$1" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))' 2>/dev/null || printf '"%s"' "$1"; }

# AUTOUPDATEDIVERG1110 plan, point 7: the rebase in the result file -- the approval, the three SHAs, the recovery ref, the
# outcome, and whether a later rollback undid it (the finalizer gets the same object as its 11th argument).
# Empty when no rebase was attempted. Every value is JSON-escaped.
rebase_json() {
  [ -n "${REBASE_OUTCOME:-}" ] || return 0
  printf '{"approval":%s,"head":%s,"target":%s,"rebased_head":%s,"backup_ref":%s,"outcome":%s,"reason":%s,"rollback":%s}' \
    "$(_json_escape "${UPDATE_REBASE_APPROVAL:-}")" "$(_json_escape "${REBASE_HEAD:-}")" "$(_json_escape "${REBASE_TARGET:-}")" \
    "$(_json_escape "${REBASE_NEW:-}")" "$(_json_escape "${REBASE_BACKUP:-}")" "$(_json_escape "${REBASE_OUTCOME:-}")" \
    "$(_json_escape "${REBASE_WHY:-}")" "$([ "${RESULT_STATUS:-}" = "rolled-back" ] && echo true || echo false)"
}
# A run that came in by the updater hop and stops with an error before the finalizer took over. While the dist on disk
# is still the one of the commit the update started from (the build marker says so), the tree goes back to that commit
# and the auto-stash (taken by the previous update.sh) is put back: the install stays on the version that worked, tree
# and dist together. Once the NEW version is built (a failure between the build and the finalizer), the tree stays on
# it with its dist (a tree reset alone would pair the old sources with the new dist), and the marker is dropped so
# the next update restarts onto it. The failure
# paths that already reset to OLD_VERSION_FULL (it IS that commit after a hop) and popped the stash leave nothing to do.
updater_hop_failed_restore() {
  local head built stashed="${STASHED_AUTO:-$UPDATE_HOP_STASHED}"
  head="$(git -C "$INSTALL_DIR" rev-parse HEAD 2>/dev/null || true)"
  built="$(cat "$INSTALL_DIR/dist/.built-commit" 2>/dev/null || true)"
  if [ -n "$built" ] && [ "$built" != "$UPDATE_HOPPED_FROM" ] && [ "$built" = "$head" ]; then
    # The services still run the previous version. Without the marker the next update takes the stale-dist branch:
    # it rebuilds and restarts through the finalizer, instead of reporting "already up to date" over a restart that
    # never happened.
    rm -f "$INSTALL_DIR/dist/.built-commit" 2>/dev/null || true
    RESULT_MSG="${RESULT_MSG:+$RESULT_MSG }A frissites a letoltott update.sh-ban, az uj verzio leforditasa utan allt meg; a fa es a dist az uj verzion maradt (${head:0:8}), a szolgaltatasok nem indultak ujra. A kovetkezo frissites ujraforditja es ujrainditja."
  else
    if [ "$head" != "$UPDATE_HOPPED_FROM" ]; then git -C "$INSTALL_DIR" reset -q --hard "$UPDATE_HOPPED_FROM" 2>/dev/null || true; fi
    RESULT_MSG="${RESULT_MSG:+$RESULT_MSG }A frissites a letoltott update.sh-ban allt meg; a fa visszaallt a kiindulo verziora (${UPDATE_HOPPED_FROM:0:8})."
  fi
  if [ "$stashed" = "1" ]; then
    if declare -F pop_auto_stash >/dev/null; then pop_auto_stash || true; else git -C "$INSTALL_DIR" stash pop -q 2>/dev/null || true; fi
    STASHED_AUTO="0"  # quoted: tests slice update.sh from the first bare "STASHED_AUTO=0" line (the stash block below)
  fi
  [ "${RESULT_PHASE:-init}" = "init" ] && RESULT_PHASE="updater-hop"
  return 0
}
write_result() {
  local code="${1:-$?}" rj
  [ "$FINALIZE_LAUNCHED" = "1" ] && return 0
  if [ -n "${UPDATE_HOPPED_FROM:-}" ] && [ "$code" != "0" ]; then updater_hop_failed_restore; fi
  mkdir -p "$INSTALL_DIR/store" 2>/dev/null || true
  rj="$(rebase_json)"
  # Written to a temp file and renamed: a reader (the status endpoint) never sees a half-written row.
  printf '{"status":%s,"phase":%s,"code":%s,"old":%s,"new":%s,"message":%s,"ts":%s%s}\n' \
    "$(_json_escape "$RESULT_STATUS")" "$(_json_escape "$RESULT_PHASE")" "$code" \
    "$(_json_escape "${OLD_VERSION:-unknown}")" "$(_json_escape "${NEW_VERSION:-unknown}")" \
    "$(_json_escape "$RESULT_MSG")" "$(date +%s)" "${rj:+,\"rebase\":$rj}" > "$RESULT_FILE.$$.tmp" 2>/dev/null \
    && mv -f "$RESULT_FILE.$$.tmp" "$RESULT_FILE" 2>/dev/null || { rm -f "$RESULT_FILE.$$.tmp" 2>/dev/null; true; }
}

retry() {
  local tries="$1" pause="$2"; shift 2
  local i=1 rc=0
  while true; do
    rc=0; "$@" || rc=$?
    if [ "$rc" -eq 0 ]; then return 0; fi
    # UPDOOMNPMCI926: return the LAST attempt's exit code, not a flat 1 -- a
    # caller that must tell an OOM kill (137) from a lockfile error needs it.
    if [ "$i" -ge "$tries" ]; then return "$rc"; fi
    echo -e "  ${DIM}retry $i/$tries...${NC}"; sleep "$pause"; pause=$(( pause * 2 )); i=$(( i + 1 ))
  done
}

# #950: the honest test that the better-sqlite3 native binding is usable is
# whether it LOADS, not whether a rebuild exited 0. better-sqlite3 13.x ships a
# Node-API prebuilt binary (stable ABI), so a plain install/rebuild uses the
# prebuild and there is nothing to compile per Node version.
native_module_loads() {
  node -e "new (require('better-sqlite3'))(':memory:').close()" >/dev/null 2>&1
}

# ISSUE3103 (#3103): every `npm ci` here runs with --ignore-scripts. better-sqlite3 has a binding.gyp, so npm
# (10.9.8, measured) runs a default `node-gyp rebuild` for it even though its package.json says gypfile:false and
# it ships the Node-API prebuild it loads (prebuilds/<platform>-<arch>.node). On a host without make/g++ that build
# failed every npm ci, the update and its rollback alike, and left node_modules empty. The one install script the
# tree needs is esbuild's postinstall, so it runs on its own; native_module_loads stays the gate for better-sqlite3.
npm_ci_deps() {
  npm ci --ignore-scripts --silent --include=dev || return $?
  npm rebuild esbuild --silent
}

health_ok() {
  local port="${WEB_PORT:-3420}" i=0
  while [ "$i" -lt 20 ]; do
    if curl -fsS -m 3 -o /dev/null "http://127.0.0.1:${port}/" 2>/dev/null; then return 0; fi
    sleep 1; i=$(( i + 1 ))
  done
  return 1
}
# ─────────────────────────────────────────────────────────────────────────────


# --- Optional modes (CLI flags or env vars) ---------------------------------
# The default run is unchanged: it pulls, installs deps, and seeds only the
# fleet skills/tasks that are MISSING (skip-if-exists), never touching copies
# the operator already has.
#
#   --reseed-fleet  (RESEED_FLEET=1)   Force-refresh the fleet-canonical seeds
#       (seed-skills/ + seed-scheduled-tasks/) to the repo's current version,
#       overwriting the already-installed copies. This is how a corrected
#       canonical seed -- e.g. a security/identity cleanup -- reaches installs
#       that already seeded the old one. User-authored skills/tasks (anything
#       NOT present under seed-*) are never touched. Runs even when the code is
#       already up to date.
#   --regen-claudemd  (REGEN_CLAUDEMD=1)   Re-render the main CLAUDE.md from
#       templates/CLAUDE.md.template using this install's .env identity. Opt-in
#       and backed up first, because the operator may have hand-edited it.
RESEED_FLEET="${RESEED_FLEET:-0}"
REGEN_CLAUDEMD="${REGEN_CLAUDEMD:-0}"
#   --rebuild  (FORCE_REBUILD=1)   Force a rebuild + restart even when the code
#       is already up to date. Manual escape hatch for the case where the
#       compiled dist/ is stale relative to the checked-out source (see the
#       build-marker self-heal in the already-latest branch below). The marker
#       normally heals this automatically; --rebuild is the explicit override.
FORCE_REBUILD="${FORCE_REBUILD:-0}"
for arg in "$@"; do
  case "$arg" in
    --reseed-fleet|--security-reseed) RESEED_FLEET=1 ;;
    --regen-claudemd) REGEN_CLAUDEMD=1 ;;
    --rebuild) FORCE_REBUILD=1 ;;
  esac
done

# Pin Node to the version the RUNNING dashboard service uses, so the native
# better-sqlite3 rebuild yields a binding the service node can load. The old
# hardcoded nvm version disagreed with .nvmrc (22) and package.json engines
# (<24); compiling for the wrong ABI crash-looped the service. Resolution:
#   1) the node exe of the live dashboard process; 2) .nvmrc via nvm; 3) PATH node.
# `ps -o comm=` is tried FIRST because it is the only method that needs no extra
# binary and works on both platforms. lsof is NOT on the default PATH on macOS
# (it lives in /usr/sbin, which login shells omit), so `command -v lsof` failed
# there, /proc does not exist, and a Homebrew-node box with no ~/.nvm fell all
# the way through to PATH node -- a different major than the service, which is
# exactly the ABI mismatch this function exists to prevent.
resolve_service_node_dir() {
  local pid exe
  pid="$(pgrep -f "$INSTALL_DIR/dist/index.js" 2>/dev/null | head -n1)"
  if [ -n "$pid" ]; then
    exe="$(ps -o comm= -p "$pid" 2>/dev/null | sed 's/^ *//;s/ *$//')"
    case "$exe" in /*) ;; *) exe="" ;; esac
    if [ -z "$exe" ]; then
      for _lsof in lsof /usr/sbin/lsof /usr/bin/lsof; do
        command -v "$_lsof" >/dev/null 2>&1 || continue
        exe="$("$_lsof" -p "$pid" -Fn 2>/dev/null | awk '/\/node$/{print substr($0,2); exit}')"
        [ -n "$exe" ] && break
      done
    fi
    [ -z "$exe" ] && [ -r "/proc/$pid/exe" ] && exe="$(readlink -f "/proc/$pid/exe" 2>/dev/null)"
    if [ -n "$exe" ] && [ -x "$exe" ]; then printf '%s\texe\n' "$(dirname "$exe")"; return 0; fi
  fi
  local want=""
  [ -f "$INSTALL_DIR/.nvmrc" ] && want="$(tr -d ' \n' < "$INSTALL_DIR/.nvmrc")"
  if [ -n "$want" ] && [ -s "$HOME/.nvm/nvm.sh" ]; then
    local cand
    cand="$(ls -d "$HOME"/.nvm/versions/node/v"$want"* 2>/dev/null | sort -V | tail -n1)"
    [ -n "$cand" ] && [ -x "$cand/bin/node" ] && { printf '%s\tnvmrc\n' "$cand/bin"; return 0; }
  fi
  # Homebrew keg-only node@N. Without this, a Mac that installs node via brew
  # (no ~/.nvm at all) has no way to reach the pinned major while the service
  # is stopped -- the one moment an update most needs the pin.
  if [ -n "$want" ]; then
    local brew_dir
    for brew_dir in /opt/homebrew/opt/node@"$want"/bin /usr/local/opt/node@"$want"/bin; do
      [ -x "$brew_dir/node" ] && { printf '%s\tbrew\n' "$brew_dir"; return 0; }
    done
  fi
  return 1
}
# The resolver returns "<dir>\t<source>". The source decides what we may CLAIM
# (NODEPINMAC921, 2026-09-21, external report + own re-measure): on macOS the
# exe detection routinely comes back empty (ps -o comm= gives a bare "node",
# /proc does not exist, lsof can be unavailable), so the pin falls back to
# .nvmrc -- and this block used to print "matches the running dashboard"
# regardless. That sentence was not measured in the fallback branches. The
# reporter lost 16 hours of scheduler time to it: better-sqlite3 was built
# for the .nvmrc node while launchd started the service with another major.
# The pin itself is unchanged; only the false confirmation goes.
_node_pin="$(resolve_service_node_dir || true)"
NODE_PIN_DIR="${_node_pin%%$'\t'*}"
NODE_PIN_SOURCE="${_node_pin#*$'\t'}"
[ "$NODE_PIN_SOURCE" = "$_node_pin" ] && NODE_PIN_SOURCE=""
if [ -n "$NODE_PIN_DIR" ] && [ -x "$NODE_PIN_DIR/node" ]; then
  export PATH="$NODE_PIN_DIR:$PATH"
  case "$NODE_PIN_SOURCE" in
    exe)
      echo -e "  ${DIM}Node pin: $(node -v) (matches the running dashboard, better-sqlite3 ABI)${NC}" ;;
    nvmrc)
      echo -e "  ${DIM}Node pin: $(node -v) (from .nvmrc via nvm -- the running dashboard's node exe could NOT be detected, so this is not a measured match; if the service unit starts a different node major, better-sqlite3 will not load)${NC}" ;;
    brew)
      echo -e "  ${DIM}Node pin: $(node -v) (from Homebrew node@$(tr -d ' \n' < "$INSTALL_DIR/.nvmrc" 2>/dev/null) -- the running dashboard's node exe could NOT be detected, so this is not a measured match; if the service unit starts a different node major, better-sqlite3 will not load)${NC}" ;;
    *)
      echo -e "  ${DIM}Node pin: $(node -v) (source unknown -- not a measured match with the running dashboard)${NC}" ;;
  esac
fi

# Pidfile gate. The dashboard's /api/updates/apply creates
# store/update.pid atomically with O_EXCL before spawning this script,
# so a concurrent second click cannot race past the gate. Here we just
# overwrite the dashboard's placeholder with our own PID plus a start
# epoch (ms), and arrange to clean up on exit. Format:
#   <pid>\n<start-epoch-ms>\n
# The epoch lets checkNoConcurrentUpdate treat a pidfile older than
# one hour as stale, which guards against PID recycling after a
# SIGKILL / power loss left the file behind.
UPDATE_PIDFILE="$INSTALL_DIR/store/update.pid"
mkdir -p "$(dirname "$UPDATE_PIDFILE")"
# Atomic rename so a concurrent reader never sees a half-written file:
# write to .tmp in the same directory, then mv (rename is atomic on
# the same filesystem on macOS / Linux).
UPDATE_PIDFILE_TMP="$UPDATE_PIDFILE.$$.tmp"
# If the tmp-write itself fails before we own the pidfile, the dashboard
# still holds its placeholder lock. Clean up only the tmp file if it
# leaked; leave the dashboard's pidfile alone so the lock does not
# disappear on a write error.
trap 'rc=$?; write_result "$rc"; rm -f "$UPDATE_PIDFILE_TMP"' EXIT
# Wall-clock epoch in ms for the pidfile's second line. date +%s%3N is
# GNU-only: on BSD (macOS) %3N is no conversion at all, and uutils
# coreutils (the Rust date, 0.8.0) ignores the width and prints the full
# nanoseconds, 19 digits, which checkNoConcurrentUpdate read as a start
# far in the future, so a stale pidfile never aged out (card 48612d05).
# Only an exactly 13-digit value is taken as ms (good until the year
# 2286); anything else falls back to seconds * 1000. One-second
# granularity is plenty for an hour-level age cutoff, and the fallback
# never prints an empty line, which the helper would read as a legacy
# pidfile without age info (alive-probe only, no age cutoff).
update_pidfile_epoch_ms() {
  local ms
  ms=$(date +%s%3N 2>/dev/null) || ms=""
  if [[ "$ms" =~ ^[0-9]{13}$ ]]; then
    printf '%s\n' "$ms"
  else
    printf '%s\n' "$(( $(date +%s) * 1000 ))"
  fi
}
{
  echo "$$"
  update_pidfile_epoch_ms
} > "$UPDATE_PIDFILE_TMP"
mv "$UPDATE_PIDFILE_TMP" "$UPDATE_PIDFILE"
# Only after mv succeeds do we own the lock; extend the trap to remove
# the final pidfile too. Until this point a mv failure left the
# dashboard's placeholder intact for its normal age-based recovery.
trap 'rc=$?; write_result "$rc"; rm -f "$UPDATE_PIDFILE" "$UPDATE_PIDFILE_TMP"' EXIT

# Tee the full run into store/update.log so failures are inspectable
# after the fact. The dashboard launches this script detached with
# stdio: 'ignore', so without the log there is no record of why a
# run exited non-zero.
#
# Size-based rotation: if the log is over 1 MiB, roll once to .1 and
# start fresh. No dated history, no cap on .1, just enough to keep
# the store/ directory bounded while preserving one prior run.
UPDATE_LOG="$INSTALL_DIR/store/update.log"
mkdir -p "$(dirname "$UPDATE_LOG")"
# After an updater hop the log is already open: stdout goes to the previous update.sh's tee, which is still running.
# A second rotation or tee would move the file under it or write every line twice.
if [ -f "$UPDATE_LOG" ] && [ -z "$UPDATE_HOPPED_FROM" ]; then
  LOG_SIZE=$(wc -c <"$UPDATE_LOG" 2>/dev/null | tr -d ' ')
  if [ -n "$LOG_SIZE" ] && [ "$LOG_SIZE" -gt 1048576 ]; then
    mv "$UPDATE_LOG" "$UPDATE_LOG.1" 2>/dev/null || true
  fi
fi
# Pre-touch the log before the tee redirect. If the filesystem is
# read-only or out of inodes, fail here with a clear message on the
# caller's stderr instead of blowing up later via SIGPIPE when tee
# cannot open its target and the next echo writes to a closed pipe.
if ! : >> "$UPDATE_LOG" 2>/dev/null; then
  echo "HIBA: nem lehet irni a naplofajlba: $UPDATE_LOG" >&2
  echo "       ellenorizd a store/ jogosultsagait es szabad helyet." >&2
  exit 4
fi
# Redirect stdout+stderr through tee. When this shell exits, the
# write-end of the pipe closes, tee reads EOF, flushes its buffer,
# and exits -- so no explicit wait is needed.
if [ -z "$UPDATE_HOPPED_FROM" ]; then
  exec > >(tee -a "$UPDATE_LOG") 2>&1
fi

echo ""
if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
  echo -e "${BOLD}Marveen update...${NC} [$(date -u +%Y-%m-%dT%H:%M:%SZ)]"
else
  echo -e "${BOLD}Marveen frissítés...${NC} [$(date -u +%Y-%m-%dT%H:%M:%SZ)]"
fi
echo ""

# DOCKERSEEDREFRESH1108: the seed-refresh rules live in scripts/lib/seed-refresh.sh (shared with the Docker image). Loaded
# here, BEFORE the pull, so the run that pulls keeps executing the old update.sh with the old rules; the next run gets
# the new pair. Without it (a torn checkout) only the seed refresh is skipped (run_seed_refresh says so).
if [ -f "$INSTALL_DIR/scripts/lib/seed-refresh.sh" ]; then
  # shellcheck source=scripts/lib/seed-refresh.sh
  . "$INSTALL_DIR/scripts/lib/seed-refresh.sh" || true
fi

# Guard 1: derive the release branch from the current checkout and refuse
# only a detached HEAD. The pull below targets origin/<CURRENT_BRANCH>, so
# an install tracking any release branch (main, develop, ...) self-updates
# instead of being hardcoded to main. A detached HEAD is the one state with
# no branch to pull, so it is still rejected. Because the dashboard launches
# this script detached with stdio: 'ignore', a silent non-zero exit would be
# invisible to the operator (the UI just reloads on the same pending-commit
# list), so the guards exit with a readable message. The same detached-HEAD
# pre-check also exists server-side in /api/updates/apply as a 409;
# this is defense-in-depth for manual invocations.
CURRENT_BRANCH=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "")
if [ "$CURRENT_BRANCH" = "HEAD" ] || [ -z "$CURRENT_BRANCH" ]; then
  if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
    echo -e "${RED}ERROR:${NC} The repo is in detached-HEAD state."
  else
    echo -e "${RED}HIBA:${NC} A repo detached-HEAD állapotban van."
  fi
  # SHALLOWGUARD921: a `git checkout main` tanacs egy SHALLOW, tagre allitott
  # klonon biztosan elbukik, es ez a Docker image-bol telepitett peldany alap-
  # allapota. Merve 2026-09-21 egy eldobhato `git clone --depth 1 --branch v1.37.0`
  # klonon: `.git/shallow` letezik, egyetlen ref van (`refs/tags/v1.37.0`), nulla
  # remote-tracking ag, es a `git checkout main` `error: pathspec 'main' did not
  # match any file(s) known to git`-tel all meg (exit 1).
  #
  # ES A `git fetch --unshallow origin` ONMAGABAN NEM ELEG (ugyanott merve): a
  # klon fetch-refspec-je `+refs/tags/<tag>:refs/tags/<tag>`, tehat az unshallow
  # csak TAGEKET hoz, ag-refet nem, es a checkout UTANA IS elbukik (exit 1). A
  # refspec kiterjesztese nelkul nincs honnan elojonnie az agnak.
  #
  # A merve mukodo sorrend (exit 0, ag=main, shallow=false a vegen):
  #   git remote set-branches origin <ag> && git fetch --unshallow origin && git checkout <ag>
  #
  # AMIT A FELHASZNALO TUDJON (a #1438 review-lelete): a `set-branches`
  # LECSERELI a fetch-refspecet, nem HOZZAFUZ -- a klon eredeti
  # `+refs/tags/<tag>:refs/tags/<tag>` sora kiesik. Az update-utra artalmatlan
  # (az ag-refbol dolgozik), de ez a parancs maradando config-valtozas.
  #
  # BRANCHHEAL925 (2026-09-25, #1566): the advice below is no longer the bare
  # `git checkout main`. On an install with two remotes that both carry main
  # (origin plus a fork) that form exits 128 -- git cannot infer which to
  # follow -- and `checkout -b main --track origin/main` works exactly ONCE,
  # failing on every install that has healed before. `git switch main ||
  # git switch -c main --track origin/main` covers both states, and it is the
  # same command the dashboard hands the user (web/app.js BRANCH_HEAL_COMMAND).
  # The SHALLOW limitation above is unchanged by that: with no branch refs
  # there is nothing for either form to switch TO, which is why the fetch
  # steps still come first here.
  if [ "$(git rev-parse --is-shallow-repository 2>/dev/null)" = "true" ] || [ -f .git/shallow ]; then
    if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
      echo "       This is a SHALLOW clone with no branch refs, so no switch to main can work here yet."
      echo "       Fetch the release branch first, then switch to it:"
    else
      echo "       Ez egy SHALLOW klon, ag-ref nelkul, tehat main-re valtani itt meg semmivel nem lehet."
      echo "       Eloszor hozd le a release branchet, es csak utana valts ra:"
    fi
    echo "         git remote set-branches origin main"
    echo "         git fetch --unshallow origin"
    echo "         git switch main || git switch -c main --track origin/main"
  else
    # NYELV-AG (UPDATEENHU921, 2026-09-21). Korabban ez a ket sor EN nyelven is
    # MAGYARUL ment, mikozben a folotte allo HIBA/ERROR fejlec helyesen valtott.
    # A #1438-ban szandekosan maradt igy, mert a kartya a regresszio-merest a
    # valtozatlan HU alakra kotte ki; a HU szoveg itt BAJTRA ugyanaz maradt.
    if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
      echo "       Switch to a release branch, then you can start the update again, e.g.:"
    else
      echo "       Allj at egy release branchre, majd indithatod ujra a frissitest, pl.:"
    fi
    echo "         git switch main || git switch -c main --track origin/main"
  fi
  exit 2
fi
# The branch must exist on origin, otherwise 'git pull' below cannot find a
# ref to fast-forward to (e.g. a local-only feature branch). Fail early with
# a clear message instead of letting set -e abort mid-run.
if ! git ls-remote --exit-code --heads origin "$CURRENT_BRANCH" >/dev/null 2>&1; then
  if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
    echo -e "${RED}ERROR:${NC} Branch '${CURRENT_BRANCH}' does not exist on origin."
  else
    echo -e "${RED}HIBA:${NC} A '${CURRENT_BRANCH}' branch nem létezik az origin-on."
  fi
  # UGYANAZ A LELET, A TESTVER-KAPUN (UPDATEENHU921): a fenti ERROR/HIBA fejlec
  # nyelvfuggo volt, az alatta allo ket sor nem. Ugyanabban a kepernyoben all,
  # mint a Guard 1 uzenete, ezert a ketto EGYUTT valt nyelvet -- egy felig javitott
  # kepernyo rosszabb, mint egy egyseges magyar.
  if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
    echo "       You can only update from a branch that also exists on origin (a tracked branch)."
    echo "       Switch to a release branch, e.g.:"
  else
    echo "       Csak az origin-on is meglevo (kovetett) branchrol lehet frissiteni."
    echo "       Allj at egy release branchre, pl.:"
  fi
  echo "         git switch main || git switch -c main --track origin/main"
  exit 2
fi

# Guard 2: refuse to run with a dirty tracked working tree.
# Untracked files (CLAUDE.md.backup-*, SOUL.md mid-edit, agent-generated
# scratchpads) are allowed -- the --untracked-files=no flag excludes
# them. Only staged or unstaged modifications to already-tracked files
# are a block.
#
# AUTO_STASH=1 (set by the dashboard's "Frissítés stash-elve" button)
# turns the block into a managed stash + pop pattern: stash before
# pulling, restore after a successful update. If the pop conflicts with
# the upstream change, pop_auto_stash() below puts the conflicted paths back
# to the upstream version, KEEPS the stash entry in `git stash list` (git
# never drops a stash whose pop failed), and makes the outcome a loud
# non-success. The old wording here ("we drop the stash and emit a warning")
# was wrong twice: nothing was dropped, and the conflict markers were left in
# the working tree (ANETTUPDATESTASH1102).
STASHED_AUTO=0
# After an updater hop the previous update.sh already stashed (before its pull): this run owns that stash and pops it at
# the restore points below. Only a stash this updater made is claimed.
if [ "$UPDATE_HOP_STASHED" = "1" ] && git stash list -1 --format=%gs 2>/dev/null | grep -q 'marveen-update-auto-stash'; then
  STASHED_AUTO=1
fi
# INSTALLDIRTYTREE1103: first undo the drift the INSTALL itself left in tracked
# files (the reformatted .claude/settings.json, the Bridge's headless installer,
# the npm lock line). Only provably generated changes are restored; anything a
# human changed stays and meets the guard below as before. Best effort: a
# missing python3 or a failing helper never blocks the update.
if [ -f "$INSTALL_DIR/scripts/install-drift-repair.py" ] && command -v python3 >/dev/null 2>&1; then
  python3 "$INSTALL_DIR/scripts/install-drift-repair.py" --install-dir "$INSTALL_DIR" 2>&1 | sed 's/^/  /' || true
fi
# HEARTBEAT.md is rewritten by the agent every heartbeat tick (self-modifying).
# Exclude it from the dirty check; the preflight ignores it too. It will be
# auto-overwritten on the next heartbeat anyway, so no data loss.
DIRTY=$(git status --porcelain --untracked-files=no | grep -vE ' HEARTBEAT\.md$' | head -n 1)
if [ -n "$DIRTY" ]; then
  if [ "${AUTO_STASH:-0}" = "1" ]; then
    echo -e "  Lokalis valtozasok stash-elve (auto-stash)..."
    # Tracked changes only, no -u (#2835). With -u every untracked file went
    # into the stash as a blob, and after the pop those blobs stayed behind as
    # unreachable objects: an install with a large untracked folder (e.g. a
    # local model or a dataset) grew .git/objects by its full size on every
    # stash update. The guard above never looks at untracked files, and a
    # fast-forward leaves them where they are. The one case they matter, an
    # upstream commit adding a tracked file at the same path, stops the pull
    # loudly below, with the local file untouched.
    if ! git stash push -m "marveen-update-auto-stash $(date +%Y%m%d-%H%M%S)"; then
      if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
        echo -e "${RED}ERROR:${NC} Auto-stash failed. Check: git status"
      else
        echo -e "${RED}HIBA:${NC} Auto-stash sikertelen. Nézd meg: git status"
      fi
      exit 3
    fi
    STASHED_AUTO=1
  else
    if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
      echo -e "${RED}ERROR:${NC} The working tree has uncommitted changes."
    else
      echo -e "${RED}HIBA:${NC} A working tree módosult állapotban van."
    fi
    echo "       Commitold vagy stasheld a valtozasokat, majd indithatod ujra:"
    echo "         git stash"
    exit 3
  fi
fi

# ANETTUPDATESTASH1102 (field report, 2026-11-02): a dashboard "stash + update"
# run whose pop conflicted left <<<<<<< markers in the TRACKED
# .claude/settings.json and install-macos.sh, printed one FIGYELEM line, and
# restarted the services anyway. Claude Code does not load an invalid
# settings.json, so every project-scope hook in it (email approval, outgoing
# copy gate) silently stopped running, while the update reported success.
#
# pop_auto_stash() is the single pop for both restore points. On a failed pop:
#   - every conflicted path goes back to the upstream (HEAD) version, so no
#     tracked file is left with conflict markers in it;
#   - the index is reset (a conflicted pop leaves the cleanly merged part
#     staged); the working tree keeps those cleanly restored local changes;
#   - the stash entry stays in `git stash list` -- it is the operator's only
#     copy of the conflicted local edits -- and is named in the outcome;
#   - UPDATE_WARN is set, which turns the final verdict into "warning".
# A pop that git refused because an untracked file of the stash is in the way
# ("already exists, no checkout") is NOT all-or-nothing (Dani, measured on git
# 2.50.1): the TRACKED edits come back, the untracked ones do not, and the
# stash is kept. So the outcome never says "nothing came back"; it lists, per
# path, what is in the working tree now and what is only in the stash
# (stash_restore_report). Since #2835 the auto-stash holds tracked files only,
# so this refusal no longer comes from our own stash; the untracked branch of
# the report stays as a guard.
STASH_POP_FAILED=0
STASH_CONFLICT_PATHS=""
UPDATE_WARN=""
add_update_warn() { UPDATE_WARN="${UPDATE_WARN:+$UPDATE_WARN }$1"; }
# Per path of the kept stash (stash@{0}, the one whose pop just failed): is the
# stashed version in the working tree now, or only in the stash? Tracked paths
# compare against stash@{0}, untracked ones against its third parent. A path
# the stash deleted is skipped (nothing to put back).
STASH_RESTORED=""
STASH_NOT_RESTORED=""
stash_restore_report() {
  local p src
  STASH_RESTORED=""; STASH_NOT_RESTORED=""
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    git cat-file -e "stash@{0}:$p" 2>/dev/null || continue
    if [ -f "$p" ] && git show "stash@{0}:$p" 2>/dev/null | cmp -s - "$p"; then
      STASH_RESTORED="${STASH_RESTORED:+$STASH_RESTORED, }$p"
    else
      STASH_NOT_RESTORED="${STASH_NOT_RESTORED:+$STASH_NOT_RESTORED, }$p"
    fi
  done < <(git stash show --name-only 'stash@{0}' 2>/dev/null)
  if git rev-parse -q --verify 'stash@{0}^3' >/dev/null 2>&1; then
    while IFS= read -r p; do
      [ -n "$p" ] || continue
      src="stash@{0}^3:$p"
      if [ -f "$p" ] && git show "$src" 2>/dev/null | cmp -s - "$p"; then
        STASH_RESTORED="${STASH_RESTORED:+$STASH_RESTORED, }$p"
      else
        STASH_NOT_RESTORED="${STASH_NOT_RESTORED:+$STASH_NOT_RESTORED, }$p"
      fi
    done < <(git ls-tree -r --name-only 'stash@{0}^3' 2>/dev/null)
  fi
  return 0
}
pop_auto_stash() {
  if git stash pop; then
    STASHED_AUTO=0
    return 0
  fi
  # Handled here: the entry stays in `git stash list`; never pop it twice.
  STASHED_AUTO=0
  STASH_POP_FAILED=1
  local conflicted p
  conflicted="$(git diff --name-only --diff-filter=U 2>/dev/null)"
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    if git cat-file -e "HEAD:$p" 2>/dev/null; then
      git checkout HEAD -- "$p" >/dev/null 2>&1 || true
    else
      # Upstream deleted it; the operator's copy is still in the stash.
      git rm -q -f -- "$p" >/dev/null 2>&1 || true
    fi
  done <<< "$conflicted"
  git reset -q >/dev/null 2>&1 || true
  STASH_CONFLICT_PATHS="$(printf '%s\n' "$conflicted" | sed '/^$/d' | paste -sd, - | sed 's/,/, /g')"
  stash_restore_report
  if [ -n "$STASH_CONFLICT_PATHS" ]; then
    add_update_warn "A helyi valtozasok visszatetele utkozott, ezek a fajlok a frissitett (upstream) valtozatukon maradtak: ${STASH_CONFLICT_PATHS}."
  else
    add_update_warn "A git nem tudta az osszes helyi valtozast visszatenni (pl. egy fajl mar ott volt)."
  fi
  add_update_warn "Visszakerult: ${STASH_RESTORED:-semmi}. NEM kerult vissza, csak a stash-ben van: ${STASH_NOT_RESTORED:-semmi}. A stash megmaradt (git stash list, \"marveen-update-auto-stash\"); megnezni: git diff HEAD 'stash@{0}' -- <fajl>."
  if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
    echo -e "${RED}WARNING:${NC} Auto-stash pop failed; the stash remains in 'git stash list'."
    [ -n "$STASH_CONFLICT_PATHS" ] && echo -e "          Conflicted paths were put back to the upstream version: ${STASH_CONFLICT_PATHS}"
  else
    echo -e "${RED}FIGYELEM:${NC} Az auto-stash visszatetele nem sikerult; a stash benne marad a 'git stash list'-ben."
    [ -n "$STASH_CONFLICT_PATHS" ] && echo -e "          Az utkozo fajlok a frissitett valtozatukra alltak vissza: ${STASH_CONFLICT_PATHS}"
  fi
  echo "          Manualisan kezeld: git stash list / git diff HEAD 'stash@{0}' -- <fajl> / git stash drop (csak ellenorzes utan)"
  return 1
}

# Restore an auto-stash before an EARLY exit (AHEAD-check / pull-failure /
# build-failure below) -- any exit between the stash push above and the
# normal restore point further down would otherwise strand the operator's
# local files with no restore. Incident (2026-07-12): the AHEAD-check exit
# left scripts/imap-business-mail/*.py, billingo-report, crm-report etc.
# stashed for hours until manually recovered via `git stash apply`.
restore_stash_before_exit() {
  if [ "$STASHED_AUTO" = "1" ]; then
    echo -e "  Auto-stash visszaallitasa (korai kilepes elott)..."
    if ! pop_auto_stash; then
      RESULT_MSG="${RESULT_MSG:+$RESULT_MSG }${UPDATE_WARN}"
      # A clean exit (e.g. "already up to date") must not stay "success".
      [ "$RESULT_STATUS" = "success" ] && RESULT_STATUS="warning"
    fi
  fi
}

# A failed build names the untracked .ts/.tsx files under src/ that the build compiles
# (tests excluded, as tsconfig.build.json excludes them). The update does not
# carry them, yet tsc reads them; one that imports a local change the auto-stash
# set aside breaks the build on every version, and the rollback alone does not
# say why. Prints nothing when there are none; at most five names plus the count.
# tsc reads .tsx and gitignored files too, so both are listed. quotePath=false keeps
# an accented name readable; git still C-quotes a control character, and the sed
# drops any that would remain, so a name never puts a raw byte in the log.
untracked_src_ts_note() {
  local list n shown spec
  spec=(-- 'src/*.ts' 'src/*.tsx' ':(exclude)src/__tests__/*' ':(exclude)src/*.test.ts')
  list="$( { git -c core.quotePath=false ls-files --others --exclude-standard "${spec[@]}"
             git -c core.quotePath=false ls-files --others --ignored --exclude-standard "${spec[@]}"; } 2>/dev/null \
    | LC_ALL=C sed 's/[[:cntrl:]]//g' | LC_ALL=C sort -u)"
  [ -n "$list" ] || return 0
  n="$(printf '%s\n' "$list" | grep -c .)"
  shown="$(printf '%s\n' "$list" | head -n 5 | paste -sd, - | sed 's/,/, /g')"
  [ "$n" -gt 5 ] && shown="${shown}, ..."
  if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
    printf ' %s untracked .ts/.tsx file(s) under src/ are compiled by the build but are not part of the update: %s. If the build failed on one of them, move them out of the Marveen folder, run the update again, then put them back.' "$n" "$shown"
  else
    printf ' A src/ alatt %s nem követett .ts/.tsx fájl van, amelyet a build lefordít, de a frissítés nem hoz: %s. Ha a build ezek egyikén bukott el, tedd át őket a Marveen mappáján kívülre, futtasd újra a frissítést, utána tedd vissza őket.' "$n" "$shown"
  fi
}

# ANETTUPDATESTASH1102 (b): the tracked .claude/settings.json carries the
# project-scope hooks. If it is not valid JSON when the services restart,
# Claude Code ignores it and the hooks stop with no error anywhere. Gate:
# an invalid copy is saved under store/ and the upstream (HEAD) version is put
# back, so the agents restart on a valid file; the outcome becomes "warning".
# agents/*/.claude/settings.json are generated, not tracked: an invalid one is
# reported, not rewritten.
settings_json_valid() {
  node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$1" >/dev/null 2>&1
}
settings_json_gate() {
  local f=".claude/settings.json" save a bad=""
  if [ -f "$f" ] && ! settings_json_valid "$f"; then
    save="store/settings.json.invalid-$(date +%Y%m%d-%H%M%S)"
    mkdir -p store 2>/dev/null || true
    cp "$f" "$save" 2>/dev/null || save=""
    if git cat-file -e "HEAD:$f" 2>/dev/null && git checkout HEAD -- "$f" >/dev/null 2>&1 && settings_json_valid "$f"; then
      add_update_warn "A .claude/settings.json ervenytelen JSON volt, a frissitett (ervenyes) valtozatra allt vissza${save:+, a hibas peldany: $save}."
      echo -e "${RED}FIGYELEM:${NC} .claude/settings.json ervenytelen volt; visszaallitva a HEAD valtozatra${save:+ (hibas peldany: $save)}."
    else
      add_update_warn "A .claude/settings.json ervenytelen JSON, es nem sikerult visszaallitani: a projekt-hookok NEM futnak. Kezi javitas kell."
      echo -e "${RED}HIBA:${NC} .claude/settings.json ervenytelen, es nem allithato vissza; a projekt-hookok nem futnak."
    fi
  fi
  for a in agents/*/.claude/settings.json; do
    [ -f "$a" ] || continue
    settings_json_valid "$a" || bad="${bad:+$bad, }$a"
  done
  if [ -n "$bad" ]; then
    add_update_warn "Ervenytelen JSON, az ugynok hookjai nem futnak: ${bad}."
    echo -e "${RED}FIGYELEM:${NC} ervenytelen ugynok-settings.json: ${bad}"
  fi
  return 0
}

# UPDOOMNPMCI926: `npm ci` failed after the pull. npm ci deletes node_modules
# before installing, so the tree is on the NEW commit with a half-installed
# dependency set; the running dashboard still has the old code in memory, but
# its next start (or any fresh node process) would load from the broken tree.
# The old path only printed a fixed "package-lock.json out of sync" line and
# exited 1 with no rollback, so the report said "failed" while the tree sat on
# the new commit. Measured on a 3.8 GB, swapless host: the OOM killer ended
# npm ci three times in 33 s (exit 137), and the message blamed the lockfile.
# Now: name the cause from the exit code, roll back exactly like the build
# failure below (old commit, its dependencies, its build), and report what
# actually happened -- including a rollback whose own npm ci failed too.
npm_ci_failed() {
  local rc="$1"
  if [ "$rc" -eq 137 ]; then
    if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
      echo -e "${RED}ERROR:${NC} npm ci was killed (exit 137, SIGKILL) -- most likely the machine ran out of memory."
      echo -e "  Check with: dmesg | grep -i 'killed process'  (the lockfile is not the cause)"
    else
      echo -e "${RED}HIBA:${NC} az npm ci-t a rendszer leállította (137-es kilépési kód, SIGKILL), valószínűleg elfogyott a memória."
      echo -e "  Ellenőrzés: dmesg | grep -i 'killed process'  (nem a package-lock.json a hiba)"
    fi
  else
    if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
      echo -e "${RED}ERROR:${NC} npm ci failed (exit code ${rc}). Details: npm ci"
    else
      echo -e "${RED}HIBA:${NC} az npm ci sikertelen (kilépési kód: ${rc}). Részletek: npm ci"
    fi
  fi
  echo -e "  Visszaallitas a korabbi verziora (${OLD_VERSION})..."
  local deps_ok=0
  if [ -n "$OLD_VERSION_FULL" ]; then
    git reset --hard "$OLD_VERSION_FULL" >/dev/null 2>&1 || true
    if npm_ci_deps 2>/dev/null; then deps_ok=1; fi
    # #950: rebuild only when the installed prebuild does not load -- a failing source build
    # deletes the working binary, which is what this rollback is trying to restore.
    native_module_loads || npm rebuild better-sqlite3 --silent 2>/dev/null || true
    npm run build --silent 2>/dev/null || true
    [ -d "$INSTALL_DIR/dist" ] && echo "$OLD_VERSION_FULL" > "$BUILT_COMMIT_FILE"
  fi
  local cause="a függőségek telepítése elbukott (kilépési kód: ${rc})"
  [ "$rc" -eq 137 ] && cause="a függőségek telepítését a rendszer leállította (137, valószínűleg memóriahiány)"
  # Finding (a) of AUTOUPDATEDIVERG1110, measured on a toy install: npm (10.9.8) stops an out-of-sync `npm ci`
  # BEFORE it removes node_modules, so a failed rollback ci can leave the working tree intact. The old text
  # said "node_modules may be incomplete" and the verdict was "failed" on an install that ran fine. A load
  # probe decides now: the tree is listed complete (npm ls) and the native module loads.
  local deps_intact=0
  if [ "$deps_ok" != "1" ] && npm ls --depth=0 --silent >/dev/null 2>&1 && native_module_loads; then deps_intact=1; fi
  if [ "$deps_ok" = "1" ]; then
    RESULT_STATUS="rolled-back"
    RESULT_MSG="A frissítés közben ${cause}; a rendszer visszaállt a korábbi működő verzióra (${OLD_VERSION}). A frissítés nem ment ki."
  elif [ "$deps_intact" = "1" ]; then
    RESULT_STATUS="rolled-back"
    RESULT_MSG="A frissítés közben ${cause}; a rendszer visszaállt a korábbi verzióra (${OLD_VERSION}). A visszaállítás függőség-telepítése is elbukott, de a meglévő függőségek épek (npm ls rendben, a natív modul betölt), a korábbi verzió fut. A frissítés nem ment ki."
  else
    RESULT_STATUS="failed"
    RESULT_MSG="A frissítés közben ${cause}, és a visszaállítás függőség-telepítése sem sikerült: a kód a korábbi verzión (${OLD_VERSION}) áll, de a node_modules hiányos lehet. Kézi beavatkozás kell: npm ci --ignore-scripts --include=dev, npm rebuild esbuild, majd npm run build."
    echo -e "${RED}HIBA:${NC} a visszaallitas npm ci-je is elbukott; a node_modules hianyos lehet. Kezi beavatkozas kell: npm ci --ignore-scripts --include=dev && npm rebuild esbuild && npm run build"
  fi
  restore_stash_before_exit
  exit 6
}

# Save current version
OLD_VERSION=$(git rev-parse --short HEAD 2>/dev/null || echo "unknown")

# Full SHA snapshot for a safe rollback: ff-only means OLD is a strict ancestor
# of NEW, so reset --hard $OLD_VERSION_FULL reverts without a force-push.
OLD_VERSION_FULL=$(git rev-parse HEAD 2>/dev/null || echo "")
# After an updater hop the pull already happened in the previous update.sh: this update started from the commit it
# hands over, which is the rollback target and the base of every OLD..NEW diff below (the pull here is a no-op).
if [ -n "$UPDATE_HOPPED_FROM" ]; then
  if git cat-file -e "${UPDATE_HOPPED_FROM}^{commit}" 2>/dev/null && git merge-base --is-ancestor "$UPDATE_HOPPED_FROM" HEAD 2>/dev/null; then
    OLD_VERSION_FULL="$UPDATE_HOPPED_FROM"
    OLD_VERSION=$(git rev-parse --short "$OLD_VERSION_FULL" 2>/dev/null || echo "unknown")
    echo -e "  Updater hop: ez az update.sh folytatja a frissitest (kiindulas: ${OLD_VERSION})"
  else
    echo -e "  ${ORANGE}FIGYELEM:${NC} az atadott kiindulo commit (${UPDATE_HOPPED_FROM:0:8}) nem a HEAD ose; a frissites a mostani HEAD-rol indul."
    UPDATE_HOPPED_FROM=""
  fi
fi

# Divergence-detect: ff-only refuses only when the two sides have BOTH moved.
# Being merely AHEAD is not a divergence -- it is the normal state of an install
# that also develops locally, and there is nothing to fast-forward TO, so the
# pull below is a no-op ("Already up to date") rather than a failure. Refusing
# on ahead alone locked such an install out of its own updater: the operator's
# checkout sat 53 commits ahead / 0 behind on 2026-08-30, having just merged
# upstream, and the updater still would not run -- no build, no migration, no
# restart, on a tree that was in fact current. Only ahead AND behind together
# mean the histories have parted, and reconciling them is a human's call by
# DEFAULT -- see the UPDATE_AUTO_REBASE block below, which is off unless the
# operator of this install turns it on.
RESULT_PHASE="pull"
# DIVERGENCE-REF (UPSTREAMSRC927): measure the ref the pull below will merge,
# fetched NOW -- not `@{u}`. Two ways `@{u}` answered a different question:
#   - it is only as fresh as the last fetch, and nothing in the product fetches
#     on a schedule. With local commits and new upstream commits, the stale ref
#     said "ahead 1, behind 0", this guard let it through, and `pull --ff-only`
#     then died with a generic message; the UPDATE_AUTO_REBASE=1 path below,
#     built for exactly that case, never started (measured on a throwaway repo).
#   - it is whatever the branch tracks, while the pull names origin/<branch>.
# `git fetch origin <branch>` is the first half of that pull, and FETCH_HEAD is
# precisely what its merge would take. A failed fetch is said out loud and the
# guard falls back to the last known origin ref; the pull then reports the
# network failure itself.
DIVERGENCE_REF="FETCH_HEAD"
if ! git fetch --quiet origin "$CURRENT_BRANCH" 2>>"$INSTALL_DIR/store/update.log"; then
  DIVERGENCE_REF="origin/${CURRENT_BRANCH}"
  echo -e "  ${ORANGE}Figyelem:${NC} a 'git fetch origin ${CURRENT_BRANCH}' elbukott; az elteres-ellenorzes az utolso ismert ${DIVERGENCE_REF} refet meri, ami elavult lehet."
fi
AHEAD=$(git rev-list --count "${DIVERGENCE_REF}..HEAD" 2>/dev/null || echo 0)
BEHIND=$(git rev-list --count "HEAD..${DIVERGENCE_REF}" 2>/dev/null || echo 0)
if [ "${AHEAD:-0}" -gt 0 ] && [ "${BEHIND:-0}" -gt 0 ]; then
  # Diverged history: ahead AND behind. #1112 made this refuse ON PURPOSE -- a
  # human has to reconcile it -- and that stays the DEFAULT here. What this adds
  # is an explicit opt-in for installs whose operator has already decided that
  # replaying local commits is the right call for their box (fleet operators who
  # commit fixes locally and rarely push hit this on every update; "the Update
  # button does nothing" is the dominant report). Rewriting someone else's
  # history without their say-so is not a default we are willing to ship, so the
  # switch is off unless UPDATE_AUTO_REBASE=1 is set.
  #
  # AUTOUPDATEDIVERG1110: the switch alone is no longer enough. Rewriting the
  # install's history is the OWNER's call, and an environment variable is
  # something any caller sets (an agent could, and the db-write-gate, which
  # denies `git rebase` in the install, does not see a script that rebases).
  # The replay now runs only after the owner's approval for exactly this rebase
  # (category update_rebase, bound to branch + HEAD + upstream target) has been
  # consumed, once, right before it. Everything else -- no approval id, a used,
  # expired, unapproved or differently bound one, no dashboard -- is the same
  # refusal as without the switch: exit 5, HEAD unchanged. The why and the flow:
  # scripts/lib/update-rebase-go.sh; what to ask for: scripts/update-rebase-request.sh.
  # AUTOUPDATEDIVERG1110 2nd PR (AUTOUPDATEDIVERG1110 plan, point 3): the switch is the approval id alone. UPDATE_AUTO_REBASE
  # is gone (#2676 had already made it insufficient); a run that only sets it takes the refusal below.
  if [ -n "${UPDATE_REBASE_APPROVAL:-}" ]; then
    echo -e "  ${ORANGE}↻${NC} A helyi checkout ${AHEAD} committal elore es ${BEHIND} committal hatra van; auto-rebase kerve, a tulaj jovahagyasat ellenorzom..."
    # A FAILED fetch must NOT fall through to the rebase: rebasing onto a stale
    # origin ref does not error, it just quietly does something other than what
    # the operator asked for. Bail out to the same loud refusal as a conflict.
    if ! git fetch origin "$CURRENT_BRANCH" --quiet 2>>"$INSTALL_DIR/store/update.log"; then
      RESULT_MSG="Auto-rebase megszakitva: a 'git fetch origin ${CURRENT_BRANCH}' elbukott, igy csak egy ELAVULT origin-refre lehetne rebase-elni. Nezd: store/update.log"
      echo -e "${RED}HIBA:${NC} a fetch elbukott, az auto-rebase kimarad (elavult origin-refre nem rebase-elunk)."
      bash "$INSTALL_DIR/scripts/notify.sh" "🔴 Dashboard update: a fetch elbukott, az auto-rebase kimaradt. Részletek: store/update.log" >/dev/null 2>&1 || true
      restore_stash_before_exit
      exit 5
    fi
    # The GO check AND the rebase run in a CLEAN process (scripts/lib/update-rebase-go.sh says why: the
    # caller controls this script's environment, PATH and exported functions, which measurably decided an
    # in-process check). env -i drops every inherited variable and function; the PATH is fixed system
    # directories. The program reads HEAD and FETCH_HEAD (the fetch above) itself, consumes the owner's
    # approval for exactly that pair, and only then rebases onto that exact commit. The verdict comes
    # back as an exit code, branched on with `case` (a keyword, which no function can replace).
    REBASE_RC=0
    # GIT_CONFIG_NOSYSTEM / GIT_CONFIG_GLOBAL (#2676 review note): the fixed HOME sits under store/, which
    # the caller can write; git must not read a .gitconfig placed there (or the system one), only the repo's.
    REBASE_OUT="$(/usr/bin/env -i PATH='/usr/bin:/bin:/usr/sbin:/sbin' HOME="$INSTALL_DIR/store/.update-rebase-home-unused" LANG=C \
      GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
      /bin/bash --noprofile --norc "$INSTALL_DIR/scripts/lib/update-rebase-go.sh" rebase \
      "$INSTALL_DIR" "${UPDATE_REBASE_APPROVAL:-}" "$CURRENT_BRANCH" 2>>"$INSTALL_DIR/store/update.log")" || REBASE_RC=$?
    echo "update_rebase: rc=${REBASE_RC} ${REBASE_OUT} branch=${CURRENT_BRANCH}" >>"$INSTALL_DIR/store/update.log"
    # key=value fields of the helper's one line; the free-text subject is last and may hold spaces.
    # Pure bash: the caller's PATH tools (tr, sed, head) must not reword the outcome (measured: a fake sed on
    # the PATH turned the reason into a port number). The decision itself was made in the clean process.
    rebase_field() { local line=" ${REBASE_OUT%% subject=*}" v; case "$line" in *" $1="*) v="${line#* $1=}"; printf '%s' "${v%% *}" ;; esac; }
    REBASE_HEAD="$(rebase_field head)"; REBASE_TARGET="$(rebase_field target)"; REBASE_NEW="$(rebase_field rebased)"
    REBASE_BACKUP="$(rebase_field backup)"; REBASE_WHY="$(rebase_field reason)"
    REBASE_COMMIT="$(rebase_field commit)"; REBASE_FILES="$(rebase_field files)"
    REBASE_SUBJECT="${REBASE_OUT#*subject=}"; [ "$REBASE_SUBJECT" = "$REBASE_OUT" ] && REBASE_SUBJECT=''
    case "$REBASE_RC" in 0) REBASE_OUTCOME=rebased ;; 3) REBASE_OUTCOME=conflict ;; *) REBASE_OUTCOME=refused ;; esac
    case "$REBASE_RC" in
      0)
        if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
          echo -e "  ${GREEN}✓${NC} Rebase done: ${AHEAD} local commit(s) replayed onto the new upstream, with the owner's approval."
          RESULT_MSG="${AHEAD} local commit(s) replayed onto origin/${CURRENT_BRANCH} with the owner's approval. Recovery ref: ${REBASE_BACKUP}."
        else
          echo -e "  ${GREEN}✓${NC} Rebase kesz: ${AHEAD} helyi modositas atrakva a friss upstreamre, a tulajdonos jovahagyasaval."
          RESULT_MSG="${AHEAD} helyi módosítás átrakva az origin/${CURRENT_BRANCH}-re, a tulajdonos jóváhagyásával. Mentés: ${REBASE_BACKUP}."
        fi
        ;;
      3)
        # AUTOUPDATEDIVERG1110 plan, point 6: which local commit and which files, what to do, in the install's language. The
        # subject and the file names come from the local commit (free text): they only ever travel as data
        # (the result file is JSON-escaped, the dashboard shows it with textContent). notify.sh is not plain text: Telegram
        # parses HTML (a '<' in the subject fails the send, lost behind || true) and Slack mrkdwn turns <url|text> into a
        # link, so the alert gets & < > escaped once (Dani 74994 N5); the result file keeps the raw text.
        if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
          RESULT_MSG="The update did not run, nothing changed. Your local change ${REBASE_COMMIT} \"${REBASE_SUBJECT}\" conflicts with the new version in: ${REBASE_FILES}. To do: adapt that local change to the new version by hand (a developer or support), then ask for the update again. Recovery ref: ${REBASE_BACKUP}."
          echo -e "${RED}ERROR:${NC} rebase conflict in ${REBASE_FILES} (local change ${REBASE_COMMIT}); nothing changed."
        else
          RESULT_MSG="A frissítés nem futott le, semmi nem változott. A(z) ${REBASE_COMMIT} \"${REBASE_SUBJECT}\" helyi módosítás ütközik az új verzióval ezekben a fájlokban: ${REBASE_FILES}. Teendő: a helyi módosítást kézzel kell az új verzióhoz igazítani (fejlesztő vagy a support), utána a frissítést újra lehet kérni. Mentés: ${REBASE_BACKUP}."
          echo -e "${RED}HIBA:${NC} rebase-utkozes: ${REBASE_FILES} (helyi modositas ${REBASE_COMMIT}); semmi nem valtozott."
        fi
        REBASE_ALERT="$(printf '%s' "$RESULT_MSG" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g')"
        bash "$INSTALL_DIR/scripts/notify.sh" --html "🔴 Frissítés: helyi módosítás ütközik. ${REBASE_ALERT}" >/dev/null 2>&1 || true
        restore_stash_before_exit
        exit 5
        ;;
      *)
        if [ "$REBASE_WHY" = "local-dependency-without-lock" ]; then
          if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
            RESULT_MSG="The update did not run and the approval was not used: a local change edits package.json without package-lock.json, so installing the dependencies would fail on any version. That change needs fixing first (npm install, then commit both files)."
          else
            RESULT_MSG="A frissítés nem futott le, és a jóváhagyás nem fogyott el: egy helyi módosítás a package.json-t a package-lock.json nélkül írja át, ezért a függőségek telepítése bármelyik verzión elbukna. Előbb ezt kell rendbe tenni (npm install, majd mindkét fájl commit)."
          fi
        elif [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
          RESULT_MSG="The update did not run, nothing changed: replaying the ${AHEAD} local change(s) needs the owner's approval for exactly this update (${REBASE_WHY:-unknown}). Ask for it on the dashboard's update dialog or through your agent."
        else
          RESULT_MSG="A frissítés nem futott le, semmi nem változott: a(z) ${AHEAD} helyi módosítás átrakásához a tulajdonos jóváhagyása kell, pontosan erre a frissítésre (${REBASE_WHY:-unknown}). A dashboard frissítés-ablakában vagy az ügynököd útján kérhető."
        fi
        echo -e "${RED}HIBA:${NC} az auto-rebase nem indult (${REBASE_WHY:-unknown}); a checkout valtozatlan."
        restore_stash_before_exit
        exit 5
        ;;
    esac
  else
    RESULT_MSG="A helyi checkout ${AHEAD} committal elore es ${BEHIND} committal hatra van az upstreamhez kepest (szetvalt elozmeny); a fast-forward frissites nem lehetseges. A helyi modositasok atrakasahoz tulaj-jovahagyas kell: a dashboard frissites-ablaka, vagy bash scripts/update-rebase-request.sh."
    echo -e "${RED}HIBA:${NC} a helyi checkout ${AHEAD} committal elore es ${BEHIND} committal hatra van (szetvalt elozmeny); fast-forward nem lehetseges. Nezd: git log @{u}..HEAD"
    restore_stash_before_exit
    exit 5
  fi
fi
if [ "${AHEAD:-0}" -gt 0 ]; then
  echo -e "  ${ORANGE}Megjegyzes:${NC} a helyi checkout ${AHEAD} committal elore van, lemaradas nincs -- a letoltes nem hoz ujat, a frissites folytatodik."
fi

# Pull latest, NON-fatal under set -e so a diverged/network failure is reported.
echo -e "  Letoltes (origin/${CURRENT_BRANCH})..."
if ! retry 3 3 git pull --ff-only origin "$CURRENT_BRANCH"; then
  # #2835: an untracked local file at a path the upstream now tracks blocks the
  # fast-forward. git leaves the file alone; name it, so the message does not
  # send the operator after a divergence or a network error that is not there.
  # FETCH_HEAD is what the failed pull fetched; without it the list is empty.
  PULL_BLOCKERS=""
  if git rev-parse -q --verify 'FETCH_HEAD^{commit}' >/dev/null 2>&1; then
    PULL_BLOCKERS="$(comm -12 \
      <(git ls-files --others --exclude-standard 2>/dev/null | LC_ALL=C sort) \
      <(git diff --name-only --diff-filter=A HEAD FETCH_HEAD 2>/dev/null | LC_ALL=C sort) \
      | head -n 20 | paste -sd, - | sed 's/,/, /g')"
  fi
  if [ -n "$PULL_BLOCKERS" ]; then
    if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
      RESULT_MSG="git pull --ff-only failed: the update adds tracked files where local untracked files already are (${PULL_BLOCKERS}). Nothing was overwritten. Move or rename those files, then run the update again."
    else
      RESULT_MSG="git pull --ff-only sikertelen: a frissites kovetett fajlt hoz oda, ahol helyben egy nem kovetett fajl all (${PULL_BLOCKERS}). Semmi nem irodott felul. Mozgasd el vagy nevezd at ezeket, majd inditsd ujra a frissitest."
    fi
  else
    RESULT_MSG="git pull --ff-only sikertelen (divergencia vagy halozati hiba). Nezd: git status; git log @{u}..HEAD"
  fi
  echo -e "${RED}HIBA:${NC} git pull --ff-only sikertelen origin/${CURRENT_BRANCH}."
  [ -n "$PULL_BLOCKERS" ] && echo -e "       Nem kovetett fajl all az uj, kovetett fajl helyen: ${PULL_BLOCKERS}"
  restore_stash_before_exit
  exit 5
fi
NEW_VERSION=$(git rev-parse --short HEAD 2>/dev/null || echo "unknown")
# Full SHA for the build-marker (dist/.built-commit). HEAD does not change
# again in this script (no checkout), so this is the commit any build below
# produces and the value we compare the marker against.
NEW_VERSION_FULL=$(git rev-parse HEAD 2>/dev/null || echo "unknown")
# The updater hop, from this release on (scripts/lib/updater-hop.sh): when the pull changed update.sh, the rest of
# this update runs in the pulled one, so a fix in update.sh or in its finalizer works on the update that brings it.
# Never twice: a run that came in by a hop does not hop again.
if [ -z "$UPDATE_HOPPED_FROM" ] && [ "$OLD_VERSION_FULL" != "$NEW_VERSION_FULL" ] && [ -f "$INSTALL_DIR/scripts/lib/updater-hop.sh" ] \
   && ! git diff --quiet "$OLD_VERSION_FULL" "$NEW_VERSION_FULL" -- update.sh 2>/dev/null; then
  # shellcheck source=scripts/lib/updater-hop.sh
  . "$INSTALL_DIR/scripts/lib/updater-hop.sh"
  if ! marveen_updater_hop "$OLD_VERSION_FULL" "$STASHED_AUTO" "$@"; then
    marveen_updater_hop_refuse "$OLD_VERSION_FULL"
    restore_stash_before_exit
    RESULT_PHASE="updater-hop"
    RESULT_MSG="A letoltott update.sh nem ertelmezheto (bash -n); a frissites megallt, a korabbi verzio maradt."
    exit 1
  fi
fi
BUILT_COMMIT_FILE="$INSTALL_DIR/dist/.built-commit"

# ─────────────────────────────────────────────────────────────────────────────
# UNIT MAINTENANCE -- and its position in this file is the fix, not a detail.
#
# These repairs used to live ~150 lines further down, BEHIND the "already on the
# latest commit" `exit 0` below. That made them unreachable exactly when they
# were needed: an update that has nothing to pull returns before them, and the
# update that DOES pull them is still running the OLD copy of this script (bash
# reads a script incrementally and there is no re-exec), so it runs the old code
# that does not contain them either. Measured on a live host on 2026-08-04: a
# machine went 1.28.2 -> 1.29.0 and its channels unit still carried the old
# Restart=on-failure; re-running update.sh did not help, because the second run
# exited at the up-to-date branch. The repair would first have run one whole
# release later.
#
# THE BUG CLASS, so the next person does not re-create it: unit maintenance must
# NOT be placed after the up-to-date early exit. Anything that repairs on-disk
# state of an ALREADY INSTALLED machine belongs here, above that exit -- the
# repairs are idempotent and cost a directory scan. The morning-timer repair had
# the same defect for weeks before the channels migration joined it.
#
# What this placement does NOT solve: the run that pulls a NEW repair still
# cannot execute it (no re-exec). It lands on the next update.sh run of any kind
# -- including a "nothing to pull" one, which is the common case via the
# dashboard button and the seeded auto-update task.

# Morning-timer unit repair (Linux only). Earlier installers wrote
# Requires=<unit>.service into the timer's [Unit] section, which makes every
# activation of the timer unit (each systemd user-manager start, not just the
# 07:27 elapse) start the briefing service immediately -- restart churn then
# multiplies the morning briefing (customer report 2026-07-26: 5 deliveries in
# one day). Idempotent: strips the line wherever it is still present.
repair_morning_timer() {
  units_dir="${1:-$HOME/.config/systemd/user}"
  [ -d "$units_dir" ] || return 0
  for morn_timer in "$units_dir/"*-morning.timer; do
    [ -f "$morn_timer" ] || continue
    if grep -q '^Requires=.*-morning\.service' "$morn_timer"; then
      sed -i.marveen-bak '/^Requires=.*-morning\.service/d' "$morn_timer" && rm -f "${morn_timer}.marveen-bak"
      systemctl --user daemon-reload 2>/dev/null || true
      echo -e "  Reggeli-napindito timer javitva (Requires= a [Unit]-bol eltavolitva): $(basename "$morn_timer")"
    fi
  done
  return 0
}

# Channels-unit restart-policy migration (Linux only). The installer template is
# the only place that writes the unit file, and update.sh does NOT re-run the
# installer -- so a fix to the template reaches new installs only. Every machine
# installed before that change keeps Restart=on-failure, under which channels.sh
# exiting zero from its own watchdog leaves the unit inactive/dead forever (seen
# live 2026-08-04). This migration is what actually lands the fix on those hosts.
# Idempotent: it only touches units that still carry the old value.
migrate_channels_restart() {
  units_dir="${1:-$HOME/.config/systemd/user}"
  [ -d "$units_dir" ] || return 0
  _patched=0
  for chan_unit in "$units_dir/"*-channels.service; do
    [ -f "$chan_unit" ] || continue
    if grep -q '^Restart=on-failure[[:space:]]*$' "$chan_unit"; then
      if sed -i.marveen-bak 's/^Restart=on-failure[[:space:]]*$/Restart=always/' "$chan_unit" 2>/dev/null; then
        rm -f "${chan_unit}.marveen-bak"
        _patched=1
        echo -e "  Csatorna-unit javitva (Restart=on-failure -> always): $(basename "$chan_unit")"
      else
        echo -e "  FIGYELEM: a csatorna-unit nem volt irhato: $chan_unit"
      fi
    fi
  done
  if [ "$_patched" = "1" ]; then
    systemctl --user daemon-reload 2>/dev/null || true
  fi
  return 0
}

# UPDATETIMER1012 (#1902 follow-up): a timer whose unit file already exists is
# not necessarily RUNNING. `enable` alone does not start a timer, and both of
# ours fire on OnBootSec, which on a host that has been up for a while has
# already passed -- so an install whose installer only enabled them (#1902)
# keeps them inactive until the next reboot, the keepalive probe never refreshes,
# and the channel monitor hard-restarts the main agent. The two repairs below
# skipped every existing timer file, so the update never cured that host.
# This starts such a timer, with no unit rewrite:
#   - no systemd, or no user session (WSL, a container, a VPS without linger):
#     nothing, the same guard the installer uses;
#   - already active: nothing;
#   - masked: nothing -- that is the operator's explicit "never run this";
#   - otherwise `enable --now`, and if that fails, one line with the command
#     that fixes it. Never fatal: update.sh runs under `set -e`, and a timer that
#     cannot start must not stop the update (every call here is guarded).
# One call per timer, so a broken unit cannot take the other one with it.
_user_systemd_up() {
  pidof systemd >/dev/null 2>&1 && systemctl --user status >/dev/null 2>&1
}
ensure_timer_running() {
  local timer="$1" state
  _user_systemd_up || return 0
  systemctl --user is-active --quiet "$timer" 2>/dev/null && return 0
  state="$(systemctl --user is-enabled "$timer" 2>/dev/null || true)"
  # masked-runtime too (`systemctl mask --runtime`, until the next reboot): the
  # same "never run this", so no start and no warning that would ask the
  # operator to undo their own mask (review of #1915).
  case "$state" in
    masked|masked-runtime) return 0 ;;
  esac
  if systemctl --user enable --now "$timer" >/dev/null 2>&1; then
    echo -e "  Inaktiv timer elinditva: $timer"
  else
    echo -e "  FIGYELEM: $timer nem fut, es nem indult el -- inditsd kezzel: systemctl --user enable --now $timer"
  fi
  return 0
}

# Idle-path keepalive probe installation (Linux only). The repo has shipped
# scripts/channel-keepalive-probe.sh and placeholder units under scripts/systemd/
# for a while, but nothing ever installed them, so on every existing host the ONLY
# producer of store/.channel-keepalive freshness was organic inbound traffic.
# A quiet night then looks exactly like a wedged session: the file ages past the
# dashboard's 45-minute liveness ceiling, channel-monitor respawn-panes a healthy
# main agent (conversation lost, no --continue), that kills the telegram plugin,
# and channels.sh's dead-plugin watchdog exits 181s later for a second, whole-unit
# restart. Measured on a live install the night of 2026-09-12/13: 13 restarts, one
# every ~50 minutes, from midnight until the owner woke up.
#
# The installer template fix reaches new installs only -- this is what lands it on
# the machines that have the bug today. Idempotent: it writes nothing once the
# timer unit exists (it then only starts the timer if it is not running, see
# ensure_timer_running). The probe itself never fakes liveness (it proves the session,
# its claude pid and a descending telegram poller are alive before touching), so a
# genuinely dead channel still ages out and still gets recovered.
install_keepalive_probe_timer() {
  units_dir="${1:-$HOME/.config/systemd/user}"
  [ -d "$units_dir" ] || return 0
  [ -x "$INSTALL_DIR/scripts/channel-keepalive-probe.sh" ] || return 0
  command -v systemctl >/dev/null 2>&1 || return 0
  # Derive the install's service id from the unit that certainly exists rather
  # than re-deriving it from .env: the units are what we are extending, and a
  # renamed agent whose old units are still on disk must get the timer next to
  # THOSE, not next to a name nothing else uses.
  for chan_unit in "$units_dir/"*-channels.service; do
    [ -f "$chan_unit" ] || continue
    _svc_id="$(basename "$chan_unit" -channels.service)"
    _ka_unit="${_svc_id}-channel-keepalive-probe"
    # An existing timer is not rewritten, but it is started if it is not running.
    if [ -f "$units_dir/${_ka_unit}.timer" ]; then
      ensure_timer_running "${_ka_unit}.timer"
      continue
    fi
    # BOT_NAME is only assigned further down this script, so read it here
    # instead of inheriting an empty one into the unit Description.
    _bot_name="$(sed -n 's/^BOT_NAME=//p' "$INSTALL_DIR/.env" 2>/dev/null | head -1 | tr -d '"')"
    [ -n "$_bot_name" ] || _bot_name="Marveen"
    _tz_line="# no explicit TZ detected; inheriting host default"
    _tz="$(timedatectl show -p Timezone --value 2>/dev/null || cat /etc/timezone 2>/dev/null || true)"
    [ -n "$_tz" ] && [ "$_tz" != "UTC" ] && _tz_line="Environment=TZ=$_tz"
    cat >"$units_dir/${_ka_unit}.service" <<EOF
[Unit]
Description=${_bot_name} token-free idle-path channel keepalive probe

[Service]
Type=oneshot
WorkingDirectory=$INSTALL_DIR
ExecStart=$INSTALL_DIR/scripts/channel-keepalive-probe.sh
Environment=PATH=$HOME/.local/bin:$HOME/.bun/bin:/usr/local/bin:/usr/bin:/bin
Environment=HOME=$HOME
${_tz_line}
StandardOutput=append:$INSTALL_DIR/store/channel-keepalive-probe.log
StandardError=append:$INSTALL_DIR/store/channel-keepalive-probe.log
EOF
    # No Requires=/Wants= on the triggered service -- see repair_morning_timer
    # above for what that costs.
    cat >"$units_dir/${_ka_unit}.timer" <<EOF
[Unit]
Description=${_bot_name} channel keepalive probe every 3 minutes

[Timer]
OnBootSec=90s
OnUnitActiveSec=3min
AccuracySec=20s

[Install]
WantedBy=timers.target
EOF
    systemctl --user daemon-reload 2>/dev/null || true
    if systemctl --user enable --now "${_ka_unit}.timer" >/dev/null 2>&1; then
      echo -e "  Keepalive-szonda telepitve (3 percenkent, hamis respawn ellen): ${_ka_unit}.timer"
    else
      echo -e "  FIGYELEM: ${_ka_unit}.timer unit megirva, de az engedelyezese nem sikerult -- inditsd kezzel: systemctl --user enable --now ${_ka_unit}.timer"
    fi
  done
  return 0
}

# macOS twin of install_keepalive_probe_timer (KEEPALIVEMAC926). The Linux half
# landed with #1313 and install-macos.sh got the launchd unit the same day, but
# the template only reaches NEW installs -- and update.sh, the one thing that
# runs weekly on the machines that already have the bug, had no Darwin branch at
# all, so every Mac installed before 2026-09-14 still has no probe.
# Measured on this install 2026-09-26 05:07: launchctl had no
# com.marveen.channel-keepalive-probe, and store/channels-failures.log shows
# main-agent respawns ONLY between 22:00 and 07:00 (19 that night, one every
# ~15 minutes, zero between 07:00 and 22:00) -- the same quiet-night-reads-as-a-
# wedge loop the Linux comment above describes. The respawn never clears the
# condition that triggers it (nothing refreshes the file afterwards either), so
# it repeats until the owner's first morning message warms the file.
# Idempotent: once the job is loaded this writes nothing and prints nothing. The
# label is read from the installer so a rename there cannot silently turn this
# into a weekly reload.
install_keepalive_probe_launchd() {
  [ "$(uname -s 2>/dev/null)" = "Darwin" ] || return 0
  _ka_installer="$INSTALL_DIR/scripts/install-channel-keepalive-probe.sh"
  [ -x "$_ka_installer" ] || return 0
  command -v launchctl >/dev/null 2>&1 || return 0
  # #1873: the installer resolves its own com.<SERVICE_ID>.* label.
  _ka_label="$("$_ka_installer" --print-label 2>/dev/null | head -1)"
  [ -n "$_ka_label" ] || _ka_label="com.marveen.channel-keepalive-probe"
  # ISSUE1891 (#1891): keyed on the job being LOADED, not on the plist existing
  # (the stuck-modal guard below learned this in #1694): a plist whose job never
  # ran -- a Mac without a GUI login, a failed load -- used to make this return
  # quietly forever, while the dashboard kept respawning a healthy idle session.
  if launchctl list "$_ka_label" >/dev/null 2>&1; then
    return 0
  fi
  if "$_ka_installer" --load >/dev/null 2>&1; then
    echo -e "  Keepalive-szonda telepitve (3 percenkent, hamis respawn ellen): ${_ka_label}"
  else
    echo -e "  FIGYELEM: a keepalive-szonda NEM FUT (${_ka_label}) -- a launchd csak GUI-bejelentkezesen belul futtatja. Javitas, a GUI-bejelentkezes egy terminaljabol: launchctl bootstrap gui/$(id -u) \"$HOME/Library/LaunchAgents/${_ka_label}.plist\" 2>/dev/null; launchctl kickstart gui/$(id -u)/${_ka_label}"
  fi
  return 0
}

# The stuck-modal guard's launchd twin on Macs that are already installed
# (MODELCONFIRM1005), the same way and for the same reason as the probe above:
# install-macos.sh only reaches NEW installs. Measured 2026-10-05 on the Mac
# mini: the CLI's "Switch model?" dialog held the main session for half an hour
# and launchctl had no job of any modal guard. The guard's default mode is
# log-only (STUCK_MODAL_MODE, see stuck-modal-guard.sh): it detects and logs,
# recovery is opt-in. #1694 review:
#   - keyed on the job being LOADED, not on the plist existing: a plist left by
#     a failed `launchctl load` is retried (and reported) on every run instead of
#     going quiet forever;
#   - STUCK_MODAL_MODE=off in .env is the opt-out, and it survives updates: no
#     install, no load.
# Idempotent: with the job loaded this writes nothing and prints nothing; the
# label is read from the installer.
install_stuck_modal_guard_launchd() {
  [ "$(uname -s 2>/dev/null)" = "Darwin" ] || return 0
  _sm_installer="$INSTALL_DIR/scripts/install-stuck-modal-guard.sh"
  [ -x "$_sm_installer" ] || return 0
  command -v launchctl >/dev/null 2>&1 || return 0
  _sm_mode="$(grep -E '^STUCK_MODAL_MODE=' "$INSTALL_DIR/.env" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '"'"'"'\r ' | tr '[:upper:]' '[:lower:]')"
  [ "$_sm_mode" = "off" ] && return 0
  # #1873: the installer resolves its own com.<SERVICE_ID>.* label.
  _sm_label="$("$_sm_installer" --print-label 2>/dev/null | head -1)"
  [ -n "$_sm_label" ] || _sm_label="com.marveen.stuck-modal-guard"
  if launchctl list "$_sm_label" >/dev/null 2>&1; then
    return 0
  fi
  if "$_sm_installer" --load >/dev/null 2>&1; then
    echo -e "  Beragadt-ablak or telepitve (percenkent; alapbol csak naploz, STUCK_MODAL_MODE): ${_sm_label}"
  else
    echo -e "  FIGYELEM: a beragadt-ablak or NEM FUT (${_sm_label}) -- a launchd csak GUI-bejelentkezesen belul futtatja. Javitas, a GUI-bejelentkezes egy terminaljabol: launchctl bootstrap gui/$(id -u) \"$HOME/Library/LaunchAgents/${_sm_label}.plist\" 2>/dev/null; launchctl kickstart gui/$(id -u)/${_sm_label}"
  fi
  return 0
}

# Registry verdict of task $1 as it is on disk NOW (defined here, above its
# first caller park_morning_timer in run_unit_maintenance; the seed refresh
# below uses it too):
#   0 = trusted (ok), 1 = a REAL not-ok verdict (unregistered / hash mismatch /
#   not found), 2 = UNKNOWN: no CLI (first update to a guard build, or an
#   unbuilt dist), no node, a CLI without `verify` (usage exit 2), or a crash.
# A crash also exits 1 in node, so 1 counts only together with the CLI's own
# "<verdict> <name>" line.
sched_task_verified_ok() {
  _sv_cli="$INSTALL_DIR/dist/web/schedule-registry-cli.js"
  [ -f "$_sv_cli" ] || return 2
  command -v node >/dev/null 2>&1 || return 2
  _sv_rc=0
  _sv_out="$(node "$_sv_cli" verify "$1" 2>/dev/null)" || _sv_rc=$?
  [ "$_sv_rc" = "0" ] && return 0
  # registry-error = the CLI could not read the registry: unknown, not a verdict.
  if [ "$_sv_rc" = "1" ] && printf '%s\n' "$_sv_out" | grep -xE "[a-z-]+ $1" | grep -qv '^registry-error '; then
    return 1
  fi
  return 2
}

# Morning-timer parking (MORNTIMERPARK914 -- the missing half of the locked
# MORNCONS1 decision, 2026-07-27). The #1313 installer change stops ENABLING
# the 07:27 morning timer on NEW installs, but every already-installed Linux
# host still fires it daily: a paid headless `claude -p` run whose config root
# carries no channel allowlist, so its reply tool rejects the owner's chat_id
# and the run refuses itself -- burning money and delivering nothing. On a host
# whose headless config DOES carry an allowlist it is worse: a second briefing
# 3 minutes before the runner-task one.
#
# Two MORNCONS1 conditions, both enforced here:
#   1. The runner-side task must be PROVABLY present and enabled on THIS host
#      before the timer stops -- otherwise the operator loses their briefing on
#      the very morning after the update. The gate reads the LIVE task config
#      (seeded by ensureDefaultScheduledTasks() on every dashboard start), not
#      the repo copy; a host where the operator deleted the task (#796
#      tombstone) keeps its timer and says so loudly.
#   2. Noisy in the update log, silent toward the user: every branch below
#      prints to update.sh's own output only -- nothing here can reach Telegram.
#
# ONE-SHOT migration, not a standing rule: #1313 documents manual re-enable
# (`systemctl --user enable --now <id>-morning.timer`) as the supported
# operator path, and an unconditional park would fight that operator on every
# update check. The marker below records that the migration ran once; after
# that, an enabled timer is treated as a deliberate choice and left alone.
park_morning_timer() {
  units_dir="${1:-$HOME/.config/systemd/user}"
  marker="$INSTALL_DIR/store/.morning-timer-parked"
  [ -f "$marker" ] && return 0
  [ -d "$units_dir" ] || return 0
  command -v systemctl >/dev/null 2>&1 || return 0
  task_cfg="$HOME/.claude/scheduled-tasks/reggeli-napindito/task-config.json"
  _park_blocked=0
  _parked_units=""
  for morn_timer in "$units_dir/"*-morning.timer; do
    [ -f "$morn_timer" ] || continue
    _mt_unit="$(basename "$morn_timer")"
    _mt_state="$(systemctl --user is-enabled "$_mt_unit" 2>/dev/null || true)"
    [ "$_mt_state" = "enabled" ] || continue
    if [ ! -f "$task_cfg" ] || ! grep -q '"enabled"[[:space:]]*:[[:space:]]*true' "$task_cfg" 2>/dev/null; then
      # MORNCONS1 condition 1: without the runner task this timer is the only
      # briefing path -- do NOT park it, do NOT write the marker (retry on the
      # next update check, once the dashboard has seeded the task).
      echo -e "  FIGYELEM: ${_mt_unit} engedelyezve marad -- a reggeli-napindito runner-task nincs jelen/engedelyezve ezen a hoston, es a timer az egyetlen napindito-ut (MORNCONS1 kapu)."
      _park_blocked=1
      continue
    fi
    # Since the scheduled-task registry, enabled:true alone is not enough: the
    # runner skips a task whose files do not match its registry entry. Park only
    # on a trusted verdict from the running build's CLI. No CLI at all means a
    # pre-registry build (or the first update to one, whose one-time backfill
    # registers the task on disk): the runner fires it, as before. A CLI that
    # answers not-ok, or cannot answer (crash, registry-error, no node), keeps
    # the timer and leaves the migration unsettled, like condition 1.
    if [ -f "$INSTALL_DIR/dist/web/schedule-registry-cli.js" ]; then
      _mt_vrc=0
      sched_task_verified_ok reggeli-napindito || _mt_vrc=$?
      if [ "$_mt_vrc" != "0" ]; then
        echo -e "  FIGYELEM: ${_mt_unit} engedelyezve marad -- a reggeli-napindito runner-task registry-itelete nem 'ok' (a runner kihagyja, vagy nem ellenorizheto), es a timer az egyetlen biztos napindito-ut (MORNCONS1 kapu). Ellenorzes: node $INSTALL_DIR/dist/web/schedule-registry-cli.js verify reggeli-napindito"
        _park_blocked=1
        continue
      fi
    fi
    if systemctl --user disable --now "$_mt_unit" >/dev/null 2>&1; then
      echo -e "  Reggeli 07:27 timer leallitva -- a napinditot a 07:30-as runner-task viszi az elo csatorna-munkamenetbol (MORNCONS1): ${_mt_unit}"
      echo -e "  ${DIM:-}Visszakapcsolas, ha megis a timer-ut kell: systemctl --user enable --now ${_mt_unit}${NC:-}"
      _parked_units="$_parked_units $_mt_unit"
    else
      echo -e "  FIGYELEM: ${_mt_unit} disable nem sikerult -- kezzel: systemctl --user disable --now ${_mt_unit}"
      _park_blocked=1
    fi
  done
  # Settle the migration only when nothing was left behind: a blocked or
  # failed park must retry on the next run instead of being recorded as done.
  if [ "$_park_blocked" = "0" ]; then
    echo "parked_at=$(date +%FT%T%z) units:${_parked_units:- none-needed}" > "$marker" 2>/dev/null || true
  fi
  return 0
}

# Main-agent inbox observer, for hosts that already exist. The installers wire
# it on a fresh install; without this, every machine installed before it stays
# exactly as it was -- the script present, nothing running it -- which is the
# defect the observer itself is about, one level up.
#
# Two platforms, two mechanisms, and BOTH are needed here: on Linux the unit
# pair below, on macOS the launchd installer (which refuses to run anywhere
# else). Idempotent on both: the Linux half writes nothing once the timer unit
# exists, the launchd half rewrites the same plist byte for byte.
install_main_inbox_observer_unit() {
  [ -x "$INSTALL_DIR/scripts/main-inbox-observer.sh" ] || return 0
  if [ "$(uname -s)" = "Darwin" ]; then
    [ -x "$INSTALL_DIR/scripts/install-main-inbox-observer.sh" ] || return 0
    if "$INSTALL_DIR/scripts/install-main-inbox-observer.sh" --load >/dev/null 2>&1; then
      echo -e "  Fo-agens inbox-figyelo telepitve (5 percenkent, launchd)"
    else
      _io_l="$("$INSTALL_DIR/scripts/install-main-inbox-observer.sh" --print-label 2>/dev/null | head -1)"
      echo -e "  FIGYELEM: az inbox-figyelo NEM FUT (${_io_l}) -- a launchd csak GUI-bejelentkezesen belul futtatja. Javitas, a GUI-bejelentkezes egy terminaljabol: launchctl bootstrap gui/$(id -u) \"$HOME/Library/LaunchAgents/${_io_l}.plist\" 2>/dev/null; launchctl kickstart gui/$(id -u)/${_io_l}"
    fi
    return 0
  fi
  units_dir="${1:-$HOME/.config/systemd/user}"
  [ -d "$units_dir" ] || return 0
  command -v systemctl >/dev/null 2>&1 || return 0
  # Same service-id derivation as the keepalive timer above, and for the same
  # reason: extend the units that actually exist on this host.
  for chan_unit in "$units_dir/"*-channels.service; do
    [ -f "$chan_unit" ] || continue
    _svc_id="$(basename "$chan_unit" -channels.service)"
    _io_unit="${_svc_id}-main-inbox-observer"
    if [ -f "$units_dir/${_io_unit}.timer" ]; then
      ensure_timer_running "${_io_unit}.timer"
      continue
    fi
    _bot_name="$(sed -n 's/^BOT_NAME=//p' "$INSTALL_DIR/.env" 2>/dev/null | head -1 | tr -d '"')"
    [ -n "$_bot_name" ] || _bot_name="Marveen"
    _tz_line="# no explicit TZ detected; inheriting host default"
    _tz="$(timedatectl show -p Timezone --value 2>/dev/null || cat /etc/timezone 2>/dev/null || true)"
    [ -n "$_tz" ] && [ "$_tz" != "UTC" ] && _tz_line="Environment=TZ=$_tz"
    cat >"$units_dir/${_io_unit}.service" <<EOF
[Unit]
Description=${_bot_name} out-of-process observer of the main agent's inbox queue

[Service]
Type=oneshot
WorkingDirectory=$INSTALL_DIR
ExecStart=$INSTALL_DIR/scripts/main-inbox-observer.sh
Environment=PATH=$HOME/.local/bin:$HOME/.bun/bin:/usr/local/bin:/usr/bin:/bin
Environment=HOME=$HOME
${_tz_line}
StandardOutput=append:$INSTALL_DIR/store/main-inbox-observer.log
StandardError=append:$INSTALL_DIR/store/main-inbox-observer.log
EOF
    # Not bound to the dashboard unit on purpose: "the dashboard is down" is one
    # of the states being observed, so the timer must outlive it.
    cat >"$units_dir/${_io_unit}.timer" <<EOF
[Unit]
Description=${_bot_name} main-agent inbox observer every 5 minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
AccuracySec=30s

[Install]
WantedBy=timers.target
EOF
    systemctl --user daemon-reload 2>/dev/null || true
    if systemctl --user enable --now "${_io_unit}.timer" >/dev/null 2>&1; then
      echo -e "  Fo-agens inbox-figyelo telepitve (5 percenkent, a dashboard folyamaton kivul): ${_io_unit}.timer"
    else
      echo -e "  FIGYELEM: ${_io_unit}.timer unit megirva, de az engedelyezese nem sikerult -- inditsd kezzel: systemctl --user enable --now ${_io_unit}.timer"
    fi
  done
  return 0
}

# UPDUNITTGENV930: #1450 took `Environment=TELEGRAM_ENV=<home>/.claude/channels/telegram/.env`
# out of the two notifier units install-linux.sh writes (<slug>-host-watchdog.service and
# <slug>-notify@.service), but only for NEW installs: an existing host keeps the line,
# and on a MIGRATED install (install-scoped channel dir) it points at the empty legacy
# path and overrides the notifier's own resolution, so the failure notifier never sends.
# Only that exact legacy value goes (<the unit's own HOME>/.claude/channels/telegram/.env):
# an operator's deliberate TELEGRAM_ENV pointing anywhere else stays. On an
# unmigrated install removing it is harmless, the notifier falls back to the same path.
strip_legacy_notifier_telegram_env() {
  units_dir="${1:-$HOME/.config/systemd/user}"
  [ -d "$units_dir" ] || return 0
  _patched=0
  for _unit in "$units_dir/"*-host-watchdog.service "$units_dir/"*-notify@.service; do
    [ -f "$_unit" ] || continue
    # The legacy value is the SHARED dir under the unit's own HOME: the installer writes
    # both lines from the same $HOME, and the shipped template carried both as the same
    # /home/<user> placeholder, so one form covers both. Matched as whole
    # fixed strings: the install-scoped <install>/.claude/channels/telegram/.env, the
    # correct path on a migrated install, must never match.
    _uhome="$(sed -n 's/^Environment=HOME=//p' "$_unit" | head -1)"
    [ -n "$_uhome" ] || _uhome="$HOME"
    _legacy1="Environment=TELEGRAM_ENV=${_uhome}/.claude/channels/telegram/.env"
    if grep -qxF -e "$_legacy1" "$_unit"; then
      if grep -vxF -e "$_legacy1" "$_unit" >"${_unit}.marveen-new" 2>/dev/null \
         && cat "${_unit}.marveen-new" >"$_unit" 2>/dev/null; then
        rm -f "${_unit}.marveen-new"
        _patched=1
        echo -e "  Hiba-ertesito unit javitva (regi TELEGRAM_ENV sor ki): $(basename "$_unit")"
      else
        rm -f "${_unit}.marveen-new"
        echo -e "  FIGYELEM: a hiba-ertesito unit nem volt irhato: $_unit"
      fi
    fi
  done
  if [ "$_patched" = "1" ]; then
    systemctl --user daemon-reload 2>/dev/null || true
  fi
  return 0
}

# Shell rc secret scrub (Linux only, SECSZIVEKKIADAS1008). Installers before
# #1785 wrote the Claude token / API key as `export ...=` lines into ~/.bashrc
# and ~/.zshrc; nothing on the update path removed them, and a re-run of the
# installer never reached its own cleanup on an install that already has auth.
# The functions live in scripts/lib/rc-secrets.sh (identical to the installer's
# copy, kept equal by a test). Idempotent: no export line, no change. Like every
# repair here it lands on the update.sh run AFTER the one that pulls it (no
# re-exec). A failure never stops the update: it is reported, and retried next run.
scrub_rc_secrets() {
  [ "$(uname -s 2>/dev/null)" = "Linux" ] || return 0
  [ -f "$INSTALL_DIR/scripts/lib/rc-secrets.sh" ] || return 0
  ( . "$INSTALL_DIR/scripts/lib/rc-secrets.sh" && scrub_secret_exports_from_rc ) \
    || echo -e "  ${ORANGE}FIGYELEM:${NC} a shell rc fajlok titok-takaritasa nem sikerult, a kovetkezo frissites ujraprobalja."
  return 0
}

# GROMZONOPROVIDER1108: the ONE automatic provider migration: a Bridge (Gromzo) install that was written
# as telegram with no bot token, and whose mxd is linked, becomes CHANNEL_PROVIDER=gromzo (PREV kept, reversible); any
# other shape is untouched. The script says what it did in one line; it never fails the update.
#
# GROMZOUNITGUARD1109 (the #2646 review's remainder): on gromzo, channels.sh's planned "gromzo ready" exit ends 0
# and relies on the supervisor restarting it. A Linux channels unit whose EFFECTIVE Restart= is not "always" would leave
# the main session down after that exit. Every installer writes "always" (Linux since 2026-08-04, Bridge vendored copy,
# Docker autorestart=true, macOS KeepAlive true), and migrate_channels_restart above rewrites an older on-failure unit in
# this same run. What is left is the environment: a unit file that run could not write (it only warns), a hand-made
# drop-in override. In those cases this install is NOT moved to gromzo, and one line says why; the next update moves it
# once the unit says "always". Any other install (no Linux channels unit: macOS, Docker) is unchanged.
gromzo_channels_unit_restart() {   # prints "<unit> <policy>" for the first Linux channels unit whose Restart= is not always
  units_dir="${1:-$HOME/.config/systemd/user}"
  [ "$(uname -s 2>/dev/null)" = "Linux" ] || return 0
  [ -d "$units_dir" ] || return 0
  for chan_unit in "$units_dir/"*-channels.service; do
    [ -f "$chan_unit" ] || continue
    # systemd's own answer first: it folds in every drop-in and a reload; the files only when it cannot answer
    _gz_pol="$(systemctl --user show -p Restart --value "$(basename "$chan_unit")" 2>/dev/null | tr -d '[:space:]' || true)"
    # Fail-closed: when neither can tell, the answer is "not always", with the reason named
    if [ -z "$_gz_pol" ]; then
      if [ ! -r "$chan_unit" ]; then
        _gz_pol="unreadable"
      else
        _gz_pol="$(cat "$chan_unit" "$chan_unit.d/"*.conf 2>/dev/null | sed -n 's/^Restart=[[:space:]]*//p' | tail -1 | tr -d '[:space:]' || true)"
        [ -n "$_gz_pol" ] || _gz_pol="no-default"   # no Restart= line: systemd's default is "no"
      fi
    fi
    if [ "$_gz_pol" != "always" ]; then
      echo "$(basename "$chan_unit") Restart=$_gz_pol"
      return 0
    fi
  done
  return 0
}

migrate_gromzo_provider() {
  [ -f "$INSTALL_DIR/scripts/gromzo-provider-migrate.mjs" ] || return 0
  command -v node >/dev/null 2>&1 || return 0
  _gz_bad_unit="$(gromzo_channels_unit_restart "$@")"
  if [ -n "$_gz_bad_unit" ]; then
    # only said where the migration WOULD run: any other install has nothing to be told
    if node "$INSTALL_DIR/scripts/gromzo-provider-migrate.mjs" "$INSTALL_DIR" --dry-run 2>/dev/null | grep -q 'would-migrate'; then
      echo -e "  Gromzo-migracio kihagyva: a csatorna-unit ujrainditasi szabalya nem always (${_gz_bad_unit}); a \"gromzo ready\" 0-s kilepese utan a csatorna leallva maradna. Ha a unit Restart=always, a kovetkezo frissites atallitja."
    fi
    return 0
  fi
  node "$INSTALL_DIR/scripts/gromzo-provider-migrate.mjs" "$INSTALL_DIR" 2>/dev/null || true
  return 0
}

run_unit_maintenance() {
  repair_morning_timer "$@"
  migrate_channels_restart "$@"
  install_keepalive_probe_timer "$@"
  install_keepalive_probe_launchd "$@"
  install_stuck_modal_guard_launchd "$@"
  install_main_inbox_observer_unit "$@"
  strip_legacy_notifier_telegram_env "$@"
  park_morning_timer "$@"
  scrub_rc_secrets
  migrate_gromzo_provider
  return 0
}
run_unit_maintenance

# ─────────────────────────────────────────────────────────────────────────────
# AUTONOMY CONFIG MERGE (EMAILMAX3-1115) -- above the up-to-date exit, for the
# reason UNIT MAINTENANCE gives: a merge placed only after that exit runs only on
# an update that pulls something, and the update that pulls a new merge still
# runs the old copy of this file. Here it runs on every update.sh run, the
# dashboard button and the seeded auto-update task included, and it is
# idempotent (a second run writes nothing). What it does is in the script:
# categories the install lacks are added, and a raised ceiling (email_send
# maxLevel 2 -> 3) is applied only while the install still holds the factory 2;
# a level is never touched. The script runs here, on the update path: an agent
# session may not write store/autonomy-config.json (db-write-gate).
autonomy_config_merge() {
  local seed="$INSTALL_DIR/seed-config/autonomy-config.json" target="$INSTALL_DIR/store/autonomy-config.json" out
  [ -f "$seed" ] && [ -f "$target" ] && [ -f "$INSTALL_DIR/scripts/lib/autonomy-config-merge.mjs" ] || return 0
  command -v node >/dev/null 2>&1 || return 0
  out=$(node "$INSTALL_DIR/scripts/lib/autonomy-config-merge.mjs" "$seed" "$target" 2>/dev/null) || out=""
  case "$out" in
    "added=0 raised=-") ;;
    added=*) echo -e "  ${GREEN}✓${NC} autonomy-config.json: ${out}" ;;
    # Never silent: a run that printed nothing did not merge (an unreadable file, or the script did not run).
    *) echo -e "  ${ORANGE}⚠${NC} autonomy-config.json: a seed-merge nem futott le, a fajl valtozatlan" ;;
  esac
  return 0
}
autonomy_config_merge

# ─────────────────────────────────────────────────────────────────────────────
# SEED REFRESH -- update a shipped skill/task copy ONLY while it is provably
# untouched, and sits here (above the up-to-date exit) for the same reason the
# unit maintenance does.
#
# The problem it solves: seeding is skip-if-exists, so a fix to a file we ship
# reaches new installs only. That is how a broken recipe survived on every
# existing machine (the kanban-audit task called sqlite3/jq, absent on a stock
# Linux box, so two of its steps died silently four times a day). --reseed-fleet
# fixes it, but somebody has to run it.
#
# The safety rule, and the only reason this is allowed to write at all: a file is
# refreshed ONLY if its current bytes match SOME version we ourselves shipped.
# Then the operator demonstrably never edited it, and the worst case of a wrong
# call is that a modified file stays old -- which --reseed-fleet still handles by
# hand. An edited file is never overwritten behind the operator's back.
#
# "Some version we shipped" is the whole history of that path in this checkout,
# not just the current one: a machine carrying an untouched copy from two
# releases ago is just as entitled to the fix.
#
# Scheduled tasks are TEMPLATED at seed time, so a historical blob is compared
# in RENDERED form, with this install's own values. If the operator renamed the
# bot after seeding, nothing matches and we leave the file alone -- conservative
# in the safe direction.
#
# NOT touched here: the operator's own skills/tasks (they have no seed source, so
# the loop never visits them) and CLAUDE.md (its refresh stays behind the
# explicit --regen-claudemd flag, because that file is the operator's text).
SEED_REFRESH_UPDATED=0
SEED_REFRESH_KEPT=0
# Kept copies whose template has a key they lack: reported by name above, and
# counted here so the summary cannot stay silent about them.
SEED_REFRESH_DRIFT=0

# True (0) iff $1 (an installed file) is byte-identical to ANY historical version
# of $2 (a repo-relative path), rendered by mode $3 (render_seed_stream).
seed_copy_is_untouched() {
  installed="$1"; rel="$2"; mode="${3:-verbatim}"
  [ -f "$installed" ] || return 1
  cur="$(shasum -a 256 <"$installed" 2>/dev/null | awk '{print $1}')"
  [ -n "$cur" ] || return 1
  # Newest first, capped: a file we shipped 25+ revisions ago and never fixed
  # since is not worth the extra git calls.
  for blob in $(git -C "$INSTALL_DIR" log --format=%H -n 25 -- "$rel" 2>/dev/null); do
    candidate="$(git -C "$INSTALL_DIR" show "$blob:$rel" 2>/dev/null | render_seed_stream "$mode" "$rel" | shasum -a 256 | awk '{print $1}')"
    [ "$cur" = "$candidate" ] && return 0
  done
  return 1
}

# The shipped files under a seed dir $1, relative to it: what git tracks (an untracked or ignored file can be a secret;
# SEEDSKILLSUB1018). A seam of scripts/lib/seed-refresh.sh; the Docker image defines its own.
seed_tracked_files() {
  git -C "$1" ls-files 2>/dev/null
}

run_seed_refresh() {
  if ! command -v refresh_untouched_seeds >/dev/null 2>&1; then
    echo "  seed refresh skipped: $INSTALL_DIR/scripts/lib/seed-refresh.sh is missing"
    return 0
  fi
  # Self-initialising counters: the function must not depend on a caller having
  # set them, or it dies under `set -u` the moment it is called from anywhere
  # else (a test harness found exactly that).
  SEED_REFRESH_UPDATED="${SEED_REFRESH_UPDATED:-0}"
  SEED_REFRESH_KEPT="${SEED_REFRESH_KEPT:-0}"
  # .env values feed the template rendering; without MAIN_AGENT_ID a rendered
  # comparison would be meaningless, so templated tasks are skipped then.
  if [ -f "$INSTALL_DIR/.env" ]; then
    MAIN_AGENT_ID="${MAIN_AGENT_ID:-$(sed -n 's/^MAIN_AGENT_ID=//p' "$INSTALL_DIR/.env" | head -1 | tr -d '"')}"
    BOT_NAME="${BOT_NAME:-$(sed -n 's/^BOT_NAME=//p' "$INSTALL_DIR/.env" | head -1 | tr -d '"')}"
    OWNER_NAME="${OWNER_NAME:-$(sed -n 's/^OWNER_NAME=//p' "$INSTALL_DIR/.env" | head -1 | tr -d '"')}"
    WEB_PORT="${WEB_PORT:-$(sed -n 's/^WEB_PORT=//p' "$INSTALL_DIR/.env" | head -1 | tr -d '"')}"
  fi
  seed_refresh_groups
  SEED_REFRESH_DRIFT="${SEED_REFRESH_DRIFT:-0}"
  if [ "$SEED_REFRESH_UPDATED" -gt 0 ] || [ "$SEED_REFRESH_DRIFT" -gt 0 ]; then
    echo -e "  ${GREEN}✓${NC} Szallitott skill/feladat frissitve: ${SEED_REFRESH_UPDATED} (erintetlen masolat); megtartva: ${SEED_REFRESH_KEPT} (helyben modositott)"
  fi
  if [ "$SEED_REFRESH_DRIFT" -gt 0 ]; then
    echo -e "  ${YELLOW}!${NC} ${SEED_REFRESH_DRIFT} helyben modositott feladat-config lemaradt egy uj sablon-kulcsrol (lasd fentebb). Kulcsonkent dontsd el; ne masold at egyben."
  fi
  # Scheduled-task registry: one summary line at the end, so an unattended auto-update log
  # shows every refreshed-but-unregistered task in one place.
  if [ -n "$(echo "${SCHED_REVIEW_NAMES:-}" | tr -d ' ')" ]; then
    echo -e "  ${ORANGE:-}⚠${NC:-} Kezi atnezesre varo utemezett feladatok (frissitve, de NEM regisztralva):${SCHED_REVIEW_NAMES}"
  fi
  return 0
}
# Scheduled-task registry: the schedule runner fires a task only if its
# files hash-match the dashboard's registry (store/claudeclaw.db). A task dir
# THIS script creates from the seed is entirely shipped content, so it is
# registered here through the registry CLI of the CURRENTLY built dist (a
# REFRESHED dir goes through register_refreshed_schedule below, which checks
# trust first). On the very first update to a build with the guard the CLI is
# not built yet -- that is fine: the dashboard's one-time upgrade backfill
# registers every task on disk at its first start. Idempotent; clears the
# pending list.
register_seeded_schedules() {
  _names="${SCHED_REGISTER_NAMES:-}"
  SCHED_REGISTER_NAMES=""
  [ -n "$(echo "$_names" | tr -d ' ')" ] || return 0
  _cli="$INSTALL_DIR/dist/web/schedule-registry-cli.js"
  if [ ! -f "$_cli" ] || ! command -v node >/dev/null 2>&1; then
    echo -e "  ${ORANGE}⚠${NC} Utemezes-regisztracio kihagyva (nincs $_cli):${_names}. Az elso, registry-t tartalmazo frissitesnel ezt a dashboard egyszeri backfillje potolja; kulonben build utan: node $_cli register${_names}"
    return 0
  fi
  # shellcheck disable=SC2086 # word-splitting the name list is intended
  if node "$_cli" register --source update-sh $(printf '%s\n' $_names | sort -u) >/dev/null 2>&1; then
    echo -e "  ${GREEN}✓${NC} Utemezett feladatok regisztralva:$(printf ' %s' $(printf '%s\n' $_names | sort -u))"
  else
    echo -e "  ${ORANGE}⚠${NC} Utemezes-regisztracio sikertelen:${_names} -- futtasd: node $_cli status"
  fi
  return 0
}

# Scheduled-task registry, seed refresh: the seed refresh rewrites a task only FILE BY
# FILE -- a locally modified sibling (SKILL.md, task-config.json, an in-dir
# preCheck script) is kept. Registering the whole dir afterwards would make that
# kept file trusted, i.e. launder a plant on the next (unattended) auto-update
# that ships a change to any other file of the task. So a refreshed task is
# re-registered only if
#   (a) it verified OK against the registry BEFORE the refresh (its kept files
#       were already trusted; the refreshed ones are ours), or
#   (b) every file now in its dir, references/ included, equals the CURRENT
#       shipped content (sched_task_all_shipped).
# Anything else stays unregistered (the runner skips it) and is listed for
# operator review.
SCHED_REVIEW_NAMES=""

# PERSONAESC1107 seed A: the seeds' language, read only (scripts/lib/seed-lang.sh -> persona-template.sh agent_text_lang;
# update.sh never decides it). Every seeding and refresh below reads i18n/en/<rel> for <rel> on en when it exists.
# Without the helper (a tree from before seed A): Hungarian, as before.
SEED_LANG=hu
if [ -f "$INSTALL_DIR/scripts/lib/seed-lang.sh" ]; then
  . "$INSTALL_DIR/scripts/lib/seed-lang.sh"
  SEED_LANG="$(seed_lang "$INSTALL_DIR")"
fi

run_seed_refresh

# Marketplace channel plugins (SLACKPLUGINVER1006): the official
# `claude plugin update`, on every config dir that already has the plugin.
# Here, before the "already up to date" exit, so a plugin release also reaches
# an install whose marveen code did not move; the new version is loaded at the
# next channel start (the restart below, or the next natural one). Outside any
# channel session, never installs, never fatal: scripts/lib/channel-plugin-refresh.sh.
if [ -f "$INSTALL_DIR/scripts/lib/channel-plugin-refresh.sh" ]; then
  ( . "$INSTALL_DIR/scripts/lib/channel-plugin-refresh.sh" && refresh_channel_plugins "$INSTALL_DIR" "$HOME" ) || true
fi

if [ "$OLD_VERSION" = "$NEW_VERSION" ]; then
  # Already on the latest commit -- but "no new commits" does NOT guarantee the
  # compiled dist/ matches the source. A prior update can pull new source and
  # then ABORT before building (set -e on a transient build/npm error, run
  # detached with stdio:'ignore' so the failure is invisible). That leaves
  # git=NEW + dist=OLD, and because this branch used to `exit 0`, every later
  # re-run skipped the build too -- the stale dist never self-healed (the
  # "two updates + a reboot didn't fix it" symptom). We detect it with a
  # build-marker: dist/.built-commit records the commit dist was built from.
  # If it is missing or != HEAD (or --rebuild was passed), the dist is stale,
  # so we fall through to the normal build + restart instead of exiting.
  BUILT_COMMIT="$(cat "$BUILT_COMMIT_FILE" 2>/dev/null || echo "")"
  DIST_STALE=0
  if [ ! -d "$INSTALL_DIR/dist" ] || [ "$BUILT_COMMIT" != "$NEW_VERSION_FULL" ]; then
    DIST_STALE=1
  fi

  if [ "$FORCE_REBUILD" = "1" ] || [ "$DIST_STALE" = "1" ]; then
    # Self-heal (or forced): do NOT exit, do NOT set SKIP_BUILD -- let the
    # build block below run and the script reach the end-of-run restart.
    # The dep-install diff (OLD..NEW) is empty here, so npm ci stays skipped;
    # only the rebuild + restart we actually need will run.
    if [ "$FORCE_REBUILD" = "1" ]; then
      echo -e "  ${ORANGE}↻${NC} Mar a legfrissebb verzion ($NEW_VERSION), de --rebuild -> ujraforditas + restart"
    else
      echo -e "  ${ORANGE}↻${NC} Mar a legfrissebb verzion ($NEW_VERSION), de a dist elavult (built=${BUILT_COMMIT:-none}) -> ongyogyito ujraforditas + restart"
    fi
  elif [ "$RESEED_FLEET" != "1" ] && [ "$REGEN_CLAUDEMD" != "1" ]; then
    if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
      echo -e "  ${GREEN}✓${NC} Already on the latest version ($NEW_VERSION)"
    else
      echo -e "  ${GREEN}✓${NC} Már a legfrissebb verzión vagy ($NEW_VERSION)"
    fi
    # Report SUCCESS explicitly. RESULT_STATUS defaults to "failed" (line 22)
    # and is only flipped to a success verdict by the detached restart
    # finalizer (_finish success ...). This happy path exits 0 WITHOUT
    # restarting, so without setting the status here the EXIT trap's
    # write_result records {status:"failed",phase:"pull",code:0} -- a false
    # failure that the dashboard shows as "update failed" every time the box
    # is already current. Set the real outcome before the clean exit.
    RESULT_STATUS="success"
    RESULT_PHASE="up-to-date"
    RESULT_MSG="Mar a legfrissebb verzion ($NEW_VERSION); nincs teendo."
    # Nothing to pull, but an auto-stash may still be sitting on top of HEAD
    # (dashboard's "stash + update" run against an already-current checkout).
    # Without this, the operator's local files stay stashed with no restore.
    restore_stash_before_exit
    exit 0
  else
    # --reseed-fleet / --regen-claudemd are explicit refresh requests, so they
    # run even when the code is already current. dist is verified fresh (marker
    # == HEAD), so skip the dep-install + build below and jump to the
    # seed/identity refresh.
    if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
      echo -e "  ${GREEN}✓${NC} Already on the latest version ($NEW_VERSION), continuing due to fleet-reseed/regen flag"
    else
      echo -e "  ${GREEN}✓${NC} Már a legfrissebb verzión ($NEW_VERSION), folytatás a kért fleet-reseed/regen miatt"
    fi
    SKIP_BUILD=1
  fi
fi

# Install deps if package.json OR package-lock.json changed. Use `npm ci`
# (not `npm install`) so the install is byte-exact against the committed
# lockfile -- a supply-chain-compromised package that ships a new semver-
# compatible version will NOT sneak in on a patch upgrade. Then run
# `npm audit` at high severity and ABORT the update if any known-high or
# critical CVE is present in the installed production tree. The operator
# gets a loud stop with a CVE pointer instead of silently running a
# patched-over malicious dep.
if git diff "$OLD_VERSION" "$NEW_VERSION" --name-only | grep -qE "^package(-lock)?\.json$"; then
  echo -e "  Fuggosegek frissitese (lock-strict)..."
  RESULT_PHASE="npm-ci"
  # --include=dev is load-bearing (AUTOUPDNODEENV905): with NODE_ENV=production
  # in the caller's environment npm defaults to omit=dev, which prunes the
  # TypeScript compiler and makes the build below fail -> rollback -> the same
  # failure next run, forever (the rollback also reverts the freshly pulled
  # update.sh, so a fix can never arrive through this path on its own).
  NPM_CI_RC=0
  retry 3 3 npm_ci_deps || NPM_CI_RC=$?
  if [ "$NPM_CI_RC" -ne 0 ]; then
    npm_ci_failed "$NPM_CI_RC"
  fi
  # Security posture check, NOT a hard gate. npm audit queries the
  # registry and can fail for reasons entirely outside the operator's
  # control (network blip, upstream CVE newly disclosed minutes ago,
  # private-registry auth hiccup). Exiting here would leave a half-
  # upgraded install: new source + new node_modules + stale dist/ + old
  # services. Instead, warn loudly and continue; the operator decides
  # whether to roll back.
  echo -e "  Biztonsagi ellenorzes..."
  if ! npm audit --audit-level=high --omit=dev --silent; then
    if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
      echo -e "  WARNING: npm audit reported high-severity item(s)."
    else
      echo -e "  FIGYELEM: npm audit magas-súlyosságú tételt jelzett."
    fi
    echo -e "  A frissites folytatodik, de vizsgald meg: npm audit --omit=dev"
  fi
fi

# Native module rebuild for current Node ABI (critical when Node version changes;
# better-sqlite3 NODE_MODULE_VERSION must match the running node binary).
# Skipped on an already-up-to-date --reseed-fleet/--regen-claudemd run: the
# compiled tree did not change, only the seeded skills/tasks need refreshing.
if [ "${SKIP_BUILD:-0}" != "1" ]; then
  RESULT_PHASE="build"
  # #950: prefer the Node-API prebuild; only rebuild if it does not load, and
  # NEVER --build-from-source. A source build under a Node the toolchain cannot
  # target (24/26) failed AND deleted the working binary, and the update then
  # restarted with no native module; the old rollback ran the same failing
  # command. The load check below is the real gate.
  if ! native_module_loads; then
    retry 2 3 npm rebuild better-sqlite3 --silent || true
  fi

  # Rebuild. On failure, auto-rollback to the pre-update commit (safe ff-only
  # ancestor) and rebuild that, leaving the box on a WORKING old version rather
  # than git=NEW/dist=OLD.
  echo -e "  Forditas..."
  if ! retry 2 3 npm run build --silent; then
    echo -e "${RED}HIBA:${NC} build sikertelen. Visszaallitas a korabbi verziora (${OLD_VERSION})..."
    UNTRACKED_NOTE="$(untracked_src_ts_note)"
    [ -n "$UNTRACKED_NOTE" ] && printf ' %s\n' "$UNTRACKED_NOTE"
    if [ -n "$OLD_VERSION_FULL" ]; then
      git reset --hard "$OLD_VERSION_FULL" >/dev/null 2>&1 || true
      # Restore the dependency tree of the OLD version before rebuilding it: the
      # failed `npm ci` above may have pruned dev deps (NODE_ENV=production),
      # and without the compiler this rollback build would also fail silently,
      # leaving git=OLD + node_modules=pruned (AUTOUPDNODEENV905 finding A).
      npm_ci_deps 2>/dev/null || true
      native_module_loads || npm rebuild better-sqlite3 --silent 2>/dev/null || true
      npm run build --silent 2>/dev/null || true
      [ -d "$INSTALL_DIR/dist" ] && echo "$OLD_VERSION_FULL" > "$BUILT_COMMIT_FILE"
    fi
    RESULT_STATUS="rolled-back"
    if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
      RESULT_MSG="The build failed; the system rolled back to the previous working version (${OLD_VERSION}). The update did not go out.${UNTRACKED_NOTE}"
    else
      RESULT_MSG="A build elbukott; a rendszer visszaallt a korabbi mukodo verziora (${OLD_VERSION}). A frissites nem ment ki.${UNTRACKED_NOTE}"
    fi
    restore_stash_before_exit
    exit 6
  fi

  # #950: verify the native module actually loads before we restart anything.
  # If it does not, roll back to the previous working version (whose prebuild
  # loads) WHILE IT IS STILL RUNNING, rather than restarting into a dashboard
  # that cannot open its database.
  if ! native_module_loads; then
    echo -e "${RED}HIBA:${NC} a better-sqlite3 modul nem toltheto be a frissites utan. Visszaallitas (${OLD_VERSION})..."
    # #950 follow-up: name the Node version and the requirement, so a host still
    # on Node 20 learns WHY every update rolls back (better-sqlite3 13.x needs
    # Node >=22) instead of only seeing "the module cannot load".
    echo -e "  ${DIM}Futo Node: $(node -v 2>/dev/null || echo '?'). A better-sqlite3 13.x Node 22 vagy ujabbat igenyel; ha ez alatt futsz, frissitsd a Node-ot es futtasd ujra a frissitest.${NC}"
    if [ -n "$OLD_VERSION_FULL" ]; then
      git reset --hard "$OLD_VERSION_FULL" >/dev/null 2>&1 || true
      npm_ci_deps 2>/dev/null || true
      native_module_loads || npm rebuild better-sqlite3 --silent 2>/dev/null || true
      npm run build --silent 2>/dev/null || true
      [ -d "$INSTALL_DIR/dist" ] && echo "$OLD_VERSION_FULL" > "$BUILT_COMMIT_FILE"
    fi
    RESULT_STATUS="rolled-back"
    RESULT_MSG="A frissites utan a natv adatbazis-modul nem toltodott be (futo Node: $(node -v 2>/dev/null || echo ?); a better-sqlite3 13.x Node 22 vagy ujabbat igenyel). A rendszer visszaallt a korabbi mukodo verziora (${OLD_VERSION}). A frissites nem ment ki."
    restore_stash_before_exit
    exit 6
  fi

  # Stamp the build-marker AFTER a successful build (set -e means we only
  # reach this line if the build succeeded). dist/.built-commit records the
  # commit dist was built from, so the already-latest branch above can detect
  # a stale dist on a later run and self-heal. `tsc` emits into dist/ without
  # wiping it, so a marker written here survives subsequent incremental builds;
  # dist/ is gitignored, so the marker is a pure runtime artifact.
  if [ -d "$INSTALL_DIR/dist" ]; then
    echo "$NEW_VERSION_FULL" > "$BUILT_COMMIT_FILE"
  fi
fi

# Hook-ok szinkronizálása (~/.claude/hooks/ + ~/.claude/settings.json).
# Minden scripts/install-*-hook.sh idempotens. Új hook-féle védelmet
# committelve a következő update auto-deploy-olja minden installáción.
if [ -x "$INSTALL_DIR/scripts/sync-hooks.sh" ]; then
  echo -e "  Hook-ok szinkronizalasa..."
  bash "$INSTALL_DIR/scripts/sync-hooks.sh" || echo -e "  FIGYELEM: sync-hooks.sh nem-nulla exit; manualisan ellenorizd."
fi

# Unit maintenance (morning-timer repair + channels restart-policy migration)
# deliberately does NOT live here any more. It ran from this spot for weeks and
# was unreachable on an already-current machine, because the up-to-date branch
# exits ~150 lines above. It now runs before that exit -- see the block above
# the OLD_VERSION check. Do not move repairs back down here.

# Seed skills & scheduled tasks (idempotent: skip existing)
# Source .env for template variables needed by seed-scheduled-tasks
MAIN_AGENT_ID=""
BOT_NAME=""
OWNER_NAME=""
if [ -f "$INSTALL_DIR/.env" ]; then
  MAIN_AGENT_ID=$(grep '^MAIN_AGENT_ID=' "$INSTALL_DIR/.env" | cut -d= -f2-)
  BOT_NAME=$(grep '^BOT_NAME=' "$INSTALL_DIR/.env" | cut -d= -f2-)
  OWNER_NAME=$(grep '^OWNER_NAME=' "$INSTALL_DIR/.env" | cut -d= -f2-)
fi
SKILLS_DIR="$HOME/.claude/skills"
SCHED_TARGET_DIR="$HOME/.claude/scheduled-tasks"

# Seed skills (no template vars needed, safe without .env).
# Default: only seed MISSING skills (skip-if-exists), never clobbering the
# operator's copies. With --reseed-fleet: force-refresh the canonical copy of
# every skill that ships under seed-skills/. The loop only ever iterates the
# seed-skills/ source, so a user-authored skill that has no seed-skills/
# counterpart is never visited -- it stays untouched either way.
SEED_SKILLS_DIR="$INSTALL_DIR/seed-skills"
if [ -d "$SEED_SKILLS_DIR" ]; then
  SEED_NEW=0
  SEED_SKIP=0
  SEED_FORCED=0
  for skill_dir in "$SEED_SKILLS_DIR"/*/; do
    [ -d "$skill_dir" ] || continue
    skill_name=$(basename "$skill_dir")
    target="$SKILLS_DIR/$skill_name"
    forced=0
    if [ -d "$target" ]; then
      if [ "$RESEED_FLEET" = "1" ]; then
        rm -rf "$target"
        forced=1
      else
        SEED_SKIP=$((SEED_SKIP + 1))
        continue
      fi
    fi
    mkdir -p "$target"
    for f in "$skill_dir"*; do
      [ -f "$f" ] || continue
      seed_src="$f"
      command -v seed_src_for >/dev/null 2>&1 && seed_src="$(seed_src_for "$INSTALL_DIR" "seed-skills/$skill_name/$(basename "$f")" "${SEED_LANG:-hu}")"
      cp "$seed_src" "$target/$(basename "$f")"
    done
    # SEEDSKILLSUB1018: a skill's subdirs (scripts/, references/, ...) ship too,
    # verbatim and with their mode bits; its SKILL.md points into them.
    # Only the files git TRACKS: a whole-dir copy also carried untracked and
    # ignored files, and fleet-helper's own scripts/.gitignore names exactly
    # those as secrets/personal data (mail_rules.json, .dashboard-token).
    # Outside a git checkout nothing below the top level is copied.
    git -C "$skill_dir" ls-files -z 2>/dev/null | while IFS= read -r -d '' rel; do
      case "$rel" in */*) ;; *) continue ;; esac   # top-level files: the loop above
      mkdir -p "$target/$(dirname "$rel")"
      seed_src="$skill_dir$rel"
      command -v seed_src_for >/dev/null 2>&1 && seed_src="$(seed_src_for "$INSTALL_DIR" "seed-skills/$skill_name/$rel" "${SEED_LANG:-hu}")"
      cp -p "$seed_src" "$target/$rel"
    done
    if [ "$forced" = "1" ]; then SEED_FORCED=$((SEED_FORCED + 1)); else SEED_NEW=$((SEED_NEW + 1)); fi
  done
  if [ "$SEED_NEW" -gt 0 ] || [ "$SEED_SKIP" -gt 0 ] || [ "$SEED_FORCED" -gt 0 ]; then
    echo -e "  ${GREEN}✓${NC} Seed skills: ${SEED_NEW} új, ${SEED_FORCED} frissítve, ${SEED_SKIP} kihagyva"
  fi
fi

# Seed scheduled tasks (requires MAIN_AGENT_ID from .env for template substitution)
SEED_SCHED_DIR="$INSTALL_DIR/seed-scheduled-tasks"
if [ -d "$SEED_SCHED_DIR" ]; then
  if [ -z "$MAIN_AGENT_ID" ]; then
    echo -e "  ${ORANGE}⚠${NC} Seed scheduled tasks kihagyva: .env hiányzik vagy MAIN_AGENT_ID nincs beállítva"
  else
    mkdir -p "$SCHED_TARGET_DIR"
    SCHED_NEW=0
    SCHED_SKIP=0
    SCHED_FORCED=0
    # Default skip-if-exists; --reseed-fleet force-refreshes the canonical task
    # content (SKILL.md + task-config.json). Task RUN-STATE lives in store/ (not
    # in the task dir), so it is preserved across a force-reseed. Tasks the user
    # authored themselves have no seed-scheduled-tasks/ source -> never visited.
    SCHED_TOMBSTONE="$SCHED_TARGET_DIR/.removed-defaults"
    # SEEDRENDERLITERAL1108: the loop renders through the lib update.sh sourced at the top; a torn checkout without it
    # skips the new-task seeding with one line (the next update seeds them).
    _seed_render_ok=1
    command -v render_seed_template >/dev/null 2>&1 || { _seed_render_ok=0; echo "  new seed tasks skipped: $INSTALL_DIR/scripts/lib/seed-refresh.sh is missing"; }
    for tpl in "$SEED_SCHED_DIR"/*/; do
      [ "${_seed_render_ok:-1}" = 1 ] || break
      [ -d "$tpl" ] || continue
      task_name=$(basename "$tpl")
      target="$SCHED_TARGET_DIR/$task_name"
      # #796: an operator who deleted a shipped default must not have it
      # re-seeded here. The dashboard records deletions in .removed-defaults;
      # a UI re-create clears the entry. Honored even under --reseed-fleet
      # (resurrection is a deliberate UI action, not a content refresh).
      if [ -f "$SCHED_TOMBSTONE" ] && grep -qxF "$task_name" "$SCHED_TOMBSTONE" 2>/dev/null; then
        SCHED_SKIP=$((SCHED_SKIP + 1)); continue
      fi
      forced=0
      if [ -d "$target" ]; then
        if [ "$RESEED_FLEET" = "1" ]; then
          rm -rf "$target"
          forced=1
        else
          SCHED_SKIP=$((SCHED_SKIP + 1))
          continue
        fi
      fi
      mkdir -p "$target"
      # SEEDREFDIR1018: the references/ subdir ships too (see install-linux.sh).
      for sub in "" "references/"; do
        [ -z "$sub" ] || [ -d "$tpl$sub" ] || continue
        mkdir -p "$target/$sub"
        for f in "$tpl$sub"*; do
          [ -f "$f" ] || continue
          # {{WEB_PORT}} belongs here too: install-linux.sh substitutes it in both
          # of its seeding loops, and a task seeded by THIS path used to keep the
          # literal placeholder in its URLs. Same placeholder set on both paths,
          # or a template silently means different things depending on which
          # script created the copy.
          seed_src="$f"
          command -v seed_src_for >/dev/null 2>&1 && seed_src="$(seed_src_for "$INSTALL_DIR" "seed-scheduled-tasks/$task_name/$sub$(basename "$f")" "${SEED_LANG:-hu}")"
          # SEEDRENDERLITERAL1108: the shared render (literal values; the bytes the seed refresh compares against)
          render_seed_template < "$seed_src" > "$target/$sub$(basename "$f")"
        done
      done
      SCHED_REGISTER_NAMES="${SCHED_REGISTER_NAMES:-} $task_name"
      if [ "$forced" = "1" ]; then SCHED_FORCED=$((SCHED_FORCED + 1)); else SCHED_NEW=$((SCHED_NEW + 1)); fi
    done
    register_seeded_schedules
    if [ "$SCHED_NEW" -gt 0 ] || [ "$SCHED_SKIP" -gt 0 ] || [ "$SCHED_FORCED" -gt 0 ]; then
      echo -e "  ${GREEN}✓${NC} Seed scheduled tasks: ${SCHED_NEW} új, ${SCHED_FORCED} frissítve, ${SCHED_SKIP} kihagyva"
    fi
    # Init state files for new seeded tasks
    if [ "$SCHED_NEW" -gt 0 ]; then
      STATE_FILE="$INSTALL_DIR/store/kanban-audit-state.json"
      if [ ! -f "$STATE_FILE" ]; then
        echo '{"last_audit_at":null}' > "$STATE_FILE"
      fi
    fi

    # Seed bumblebee threat-intel catalogs into ~/.claude/tools/
    BB_SEED_TI="$SEED_SCHED_DIR/bumblebee-hygiene-scan/threat-intel"
    BB_TARGET_TI="$HOME/.claude/tools/bumblebee-threat-intel"
    if [ -d "$BB_SEED_TI" ] && [ ! -d "$BB_TARGET_TI" ]; then
      mkdir -p "$BB_TARGET_TI"
      cp "$BB_SEED_TI"/*.json "$BB_TARGET_TI/" 2>/dev/null
      echo -e "  ${GREEN}✓${NC} Bumblebee threat-intel katalógusok telepítve"
    fi
  fi
fi

# --- Main CLAUDE.md identity check / optional regen (fleet-reseed only) ------
# A stale install can carry hardcoded references to agents that do not exist
# here (the origin fleet's roster baked into an old template). We never know
# those names statically -- and must not bake them into the shipped updater --
# so we detect the SYMPTOM generically: inter-agent delegation targets in the
# main CLAUDE.md that are neither this install's main agent nor a real local
# sub-agent under agents/. Warn only; the operator decides (or opts into regen).
if [ "$RESEED_FLEET" = "1" ] || [ "$REGEN_CLAUDEMD" = "1" ]; then
  CLAUDE_MD="$INSTALL_DIR/CLAUDE.md"
  if [ "$REGEN_CLAUDEMD" = "1" ] && [ -f "$INSTALL_DIR/templates/CLAUDE.md.template" ]; then
    # Opt-in: re-render from the canonical template with this install's identity.
    # Back up first -- the operator may have hand-edited CLAUDE.md.
    [ -f "$CLAUDE_MD" ] && cp "$CLAUDE_MD" "$CLAUDE_MD.backup-$(date +%Y%m%d-%H%M%S)"
    REGEN_CHAT_ID=""
    [ -f "$INSTALL_DIR/.env" ] && REGEN_CHAT_ID=$(grep '^CHAT_ID=' "$INSTALL_DIR/.env" | cut -d= -f2-)
    # PERSONARENDERLITERAL1108: the shared literal render, through a temp file: a failed render keeps CLAUDE.md as it was.
    if RENDER_CHAT_ID="$REGEN_CHAT_ID" RENDER_TIMEZONE="$(. "$INSTALL_DIR/scripts/lib/install-tz.sh"; z="$(install_tz "$INSTALL_DIR")"; printf '%s' "${z:-UTC}")" \
      render_persona_file "$(. "$INSTALL_DIR/scripts/lib/persona-template.sh"; persona_template "$INSTALL_DIR" CLAUDE.md.template)" "$CLAUDE_MD"; then
      echo -e "  ${GREEN}✓${NC} CLAUDE.md újrarenderelve a sablonból (előző verzió mentve: CLAUDE.md.backup-*)"
    else
      echo -e "  ${RED}HIBA:${NC} a CLAUDE.md nem renderelhető a sablonból; a régi fájl változatlan maradt."
    fi
  elif [ -f "$CLAUDE_MD" ]; then
    KNOWN_IDS=" ${MAIN_AGENT_ID} ${BOT_NAME} "
    if [ -d "$INSTALL_DIR/agents" ]; then
      for d in "$INSTALL_DIR"/agents/*/; do
        [ -d "$d" ] && KNOWN_IDS="${KNOWN_IDS}$(basename "$d") "
      done
    fi
    UNKNOWN=""
    while IFS= read -r tgt; do
      [ -z "$tgt" ] && continue
      case "$tgt" in *[A-Z]*) continue ;; esac           # UPPERCASE placeholder, not an id
      case "$KNOWN_IDS" in *" $tgt "*) continue ;; esac   # a real local agent
      case " $UNKNOWN " in *" $tgt "*) continue ;; esac   # dedupe
      UNKNOWN="$UNKNOWN $tgt"
    done <<INNER_EOF
$(grep -oE '"to"[[:space:]]*:[[:space:]]*"[a-z][a-z0-9_-]*"' "$CLAUDE_MD" 2>/dev/null | sed -E 's/.*"([a-z][a-z0-9_-]*)".*/\1/')
INNER_EOF
    if [ -n "$UNKNOWN" ]; then
      echo -e "  ${ORANGE}⚠${NC} A fő CLAUDE.md olyan inter-agent címzett(ek)re hivatkozik ami NEM létezik ezen az installon:${UNKNOWN}"
      echo -e "     Ez tipikusan egy régi sablon maradéka. Tisztítsd kézzel, vagy futtasd: ./update.sh --regen-claudemd"
    fi
  fi
fi

# Seed config: merge missing keys into existing store/ configs.
# Fresh install: copy if target absent. Existing install: merge new
# categories into autonomy-config.json without touching user-set levels.
SEED_CONFIG_DIR="$INSTALL_DIR/seed-config"
if [ -d "$SEED_CONFIG_DIR" ]; then
  for cfg in "$SEED_CONFIG_DIR"/*.json; do
    [ -f "$cfg" ] || continue
    cfg_name=$(basename "$cfg")
    target="$INSTALL_DIR/store/$cfg_name"
    if [ ! -f "$target" ]; then
      cp "$cfg" "$target"
      echo -e "  ${GREEN}✓${NC} Seed config: $cfg_name"
    elif [ "$cfg_name" = "autonomy-config.json" ]; then
      # The same merge as above the up-to-date exit (idempotent: there it has usually run already).
      autonomy_config_merge
    fi
  done
fi

# Slack channel plugin smoke-test: if the marketplace slack-channel ref
# changed since the last update, and a slack-provider agent exists, run
# the smoke-test (if SLACK_SMOKE_TEST_ALLOWED=true in its .env).
SLACK_REF_FILE="$INSTALL_DIR/store/marveen-marketplace-slack-channel-ref.txt"
MARKETPLACE_PLUGIN_DIR="$HOME/.claude/plugins/cache/marveen-marketplace/slack-channel"
if [ -d "$MARKETPLACE_PLUGIN_DIR" ]; then
  # The registry's installPath (and commit) is the version in use; the dir
  # listing alone keeps returning the oldest version dir (SLACKPLUGINVER1006B).
  CURRENT_REF="$( . "$INSTALL_DIR/scripts/lib/channel-plugin-refresh.sh" 2>/dev/null \
    && channel_plugin_current_ref "$HOME/.claude" "slack-channel@marveen-marketplace" )" || true
  if [ -z "$CURRENT_REF" ]; then
    CURRENT_REF="$(ls "$MARKETPLACE_PLUGIN_DIR" 2>/dev/null | head -1)"
  fi
  LAST_REF="$(cat "$SLACK_REF_FILE" 2>/dev/null || true)"
  if [ -n "$CURRENT_REF" ] && [ "$CURRENT_REF" != "$LAST_REF" ]; then
    echo -e "  Slack channel plugin ref valtozott: ${LAST_REF:-ismeretlen} -> $CURRENT_REF"
    SLACK_AGENT=""
    for agent_dir in "$INSTALL_DIR"/agents/*/; do
      if [ -f "${agent_dir}.claude/channels/slack/.env" ]; then
        SLACK_AGENT="$(basename "$agent_dir")"
        break
      fi
    done
    if [ -n "$SLACK_AGENT" ] && [ -x "$INSTALL_DIR/scripts/smoke-test-slack-channel.sh" ]; then
      AGENT_ENV="${INSTALL_DIR}/agents/${SLACK_AGENT}/.claude/channels/slack/.env"
      if grep -q 'SLACK_SMOKE_TEST_ALLOWED=true' "$AGENT_ENV" 2>/dev/null; then
        echo -e "  Slack smoke-test futtatasa ($SLACK_AGENT)..."
        if ! bash "$INSTALL_DIR/scripts/smoke-test-slack-channel.sh" "$SLACK_AGENT"; then
          if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
            echo -e "${RED}WARNING:${NC} Slack smoke-test FAILED. Check the plugin integration."
          else
            echo -e "${RED}FIGYELEM:${NC} Slack smoke-test SIKERTELEN. Ellenőrizd a plugin integrációt."
          fi
        fi
      fi
    fi
    SLACK_REF_TMP="$(mktemp "${SLACK_REF_FILE}.XXXXXX")"
    trap 'rc=$?; write_result "$rc"; rm -f "$UPDATE_PIDFILE" "$UPDATE_PIDFILE_TMP" "$SLACK_REF_TMP"' EXIT
    echo "$CURRENT_REF" > "$SLACK_REF_TMP"
    mv "$SLACK_REF_TMP" "$SLACK_REF_FILE"
    trap 'rc=$?; write_result "$rc"; rm -f "$UPDATE_PIDFILE" "$UPDATE_PIDFILE_TMP"' EXIT
  fi
fi

# Scrub any polluted channel tokens from the tmux server's global env
# (legacy installs picked this up via `set -a && source .env` in the old
# channels.sh). Leaving it there made every sub-agent poll the main bot
# token and loop on 409 Conflict. Safe to run every update.
if command -v tmux >/dev/null 2>&1; then
  tmux set-environment -g -u TELEGRAM_BOT_TOKEN 2>/dev/null || true
  tmux set-environment -g -u SLACK_BOT_TOKEN 2>/dev/null || true
  tmux set-environment -g -u SLACK_APP_TOKEN 2>/dev/null || true
fi

# Restore auto-stashed local changes before restarting services.
# A stash conflict here typically means the upstream rebase touched
# the same lines the operator had locally; we drop and warn rather
# than block the restart, but the entry stays in `git stash list`
# until the operator deals with it.
#
# Incident (2026-07-12): the build above (SKIP_BUILD branch aside) compiles
# whatever is on disk AT THAT POINT -- the pulled commit WITHOUT the
# operator's stashed local files, since the stash is not popped until here.
# A locally-added source file (e.g. a new route) therefore never made it into
# dist/, even though `git stash pop` puts it back on disk right after: the
# pop happens too late for the build that already ran. Rebuild again below,
# only when the pop actually restored something, to close that gap without
# moving the pop earlier -- an earlier pop would put local edits back on disk
# before the build-failure rollback further up, so a failed build's
# `git reset --hard` would destroy them instead of leaving them safe in the
# stash.
if [ "$STASHED_AUTO" = "1" ]; then
  echo -e "  Auto-stash visszaallitasa..."
  if pop_auto_stash; then
    if [ "${SKIP_BUILD:-0}" != "1" ]; then
      echo -e "  Ujraforditas a visszaallitott helyi valtozasokkal..."
      if ! retry 2 3 npm run build --silent; then
        if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
          echo -e "${RED}WARNING:${NC} Rebuild after stash-restore failed; dist/ may not reflect local changes."
        else
          echo -e "${RED}FIGYELEM:${NC} Az ujraforditas a stash-visszaallitas utan sikertelen; a dist/ lehet hogy nem tartalmazza a helyi valtozasokat."
        fi
        echo -e "          Futtasd kezzel: npm run build"
      elif [ -d "$INSTALL_DIR/dist" ]; then
        echo "$NEW_VERSION_FULL" > "$BUILT_COMMIT_FILE"
      fi
    fi
  fi
fi

# ANETTUPDATESTASH1102 (b): never restart onto an invalid settings.json.
settings_json_gate

# Restart services -- via a DETACHED finalizer.
#
# Two hard constraints force this shape:
#   1) Self-kill: when triggered from the dashboard, update.sh runs INSIDE the
#      marveen-*-dashboard systemd cgroup. stop.sh tears that cgroup down, which
#      reaps THIS script before start.sh runs -> services stay dead. setsid is
#      NOT enough (same cgroup); only a separate cgroup (systemd-run --scope)
#      survives. So the restart must run OUTSIDE our cgroup.
#   2) Health-check + rollback must ALSO survive our death. Since update.sh may
#      be reaped at stop.sh, the whole restart -> health-poll -> rollback-on-fail
#      -> write final result sequence lives in a standalone finalizer script that
#      we launch detached and then exit. The finalizer, not update.sh, owns the
#      outcome file from here on (FINALIZE_LAUNCHED guards the EXIT trap).
#
# XDG_RUNTIME_DIR is derived if unset (service env sometimes trims it), so the
# systemd-run scope can be created instead of silently falling back to a direct
# restart that self-kills and bricks the box.
# Written to a temp file in the same directory and renamed into
# place, never truncated in place. bash reads a running script from its open
# file at an offset; an in-place rewrite (`cat >` onto the same inode) by a
# later update.sh made a still-running finalizer read the NEW text from the OLD
# offset (measured: 4 of 4 version pairs broke). The rename gives the new text
# a new inode, and a running finalizer keeps reading its own. FINALIZE_SCRIPT
# names the temp file only until the mv below.
FINALIZE_SCRIPT_PATH="$INSTALL_DIR/store/update-finalize.sh"
FINALIZE_SCRIPT="$FINALIZE_SCRIPT_PATH.$$.tmp"
cat > "$FINALIZE_SCRIPT" <<'FINALIZE_EOF'
#!/usr/bin/env bash
# Detached update finalizer. Args:
#   $1 INSTALL_DIR  $2 OLD_FULL_SHA  $3 OLD_SHORT  $4 PORT
#   $5 RESULT_FILE  $6 BUILT_COMMIT_FILE  $7 NEW_SHORT  $8 NODE_PIN_DIR
#   $9 NOTIFY (1 = also send a channel report after the outcome; used by the
#             unattended auto-update task, silent for a dashboard-triggered run)
#   $10 WARN (ANETTUPDATESTASH1102: non-empty = the update applied but needs a
#             human -- stash conflict or settings.json gate; verdict "warning")
INSTALL_DIR="$1"; OLD_FULL="$2"; OLD_SHORT="$3"; PORT="$4"
RESULT_FILE="$5"; BUILT="$6"; NEW_SHORT="$7"; NODE_PIN_DIR="$8"; NOTIFY="${9:-0}"; WARN="${10:-}"
# $11 REBASE: the rebase object update.sh wrote (JSON, already escaped), or empty. A rollback below flips its
# "rollback" field, so the result says the replayed commits were undone with the update (AUTOUPDATEDIVERG1110 plan, point 7).
REBASE="${11:-}"
[ -n "$NODE_PIN_DIR" ] && export PATH="$NODE_PIN_DIR:$PATH"
cd "$INSTALL_DIR" 2>/dev/null || true

# FINSTAGE930: the verdict has gone missing on installs where the finalizer
# reaches the restart and then simply is not there any more, so nothing told
# "died" apart from "never got to _write". These stage marks cost two echoes
# and turn the next occurrence into a location.
# The trap is deliberately NON-FATAL: a TERM/HUP/INT is logged with the stage
# and the finalizer carries on, so a stray reaper TERM no longer costs the
# verdict (measured: one still arrives in the field, source unknown). This
# includes the rollback branch, git reset --hard included. The flip side: a
# deliberate stop of a running finalizer needs SIGKILL, which leaves the last
# stage= line as the marker.
#
# NO COMMAND SUBSTITUTION on the verdict path, and none in the
# trap or the stage line. Measured (bash 5.2.15 and 5.2.21, from a file, under
# setsid): when a trapped signal arrives while bash runs a $(...), bash 5.2
# reports "trap: line 2: unexpected EOF while looking for matching `)'" and
# "<this file>: line N: unexpected EOF", abandons the compound command it was
# in, and goes on with the next top-level command. The verdict is written
# inside `if _health; then ... _finish ...; fi`, and the next top-level command
# is `_stage rollback`: one stray signal at write-verdict rolled a GOOD update
# back and left no verdict (seen in the field, repeatedly). It does not
# depend on what the trap runs: a trap without a $(...) broke the same way;
# no $(...) on the path, or an ignored signal, did not. The signal is not
# ignored here because an ignored signal is inherited by everything start.sh
# starts. Keep this path free of $(...): the time comes from printf's %()T
# (bash >= 4.2). macOS's bash 3.2 has no %()T: there `date` runs ONCE, here at
# boot, before the restart, and the clock is that start plus $SECONDS.
STAGE="boot"
_PT=0; printf -v _now '%(%s)T' -1 2>/dev/null && _PT=1
if [ "$_PT" = 0 ]; then
  _T0=$(date +%s); _S0=$SECONDS; _Z=$(date +%z)
  case "$_Z" in [+-][0-9][0-9][0-9][0-9]) _ZS=$(( (10#${_Z:1:2} * 3600 + 10#${_Z:3:2} * 60) * ${_Z:0:1}1 ));; *) _ZS=0;; esac
fi
_epoch() { if [ "$_PT" = 1 ]; then printf -v _now '%(%s)T' -1; else _now=$(( _T0 + SECONDS - _S0 )); fi; }
_hms() {
  if [ "$_PT" = 1 ]; then printf -v _now '%(%H:%M:%S)T' -1; return; fi
  local d=$(( (_T0 + SECONDS - _S0 + _ZS) % 86400 ))
  printf -v _now '%02d:%02d:%02d' $(( d / 3600 )) $(( d % 3600 / 60 )) $(( d % 60 ))
}
_stage() { STAGE="$1"; _hms; echo "[finalize] stage=$1 $_now" >&2; }
# Same check as update.sh's native_module_loads (#950): this script runs on its own.
native_module_loads() { node -e "new (require('better-sqlite3'))(':memory:').close()" >/dev/null 2>&1; }
# Same as update.sh's npm_ci_deps (ISSUE3103): no install scripts but esbuild's, so no source build of better-sqlite3.
npm_ci_deps() { npm ci --ignore-scripts --silent --include=dev || return $?; npm rebuild esbuild --silent; }
trap '_hms; echo "[finalize] SIGNAL caught in stage=${STAGE} $_now" >&2' TERM HUP INT

# A JSON string literal of $2 into the variable named $1, in plain bash (no fork,
# no $(...)): backslash, quote, \n, \r and \t are escaped, any other control
# character becomes a space. Non-ASCII text stays as UTF-8, which is valid JSON.
_escv() {
  local s="$2"
  s="${s//\\/\\\\}"; s="${s//\"/\\\"}"; s="${s//$'\n'/\\n}"; s="${s//$'\r'/\\r}"; s="${s//$'\t'/\\t}"
  s="${s//[[:cntrl:]]/ }"
  printf -v "$1" '"%s"' "$s"
}
_write() { # status phase code message
  local rb="$REBASE" e1 e2 eo en e4 ts
  [ -n "$rb" ] && [ "$1" = "rolled-back" ] && rb="${rb/\"rollback\":false/\"rollback\":true}"
  _escv e1 "$1"; _escv e2 "$2"; _escv eo "$OLD_SHORT"; _escv en "$NEW_SHORT"; _escv e4 "$4"
  _epoch; ts="$_now"
  # Written to a temp file and renamed: a reader never sees a half-written verdict.
  printf '{"status":%s,"phase":%s,"code":%s,"old":%s,"new":%s,"message":%s,"ts":%s%s}\n' \
    "$e1" "$e2" "$3" "$eo" "$en" "$e4" "$ts" "${rb:+,\"rebase\":$rb}" > "$RESULT_FILE.$$.tmp" 2>/dev/null \
    && mv -f "$RESULT_FILE.$$.tmp" "$RESULT_FILE" 2>/dev/null || { rm -f "$RESULT_FILE.$$.tmp" 2>/dev/null; true; }
}
# Channel report for the unattended auto-update. Plugin-independent (Bot API via
# notify.sh), because at 4am the Telegram plugin may be down and the finalizer
# runs detached with no tmux session. Silent (NOTIFY!=1) for manual runs, where
# the dashboard UI already polls /api/updates/status.
_notify() { # status [message]
  [ "$NOTIFY" = "1" ] || return 0
  [ -x "$INSTALL_DIR/scripts/notify.sh" ] || [ -f "$INSTALL_DIR/scripts/notify.sh" ] || return 0
  local msg
  case "$1" in
    warning)     msg="⚠️ Auto-update lement (${OLD_SHORT} -> ${NEW_SHORT}), a dashboard válaszol, DE kézi figyelem kell: $2" ;;
    success)     msg="✅ Auto-update kész: ${OLD_SHORT} -> ${NEW_SHORT}. A dashboard újraindult, és válaszol (health OK)." ;;
    rolled-back) msg="⚠️ Auto-update: a frissítés nem sikerült (a dashboard nem indult), visszaálltunk a korábbi működő verzióra (${OLD_SHORT}). Részletek: store/update.log" ;;
    *)           msg="🔴 Auto-update SIKERTELEN: a dashboard a frissítés ÉS a rollback után sem válaszol a ${PORT} porton. Kézi beavatkozás kell. Részletek: store/update.log" ;;
  esac
  bash "$INSTALL_DIR/scripts/notify.sh" "$msg" >/dev/null 2>&1 || true
}
_finish() { _write "$1" "$2" "$3" "$4"; _notify "$1" "$4"; exit "$3"; }
# FINHEALTHWIN1120: the old window was 20 attempts. A measured v1.51.0 start
# listened only after 20 s, then blocked its event loop for 22.3 s, so the window
# ran out and a good build was rolled back. The attempt bound keeps the loop
# finite when sleep returns at once; the time bound does so when every curl
# hangs for its full 3 s.
_health() { local i=0 deadline=$(( SECONDS + 120 )); while [ "$i" -lt 120 ] && [ "$SECONDS" -lt "$deadline" ]; do
  curl -fsS -m 3 -o /dev/null "http://127.0.0.1:${PORT}/" 2>/dev/null && return 0
  sleep 1; i=$(( i + 1 )); done; return 1; }
_restart() { "$INSTALL_DIR/scripts/stop.sh"; "$INSTALL_DIR/scripts/start.sh"; }

# ZAKARFELUGY921: THE PORT ANSWERING IS NOT PROOF THAT THE SERVICES ARE UNDER
# THEIR UNITS. That is exactly how the reported install looked for two days: the
# dashboard answered, the channel answered, and both units were `inactive`, so
# Restart= and OnFailure= no longer applied to anything. _health cannot see this
# -- it only asks the port. This check asks systemd instead, and it reports
# rather than fails: a unit drift is not fixed by a rollback, so turning it into
# a failed update would swap a silent problem for a destructive one.
# The unit id is derived the same way start.sh/stop.sh derive it (SERVICE_ID, else MAIN_AGENT_ID).
_unit_drift() {
  command -v systemctl >/dev/null 2>&1 || return 0
  pidof systemd >/dev/null 2>&1 || return 0
  local slug drift="" u scope="" try
  slug="$(grep -E '^[[:space:]]*SERVICE_ID[[:space:]]*=' "$INSTALL_DIR/.env" 2>/dev/null | tail -1 \
    | sed -E 's/^[^=]*=[[:space:]]*//; s/[[:space:]]*$//; s/^"(.*)"$/\1/; s/^'\''(.*)'\''$/\1/')"
  local main_id
  main_id="$(grep -E '^MAIN_AGENT_ID=' "$INSTALL_DIR/.env" 2>/dev/null | head -1 | cut -d= -f2-)"
  main_id="${main_id:-marveen}"
  slug="${slug:-$main_id}"
  # Same fallback as scripts/resolve-unit-id.sh: no unit under SERVICE_ID but one
  # under MAIN_AGENT_ID -> check the one that exists.
  for try in "$slug" "$main_id"; do
    if systemctl cat "${try}-dashboard.service" >/dev/null 2>&1; then scope=""; slug="$try"; break
    elif systemctl --user cat "${try}-dashboard.service" >/dev/null 2>&1; then scope="--user"; slug="$try"; break
    fi
    [ "$try" = "$main_id" ] && return 0
  done
  for u in "${slug}-dashboard" "${slug}-channels"; do
    # Only enabled units are a promise; a deliberately disabled one is not drift.
    systemctl $scope is-enabled --quiet "$u" 2>/dev/null || continue
    systemctl $scope is-active --quiet "$u" 2>/dev/null || drift="${drift} ${u}"
  done
  [ -n "$drift" ] && printf '%s' "${drift# }"
  return 0
}

_stage restart
_restart
_stage unit-drift
UNIT_DRIFT="$(_unit_drift)"
if [ -n "$UNIT_DRIFT" ]; then
  echo "FIGYELEM: enabled, de NEM active unit(ok) a restart utan: ${UNIT_DRIFT}" >&2
  echo "          A szolgaltatas valaszolhat a portjan, de a unitjan KIVUL fut:" >&2
  echo "          a Restart= es az OnFailure= ilyenkor NEM vonatkozik ra." >&2
fi
_stage health
if _health; then
  _stage write-verdict
  # ANETTUPDATESTASH1102: an applied update that left something for a human is
  # never a plain "success" -- the UI and the channel report must say so.
  if [ -n "$WARN" ]; then
    if [ -n "$UNIT_DRIFT" ]; then
      WARN="${WARN} Ezen felul enabled unit(ok) nem active: ${UNIT_DRIFT}."
    fi
    _finish warning restart 0 "$WARN"
  fi
  if [ -n "$UNIT_DRIFT" ]; then
    _finish success restart 0 "A frissites lement es a dashboard valaszol, DE enabled unit(ok) nem active: ${UNIT_DRIFT}. A szolgaltatas a unitjan kivul fut, tehat a Restart=/OnFailure= felugyelet nem ervenyes ra."
  fi
  _finish success restart 0 ""
fi

# Restart did not bring the dashboard back -> auto-rollback to the pre-update
# commit (safe: ff-only ancestor, no force-push, no local-change discard) and
# restart that, so the box ends on a WORKING old version.
_stage rollback
if [ -n "$OLD_FULL" ]; then
  git reset --hard "$OLD_FULL" >/dev/null 2>&1 || true
  # --include=dev: same reason as the main npm ci (AUTOUPDNODEENV905) -- under
  # NODE_ENV=production a plain ci prunes the compiler and the rebuild below
  # dies silently, re-creating the pruned tree this rollback tries to escape.
  npm_ci_deps 2>/dev/null || true
  native_module_loads || npm rebuild better-sqlite3 --silent 2>/dev/null || true
  npm run build --silent 2>/dev/null || true
  [ -d "$INSTALL_DIR/dist" ] && echo "$OLD_FULL" > "$BUILT"
  _restart
fi
if _health; then
  _finish rolled-back health-check 6 "A frissites utan a dashboard nem indult el; visszaalltunk a korabbi mukodo verziora (${OLD_SHORT}). A frissites nem ment ki."
else
  _finish failed health-check 1 "A dashboard a frissites es a visszaallitas utan sem valaszol a ${PORT} porton. Kezi beavatkozas szukseges."
fi
FINALIZE_EOF
chmod +x "$FINALIZE_SCRIPT"
RESULT_PHASE="restart"
if ! mv -f "$FINALIZE_SCRIPT" "$FINALIZE_SCRIPT_PATH"; then
  rm -f "$FINALIZE_SCRIPT" 2>/dev/null || true
  RESULT_MSG="The update finalizer could not be put in place ($FINALIZE_SCRIPT_PATH); the services were not restarted."
  exit 1
fi
FINALIZE_SCRIPT="$FINALIZE_SCRIPT_PATH"

echo -e "  Szolgaltatasok ujrainditasa..."
# An "in-progress" verdict BEFORE the finalizer takes over. Until
# now the result file kept the PREVIOUS run's verdict while the finalizer ran,
# so a finalizer that died before its _write left an old "success" in place
# (seen in the field: unchanged through several failed runs). The status endpoint
# reports this row as running while it is fresh, and as "unknown" once it is
# older than any finalizer can take (src/web/update-status.ts).
RESULT_STATUS="in-progress"; RESULT_MSG=""
write_result 0
# The finalizer owns the result file from here; do not let our EXIT trap write.
FINALIZE_LAUNCHED=1
# MARVEEN_UPDATE_NOTIFY=1 (set by the unattended auto-update task) makes the
# finalizer send a channel report after the restart+health outcome. A manual
# dashboard-triggered run leaves it unset -> silent (the UI polls the status).
FINALIZE_ARGS=("$INSTALL_DIR" "$OLD_VERSION_FULL" "$OLD_VERSION" "${WEB_PORT:-3420}" "$RESULT_FILE" "$BUILT_COMMIT_FILE" "$NEW_VERSION" "${NODE_PIN_DIR:-}" "${MARVEEN_UPDATE_NOTIFY:-0}" "$UPDATE_WARN")
# AUTOUPDATEDIVERG1110: the rebase object rides as the 11th argument (empty when no rebase ran).
FINALIZE_ARGS+=("$(rebase_json)")
XDG_RUN="${XDG_RUNTIME_DIR:-/run/user/$(id -u 2>/dev/null)}"
# ZAKARFELUGY921 (external report, 2026-09-21): the finalizer used to leave no
# trace at all, so a run that died mid-restart looked identical to one that
# never started. Every branch below writes here now.
FINALIZE_LOG="$INSTALL_DIR/store/update-finalize.log"
if command -v systemd-run >/dev/null 2>&1 && [ -d "$XDG_RUN" ]; then
  # Linux/systemd: the finalizer runs inside a transient scope whose OWN cgroup
  # is separate from the dashboard cgroup, so it survives stop.sh tearing that
  # cgroup down (which reaps update.sh).
  #
  # THE CGROUP IS NECESSARY BUT NOT SUFFICIENT, and this comment used to claim
  # otherwise (ZAKARFELUGY921). `--scope` does NOT detach the controlling
  # terminal: the finalizer inherited the calling tmux pane's pty, and stop.sh
  # ends with `tmux kill-session`, which destroys that very pty. The hangup then
  # killed the finalizer AFTER stop.sh returned and BEFORE start.sh ran, so the
  # services came back outside their units -- Restart= and OnFailure= silently
  # stopped applying.
  #
  # MEASURED on Ubuntu 24.04 / systemd 255, A/B in one pty session, with a
  # no-systemd-run child as the positive control: after the hangup the plain
  # child and the bare `systemd-run --scope` child were both gone (heartbeat
  # frozen), while the `setsid systemd-run --scope` child kept running. The
  # setsid child still sits in its own transient scope cgroup, so detaching the
  # terminal costs nothing that the cgroup gave us.
  #
  # setsid is NOT hoisted out of this branch on purpose: macOS has no setsid at
  # all (measured), and this branch only runs where systemd-run exists.
  FINALIZE_STARTED="${FINALIZE_SCRIPT%.sh}.started"; rm -f "$FINALIZE_STARTED" 2>/dev/null
  # FINMARKERCLEAR1120: an old marker that rm -f cannot clear (a folder, or a
  # file in a folder that is not writable) made the fallback below believe the
  # finalizer had started, so no finalizer ran at all. This run then uses a
  # marker name of its own; plain shell only, the PATH here may be minimal.
  # The replacement name is cleared first, because a recycled pid can find an
  # earlier run's file there.
  if [ -e "$FINALIZE_STARTED" ] || [ -L "$FINALIZE_STARTED" ]; then
    FINALIZE_OWN="${FINALIZE_SCRIPT%.sh}.started.$$"; rm -f "$FINALIZE_OWN" 2>/dev/null
    if [ ! -e "$FINALIZE_OWN" ] && [ ! -L "$FINALIZE_OWN" ]; then
      echo "[update] the old finalizer start marker $FINALIZE_STARTED could not be removed; this run uses $FINALIZE_OWN" >> "$FINALIZE_LOG" 2>/dev/null
      FINALIZE_STARTED="$FINALIZE_OWN"
    elif [ -f "$FINALIZE_OWN" ] && [ ! -L "$FINALIZE_OWN" ] && { : > "$FINALIZE_OWN"; } 2>/dev/null; then
      # The leftover replacement is a regular file this shell could truncate (a
      # plain ': >', so noclobber and the append-only attribute make it fail, as
      # they would in the wrapper), so the wrapper can write it and the run
      # stays inside the scope. Known limit: if
      # systemd-run then cannot start, the fallback sees the leftover file and
      # does not run the finalizer (0 runs), as this case behaved before
      # FINMARKERCLEAR1120 too.
      FINALIZE_OLD="$FINALIZE_STARTED"
      echo "[update] the old finalizer start marker $FINALIZE_OLD and $FINALIZE_OWN could not be removed; $FINALIZE_OWN could be truncated, so this run reuses it" >> "$FINALIZE_LOG" 2>/dev/null
      FINALIZE_STARTED="$FINALIZE_OWN"
    else
      echo "[update] the old finalizer start marker $FINALIZE_STARTED and $FINALIZE_OWN could not be removed; the finalizer starts through the fallback only" >> "$FINALIZE_LOG" 2>/dev/null
      # With an empty marker path the wrapper's `: > "$1"` fails, so the wrapper
      # exits 1 before running the finalizer, and the fallback's `[ -e "" ]` is
      # false, so the finalizer runs exactly once, through the fallback.
      FINALIZE_STARTED=""
    fi
  fi
  # FINONCE1120: systemd-run --scope returns the command's exit code. A
  # rolled-back/failed finalizer used to run twice, and the second run wrote
  # a false success. The marker limits the fallback to the case where
  # systemd-run did not start the finalizer. If writing the marker fails, the
  # wrapper exits before running the finalizer so the fallback runs it once.
  XDG_RUNTIME_DIR="$XDG_RUN" setsid systemd-run --user --scope --collect --quiet \
    bash -c ': > "$1" || exit 1; shift; exec "$@"' finalize-start "$FINALIZE_STARTED" bash "$FINALIZE_SCRIPT" "${FINALIZE_ARGS[@]}" \
    < /dev/null >> "$FINALIZE_LOG" 2>&1 \
    || { [ -e "$FINALIZE_STARTED" ] || setsid bash "$FINALIZE_SCRIPT" "${FINALIZE_ARGS[@]}" < /dev/null >> "$FINALIZE_LOG" 2>&1; } &
elif command -v setsid >/dev/null 2>&1; then
  # macOS/launchd or no user-systemd: no cgroup self-kill. Detach in the
  # background so a parent signal during restart cannot abort the health/
  # rollback sequence and update.sh returns promptly.
  setsid bash "$FINALIZE_SCRIPT" "${FINALIZE_ARGS[@]}" < /dev/null >> "$FINALIZE_LOG" 2>&1 &
elif command -v python3 >/dev/null 2>&1; then
  # FINDETACHMAC1113: macOS has no setsid(1) (measured), and a plain `&` job
  # stays in the CALLER's process group (measured: same PGID as the launching
  # shell). Measured 2026-11-10 12:28 on a Mac install: update.sh ran as a
  # background Bash task of the main agent's own Claude Code session; stop.sh's
  # `tmux kill-session` ended that session, a TERM reached the finalizer's group
  # right after stop.sh returned (start.sh never printed its header), and the
  # finalizer was gone after stage=health with no verdict and no rollback: the
  # services stayed down for ~33 minutes until a manual start.sh.
  # setsid(2) through python3 after a double fork: the finalizer leads its own
  # session and process group and is re-parented to launchd, so neither a group
  # kill nor a process-tree kill aimed at the caller can reach it. The parent
  # exits 0 right after the first fork, so the fallback below runs only when
  # python3 could not fork at all (no double launch).
  if ! python3 -I -c 'import os, sys
if os.fork():
    sys.exit(0)
os.setsid()
if os.fork():
    os._exit(0)
os.execvp(sys.argv[1], sys.argv[1:])' bash "$FINALIZE_SCRIPT" "${FINALIZE_ARGS[@]}" < /dev/null >> "$FINALIZE_LOG" 2>&1; then
    bash "$FINALIZE_SCRIPT" "${FINALIZE_ARGS[@]}" < /dev/null >> "$FINALIZE_LOG" 2>&1 &
  fi
else
  bash "$FINALIZE_SCRIPT" "${FINALIZE_ARGS[@]}" < /dev/null >> "$FINALIZE_LOG" 2>&1 &
fi

# ENVRELAXGATE1104 step 2: a .env line that would LOOSEN a security key no longer counts (the .env may only tighten
# one; loosening is the Settings page's, behind the owner login). Name each such key here, the name only, so a
# hand-written line does not fall back to the default in silence. A warning, never a failure.
_env_check_cli="$INSTALL_DIR/dist/settings-env-check-cli.js"
if [ -f "$_env_check_cli" ] && command -v node >/dev/null 2>&1; then
  _ignored_env_keys="$(node "$_env_check_cli" 2>/dev/null || true)"
  for _ik in $_ignored_env_keys; do
    if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
      echo -e "  ${ORANGE:-}⚠${NC:-} The .env line for ${_ik} is IGNORED: it would loosen a security control. Set it on the Settings page instead."
    else
      echo -e "  ${ORANGE:-}⚠${NC:-} A .env ${_ik} sora NEM hat: egy biztonsági kapcsolót lazítana. A Beállítások oldalon állítható."
    fi
  done
fi

# BRIDGESSHDSTREAMLOCAL1207: an install made before the installer's sshd step may still let this user open a
# unix-socket listener through sshd. Closing it needs root, which this update does not have: one line names the root
# command (the official copy of this version, fetched into a root-owned temp dir, never this checkout). On macOS the
# command clears the environment first: sudo there keeps the caller's PATH, which the user can write. Printed only
# while the answer is open or cannot be proven (silent when this user's drop-in from the step is in place unchanged:
# placed); a hint, never a failure.
_sl_cli="$INSTALL_DIR/dist/sshd-streamlocal-status-cli.js"
if [ -f "$_sl_cli" ] && command -v node >/dev/null 2>&1; then
  _sl_state="$(node "$_sl_cli" 2>/dev/null || true)"
  _sl_user="$(id -un)"
  _sl_ref="$(git -C "$INSTALL_DIR" rev-parse HEAD 2>/dev/null || echo main)"
  _sl_cmd="sudo bash -c 'd=\$(mktemp -d) && curl -fsSL https://raw.githubusercontent.com/Szotasz/marveen/${_sl_ref}/scripts/sshd-streamlocal-lock.sh -o \"\$d/sshd-streamlocal-lock.sh\" && bash \"\$d/sshd-streamlocal-lock.sh\" --user ${_sl_user}'"
  if [ "$(uname -s)" = Darwin ]; then
    _sl_cmd="sudo /usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin /bin/bash${_sl_cmd#sudo bash}"
  fi
  case "$_sl_state" in
    open)
      if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
        echo -e "  ${ORANGE:-}⚠${NC:-} Security: sshd still lets the user ${_sl_user} open a unix-socket forward. Run once as an administrator:"
      else
        echo -e "  ${ORANGE:-}⚠${NC:-} Biztonság: az sshd még engedi, hogy ${_sl_user} unix-socket továbbítást nyisson. Egy rendszergazda futtassa egyszer:"
      fi
      echo "    $_sl_cmd" ;;
    unknown)
      if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
        echo -e "  ${DIM:-}The sshd unix-socket setting for ${_sl_user} cannot be checked without root. If a Bridge is paired with this machine, run once as an administrator:${NC:-}"
      else
        echo -e "  ${DIM:-}Az sshd unix-socket beállítása (${_sl_user}) rendszergazdai jog nélkül nem ellenőrizhető. Ha ehhez a géphez Bridge van párosítva, egy rendszergazda futtassa egyszer:${NC:-}"
      fi
      echo "    $_sl_cmd" ;;
  esac
  unset _sl_state _sl_user _sl_ref _sl_cmd
fi
unset _sl_cli

echo ""
if [[ "${MARVEEN_LANG:-hu}" == "en" ]]; then
  echo -e "${GREEN}✓ Update applied (${OLD_VERSION} -> ${NEW_VERSION}); restarting and health-checking...${NC}"
else
  echo -e "${GREEN}✓ Frissites alkalmazva (${OLD_VERSION} -> ${NEW_VERSION}); ujrainditas es health-check folyamatban...${NC}"
fi
echo ""
