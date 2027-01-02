#!/usr/bin/env bash
# Marveen backup.
#
# The archive has two top-level groups so a restore is unambiguous about
# where each file belongs (see docs/MIGRATION.md):
#
#   repo/   -> extract under the project root (this repo)
#     store/**                 (DB WAL-checkpointed first; minus models,
#                               virtualenvs, browser profile and logs)
#     .env                     (project root secrets)
#     scheduled-tasks.json     (legacy, if present)
#     assets/meetings/**       (meeting transcripts/memos)
#     agents/*/CLAUDE.md, SOUL.md, .mcp.json
#     agents/*/PACKAGE.md, LOCAL.md, .package/manifest.json  (an agent package's layers and record)
#     agents/*/.claude/channels/{telegram,slack,discord}/.env, access.json
#     agents/*/agent-config.json, .claude/settings.local.json, .claude/skills/
#       (token and key files in skills only with MARVEEN_BACKUP_AGENT_SECRETS=1),
#       .claude-config/projects/*/memory/   (if present)
#     agents/*/secrets/        (only with MARVEEN_BACKUP_AGENT_SECRETS=1; off by default)
#     .channels-config/projects/*/memory/   (main agent file memory, if present)
#
#   home/   -> extract under $HOME
#     .claude/skills/**            (the self-built skill library)
#     .claude/scheduled-tasks/**   (file-based scheduled tasks: SKILL.md + config)
#     .config/systemd/user/<SERVICE_ID>-*  (this fleet's systemd --user units, drop-ins and
#                                  enable links, Linux; other applications' units are not taken)
#     .claude/channels/*/.env      (MAIN orchestrator channel token)
#     .claude/channels/*/access.json, invites.json, approved/**  (pairing state)
#     Library/LaunchAgents/com.<MAIN_AGENT_ID>.*.plist (launchd jobs)
#
# Output: backups/claudeclaw-YYYYmmdd-HHMMSS.tar.gz
# Retention: keeps the most recent 14 archives, prunes the rest.
#
# Restore (preserve modes so the 0600 token files stay private):
#   tar -xpzf <archive> -C /tmp/restore        # inspect first
#   then copy repo/* into the project root and home/* into $HOME.
# Full runbook: docs/MIGRATION.md.

set -euo pipefail

# The archive carries live secrets (store/.claude-oauth-token, .dashboard-token,
# the vault master key next to vault.json, every channel .env). It must be
# born 0600 -- not chmod-ed afterwards, because a crash between tar and chmod
# would leave a world-readable copy (BACKUPTITOK915: measured 0644 on the
# owner host under the default umask 022). umask 077 covers the archive, the
# backups/ dir, the staging dir and every temp file this script creates.
umask 077

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Literal membership test for the archive verification below (card a8a92d55).
# shellcheck source=lib/archive-list-has.sh
. "${REPO_ROOT}/scripts/lib/archive-list-has.sh"
# Overridable so a test can build a throwaway archive without touching the
# real backup directory (and its retention sweep).
BACKUP_DIR="${BACKUP_DIR:-${REPO_ROOT}/backups}"
STAMP="$(date +%Y%m%d-%H%M%S)"
ARCHIVE="${BACKUP_DIR}/claudeclaw-${STAMP}.tar.gz"
# Retention count; BACKUP_KEEP overrides it (a nightly cron on a small disk keeps fewer).
KEEP="${BACKUP_KEEP:-14}"
# At most 4 digits: a 20-digit value wraps $((KEEP + 1)) in bash and tail would then list every archive for deletion.
[[ "${KEEP}" =~ ^[1-9][0-9]{0,3}$ ]] || { echo "backup: BACKUP_KEEP must be a positive integer up to 9999, got '${KEEP}'" >&2; exit 2; }

mkdir -p "${BACKUP_DIR}"
cd "${REPO_ROOT}"

# RELAYBACKUPS0102: a backup folder outside the install's own backups/ goes into store/backup-dirs.txt (its real path,
# one per line), and a closed Codex agent gets it hidden at its next start (relayBackupPlaces in src/web/agent-engine.ts).
# Lines are only ever added here. Never fails the backup: what cannot be recorded is said.
backup_real_file() {  # backup_real_file <file>  -- the path behind a chain of links
  local file="$1" target _
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    [[ -L "${file}" ]] || break
    target="$(readlink "${file}")" || break
    case "${target}" in /*) file="${target}" ;; *) file="$(dirname "${file}")/${target}" ;; esac
  done
  printf '%s\n' "${file}"
}
backup_dir_too_wide() {  # backup_dir_too_wide <dir>  -- <dir> is or holds something an agent needs (the same folder, not the same text)
  local dir="$1" place cmd
  local places=("${REPO_ROOT}" "${HOME:-/}" "${TMPDIR:-/tmp}" /usr /usr/local /bin /sbin /lib /lib64 /etc /dev /proc /run /opt /var /var/tmp /tmp /private /System /Library)
  for cmd in node codex; do
    place="$(command -v "${cmd}" 2>/dev/null)" || continue
    places+=("${place}" "$(backup_real_file "${place}")")
  done
  for place in "${places[@]}"; do
    while [[ "${place}" == /* ]]; do
      [[ "${place}" -ef "${dir}" ]] && return 0
      [[ "${place}" == / ]] && break
      place="$(dirname "${place}")"
    done
  done
  return 1
}
record_backup_dir() {  # record_backup_dir <dir>
  local real list="store/backup-dirs.txt" lead="" next="a closed Codex agent that is running now has to be restarted to have it hidden."
  # The dot keeps a newline at the end of the name.
  real="$(CDPATH='' cd -- "$1" 2>/dev/null && pwd -P && printf .)" || real=""
  real="${real%$'\n'.}"
  [[ -n "${real}" && ! -L backups && "${real}" -ef backups ]] && return 0
  if [[ -n "${real}" ]] && backup_dir_too_wide "${real}"; then
    echo "backup: WARNING -- ${real} is or holds a folder the agents need, so closed Codex agents can read the backups in it. Give the backups a folder of their own." >&2
    next="it is not hidden while it holds them."
  fi
  # A name with one of these characters cannot be written in the Codex config (* ? [ ] make a pattern of it there) or on one
  # line, so it is not recorded.
  case "${real}" in ''|*[][:cntrl:]\"\\*?[]*) ;; *)
    [[ -f "${list}" ]] && LC_ALL=C grep -qxF -- "${real}" "${list}" 2>/dev/null && return 0
    # A last line without its newline would run into the new one.
    [[ -s "${list}" && -n "$(tail -c 1 "${list}" 2>/dev/null)" ]] && lead=$'\n'
    if { printf '%s%s\n' "${lead}" "${real}" >> "${list}" && chmod 600 "${list}"; } 2>/dev/null; then
      echo "backup: ${real} is recorded in ${list}; ${next}" >&2
      return 0
    fi ;;
  esac
  echo "backup: WARNING -- the backup folder '$1' could not be recorded in ${list}, so closed Codex agents can read the backups in it. Its path may not hold any of these: \" \\ * ? [ ]" >&2
}
record_backup_dir "${BACKUP_DIR}"
# The second copy's folder (scripts/backup-nightly.sh) too, before anything is copied there.
if [[ -n "${MARVEEN_BACKUP_COPY_DIR:-}" && -d "${MARVEEN_BACKUP_COPY_DIR}" ]]; then record_backup_dir "${MARVEEN_BACKUP_COPY_DIR}"; fi

# Checkpoint WAL into the main DB file so the snapshot is self-contained.
# The sqlite3 CLI first, as before; python3's stdlib is the fallback (a host
# without the CLI skipped the checkpoint and archived a DB whose recent writes
# sat only in the -wal file). With neither, copy the files as-is.
if [[ -f store/claudeclaw.db ]]; then
  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 store/claudeclaw.db 'PRAGMA wal_checkpoint(TRUNCATE);' >/dev/null || true
  elif command -v python3 >/dev/null 2>&1; then
    python3 -I -c 'import sqlite3, sys; sqlite3.connect(sys.argv[1]).execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchall()' store/claudeclaw.db >/dev/null || true
  fi
fi

# --- Build the two path lists (each relative to its own base). -------------
# tar refuses missing entries, which would fail the whole backup on a fresh
# machine (no agents yet) -- so we only list paths that actually exist.
REPOLIST="$(mktemp -t claudeclaw-repo.XXXXXX)"
HOMELIST="$(mktemp -t claudeclaw-home.XXXXXX)"
MANIFEST="$(mktemp -t claudeclaw-manifest.XXXXXX)"
# The staging tree lives next to the archives, NOT in $TMPDIR. macOS runs
# com.apple.bsd.dirhelper daily at 03:35 (StartCalendarInterval) with
# CLEAN_FILES_OLDER_THAN_DAYS=3: it deletes $TMPDIR files whose atime is older
# than three days. `cp -p` below preserves the SOURCE atime, so every file that
# is rarely read (an agent's CLAUDE.md, a channel .env, the dashboard token, a
# small side database) arrives in the stage already "three days old" and can be
# swept between the copy and the tar. The archive is still written, the
# verification below then reports the holes, and the nightly job fails.
# BACKUP_DIR is not a sweep target, and the EXIT trap still removes the stage.
STAGE="$(mktemp -d "${BACKUP_DIR}/.stage.XXXXXX")"
BUNDLE=""
trap 'rm -f "${REPOLIST}" "${HOMELIST}" "${MANIFEST}"; [[ -n "${BUNDLE}" ]] && rm -f "${BUNDLE}"; rm -rf "${STAGE}"' EXIT

# add_if <listfile> <base> <relpath>  -- append relpath when <base>/<relpath> exists.
add_if() {
  local list="$1" base="$2" rel="$3"
  if [[ -e "${base}/${rel}" ]]; then echo "${rel}" >> "${list}"; fi
}

# repo/ group (relative to REPO_ROOT)
# store/ -- everything EXCEPT the bulky, regenerable and transient parts.
# Until 2026-09-04 this was a five-name whitelist (the DB, its -shm/-wal, the
# dashboard token, config-overrides.json) and every OTHER file in store/ sat
# outside the archive without ever saying so: the credential vault, the
# verified-recipients ledger that gates every outgoing letter, the egress
# allowlist, the autonomy levels, the per-service API tokens, and hand-made
# data that exists nowhere else (the mail-partner categorisation, the SEO
# baselines, the webshop change log). A whitelist is silent about every file
# added after it was written, so the rule is inverted here: take store/ and
# name only what must stay OUT.
#   whisper, health, cowork, venv-*, dhl-chrome-profile, fedex-labels,
#   fedex-vam, archery-basis  -- models, exports, virtualenvs, a browser
#     profile and generated PDFs: 3.2 GB, all re-downloadable or reproducible
#   *.log, *.out, *.pid       -- runtime noise, worthless in a restore
# What remains is ~4 MB next to the DB, so the archive stays small.
#   backups                   -- store/backups holds OTHER machines' tarballs (two 2026-07-13
#     hermes dumps, 701 MB): a backup inside the backup, and not this host's state
#   darwin-relay              -- relay.log (87 MB): a log, not state; nothing restores from it
#   scheduled-runs            -- SCHEDPROMPTREF917 fire-time snapshots, ~100 files/day,
#     7-day retention on disk already (scheduled-run-snapshot.ts); regenerated on every
#     large-task fire, so a restore losing yesterday's costs nothing
#   (measured 2026-09-16: these two were 788 MB of a 948 MB archive; excluding them
#    leaves ~150 MB. STORE_SKIP does not delete anything -- the files stay on disk.)
#   agent-package-credential.json -- the agent package device token (MIOAGENTINSTALL1114, plan 6.4): one per
#     machine, never carried; after a restore the owner connects again
#   agent-package-installing, agent-package-leftovers, agent-package-hidden.json -- the package installer's
#     install markers, set-aside folders and derived hidden list (plan 4.2, 7.2): state of an install in
#     progress on THIS machine; a restored marker would hide a restored agent
#   bash-sandbox -- the per-agent Bash sandbox settings (BASHSANDBOX1022): the dashboard and the watchdog rewrite
#     them from the owner's settings on every start, so a restore loses nothing; the folder is read-only (0555),
#     and a staged copy of it kept the 0555, so the stage cleanup's rm -rf failed and the run exited 1
# Taken on purpose: backup-dirs.txt (record_backup_dir), so after a restore the backup folders are hidden from closed
# Codex agents before the first backup runs. A line from another machine only hides more.
STORE_SKIP=" whisper health cowork venv-garmin venv-pdf dhl-chrome-profile fedex-labels fedex-vam archery-basis backups darwin-relay scheduled-runs agent-package-credential.json agent-package-installing agent-package-leftovers agent-package-hidden.json bash-sandbox .inbound-sig-key "
if [[ -d store ]]; then
  while IFS= read -r _entry; do
    _name="$(basename "${_entry}")"
    case "${STORE_SKIP}" in *" ${_name} "*) continue ;; esac
    case "${_name}" in *.log|*.out|*.pid) continue ;; esac
    # The temp file of an atomic write (<state>.tmp, <state>.tmp.<pid>,
    # <state>.tmp-<pid>-<ts>): its writer renames it over the real file a few
    # milliseconds after creating it, so it can be listed here and gone by the
    # time stage_group copies it. cp then fails and the manifest names a path
    # the archive cannot hold: a healthy backup exits 6 and raises the alert.
    # A half-written temp file is worthless in a restore anyway.
    case "${_name}" in *.tmp|*.tmp.*|*.tmp-*) continue ;; esac
    echo "store/${_name}" >> "${REPOLIST}"
  done < <(find store -mindepth 1 -maxdepth 1)
fi
add_if "${REPOLIST}" "${REPO_ROOT}" .env
add_if "${REPOLIST}" "${REPO_ROOT}" scheduled-tasks.json
add_if "${REPOLIST}" "${REPO_ROOT}" assets/meetings
# Per-agent identity + channel secrets (glob; missing dir is not an error).
if [[ -d agents ]]; then
  # Agent skill folders are pruned here: they are taken further down, with the
  # credential-file filter, and must not come back in through the '.env' match.
  find agents -path 'agents/*/.claude/skills' -prune -o -type f \
    \( -name 'CLAUDE.md' -o -name 'SOUL.md' -o -name '.mcp.json' \
       -o -name 'access.json' -o -name '.env' \) \
    -print >> "${REPOLIST}"
  # Per-agent state that lives outside the five names above. Without it a
  # restore brings an agent back with its persona but not its model, its
  # permission rules, its own skills or the credentials it works with:
  #   agent-config.json            model, display name, team, permission profile
  #   .claude/settings.local.json  per-agent permission and deny rules
  #   .claude/skills/              agent-private skills (not under ~/.claude);
  #                                .env, keys, credentials and token files in
  #                                them only with MARVEEN_BACKUP_AGENT_SECRETS=1
  #   secrets/                     per-agent credentials kept out of the channel
  #                                dirs (SSH keys, CLI logins, mailbox config).
  #                                OPT-IN: only when MARVEEN_BACKUP_AGENT_SECRETS=1
  #                                (see docs/MIGRATION.md)
  #   .claude-config/projects/*/memory
  #                                file memory of an agent with its own
  #                                CLAUDE_CONFIG_DIR; only memory/, not the
  #                                transcripts next to it
  # A missing path is not an error: find prints nothing.
  find agents -mindepth 2 -maxdepth 2 -type f -name 'agent-config.json' -print >> "${REPOLIST}"
  # MIOAGENTINSTALL1114 (plan 4.2, M23): a package agent's CLAUDE.md is only the shell that imports these two
  # layers; restored without them it would point at missing files. LOCAL.md is the owner's own data, and the
  # record says which package and version stand there.
  find agents -mindepth 2 -maxdepth 2 -type f \( -name 'PACKAGE.md' -o -name 'LOCAL.md' \) -print >> "${REPOLIST}"
  find agents -mindepth 3 -maxdepth 3 -type f -path 'agents/*/.package/manifest.json' -print >> "${REPOLIST}"
  find agents -mindepth 3 -maxdepth 3 -type f -path 'agents/*/.claude/settings.local.json' -print >> "${REPOLIST}"
  # Skills are taken file by file: a skill folder can also hold credential
  # files, and those follow the same opt-in switch as secrets/ below.
  if [[ "${MARVEEN_BACKUP_AGENT_SECRETS:-}" == "1" ]]; then
    find agents -mindepth 4 -path 'agents/*/.claude/skills/*' \( -type f -o -type l \) -print >> "${REPOLIST}"
    find agents -mindepth 2 -maxdepth 2 -type d -name 'secrets' -print >> "${REPOLIST}"
  else
    find agents -mindepth 4 -path 'agents/*/.claude/skills/*' \( -type f -o -type l \) \
      ! \( -name '.env' -o -name '.env.*' -o -name '*.env' -o -name '*.key' -o -name '*.pem' \
           -o -name '*.p12' -o -name '*.pfx' -o -name 'id_rsa*' -o -name 'id_ed25519*' \
           -o -iname 'credentials*' -o -iname '*token*' -o -iname '*secret*' \
           -o -iname '.netrc' -o -iname '.npmrc' \) -print >> "${REPOLIST}"
  fi
  find agents -mindepth 5 -maxdepth 5 -type d -path 'agents/*/.claude-config/projects/*/memory' -print >> "${REPOLIST}"
fi
# The MAIN agent's file memory when it runs with an isolated config home
# (<repo>/.channels-config): it lives here, not under ~/.claude/projects.
if [[ -d .channels-config/projects ]]; then
  find .channels-config/projects -mindepth 2 -maxdepth 2 -type d -name memory -print >> "${REPOLIST}"
fi

# home/ group (relative to $HOME)
add_if "${HOMELIST}" "${HOME}" .claude/skills
add_if "${HOMELIST}" "${HOME}" .claude/scheduled-tasks
# The file-based auto-memory. Until 2026-09-04 this was NOT in the archive, and
# a restore test that day proved what that costs: 490 markdown memories for the
# main agent alone, none of them in the tarball. The SQLite copy is not a
# substitute -- it holds the prose, not the frontmatter, the type or the
# [[links]] between memories. Only the memory/ directories are taken, not the
# whole projects/ tree, which is full of transcripts and tool-result dumps.
if [[ -d "${HOME}/.claude/projects" ]]; then
  ( cd "${HOME}" && find .claude/projects -maxdepth 2 -type d -name memory -print ) >> "${HOMELIST}"
fi
# MAIN orchestrator channel tokens + pairing state, per provider. bot.pid and
# inbox/ are runtime/transient and intentionally excluded. Since #915 the
# main state dir is install-scoped (<repo>/.claude/channels/<provider>); the
# HOME base only still holds it on an unmigrated install -- take both, each
# from its own list so restore puts them back where they came from.
if [[ -d "${HOME}/.claude/channels" ]]; then
  ( cd "${HOME}" && find .claude/channels -maxdepth 2 \
      \( -name '.env' -o -name 'access.json' -o -name 'invites.json' \) \
      -print ) >> "${HOMELIST}"
  ( cd "${HOME}" && find .claude/channels -maxdepth 2 -type d -name 'approved' -print ) >> "${HOMELIST}"
fi
if [[ -d "${REPO_ROOT}/.claude/channels" ]]; then
  ( cd "${REPO_ROOT}" && find .claude/channels -maxdepth 2 \
      \( -name '.env' -o -name 'access.json' -o -name 'invites.json' \) \
      -print ) >> "${REPOLIST}"
  ( cd "${REPO_ROOT}" && find .claude/channels -maxdepth 2 -type d -name 'approved' -print ) >> "${REPOLIST}"
fi
# launchd jobs for this fleet. The job labels are com.<MAIN_AGENT_ID>.<service>
# (see src/web/main-agent.ts), so resolve MAIN_AGENT_ID the way the app does
# (src/env.ts: read from .env, default "marveen" when unset) instead of
# hardcoding one deployment's prefix. Parsing mirrors env.ts: last definition
# wins, surrounding matching quotes stripped.
MAIN_AGENT_ID="marveen"
if [[ -f "${REPO_ROOT}/.env" ]]; then
  # `|| true`: with `set -o pipefail`, a no-match grep would otherwise fail the
  # whole substitution (and, under `set -e`, abort the backup) on any install
  # that leaves MAIN_AGENT_ID unset and relies on the "marveen" default.
  _mid="$(grep -E '^[[:space:]]*MAIN_AGENT_ID[[:space:]]*=' "${REPO_ROOT}/.env" | tail -1 \
    | sed -E 's/^[^=]*=[[:space:]]*//; s/[[:space:]]*$//; s/^"(.*)"$/\1/; s/^'\''(.*)'\''$/\1/' || true)"
  [[ -n "${_mid}" ]] && MAIN_AGENT_ID="${_mid}"
fi
if [[ -d "${HOME}/Library/LaunchAgents" ]]; then
  ( cd "${HOME}" && find Library/LaunchAgents -maxdepth 1 -name "com.${MAIN_AGENT_ID}.*.plist" -print ) >> "${HOMELIST}"
fi
# systemd --user units (Linux): the Linux counterpart of the LaunchAgents
# above. Only this fleet's own units are taken, never other applications'
# units (their Environment= lines can carry secrets). The installer names
# them <SERVICE_ID>-*, and SERVICE_ID equals MAIN_AGENT_ID unless .env sets
# it apart, so resolve it the same way: last definition wins, quotes stripped.
SERVICE_ID="${MAIN_AGENT_ID}"
if [[ -f "${REPO_ROOT}/.env" ]]; then
  _sid="$(grep -E '^[[:space:]]*SERVICE_ID[[:space:]]*=' "${REPO_ROOT}/.env" | tail -1 \
    | sed -E 's/^[^=]*=[[:space:]]*//; s/[[:space:]]*$//; s/^"(.*)"$/\1/; s/^'\''(.*)'\''$/\1/' || true)"
  [[ -n "${_sid}" ]] && SERVICE_ID="${_sid}"
fi
if [[ -d "${HOME}/.config/systemd/user" ]]; then
  # Unit files, their drop-in directories (<unit>.d), and the enable symlinks
  # (<target>.wants/<unit>) that say which of them are switched on.
  ( cd "${HOME}" && find .config/systemd/user -maxdepth 1 \( -type f -o -type l -o -type d \) \
      \( -name "${SERVICE_ID}-*.service" -o -name "${SERVICE_ID}-*.timer" \
         -o -name "${SERVICE_ID}-*.service.d" -o -name "${SERVICE_ID}-*.timer.d" \) -print ) >> "${HOMELIST}"
  ( cd "${HOME}" && find .config/systemd/user -mindepth 2 -maxdepth 2 -path '*.wants/*' \
      \( -name "${SERVICE_ID}-*.service" -o -name "${SERVICE_ID}-*.timer" \) -print ) >> "${HOMELIST}"
fi

# --- Local commits that live on no remote. ---------------------------------
# This archive deliberately carries unversioned state, not the source: the
# source is supposed to live on a git remote. On 2026-09-04 that assumption
# broke -- nine days of work sat committed locally and pushed nowhere, so the
# only copy was this disk, and the tarball did not hold it either. A bundle of
# every local branch that origin does not already have closes the gap for a few
# hundred KB (the full history is 26 MB, but the shared part is recoverable by
# cloning origin). Restore, after cloning origin:
#   git fetch <restored>/repo/local-commits.bundle 'refs/heads/*:refs/heads/*' 'refs/tags/*:refs/tags/*'
#
# Tags as well as branches: a rollback point is often a tag cut before a rebase
# or a reset, and a commit that ONLY a tag points at is reached by neither
# --branches nor origin's tracking refs. With a branch-only selection such a tag
# lives on this disk and in no backup, and nothing says so.
#
# But only the tags whose commit origin does not have. `--not --remotes=origin`
# excludes commits, not tag objects: a plain --tags would carry every annotated
# release tag a clone comes with, and the bundle would never be absent. A tag
# on a commit origin has is left out -- the commit comes back with the clone,
# the tag name does not.
if command -v git >/dev/null 2>&1 && [[ -d "${REPO_ROOT}/.git" ]]; then
  BUNDLE="$(mktemp -t claudeclaw-bundle.XXXXXX)"
  LOCAL_TAGS=()
  OFF_ORIGIN="$(git -C "${REPO_ROOT}" rev-list --tags --not --remotes=origin 2>/dev/null || true)"
  if [[ -n "${OFF_ORIGIN}" ]]; then
    while read -r tag_ref; do
      tag_commit="$(git -C "${REPO_ROOT}" rev-parse -q --verify "${tag_ref}^{commit}" 2>/dev/null || true)"
      if [[ -n "${tag_commit}" ]] && grep -qxF "${tag_commit}" <<<"${OFF_ORIGIN}"; then
        LOCAL_TAGS+=("${tag_ref}")
      fi
    done < <(git -C "${REPO_ROOT}" for-each-ref --format='%(refname)' refs/tags)
  fi
  # An empty ref set makes `git bundle` refuse with "empty bundle", which is
  # the GOOD case (everything is already pushed), not an error -- so a failure
  # here just drops the file instead of failing the backup.
  # ${arr[@]+...}: an empty array under `set -u` is an error on bash 3.2 (macOS).
  if git -C "${REPO_ROOT}" bundle create "${BUNDLE}" \
       --branches ${LOCAL_TAGS[@]+"${LOCAL_TAGS[@]}"} --not --remotes=origin >/dev/null 2>&1; then
    echo "backup: local-commits.bundle $(wc -c < "${BUNDLE}" | awk '{print $1}') bytes"
  else
    rm -f "${BUNDLE}"; BUNDLE=""
    echo "backup: no local-only commits to bundle"
  fi
fi

if [[ ! -s "${REPOLIST}" && ! -s "${HOMELIST}" ]]; then
  echo "backup: nothing to archive" >&2
  exit 0
fi

# --- Manifest (stored at the archive root for self-description). -----------
{
  echo "Marveen backup ${STAMP}"
  echo "host: $(hostname 2>/dev/null || echo '?')   user: ${USER:-?}   home: ${HOME}"
  echo "repo root: ${REPO_ROOT}"
  echo "Restore: tar -xpzf <archive> -C <tmp>; copy repo/* -> project root, home/* -> \$HOME."
  echo "See docs/MIGRATION.md for the full runbook (TCC, launchd paths, one-bot-one-poller, venv rebuild)."
  echo "--- repo/ ---"; sed 's,^,repo/,' "${REPOLIST}" 2>/dev/null || true
  if [[ -n "${BUNDLE}" ]]; then
    echo "repo/local-commits.bundle   (git bundle: local branches absent from origin, and tags whose commit origin lacks)"
  fi
  echo "--- home/ ---"; sed 's,^,home/,' "${HOMELIST}" 2>/dev/null || true
} > "${MANIFEST}"

# --- Assemble the archive via a staging dir, then one plain tar. -----------
# The repo/ and home/ groups are produced by copying into a staging tree, NOT
# by tar name-substitution: bsdtar's `-s` and GNU tar's `--transform` are
# mutually incompatible (on GNU tar, `-s` is `--same-order` and takes no
# argument), so a substitution-based build is not portable. Staging + a single
# `tar -czf -C "${STAGE}" .` works identically on macOS (bsdtar) and Linux
# (GNU tar). Everything backed up is small (a few MB), so the copy is cheap;
# `cp -pR` preserves modes so the 0600 token files stay private.
cp "${MANIFEST}" "${STAGE}/MANIFEST.txt"

STAGE_FAILS=0
stage_group() {  # stage_group <listfile> <base> <group>
  local list="$1" base="$2" group="$3" rel parent
  [[ -s "${list}" ]] || return 0
  while IFS= read -r rel; do
    [[ -z "${rel}" ]] && continue
    parent="$(dirname "${rel}")"
    mkdir -p "${STAGE}/${group}/${parent}"
    # BACKUPALERT925: one unreadable file (e.g. a root-owned 0600 leftover) used
    # to abort the whole run under `set -e`, so no archive was written at all.
    # Skip it loudly instead; the manifest still names it, so the verification
    # below reports it as MISSING and the run fails with exit 6 and an alert.
    if ! cp -pR "${base}/${rel}" "${STAGE}/${group}/${parent}/"; then
      # A directory entry can be PARTIALLY copied (one unreadable file inside):
      # the manifest names the directory, which did get in, so verification
      # alone would pass. Count every staging failure and fail the run on it.
      STAGE_FAILS=$((STAGE_FAILS + 1))
      echo "backup: WARN could not fully stage ${group}/${rel} -- the run will fail (exit 6)" >&2
    fi
  done < "${list}"
}

stage_group "${REPOLIST}" "${REPO_ROOT}" repo
stage_group "${HOMELIST}" "${HOME}" home

if [[ -n "${BUNDLE}" ]]; then
  mkdir -p "${STAGE}/repo"
  cp -p "${BUNDLE}" "${STAGE}/repo/local-commits.bundle"
  chmod 600 "${STAGE}/repo/local-commits.bundle"
fi

# Archive only the top-level entries that exist (a group dir is absent when
# its list was empty), so tar never errors on a missing entry and the names
# stay clean (no leading "./").
( cd "${STAGE}" && tar -czf "${ARCHIVE}" MANIFEST.txt \
    $( [[ -d repo ]] && echo repo ) $( [[ -d home ]] && echo home ) )
echo "backup: wrote ${ARCHIVE} ($(wc -c < "${ARCHIVE}" | awk '{print $1}') bytes)"

# --- Verify the archive against the manifest. ------------------------------
# The manifest says what the backup INTENDED to carry; until now nothing
# checked what it actually carries. That gap is exactly how 2026-09-04
# happened: the store/ whitelist had been silently dropping files for weeks
# and the restore test was what finally noticed, not the backup itself. A
# backup that cannot say what is inside it is a promise, not a copy.
#
# Two checks, because they fail differently:
#   - every manifest entry has a matching path in the archive (a staging copy
#     that silently did nothing shows up here),
#   - a few load-bearing items are present by name (an archive that is valid,
#     small and useless -- the 09-04 shape -- shows up here even if the
#     manifest itself was built wrong).
ARCHIVE_LIST="$(mktemp -t claudeclaw-verify.XXXXXX)"
trap 'rm -f "${REPOLIST}" "${HOMELIST}" "${MANIFEST}" "${ARCHIVE_LIST}" "${ARCHIVE_LIST}.raw"; [[ -n "${BUNDLE}" ]] && rm -f "${BUNDLE}"; rm -rf "${STAGE}"' EXIT
# The listing is taken under a UTF-8 locale and normalized to NFC (2026-11-22):
# under launchd the locale is C, and bsdtar then prints every non-ASCII byte as
# an octal escape (`e\314\201s`), so no accented path could ever match the raw
# UTF-8 manifest; and even in UTF-8 the macOS listing is NFD while the manifest
# is NFC (see nfc_lines). The raw listing goes to a file first, so a tar failure
# still stops the script under `set -e` instead of vanishing inside a pipe.
LC_ALL=C.UTF-8 tar -tzf "${ARCHIVE}" > "${ARCHIVE_LIST}.raw"
nfc_lines < "${ARCHIVE_LIST}.raw" > "${ARCHIVE_LIST}"
rm -f "${ARCHIVE_LIST}.raw"

missing=0
while IFS= read -r want; do
  # Manifest body lines only: the header block and the group separators are
  # prose, not paths.
  case "${want}" in repo/*|home/*) ;; *) continue ;; esac
  # A directory entry is listed once in the manifest and expands to many paths
  # in the archive, so match on the prefix, and anchor it so "store/x" cannot
  # be satisfied by "store/xyz". LITERALLY (card a8a92d55): as a regex, a route
  # dir like `[id]` never matched itself and failed a complete backup.
  if ! archive_list_has "${ARCHIVE_LIST}" "${want}"; then
    echo "backup: MISSING from the archive: ${want}" >&2
    missing=$((missing + 1))
  fi
done < <(sed -e 's/  *(.*)$//' "${MANIFEST}" | nfc_lines)

# Load-bearing by name. Each one has already been lost or nearly lost once:
# the memory directories and the local-commit bundle on 2026-09-04, the
# credential-carrying store/ files by the whitelist that preceded it.
for marker in "repo/store/claudeclaw.db" "home/.claude/skills" "home/.claude/scheduled-tasks"; do
  archive_list_has "${ARCHIVE_LIST}" "${marker}" || {
    echo "backup: MISSING load-bearing item: ${marker}" >&2
    missing=$((missing + 1))
  }
done
# The file-based memories: only required when this host actually has some, so
# a fresh install does not fail its first backup.
if ( cd "${HOME}" && find .claude/projects -maxdepth 2 -type d -name memory -print -quit 2>/dev/null | grep -q . ); then
  grep -qE "^home/\.claude/projects/.*/memory(/|$)" "${ARCHIVE_LIST}" || {
    echo "backup: MISSING load-bearing item: the file-based memory directories" >&2
    missing=$((missing + 1))
  }
fi

if [[ "${STAGE_FAILS}" -gt 0 ]]; then
  echo "backup: FAILED staging -- ${STAGE_FAILS} entr(y/ies) could not be copied completely (see WARN lines above)." >&2
  missing=$((missing + STAGE_FAILS))
fi

if [[ "${missing}" -gt 0 ]]; then
  echo "backup: FAILED verification -- ${missing} item(s) named in the manifest are not in ${ARCHIVE}." >&2
  echo "backup: the archive is kept for inspection, but do NOT treat it as a good copy." >&2
  # launchd sends this script's output to logs/backup.log, which nobody opens.
  # A loud failure into an unread file is the same silence the verification
  # above exists to break, so the failure also goes onto the agent message
  # queue, where it survives the agent being asleep at 04:30 and gets read on
  # the next turn. Best-effort: a messaging problem must not change the exit
  # code or mask the real failure.
  # To the install's own main agent: MAIN_AGENT_ID as resolved near the top of
  # this script (from .env the way the app reads it: last definition wins,
  # quotes stripped, default "marveen"), never a fixed name -- an id that does
  # not exist on this install makes the alert go nowhere (card a8a92d55). Do not
  # re-read .env here: a second, simpler parse took the FIRST definition, kept
  # the quotes, and without `|| true` aborted the script under pipefail on an
  # install with no MAIN_AGENT_ID line (card a95cada0).
  if [[ -x "${REPO_ROOT}/scripts/agent-msg.sh" ]]; then
    # BACKUPALERT925: the recipient used to be a literal agent name from the
    # author's machine, so on any other fleet the alert went nowhere and the
    # swallowed error hid that too. Address this install's main agent.
    bash "${REPO_ROOT}/scripts/agent-msg.sh" "${MAIN_AGENT_ID}" "${MAIN_AGENT_ID}" \
      "[MENTES] A napi mentes ellenorzese ELBUKOTT ${STAMP}-kor: ${missing} tetel hianyzik az archivumbol (reszletek: logs/backup.log). Az archivum NEM tekintheto jo masolatnak." \
      >/dev/null 2>&1 || echo "backup: WARN could not queue the failure alert for ${MAIN_AGENT_ID}" >&2
  fi
  exit 6
fi
echo "backup: verified $(grep -cE '^(repo|home)/' "${MANIFEST}") manifest entries against the archive"

# The archive contains sensitive tokens (dashboard bearer, channel bot tokens,
# project .env secrets). Do not auto-sync ${BACKUP_DIR} to iCloud, Dropbox,
# Google Drive, or any other cloud-backup folder. Keep it local.
echo "backup: WARNING -- archive contains sensitive tokens; keep ${BACKUP_DIR} out of cloud-sync folders (iCloud / Dropbox / Google Drive)." >&2

# Keep the newest ${KEEP} archives, drop the rest. while-read (not mapfile)
# for macOS bash 3.2 compatibility.
ls -1t "${BACKUP_DIR}"/claudeclaw-*.tar.gz 2>/dev/null | tail -n +$((KEEP + 1)) | while IFS= read -r f; do
  [[ -z "${f}" ]] && continue
  rm -f "${f}"
  echo "backup: pruned $(basename "${f}")"
done
