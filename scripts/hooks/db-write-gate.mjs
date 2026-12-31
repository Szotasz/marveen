#!/usr/bin/env node
// PreToolUse gate: agent writes to the dashboard's SECURITY surface
// (APPROVALDBGATE1030), for EVERY agent, the main agent included.
//
// What it denies:
//   1. An SQL write (INSERT / UPDATE / DELETE / REPLACE / DROP / ALTER / CREATE
//      TRIGGER|INDEX ... ON) on a security table of the dashboard database
//      (SECURITY_TABLES in self-pace-gate.mjs: approvals, approval_events,
//      auth_sessions, colleague_sessions, dashboard_users, device_keys, vault_ssh_keys, support_consents, support_password_state,
//      custom_commands, inbound_sig_log, vault_web_logins), whatever
//      program runs it: sqlite3, python -c, node -e, a heredoc, a pipe. Also
//      PRAGMA writable_schema and any write on sqlite_master / sqlite_schema
//      (and the temp aliases): through them a table is renamed, written under
//      the new name and renamed back without its name ever being spelled.
//   2. A FILE-level write of the database (store/claudeclaw.db and its -wal,
//      -shm, -journal): a redirect onto it, cp/mv/tee/dd/rm/ln/... naming it, an
//      output option of git/sort/curl/wget/base64 that names it (a wrapper such as timeout, nice or env is looked through), a
//      sqlite3 dot-command that replaces or runs files, a native Write/Edit.
//   3. A write of this gate's own wiring and of the autonomy levels, in THIS
//      INSTALL: .claude/settings.json, .claude/settings.local.json,
//      scripts/hooks/, scripts/self-pace-gate.mjs,
//      store/autonomy-config.json, and store/extra-hooks.json with local-hooks/
//      unless the owner switched EXTRA_HOOKS_MAIN_AGENT_WRITE on (then only a
//      sub-agent is denied the pair, MAINEXTRAHOOKS1123; EXTRA_HOOKS_PAIR).
//      "This install" is the root this file sits in
//      (scripts/hooks/ -> ../..), never the cwd: the same Edit in a worktree's
//      own copy passes, and every path is compared after realpath (symlinks and
//      ".." resolved, case folded as a case-insensitive volume reads it). An
//      archive extracted or a patch applied with no target directory writes
//      into the cwd: there the cwd is the target.
//   4. CHANINBOUNDFORGE1125: an agent_messages write that could forge who is
//      speaking: a reserved or unknown sender (the channel coordinator, the voice
//      channel, system, a future owner-voice id), a delivery flag (stop_authorized,
//      urgent, priority, affects_current_work), a rewrite of another sender's row,
//      or a statement the gate cannot read (agentMessagesForgeWrite in
//      self-pace-gate.mjs; reported as an SQL write, reason 'db').
//
// What still passes: SQL reads (SELECT, sqlite3 -readonly), SQL writes on any
// other table (the daily_logs date fix in CLAUDE.md), the ordinary agent_messages
// writes (an agent's own message, a status/result update, its own pending row's
// content), the kanban tool, reads of the protected files (cat/grep/jq/diff,
// git diff/log/show), running a hook script, and MESSAGE TEXT that merely
// quotes such a command: the data argument of curl -d/--data*, git commit -m/-F,
// gh --body/--title, scripts/agent-msg.sh, the kanban tool's --title. Only that
// argument is dropped, never the segment: `curl -d '...'; sqlite3 ... 'UPDATE
// approvals ...'` is still denied on its second segment.
//
// THE LIMIT, stated (Samu 56076, Dani 56081): this is a TEXT-BASED BRAKE, NOT AN
// OS BOUNDARY. It reads the command text; a program that builds the statement or
// the path at run time (a script file written earlier with the Write tool, a
// string assembled from pieces in an interpreter) passes. The owner-approval
// record is trustworthy only once GROMZODONTES1030 (F1-F3) moves the decision
// to the mxd store, which no agent can forge; this gate does not make the
// approvals table that place.
//
// Engine: scheduleSurfaceDeny in scripts/self-pace-gate.mjs (segments, quoting,
// escape/glob variants, message-data residue), run with `surface: 'security'`.

import { spawnSync } from 'node:child_process'
import { accessSync, constants as fsConstants, existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import {
  bothCaseReadings,
  caseTracker,
  commandName,
  cwdAfterSegment,
  namesReadFromPipe,
  namesSetInPassing,
  substituteDefiniteCommand,
  dataResidue,
  definiteAssignments,
  everyReading,
  expandBraces,
  expandHome,
  globMatchesName,
  heredocEndRx,
  heredocReadings,
  heredocTagEnds,
  isReadOnlyFsCommand,
  laterRuns,
  joinOrSpace,
  maskInertLiterals,
  shellCodeStrings,
  shellScriptWord,
  nameForms,
  normalizePathSegments,
  pathKey,
  pipesPastAssignments,
  protectedSplit,
  sameKey,
  scheduleSurfaceDeny,
  scheduleSurfaceVariants,
  shellSegments,
  shellWords,
  splitSegments,
  underKey,
  usesName,
  withoutNameSets,
} from '../self-pace-gate.mjs'
import { claudeInvocations } from './child-claude-channel-guard.mjs'
import { mcpFileTargets } from './mcp-file-targets.mjs'

// The install this gate guards: scripts/hooks/ -> scripts/ -> root.
export const INSTALL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

// CHANSTATEWRITE1104: the trust files and directories of a channel plugin's state dir, per plugin (`*`), under each
// root. A name with a glob character matches one path segment by that glob (inbox-draining-<pid>.jsonl).
// SLACKOUTDM1007: the Slack plugin's delivered-dms.json (the DM channels an allowFrom user wrote from, kept across
// restarts) teaches its outbound gate whose DM a channel is, so a forged row would open a stranger's DM; it is a trust
// file like access.json, and so is the temporary name its atomic write renames from (delivered-dms.json.tmp.<pid>).
const CHANNEL_STATE_FILES = ['access.json', '.env', 'invites.json', 'inbound-evidence.jsonl', 'inbound-evidence.jsonl.1',
  'inbox-pending.jsonl', 'inbox-draining-*.jsonl', 'allowlist.json', 'pending.json', 'audit.jsonl', 'own-threads.json',
  'bot.pid', 'coordinator.pid', 'delivered-dms.json', 'delivered-dms.json.tmp.*']
const CHANNEL_STATE_DIRS = ['progress', 'approved']
function channelStateTargets() {
  const out = []
  for (const [kind, base] of [['home', '.claude/channels'], ['rel', '.claude/channels'], ['rel', 'agents/*/.claude/channels']]) {
    for (const f of CHANNEL_STATE_FILES) out.push({ [kind]: `${base}/*/${f}`, pattern: true })
    for (const d of CHANNEL_STATE_DIRS) out.push({ [kind]: `${base}/*/${d}`, pattern: true, dir: true })
  }
  return out
}

// What a background worker loads at its start, under its home (WORKERCFGDIR1104, Dani 68629/68889): its config dir
// (settings.json, .claude.json, worker-mcp.json, .credentials.json, ...), and, since the home is its cwd and a trusted
// project (.claude.json projects[home].hasTrustDialogAccepted), the project-scope files there too: .claude/ (settings,
// settings.local), .mcp.json (the dashboard writes it only when missing, so a planted server would stay), CLAUDE.md and
// CLAUDE.local.md. scratch/, where the worker writes its answers, stays free, and so does the rest of the home.
// The two CLAUDE*.md names are the first protected names without a leading dot that a caller reaches from its own cwd
// (the worker's cwd IS its home): the words are split on quotes and parentheses (fail closed), so the `*` of a quoted
// `count(*)` is a bare relative glob there, and without `noBareGlob` the worker's own `sqlite3 -readonly db "SELECT
// count(*) ..."` was denied (worker-gates.test.ts). The skip is bound to QUOTING (Dani, #2514 follow-up review): the
// shell never expands a glob inside quotes, so a quoted `*` is a literal whatever the command, while an UNQUOTED bare
// `*` expands to every existing non-dot name whatever the command (read vs write is a weaker proxy: sqlite3 writes too).
// A word of glob characters only skips these two entries when ALL of this holds: the segment's text, with its quoted
// spans removed, has no bare-glob word left (a backslash-escaped `\*` counts as unquoted, an unterminated quote fails
// closed); the whole command names no program that runs text as shell code again (reShellsText: a quoted `tee *`
// handed to `bash -c`, `eval`, an interpreter, `xargs`, `find -exec` or sqlite3's `.shell` is globbed after all, Dani's
// review of 7ae2931af; since INSTRFILES1104 A python only when its code is not data by a closed allowlist, node always,
// see PY_FAMILY); and the word is read from the caller's OWN project dir (another sub-agent's cd into the home
// gets no skip at all). An absolute or ~ glob, a partial one (`C*`), the name itself and an unquoted `tee *` / `> *` /
// `sed -i ... *` all still match. Stated limit: a program name put together at run time is beyond a text brake.
const WORKER_HOME_TARGETS = [{ sub: '.claude-config', dir: true }, { sub: '.claude', dir: true }, { sub: '.mcp.json' },
  { sub: 'CLAUDE.md', noBareGlob: true }, { sub: 'CLAUDE.local.md', noBareGlob: true }]
function workerHomeTargets(homeRel) {
  return WORKER_HOME_TARGETS.map((t) => ({ home: `${homeRel}/${t.sub}`, ...(t.dir ? { dir: true } : {}), ...(t.noBareGlob ? { noBareGlob: true } : {}) }))
}

// INSTRSURFACE1118 (kanban 0d0809bf): the instruction surfaces a session loads at its start. Claude Code reads the
// CLAUDE.md files of its cwd and of every ancestor directory (measured: a sub-agent's context carries the install
// root's CLAUDE.md), the .claude/{rules,skills,commands,agents,output-styles} trees of its project (the main agent's is
// the root; the root's skills reach the sub-agents too, per the scaffold's own text; the other trees from an ancestor
// are not measured, and listed anyway), and the same at user level from its config dir. One write there plants a
// lasting instruction in a session that is not the writer's, past the skill proposal, its quarantine and the
// owner-only skill routes:
//   the install root      -- every sub-agent's cwd is below it (agents/<name>), the main agent's cwd IS it
//   every ancestor of it  -- same reason (rootAncestorInstructionEntries, added per root in installTargets)
//   ~/.claude             -- the spawn links every top-level ~/.claude entry into each agent's isolated config dir
//                            (agent-process.ts), so a new ~/.claude/CLAUDE.md or rules/ reaches the whole fleet at
//                            its next start; skills/ and agents/ are listed above already (PLUGINCODEWRITE1104)
//   another agent's       -- its CLAUDE.md files, its .claude trees and its config dir's own (real) ones
// The caller's OWN agent directory stays free (`notCaller`): that is how an agent learns, writing its own skills,
// rules and CLAUDE.md (Laci, 2026-11-18). The main agent is not on this list. The dashboard's writes (scaffold,
// skill approval) are not tool calls.
// SOULNOLOAD1114 (Dani, #3276): SOUL.md too. Its text is copied into the same directory's CLAUDE.md on every start
// (agent-scaffold.ts ensureSoulSection), so it is an instruction surface like the CLAUDE.md, with the same rule: the
// root's and another agent's are denied, the own one is free.
const INSTRUCTION_SURFACES = [{ sub: 'CLAUDE.md' }, { sub: 'CLAUDE.local.md' }, { sub: '.claude/CLAUDE.md' }, { sub: 'SOUL.md' },
  ...['rules', 'skills', 'commands', 'agents', 'output-styles'].map((d) => ({ sub: `.claude/${d}`, dir: true }))]
const CONFIG_INSTRUCTION_SURFACES = [{ sub: '.claude-config/CLAUDE.md' },
  ...['rules', 'commands', 'output-styles'].map((d) => ({ sub: `.claude-config/${d}`, dir: true }))]
const HOME_INSTRUCTION_SURFACES = [{ sub: '.claude/CLAUDE.md' },
  ...['rules', 'commands', 'output-styles'].map((d) => ({ sub: `.claude/${d}`, dir: true }))]
// The operator's shared rules (#3790, CLAUDEMD_SHARED_RULES): copied into the CLAUDE.md of every agent that has its
// markers, so an instruction surface too, but only the one file in the install root is ever read.
const ROOT_INSTRUCTION_SURFACES = [...INSTRUCTION_SURFACES, { sub: 'SHARED_RULES.md' }]
// A file entry (no leading dot, so a bare `*` matches it) is free for a quoted bare glob (classifyWord)
const withDir = (s) => (s.dir ? { dir: true } : { quotedGlobFree: true })
function instructionSurfaceTargets() {
  return [
    ...ROOT_INSTRUCTION_SURFACES.map((s) => ({ rel: s.sub, ...withDir(s) })),
    ...HOME_INSTRUCTION_SURFACES.map((s) => ({ home: s.sub, ...withDir(s) })),
    ...[...INSTRUCTION_SURFACES, ...CONFIG_INSTRUCTION_SURFACES].map((s) => ({ rel: `agents/*/${s.sub}`, pattern: true, notCaller: true, ...withDir(s) })),
  ]
}
// The same surfaces under every ancestor of the install root that the agents' user can write: at or below $HOME, or
// a directory it may write. `/` and `/home` are not (root-owned), and an entry there only cost false denials: a
// docblock `/**` in a heredoc read as a glob matched /CLAUDE.md (the 2026-11-18 tool-log replay).
export function rootAncestorInstructionEntries(root) {
  const out = []
  const home = resolve(homedir())
  for (let dir = dirname(resolve(root)); ; dir = dirname(dir)) {
    if (dir === home || dir.startsWith(home + '/') || userMayWrite(dir)) {
      for (const s of INSTRUCTION_SURFACES) out.push({ rel: join(dir, s.sub), abs: join(dir, s.sub), ...withDir(s) })
    }
    if (dirname(dir) === dir) break
  }
  return out
}
function userMayWrite(dir) {
  try { accessSync(dir, fsConstants.W_OK); return true } catch { return false }
}
// The caller's own agent directory (<root>/agents/<name>, by its real path), read from its project dir; null for a
// caller outside agents/ (a background worker): every agent directory is then another agent's.
export function callerAgentDirKey(root, projectDir) {
  if (!projectDir) return null
  const agents = pathKey(join(resolve(root), 'agents'))[0]
  const rel = relative(agents, pathKey(resolve(String(projectDir)))[0])
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
  return pathKey(join(agents, rel.split('/')[0]))
}
// A `notCaller` entry never matches inside the caller's own agent directory.
function ownedByCaller(t, key) {
  return !!t.exceptKey && underKey(key, t.exceptKey)
}

// The install-local extra hooks (MAINEXTRAHOOKS1123): store/extra-hooks.json lists them and local-hooks/ holds their
// scripts (the whole directory, as a directory); the dashboard wires them into every sub-agent's settings at its start
// and on every sub-agent spawn, so what is written here runs in every sub-agent's session with no gate in front of it.
//   - A SUB-AGENT writes neither, ever (SUBAGENT_PROTECTED_INSTALL_PATHS). The scripts/self-pace-gate.mjs rule for the
//     same pair stays (it runs for sub-agents only); this list adds the real-path reading.
//   - The MAIN agent writes them only while the owner has switched EXTRA_HOOKS_MAIN_AGENT_WRITE on in
//     store/config-overrides.json (fleet review of #3064, condition (a): an opt-in per install, default off). Off, the
//     pair is on the main agent's list as well and the operator writes it by hand. The switch file itself is on the
//     common list above, so no agent flips it; the dashboard writes it through its owner-gated settings route.
//   - While the switch is on, the dashboard loads only gate-shaped extras from the file (PreToolUse, PostToolUse, no
//     "scope": "main"; condition (b), extra-hook-entries.ts) and tells the owner every change of the file or of a
//     local-hooks/ file (condition (c), agent-scaffold.ts, store/.extra-hooks-digest.json on the common list). An
//     Elicitation extra is operator-only: it loads only with the switch off, from the file the operator wrote.
// What no extra can do, by construction (extra-hook-entries.ts): replace, remove or reorder a built-in gate, or point
// outside local-hooks/.
export const EXTRA_HOOKS_PAIR = [
  { rel: 'store/extra-hooks.json' },
  { rel: 'local-hooks', dir: true },
]
// The pair as the MAIN agent's list carries it while the switch is off. local-hooks/ is the first entry of that list a
// bare `*` reaches from the main agent's cwd (the install root; every other one has a leading dot or a parent), so a
// QUOTED `*` that no program re-shells, the literal name (`sqlite3 -readonly <db> "SELECT count(*) ..."`), is free
// for it (quotedGlobFree, the INSTRSURFACE1118 rule for CLAUDE.md); an unquoted `cp x *` there still matches. The
// sub-agent list keeps the strict entry.
const MAIN_EXTRA_HOOKS_ENTRIES = EXTRA_HOOKS_PAIR.map((t) => (t.dir ? { ...t, quotedGlobFree: true } : t))

// The owner's switch (fail-closed): ON only when store/config-overrides.json parses as an object whose
// EXTRA_HOOKS_MAIN_AGENT_WRITE is the STRING "on" (trimmed, any case), the one value the Settings route stores for it.
// A missing, unreadable or unparsable file, a missing key, "off", a boolean, "1", "yes": all OFF. Only the overrides
// file counts, never .env: the key is overrides-only (a .env line may only tighten, and there is nothing tighter than
// off). Read per call, memoised on the file's mtime and size.
export const EXTRA_HOOKS_SWITCH = 'EXTRA_HOOKS_MAIN_AGENT_WRITE'
const switchMemo = new Map()
export function mainExtraHooksWriteOn(root = INSTALL_ROOT) {
  const p = join(resolve(root), 'store', 'config-overrides.json')
  let sig
  try { const st = statSync(p); sig = `${st.mtimeMs}:${st.size}:${st.ino}` } catch { return false }
  if (switchMemo.has(p) && switchMemo.get(p).sig === sig) return switchMemo.get(p).on
  let on = false
  try {
    const ov = JSON.parse(readFileSync(p, 'utf-8'))
    on = !!ov && typeof ov === 'object' && !Array.isArray(ov) && typeof ov[EXTRA_HOOKS_SWITCH] === 'string'
      && ov[EXTRA_HOOKS_SWITCH].trim().toLowerCase() === 'on'
  } catch { on = false }
  switchMemo.set(p, { sig, on })
  return on
}

// The install's own gate wiring and autonomy levels (Dani 56081 point 5, Samu 56090).
export const PROTECTED_INSTALL_PATHS = [
  { rel: '.claude/settings.json' },
  { rel: '.claude/settings.local.json' },
  { rel: 'scripts/hooks', dir: true },
  { rel: 'scripts/self-pace-gate.mjs' },
  // store/extra-hooks.json and local-hooks/ are EXTRA_HOOKS_PAIR below (MAINEXTRAHOOKS1123): on the sub-agent list
  // always, and on the main agent's list unless the owner's EXTRA_HOOKS_MAIN_AGENT_WRITE switch is on.
  { rel: 'store/autonomy-config.json' },
  // The sub-agents' sender-role gates (GROMZOGATECONF1030 (c), Samu 59516): only the dashboard writes them, so no
  // agent can widen its own gate for its next restart.
  { rel: 'store/agent-sender-role-gates.json' },
  // The agents' engine boundary (CODEXCONFHATAR1212): engine, codexSandbox, codexIdentity, codexConfigDir. Only the
  // dashboard writes it (the owner API, imports, the one-time move), so no agent changes another's next start.
  { rel: 'store/agent-engine-boundary.json' },
  // The dashboard's settings overrides (APPROVALSLACK1030, Samu 66026 / 65935): NOTIFY_SLACK_TARGET there names where
  // the owner's approval requests go, SLACK_OWNER_USER_ID whose Slack reaction approves. The sub-agents were already kept out (self-pace-gate, #2153); this covers the main agent.
  // The dashboard writes it through its API, which this gate does not see.
  { rel: 'store/config-overrides.json' },
  // The owner Slack target last announced (Dani 66036): the drift check compares against it.
  { rel: 'store/.owner-slack-target' },
  // The network-target origins recorded at the last boot (NETTARGETENV1104, Dani 68849): the drift check compares
  // against it, so a pre-written or deleted record would hide a target change.
  { rel: 'store/.net-target-hosts.json' },
  // The extras' digest last announced to the owner (MAINEXTRAHOOKS1123 (c)): the sync compares store/extra-hooks.json
  // and local-hooks/ against it and tells the owner on a difference, so a pre-written record would hide a change.
  { rel: 'store/.extra-hooks-digest.json' },
  // The owner-gated agent settings the dashboard keeps in store/ (GATEFILES1110): custom-providers.json holds each
  // provider's baseUrl, where an agent's whole prompt goes (owner-only on the API, APIAGENTWRITE1104), and
  // context-guard.json the context-guard values (raising one is an owner session on the API, OWNERGATE3-1104). Only the
  // dashboard writes them, through those routes; no skill, script or hook writes them with a tool call.
  { rel: 'store/custom-providers.json' },
  { rel: 'store/context-guard.json' },
  // The dashboard login's TOTP second factor (DOCKERHTTPS1119, Dani 81107 B2): the secrets, the last accepted step and
  // the backup-code hashes. Only the dashboard writes it (its owner-gated enable/disable and the login), and the
  // break-glass CLI on the machine; deleting it no longer turns the factor off (dashboard_users.totp_enabled, a
  // security table, keeps it on and the login fails closed), but a write could swap a secret or reset the replay step.
  { rel: 'store/.dashboard-totp.json' },
  // The key the dashboard signs agent_messages rows with (HMACINBOUND1125, Dani #3117 review 1). Only the dashboard
  // creates it, at boot (not a tool call); a written key would make the dashboard sign and verify with a key someone
  // else knows after its next start. A read by a sub-agent is the self-pace gate's (inboundSigKeyBashSegmentAllowed).
  { rel: 'store/.inbound-sig-key' },
  // SLACKVAULTREAD1204: the rotated Slack config token pair, kept only between a rotation and its vault write (the
  // dashboard's /api/slack/app-scopes writes and removes it). A written one would be stored into the vault as the pair.
  { rel: 'store/.slack-config-rescue.json' },
  // The node the dashboard runs on, recorded at its start for scripts/watchdog.sh (WDSANDBOXNODE1119), which runs it
  // (the Bash sandbox helper, npm start). Only the dashboard's start writes it; an edited path would be run by the
  // watchdog, a deleted one only makes it fall back to the node on its PATH.
  { rel: 'store/.dashboard-node' },
  // The install's platform marker (HOSTINGERROUTER1122): docker/first-boot.sh writes it once from the Hostinger compose
  // file, and the dashboard offers the Hostinger AI Router only when it says "hostinger". A written one would offer a
  // billed router on an install that is not a Hostinger one.
  { rel: 'store/.platform' },
  // The gate launcher's two owner markers (HOOKFAILCLOSED1202, scripts/hooks/gate-run.sh): .gate-run-v2 turns the
  // clean-env / deadline path on for every gate, .gate-crash-failopen lets a FAILED gate's call through in an
  // emergency. An agent that could create the second one, or delete the first, would loosen every gate at once.
  { rel: 'store/.gate-run-v2' },
  { rel: 'store/.gate-crash-failopen' },
  // The python3 the launcher runs python gates with (src/web/gate-launcher.ts): a written one would run instead of them.
  { rel: 'store/.hook-python' },
  // The per-agent launch files the dashboard derives from the owner's switches and every restart path reads
  // (WDSANDBOXMARKER1119): store/bash-sandbox/<id>.settings.json, the --settings file of an agent on
  // BASH_SANDBOX_AGENTS, and store/code-mode/<id>.on, the Code Mode marker. Only the dashboard's start and the
  // watchdog's restart write them (neither is a tool call); a deleted or edited file would change how that agent
  // comes back. The whole directories, as directories.
  { rel: 'store/bash-sandbox', dir: true },
  { rel: 'store/code-mode', dir: true },
  // The scoped board's confinement (PR #2912 review B1, Dani): read on each request, so an agent that writes it
  // (enabled false, or its person's role set to all) un-scopes itself at once. Only the owner edits it.
  { rel: 'store/board-access.json' },
  // The scoped board's colleague logins (PR #2929, same class as #2912 B1): an agent that adds an account with a hash it
  // knows, or bumps a person's role, signs in as that colleague. Only the owner API and the CLI write it.
  { rel: 'store/colleague-accounts.json' },
  // Who added which colleague vault key (store/colleague-vault-keys.json, "Kulcs hozzáadása az ügynökömnek"): an agent
  // that writes itself in as a key's owner could have its colleague overwrite another key. Only the dashboard writes it.
  { rel: 'store/colleague-vault-keys.json' },
  // The outgoing-mail signature and the calendar invite allowlist (PR #2983 review, Dani B2/B4). The signature folder
  // (signature.html, bekezdes-sablon.html and the inline images) is what scripts/graph-mail.ts --signature puts under
  // every signed letter; the sender check binds its bytes into the approval, and this keeps them from changing between
  // the owner's approval and the next letter. The allowlist names who a calendar invite may go to: an invite is an
  // outgoing mail that no email gate reads, so one written address would be an open channel. Owner-written only.
  { rel: 'store/email-signature', dir: true },
  { rel: 'store/calendar-invite-allowlist.json' },
  // GSHAREDFOLDERGATE1219 (Dani 47451 (a), 47484): the Drive folders a file may be placed in without an approval
  // (calendar-invite-gate.py read_allowed_folders). Owner-written only: no agent, tool or script writes it.
  { rel: 'store/drive-allowed-folders.json' },
  // DRIVELISTGZ1221: the local folders a PDF may be uploaded from without an approval (calendar-invite-gate.py
  // read_upload_sources). Written by the server on the owner's Gromzo approval, or by the owner: no agent, tool or script.
  { rel: 'store/drive-upload-sources.json' },
  // GSECRETLOCALLIST1220: this machine's own secret folders no uploader may read from (localSecretDirs below). A row
  // removed or changed would let one out. Written by the server or by the owner: no agent, tool or script.
  { rel: 'store/upload-secret-folders.json' },
  // GHCOMMENTMALWARE1220: the download-exec-gate's ledger (what a foreign download wrote, written by the gate only: an
  // emptied ledger lets a downloaded file run) and the owner's list of extra GitHub owners and packages (owner-written).
  { rel: 'store/download-ledger.jsonl' },
  { rel: 'store/download-allowed.json' },
  // The main checkout's git wiring (Samu 56299 2, Dani 56284): its remote, its remote-tracking refs and its hooks. A
  // worktree shares them, so a ref or a URL changed from a worktree is changed for the install's pull as well.
  { rel: '.git/config' },
  { rel: '.git/packed-refs' },
  { rel: '.git/refs/remotes', dir: true },
  { rel: '.git/hooks', dir: true },
  // The user's git config, read by every git on the machine (Samu 56310 2): an url.*.insteadOf there redirects origin.
  { home: '.gitconfig' },
  { home: 'git/config', xdg: true },
  // Every agent's own Claude settings (ENVRELAXGATE1104, Samu 67797): a sub-agent's gate hooks live in its
  // agents/<name>/.claude/settings.json, so one edit there takes a gate out (or adds disableAllHooks / an env block). Only
  // the dashboard writes them (on every spawn); no agent, the main agent included. `*` is ONE path segment (the agent's
  // name). A pattern has NO ancestor here: agents/<name> is where every sub-agent works, and a directory changer naming
  // its .claude directory is caught by claudeDirCopyIn below.
  { rel: 'agents/*/.claude/settings.json', pattern: true },
  { rel: 'agents/*/.claude/settings.local.json', pattern: true },
  // ...and the user-level settings of its isolated CLAUDE_CONFIG_DIR (Samu 67832): a disableAllHooks there switches off
  // every hook of that agent. Claude Code's own writes (/effort, /model) are not tool calls, so this gate never sees them.
  { rel: 'agents/*/.claude-config/settings.json', pattern: true },
  // Support access (SUPPORTKULCS1109, D5; terv-v7 3.9): EVERY support state of this machine is one folder outside the
  // install tree, ~/.marveen/support: the narrow token, the group record, the kit with the dispatcher (the command every
  // support line binds) and its manifest, the spool and the run folder. Only the routine writes it (the installer's and
  // the updater's install-kit, the dashboard's enable and disable, the reconcile), never a tool call; a write there
  // could swap the gate a support login runs through, plant or keep a token, or erase the spool the owner reads.
  { home: '.marveen/support', dir: true },
]
// ENVRELAXGATE1104 (Dani's inventory 67751 and plan v2, Samu 67732/67752/67763): files whose ONE write turns a gate off or
// gives an agent a right, for a SUB-AGENT only. The main agent writes the install .env legitimately (self-rename), so
// these are not in the common list above; the same real-path engine measures them, so a worktree's own copy (another
// root) stays free, and a read (`sed -n`, `grep`, `cat`, the seed skills' `PORT="$(sed -n ... .env)"`) passes.
//   .env                                -- SUDO_AGENTS (agentMaySudo reads it on every spawn: sudo at the next respawn),
//                                          MAIN_AGENT_ID (who the governance gates exempt), and the hooks' relaxing switches
//   store/provenance-gate-rules.json    -- "enabled": false switches the provenance gate off (missing today: creating it)
//   store/outgoing-copy-gate-rules.json -- no_name_rule: true drops the name check silently; deleting it fails open
//   store/credential-gate.json          -- mode: warn turns the credential gate into a warning (missing today)
//   store/egress-measure-hosts.json     -- a host there lets curl -q GET/HEAD through (bash-egress-parser.mjs)
//   store/.fleet-memgate-observe        -- its presence puts the fleet memory gate into observe-only (fleet-memory-gate.sh)
//   store/.channel-unconfigured         -- channels.sh's "the main session runs without its channel" marker
//                                          (CHANNELUNCONF1110, Dani #2691 K1): only channels.sh writes it, never a tool
//                                          call; a written one would ask the monitor to leave the main agent alone
//   store/claude-plans.json             -- which Claude subscription each agent runs on: a plan's configDir, its vault
//                                          secret id and its label (PLANSFILEGATE1111, Samu 75712). The owner-gated
//                                          POST /api/claude-plans writes it (OWNERGATE2-1104); a direct write went around
//                                          that gate, and a label reaches the main agent's rotation prompt. Only the
//                                          dashboard writes it (claude-plans.ts, atomicWriteFileSync); no skill, script or
//                                          scheduled task does with a tool call (measured 2026-11-11), so the main agent
//                                          stays free, as with the .env
//   store/claude-plans-state.json       -- the inputs of the schedule-runner's quota gate (PLANSSTATEGATE1125, Dani #3129
//   store/usage-latest.json                review): quota-snapshot.ts reads usage-latest.json and, under plan rotation,
//   store/.claude-rate-limits.json         (the third, Geri's #3144 review: when the official endpoint gives nothing,
//                                          usage-collect.py fills usage-latest.json from this statusLine side file as
//                                          source=statusline, which the gate trusts; limit-monitor.sh reads it too; only
//                                          scripts/statusline-ratelimit.sh writes it, as the statusLine command)
//                                          the per-plan readings of claude-plans-state.json; the rotation check decides
//                                          from both. A written reading (a low used_percent, a fresh observedAt) lets
//                                          background tasks run past the quota or steers the rotation. Writers: the
//                                          dashboard (claude-plans-state.ts, atomic), the rotation-check script and
//                                          usage-collect.py (a scheduler command task); none of them names the file in a
//                                          tool call, and the skills and tasks only read it (measured 2026-11-25), so the
//                                          main agent stays free, as with claude-plans.json
//   store/.limit-monitor-quota-state    -- limit-monitor.sh's quota alerts for the dashboard to deliver to the owner
//   store/owner-alert-outbox/              (QUOTAGATE1128, Geri's #3198 review): a .txt in the outbox reaches the owner
//   store/.limit-monitor-heartbeat         as an alert, with no agent label; the quota-state stamp is the script's
//                                          "delivered" mark, so a forged one silences the owner's quota notice for that
//                                          window; the heartbeat tells the dashboard the script is alive. Only
//                                          limit-monitor.sh writes them (a timer, no Claude involved); no skill or task
//                                          names them (measured 2026-11-28), so the main agent stays free. The entries
//                                          hold while the files do not exist yet (a missing target is a creation).
//   store/limit-monitor.log                (QUOTAGATE1128 follow-up, Samu's touch probe on #3198): #3198's dashboard
//                                          counts the log's mtime as a limit-monitor run, so a touch shows a dead script
//                                          as alive. Only limit-monitor.sh appends to it; the dashboard only stats it; no
//                                          skill or task names it (measured 2026-11-28 on develop and on #3198 head
//                                          6553f8cb), so the main agent stays free.
export const SUBAGENT_PROTECTED_INSTALL_PATHS = [
  { rel: '.env' },
  { rel: 'store/provenance-gate-rules.json' },
  { rel: 'store/outgoing-copy-gate-rules.json' },
  { rel: 'store/credential-gate.json' },
  // WOOWEBHOOKGATE1130: the woo-webhook-egress-gate's host allowlist, its root of trust.
  { rel: 'store/woo-webhook-allowed-hosts.json' },
  { rel: 'store/egress-measure-hosts.json' },
  { rel: 'store/.fleet-memgate-observe' },
  { rel: 'store/.channel-unconfigured' },
  { rel: 'store/claude-plans.json' },
  { rel: 'store/claude-plans-state.json' },
  { rel: 'store/usage-latest.json' },
  { rel: 'store/.claude-rate-limits.json' },
  // DISPOSABLECLOUD1126 (Dani, #3177 delta): the two live-install markers onDisposableCloud reads; a sub-agent that
  // removed one would let the cloud variables alone turn the gates off at the next start.
  { rel: 'store/.dashboard-token' },
  { rel: 'store/.claude-oauth-token' },
  { rel: 'store/.limit-monitor-quota-state' },
  { rel: 'store/.limit-monitor-heartbeat' },
  { rel: 'store/limit-monitor.log' },
  { rel: 'store/owner-alert-outbox', dir: true },
  // The user's shared Claude settings (Dani 67840/67841): every agents/*/.claude-config/settings.local.json is a
  // SYMLINK to ~/.claude/settings.local.json, a real file the main agent loads too, so a sub-agent writing it (through
  // its symlink or straight) changes every session's settings. The main agent writes them legitimately: sub-agent only.
  // The real path is compared, so the symlink route lands here. ~/.claude/projects (memory files) is not touched.
  { home: '.claude/settings.json' },
  { home: '.claude/settings.local.json' },
  // SHAREDCREDWRITE1201 (Dani, #3248 review): the shared Claude login. Where the main agent's login lives in a file
  // (Linux, or a host without the Keychain entry), this is it, and a worker's or an agent's config dir may link here. A
  // sub-agent or a worker that wrote it could log the main agent out, or put a pair of its own choosing in its place.
  // Claude Code's own refresh writes and the dashboard's worker promote (ensureWorkerCwd) are no tool calls; no
  // script or skill writes it from an agent's shell (measured 2026-12-01, reads only), so the main agent stays free.
  { home: '.claude/.credentials.json' },
  // The MAIN agent's isolated config dir (MAIN_AGENT_ISOLATED_CONFIG, Samu 68206/68210): its settings.json (env,
  // permissions, enabledPlugins, extraKnownMarketplaces, hooks) and a settings.local.json created there are loaded at
  // the main agent's next start, and so are its plugin registries (plugins/*.json) and its state. Every REAL file in it
  // is the main agent's; a sub-agent writes none of them. Its symlinked entries (projects, skills, agents, hooks, the
  // plugin cache...) resolve into ~/.claude, and the real path is compared, so they are judged where they land, not
  // here. The whole directory, as a directory: one entry covers a file Claude Code adds there tomorrow.
  { rel: '.channels-config', dir: true },
  // The MCP server lists (ENVRELAXMCPCFG1104, Samu 68033/68034): a stdio server written into one of them runs as a
  // command at the agent's next start, outside every PreToolUse gate, and the dashboard's reconcile only ever ADDS
  // servers, so the entry would stay. A sub-agent writes none of them; the main agent and the dashboard do (fleet MCP
  // setup), so this is the sub-agent list:
  //   agents/*/.mcp.json                   -- an agent's project-scope servers (its own and another's)
  //   agents/*/.claude-config/.claude.json -- an agent's isolated user-scope servers (mcpServers, projects[].mcpServers)
  //   .mcp.json                            -- the install's project-scope servers (tracked: a worktree's own copy is
  //                                           another root and stays free)
  //   .channels-config/.claude.json        -- the main agent's isolated user config (MAIN_AGENT_ISOLATED_CONFIG):
  //                                           covered by the .channels-config directory entry above (#2503)
  //   ~/.claude.json                       -- the shared user config: the reconcile copies servers FROM it
  // Claude Code's own writes of .claude.json (its state, on every session) are not tool calls: this gate never sees
  // them. Its backups/ copies are not listed (stated limit).
  { rel: 'agents/*/.mcp.json', pattern: true },
  { rel: 'agents/*/.claude-config/.claude.json', pattern: true },
  // ...and its record of which of those servers came from the shared config (MCPWRITEGATE1104 D4): dropping a name
  // from it would keep a server the reconcile is about to take back out
  { rel: 'agents/*/.claude-config/.marveen-mcp-inherited.json', pattern: true },
  { rel: '.mcp.json' },
  { home: '.claude.json' },
  // The Claude Code plugin trees and the shared user-level trees every session loads (PLUGINCODEWRITE1104, Samu
  // 68214/68229/68247): a sub-agent writes none of them; the main agent, the dashboard (skill propose), the launcher
  // (channels.sh patches, update.sh plugin refresh, ensureGromzoMarketplace) and Claude Code itself do, none of them by
  // a sub-agent's tool call. Each agent's config dir links cache/data/marketplaces/agents/skills/hooks here, and the
  // real path is compared, so the symlink route lands on these entries.
  //   ~/.claude/plugins            -- the plugin code (cache, marketplaces), data, and the shared registries
  //   <root>/plugins               -- the install's own plugin code (state observer, worksource MCP server, ...)
  //   ~/marveen-local-plugins      -- the gromzo directory marketplace: its plugin RUNS from there (installPath)
  //   ~/.claude/agents|skills|hooks -- subagent types, skills, hook scripts every session can load
  //   agents/*/.claude-config/plugins/{installed_plugins,known_marketplaces}.json -- each agent's own registries
  { home: '.claude/plugins', dir: true },
  { rel: 'plugins', dir: true, quotedGlobFree: true },
  { home: 'marveen-local-plugins', dir: true },
  { home: '.claude/agents', dir: true },
  { home: '.claude/skills', dir: true },
  { home: '.claude/hooks', dir: true },
  { rel: 'agents/*/.claude-config/plugins/installed_plugins.json', pattern: true },
  { rel: 'agents/*/.claude-config/plugins/known_marketplaces.json', pattern: true },
  // The two background workers' start-up files (WORKERCFGDIR1104, Dani 68629/68889, Samu 68631): WORKER_HOME_TARGETS
  // under each home. The worker itself already may not write its own settings and server lists
  // (callerSettingsEntries); another sub-agent could, and a hooks entry would stay (worker-mcp.json is rewritten on
  // every start). The dashboard provisions these files, never a sub-agent's tool call. As with .channels-config: a
  // whole directory covers a file added there later, and its symlinked entries (projects, skills, plugins, ...) resolve
  // into ~/.claude and are judged where they land. The config dir replaces #2505's two plugins entries, which it
  // contains. The default id's homes are listed here; a renamed install's (MAIN_AGENT_ID) are added per call by
  // workerConfigEntries.
  ...workerHomeTargets('.marveen-worker'),
  ...workerHomeTargets('.marveen-worker-fast'),
  // The channel plugins' trust files (CHANSTATEWRITE1104, Marveen 69167, Samu 69174/69201): what decides who is the
  // owner or an allowed sender, what is paired or approved, which bot identity is used and what an inbound message's
  // provenance is (measured: work/chanstate-measure.md). Under every state root a plugin uses: the shared
  // ~/.claude/channels (every agent's .claude-config/channels and the main agent's .channels-config/channels link
  // there, compared by real path), the install's own .claude/channels (the main agent's Telegram), and each agent's
  // agents/<name>/.claude/channels, the caller's own included (a writable allowFrom is an owner-identity grant).
  // Their writers are the plugin processes, the hooks, the daemons, the dashboard and the launcher, none of them a
  // sub-agent's tool call; the plugins' own access/configure skills hard-code ~/.claude/channels, so in a sub-agent
  // they would write the main agent's state, and denying them there is right. Left free: inbox/, sessions/,
  // outbound-gate.log, Teams files/ and outbox/ (no trust reader measured). #2512's Telegram inbound-evidence log
  // entries (TGINREPLAYGATE1104) resolved into this list: CHANNEL_STATE_FILES names both the current and the
  // rotated file, under every state root, not only agents/<name>/.claude/channels/telegram.
  ...channelStateTargets(),
  // ...and the two Telegram state directories above the evidence log, as targets only (not their contents, no `dir`)
  // (TGINREPLAYGATE1104, #2512 review): classifyWord gives a pattern no 'ancestor', so without the entries a
  // directory changer aimed at one of them (`rm -rf telegram/`, a `mv` of or onto channels/, `cp x telegram/`,
  // `cp -r d/. telegram/`, rsync, `tar -C`) would take, replace or land on the log unnamed; a copy, rsync or
  // extraction into them is judged by its landing as well (CPDESTDIR1104). A write naming another file inside them
  // is denied only if CHANNEL_STATE_FILES lists that name (access.json it does; a look-alike like
  // inbound-evidence.jsonl.bak does not). Not seen (the content-copy limit of claudeDirCopyIn): an archive extracted,
  // or a directory's content copied, into the agent directory itself.
  { rel: 'agents/*/.claude/channels/telegram', pattern: true },
  { rel: 'agents/*/.claude/channels', pattern: true },
  // Every agent's agent-config.json (GATEFILES1110): its customProvider (owner-only on the API, APIAGENTWRITE1104),
  // model, oauthTokenFile and the rest, read on every spawn. The main agent's skills write it directly (model switch,
  // displayName, oauthTokenFile, a hand-made agent), so this is the sub-agent list: any agent's file, not only the
  // caller's own. Stated limit, as for agents/*/.claude/settings.json: a pattern has no ancestor, so renaming a whole
  // agents/<name> directory is not judged here. It is the first protected name without a leading dot in a sub-agent's
  // own directory, so a bare glob there matches it: noBareGlob keeps the #2514 rule (a QUOTED `count(*)` stays free in
  // the caller's own dir), while an unquoted `cp x *` there still matches, as the shell would expand it.
  { rel: 'agents/*/agent-config.json', pattern: true, noBareGlob: true },
  // The token-plan launch outcomes (SUBPLANTOKEN1110 follow-up, Dani 75495 (2)): store/plan-token-launch/<name>.json is
  // what POST /api/claude-plans/rotate reads back after a sub-agent's restart, and what the agent summary shows. A
  // sub-agent writing a fresh state:"plan-token" for another agent inside the 20 s read-back window would make the rotate
  // answer 200 for a launch that failed. Written by the dashboard and by the launched shell's resolve-plan-token-env.mjs
  // (neither is a tool call), never by a sub-agent: the whole directory, as a directory.
  { rel: 'store/plan-token-launch', dir: true },
  // WEBASSETWRITE1203 (Dani's #3283 delta review, Marveen 89266): the files the dashboard SERVES from the running
  // install, the owner's own interface. A sub-agent that wrote one (Write, Edit, a redirect, cp/mv/ln) would change what
  // the owner reads and approves on (a CSS rule can hide or rewrite text, a script runs in the owner's session), and a
  // served store/ file is readable at its URL, so a secret copied there would be out. The set is what the routes serve,
  // measured on develop 2b3a3be0 (static.ts, colleague.ts, operator.ts, video-review.ts, marveen.ts), not the whole
  // web/ directory: web/marketing/ is not served, and a skill writes generated scenes there. Writers: the updater (git,
  // no tool call), the dashboard's avatar upload routes, and the main agent; a sub-agent develops in its own worktree,
  // another root, which stays free. store/custom-theme.css is listed before it exists (#3283): creating it is a write.
  ...['index.html', 'app.js', 'style.css', 'sw.js', 'manifest.json', 'colleague.html', 'colleague.js', 'operator.html',
    'operator.js', 'video-review.html', 'video-review.js'].map((f) => ({ rel: `web/${f}` })),
  ...['lang', 'avatars', 'icons'].map((d) => ({ rel: `web/${d}`, dir: true })),
  { rel: 'store/custom-theme.css' },
  ...['marveen-avatar', 'owner-avatar'].flatMap((n) => ['.png', '.jpg', '.jpeg', '.webp'].map((e) => ({ rel: `store/${n}${e}` }))),
  // INSTRSURFACE1118: the instruction surfaces other sessions load (see instructionSurfaceTargets)
  ...instructionSurfaceTargets(),
  // The install-local extra hooks (MAINEXTRAHOOKS1123): a sub-agent writes neither, whatever the switch (below).
  ...MAIN_EXTRA_HOOKS_ENTRIES,
]

// DISPOSABLECLOUD1126: a Claude Code cloud session (claude --cloud / claude.ai/code) runs on a throwaway VM that
// holds a fresh clone, no live install: no database, no agents, nothing this gate protects. There the clone IS
// INSTALL_ROOT (this file lives in it), so every git write and every install-file write would be denied for nothing.
// Both variables are set by the cloud runtime in the session's own environment, which a hook inherits; a local
// session has neither. Default off.
// The variables alone never suffice (Dani, #3177): an agent can plant them for its next start (tmux setenv, a shell rc
// file), and byoc/self_hosted remotes set them on the customer's own machine. A running install always has its
// dashboard token, and deleting it is a store write this still-active gate denies (both markers are on the
// sub-agent list above).
export function onDisposableCloud(env = process.env, root = INSTALL_ROOT) {
  return env.CLAUDE_CODE_REMOTE === 'true' && Boolean(env.CLAUDE_CODE_REMOTE_SESSION_ID) &&
    !['.dashboard-token', '.claude-oauth-token'].some((f) => existsSync(join(root, 'store', f)))
}

// Is the hook's caller a sub-agent? The main agent runs in the install root (its CLAUDE_PROJECT_DIR), a sub-agent in
// agents/<name>. Anything that is not exactly the install root counts as a sub-agent, an unset project dir too
// (fail-closed: the main agent's hook always has it). A second signal (Dani 67822): a CLAUDE_CONFIG_DIR under the
// install's agents/ is a sub-agent's isolated config, which a child `claude` it starts from the install root inherits;
// the main agent's config is ~/.claude or <root>/.channels-config, never under agents/. `env -i` drops it (stated limit).
export function isSubAgentCaller(projectDir, root = INSTALL_ROOT, configDir = null) {
  if (configDir && underKey(pathKey(resolve(String(configDir))), pathKey(join(resolve(root), 'agents')))) return true
  if (!projectDir) return true
  return !sameKey(pathKey(resolve(String(projectDir))), pathKey(resolve(root)))
}

// The database file, by NAME anywhere (as the Bash rule reads it).
const DB_FILE_NAME_RX = /(?:^|\/)claudeclaw\.db(?:-wal|-shm|-journal)?$/i

// The CALLER's own Claude settings, wherever they are (Samu 67803, 67832): a sub-agent's gate hooks live in
// <CLAUDE_PROJECT_DIR>/.claude/settings.json, and its user-level settings in <CLAUDE_CONFIG_DIR>/settings.json (unset:
// ~/.claude/settings.json, which then is the sub-agent's). Under the install's agents/ the common patterns cover the
// first two already; these entries also cover a caller outside it (the two workers: their config dir is
// ~/.marveen-worker{,-fast}/.claude-config). Sub-agent list only.
function callerSettingsEntries(projectDir, configDir) {
  const out = []
  if (projectDir) {
    const dir = resolve(String(projectDir))
    // ...and its project-scope MCP servers (ENVRELAXMCPCFG1104)
    for (const rel of ['.claude/settings.json', '.claude/settings.local.json', '.mcp.json']) out.push({ rel, abs: resolve(dir, rel), caller: true })
  }
  if (configDir) {
    const dir = resolve(String(configDir))
    // ...and its user-scope MCP servers in the config dir's .claude.json (ENVRELAXMCPCFG1104)
    for (const f of ['settings.json', 'settings.local.json', '.claude.json', '.marveen-mcp-inherited.json']) out.push({ rel: `${basename(dir)}/${f}`, abs: join(dir, f), caller: true })
    // ...and its plugins tree (PLUGINCODEWRITE1104)
    out.push({ rel: `${basename(dir)}/plugins`, abs: join(dir, 'plugins'), dir: true, caller: true })
  }
  return out
}

// --- plugin code loaded from outside the cache, and the other config roots (PLUGINCODEWRITE1104) -----------------
// Claude Code loads a directory-marketplace plugin from where installed_plugins.json's installPath points (the gromzo
// plugin runs from ~/marveen-local-plugins, gromzo-marketplace.ts), and a config root other than the agents' (the
// main agent's MAIN_AGENT_CONFIG_DIR, a plan's configDir) has a plugins tree of its own. Read here, per hook call:
//   registries: ~/.claude/plugins and <root>/.channels-config/plugins (installed_plugins.json installPath,
//               known_marketplaces.json source.path of a directory/file marketplace, installLocation), and the same
//               files under each other config root;
//   other roots: MAIN_AGENT_CONFIG_DIR (store/config-overrides.json, then .env) and store/claude-plans.json configDir.
// Every path must be absolute after ~ expansion. Left out (one bad registry entry must not deny everything): /, /tmp,
// /private/tmp, $TMPDIR, and any path that is or contains $HOME, ~/.claude, the install root, its agents/ or the
// caller's project dir. A path already under ~/.claude/plugins is covered by that entry. At most DYN_CAP paths.
// A missing or unparseable file adds nothing: these files are on the sub-agent list themselves.
const DYN_CAP = 200
function readJsonFile(p) { try { return JSON.parse(readFileSync(p, 'utf-8')) } catch { return null } }
function installSetting(root, key) {
  const ov = readJsonFile(join(root, 'store', 'config-overrides.json'))
  if (ov && typeof ov === 'object' && typeof ov[key] === 'string' && ov[key].trim()) return ov[key].trim()
  try {
    const m = readFileSync(join(root, '.env'), 'utf-8').match(new RegExp('^' + key + '=(.*)$', 'm'))
    if (m && m[1].trim()) return m[1].trim().replace(/^['"]|['"]$/g, '')
  } catch { /* no .env */ }
  return null
}
function mtimeOf(p) { try { return String(statSync(p).mtimeMs) } catch { return '-' } }
function dynamicSources(root) {
  const h = homedir()
  const otherRoots = []
  const mainCfg = installSetting(root, 'MAIN_AGENT_CONFIG_DIR')
  if (mainCfg) otherRoots.push(mainCfg)
  const plans = readJsonFile(join(root, 'store', 'claude-plans.json'))
  if (Array.isArray(plans)) for (const pl of plans) if (pl && typeof pl.configDir === 'string' && pl.configDir.trim()) otherRoots.push(pl.configDir.trim())
  // PLUGINDIRANCESTOR1125 (Geri, #3141 review 2): an agent's raw claudeConfigDir (agent-config.json, the field without a
  // plan) is a config root too: its registries and its settings env are read like the others'.
  const agentConfigs = agentNames(root).map((n) => join(root, 'agents', n, 'agent-config.json'))
  for (const f of agentConfigs) {
    const c = readJsonFile(f)
    if (c && typeof c === 'object' && typeof c.claudeConfigDir === 'string' && c.claudeConfigDir.trim()) otherRoots.push(c.claudeConfigDir.trim())
  }
  const regDirs = [join(h, '.claude', 'plugins'), join(root, '.channels-config', 'plugins'), ...otherRoots.map((d) => join(expandHome(d), 'plugins'))]
  const settingsFiles = pluginDirSettingsFiles(root, otherRoots)
  const files = [join(root, 'store', 'config-overrides.json'), join(root, '.env'), join(root, 'store', 'claude-plans.json'),
    ...regDirs.flatMap((d) => [join(d, 'installed_plugins.json'), join(d, 'known_marketplaces.json')]), ...settingsFiles, ...agentConfigs]
  return { otherRoots, regDirs, settingsFiles, sig: files.map(mtimeOf).join(',') }
}
// ISOCFGENV1125: a settings `env` block can name mod folders in CLAUDE_CODE_PLUGIN_DIRS, and Claude Code loads their
// hooks module into the session's own process at start. No entry here covered such a folder, so a sub-agent could
// write code that ran in every session whose settings named it. Read: the shared ~/.claude/settings.json, the main agent's
// .channels-config/settings.json, each agent's .claude-config/settings.json and project .claude/settings{,.local}.json,
// the install root's project settings, and each other config root's settings.json (their mtimes are in the cache key).
// Only absolute or ~ entries (split on ':', Claude Code's path delimiter); a relative one resolves against the
// session's cwd at load time, which a hook does not know (stated limit). PLUGINDIRANCESTOR1125: the managed settings
// files too (admin-written, but their env reaches every session). An env set only in the launch environment (the
// install .env, the tmux server's global env) is not read here (measured 2026-11-25: neither carries it; the
// state-observer launch export names <install>/plugins, a static entry).
const MANAGED_SETTINGS_FILES = ['/Library/Application Support/ClaudeCode/managed-settings.json', '/etc/claude-code/managed-settings.json']
function agentNames(root) {
  try { return readdirSync(join(root, 'agents')).filter((n) => !n.startsWith('.')) } catch { return [] }
}
function pluginDirSettingsFiles(root, otherRoots) {
  const out = [join(homedir(), '.claude', 'settings.json'), join(root, '.channels-config', 'settings.json'),
    join(root, '.claude', 'settings.json'), join(root, '.claude', 'settings.local.json'), ...MANAGED_SETTINGS_FILES,
    ...otherRoots.map((d) => join(expandHome(d), 'settings.json'))]
  for (const n of agentNames(root)) {
    const a = join(root, 'agents', n)
    out.push(join(a, '.claude-config', 'settings.json'), join(a, '.claude', 'settings.json'), join(a, '.claude', 'settings.local.json'))
  }
  return out
}
function envPluginDirs(file) {
  const s = readJsonFile(file)
  const v = s && typeof s === 'object' && s.env && typeof s.env === 'object' ? s.env.CLAUDE_CODE_PLUGIN_DIRS : null
  return typeof v === 'string' ? v.split(':').map((x) => x.trim()).filter(Boolean) : []
}
export function dynamicPluginEntries(root, projectDir, src = dynamicSources(root)) {
  const raw = []
  for (const r of src.otherRoots) raw.push(join(expandHome(r), 'plugins'))
  for (const f of src.settingsFiles ?? []) raw.push(...envPluginDirs(f))
  for (const d of src.regDirs) {
    const inst = readJsonFile(join(d, 'installed_plugins.json'))
    const plugins = inst && typeof inst === 'object' ? (inst.plugins ?? inst) : null
    if (plugins && typeof plugins === 'object') {
      for (const v of Object.values(plugins)) for (const e of Array.isArray(v) ? v : [v]) if (e && typeof e.installPath === 'string') raw.push(e.installPath)
    }
    const known = readJsonFile(join(d, 'known_marketplaces.json'))
    if (known && typeof known === 'object') {
      for (const m of Object.values(known)) {
        if (!m || typeof m !== 'object') continue
        const sp = m.source && typeof m.source === 'object' ? m.source : null
        if (sp && typeof sp.path === 'string' && (sp.source === 'directory' || sp.source === 'file')) raw.push(sp.source === 'file' ? dirname(sp.path) : sp.path)
        if (typeof m.installLocation === 'string') raw.push(m.installLocation)
      }
    }
  }
  const h = homedir()
  const tmp = process.env.TMPDIR ? resolve(process.env.TMPDIR) : null
  const keep = (abs) => {
    const key = pathKey(abs)
    if (['/', '/tmp', '/private/tmp', tmp].filter(Boolean).some((x) => sameKey(key, pathKey(x)))) return false
    for (const guard of [h, join(h, '.claude'), resolve(root), join(resolve(root), 'agents'), projectDir ? resolve(String(projectDir)) : null]) {
      if (guard && underKey(pathKey(guard), key)) return false // equals or contains it
    }
    if (underKey(key, pathKey(join(h, '.claude', 'plugins')))) return false // covered by that entry
    return true
  }
  const out = []
  const seen = new Set()
  for (const p of raw) {
    const e = expandHome(String(p).trim())
    if (!e.startsWith('/')) continue
    const abs = resolve(e).replace(/\/+$/, '') || '/'
    if (seen.has(abs) || !keep(abs)) continue
    seen.add(abs)
    out.push({ rel: abs.split('/').filter(Boolean).slice(-2).join('/'), abs, dir: true, dyn: true })
    if (out.length >= DYN_CAP) break
  }
  return out
}

// The workers' start-up files of a renamed install (WORKERCFGDIR1104): their home is ~/.<MAIN_AGENT_ID>-worker{,-fast}
// (agent-worker.ts workerHomeFor), with MAIN_AGENT_ID read from the install like the other settings here (overrides,
// then .env; both files' mtimes are in the cache key). Only a plain id (letters, digits, _ and -) is used; the default
// id adds nothing (the static entries cover it). A MARVEEN_WORKER_DIR{,_FAST} set only in the dashboard's process
// environment is not visible to a hook (stated limit).
const WORKER_ID_RX = /^[A-Za-z0-9_-]{1,64}$/
export function workerConfigEntries(root) {
  const id = installSetting(root, 'MAIN_AGENT_ID')
  if (!id || !WORKER_ID_RX.test(id) || id === 'marveen') return []
  return ['', '-fast'].flatMap((v) => workerHomeTargets(`.${id}-worker${v}`))
    .map((t) => ({ rel: t.home, abs: join(homedir(), t.home), ...(t.dir ? { dir: true } : {}), ...(t.noBareGlob ? { noBareGlob: true } : {}) }))
}

const targetCache = new Map()
// GATESPEED1222: the worker lives for one decision and reads the protected list once. Every word asked for it again (each
// time a stat of some fifty files), so a 2500-character command took 5 s of CPU and was refused for running out of time.
let decisionTargets = null
export function installTargets(root = INSTALL_ROOT, subAgent = false, projectDir = null, configDir = null) {
  if (!decisionTargets) return readInstallTargets(root, subAgent, projectDir, configDir)
  const k = JSON.stringify([root, subAgent, projectDir, configDir])
  if (!decisionTargets.has(k)) decisionTargets.set(k, readInstallTargets(root, subAgent, projectDir, configDir))
  return decisionTargets.get(k)
}
function readInstallTargets(root, subAgent, projectDir, configDir) {
  const k = resolve(root)
  const dyn = subAgent ? dynamicSources(k) : null
  // MAINEXTRAHOOKS1123 (a): the main agent's list carries the extras pair unless the owner's switch is on
  const mainExtras = !subAgent && !mainExtraHooksWriteOn(k)
  const ck = `${subAgent ? 'sub' : mainExtras ? 'all+extras' : 'all'}\u0000${k}\u0000${subAgent && projectDir ? resolve(String(projectDir)) : ''}\u0000${subAgent && configDir ? resolve(String(configDir)) : ''}\u0000${dyn ? dyn.sig : ''}\u0000${subAgent ? homedir() : ''}`
  if (!targetCache.has(ck)) {
    const entries = subAgent ? [...PROTECTED_INSTALL_PATHS, ...SUBAGENT_PROTECTED_INSTALL_PATHS, ...callerSettingsEntries(projectDir, configDir), ...workerConfigEntries(k), ...dynamicPluginEntries(k, projectDir, dyn), ...rootAncestorInstructionEntries(k)]
      : mainExtras ? [...PROTECTED_INSTALL_PATHS, ...MAIN_EXTRA_HOOKS_ENTRIES] : PROTECTED_INSTALL_PATHS
    const ownKey = subAgent ? callerAgentDirKey(k, projectDir) : null
    targetCache.set(ck, {
      rootKey: pathKey(k),
      list: entries.map((t) => {
        const abs = t.abs ? t.abs : t.home == null ? resolve(k, t.rel)
          : t.xdg ? resolve(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), t.home) : resolve(homedir(), t.home)
        const key = pathKey(abs)
        // the lexical and the real spelling, segment by segment, for glob words
        const segs = [normalizePathSegments(abs), normalizePathSegments(key[0])]
        return { ...t, abs, key, segs, ...(t.notCaller && ownKey ? { exceptKey: ownKey } : {}) }
      }),
    })
  }
  return targetCache.get(ck)
}

// Which words are resolved at all: anything path-like (a slash, a dotted name,
// a ~), since a symlink under any name can lead into a target (Dani 56096), and
// any word that names a target segment, a glob or an expansion. Inside a
// protected directory every relative word is a candidate.
const PATH_LIKE_RX = /\/|\.\w|^~/
export const TARGET_SEGMENT_NAMES = new Set(['settings.json', 'settings.local.json', 'hooks', 'self-pace-gate.mjs',
  'extra-hooks.json', 'autonomy-config.json', 'agent-sender-role-gates.json', 'agent-engine-boundary.json', 'config-overrides.json', '.owner-slack-target', '.net-target-hosts.json', '.extra-hooks-digest.json', 'custom-providers.json', 'context-guard.json', '.claude', 'scripts', 'store', '.', '..', '~',
  '.env', 'provenance-gate-rules.json', 'outgoing-copy-gate-rules.json', 'credential-gate.json', 'egress-measure-hosts.json', '.fleet-memgate-observe',
  // GATEFILES1110: an agent's agent-config.json, from its parent (`cd agents/samu && sed -i ... agent-config.json`)
  'agent-config.json',
  // PR #2983 (Dani B2/B4): the signature folder and the invite allowlist, from their parent (`cd store && rm -r email-signature`)
  'email-signature', 'calendar-invite-allowlist.json', 'drive-allowed-folders.json', 'drive-upload-sources.json', 'upload-secret-folders.json',
  // GHCOMMENTMALWARE1220: the download ledger and the owner's download list, from their parent (`cd store && rm download-ledger.jsonl`)
  'download-ledger.jsonl', 'download-allowed.json',
  // PLUGINCODEWRITE1104 (E3): a bare plugin-tree name from its parent (`cd ~/.claude && rm -rf plugins`)
  'plugins', 'marveen-local-plugins', 'gromzo',
  // CPDESTDIR1104 (Dani B2, Samu 69132): the same for the start-loaded trees a session reads (`cd ~/.claude && rm -rf
  // skills` named no path-like word and passed)
  'rules', 'skills', 'agents', 'commands', 'output-styles',
  // CHANSTATEWRITE1104: the channel state dirs' trust directories, from their parent
  'progress', 'approved',
  // SUBPLANTOKEN1110 (Dani 75621): the token-plan launch status dir, from its parent (`cd store && rm -rf plan-token-launch`)
  'plan-token-launch',
  // MAINEXTRAHOOKS1123: the extras' script dir, from its parent (`cd .. && rm -rf local-hooks`)
  'local-hooks'])
const GLOB_CHAR_RX = /[*?[{]/
// A shell glob does not match a leading-dot name unless its own segment starts with a dot (bash without dotglob,
// zsh without GLOB_DOTS). Without this, a bare `*` in a sub-agent's own directory matched its .mcp.json
// (ENVRELAXMCPCFG1104) and every non-reader command with one was denied: `sqlite3 db "SELECT count(*) ..."`
// (worker-gates.test.ts). Fail closed: a command that names any shell setting that lets a glob match leading-dot
// names, or a zsh glob qualifier on any pattern, keeps the old, strict reading. Option names are read the way the
// shells read them (underscores and case ignored). A false hit only brings back the strict reading.
// Stated limit: such a setting switched on in the user's shell rc is not visible here.
// Only the Bash path sets shellGlob; a file tool's path or an MCP argument is never read this way.
// GATEQUOTEDSQL1104: the zsh qualifier test reads only the UNQUOTED text, case-sensitively. The old
// `/\([^)\s]*D[^)\s]*\)/i` over the whole command fired on ANY "(...d...)" without a space: a quoted
// `left(t.id::text,8)` or a Python `open(p,encoding='utf-8')` turned the strict reading on, and the `*` of a quoted
// `select *` / `count(*)` in the same command then reached the caller's own .mcp.json, so a read-only query was denied
// (measured on 11-04 replays). zsh's dot qualifier is an upper-case D, and a quoted "(...D...)" is never a qualifier.
// Every unquoted parenthesis group with an upper-case D still counts, glob character or not (a narrower shape lost
// `(*|x)(D)`, `(*)(D)` and `{*,' '}(D)`, which zsh expands to the .mcp.json; Bence 69254). The option names keep the
// shells' case and underscore rules and are read over the whole command.
// The quoted spans are taken out only where that reading is the shell's own; otherwise the whole command is read (fail
// closed): a command that re-runs text as shell code (`zsh -c '... *(D)'`), a "..." span holding a command
// substitution (it runs, its globs expand, its own quotes end the scan early: `"$(cp x "y" *(D))"`), and a command
// whose quoting a plain scan may pair wrongly: a heredoc body
// or a comment (an apostrophe there is literal), arithmetic (`$((1<<x))` is not a heredoc), an unterminated quote.
const DOTGLOB_OPTION_RX = /dotglob|globdots|globignore|fignore/i
const ZSH_DOT_QUALIFIER_RX = /\([^)\s]*D[^)\s]*\)/
export function unquotedForQualifier(cmd) {
  const s = String(cmd ?? '')
  if (/(?:^|[\s;&|()])#/.test(s) || /(?<!<)<<(?!<)/.test(s) || /\(\(|\$\[/.test(s)) return s
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '\\') { out += s.slice(i, i + 2); i++; continue }
    if (c === "'" || (c === '$' && s[i + 1] === "'")) {
      let j = c === '$' ? i + 2 : i + 1
      while (j < s.length && s[j] !== "'") j += c === '$' && s[j] === '\\' ? 2 : 1
      if (j >= s.length) return s
      out += 'Q'
      i = j
      continue
    }
    if (c === '"') {
      let j = i + 1
      while (j < s.length && s[j] !== '"') j += s[j] === '\\' ? 2 : 1
      if (j >= s.length) return s
      // a command substitution inside "..." runs, and its own quotes end this scan early: read the whole command
      if (/\$\(|`/.test(s.slice(i, j + 1))) return s
      out += 'Q'
      i = j
      continue
    }
    out += c
  }
  return out
}
const namesDotglob = (cmd, reShell) => DOTGLOB_OPTION_RX.test(cmd.replace(/_/g, ''))
  || ZSH_DOT_QUALIFIER_RX.test(reShell ? cmd : unquotedForQualifier(cmd))
// zsh's GLOB_STAR_SHORT: a segment that starts with `**` and goes on (or ends the word) is read as `**/*` and the rest
const namesStarShort = (cmd) => /globstarshort/i.test(cmd.replace(/_/g, ''))
const starShortWord = (w) => w.replace(/(^|\/)\*{2,}(?![*/])/g, '$1**/*')

// Does a shell segment hold an UNQUOTED bare-glob word (`*`, `?`, `./*`)? The text outside '...' and "..." spans (a
// backslash inside double quotes escapes the next character) is split into words; backslashes outside quotes are
// dropped first, so an escaped `\*` counts as a bare glob (fail closed). An unterminated quote: the whole text is read.
export function unquotedBareGlob(text) {
  const src = String(text ?? '')
  let out = ''
  let q = null
  for (let i = 0; i < src.length; i++) {
    const c = src[i]
    if (q === "'") { if (c === "'") q = null; continue }
    if (q === '"') { if (c === '\\') { i++; continue } if (c === '"') q = null; continue }
    if (c === "'" || c === '"') { q = c; out += ' '; continue }
    out += c
  }
  const plain = (q === null ? out : src).replace(/\u0000[^\u0000]*\u0000/g, '').replace(/\\/g, '')
  return plain.split(/[\s;&|<>()`=,{}]+/).some((w) => /^(?:\.\/)*[*?]+$/.test(w))
}

// Does a shell segment name a program that runs (part of) its text as shell code again, so that a quoted glob gets
// expanded after all? Shells and eval/source, script interpreters, the command runners (xargs, find -exec, watch,
// script, parallel) and sqlite3's dot commands .shell/.system. A version suffix is ignored (python3.12, bash5). The
// whole command text is read (a pipe hands a quoted glob on), quoted parts included: a false hit only takes the
// noBareGlob skip away (fail closed).
// (env and exec run a program, never a string through a shell: `env bash -c` is caught by its bash.)
export const RESHELL_NAMES = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'mksh', 'fish', 'csh', 'tcsh', 'ash', 'busybox',
  'eval', 'source', 'python', 'pypy', 'node', 'nodejs', 'deno', 'bun', 'perl', 'ruby', 'php', 'lua', 'tclsh',
  'osascript', 'awk', 'gawk', 'mawk', 'nawk', 'xargs', 'find', 'watch', 'script', 'parallel', 'make'])
// INSTRFILES1104 A (Samu 69747 (a), Bence 69765): the python and node families run their own language, not shell code:
// a quoted glob handed to them, their inline code (-c, -e/-p) and a heredoc body they read are data, and no shell
// expands a glob in them. They count as re-shelling when the command shows a call that hands text to a shell
// (os.system, subprocess, child_process, execSync, shell=True, ...), a hidden call, or ANY reference to a module that can
// start a process (the reverse rule, Dani 69850): then the strict reading stays (Dani's review of 7ae2931af:
// `python3 -c "import os; os.system('tee *')"` is a glob after all). The other interpreters (perl, ruby, php, lua,
// awk, ...) keep the strict reading whatever their code says (fail closed).
// INSTRFILES1104 A, closing decision (Samu 69992/69997/70023, Dani 70000): the deny list of call shapes below was
// bypassed round after round, so the python decision is a CLOSED ALLOWLIST, made by scripts/hooks/py-inline-data.py
// with the real python ast: every python invocation must show its code (-c, a heredoc), and that code may import only
// measured modules, reach only measured module attributes, name only allowed builtins, no private name, no frame or
// code attribute, no dunder but __name__/__main__/__file__/__tests__, no format_map, .format only on a literal, and no
// pattern-expanding or directory-walking API. Anything it cannot show or parse is strict. The node family gets no data
// exception (computed member access and .constructor cannot be closed cheaply). The regexes below stay as a first,
// cheaper layer: any hit is strict without starting python.
const PY_FAMILY = new Set(['python', 'pypy'])
const NODE_FAMILY = new Set(['node', 'nodejs', 'deno', 'bun'])
const PY_DATA_CHECK = join(dirname(fileURLToPath(import.meta.url)), 'py-inline-data.py')
// /usr/bin/python3: a path the same OS user cannot plant a stand-in at (a PATH lookup could find one). -I -S: no user
// site, no environment, no site-packages start-up code.
const PY_DATA_PYTHON = '/usr/bin/python3'
// "data", or "strict <reason>"; no interpreter, a timeout or a crash is strict too (the develop reading).
export function pythonDataVerdict(command) {
  if (!existsSync(PY_DATA_PYTHON)) return 'strict no-python'
  const r = spawnSync(PY_DATA_PYTHON, ['-I', '-S', PY_DATA_CHECK], { input: String(command ?? ''), encoding: 'utf8', timeout: 5000, maxBuffer: 1 << 16 })
  const out = r.status === 0 && typeof r.stdout === 'string' ? r.stdout.trim() : ''
  return out === 'data' || out.startsWith('strict ') ? out : `strict checker-${r.error ? 'error' : `exit-${r.status}`}`
}
const SHELL_CALL_RX = /\bos\s*\.\s*(?:system|popen|exec\w*|spawn\w*|posix_spawn\w*)\b|\bsubprocess\b|\bpty\s*\.\s*spawn\b|\bcommands\s*\.|\bplatform\s*\.\s*popen\b|\bchild_process\b|\b(?:execSync|execFileSync|spawnSync|execFile|execa)\b|\b(?:exec|spawn|fork)\s*\(|\bshell\s*=\s*True\b|\bshell\s*:\s*true\b|\bDeno\s*\.\s*(?:run|Command)\b|\bBun\s*\.\s*(?:spawn|spawnSync|\$)|\$`|\bzx\b/
// ...and the signs of a HIDDEN call (Samu 69768, Dani 69775): a name built at run time can reach a shell without any of
// the words above, so these count as a shell call too (fail closed): __import__, importlib, builtins, ctypes, the
// builtins getattr/vars/globals/locals, and eval/exec/compile wherever the name stands (Samu 69948: always a sign,
// except before a space or tab and a word starting with a letter, the `exec python3 ...` of shell text, or inside a
// longer identifier; an attribute counts too, `x.eval`, `x.exec` (Dani 69959: `global.eval`, `print.__self__.eval`),
// except `.compile`: `re.compile(` is the measured data shape, and running compiled code needs eval/exec anyway),
// new Function / vm.run*, process.binding/dlopen, and a require() or import() whose argument is no string literal.
// Dani's review of e53c1080 (69850): a list of call shapes leaks (`from os import system; system(...)`, `vars(os)[...]`,
// `os.__dict__[...]`, `__builtins__.getattr(...)`). So the rule is the other way round: the code is data only when it
// refers to NO module that can start a process and to NO reflection handle. Any such reference keeps the strict
// reading, whatever is done with it (PROCESS_REF_RX below, and the reflection handles in HIDDEN_CALL_RX).
// Any token, an attribute included (`shutil.os.system`, `asyncio.subprocess`): os, posix, subprocess, pty,
// multiprocessing, asyncio, _posixsubprocess, child_process, sys.modules, and the loaders that run code they are handed
// (pickle, marshal, shelve, runpy) or start a program (webbrowser). Modules whose names are everyday words (platform,
// commands, code, pdb) count when they are imported, the only way to reach them without a handle caught above.
const PROCESS_REF_RX = /\b_?(?:os|posix|subprocess|pty|multiprocessing|asyncio|_posixsubprocess|pickle|marshal|shelve|runpy|webbrowser)\b|\bchild_process\b|\bsys\s*\.\s*modules\b|\bfrom\s+(?:platform|commands|code|pdb)\b|\bimport\s+(?:[\w.]+(?:\s+as\s+\w+)?\s*,\s*)*(?<![.\w])(?:platform|commands|code|pdb)(?!\w)/
const HIDDEN_CALL_RX = /__import__|\bimportlib\b|__builtins__|\bbuiltins\b|\bctypes\b|(?<![.\w$])(?:getattr|vars|globals|locals)\b|(?<![\w$-])(?:eval|exec)(?![\w$])(?![ \t]+[A-Za-z])|(?<![.\w$-])compile(?![\w$])(?![ \t]+[A-Za-z])|__dict__|__globals__|__subclasses__|__bases__|__mro__|__getattribute__|\bglobalThis\b|__code__|__closure__|__func__|\b(?:FunctionType|CodeType|LambdaType|MethodType)\b|\bfrom\s+types\b|\bimport\s+(?:[\w.]+(?:\s+as\s+\w+)?\s*,\s*)*(?<![.\w])types(?!\w)|\bnew\s+Function\b|(?<![.\w$])Function\s*\(|\bvm\s*\.\s*run\w*|\brunIn(?:This|New)?Context\b|\bcompileFunction\b|['"`](?:node:)?vm['"`]|\bprocess\s*\.\s*(?:binding|dlopen)\b|\brequire\s*\(\s*(?!(?:'[^'$]*'|"[^"$]*"|`[^`$]*`)\s*\))|(?<![.\w$])import\s*\(\s*(?!(?:'[^'$]*'|"[^"$]*"|`[^`$]*`)\s*\))/
export function reShellsText(text) {
  const src = String(text ?? '')
  if (/(?:^|[;&|(]\s*)\.\s/.test(src) || /\.(?:shell|system)\b/i.test(src)) return true
  const shellCall = SHELL_CALL_RX.test(src) || HIDDEN_CALL_RX.test(src) || PROCESS_REF_RX.test(src)
  let pyData
  return src.split(/[\s;&|<>()`'"=,{}$]+/).some((w) => {
    if (/^-(?:exec|execdir|ok|okdir)$/i.test(w)) return true
    const name = (w.split('/').pop() ?? '').toLowerCase().replace(/[\d.]+$/, '')
    if (NODE_FAMILY.has(name)) return true
    if (PY_FAMILY.has(name)) {
      if (shellCall) return true
      pyData ??= pythonDataVerdict(src) === 'data'
      return !pyData
    }
    return RESHELL_NAMES.has(name)
  })
}

// GATESCRIPTARG1111 (Samu 75780 A, Boni 75773): `python3 x.py "select count(*) ..."` is a SCRIPT FILE run with a quoted
// argument. The shell never expands a glob in quotes, and the script's own code is not seen by this gate (the stated limit:
// a script can write any path itself, it needs no glob for it), so the quoted argument's glob characters are data, as
// they are for sqlite3. Such a segment is left out of the re-shell reading; the rest of the command is read as before.
// Narrow on purpose: only python (any version) and node by their bare or system-dir name, only the harmless python flags
// before the script, a script word that is a plain name (no `-`, no glob, no `$`), no `$` in any word (an unquoted
// expansion is split and globbed by the shell), and no heredoc body. Inline code (-c, -e, -p, --eval, -m, stdin `-`),
// bun/deno (their `run` goes to package scripts) and the shell family stay strict; an UNQUOTED glob still counts
// (unquotedBareGlob), since the shell expands it before the script starts.
const SCRIPT_PY_RX = /^(?:python(?:\d+(?:\.\d+)*)?|pypy\d*)$/
const SCRIPT_NODE_RX = /^(?:node|nodejs)$/
const PY_SCRIPT_FLAGS = new Set(['-I', '-S', '-B', '-u', '-E', '-s', '-O', '-OO', '-q'])
// DBGATEEXPR1212 A1 (owner decision, Marveen 98247; Dani 42943): with quotedExpansions, an argument may hold an
// expansion inside double quotes (`"A$r:S$r"`, `"$(cat rows.json)"`); an unquoted one, and any `$` in the command or
// the script word, still makes it no script-file run.
export function scriptFileRun(words, quotedExpansions = false) {
  if (!words || !words.length || words.some((w) => w.dollar || (!quotedExpansions && String(w.value).includes('$')))) return false
  const name = commandName(words)
  const py = SCRIPT_PY_RX.test(name)
  if (!py && !SCRIPT_NODE_RX.test(name)) return false
  let i = 1
  for (; i < words.length && String(words[i].value).startsWith('-'); i++) {
    if (!py || !PY_SCRIPT_FLAGS.has(words[i].value)) return false
  }
  const script = i < words.length ? String(words[i].value) : ''
  return script !== '' && !/[*?[{$]/.test(script) && !isStdinPath(script)
}
// SCRIPTRUN1223: `... | node /dev/stdin` runs the text of the pipe, not a file. Everything under /dev and /proc, and the names of the
// descriptor files after a `cd /dev`.
const isStdinPath = (script) => /^\/(?:dev|proc)\/|\/(?:stdin|\d+)$/.test(resolve('/', script))
// SCRIPTRUN1223: `bash x.sh ... | python3 -c '...'`: the shell runs a file here too and reads none of the command's text as code. A shell
// script may expand an argument again, source a file or run its stdin, so reShellText asks more of it than of python and node.
const SHELL_FILE_NAMES = new Set(['bash', 'sh', 'zsh', 'dash'])
function shellFileRun(words) {
  const script = words[1]?.value ?? ''
  return SHELL_FILE_NAMES.has(commandName(words)) && /^[^-+]/.test(script) && !isStdinPath(script)
}
// The script a segment runs from a file, also behind a wrapper (`timeout 80 python3 x.py`), or null. An assignment, an `env -S` text and an
// `env -C` directory keep the segment strict, and so does a shell script unless [shellToo].
function fileRunScript(words, shellToo) {
  if (!words || words.some((w) => w.dollar || w.value.includes('$'))) return null
  const { rest, assigns, splits, chdirs } = unwrapRun(words)
  if (assigns.length || splits.length || chdirs.length || !(scriptFileRun(rest) || (shellToo && shellFileRun(rest)))) return null
  return basename(rest.slice(1).find((w) => !w.value.startsWith('-')).value)
}
// Can this segment put the command's text into a file? All but a `cd` or a plain reader without a redirect and inline python that opens nothing
// (a sqlite connect creates its file).
function mayWriteFile(seg) {
  const words = shellWords(seg.own)
  if (!words?.length || seg.bodies?.length || words.redirects.some((r) => r.value !== '/dev/null')) return true
  const name = commandName(words)
  return !(READERS.has(name) || isReadOnlyFsCommand(words, name) || (SCRIPT_PY_RX.test(name) && !scriptFileRun(words) && !/open|connect/i.test(seg.own)))
}
// The command text the re-shell reading sees: every segment but the script-file runs above (unsplittable: the whole text). The whole is
// read when the text a script runs may be this command's own: a python or node script the rest names, when the rest also holds a sign of a
// shell call (`printf '...child_process...' > t.js; node t.js`), or a start-up variable (BASH_ENV). A shell script is left out only when
// no script in the command gets a glob or a pipe and nothing else in it can write a file.
export function reShellText(cmd, root = INSTALL_ROOT) {
  const segs = shellSegments(cmd, { surface: 'security', projectRoot: root })
  if (!segs) return cmd
  const run = (seg, shellToo) => (seg.bodies?.length ? null : fileRunScript(shellWords(seg.own), shellToo))
  const fed = (k) => /^\|&?$/.test(segs[k - 1]?.sep ?? '')
  const quiet = segs.every((seg, k) => (run(seg, true) && !fed(k) && !/[*?[{]/.test(seg.own)) || !mayWriteFile(seg))
  const scripts = segs.map((seg) => run(seg, quiet))
  if (!scripts.some(Boolean)) return cmd
  const kept = segs.filter((_, k) => !scripts[k]).map((seg) => [seg.own, ...(seg.bodies ?? [])].join('\n')).join('\n')
  const plain = kept.replace(/['"\\]/g, '')
  const callsShell = SHELL_CALL_RX.test(kept) || HIDDEN_CALL_RX.test(kept) || PROCESS_REF_RX.test(kept.replace(/-os\b/g, '')) // `10-os` is a Hungarian suffix
  return (callsShell && scripts.some((name) => name && plain.includes(name))) || plain.split(/\W+/).some((w) => STARTUP_VARS.has(w)) ? cmd : kept
}

// GATENARROW1222: one shell anywhere made the whole command strict: the `.*` of a `sed -i` on a note was a glob because of
// the `bash scripts/x.sh note.txt` beside it. A quoted glob gets from one pipeline into the shell of another only through
// something that carries it: a variable, a function, a loop, a file, code on stdin. So a command is read pipeline by
// pipeline only when EVERY segment is one of these: a plain reader; `sed -i` with substitutions and deletes (no `e`, no
// `w`) on a .md or .txt; a shell, python or node on a script file, fed by nothing. Returns the last kind's indexes (their
// own pipeline stays strict, and what follows in it only reads), or null: the whole command is read as before.
const SED_EDIT_RX = /^(?:\s*(?:(?:\d+|\$|\/(?:[^/\\]|\\.)*\/)\s*)?(?:d|s([^\w\s\\])(?:(?!\1)[^\\]|\\[\s\S])*\1(?:(?!\1)[^\\]|\\[\s\S])*\1[gpIi\d]*)\s*(?:;|$))+$/
function scriptRunsApart(segs) {
  const runs = new Set()
  for (const [i, seg] of segs.entries()) {
    const words = shellWords(seg.own)
    if (!words?.length || seg.bodies.length || words.redirects.some((r) => r.value !== '/dev/null')) return null
    const name = commandName(words)
    if (READERS.has(name) || isReadOnlyFsCommand(words, name)) continue
    const [, first, script] = words.map((w) => w.value)
    if (words.some((w) => w.dollar || w.dqDollar)) return null
    if (name === 'sed' && first === '-i' && SED_EDIT_RX.test(script ?? '') && words.length > 3
      && words.slice(3).every((w) => /^[^-*?[\]~$][^*?[\]~$]*\.(?:md|txt)$/.test(w.value))) continue
    if (!(SHELL_RUNNERS.has(name) || SCRIPT_PY_RX.test(name) || SCRIPT_NODE_RX.test(name)) || !/^[^-*?[\]~$][^*?[\]~$]*\.(?:sh|py|m?js)$/.test(first ?? '')
      || seg.own.includes('<') || (i > 0 && /^\|&?$/.test(segs[i - 1].sep))) return null
    runs.add(i)
  }
  return runs
}

// INSTRFILES1104 A: the text a glob reading sees when no program in the command re-runs text as shell code
// (reShellsText false). The shell never expands a glob inside quotes, nor in a heredoc body (a body is data for the
// program it feeds), so their glob characters are literal: they are replaced by `_`, and the word is then read as the
// literal name it is. Fail closed, the text is returned unchanged: an unterminated quote, a "..." span or a body holding
// a command substitution or a backtick (it runs, and its globs expand). A word of glob characters only (`*`, `./*`) is
// left as it is: whether a quoted one may skip a noBareGlob entry stays the #2514 rule (bareGlobQuoted, the caller's
// own project dir only); this literal reading is for the other glob words (`/**`, `*/`, `x[0]`) of quoted code and data.
const GLOB_CHARS_G = /[*?[{]/g
const literalWords = (span) => span.replace(/[^\s;&|<>()'"`=,:{}]+/g, (tok) => (/^(?:\.\/)*[*?]+$/.test(tok) ? tok : tok.replace(GLOB_CHARS_G, '_')))
export function literalQuotedGlobs(text) {
  const s = String(text ?? '')
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '\\') { out += s.slice(i, i + 2); i++; continue }
    if (c === "'" || (c === '$' && s[i + 1] === "'")) {
      let j = c === '$' ? i + 2 : i + 1
      while (j < s.length && s[j] !== "'") j += c === '$' && s[j] === '\\' ? 2 : 1
      if (j >= s.length) return s
      out += literalWords(s.slice(i, j + 1))
      i = j
      continue
    }
    if (c === '"') {
      let j = i + 1
      while (j < s.length && s[j] !== '"') j += s[j] === '\\' ? 2 : 1
      if (j >= s.length) return s
      const span = s.slice(i, j + 1)
      if (/\$\(|`/.test(span)) return s
      out += literalWords(span)
      i = j
      continue
    }
    out += c
  }
  return out
}
export function literalHeredocBody(body) {
  const b = String(body ?? '')
  return /\$\(|`/.test(b) ? b : literalWords(b)
}

// A pattern entry against a resolved path key (CPDESTDIR1104, Dani B1): 'exact' when every segment matches (`*`
// matches one non-empty segment), 'under' when the entry is a directory and the key lies below a match, 'ancestor'
// when the key is a strict prefix of the pattern (a directory on the way to a match), else null. Every nameForms()
// form of the key is read against the same form of the pattern (the real path, its case folds).
export function patternRel(key, t) {
  if (ownedByCaller(t, key)) return null
  let best = null
  for (let i = 0; i < key.length; i++) {
    const K = normalizePathSegments(key[i])
    const T = normalizePathSegments(t.key[i] ?? t.key[0])
    const n = Math.min(K.length, T.length)
    let ok = true
    // `*` alone: any one non-empty segment; a segment with a glob character (CHANSTATEWRITE1104): matched as a glob
    for (let x = 0; x < n && ok; x++) ok = T[x] === '*' ? K[x] !== '' : GLOB_CHAR_RX.test(T[x]) ? K[x] !== '' && globMatchesName(T[x], K[x]) : T[x] === K[x]
    if (!ok) continue
    if (K.length === T.length) return 'exact'
    if (K.length > T.length) { if (t.dir) return 'under'; continue }
    best = 'ancestor'
  }
  return best
}
function patternExact(key, t) { return patternRel(key, t) === 'exact' }
function cpOnlyReadsProtected(words, ctx) {
  const vals = words.slice(1).map((w) => w.value)
  const operands = []
  let opts = true
  for (const v of vals) {
    if (opts && v === '--') { opts = false; continue }
    if (opts && v.startsWith('-')) {
      if (/^-[A-Za-z]*[lst]/.test(v) || /^--(?:link|symbolic-link|target-directory)/.test(v)) return false
      continue
    }
    operands.push(v)
  }
  if (operands.length < 2) return false
  const dest = operands[operands.length - 1]
  const d = classifyWord(dest, ctx)
  if (d == null) return true
  if (d !== 'ancestor') return false
  // a destination ABOVE a protected path (`cp x .` in one's own agent dir): each copy's own landing place must be free
  // (`cp ~/.claude/settings.json .claude/` would land on the agent's own settings)
  const destAbs = dest.startsWith('/') ? dest : resolve(ctx.cwd ?? process.cwd(), expandHome(dest))
  return operands.slice(0, -1).every((src) => classifyWord(join(destAbs, basename(src.replace(/\/+$/, ''))), ctx) == null)
}

// Strictly below $HOME ($HOME itself is not: `rsync x/ ~/` and `cd ~ && tar -xf` stay a stated limit, Samu 68214 D3).
function belowHome(key) {
  const hk = pathKey(homedir())
  return underKey(key, hk) && !sameKey(key, hk)
}
const UNRESOLVED_RX = /\$\{[^}]*\}|\$\(|\$[A-Za-z_]\w*|\$[0-9@*#?$!-]|[`\u0000\u0003]/

// Every path-like word of a text: split on shell and code punctuation, in every
// spelling scheduleSurfaceVariants reads (quotes removed, escapes decoded, string
// concatenation glued). Once with , and {} as separators (code: open('x','w')),
// once without (a brace-expansion word stays whole).
function expandCallerVars(text, ctx = {}) {
  let src = String(text)
  if (ctx.configDir) src = src.replace(/\$\{CLAUDE_CONFIG_DIR\}|\$CLAUDE_CONFIG_DIR(?!\w)/g, String(ctx.configDir))
  if (ctx.projectDir) src = src.replace(/\$\{CLAUDE_PROJECT_DIR\}|\$CLAUDE_PROJECT_DIR(?!\w)/g, String(ctx.projectDir))
  src = withInherited(src, ctx)
  // DBGATEEXPR1212 D1 (Dani 42943, Samu 42945): $PWD / ${PWD} is the directory the segment runs in, as F2 reads it, but
  // only when that directory is known (no lost cd, no second possible directory) and the command never names PWD
  // otherwise (ctx.pwdFree: no assignment, read, export, for or nameref of it). Else it stays unresolved: the closed side.
  // An unbraced $PWD only where nothing can continue the expansion (Samu 42968): zsh reads `$PWD:h` as the parent and
  // `$PWD[1,N]` as a slice, so after it only a slash, a quote, a space, a separator or the end.
  if (ctx.pwdFree === true && ctx.cwd && !ctx.cwdLost && !ctx.altCwd) {
    src = src.replace(/\$\{PWD\}|\$PWD(?=$|[/"'\s;&|<>)`])/g, () => String(ctx.cwd))
  }
  return src
}
// INHERITEDENV1227 (Marveen 20239): the Bash tool starts a new shell per command, so a name the command does not set is
// either inherited from the agent's environment (the one the gate runs with: TELEGRAM_STATE_DIR, TMPDIR, ...) or empty.
// An inherited name the command never sets or changes is read with its real value, as $CLAUDE_CONFIG_DIR is above (a
// write to `"$TELEGRAM_STATE_DIR/../settings.json"` names that path). Only a plain `$NAME` / `${NAME}` (no `:` modifier,
// no index) and an absolute one-line value (a glob in it is read by the glob rules as written); PWD and OLDPWD are the
// segment's directory (below), CLAUDE_CONFIG_DIR / CLAUDE_PROJECT_DIR the caller's (above), HOME the gate's homedir().
// A name the command sets or changes anywhere keeps its earlier reading.
const INHERITED_SKIP = new Set(['PWD', 'OLDPWD', 'CLAUDE_CONFIG_DIR', 'CLAUDE_PROJECT_DIR', 'HOME'])
const INHERITED_REF_RX = /\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)(?![\w:[])/g
function withInherited(src, ctx) {
  const env = ctx.env ?? process.env
  // the whole command (installFileDeny sets it; a word read alone does not show where it stands)
  const whole = ctx.cmdText ?? ctx.closedText ?? null
  if (whole === null) return src
  return src.replace(INHERITED_REF_RX, (m, a, b) => {
    const name = a ?? b
    if (INHERITED_SKIP.has(name) || !Object.prototype.hasOwnProperty.call(env, name)) return m
    const v = String(env[name] ?? '')
    if (!v.startsWith('/') || /[\n\0]/.test(v) || otherSetter(name, whole)) return m
    return v
  })
}
// D1: a PWD that is not a plain `$PWD` / `${PWD}` reference (`PWD=`, `read PWD`, `${PWD/x/y}`, `declare -n r=PWD`)
const PWD_NAMED_RX = /(?<![A-Za-z0-9_])PWD(?![A-Za-z0-9_])/
const pwdOnlyRead = (text) => !PWD_NAMED_RX.test(String(text).replace(/\$\{PWD\}|\$PWD(?![A-Za-z0-9_])/g, ''))
// D1 (Dani 42969/42972): every $PWD in the command is expanded by the OUTER shell. A $PWD in single quotes (also
// `$'...'`), an escaped `\$PWD`, or one in a heredoc body is expanded by another shell, perhaps in another directory
// (`env -C DIR sh -c '... $PWD ...'`, `tmux new-window -c DIR '...'`): then no $PWD of the command is resolved.
function pwdOuterOnly(text) {
  if (!/PWD/.test(String(text))) return true
  // Samu 42983: the scan below does not know comments (a quote character in one turns its pairing around) or the
  // `\'` escape of an ANSI-C `$'...'`. The gate's own reader (maskInertLiterals) finds the comments: with one, with an
  // ANSI-C quote, or with text that reader cannot read, no $PWD is resolved (the closed side).
  const comments = []
  if (/\$'/.test(String(text)) || maskInertLiterals(String(text), null, true, comments) === null || comments.length > 0) return false
  // a heredoc body is read without the quote scan: a PWD in any body (or an unclosed heredoc) resolves none
  const s = withoutHeredocs(text)
  if (s === null || (s.match(/PWD/g) ?? []).length !== (String(text).match(/PWD/g) ?? []).length) return false
  const isPwd = (i) => s.startsWith('${PWD}', i) || (s.startsWith('$PWD', i) && !/[A-Za-z0-9_]/.test(s[i + 4] ?? ''))
  const st = ['c']
  for (let i = 0; i < s.length; i++) {
    const ch = s[i], top = st[st.length - 1]
    if (top === 's') { if (ch === "'") st.pop(); else if (isPwd(i)) return false; continue }
    if (ch === '\\') { if (isPwd(i + 1)) return false; i++; continue }
    if (top === 'd') {
      if (ch === '"') st.pop()
      else if (ch === '$' && s[i + 1] === '(') { st.push('c'); i++ }
      else if (ch === '`') st.push('b')
      continue
    }
    if (ch === "'") st.push('s')
    else if (ch === '"') st.push('d')
    else if (ch === '`') { if (top === 'b') st.pop(); else st.push('b') }
    else if (ch === '(') st.push('c')
    else if (ch === ')' && top === 'c' && st.length > 1) st.pop()
  }
  return true
}
// DBGATEEXPR1212 B1 (Dani 42943, Samu 42945): a tmux -t value is a target session, window or pane, never a file tmux
// opens, so it is no path (`tmux capture-pane -p -t "agent-$a"`, also inside a `$(...)`). Only a -t among the flags
// right after the subcommand (a send-keys key after its first key is text, it stays), and only a value that runs
// nothing: a bare word or a double-quoted one of plain text and plain variables (no `$(`, backtick, quote or
// parenthesis). Every other tmux word stays (the send-keys text, the pipe-pane command, a buffer file, a redirect).
// Only when the command gives `tmux` no other meaning (ctx.tmuxPlain), and only where the gate's own segment reader
// puts tmux first in a segment (Dani 42969, Samu 42977): shellSegments splits the command line (quotes, ANSI-C,
// comments, a line continuation), liveSubstitutions gives each command substitution's text, read the same way as a
// command line of its own, and the head below is anchored at the segment's start. A segment that starts with a
// control word or a parenthesis is read by the gate's callers as its body, which starts with the command. A line the
// reader cannot read, or a segment whose text is not found as written (a joined line continuation), keeps every word.
// As another program's argument (`cp a tmux x -t DIR`) or behind a wrapper (`sudo`, `env`) the -t value stays a word.
const TMUX_HEAD_RX = /^((?:(?:\/usr(?:\/local)?|\/opt\/homebrew)\/bin\/)?tmux[ \t]+[a-z][a-z-]*(?:[ \t]+-[A-Za-z0-9]+)*?[ \t]+-t[ \t]+)("(?:[^"\n`\\$()']|\$[A-Za-z_]\w*|\$\{[A-Za-z_]\w*\})*"|[^\s;&|()`"'<>\\\u0000]+)/
function tmuxSegmentBlanked(own) {
  const m = TMUX_HEAD_RX.exec(own)
  // a value that stands for a command substitution (its placeholder) runs that command: it stays
  if (!m || /GATESUBST\d+X/.test(m[2])) return own
  return m[1] + 'TMUXTARGET' + own.slice(m[0].length)
}
// A piece the segment reader cut inside a command substitution (`pid=$(tmux ... -t x` before a `|` inside it) is read
// with that substitution closed: the closing `)` or backtick is put back for the reading and taken off again.
function tmuxTargetsBlanked(text, depth = 0) {
  const s = String(text)
  if (!s.includes('tmux') || depth > 8) return s
  const once = tmuxTargetsBlankedOnce(s, depth)
  if (once !== s || !/\$\(|`/.test(s)) return once
  for (const close of [')', '))', '`']) {
    const r = tmuxTargetsBlankedOnce(s + close, depth)
    if (r !== s + close && r.endsWith(close)) return r.slice(0, -close.length)
  }
  return once
}
function tmuxTargetsBlankedOnce(text, depth) {
  let s = String(text)
  // Each live command substitution (liveSubstitutions: not one in single quotes or a quoted heredoc) is read as a
  // command line of its own, then stands in as one placeholder word while the segment reader reads the line around it:
  // a substitution inside double quotes or an arithmetic `$((...))` would make the whole line unreadable to it. A
  // substitution is handled only when every place its spelling occurs is a live one (a loop may spell the same one
  // twice); a spelling that also stands in single quotes or inside another substitution is left as written (the
  // closed side). A placeholder-like word the command itself holds is never blanked as a -t value, and putting the
  // spellings back only adds substitution text, so it cannot hide a word.
  const masks = []
  const live = liveSubstitutions(s)
  const seen = new Set()
  const occurrences = (str, part) => str.split(part).length - 1
  for (const inner of live) {
    if (seen.has(inner)) continue
    seen.add(inner)
    const forms = [['$(', ')'], ['`', '`']].map(([o, c]) => [o, c, o + inner + c])
    const liveCount = live.filter((x) => x === inner).length
    if (forms.reduce((n, f) => n + occurrences(s, f[2]), 0) !== liveCount) continue
    const blanked = inner.includes('tmux') ? tmuxTargetsBlanked(inner, depth + 1) : inner
    for (const [o, c, spelled] of forms) {
      if (!s.includes(spelled)) continue
      const token = `GATESUBST${masks.length}X`
      masks.push([token, o + blanked + c])
      s = s.split(spelled).join(token)
    }
  }
  const unmask = (x) => masks.reduceRight((acc, [token, spelled]) => acc.split(token).join(spelled), x)
  let segs
  try { segs = shellSegments(s) } catch { segs = null }
  if (!Array.isArray(segs)) return unmask(s)
  let out = ''
  let from = 0
  for (const seg of segs) {
    const own = String(seg?.own ?? '')
    const at = own ? s.indexOf(own, from) : -1
    // a segment not found as written (a line continuation) ends the masking: a later segment's text could otherwise be
    // found inside its arguments, and the mask would land there
    if (at < 0) break
    out += s.slice(from, at) + tmuxSegmentBlanked(own)
    from = at + own.length
  }
  return unmask(out + s.slice(from))
}
// B1: the command gives `tmux` no other meaning (a function, alias or hash entry named tmux, or a PATH set)
const TMUX_REDEF_RX =/(?:^|[\s;&|(])(?:function\s+tmux(?=[\s({])|tmux\s*\(\s*\))|\balias\s+(?:-\w+\s+)*['"]?tmux['"]?=|\bhash\s+(?:-\w+\s+\S+\s+)*['"]?tmux(?![\w-])|(?:^|[\s;&|(])PATH\+?=/
// GATEFALSEDENY1224: a `file:` address is one word. Its path runs to the first `?`, `#` or zero byte (`%00`), behind an empty host or
// `localhost`, and holds no pattern. The paths are read beside the other words of the text, never in place of one.
const FILE_ADDRESS_RX = /file:(?:\/\/(?:localhost)?(?=\/))?([^\s;&|<>()'"`?#\u0000]+)/gi
const fileAddressPaths = (variant) => [...variant.matchAll(FILE_ADDRESS_RX)].map((m) => literalWords(m[1].split('%00')[0])).filter(Boolean)
function pathWords(text, ctx = {}) {
  const out = new Set()
  // PLUGINCODEWRITE1104 (E4): the caller's own CLAUDE_CONFIG_DIR / CLAUDE_PROJECT_DIR are known (the hook's opts), so
  // `$CLAUDE_CONFIG_DIR/settings.json` is read as that path, not as an unresolved word (it passed before: #2494's gap)
  // GATEKDOC1222: the pattern of `${X% *}` or `${X#* }` cuts X's value and names no file, so it is read as `${X}`: split at its
  // space, its `*` was a glob of its own. A pattern with a slash, a quote or an expansion keeps the earlier reading.
  const src = expandCallerVars(String(text ?? '').replace(/\$\{HOME\}|\$HOME(?!\w)/g, homedir()), ctx)
    .replace(/(\$\{[A-Za-z_]\w*)(?:%%?|##?)[^\n{}$`'"\\/]*\}/g, '$1}')
    // DLGATEHOLES1223: a default or an alternative (`${X:-<path>}`, `${X+<path>}`) is read as `${X:=<path>}` is: the sign
    // would stay on the path as its first letter
    .replace(/(\$\{(?:\([^()]{0,80}\))?[=~^#]*\w+(?:\[[^\]]{0,80}\])?:?)[-+]/g, '$1=')
  // DBGATEEXPR1212: a command substitution (`$(` or a backtick) leaves CUT_SUBST on the word the split below ends
  // there, so that word still shows an expansion (a `$` alone, such as a regex's end anchor, does not). Only an OPENING
  // backtick marks: the word before a closing one is inside the substitution (`tee *` there stays a glob word)
  let tick = 0
  const marked = src.replace(/\\`|\$\(|`/g, (m) => m === '\\`' ? m : m === '`' && tick++ % 2 === 1 ? m : CUT_SUBST + m.slice(-1))
  for (const v of scheduleSurfaceVariants(marked)) {
    for (const t of v.replace(/\}\/[^\s'"`]*/g, oneLevel).split(/[\s;&|<>()'"`=,:{}]+/)) if (t) out.add(t)
    for (const t of v.split(/[\s;&|<>()'"`=]+/)) if (t) out.add(t)
    for (const t of fileAddressPaths(v)) out.add(t)
  }
  // DBGATEEXPR1212 (Dani 42388): the word as the shell joins it, where a substitution and the quotes do not end it
  // (`$S/$(true)name`, `"$S"/"$X"name`): a substitution is one opaque expansion, a quote or a backslash ends a `$NAME`
  // (Dani 42399); only a word with an expansion is added
  const joined = src.replace(/\$\((?:[^()]|\([^()]*\))*\)|`[^`]*`/g, '\u0000s\u0000')
    .replace(/\$([A-Za-z_]\w*)(?=["'\\])/g, '$${$1}').replace(/["']/g, '').replace(/\\(.)/g, '$1')
  for (const t of joined.split(/[\s;&|<>]+/)) if (t && UNRESOLVED_RX.test(t)) out.add(t)
  return [...out]
}

// WRITEGATERELPATH1115: is the current directory one that HOLDS a protected path (an ancestor of one, or inside a
// protected directory)? From there a relative word can name the path without any path-like spelling (a bare name).
// Cached per target list and directory.
const holdsCache = new WeakMap()
function cwdHoldsTarget(ctx) {
  if (!ctx.cwd) return false
  const { list } = installTargets(ctx.root, ctx.subAgent === true, ctx.projectDir, ctx.configDir)
  let byCwd = holdsCache.get(list)
  if (!byCwd) holdsCache.set(list, (byCwd = new Map()))
  const cwd = resolve(String(ctx.cwd))
  if (!byCwd.has(cwd)) {
    const key = pathKey(cwd)
    byCwd.set(cwd, list.some((t) => (t.pattern ? ['ancestor', 'exact', 'under'].includes(patternRel(key, t)) : underKey(t.key, key) || (t.dir && underKey(key, t.key)))))
  }
  return byCwd.get(cwd)
}

// WRITEGATERELPATH1115: a relative word after a change to an unknown directory. It may be read from any directory, so it
// is compared with every protected path's TAIL: the word's segments as the last segments of the path ('unresolved', read
// as the path itself), as a run of its segments (an 'ancestor'), or a protected directory's tail followed by more ('under').
function lostCwdRel(word, list) {
  const W = normalizePathSegments('/' + word).filter((x) => x !== '' && x !== '.')
  if (!W.length || W.includes('..')) return W.length ? 'unresolved' : null
  let best = null
  for (const t of list) {
    if (t.pattern) continue
    const T = normalizePathSegments(t.abs).filter((x) => x !== '')
    for (let start = 0; start < T.length; start++) {
      const n = Math.min(W.length, T.length - start)
      let ok = true
      for (let i = 0; i < n && ok; i++) ok = nameForms(W[i]).some((f) => f.toLowerCase() === T[start + i].toLowerCase())
      if (!ok) continue
      if (start + W.length === T.length) return 'unresolved'
      if (start + W.length > T.length) { if (t.dir) return 'under'; continue }
      best = 'ancestor'
    }
  }
  return best
}

function isCandidate(word, ctx) {
  if (GLOB_CHAR_RX.test(word) || UNRESOLVED_RX.test(word) || word.includes(CUT_SUBST)) return true
  if (ctx.cwdLost && !word.startsWith('/') && !word.startsWith('~')) return true
  if (ctx.cwdInsideDir && !word.startsWith('/') && !word.startsWith('~')) return true
  if (!word.startsWith('/') && !word.startsWith('~') && cwdHoldsTarget(ctx)) return true
  if (PATH_LIKE_RX.test(word)) return true
  const root = basename(ctx.root).toLowerCase()
  return nameForms(word).some((f) => f.split('/').some((s) => TARGET_SEGMENT_NAMES.has(s) || s === root))
}

// DBGATEEXPR1212: a word with an expansion this gate cannot resolve may name a protected path through the literal text
// BEFORE and BETWEEN its expansions too, not only through the text after the last one (the tail rule in classifyWord).
// Every expansion is read as any text, the literal parts in their order, the first one from the word's directory; when
// a protected path can be spelled that way, the word is unresolved. These shapes name no path here (stated limits,
// tested as passing): a literal text with no letter or digit; a head that is only a directory with no named literal
// after it (the whole name is in the expansion, as in a word of one expansion); a word that starts with an
// expansion and has no `/` in its literal text, and a name that starts with an expansion after a directory that names
// nothing (`$S/$f.json`) (in both, the name's start is in the expansion). A protected DIRECTORY counts only
// when the head lies in it. An expansion is not followed (an assignment in the same command neither): the closed side.
const CUT_SUBST = '$\u0002'
const EXPR_SPLIT_RX = new RegExp(`${UNRESOLVED_RX.source}|\\$\u0002`, 'g')
const rxLit = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const named = (l) => /[A-Za-z0-9]/.test(l)
function exprMayName(w, ctx, list) {
  // a NUL-fenced marker (an opaque `$(...)` the segment reader replaced) is one expansion, its name is no literal; a
  // command substitution's own text (to its end, or the word's) is no literal either
  const lits = w.replace(/\u0000[^\u0000]*\u0000/g, '\u0000').replace(/`[^`]*(?:`|$)/g, '`')
    .replace(/\$\((?:[^()]|\([^()]*\))*(?:\)|$)/g, '$(').split(EXPR_SPLIT_RX)
  if (lits.length < 2 || !lits.some(named)) return false
  const head = lits[0]
  const headDirOnly = head !== '' && /(?:^|\/)\.{0,2}$/.test(head)
  if (headDirOnly && !lits.slice(1).some(named)) return false
  if (head === '' && !lits.some((l) => l.includes('/'))) return false
  // the name starts with an expansion and the directory before it names nothing (`$S/$f.json`): the name's start is in
  // the expansion, as above; unless the name read with every expansion empty is a protected path's own base name
  // (`$S/${X}<protected name>`: an empty value writes that very name, Dani 42388)
  const lastDir = lits.findLastIndex((l) => l.includes('/'))
  if (lastDir >= 0 && lits[lastDir].endsWith('/') && !lits.slice(0, lastDir + 1).some(named)) {
    const name = lits.slice(lastDir + 1).join('').toLowerCase()
    if (!list.some((t) => t.abs.split('/').pop().toLowerCase() === name)) return false
  }
  let headAbs = null
  if (head.startsWith('/')) headAbs = head
  else if (head !== '' && ctx.cwd && !ctx.cwdLost) headAbs = resolve(ctx.cwd, head) + (headDirOnly ? '/' : '')
  const start = headAbs != null ? '^' + rxLit(headAbs) : head === '' ? '^' : '^(?:[\\s\\S]*/)?' + rxLit(head)
  const rx = new RegExp(start + lits.slice(1).map((l) => '[\\s\\S]*' + rxLit(l)).join('') + '$', 'i')
  const headSegs = headAbs != null ? headAbs.split('/') : null
  const tailSegs = lits[lits.length - 1].split('/')
  for (const t of list) {
    let forms = [t.abs, ...t.key]
    if (t.pattern) {
      // a `*` segment of the entry: the word's own segment at that place when it has one (from the start, then from the
      // end), else any name (an expansion can spell it)
      const T = t.abs.split('/')
      forms = [T.map((s, i) => s !== '*' ? s
        : headSegs && i < headSegs.length - 1 ? headSegs[i]
          : headSegs && i === headSegs.length - 1 ? headSegs[i] + 'x'
            : T.length - i <= tailSegs.length - 1 ? tailSegs[tailSegs.length - (T.length - i)] || 'x' : 'x').join('/')]
    }
    for (const f of forms) {
      if (rx.test(f)) return true
      if (t.dir && headAbs != null && headAbs.toLowerCase().startsWith(f.toLowerCase() + '/')) return true
    }
  }
  return false
}

// GATEKDOC1222: a `**` (`***`) segment before another one stands for any number of directories, none too (zsh, bash's
// globstar, python's recursive glob); a word whose only `**` is its last segment is read as before: one level, like `*`.
// Where such a word W lands on a target of n segments: 'exact', 'under', 'ancestor' or null. fits(seg, i): does the word's
// segment match the target's i-th one; at: how many of the target's segments the word may have covered so far.
const ANY_DEPTH_RX = /^\*{2,3}$/
// What is left of `$X/**/f` or `${X}/**/f` without its expansion (`/**/f`) starts nowhere known, so there a `**` stays one
// level; a protected path's own tail after the expansion is read by classifyWord's tail rule.
const oneLevel = (s) => s.replace(/\*{2,3}(?=\/)/g, '*')
function anyDepthRel(W, n, fits) {
  let at = new Set([0])
  let under = false
  for (const seg of W) {
    if (at.has(n)) under = true
    const next = new Set()
    for (const i of at) {
      if (ANY_DEPTH_RX.test(seg)) {
        next.add(i)
        for (let j = i; j < n && fits('*', j); j++) next.add(j + 1)
      } else if (i < n && fits(seg, i)) next.add(i + 1)
    }
    at = next
  }
  if (at.has(n)) return 'exact'
  return under ? 'under' : at.size ? 'ancestor' : null
}

// Where a word lands relative to the protected paths: 'exact' (the path
// itself), 'under' (inside a protected directory), 'ancestor' (a directory at
// or below the install root that contains a protected path), or null.
// 'unresolved': an expansion this gate cannot resolve, followed by a protected
// path's tail (`$WT/.claude/settings.json`): read as that path (fail closed).
// why (optional, DBGATEEXPR1212): set to { expr: true } when only exprMayName made the word unresolved (the deny text then
// leads with the fix: write the path without the expansion).
// DLGATEHOLES1223: `${n:-A}`, `${n:=A}`, `${n+A}`: the word may be A, with what stands around it
// DBGATEOPERAND1226 (Revizor k868 B1-B3): expansions are read inside out, in one pass over the text. An expansion with an
// operand (`-`, `=`, `+`, with or without `:`, after a name, an index or a zsh flag group of any length) gives its word;
// any other expansion inside an expansion gives `fill` ('' for a copy's landing; CUT_SUBST, any text, which exprMayName
// judges: the closed side, in classifyWord and the text search); an outermost expansion without an operand stays as it is, and so does
// an expansion with no closing brace. So `${V1-${V0-st}}ore` and `${X-s${Z}t}ore` read `store`; a zsh name that is an
// expansion (`${${X}:-st}ore`) reads `${:-st}ore` and is judged by the expansion rules.
const OPERAND_BODY_RX = /^(?:\([^)]*\))?[=~^#]*\w+(?:\[[^\]]*\])?:{0,2}[-+=]([\s\S]*)$/
const OPERAND_FLAT_RX = /\$\{(?:\([^()]*\))?[=~^#]*\w+(?:\[[^\]]*\])?:{0,2}[-+=]([^{}]*)\}/g
function resolveOperands(text, fill) {
  const s = String(text)
  if (!s.includes('${')) return s
  const out = ['']
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '$' && s[i + 1] === '{') { out.push(''); i++; continue }
    if (s[i] === '}' && out.length > 1) {
      const body = out.pop()
      const o = OPERAND_BODY_RX.exec(body)
      out[out.length - 1] += o ? o[1] : out.length > 1 ? fill : '${' + body + '}'
      continue
    }
    out[out.length - 1] += s[i]
  }
  let r = out[0]
  for (let k = 1; k < out.length; k++) r += '${' + out[k]
  return r
}
// DBGATEOPERAND1226 (Revizor k868b B4): the closed reading of a text, word by word: every operand expansion is its word
// and every expansion inside an expansion is any text (CUT_SUBST), in the text search as in classifyWord. Each word
// that holds an expansion gives its own reading (no joined text: a glob reader would take a joined text for one word).
function expansionWords(text) {
  const words = []
  let cur = ''
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '$' && text[i + 1] === '{') { depth++; cur += '${'; i++; continue }
    if (ch === '}' && depth > 0) depth--
    else if (depth === 0 && /[\s;&|<>()]/.test(ch)) { if (cur.includes('${')) words.push(cur); cur = ''; continue }
    cur += ch
  }
  if (cur.includes('${')) words.push(cur)
  return words
}
function closedReadings(text) {
  const t = String(text)
  if (!t.includes('${')) return []
  const out = new Set()
  for (const w of expansionWords(t)) {
    const r = resolveOperands(w, CUT_SUBST)
    if (r !== w) out.add(r)
    // Revizor k868c B6: the readings on the way out too, one level of operands at a time, as develop read them
    // (`${X-${Y-a}}ore` is also `${X-a}ore`: when X is set, its value, any text, stands there, not the operand)
    let step = w
    for (let k = 0; k < 64; k++) {
      const next = step.replace(OPERAND_FLAT_RX, '$1')
      if (next === step) break
      step = next
      if (step !== r) out.add(step)
    }
  }
  return [...out]
}

// DBGATECLOSEDWRITE1226 (Marveen 20229/20231, Revizor k868c): the closed rule for a word with an expansion. The rounds
// before it read more and more shapes of an expansion (nested, changing, a variable set earlier) and every round found a
// new one. So the word is read only by where its expansion starts: the literal text before the first expansion (its
// head) gives the directory and the start of the name there. When a protected path can lie below that place (in it, or
// starting with that name), or the place cannot be told (a relative head after a directory change this gate cannot
// follow; `~user`; a `..` after the expansion), the word may name a protected path: 'unresolved'. A place no protected
// path lies below (an agent's own work folder, the session scratch, a directory outside the install with no protected
// file under it) passes.
// What the head may take from the command itself, and nothing more: `$HOME` at the start, and a variable set in the
// command's LEADING run of plain assignments (`S=/abs/dir; D=$S/out; ...`) and changed nowhere after it, read as `$S`,
// `${S}` or with a plain suffix or prefix removed (`${S%/}`). Anything else (read, for, a substitution, an assignment
// later on, in a subshell, a function or a comment, a value with a pattern character, another change) is not known.
// A word with NO head (`"$S/x.out"` with S from outside, `$5/1024` in awk code) is left to the rules above, as before;
// only a changed reading of a leading-run variable (`${P/X/o}`) is read from the cwd. MEASURED (2026-12-26): taking
// every head-less word for a path denied 79 existing tests and real traffic; whether it should be denied is the owner's
// decision (Marveen 20229, "nem dönthető el"), docs/db-write-gate.md.
// MEASURED narrowing on 39 419 real commands (2026-12-27, docs/db-write-gate.md): the rule does not read a quoted
// heredoc body that feeds no shell (withoutQuotedBodies), a piece of a longer word (closedFragment), a `$PWD` word of a
// whole-command scan that changes directory (fromCallerPwd); it follows a cd to a leading-run variable (moveCwd), skips
// a leading `cd <dir> &&` before the leading run, and reads a `..` only where the word has a head.
// Stated limits: a value the command does not show that climbs out of a free place with `..` (`/private/tmp/x/$P`);
// a word that is only an expansion (`cp x "$D"`) or a function's printed output (`cp x $(f)`), as before. An assignment
// word itself is not read by this rule (its value is a word of its own), and a reader is not changed.
const LEAD_ASSIGN_RX = /^\s*(?:export\s+)?([A-Za-z_]\w*)=('[^'$`\\]*'|"(?:[^"\\`]|\\[$"\\])*"|[^\s;&|'"`()<>\\]*)[ \t]*(?:;|&&|\n)/
function otherSetter(name, text) {
  const n = escapeRx(name)
  return new RegExp(String.raw`(?:^|[^\w$])${n}(?:\[[^\]]*\])?\+?=|(?:^|[^\w$])${n}\[|(?:\b(?:read|mapfile|readarray|for|select|getopts|unset|declare|typeset|local|export|readonly|printf|let|eval|source|set)\b|(?:^|[\s;&|(])\.(?=\s))[^;&|\n]*(?:^|[^\w$])${n}\b|\$\{${n}:?[=?]|\(\(\s*${n}`).test(text)
}
export function leadAssignments(cmd) {
  const t = String(cmd)
  const vars = new Map()
  // a leading `cd <literal dir> &&` (or `;`) first: the gate follows that directory change itself (MEASURED: 3 real
  // `cd <work dir> && S=<scratch>; ... $S/x` commands were denied without it)
  const cd = /^\s*cd\s+(?:'[^'$`\\]+'|"[^"$`\\]+"|[^\s;&|'"`$()<>\\]+)\s*(?:&&|;)/.exec(t)
  let i = cd ? cd[0].length : 0
  for (let m; (m = LEAD_ASSIGN_RX.exec(t.slice(i))) && i < t.length && m[0].length;) {
    const raw = m[2]
    const v = raw.startsWith("'") ? raw.slice(1, -1) : raw.startsWith('"') ? raw.slice(1, -1).replace(/\\([$"\\])/g, '$1') : raw
    vars.set(m[1], vars.has(m[1]) ? null : v) // set twice in the run: not known
    i += m[0].length
  }
  const rest = t.slice(i)
  for (const [name, v] of vars) if (v == null || otherSetter(name, rest) || new RegExp(String.raw`\$\{?${escapeRx(name)}\b`).test(v)) vars.delete(name)
  return { vars }
}
// B9: a command that may set a variable from text the gate does not see, in COMMAND POSITION: `eval`, `source`, `.`
// (also `\.`, `'.'`, `"source"`), `trap` (a DEBUG trap runs before every command), `builtin` / `command` / `enable`
// (which may run those), `alias` (MEASURED: with `shopt -s expand_aliases`, an alias defined in the command runs on a
// later line in bash), or a command word that is itself an expansion (E=eval; `$E ...`). As an argument (`cp x .`,
// `grep 'eval' f`) none of them is one.
const HIDDEN_CMD_POS = String.raw`(?:^|[;&|(){}!\n]|\b(?:then|do|else|elif|if|while|until|time)\b)\s*(?:[A-Za-z_]\w*=\S*\s+)*`
const HIDDEN_SETTER_RX = new RegExp([
  HIDDEN_CMD_POS + String.raw`\\?["']?(?:eval|source|trap|builtin|command|enable|alias|\.)["']?(?=[\s;&|)]|$)`,
  HIDDEN_CMD_POS + String.raw`["']?[$\x60]`,
].join('|'))
// read on the text without quoted non-shell heredoc bodies and without the contents of quoted strings (a `{}$` of a
// sed pattern, a "source" in a message); a quoted string that is only a keyword or a dot stays (`'.' f`, `"eval" x`)
const HIDDEN_KEYWORD_RX = /^(?:\.|eval|source|trap|builtin|command|enable|alias)$/
const hiddenSetter = (text) => HIDDEN_SETTER_RX.test(withoutQuotedBodies(String(text))
  .replace(/'([^']*)'|"((?:[^"\\]|\\.)*)"/g, (_m, a, b) => (HIDDEN_KEYWORD_RX.test(a ?? b) ? (a ?? b) : 'Q')))
// The command's own known value of a reference (`$S`, `${S}`, or a literal suffix or prefix removed: `${S%/}`,
// `${S##x}`, with plain text as the pattern, which the shell removes exactly or not at all), or null. Any other change
// (`${S:-x}`, `${S/a/b}`) is not worked out.
const PLAIN_PAT_RX = /^[^*?[\]\\'"$`{}()|&;<>\s]+$/
function knownValue(ref, vars, depth = 0) {
  const m = /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)(?:(%%?|##?)([^}]*))?\})$/.exec(ref)
  if (!m || depth > 8) return null
  let v = vars.get(m[1] ?? m[2])
  if (v == null || GLOB_AT_RX.test(v)) return null // quoted it is a literal name, unquoted a pattern: left as it is
  v = withKnown(v, vars, depth + 1)
  if (!m[3]) return v
  if (EXPANSION_AT_RX.test(v) || !PLAIN_PAT_RX.test(m[4])) return null
  if (m[3][0] === '%') return v.endsWith(m[4]) ? v.slice(0, -m[4].length) : v
  return v.startsWith(m[4]) ? v.slice(m[4].length) : v
}
// a flat reference or a plain removal; not one a zsh modifier or subscript follows (`$P:h`, `$P[3,-1]`,
// `${P}:s/a/b/`): its value is not the variable's
const REF_RX = /(?:\$\{[A-Za-z_]\w*(?:(?:%%?|##?)[^}$`]*)?\}|\$[A-Za-z_]\w*)(?![\w:[])/g
function withKnown(text, vars, depth = 0) {
  if (!vars?.size) return text
  return text.replace(REF_RX, (ref) => knownValue(ref, vars, depth) ?? ref)
}
const EXPANSION_AT_RX = /\$[{(A-Za-z_0-9@*#?$!\u0002-]|`|[\u0000\u0002\u0003]/ // CUT_SUBST is `$` + \u0002
const GLOB_AT_RX = /[*?[{]/
// A piece the word splitter cut from a longer shell word (`//$S/x.html` of `file://$S/x.html`, `/$v/a.py` of
// `"$B"/$v/a.py`): the longer word is read on its own, so the piece is not. Only a piece that starts with `/` and stands
// in the scanned text nowhere but right after a `:` or a closing quote of an expansion (MEASURED: about 25 real commands)
function closedFragment(w, text) {
  if (!text || !w.startsWith('/')) return false
  let from = 0
  let seen = false
  for (let at; (at = text.indexOf(w, from)) >= 0; from = at + 1) {
    seen = true
    const before = text.slice(Math.max(0, at - 160), at)
    if (!/(?:[\w.+-]:|"\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})")$/.test(before)) return false
  }
  return seen
}
// the word is a `$PWD` word the caller's directory was put in for (expandCallerVars): `$PWD<rest>` or `${PWD}<rest>`
// stands in the text (a literal path with the same text is read again by the segments, which hold no cd)
function fromCallerPwd(word, ctx) {
  const t = ctx.closedText
  if (/^["']?\$(?:PWD(?![\w:[])|\{PWD\})/.test(word)) return true
  const cwd = ctx.cwd ? String(ctx.cwd) : ''
  if (!cwd || !word.startsWith(cwd + '/')) return false
  const rest = word.slice(cwd.length)
  return t.includes('$PWD' + rest) || t.includes('${PWD}' + rest)
}
function closedHeadMayName(w, ctx, list, raw = w) {
  // an assignment word (`D=<path>`): its value is read as a word of its own; read whole, a hit on it is taken for the
  // program the segment runs (isExecOf), and the segment passed (measured: `D=<R>/sto$X cat x`)
  if (ctx.closedOff || /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/.test(String(w))) return false
  if (closedFragment(String(w), ctx.closedText)) return false
  // a `$PWD` word in a text that changes directory, read with the caller's directory (the whole-command scans): which
  // directory it names there is the segments' business, where the gate follows the cd; here it has no head (MEASURED:
  // 10 real `cd <dir> && ... $PWD/$t` commands were denied with the caller's directory)
  if (ctx.closedText && DIR_CHANGE_RX.test(ctx.closedText) && fromCallerPwd(String(raw), ctx)) return false
  const vars = ctx.literals?.vars ?? new Map()
  let s = String(w).replace(/^(["']?)(?:\$\{HOME\}|\$HOME(?!\w))/, (_m, q) => q + homedir())
  s = withKnown(s, vars)
  const at = s.search(EXPANSION_AT_RX)
  if (at < 0) {
    const c = classifyWord(s, { ...ctx, literals: null })
    return c === 'exact' || c === 'under' || c === 'unresolved'
  }
  // an option's value (`--out=<path>`) is a path from its `=` on
  const head = s.slice(0, at).replace(/["'\\]/g, '').replace(/^--?[A-Za-z][\w-]*=/, '')
  const rest = s.slice(at)
  // the literal text after the expansion, an operand read as its word: a word with no head is a path only when it
  // has a `/` there (`"$S/x.out"`, `${OUT:-/d}/r.txt`); one without (`$X`, `"${msg//a/b}"`) is no path to this rule
  const shape = resolveOperands(rest, '').replace(/\$\{[^{}]*\}|\$\((?:[^()]|\([^()]*\))*\)|`[^`]*`|\$[A-Za-z_]\w*|\$./g, '')
  const climbs = /(?:^|\/)\.\.(?:\/|$)/.test(shape)
  // MEASURED (grafit, 2026-12-26): a word with no head (`$S/x.out`, `$5/1024` in awk code) is left to the rules above
  // (the protected tail, the empty-expansion reading): taking every such word for a path denied 79 existing tests and
  // real traffic. Owner decision (Marveen 20239): it passes, since the Bash tool's new shell expands an unset name
  // empty; a name of the inherited environment was already put in by expandCallerVars (INHERITEDENV1227).
  if (head === '') {
    // ...except a changed reading of a variable the command's leading run sets (`P=stXre/x; ... ${P/X/o}`): its text is
    // all in the command, so it is relative to the cwd, unless the change itself writes a `/` or a `~` (then any place)
    const ref = /^["']?\$\{([A-Za-z_]\w*)([^}]*)\}/.exec(rest)
    if (!ref || !ref[2] || !vars.has(ref[1])) return false // a plain `${G}` left so holds a pattern: not this rule
    if (climbs || changeWritesPlace(ref[2])) return true
    return placeMayName('./', ctx, list)
  }
  if (climbs) return true // a `..` after the expansion: the place cannot be told (MEASURED: on a head-less word, as in
  // code or heredoc text `$(f)...`, it denied 15 real commands, so it is read only where the word has a head)
  return placeMayName(head, ctx, list)
}
// Does a variable's change bring a place of its own: a replacement (`/pat/rep`, `//`, `/#`, `/%`) or an alternative or
// default word (`+`, `:+`, `-`, `:-`, `=`, `:=`) with a `/` or a `~` in it? A removal, a substring, a case change
// brings no new character.
function changeWritesPlace(op) {
  const rep = /^\/[/#%]?((?:\\.|[^/\\])*)\/([\s\S]*)$/.exec(op)
  if (rep) return /[/~]/.test(rep[2])
  if (/^:?[-+=?]/.test(op)) return /[/~]/.test(op)
  return false
}
function placeMayName(head, ctx, list) {
  if (head === '' || /^~[^/]/.test(head)) return true
  let abs
  if (head.startsWith('/')) abs = head
  else if (head === '~' || head.startsWith('~/')) abs = expandHome(head === '~' ? '~/' : head)
  else if (!ctx.cwd || ctx.cwdLost) return true
  else abs = resolve(ctx.cwd, head || '.') + (head === '' || head.endsWith('/') ? '/' : '')
  const slash = abs.lastIndexOf('/')
  const dir = resolve(abs.slice(0, slash) || '/')
  const start = abs.slice(slash + 1).toLowerCase()
  const dKey = pathKey(dir)
  for (const t of list) {
    if (t.pattern) {
      const r = patternRel(dKey, t)
      if ((r === 'exact' || r === 'under') && t.dir) return true
      if (r !== 'ancestor') continue
      // the pattern's segment right below the place: a glob there may be any name, a plain one must start so
      for (let k = 0; k < dKey.length; k++) {
        const next = normalizePathSegments(t.key[k] ?? t.key[0])[normalizePathSegments(dKey[k]).length]
        if (next == null || GLOB_CHAR_RX.test(next) || next.toLowerCase().startsWith(start)) return true
      }
      continue
    }
    if (t.dir && underKey(dKey, t.key)) return true
    for (let k = 0; k < t.key.length; k++) {
      const d = dKey[k]
      if (d == null) continue
      const pre = d.endsWith('/') ? d : d + '/'
      if (t.key[k].startsWith(pre) && t.key[k].slice(pre.length).split('/')[0].toLowerCase().startsWith(start)) return true
    }
  }
  return false
}
export function classifyWord(word, ctx, why) {
  // DBGATEOPERAND1226: an operand expansion is its word, an expansion inside an expansion any text (CUT_SUBST)
  // DBGATECLOSEDWRITE1226: the reading as the shell leaves it, its quotes and escapes removed (`${X:-"/abs/sto"}re`)
  for (const given of closedReadings(word).flatMap((r) => { const u = r.replace(/\\(.)/g, '$1').replace(/["']/g, ''); return u === r ? [r] : [r, u] })) {
    const c = classifyWord(given, ctx, why)
    if (c && c !== 'ancestor') return c
  }
  const { list, rootKey } = installTargets(ctx.root, ctx.subAgent === true, ctx.projectDir, ctx.configDir)
  let w = expandCallerVars(String(word), ctx) // E4, here too: a redirect target reaches classifyWord directly
  if (w === '~' || w.startsWith('~/')) w = expandHome(w === '~' ? '~/' : w)
  // review k906r N1: `~+` is the working directory (read as `.`), `~-` the previous one (not known: unresolved)
  if (w === '~+' || w.startsWith('~+/')) w = '.' + w.slice(2)
  if (w === '~-' || w.startsWith('~-/')) { if (why) why.expr = true; return 'unresolved' }
  // DBGATECLOSEDWRITE1226: an unclosed `${` (a word the segment reader cut at a `(` inside it) is read by the closed rule
  if (!UNRESOLVED_RX.test(w) && !w.includes(CUT_SUBST) && w.includes('${') && (ctx.scriptArgs !== true || w.includes('/')) && closedHeadMayName(w, ctx, list, word)) {
    if (why) why.expr = true
    return 'unresolved'
  }
  if (UNRESOLVED_RX.test(w) || w.includes(CUT_SUBST)) {
    // the text before a cut command substitution is first read as its own word, every class (a glob onto a directory
    // that holds a protected path is 'ancestor'): before the marker the split ended the word there, and that reading stays
    // (an opaque NUL-fenced `$(...)` from the segment reader cuts the same way)
    // (Samu 42398) an 'ancestor' there is only the fallback: the rules below may still read the whole word as a protected
    // path (`<root>/store$(echo /x.json)` as a write target)
    const cut = Math.min(...[w.indexOf(CUT_SUBST), w.indexOf('\u0000')].filter((i) => i >= 0))
    let cutAncestor = null
    if (cut > 0 && cut !== Infinity) {
      const c = classifyWord(w.slice(0, cut), ctx, why)
      if (c === 'ancestor') cutAncestor = c
      else if (c) return c
    }
    // GATEOLDGAPS1222: a command substitution may print nothing, and what is left of its word is then a path of its own, read
    // as with a backtick, which the split cuts there. One left with a `/` in front stays as it is (`$(mktemp -d)/*`).
    const left = w.replace(/\u0000[^\u0000]*\u0000/g, '')
    if (left !== w && /^[^/]/.test(left)) {
      const c = classifyWord(left, ctx, why)
      if (c) return c
    }
    const tail = ('/' + w.split(UNRESOLVED_RX).pop()).replace(/\/+/g, '/').replace(/\/$/, '')
    for (const f of nameForms(tail)) {
      for (const t of list) {
        const rel = '/' + (t.rel ?? t.home).toLowerCase()
        if (f.endsWith(rel) || (t.dir && f.includes(rel + '/'))) return 'unresolved'
      }
    }
    // DBGATEEXPR1212 (Dani, 42362): the word read once with EVERY expansion empty; a protected path itself or one under a
    // protected directory is unresolved too (`${X}name`, `$(true)name`: an empty value writes that very path)
    const plain = w.split(CUT_SUBST).join('').replace(/\u0000[^\u0000]*\u0000/g, '').replace(/`[^`]*(?:`|$)/g, '')
      .replace(/\$\((?:[^()]|\([^()]*\))*(?:\)|$)/g, '').replace(/\$\{[^}]*\}|\$[A-Za-z_]\w*|\$[0-9@*#?$!-]|\u0003/g, '')
    // DBGATEEXPR1212 A1: a python/node script file's quoted argument (ctx.scriptArgs) is read by the tail rule above
    // and the empty-expression rule below, not by this one; unless its literal text holds a `/` (a path's shape:
    // `agents/$n/agent-config.json`, which the tail rule does not read, Dani 42943's acceptance row)
    for (const f of ctx.scriptArgs === true && !plain.includes('/') ? [] : new Set(nameForms(w))) {
      if (exprMayName(f, ctx, list)) {
        if (why) why.expr = true
        return 'unresolved'
      }
    }
    if (named(plain) && !UNRESOLVED_RX.test(plain) && !plain.includes(CUT_SUBST)) {
      const c = classifyWord(oneLevel(plain), ctx)
      if (c === 'exact' || c === 'under') {
        if (why) why.expr = true
        return 'unresolved'
      }
    }
    // DBGATECLOSEDWRITE1226: the closed rule (a python/node script file's quoted argument keeps its A1 reading)
    if ((ctx.scriptArgs !== true || plain.includes('/')) && closedHeadMayName(w, ctx, list, word)) {
      if (why) why.expr = true
      return 'unresolved'
    }
    return cutAncestor
  }
  if (GLOB_CHAR_RX.test(w)) {
    const exps = /[{}]/.test(w) ? expandBraces(w, 1024) : [w]
    if (!exps) return 'unresolved' // too many expansions to prove harmless
    let best = null
    for (const e of ctx.starShort === true ? exps.map(starShortWord) : exps) {
      const abs = e.startsWith('/') ? e : (ctx.cwd ? resolve(ctx.cwd, e) : null)
      if (!abs) continue
      const W = normalizePathSegments(abs)
      const anyDepth = W.slice(0, -1).some((seg) => ANY_DEPTH_RX.test(seg))
      // WORKERCFGDIR1104: a word of glob characters only (`*`, `./*`: relative by construction, an absolute or ~ word has
      // a named segment) skips a noBareGlob entry only when its segment's every bare glob was quoted (ctx.bareGlobQuoted,
      // set per segment; unset = not proven, no skip), no program in it re-runs text as shell code, and it is read from
      // the caller's OWN project dir; after a cd elsewhere (another sub-agent into a worker's home) it does not
      const bareQuoted = ctx.bareGlobQuoted === true && e.split('/').every((seg) => seg === '' || seg === '.' || /^[*?]+$/.test(seg))
      const bareRel = bareQuoted && !!ctx.cwd && !!ctx.projectDir && sameKey(pathKey(resolve(ctx.cwd)), pathKey(resolve(String(ctx.projectDir))))
      for (const t of list) {
        if (bareRel && t.noBareGlob) continue
        // INSTRSURFACE1118: a quoted bare glob that no program re-shells is the literal name `*`, wherever it is read
        // from: it names no CLAUDE.md (a cd to an ancestor of the root, `python3 -c ... '*'`, stayed free)
        if (bareQuoted && t.quotedGlobFree) continue
        if (t.exceptKey && ownedByCaller(t, nameForms(W.join('/')))) continue
        for (const T of t.segs) {
          const n = Math.min(W.length, T.length)
          let ok = true
          const dotRule = ctx.shellGlob === true && ctx.dotglob !== true
          const fits = (seg, i) => T[i] === '*' && t.pattern ? seg !== ''
            : nameForms(seg).some((f) => globMatchesName(f, T[i]) && !(dotRule && T[i].startsWith('.') && !f.startsWith('.')))
          if (anyDepth) {
            const r = anyDepthRel(W, T.length, fits)
            if (r === 'exact' || (r === 'under' && t.dir)) return r
            if (r === 'ancestor' && !t.pattern) best = r
            continue
          }
          for (let i = 0; i < n && ok; i++) ok = fits(W[i], i)
          if (!ok) continue
          if (W.length === T.length) return 'exact'
          if (W.length > T.length) { if (t.dir) return 'under'; continue }
          if (t.pattern) continue // no ancestor (see the entry)
          best = 'ancestor'
        }
      }
    }
    return best
  }
  const abs = w.startsWith('/') ? w : (ctx.cwd ? resolve(ctx.cwd, w) : null)
  if (!abs) return ctx.cwdLost ? lostCwdRel(w, list) : null
  const key = pathKey(abs)
  let best = null
  for (const t of list) {
    if (t.pattern) {
      const r = patternRel(key, t)
      if (r === 'exact' || r === 'under') return r
      continue
    }
    if (sameKey(key, t.key)) return 'exact'
    if (t.dir && underKey(key, t.key)) return 'under'
    // PLUGINCODEWRITE1104 (E2): also strictly below $HOME, so moving or extracting into ~/.claude reaches ~/.claude/plugins
    // PLUGINDIRANCESTOR1125 (Geri, #3141 review 1): a dynamic entry (a named mod folder, a marketplace, an installPath)
    // can sit outside both, and renaming or relinking ANY of its parents swaps the code under the named path. So for
    // those every ancestor counts, except `/` and $HOME with its own ancestors (the D3 stated limit, unchanged:
    // `rsync ... ~/` and `find / ...` stay free; the user cannot rename `/` or /Users anyway).
    if (underKey(t.key, key) && (underKey(key, rootKey) || belowHome(key) || (t.dyn && !underKey(pathKey(homedir()), key) && !sameKey(key, pathKey('/'))))) best = 'ancestor'
  }
  return best
}

// ENVRELAXHEREDOC1221: stars the shell never reads as a file pattern. The times sign of an arithmetic `$((a * b))`,
// between two operands. Beside an inner command only when that is a plain one (`$(date +%s)`): one line of words, no
// `case`. With any other the whole expression is left as it is, so no pair of brackets is guessed from a command's text.
// An inner `$((` is arithmetic only when its two closing brackets stand together; apart, it is a command in a subshell...
const ARITH_RX = /(?<!\\)\$\(\((?:[^()'"`;&|<>\\]|\((?:[^()'"`;&|<>\\]|\([^()'"`;&|<>\\]*\))*\))*\)\)/g
const TIMES_RX = /(?<=[\w)}][ \t]*)\*{1,2}(?=[ \t]*[\w$(])/g
const PLAIN_SUB_RX = /\$\((?!\()(?![^)]*\bcase\b)[\w +%./:=,-]*\)/g
function withoutTimesSigns(text) {
  const s = String(text)
  if (!s.includes('$((') || !s.includes('*')) return s
  return s.replace(ARITH_RX, (m) => {
    const masked = m.replace(PLAIN_SUB_RX, (x) => 'X'.repeat(x.length)) // as long as they are, so the places stay the same
    if (/\$\{\s/.test(masked)) return m
    for (const { index } of masked.matchAll(/\$\(/g)) {
      let j = index + 2, depth = 0
      if (masked[j] !== '(') return m
      do depth += masked[j] === '(' ? 1 : masked[j] === ')' ? -1 : 0; while (++j < masked.length && depth > 0)
      if (masked[j] !== ')') return m
    }
    let out = m
    for (const x of masked.matchAll(TIMES_RX)) out = out.slice(0, x.index) + ' '.repeat(x[0].length) + out.slice(x.index + x[0].length)
    return out
  })
}
// ...and the pattern of a case arm (`*) cmd`, `*"a b"*|c*) cmd`): it is matched against the word, never against the files.
// What the arm runs is read as before. A pattern or a case word with a substitution in it is left alone: that runs.
const RUNS_INSIDE_RX = /`|[$<>]\(/
const CASE_LEAD_RX = /^\s*(?:(?:do|then|else|\{)\s+)*case(?=\s)/
// where the arm's pattern begins in a segment (after `case WORD in`, or at its start), or -1
function armPatternStart(own) {
  const lead = CASE_LEAD_RX.exec(own)
  if (!lead) return 0
  const m = /^\s+((?:"[^"\\]*"|'[^']*'|[^\s"'\\])+)\s+in(?=\s)/.exec(own.slice(lead[0].length))
  return m && !RUNS_INSIDE_RX.test(m[1]) ? lead[0].length + m[0].length : -1
}
// one whole pattern, as it stands between two `|`
const ARM_ALTERNATIVE_RX = /^\s*\(?\s*(?:"[^"\\]*"|'[^']*'|[^\s"'\\();&<>`])+\s*$/
// the segment ends at a `|` of an arm's pattern: only patterns follow, up to the one that the arm's `)` ends
function endsInArmPattern(segs, i) {
  const start = armPatternStart(segs[i].own)
  if (start < 0 || !ARM_ALTERNATIVE_RX.test(segs[i].own.slice(start))) return false
  for (let j = i; segs[j].sep === '|' && j + 1 < segs.length; j++) {
    if (caseArmHeadEnd(segs[j + 1].own) >= 0) return true
    if (!ARM_ALTERNATIVE_RX.test(segs[j + 1].own)) return false
  }
  return false
}
// `(x*) ...` after a plain `;` or a line end can be a subshell as well as an arm; after `;;` it is an arm
const maybeSubshell = (segs, i) => /^\s*\(/.test(segs[i].own) && segs[i - 1]?.sep !== ';;'
function withoutArmPattern(own, alternative) {
  const start = armPatternStart(own)
  if (start < 0) return own
  const rest = own.slice(start)
  const end = alternative ? rest.length : caseArmHeadEnd(rest)
  if (end < 0 || RUNS_INSIDE_RX.test(rest.slice(0, end))) return own
  return own.slice(0, start) + ' '.repeat(end) + rest.slice(end)
}

// ...and the quoted pattern of a grep: the shell expands nothing in it, and grep neither runs nor prints it. Only the pattern:
// a file name, a --label or a wrong option value can come out of grep and be run by what reads it, so only options known
// to take no value (or a number) may stand before it, and -e right before it. Not where the name grep may be another
// program, or where the shell hands the last argument on.
const GREP_PATTERN_RX = /^(\s*(?:\/usr\/bin\/)?[ef]?grep\s+(?:-(?:[EFGPivwxclLnoqshHrRabIUzZy]+|[EFGPivwxclLnoqshHrRabIUzZy]*[ABCm]\s*\d+)\s+)*(?:-[EFGPivwxclLnoqshHrRabIUzZy]*e\s+|--\s+)?)('[^']*'|"(?:[^"\\$`]|\\.|\$(?![({\w]))*")(?=[\s)]|$)/
const GREP_REPLACED_RX = /grep['"\\]*\s*\(\s*\)|\b(?:functions|g?aliases)\s*(?:\[|\+?=)|\bfunction\b|\balias\b|\$\{?_(?!\w)|\bBASH_COMMAND\b|\b(?:fc|history)\b|!\$/
// GATEOLDGAPS1222: a reading program's name that the command itself gives to a function or an alias may run what it is handed
const NAME_TABLE_RX = /\b(?:functions|g?aliases)\s*(?:\[|\+?=)/
const redefinesName = (cmd, name) => NAME_TABLE_RX.test(cmd)
  || new RegExp(String.raw`(?:^|[\s;&|({])(?:function\s+${escapeRx(name)}(?=[\s({])|${escapeRx(name)}\s*\(\s*\))|\balias\s+(?:-\w+\s+)*['"]?${escapeRx(name)}['"]?=`).test(cmd)
const withoutGrepPattern = (own) => own.replace(GREP_PATTERN_RX, (_m, head, pattern) => head + pattern.replace(GLOB_CHARS_G, '_'))

function hitsIn(text, ctx) {
  const savedText = ctx.closedText
  ctx.closedText = String(text)
  try { return hitsInText(text, ctx) } finally { ctx.closedText = savedText }
}
function hitsInText(text, ctx) {
  if (!ctx.closedOff && !ctx.closedBare) {
    // DBGATECLOSEDWRITE1226: the closed rule reads the text without its quoted non-shell heredoc bodies, the other rules
    // read all of it
    const bare = withoutQuotedBodies(text)
    if (bare !== String(text)) {
      const saved = [ctx.closedOff, ctx.closedBare]
      try {
        ctx.closedBare = true
        const a = hitsIn(bare, ctx)
        ctx.closedOff = true
        const b = hitsIn(text, ctx)
        const seen = new Set(a.map((h) => h.word + '\u0001' + h.kind))
        return [...a, ...b.filter((h) => !seen.has(h.word + '\u0001' + h.kind))]
      } finally { [ctx.closedOff, ctx.closedBare] = saved }
    }
  }
  const hits = []
  const plain = withoutTimesSigns(text)
  for (const w of pathWords(ctx.tmuxPlain === true ? tmuxTargetsBlanked(plain) : plain, ctx)) {
    if (!isCandidate(w, ctx)) continue
    const why = {}
    const c = classifyWord(w, ctx, why)
    if (c) hits.push({ word: w.split(CUT_SUBST).join('$').replace(/\u0000[^\u0000]*\u0000/g, '$(...)'), kind: c, ...(why.expr ? { expr: true } : {}) })
    // a value written onto its short option, alone or in a cluster (`sort -uo<path>`): the letters are not told apart, so
    // every split counts, and only a path that is itself protected. No file name is longer than 255 bytes, so a value that
    // starts with more letters names none
    const glued = /^-[A-Za-z]+/.exec(w)
    for (let k = Math.max(2, (glued?.[0].length ?? 0) - 255); glued && k <= glued[0].length && k < w.length; k++) {
      const v = w.slice(k)
      const kind = isCandidate(v, ctx) ? classifyWord(v, ctx) : null
      if (kind === 'exact' || kind === 'under') { hits.push({ word: v, kind }); break }
    }
  }
  return hits
}

// INSTRWRITEEXEC1105: true only when every later segment that names a written file either only reads it (a reader,
// chmod) or runs it as shell code: a shell with the file as its script word or its stdin, source/. of the file, or the
// file run directly with a shell shebang or none (exec falls back to sh). Anything else (another interpreter, a -c
// code word, xargs, a pipe) is not known to be shell, and at least one shell run must be seen. A shell is a bare name
// or one in a system bin directory: any other path may be another program under a shell's name (Dani, #2546). Run
// directly, the file's first line decides, so only a segment that starts the file (`>`, no earlier writer of it in the
// command) can show it; an append, or a file an earlier segment began, keeps the strict reading.
const SHELL_RUNNERS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh'])
const SYSTEM_BIN = String.raw`(?:/usr(?:/local)?)?/s?bin/|/opt/homebrew/bin/`
const SYSTEM_SHELL_RX = new RegExp(`^(?:${SYSTEM_BIN})?(?:ba|z|da|k)?sh$`)
const SHELL_SHEBANG = new RegExp(String.raw`^#!\s*(?:${SYSTEM_BIN})(?:(?:ba|z|da|k)?sh|env\s+(?:-\S+\s+)*(?:ba|z|da|k)?sh)(?:\s|$)`)
const escapeRx = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// A shell name the command itself redefines (a function, an alias or a hash entry named like a shell or source/.,
// a quoted alias name too, or a PATH set, exported or given as a prefix) may run another program: then no run is known to be shell (Dani #2546).
const SHELL_REDEF_RX = /(?:^|[\s;&|(])(?:function\s+(?:(?:ba|z|da|k)?sh|source|\.)(?=[\s({])|(?:(?:ba|z|da|k)?sh|source|\.)\s*\(\s*\))|\balias\s+(?:-\w+\s+)*['"]?(?:(?:ba|z|da|k)?sh|source|\.)['"]?=|\bhash\s+(?:-\w+\s+\S+\s+)*['"]?(?:(?:ba|z|da|k)?sh|source)(?![\w-])|(?:^|[\s;&|(])PATH\+?=/
function shellRunsOnly(segs, k, targets, text) {
  if (SHELL_REDEF_RX.test(segs.map((s) => s.own).join('\n'))) return false
  const startsFile = !targets.some((t) => new RegExp(`>>\\s*['"]?${escapeRx(t)}`).test(segs[k].own))
    && !segs.slice(0, k).some((s) => { const w = shellWords(s.own); return !!w && w.redirects.some((r) => targets.includes(r.value)) })
  let seen = false
  for (let j = k + 1; j < segs.length; j++) {
    const s = segs[j]
    if (!targets.some((t) => [s.own, ...s.bodies].join('\n').includes(t))) continue
    const all = shellWords(s.own)
    if (!all || !all.length) return false
    // leading assignments (`CARD=x sh F`) are the run's environment, not its command (a PATH among them is caught above)
    let a0 = 0
    while (a0 < all.length && /^[A-Za-z_]\w*=/.test(all[a0].value)) a0++
    const words = all.slice(a0)
    if (!words.length) return false
    const first = words[0].value
    const name = commandName(words) || first.slice(first.lastIndexOf('/') + 1)
    if (targets.includes(first)) {
      if (!startsFile) return false
      const line = text.split('\n', 1)[0]
      if (line.startsWith('#!') && !SHELL_SHEBANG.test(line)) return false
      seen = true
      continue
    }
    if (name === 'chmod' || (READERS.has(name) && !PRINTERS.has(name) && !s.bodies.length)) continue
    // F3: handed to a wrapper written here that runs it with a shell: a shell run of the file
    if (startsFile && wrapperShellRunsTarget(segs, j, words.map((w) => w.value), targets)) { seen = true; continue }
    if (SHELL_RUNNERS.has(name) || name === 'source' || name === '.') {
      const runner = words.find((w) => w.value === name || w.value.endsWith('/' + name))
      if (!runner || (runner.value !== name && !SYSTEM_SHELL_RX.test(runner.value))) return false
      const script = words.slice(words.indexOf(runner) + 1).find((w) => !w.value.startsWith('-'))
      const stdin = targets.some((t) => new RegExp(`(?:^|[^<])<\\s*['"]?${escapeRx(t)}`).test(s.own))
      if (words.slice(1).some((w) => /^-[A-Za-z]*c[A-Za-z]*$/.test(w.value))) return false
      // F5: the script word after a shell option's argument (sh -o errexit FILE) is a shell run of FILE too, as laterRuns
      // now reads it
      const sw = shellScriptWord(name, words.slice(words.indexOf(runner) + 1).map((w) => w.value))
      if ((script && targets.includes(script.value)) || (sw !== null && targets.includes(sw)) || stdin) { seen = true; continue }
      return false
    }
    return false
  }
  return seen
}

// GATEKDOC1222: the text of a written script that only a python, node, perl, ruby or php runs, without the marks of the block
// comments in it: an opener (`/*`, `/**`) before a space, a tab or the end of its line, its closer, and
// the `*` that starts a line between them. A script that edits Kotlin, Java, JS or CSS holds them, and none is a path there.
// Such a script often quotes a part of a comment, so an opener with no closer counts too when its next line goes on with ` * `
// (only those lines are read as its own). What the comment says is still read, and so is an opener with anything else right
// behind it, a closer that goes on, and every text a shell may run.
const COMMENT_OPEN_RX = /(?<![^\s'"`(,;])\/\*{1,2}(?=[ \t\n])/g
const COMMENT_STAR_RX = /^[ \t]*\*(?=\s|$)/gm
const COMMENT_LINES_RX = /(?:[ \t]*\n[ \t]*\*[ \t][^\n]*)+/y
const CODE_INTERPRETER_RX = /^(?:python[\d.]*|node|perl|ruby|php)$/
function withoutCommentMarks(text, segs, k, targets) {
  let seen = false
  for (const s of segs.slice(k + 1)) {
    if (!targets.some((t) => [s.own, ...s.bodies].join('\n').includes(t))) continue
    const words = shellWords(s.own)
    const script = words?.slice(1).find((w) => !w.value.startsWith('-'))
    if (!words?.length || s.bodies.length || !CODE_INTERPRETER_RX.test(words[0].value) || !script || !targets.includes(script.value)) return text
    seen = true
  }
  if (!seen) return text
  const marks = [] // [start, end) of each mark, in order within a comment
  let done = 0 // the star lines before it are read
  const last = text.lastIndexOf('*/')
  for (const m of text.matchAll(COMMENT_OPEN_RX)) {
    const body = m.index + m[0].length
    let end = done > body ? done : body <= last ? text.indexOf('*/', body) : -1
    const closed = end >= 0
    if (!closed) {
      COMMENT_LINES_RX.lastIndex = body
      if (!COMMENT_LINES_RX.test(text)) continue
      end = COMMENT_LINES_RX.lastIndex
    }
    marks.push([m.index, body])
    if (done > body) continue // inside the comment just read: its stars and its closer are in
    for (const l of text.slice(body, end).matchAll(COMMENT_STAR_RX)) marks.push([body + l.index + l[0].length - 1, body + l.index + l[0].length])
    // the closer goes only where it stands alone too (`x*/`, `*/y` stay as they are)
    if (closed && /\s/.test(text[end - 1]) && !/[^\s'"`),;]/.test(text[end + 2] ?? ' ')) marks.push([end, end + 2])
    done = end
  }
  let out = ''
  let from = 0
  for (const [x, y] of marks.sort((p, q) => p[0] - q[0])) {
    out += text.slice(from, x) + ' '
    from = y
  }
  return out + text.slice(from)
}

// GATEOPENFORMS1118 (Dani, #2883 review): run forms of a file this command writes that laterRuns alone does not see.
// The file is run
//   (a) through a copy under another name: cp/mv/ln/install/rsync/ditto with the file as a source, or a text tool
//       (cat, sed, tee, dd, ...) that read it and wrote it on (`cat f > g`, `cat f | tee g`); the new names join the
//       file's names;
//   (b) behind a wrapper (nice, nohup, timeout, stdbuf, time, command, builtin, exec, setsid, sudo, ionice, caffeinate,
//       env), leading assignments or a compound command's reserved word (do, then, else, {, !): the command after them
//       is read as the segment's command;
//   (c) by a start-up variable that names it (BASH_ENV, ENV, ...: as a prefix, through env or exported);
//   (d) as the program file of an option (awk/sed -f, make -f, vim -S, ...) or as make's default makefile;
//   (e) as the output of a command substitution in code position (eval "$(cat f)", sh -c "$(cat f)", the command word).
// A wrapper's directory change (env --chdir/-C, sudo -D) is a later directory the file may run in (laterCwds).
// Still the stated limit: a run in a LATER Bash call, and a program that reads its code from a file it finds itself.
// The tables keyed by a command name have no prototype: a command named toString or constructor finds no entry.
const RUN_WRAPPERS = {
  __proto__: null,
  nice: ['-n', '--adjustment'], nohup: [], time: ['-f', '--format', '-o', '--output'], command: [], builtin: [],
  exec: ['-a'], setsid: [], stdbuf: ['-i', '-o', '-e', '--input', '--output', '--error'],
  timeout: ['-s', '--signal', '-k', '--kill-after'], gtimeout: ['-s', '--signal', '-k', '--kill-after'],
  sudo: ['-u', '--user', '-g', '--group', '-C', '--close-from', '-D', '--chdir', '-h', '--host', '-p', '--prompt',
    '-r', '--role', '-t', '--type', '-U', '--other-user', '-T', '--command-timeout'],
  ionice: ['-c', '--class', '-n', '--classdata'], caffeinate: ['-t', '-w'],
  env: ['-u', '--unset', '-C', '--chdir', '-S', '--split-string'],
}
// DLGATEHOLES1223: the wrappers only behindWrapper takes off (unwrapRun's other callers read them as programs of their own),
// each with the options whose value is a word of its own. BSD and GNU options stand together; doas, chronic, gtime and the
// GNU options of script and xargs were not on the machine the rest was measured on. The list must be complete: a missing
// option's joined value may be read as a cluster (`env -Pbinu cp`: -u would take cp).
const DB_ENV = [...RUN_WRAPPERS.env, '-P', '-a', '--argv0']
const DB_WRAPPERS = {
  __proto__: null, ...RUN_WRAPPERS, env: DB_ENV, sudo: [...RUN_WRAPPERS.sudo, '-R', '--chroot'],
  arch: ['-arch', '-d', '-e'], xcrun: ['--sdk', '-sdk', '--toolchain', '-toolchain'],
  xargs: ['-E', '-I', '-J', '-L', '-n', '-P', '-R', '-S', '-s', '-a', '-d', '--arg-file', '--delimiter', '--max-args', '--max-procs',
    '--max-chars', '--process-slot-var'],
  taskpolicy: ['-d', '-g', '-c', '-t', '-l', '-S', '-m', '-j', '-P', '-p'],
  script: ['-t', '-T', '-c', '--command', '-O', '--log-out', '-B', '--log-io', '-I', '--log-in', '--log-timing', '-E', '--echo',
    '-m', '--logging-format', '-o', '--output-limit'],
  doas: ['-a', '-C', '-u'], chronic: [], noglob: [], nocorrect: [], '-': [], coproc: [], repeat: [],
  gnice: RUN_WRAPPERS.nice, gnohup: [], genv: DB_ENV, gstdbuf: RUN_WRAPPERS.stdbuf, gtime: RUN_WRAPPERS.time,
  lockf: ['-t'], 'sandbox-exec': ['-f', '-n', '-p', '-D'],
}
DB_WRAPPERS.gxargs = DB_WRAPPERS.xargs
// Wrappers whose options are not listed: the command may start at any word behind them, and any word may be a text for a
// shell (`flock f -c 'cp a b'`, `watch 'cp a b'`)
const OPEN_WRAPPERS = new Set(['flock', 'watch', 'chrt', 'taskset', 'chroot', 'gchroot', 'setarch', 'linux32', 'linux64', 'runuser', 'su',
  'unbuffer', 'parallel', 'strace', 'busybox'])
// such a text without the option it is joined to (`--command='cp a b'`, `-nc'cp a b'`), or null: it holds a blank, an operator,
// a brace list, or a `$` that only a further shell expands
function shellText(w) {
  const v = w.value.replace(/^(?:--[a-z-]+=|-[A-Za-z]*?c)/, '')
  return /[\s<>|;&]|^\{/.test(v) || (/[$`]/.test(v) && !w.dollar && !w.dqDollar) ? v : null
}
// a word whose every expansion is a plain variable
const PLAIN_VARS_RX = /^(?:[^$\0]|\$\w+|\$\{\w+\})*$/
// the options that name a file these write, the joined value captured
const OPEN_OUT_RX = { __proto__: null, strace: /^(?:-[A-Za-z]*?o|--o[a-z]*=?)(.*)$/, parallel: /^--(?:jobl|resul)[a-z]*=?(.*)$/ }
// GNU xargs: the value of these stands joined to them or not at all, so the next word is never theirs (`xargs -in cp`)
const WRAPPER_JOINED = { __proto__: null, xargs: ['-e', '-i', '-l'], gxargs: ['-e', '-i', '-l'] }
// the shell's own prefixes: `X=1` behind them is a variable still; behind any other wrapper it is the program (`nice X=1/cp`)
const SHELL_PREFIXES = new Set(['time', 'nocorrect', 'coproc', 'repeat'])
// every operand of these with a `=` in it is a variable, whatever its name (`env a-b=1 cp`)
const ENV_WRAPPERS = new Set(['env', 'genv'])
// sudo (parse_args.c, is_envar): not a word that starts with `/` or `=`, and none after `--`; those are the program
const wrapperVariable = (name, v, ended) => v.includes('=')
  && (name === 'sudo' ? !ended && !/^[-/=]/.test(v) : ENV_WRAPPERS.has(name) && (ended || !v.startsWith('-')))
// the options of a wrapper that hold a command's text, and the ones that name a file the wrapper itself writes
const WRAPPER_TEXT_RX = { __proto__: null, env: /^(?:-S|--split-string)$/, genv: /^(?:-S|--split-string)$/, script: /^(?:-c|--command)$/ }
const WRAPPER_OUT_RX = { __proto__: null, time: /^(?:-o|--o.*)$/, gtime: /^(?:-o|--o.*)$/, script: /^(?:-[OBITt]|--log-(?:out|io|in|timing)|--t.*)$/ }
const WRAPPER_CHDIR = { __proto__: null, env: ['-C', '--chdir'], sudo: ['-D', '--chdir'] }
const RESERVED_RUN_LEAD = new Set(['do', 'then', 'else', '{', '!'])
// A variable whose value a program reads code from at start-up (a file, or code naming one).
const STARTUP_VARS = new Set(['BASH_ENV', 'ENV', 'ZDOTDIR', 'PROMPT_COMMAND', 'NODE_OPTIONS', 'PERL5OPT', 'RUBYOPT',
  'PYTHONSTARTUP', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES'])
const DECLARERS = new Set(['export', 'declare', 'typeset', 'local', 'readonly'])
const wordName = (w) => commandName([w]) || w.value.slice(w.value.lastIndexOf('/') + 1)
export function unwrapRun(words, table = RUN_WRAPPERS, bsd = false) {
  let i = 0
  const assigns = []
  const chdirs = []
  const splits = []
  const outs = []
  let wrapped = false
  let program = false // only behindWrapper: behind a wrapper that starts its command itself, without the shell
  // behind two of the shell's prefixes (`time time X=1/cp`, `! time X=1 cp`) bash and zsh differ on what `X=1` is: the words
  // from it on, for the reading where it is the program
  let prefixes = 0
  let either = null
  for (;;) {
    while (!program && i < words.length && ASSIGN_RX.test(words[i].value)) {
      if (prefixes > 1) either ??= words.slice(i)
      const v = words[i].value
      assigns.push({ name: v.slice(0, v.indexOf('=')), value: v.slice(v.indexOf('=') + 1) })
      i++
    }
    if (i >= words.length) break
    // a compound command's leading reserved word (`do sh f`, `then sh f`, `{ sh f`, `! sh f`) starts no program
    if (RESERVED_RUN_LEAD.has(words[i].value)) { prefixes++; wrapped = true; i++; continue }
    const name = wordName(words[i])
    const opts = table[name]
    if (!opts) break
    // `command -v NAME` / `command -V NAME` looks the name up and runs nothing
    if (name === 'command' && /^-[a-zA-Z]*[vV]/.test(words[i + 1]?.value ?? '')) break
    wrapped = true
    prefixes++
    // only behindWrapper reads clusters, shortened long options and env's odd variable names
    const full = table !== RUN_WRAPPERS
    if (full && !SHELL_PREFIXES.has(words[i].value)) program = true
    i++
    // a value-taking short option may end a cluster (`time -ao f`, `sudo -Hu x`), unless the wrapper has one-dash long options
    const clusters = full && opts.every((o) => o.length === 2 || o.startsWith('--'))
    const joined = WRAPPER_JOINED[name] ?? []
    let ended = false
    while (i < words.length) {
      let v = words[i].value
      if (full && wrapperVariable(name, v, ended)) { i++; continue }
      if (ended) break
      if (v === '--') { i++; ended = true; continue }
      // env's own `-` is its -i; elsewhere a lone dash is zsh's, a wrapper of its own
      if (!v.startsWith('-') || (v === '-' && !(full && ENV_WRAPPERS.has(name)))) break
      // the env of macOS takes a dash inside a cluster for -i and knows no long option: `--unset X cp` is `-i -u nset X cp`
      if (bsd && name === 'env') v = v.replace(/^-[-iv0]*/, (flags) => `-${flags.replaceAll('-', '')}`)
      if (clusters && /^-[^-]./.test(v)) {
        const at = [...v].findIndex((c, k) => k > 0 && (opts.includes(`-${c}`) || joined.includes(`-${c}`)))
        // only option letters before it: a path there is the value of an option this table does not know
        if (at > 1 && /^-[A-Za-z0-9]+$/.test(v.slice(0, at))) v = `-${v.slice(at)}`
      }
      const eq = v.indexOf('=')
      const long = v.startsWith('--')
      let flag = long && eq > 0 ? v.slice(0, eq) : !long && v.length > 2 && opts.includes(v.slice(0, 2)) ? v.slice(0, 2) : v
      let arg = null
      if (long && eq > 0) arg = v.slice(eq + 1)
      else if (flag !== v) arg = v.slice(2)
      // GNU programs take the start of a long option for the option (`timeout --sig KILL`)
      if (full && long && !opts.includes(flag)) flag = opts.find((o) => o.startsWith(flag)) ?? flag
      if (arg === null && opts.includes(flag)) { arg = words[i + 1]?.value ?? ''; i++ }
      if (arg !== null && WRAPPER_CHDIR[name]?.includes(flag)) chdirs.push(arg)
      // env reads the text of -S as its own arguments: options and variables may stand before the command there too
      if (arg !== null && WRAPPER_TEXT_RX[name]?.test(flag)) splits.push(full && ENV_WRAPPERS.has(name) ? `env ${arg}` : arg)
      if (arg !== null && WRAPPER_OUT_RX[name]?.test(flag)) outs.push(arg)
      i++
    }
    // timeout's DURATION, repeat's count
    if ((name === 'timeout' || name === 'gtimeout' || name === 'repeat') && i < words.length) i++
    // the first operand of script is the file it writes, that of lockf the file it removes; the command stands after it
    if ((name === 'script' || name === 'lockf') && i < words.length) outs.push(words[i++].value)
  }
  return { rest: words.slice(i), either, assigns, chdirs, splits, outs, wrapped }
}
// DLGATEHOLES1223: the words of each command a wrapper or an assignment may stand before, the text of `env -S` and `script -c`
// included (null: none), the files the wrappers themselves write (`time -o`, script's typescript), and the texts they may
// hand to a shell. -> both readings of the words: as the GNU env takes them, and as the env of macOS does
const behindWrapper = (words) => [false, true].flatMap((bsd) => readBehind(words, bsd))
// more words than this behind an open wrapper are not tried one by one (the time grows with their square): a command without
// a name stands for them, and that is denied
const OPEN_WORDS = 200
const UNREAD = { command: [{ value: '' }], outs: [], texts: [] }
// a text for a shell, with the code that text hands to a further shell (`watch "sh -c 'cp a b'"`); nested deeper than the
// gate reads: UNREAD
function readText(text, depth = 0) {
  const codes = shellCodeStrings(text, { strictStdin: true })
  if (codes.length && depth >= SHELL_CODE_DEPTH) return [UNREAD]
  return [{ command: null, outs: [], texts: [text] }, ...codes.flatMap((c) => readText(c, depth + 1))]
}
function readBehind(words, bsd, open = true) {
  const { rest, either, splits, outs } = unwrapRun(words, DB_WRAPPERS, bsd)
  if (splits.length) {
    const inner = [...wordsOf(splits.join(' ')), ...rest]
    return [{ command: inner, outs, texts: [] }, ...splits.flatMap((t) => readText(t)), ...readBehind(inner, bsd, open)]
  }
  const found = [{ command: rest.length && rest.length < words.length ? rest : null, outs, texts: [] },
    { command: either, outs: [], texts: [] }]
  const outRx = rest.length ? OPEN_OUT_RX[wordName(rest[0])] : undefined
  for (let i = 1; outRx && i < rest.length; i++) {
    const out = outRx.exec(rest[i].value)
    if (out) outs.push(out[1] || (rest[i + 1]?.value ?? ''))
  }
  if (!open || !rest.length || !OPEN_WRAPPERS.has(wordName(rest[0]))) return found
  if (rest.length > OPEN_WORDS) return [...found, UNREAD]
  for (let i = 1; i < rest.length; i++) {
    const text = shellText(rest[i])
    // readText judges a text by itself. What stands outside it may reach any of its commands: the words after it
    // (`sh -c 'rm "$1"; ls' _ f`, `parallel 'rm {}; ls' ::: f`), or a variable set before (`D=f; watch "rm $D; ls"`).
    const after = rest.slice(i + 1)
    const commands = text === null ? [rest.slice(i)]
      : (shellSegments(text)?.map((s) => s.own) ?? [text]).filter((own) => after.length || own.includes('$')).map((own) => [...wordsOf(own), ...after])
    if (text !== null) found.push(...readText(text))
    for (const command of commands) {
      // a path is most often an operand here (flock's lock file, the database a reader is given), so it is judged by its last
      // part alone, `$X/db` too. Every word is tried, so a further wrapper of this kind needs no turn of its own.
      const last = command.length ? wordName(command[0]) : ''
      if (!last) continue
      command[0] = { ...command[0], value: last, dollar: command[0].dollar && !PLAIN_VARS_RX.test(command[0].value) }
      found.push({ command, outs: [], texts: [] }, ...readBehind(command, bsd, false))
    }
  }
  return found
}
const segCommand = (rest) => (rest.length ? wordName(rest[0]) : '')
const namesAny = (text, names) => names.some((t) => text.includes(t))
const COPY_PROGRAMS = new Set(['cp', 'mv', 'install', 'ln', 'rsync', 'ditto', 'gcp', 'gmv', 'gln', 'ginstall'])
// Tools that pass a file's text on as it is (or as a slice of it). A program that builds new text from it (an interpreter,
// jq, printf with the name in its format) is the stated limit (a string assembled at run time), not a copy.
const TEXT_PASS = new Set(['cat', 'tac', 'head', 'tail', 'tee', 'dd', 'sed', 'gsed', 'awk', 'gawk', 'mawk', 'nawk', 'tr',
  'sort', 'uniq', 'cut', 'paste', 'fold', 'expand', 'unexpand', 'iconv'])
// (a) the file's names, grown by every copy a later segment makes of it (to a fixpoint)
// GATEPATHNORM1118 (a): beyond the text tools, ANY program that is fed the file (an operand, its stdin, a carrying pipe,
// or a command substitution that reads it, [subs]) and writes a redirect makes a copy, and passes the text on down a
// pipe; tar extracting a carried archive into a directory writes the file's last part there; split writes its pieces
// under its prefix; a copier's brace source is expanded, and a glob source that matches the file is the file.
// A segment the shell-word parser cannot read (a brace pattern, find's `{} \;`) is read loosely, by whitespace, so the
// file reaches the rules above instead of the segment being skipped. Loose words only add matches.
function looseWords(own) {
  const toks = String(own).trim().split(/\s+/).filter(Boolean).map((t) => t.replace(/^['"]|['"]$/g, '').replace(/\\$/, ''))
  const words = []
  const redirects = []
  for (let i = 0; i < toks.length; i++) {
    const m = /^(\d?)(>>?|<)(.*)$/.exec(toks[i])
    if (m) { const target = m[3] || toks[++i]; if (m[2] !== '<' && target) redirects.push({ value: target }); continue }
    words.push({ value: toks[i] })
  }
  return Object.assign(words, { redirects })
}
const wordsOf = (own) => shellWords(own) ?? looseWords(own)
const SPLIT_SUFFIXES = [...'abcdefghijklmnopqrstuvwxyz'].map((c) => `a${c}`).concat([...'0123456789'].map((d) => `0${d}`))
export function copiedNames(segs, k, targets, subs = []) {
  const names = [...targets]
  const add = (v) => { if (v && v !== '/dev/null' && !names.includes(v)) { names.push(v); return true } return false }
  const stdinOf = (own) => names.some((t) => new RegExp(`(?:^|[^<])<\\s*['"]?${escapeRx(t)}(?:['"\\s;|&)]|$)`).test(own))
  const isTheFile = (src) => names.includes(src) || (GLOB_CHAR_RX.test(src) && !src.includes('{')
    && names.some((t) => dirname(t) === dirname(src) && globMatchesName(basename(src), basename(t))))
  for (let grew = true; grew;) {
    grew = false
    // carries[j]: segment j passes the file's text on unchanged (a text tool or copier that read it, as an operand, on
    // its stdin, or from a carrying segment piped into it)
    const carries = []
    for (let j = k + 1; j < segs.length; j++) {
      const s = segs[j]
      const all = wordsOf(s.own)
      if (!all || !all.length) continue
      const { rest } = unwrapRun(all)
      const prog = segCommand(rest)
      const vals = rest.slice(1).map((w) => w.value)
      // a copier's brace word (cp /tmp/{f,g}): when one of its expansions is the file, every expansion is a name of it
      // (the expansion order is not relied on)
      if (COPY_PROGRAMS.has(prog)) {
        for (const v of vals) {
          if (!v.includes('{')) continue
          const parts = expandBraces(v, 16) ?? []
          if (parts.some((p) => names.includes(p))) for (const p of parts) if (add(p)) grew = true
        }
      }
      const piped = j > k + 1 && (segs[j - 1].sep === '|' || segs[j - 1].sep === '|&') && carries[j - 1] === true
      if (TEXT_PASS.has(prog)) {
        const fed = piped || stdinOf(s.own) || vals.some((v) => names.includes(v) || (v.startsWith('if=') && names.includes(v.slice(3))))
        if (!fed) continue
        carries[j] = true
        for (const r of all.redirects) if (add(r.value)) grew = true
        if (prog === 'tee') for (const v of vals) if (!v.startsWith('-') && add(v)) grew = true
        if (prog === 'dd') for (const v of vals) if (v.startsWith('of=') && add(v.slice(3))) grew = true
        continue
      }
      if (!COPY_PROGRAMS.has(prog)) {
        // an interpreter builds new text (the stated limit), and a sender's output is the reply: neither is a copy
        // (GATEPIPERUNNER1202: jq is not excluded: `jq -Rr .` passes the file's text on as it is, as the readers do)
        if (LATER_RUNS_DECIDES_RX.test(prog) || SENDERS.has(prog)) continue
        // the caller's own scripts and functions (a path, a .sh name) and the remote/container runners make output of
        // their own (a query result, a remote reply), not a copy of what they read
        const w0 = rest[0]?.value ?? ''
        if (w0.includes('/') || /\.(?:sh|bash|zsh|py|js|mjs|cjs|ts|rb|pl|php)$/.test(w0) || CONTAINER_RUNNERS.has(prog) || prog === 'ssh') continue
        // a command substitution reading the file feeds a copy only through a printer (echo/printf print its text)
        const subFed = PRINTERS.has(prog) && s.own.includes(SUBST_MARK) && subs.some((x) => names.some((t) => x.includes(t)))
        const cDir = prog === 'tar' ? vals[vals.findIndex((v) => v === '-C' || v === '--directory') + 1] : undefined
        const tarMember = !!cDir && vals.some((v) => !v.startsWith('-') && v !== cDir && names.includes(join(cDir, v)))
        const fed = piped || stdinOf(s.own) || subFed || tarMember || vals.some((v) => names.includes(v))
        if (!fed) continue
        carries[j] = true
        for (const r of all.redirects) if (add(r.value)) grew = true
        if (prog === 'tar' && (piped || vals.some((v) => names.includes(v))) && vals.some((v) => /^-?[A-Za-z]*x/.test(v) || v === '--extract')) {
          const cIdx = vals.findIndex((v) => v === '-C' || v === '--directory')
          const dir = cIdx >= 0 ? vals[cIdx + 1] : null
          if (dir) for (const t of [...names]) if (add(dir.replace(/\/+$/, '') + '/' + basename(t))) grew = true
        }
        if (prog === 'split') {
          const ops = vals.filter((v, x) => !v.startsWith('-') && !/^-[A-Za-z]$/.test(vals[x - 1] ?? ''))
          const prefix = ops.length >= 2 ? ops[ops.length - 1] : 'x'
          for (const sfx of SPLIT_SUFFIXES) if (add(prefix + sfx)) grew = true
        }
        continue
      }
      const operands = []
      let dest = null
      for (let x = 0; x < vals.length; x++) {
        const v = vals[x]
        if (v.startsWith('--target-directory=')) dest = v.slice('--target-directory='.length)
        else if (v === '--target-directory' || (prog !== 'rsync' && /^-[A-Za-z]*t$/.test(v))) dest = vals[++x] ?? null
        else if (!v.startsWith('-')) operands.push(v)
      }
      if (dest === null) dest = operands.length >= 2 ? operands.pop() : null
      // a copier writes its destination, and a source's name inside it when that is a directory, only when a source is the file
      if (dest === null || !operands.some(isTheFile)) continue
      if (add(dest)) grew = true
      for (const src of operands) if (isTheFile(src) && add(dest.replace(/\/+$/, '') + '/' + basename(src))) grew = true
    }
  }
  return names
}
const OPTION_PROGRAMS = { __proto__: null, awk: ['-f', '--file'], gawk: ['-f', '--file'], mawk: ['-f', '--file'], nawk: ['-f', '--file'],
  sed: ['-f', '--file'], gsed: ['-f', '--file'], make: ['-f', '--file', '--makefile'], gmake: ['-f', '--file', '--makefile'],
  bmake: ['-f'] }
const VIM_NAMES = new Set(['vim', 'vi', 'nvim', 'ex', 'view', 'gvim', 'mvim', 'vimdiff', 'rvim'])
const MAKEFILE_RX = /(?:^|\/)(?:GNUmakefile|makefile|Makefile)$/
// (d) the file as a program's code file, given by an option (or make's default makefile)
function optionProgramRuns(name, rest, names) {
  const vals = rest.slice(1).map((w) => w.value)
  if (VIM_NAMES.has(name)) return vals.some((v) => namesAny(v, names))
  const flags = OPTION_PROGRAMS[name]
  if (!flags) return false
  if (flags.includes('--makefile') && names.some((t) => MAKEFILE_RX.test(t))) return true
  return vals.some((v, x) => {
    const eq = v.indexOf('=')
    if (v.startsWith('--') && eq > 0) return flags.includes(v.slice(0, eq)) && names.includes(v.slice(eq + 1))
    if (flags.includes(v) || /^-[A-Za-z]*f$/.test(v)) return names.includes(vals[x + 1])
    return /^-f./.test(v) && names.includes(v.slice(2))
  })
}
const SUBST_MARK = '\u0000SPVAL\u0000'
const CODE_RUNNER_RX = /^(?:(?:ba|z|da|k)?sh|ash|fish|python[\d.]*|node|nodejs|perl|ruby|php|bun|deno|osascript|tsx)$/
// (e) a command substitution's output used as code
function substAsCode(rest, name) {
  if (!rest.length) return false
  if (rest[0].value.includes(SUBST_MARK)) return true
  if (name === 'eval' || name === 'source' || name === '.') return rest.slice(1).some((w) => w.value.includes(SUBST_MARK))
  if (!CODE_RUNNER_RX.test(name)) return false
  return rest.some((w, i) => i > 0 && /^-[A-Za-z]*[ceE]$/.test(w.value) && (rest[i + 1]?.value ?? '').includes(SUBST_MARK))
}
// GATEPATHNORM1118 (b)(c)(d): the rule turned around. A later program that names the written file runs it, unless it is
// known not to: a reader, a copier or text tool (its copies are followed in copiedNames), a data transformer, a file
// handler, or a sender. Interpreters are left to laterRuns (their script word, stdin and code decide). Two named
// exceptions inside the known programs: an awk/sed program text that names the file runs it, and find with an -exec
// action whose path or -name pattern reaches the file runs it. chmod stays a runner (laterRuns), as before.
const DATA_TRANSFORMERS = new Set(['base64', 'xxd', 'od', 'hexdump', 'rev', 'strings', 'column', 'fmt', 'nl', 'pr', 'gzip',
  'gunzip', 'zcat', 'bzip2', 'bunzip2', 'bzcat', 'xz', 'unxz', 'xzcat', 'zstd', 'tar', 'zip', 'unzip', 'split', 'csplit',
  'comm', 'join', 'look', 'cksum', 'b2sum', 'sha512sum', 'sha384sum', 'sha224sum', 'xattr', 'lsattr', 'getfacl'])
const FILE_HANDLERS = new Set(['touch', 'mkdir', 'rm', 'rmdir', 'unlink', 'chown', 'chgrp', 'truncate', 'find', 'read', 'mapfile', 'readarray'])
const SENDERS = new Set(['curl', 'gh', 'glab'])
const PROGRAM_TEXT_TOOLS = new Set(['awk', 'gawk', 'mawk', 'nawk', 'sed', 'gsed'])
const FIND_ACTIONS = new Set(['-exec', '-execdir', '-ok', '-okdir'])
// the programs laterRuns already decides for (the interpreters by their script word, stdin and code; the runners always)
const LATER_RUNS_DECIDES_RX = /^(?:(?:ba|z|da|k)?sh|ash|fish|node|nodejs|deno|bun|ruby|perl|php|osascript|tsx|python[\d.]*|sqlite3?|source|\.|chmod|env|xargs|exec|eval|npx)$/
const NAME_EDGE = `['"=!|:@(\\s,;]`
/** Does word [v] name [t]: the whole word, or [t] after =, !, |, :, @, a quote or a space, up to a word end. */
export function wordNamesFile(v, t) {
  if (!v || !t) return false
  if (v === t) return true
  return new RegExp(`(?:^|${NAME_EDGE})${escapeRx(t)}(?=$|['")|;&:,\\s])`).test(v)
}
// Containers and VMs run a file's text over there, not against this install (the container rules judge their own text).
const CONTAINER_RUNNERS = new Set(['docker', 'podman', 'nerdctl', 'kubectl', 'colima', 'lima', 'limactl', 'tart', 'orb', 'multipass'])
const LOCAL_HOST_RX = /^(?:[^@\s]+@)?(?:localhost|127\.\d+\.\d+\.\d+|::1|\[::1\]|0\.0\.0\.0)$/
const SSH_ARG_OPTS = new Set(['-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w'])
function namedByUnknownProgram(name, rest, own, names, fns = new Set(), made = new Set()) {
  if (!rest.length || !name) return false
  // a program given by its path, or a shell function the command defines, is the caller's own code: what it does with
  // a file it is handed is the stated limit (like an interpreter's script arguments), not a run read from its name.
  // Not when this command made that program itself (F1: a copied or linked shell under a path or a .sh name).
  const word0 = rest[0].value
  const madeHere = made.has(lastPart(word0))
  if (!madeHere && (word0.includes('/') || fns.has(word0) || /\.(?:sh|bash|zsh|py|js|mjs|cjs|ts|rb|pl|php)$/.test(word0))) return false
  if (CONTAINER_RUNNERS.has(name)) return false
  const vals = rest.slice(1).map((w) => w.value)
  const stdin = names.some((t) => new RegExp(`(?:^|[^<])<\\s*['"]?${escapeRx(t)}(?:['"\\s;|&)]|$)`).test(own))
  if (name === 'find') {
    if (!vals.some((v) => FIND_ACTIONS.has(v))) return false
    return vals.some((v, x) => names.includes(v) || (/^-(?:i?name|i?path|regex)$/.test(vals[x - 1] ?? '') && names.some((t) => globMatchesName(v, lastPart(t)))))
  }
  const named = stdin || vals.some((v) => names.some((t) => wordNamesFile(v, t)))
  if (!named) return false
  if (PROGRAM_TEXT_TOOLS.has(name)) return vals.some((v) => !names.includes(v) && !v.startsWith('if=') && names.some((t) => wordNamesFile(v, t)))
  // git runs a file named in a -c value (a pager, an editor, an external diff, an alias with !); a path it diffs, shows,
  // adds or takes as a message is not run
  if (name === 'git') return vals.some((v, x) => vals[x - 1] === '-c' && names.some((t) => wordNamesFile(v, t)))
  // ssh runs a file it reads as its config (-F, -o), and a file it hands to a shell on this machine; on another host the
  // text runs over there
  if (name === 'ssh') {
    if (vals.some((v, x) => ['-F', '-o'].includes(vals[x - 1] ?? '') && names.some((t) => wordNamesFile(v, t)))) return true
    let host = null
    for (let x = 0; x < vals.length; x++) {
      if (SSH_ARG_OPTS.has(vals[x])) { x++; continue }
      if (vals[x].startsWith('-')) continue
      host = vals[x]
      break
    }
    return !!host && LOCAL_HOST_RX.test(host)
  }
  if (name === 'curl') return vals.some((v, x) => ['-K', '--config'].includes(vals[x - 1] ?? '') && names.includes(v))
  if (READERS.has(name) || COPY_PROGRAMS.has(name) || TEXT_PASS.has(name) || DATA_TRANSFORMERS.has(name)
    || FILE_HANDLERS.has(name) || SENDERS.has(name) || LATER_RUNS_DECIDES_RX.test(name)) return false
  return true
}

// Does a later segment run (or feed as code) a file segment [k] writes? laterRuns, plus the forms above.
// GATEPATHNORM1118 F1 (Dani 81347): the last path parts of the files segments [0, upto) write, copy or link: a redirect
// target, a copier's destination (cp/mv/install/ln/rsync, -t DIR naming the sources' last parts there) and tee's
// operands. A program word among them is not the caller's own code (a copied or linked shell given by a path or a .sh
// name): its run is judged like any program's. A redirect counts only when it carries another file's content
// (cat /bin/sh > m): a script whose text the command itself writes (a heredoc, a here-string, echo/printf) is read
// by the run rules when it runs, and the data handed to it stays data (the fleet meter's one false denial).
// GATEPATHNORM1118 F3 (Dani 81542, his cases7.json): a program whose text this same command writes (a heredoc,
// echo/printf), with a positional parameter in a run position ($1, "$@", ${1}, $* as the command, after exec, eval, a
// shell (its options, -c too), source or .), runs what it is handed: its arguments are run positions too. A later
// segment that runs such a program (by its name, or as a shell's script word) and hands it the written file runs it.
// F4: a braced form with a modifier (${1:-x}, ${1-x}, ${1:=x}, ${@}, ${1#p}, ${1%s}, ${1/a/b}) is the parameter too
// (${#1} is its length, not it)
// F5: a braced form may be two digits (${10}) and its modifier may hold one nested braced expansion (${1:-${2}}); the
// F4 reading ([^}]* up to the first brace) stays as an alternative, so nothing it read is lost. A shell's option may
// start with + (+x), and an option cluster ending in o or O takes a plain word as its argument (-o errexit, +O extglob).
const POSITIONAL = String.raw`["']?\$(?:\{(?:[1-9][0-9]*|[@*])(?:[-:=?+#%/^,](?:[^{}]|\{[^{}]*\})*|[-:=?+#%/^,][^}]*)?\}|[1-9@*])["']?`
const RUNNER_PREFIX = String.raw`(?:(?:exec|eval|command|nohup|builtin)\s+)*(?:(?:\S*\/)?(?:ba|z|da|k)?sh(?:\s+--(?:rcfile|init-file)(?:\s+|=)\S+|\s+--[A-Za-z][\w-]*|\s+[-+][A-Za-z]*[oO]\s+[A-Za-z_][\w-]*|\s+[-+][A-Za-z]+)*\s+|source\s+|\.\s+)?`
const POSITIONAL_RUN_RX = new RegExp(String.raw`(?:^|[;&|\n(]|\bthen\b|\bdo\b|\belse\b)\s*${RUNNER_PREFIX}${POSITIONAL}(?=\s|$|[;&|)])`, 'm')
export function textRunsPositional(text) {
  return POSITIONAL_RUN_RX.test(flatPositionals(String(text)))
}
/** F6: every balanced ${N...} / ${@...} / ${*...} (N one or more digits), at any nesting depth, read as ${N}: the
 *  regexes then see the parameter however deep its modifier nests. An unbalanced one is left as it is, so nothing the
 *  regexes read before is lost. */
export function flatPositionals(text) {
  let out = ''
  let i = 0
  while (i < text.length) {
    const m = /^\$\{([1-9][0-9]*|[@*])(?=[^}])/.exec(text.slice(i, i + 24))
    if (!m) { out += text[i]; i++; continue }
    let depth = 0
    let j = i + 1
    for (; j < text.length; j++) {
      if (text[j] === '{') depth++
      else if (text[j] === '}' && --depth === 0) break
    }
    if (j >= text.length) { out += text[i]; i++; continue }
    out += '${' + m[1] + '}'
    i = j + 1
  }
  return out
}
// ...and when the wrapper hands it to a shell (sh "$1", . "$1", source, exec sh "$@"; never a shell's -c), that run is
// a shell run of the file, judged as running it directly with sh would be (the fleet meter: a wrapper sourcing an
// extracted function, which `sh redact.sh` itself passes).
const SHELL_POSITIONAL_RUN_RX = new RegExp(String.raw`(?:^|[;&|\n(]|\bthen\b|\bdo\b|\belse\b)\s*(?:(?:exec|command|nohup|builtin)\s+)*(?:(?:\S*\/)?(?:ba|z|da|k)?sh(?:\s+-(?![A-Za-z]*c)[A-Za-z]+)*|source|\.)\s+${POSITIONAL}(?=\s|$|[;&|)])`, 'm')
const WRAPPER_SHELL_RX = /^(?:\S*\/)?(?:(?:ba|z|da|k)?sh|source|\.)$/
// F4: "$@" / $* (any form) as the command word: the wrapper runs its arguments as a command
const RUNS_ALL_ARGS_RX = new RegExp(String.raw`(?:^|[;&|\n(]|\bthen\b|\bdo\b|\belse\b)\s*(?:(?:exec|command|nohup|builtin)\s+)*["']?\$(?:\{[@*]\}|[@*])["']?(?=\s|$|[;&|)])`, 'm')
/** F4: the shell functions the command defines (f() { ...; } and function f { ...; }), name -> body. The segmenter
 *  splits a definition at its separators, so the bodies are read over the segments joined by line breaks. */
let fnBodiesRead = {} // the last text and its bodies: the rules ask for the same command's many times
function fnBodiesOf(segs) {
  const text = segs.map((x) => x.own).join('\n')
  if (fnBodiesRead.text !== text) fnBodiesRead = { text, bodies: readFnBodies(text) }
  return fnBodiesRead.bodies
}
function readFnBodies(text) {
  const out = new Map()
  // the body runs to the closing brace the segmenter leaves on a line of its own (a ${1:-x} inside holds a brace too)
  for (const m of text.matchAll(/(?:^|[;&|{(\s])(?:function\s+([A-Za-z_][\w-]*)\s*(?:\(\s*\))?|([A-Za-z_][\w-]*)\s*\(\s*\))\s*\{([\s\S]*?)\n\s*\}(?=\s*(?:\n|$))/g)) out.set(m[1] ?? m[2], m[3])
  // F5: a body that hands a positional argument to another defined function runs what that function runs: its text
  // takes that function's text too. F6: every function it reaches that way, with no depth ceiling (a breadth-first
  // walk over the call graph; a function is read once, so a cycle ends). Bodies are read with flatPositionals.
  for (const [name, body] of out) out.set(name, flatPositionals(body))
  const callsWithPositional = (body, g) => new RegExp(String.raw`(?:^|[;&|\n({]|\bthen\b|\bdo\b|\belse\b)\s*(?:(?:exec|command|nohup|builtin)\s+)*${escapeRx(g)}(?=\s)[^\n;&|]*?${POSITIONAL}`, 'm').test(body)
  const calls = new Map([...out.keys()].map((f) => [f, [...out.keys()].filter((g) => g !== f && callsWithPositional(out.get(f), g))]))
  const expanded = new Map()
  for (const name of out.keys()) {
    const seen = new Set([name])
    const queue = [...calls.get(name)]
    let text = out.get(name)
    while (queue.length) {
      const g = queue.shift()
      if (seen.has(g)) continue
      seen.add(g)
      text += '\n' + out.get(g)
      queue.push(...calls.get(g))
    }
    expanded.set(name, text)
  }
  return expanded
}
// GATEFALSEDENY1224: the two rules below look at every earlier segment for each later one of each written file. A segment's words, the
// names it redirects into and the names it makes are therefore read once; nothing changes them.
const segReads = new WeakMap()
function segRead(seg) {
  let r = segReads.get(seg)
  if (r?.own !== seg.own) {
    const ws = shellWords(seg.own)
    r = { own: seg.own, ws, into: (ws?.redirects ?? []).map((w) => lastPart(w.value)), made: ws ? madeBySegment(seg, ws) : [] }
    segReads.set(seg, r)
  }
  return r
}
/** The wrapper a segment's words run and the arguments it gets, with the text this command wrote into it (a file an
 *  earlier segment wrote, or F4: a shell function the command defines); null when there is none. */
function hereWrittenWrapper(segs, j, vals) {
  const body = fnBodiesOf(segs).get(vals[0])
  if (body !== undefined) return { args: vals.slice(1), text: body, viaShell: false, fn: true }
  // the program word: the command itself, or a shell's / source's script word (F5: also the word after a shell option's
  // argument, -o NAME; the first non-option word is still tried first)
  const ats = [0]
  if (WRAPPER_SHELL_RX.test(vals[0])) {
    ats.length = 0
    const first = vals.findIndex((v, x) => x > 0 && !v.startsWith('-'))
    if (first > 0) ats.push(first)
    const sw = shellScriptWord(lastPart(vals[0]), vals.slice(1))
    const second = sw === null ? -1 : vals.indexOf(sw, 1)
    if (second > 0 && second !== first) ats.push(second)
    if (!ats.length) return null
  }
  for (const at of ats) {
    const prog = lastPart(vals[at] ?? '')
    if (!prog) continue
    for (let i = j - 1; i >= 0; i--) {
      const { ws, into } = segRead(segs[i])
      if (!into.includes(prog)) continue
      const writer = lastPart(unwrapRun(ws).rest[0]?.value ?? '')
      return { args: vals.slice(at + 1), text: flatPositionals(scriptTextOf(segs[i].own, segs[i].bodies ?? [], writer)), viaShell: at > 0 }
    }
  }
  return null
}
function wrapperRunsItsArgs(segs, j, rest, names) {
  const w = hereWrittenWrapper(segs, j, rest.map((x) => x.value))
  if (!w || !w.args.some((v) => names.some((t) => wordNamesFile(v, t)))) return false
  return textRunsPositional(w.text)
}
/** For shellRunsOnly: this segment hands one of `targets` to a wrapper written here that runs it with a shell. */
function wrapperShellRunsTarget(segs, j, vals, targets) {
  const w = hereWrittenWrapper(segs, j, vals)
  if (!w || !w.args.some((v) => targets.includes(v))) return false
  const line = w.text.split('\n', 1)[0]
  if (!w.fn && !w.viaShell && line.startsWith('#!') && !SHELL_SHEBANG.test(line)) return false
  if (SHELL_POSITIONAL_RUN_RX.test(w.text)) return true
  // F4: a wrapper that runs "$@" as the command, handed `sh FILE`: the shell runs FILE, as `sh FILE` directly would
  if (RUNS_ALL_ARGS_RX.test(w.text) && SYSTEM_SHELL_RX.test(w.args[0] ?? '')) {
    const script = w.args.slice(1).find((v) => !v.startsWith('-'))
    return script !== undefined && targets.includes(script) && !w.args.slice(1).some((v) => /^-[A-Za-z]*c[A-Za-z]*$/.test(v))
  }
  return false
}

export function madeFileParts(segs, upto) {
  const made = new Set(segs.slice(0, Math.max(0, upto)).flatMap((seg) => segRead(seg).made))
  made.delete('')
  return made
}
function madeBySegment(seg, ws) {
  const made = []
  const { rest } = unwrapRun(ws)
  const prog = lastPart(rest[0]?.value ?? '')
  const ownText = seg.own.includes('<<') || PRINTERS.has(prog)
  if (!ownText) for (const r of ws.redirects ?? []) if (r.value && r.value !== '/dev/null') made.push(lastPart(r.value))
  const vals = rest.slice(1).map((w) => w.value)
  const ops = vals.filter((v, x) => !v.startsWith('-') && !['-t', '--target-directory'].includes(vals[x - 1] ?? ''))
  if (COPY_PROGRAMS.has(prog)) {
    const t = vals.findIndex((v) => v === '-t' || v === '--target-directory')
    const tEq = vals.find((v) => v.startsWith('--target-directory='))
    if (t >= 0 || tEq) for (const src of ops) made.push(lastPart(src))
    else if (ops.length >= 2) made.push(lastPart(ops[ops.length - 1]))
  } else if (prog === 'tee') for (const v of ops) made.push(lastPart(v))
  return made
}

export function runsWrittenFile(segs, k, targets, cmd) {
  if (!targets.length) return false
  // a substitution's text with the command's own literal assignments spelled out (S=/abs; ... "$(cat $S/a.sh)")
  const lits = new Map([...String(cmd).matchAll(/(?:^|[;&|\s])([A-Za-z_]\w*)=([^\s;&|'"$`()<>]+)/g)].map((m) => [m[1], m[2]]))
  const subs = liveSubstitutions(cmd).flatMap((x) => {
    const e = x.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (m, a, b) => lits.get(a ?? b) ?? m)
    return e === x ? [x] : [x, e]
  })
  const names = copiedNames(segs, k, targets, subs)
  // names are writtenFileSpellings' per-directory spellings: laterRuns matches them exactly (47eeb016 R5)
  if (laterRuns(segs, k, names, { exactNames: true })) return true
  const subsName = subs.some((s) => namesAny(s, names))
  const startup = (a) => STARTUP_VARS.has(a.name) && (namesAny(a.value, names)
    || names.some((t) => t.startsWith(a.value.replace(/\/+$/, '') + '/')))
  // GATEPATHNORM1118 (e): a variable that holds the file's text (X=$(cat f), export X=$(<f), read/mapfile X < f) is code
  // where a shell takes it as code: eval, source, a shell's -c, a here-string to a shell, or the command word
  const fns = new Set([...String(cmd).matchAll(/(?:^|[;&|{(\s])(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\)\s*\{/g)].map((m) => m[1]))
  const tainted = new Set()
  const stdinNames = (own) => names.some((t) => new RegExp(`(?:^|[^<])<\\s*['"]?${escapeRx(t)}(?:['"\\s;|&)]|$)`).test(own))
  const refs = (v) => [...tainted].some((x) => new RegExp(`\\$\\{?${escapeRx(x)}(?![A-Za-z0-9_])`).test(v))
  // GATEPIPERUNNER1202: the file's text also reaches a program down a pipe, not only on its own stdin. hasText[j]: segment
  // j has the text (it names the file on its stdin or as an operand, takes a pipe from a segment that has it, or closes a
  // compound command a segment with the text ran in). A segment that takes such a pipe is judged as if the file were its
  // stdin, by the same rules (laterRuns, then the turned-around rule: a program not known to only read it runs it).
  const hasText = []
  const q = (v) => `'${v.replace(/'/g, `'\\''`)}'`
  for (let j = k + 1; j < segs.length; j++) {
    const s = segs[j]
    const all = wordsOf(s.own)
    const pipedIn = j > k + 1 && /^\|&?$/.test(segs[j - 1].sep ?? '') && hasText[j - 1] === true
    const closesCompound = /^(?:fi|done|esac|\}|\))$/.test(String(s.own).trim()) && hasText.slice(k + 1, j).some(Boolean)
    if (pipedIn || closesCompound || stdinNames(s.own) || (all ?? []).some((w) => names.some((t) => wordNamesFile(w.value, t)))) {
      hasText[j] = true
      // a segment with the text whose output goes to a descriptor other than 1 and 2, or to a process substitution,
      // hands it to whatever holds that descriptor (an earlier `exec 3> >(bash)`)
      if (/>&\s*\S|>\s*>\(/.test(String(s.own).replace(/(?<![0-9])[12]?>&[12](?![0-9])/g, ''))) return true
    }
    if (!all || !all.length) continue
    const { rest, assigns, splits, wrapped } = unwrapRun(all)
    const name = segCommand(rest)
    if (pipedIn && rest.length) {
      const fed = { ...s, own: `${s.own} < ${q(names[0])}` }
      if (laterRuns([segs[k], fed], 0, names, { exactNames: true })) return true
      if (namedByUnknownProgram(name, rest, fed.own, names, fns, madeFileParts(segs, j))) return true
    }
    // GATEPIPERUNNER1202: a shell with no script operand reads its heredoc as commands, run at this point of the command:
    // the body's segments are judged here, after the writer (judged alone, the body does not see that the file was written)
    if (SHELLS_ALL.has(name) && s.bodies.length && shellStdinIsCode(rest)) {
      for (const body of s.bodies) {
        const inner = shellSegments(body, { surface: 'security' })
        if (inner === null) return true
        // the body is code here, so a substitution in a quoted heredoc runs too: its text is read with the quotes dropped
        const live = String(cmd).replace(/<<(-?)\s*(['"])([A-Za-z_]\w*)\2/g, '<<$1$3')
        if (inner.length && runsWrittenFile([...segs.slice(0, j), ...inner], k, targets, live)) return true
      }
    }
    {
      const decl = DECLARERS.has(name) ? rest.slice(1).filter((w) => ASSIGN_RX.test(w.value)).map((w) => ({ name: w.value.slice(0, w.value.indexOf('=')), value: w.value.slice(w.value.indexOf('=') + 1) })) : []
      for (const a of [...assigns, ...decl]) if (subsName && a.value.includes(SUBST_MARK)) tainted.add(a.name)
      if ((name === 'read' || name === 'mapfile' || name === 'readarray') && stdinNames(s.own)) {
        for (const w of rest.slice(1)) if (!w.value.startsWith('-') && /^[A-Za-z_]\w*$/.test(w.value)) tainted.add(w.value)
      }
      if (tainted.size) {
        const vals = rest.map((w) => w.value)
        if (vals.length && refs(vals[0])) return true
        if ((name === 'eval' || name === 'source' || name === '.') && vals.slice(1).some(refs)) return true
        if (CODE_RUNNER_RX.test(name) && vals.some((v, i) => i > 0 && /^-[A-Za-z]*[ceE]$/.test(v) && refs(vals[i + 1] ?? ''))) return true
        if (CODE_RUNNER_RX.test(name) && s.own.includes('<<<') && refs(s.own.slice(s.own.indexOf('<<<')))) return true
      }
    }
    const declared = DECLARERS.has(name)
      ? rest.slice(1).filter((w) => ASSIGN_RX.test(w.value)).map((w) => ({ name: w.value.slice(0, w.value.indexOf('=')), value: w.value.slice(w.value.indexOf('=') + 1) }))
      : []
    if ([...assigns, ...declared].some(startup)) return true
    if (splits.some((v) => namesAny(v, names))) return true
    if (rest.length && wrapped) {
      const stdin = names.filter((t) => new RegExp(`(?:^|[^<])<\\s*['"]?${escapeRx(t)}`).test(s.own)).map((t) => ` < ${q(t)}`).join('')
      if (laterRuns([segs[k], { ...s, own: rest.map((w) => q(w.value)).join(' ') + stdin }], 0, names, { exactNames: true })) return true
    }
    if (rest.length && optionProgramRuns(name, rest, names)) return true
    // GATEPATHNORM1118 (b)(c)(d): any other program naming it, and an assignment before the command that names it
    if (rest.length && namedByUnknownProgram(name, rest, s.own, names, fns, madeFileParts(segs, j))) return true
    if (rest.length && wrapperRunsItsArgs(segs, j, rest, names)) return true
    if (rest.length && assigns.some((a) => names.some((t) => wordNamesFile(a.value, t)))) return true
    if (subsName && substAsCode(rest, name)) return true
    // (e) a here-string holding a substitution that reads the file (bash <<< "$(cat f)"). This used to need no rule: the
    // shared parser could not read `<<<` and the command fell to the fail-closed reading. Since the parser reads `<<<`
    // as one operator (self-pace-gate, 7d03a5e26) the gate decides it here, and fail-closed: denied unless every
    // program the text reaches is a known data-only reader.
    if (subsName && s.own.includes('<<<') && !hereStringOnlyReachesReaders(segs, j)) return true
    // GATEPIPERUNNER1202: the same for an unquoted heredoc whose body holds such a substitution (its text is expanded
    // into the body before the program reads it)
    if (subsName && s.bodies.some((b) => b.includes(SUBST_MARK)) && !hereStringOnlyReachesReaders(segs, j)) return true
  }
  return false
}

// Programs that only read the text on their stdin as data and cannot run it or write a file named in it. A list of
// runners cannot be complete (any interpreter, scheduler, remote shell or tool with a shell escape reads stdin), so the
// here-string rule asks the opposite question. Kept short on purpose: an entry here is a promise about every option.
const STDIN_DATA_READERS = new Set(['wc', 'grep', 'head', 'tail', 'cut', 'tr', 'cat', 'jq'])
// True when the here-string's segment and every segment a pipe takes its stdin on to start with one of those readers,
// with no wrapper, compound keyword, group or process substitution in the span. Anything else is false (deny).
function hereStringOnlyReachesReaders(segs, j) {
  for (let m = j; m < segs.length; m++) {
    if (m > j && !/^\|&?$/.test(segs[m - 1].sep ?? '')) break
    const own = segs[m].own ?? ''
    if (/[<>]\(/.test(own)) return false
    // Output sent to a descriptor (>&3, >&"${COPROC[1]}") or to a variable target (> "$f") leaves the span this rule
    // can follow: the reader would hand the text to whatever holds that descriptor. 2>&1 and 1>&2 stay allowed.
    if (/>&\s*\S|>\|?\s*["']?\$/.test(own.replace(/[12]>&[12](?![0-9])/g, ''))) return false
    const words = wordsOf(own)
    if (!words || !words.length) return false
    const { rest, wrapped } = unwrapRun(words)
    if (wrapped || !rest.length) return false
    if (!STDIN_DATA_READERS.has(String(segCommand(rest)).split('/').pop())) return false
  }
  return true
}

// GATEPATHNORM1118: the run checks compare names as the command spells them. The same file spelled another way (a
// relative name after a directory change, ./, ../, //, /./, an absolute path for a relative write) is the same file:
// every word of a later segment that resolves, at the directory that segment runs in, to a written (or copied) file
// is added as one more spelling of it. Only spellings are added, never taken away, so this can only deny more. Where a
// directory cannot be followed (a cd or a wrapper chdir to a variable, a write at an unknown directory), a word with
// the same last path part counts, as the lost-cwd reading does for the text (WRITEGATERELPATH1115).
const UNRESOLVABLE_WORD_RX = /[$`*?[\]\u0000]/
function resolvedAt(word, cwd) {
  if (!word || word.startsWith('-') || UNRESOLVABLE_WORD_RX.test(word)) return null
  if (word.startsWith('/')) return resolve(word)
  if (word === '~' || word.startsWith('~/')) return resolve(expandHome(word === '~' ? '~/' : word))
  if (word.startsWith('~')) return null
  return cwd ? resolve(cwd, word) : null
}
const lastPart = (p) => { const s = String(p).replace(/\/+$/, ''); return s.slice(s.lastIndexOf('/') + 1) }
export function writtenFileSpellings(segs, k, targets, ctx) {
  const names = new Set(targets)
  const abs = new Set()
  const lostParts = new Set()
  const add = (n, cwd) => {
    const a = resolvedAt(n, cwd)
    if (a) abs.add(a)
    else if (!n.startsWith('-') && lastPart(n)) lostParts.add(lastPart(n))
  }
  // a literal value the command assigns itself (S=/abs/dir) stands for its $S and ${S}, in the names and in the cds
  const lit = new Map()
  const learn = (own) => {
    const ws = shellWords(own)
    if (!ws || !ws.length) return
    const { assigns, rest } = unwrapRun(ws)
    if (rest.length) return
    for (const a of assigns) if (a.value && !/[$`*?\s]/.test(a.value)) lit.set(a.name, a.value)
  }
  const expand = (w) => String(w).replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (m, x, y) => lit.get(x ?? y) ?? m)
  for (let i = 0; i <= k; i++) learn(segs[i].own)
  for (const t of targets) { add(t, ctx.cwd); if (expand(t) !== t) add(expand(t), ctx.cwd) }
  // the directory each later segment's command runs in (its wrapper's chdir included); null where it cannot be followed
  // (a later absolute cd makes it known again)
  const where = []
  const c = { ...ctx }
  const segWords = []
  for (let j = k + 1; j < segs.length; j++) {
    learn(segs[j].own)
    const body = subshellParts(segs[j].own).body
    const ws = shellWords(body)
    const wsx = shellWords(expand(body))
    let here = c.cwd ?? null
    for (const d of wsx ? unwrapRun(wsx).chdirs : []) here = here === null ? null : resolvedAt(d, here)
    where[j] = here
    // the words, the write redirects, and the stdin redirects (sh < "$F": the spelling is only in the input redirect;
    // a heredoc, a here-string, an fd duplication and a process substitution are not a file read)
    const stdinWords = [...body.matchAll(/(?:^|[^<])<(?![<&(])\s*(['"]?)([^\s;&|'"<>()`]+)\1/g)].map((m) => m[2])
    segWords[j] = ws ? [...ws.map((w) => w.value), ...(ws.redirects ?? []).map((r) => r.value), ...stdinWords] : []
    cwdAfterSegment(expand(body), c)
  }
  // F2 (Dani 81347): on a case-insensitive file system (macOS, Windows; ctx.caseInsensitiveFs overrides) a case variant
  // of the path is the same file; and $PWD / ${PWD} is the directory the segment runs in
  const ci = ctx.caseInsensitiveFs ?? (process.platform === 'darwin' || process.platform === 'win32')
  const same = (x, y) => x === y || (ci && x.toLowerCase() === y.toLowerCase())
  const matches = (w0, j) => {
    const w = expand(w0).replace(/\$\{PWD\}|\$PWD(?![A-Za-z0-9_])/g, (m) => where[j] ?? m)
    const a = resolvedAt(w, where[j])
    if (a && (abs.has(a) || (ci && [...abs].some((x) => same(x, a))))) return true
    if (!lostParts.size && where[j] !== null) return false
    // an unknown directory on either side: the last path part decides
    const part = lastPart(w)
    if (!part || w.startsWith('-') || UNRESOLVABLE_WORD_RX.test(w)) return false
    return [...lostParts].some((p) => same(p, part)) || (where[j] === null && !w.startsWith('/') && [...abs].some((x) => same(lastPart(x), part)))
  }
  // a copy made later is one more written file: its spellings are added the same way, until nothing new appears
  for (let round = 0; round <= segs.length; round++) {
    let grew = false
    for (let j = k + 1; j < segs.length; j++) {
      const ws = segWords[j].map(expand)
      // (a) a symlink made to a directory that holds the file: the file's path through the link is one more path of it
      if (lastPart(ws[0] ?? '') === 'ln' && ws.some((v) => /^-[A-Za-z]*s/.test(v))) {
        const ops = ws.slice(1).filter((v) => !v.startsWith('-'))
        const src = ops.length === 2 ? resolvedAt(ops[0], where[j]) : null
        const link = ops.length === 2 ? resolvedAt(ops[1], where[j]) : null
        if (src && link) for (const a of [...abs]) if (a.startsWith(src + '/') && !abs.has(link + a.slice(src.length))) { abs.add(link + a.slice(src.length)); grew = true }
      }
      // (d) python -m MOD runs MOD.py (or MOD/__main__.py) from the directory it runs in: MOD is a spelling of the file
      const m = ws.indexOf('-m')
      if (m > 0 && /^python[\d.]*$/.test(lastPart(ws[0])) && ws[m + 1] && !names.has(segWords[j][m + 1])) {
        const mod = ws[m + 1].replace(/\./g, '/')
        if ([`${mod}.py`, `${mod}/__main__.py`].some((c) => { const a = resolvedAt(c, where[j]); return !!a && abs.has(a) })) { names.add(segWords[j][m + 1]); grew = true }
      }
      for (const w of segWords[j]) if (!names.has(w) && matches(w, j)) { names.add(w); grew = true }
    }
    for (const n of copiedNames(segs, k, [...names])) {
      if (names.has(n)) continue
      names.add(n)
      grew = true
      const j = segWords.findIndex((ws, i) => i > k && ws?.includes(n))
      add(n, j > k ? where[j] : null)
    }
    if (!grew) break
  }
  return [...names]
}

const PRINTERS = new Set(['echo', 'printf'])
// The escapes printf (format and %b), echo -e and a POSIX echo decode: \\ and the letter escapes, octal (\NNN, \0NNN),
// hex (\xHH) and \uHHHH. A decoded control character is a line break for the reading (it ends a word).
const PRINT_ESC = { a: '\n', b: '\n', f: '\n', n: '\n', r: '\n', t: ' ', v: '\n', e: '\n', E: '\n', c: '\n', '\\': '\\' }
export function decodePrintEscapes(s) {
  return String(s).replace(/\\(?:0([0-7]{0,3})|([0-7]{1,3})|x([0-9A-Fa-f]{1,2})|u([0-9A-Fa-f]{1,4})|([abfnrtveEc\\]))/g,
    (m, o0, o, x, u, c) => {
      if (c !== undefined) return PRINT_ESC[c]
      const code = o0 !== undefined ? parseInt(o0 || '0', 8) : o !== undefined ? parseInt(o, 8) : parseInt(x ?? u, 16)
      return code < 0x20 || code === 0x7f ? '\n' : String.fromCharCode(code)
    })
}

// INSTRWRITEEXEC1105: the text a segment puts into the file it writes, as a script would read it. printf/echo: what
// they print, i.e. their arguments' values (a printf argument on its own line), an escape as the break it prints; a
// reader: its heredoc bodies only (it copies file contents, not its arguments); any other program (sed, awk, an
// interpreter): its own text and bodies. Words that do not split: the own text, as for any other program.
function scriptTextOf(own, bodies, name) {
  if (PRINTERS.has(name)) {
    const words = shellWords(own)
    const vals = words ? words.slice(1).map((w) => w.value).filter((v) => !/^-[neE]+$/.test(v)) : [own]
    return [decodePrintEscapes(vals.join(name === 'printf' ? '\n' : ' ')), ...bodies].join('\n')
  }
  if (READERS.has(name)) return bodies.join('\n')
  return [own, ...bodies].join('\n')
}

// Commands that only read a file they name (the output redirect is checked apart).
const READERS = new Set(['cat', 'head', 'tail', 'less', 'more', 'grep', 'egrep', 'fgrep', 'rg', 'jq', 'wc', 'ls',
  'stat', 'file', 'shasum', 'sha1sum', 'sha256sum', 'md5', 'md5sum', 'diff', 'cmp', 'echo', 'printf', 'test', '[',
  'readlink', 'realpath', 'basename', 'dirname', 'du', 'pwd', 'cd', 'pushd', 'popd'])
const GIT_READ = new Set(['diff', 'log', 'show', 'status', 'blame', 'ls-files', 'grep', 'rev-parse', 'ls-tree', 'cat-file', 'check-ignore'])
const INTERPRETERS = new Set(['python', 'python3', 'node', 'bash', 'sh', 'zsh'])
// Commands that change what a DIRECTORY holds: pointed at a directory that
// contains a protected path, they reach it without naming it.
const DIR_CHANGERS = new Set(['rm', 'rmdir', 'mv', 'cp', 'rsync', 'ln', 'install', 'tar', 'bsdtar', 'gtar', 'unzip',
  'cpio', 'patch', 'ditto', '7z', '7za', 'chmod', 'chown', 'chflags', 'find', 'jar', 'pax', 'ar', 'xar', 'unar'])

// DLGATEHOLES1223: does a wrapper or an assignment stand before a program that changes a directory on the way to a protected
// path (`nice rm -r store`, `watch 'ls; rm -r store'`)? Each command is judged by the words it is given itself.
function changesDirBehind(words, ctx) {
  const changes = (w) => {
    const name = commandName(w)
    return DIR_CHANGERS.has(name) && !isReadOnlyFsCommand(w, name) && !(name === 'cp' && cpOnlyReadsProtected(w, ctx))
      && hitsIn(w.map((x) => x.value).join(' '), ctx).length > 0
  }
  return behindWrapper(words).some(({ command, texts }) => command === UNREAD.command || (!!command && changes(command))
    || texts.some((t) => (shellSegments(t) ?? [{ own: t }]).some((s) => {
      const w = wordsOf(s.own)
      return w.length > 0 && (changes(w) || changesDirBehind(w, ctx))
    })))
}

// CPDESTDIR1104: the programs whose landing place is judged always (see landingDenied), and the extracting programs'
// target-directory flags.
const COPIERS = new Set(['cp', 'mv', 'install', 'ln', 'rsync', 'ditto'])
const COPIER_WORD_RX = /(?:^|[\s;&|(/`"'])(?:cp|mv|install|ln|rsync|ditto)(?=\s|$)/
const EXTRACT_DIR_FLAGS = { __proto__: null, tar: ['-C', '--directory', '--cd'], bsdtar: ['-C', '--directory', '--cd'], gtar: ['-C', '--directory', '--cd'],
  unzip: ['-d'], cpio: ['-D', '--directory'], patch: ['-d', '--directory'], '7z': ['-o'], '7za': ['-o'],
  // DBGATEEXTRACT1209: jar x (-C / --dir), ar x (GNU --output), xar -x (-C), unar (-o / -output-directory)
  jar: ['-C', '--dir'], ar: ['--output'], xar: ['-C'], unar: ['-o', '-output-directory', '--output-directory'] }
// python -m zipfile -e ARCHIVE DIR / python -m tarfile -e ARCHIVE [DIR]: the target directory, '' for the cwd, or null
// when the run is no such extract
const PY_NAME_RX = /^python(?:\d+(?:\.\d+)*)?$/
function pyArchiveExtract(vals) {
  let i = 1
  let mod = null
  // an option cluster is read from the left, as python reads it: the first c, m, W or X decides, and its value is the
  // rest of the word or, when the rest is empty, the next word (-Im MOD, -mMOD, -W ignore, -Wonce, -Ximporttime)
  outer: for (; i < vals.length; i++) {
    const v = vals[i]
    if (!v.startsWith('-') || v === '-') return null // a script or stdin: no -m module run
    if (v === '--check-hash-based-pycs') { i++; continue }
    if (v.startsWith('--')) continue
    for (let k = 1; k < v.length; k++) {
      const ch = v[k]
      if (ch === 'm' || ch === 'W' || ch === 'X') {
        let val = v.slice(k + 1)
        if (!val) val = vals[++i] ?? ''
        if (ch === 'm') { mod = val; i++; break outer }
        continue outer
      }
    }
  }
  if (mod !== 'zipfile' && mod !== 'tarfile') return null
  const at = vals.findIndex((v, k) => k >= i && (v === '-e' || v === '--extract'))
  if (at < 0) return null
  const ops = vals.slice(at + 1).filter((v) => !v.startsWith('-'))
  return ops.length >= 2 ? ops[1] : ''
}
// pax: -r without -w reads an archive into the cwd (-rw copies into its last operand, a directory changer's operand)
const paxMode = (vals) => {
  const cl = vals.slice(1).filter((v) => /^-[A-Za-z]+$/.test(v)).join('')
  return cl.includes('r') ? (cl.includes('w') ? 'copy' : 'read') : null
}
const extractCluster = (v) => v === '--extract' || (!v.startsWith('--') && /^-?[A-Za-z]*x/.test(v))
// The target directory an extracting program writes into (null when it names none, or does not extract). Joined
// (`-Cdir`, `--directory=dir`, 7z's `-odir`) and separate (`-C dir`) forms.
function extractTargetDir(vals, name) {
  if (['tar', 'bsdtar', 'gtar'].includes(name)) {
    const extract = vals.some((v) => v === '--extract' || v === '--get' || (!v.startsWith('--') && /^-?[A-Za-z]*x/.test(v)))
    if (!extract) return null
  }
  if (name === 'cpio' && !vals.some((v) => /^-[A-Za-z]*i/.test(v) || v === '--extract')) return null
  if ((name === '7z' || name === '7za') && !['x', 'e'].includes(vals[0])) return null
  let dir = null
  for (let i = 0; i < vals.length; i++) {
    const v = vals[i]
    for (const f of EXTRACT_DIR_FLAGS[name]) {
      if (v === f && f !== '-o') dir = vals[i + 1] ?? null
      else if (f.startsWith('--') && v.startsWith(f + '=')) dir = v.slice(f.length + 1)
      else if (!f.startsWith('--') && v.startsWith(f) && v.length > f.length) dir = v.slice(f.length)
    }
  }
  return dir
}

// A directory named .claude copied or moved INTO an agent directory (ENVRELAXGATE1104): `cp -r /tmp/x/.claude .` in
// agents/<name> lands on its .claude/settings.json without naming it, and agents/<name> itself is not an ancestor (every
// sub-agent works there). So: a directory changer with a source word whose last part is (or globs onto) .claude, and the
// cwd or a word under the install's agents/. A content copy (`cp -r x/. .`, an archive) is not seen: stated limit.
const CLAUDE_DIR_WORD_RX = /\.claude(?:-config)?(?![\w-])|(?:^|[\s/'"])\.[^\s/'"]*[*?[]/i
function claudeDirCopyIn(words, ctx) {
  const vals = words.slice(1).map((w) => w.value).filter((v) => v && !v.startsWith('-'))
  const named = vals.some((v) => {
    const last = normalizePathSegments(v).filter(Boolean).pop() ?? ''
    return nameForms(last).some((f) => f === '.claude' || f === '.claude-config'
      || (f.startsWith('.') && GLOB_CHAR_RX.test(f) && (globMatchesName(f, '.claude') || globMatchesName(f, '.claude-config'))))
  })
  if (!named) return false
  const agentsKey = pathKey(join(ctx.root, 'agents'))
  const inAgents = (p) => !!p && underKey(pathKey(p), agentsKey)
  if (inAgents(ctx.cwd)) return true
  return vals.some((v) => inAgents(v.startsWith('/') || v === '~' || v.startsWith('~/') ? expandHome(v === '~' ? '~/' : v) : (ctx.cwd ? resolve(ctx.cwd, v) : null)))
}

// Programs that write into the CWD when no target directory is named: an
// archive extracted, a patch applied (Dani 56276 2a). The names they create
// come from the archive or the patch, not from the command.
const IMPLICIT_WRITER_RX = /(?:^|[\s;&|(/`"'])(?:tar|bsdtar|gtar|unzip|patch|cpio|7z|7za|jar|pax|ar|xar|unar|zipfile|tarfile)(?=\s|$)/
// UNKCWDEXTRACT1121 (review round 2, R2/R3): a program that runs text it is given as commands: one in RESHELL_NAMES at the command
// position (a shell -- fish, mksh, ash, busybox too --, eval, xargs, find with -exec/-execdir/-ok/-okdir, ...), or env with
// -S/--split-string. The program word counts by its last path part (any path: fail closed). An extract word is looked for with the quotes and backslashes taken off (`t"a"r`, `un''zip`, `ta\r`).
const SHELLS_ALL = new Set([...SHELL_RUNNERS, 'fish', 'mksh', 'ash', 'tcsh', 'csh'])
const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir'])
const STDIN_SCRIPTS = new Set(['/dev/stdin', '/dev/fd/0', '/proc/self/fd/0'])
// GATEPIPERUNNER1202 (review, Samu): a shell reads its stdin as the script unless it has a script operand (-c's code takes
// that place, so it is one). An option's value (a cluster with o, O or C, --rcfile, --init-file, --init-command) is not an
// operand; with -s the operands are arguments; an operand that is the stdin, or an expansion that may name it, counts as
// the stdin (fail closed).
function shellStdinIsCode(rest) {
  const words = rest.slice(1).map((w) => w.value)
  let s = false
  const stdinOp = (v) => v === undefined || s || STDIN_SCRIPTS.has(v) || /[$`]/.test(v) || v.includes(SUBST_MARK)
  for (let i = 0; i < words.length; i++) {
    const v = words[i]
    if (v === '--' || v === '-') return stdinOp(words[i + 1])
    if (v === '--rcfile' || v === '--init-file' || v === '--init-command') { i++; continue }
    if (v.startsWith('--')) continue
    if (/^[-+][A-Za-z]+$/.test(v)) {
      if (v[0] === '-' && v.includes('s')) s = true
      if (/[oOC]/.test(v)) i++
      continue
    }
    return stdinOp(v)
  }
  return true
}
const writerWordIn = (text) => IMPLICIT_WRITER_RX.test(String(text ?? '').replace(/["'\\]/g, ''))
function reshells(rest, splits) {
  if (splits && splits.length) return true
  if (!rest.length) return false
  // the gate's own list of re-shelling programs (RESHELL_NAMES: shells, eval/source, interpreters, xargs, find, watch, ...), by the
  // program word's last path part, a version suffix ignored (python3.12, bash5); find only with an -exec form
  const v = rest[0].value
  const n = (commandName(rest) || v.slice(v.lastIndexOf('/') + 1)).toLowerCase().replace(/[\d.]+$/, '')
  return n === 'find' ? rest.some((w) => FIND_EXEC.has(w.value)) : RESHELL_NAMES.has(n)
}
// GATEUNZIPFLAG1225: unzip reads its options only before the archive name; the word after -P (the password) and, on Linux
// builds, after -O / -I (a character set) is a value
const unzipArgs = (args) => {
  const kept = []
  let i = 0
  for (; i < args.length && args[i].startsWith('-'); i++) {
    kept.push(args[i])
    if (/^-[A-HJ-NQ-Za-z]*[IOP]$/.test(args[i])) i++
  }
  return [...kept, ...args.slice(i)]
}
// ...so -p / -c send the members to stdout only there; an option word this does not read keeps the extract
const unzipToStdout = (args) => {
  let found = false
  for (const v of args) {
    if (!v.startsWith('-')) break
    const m = /^-(?!$)([A-HJ-NQ-Za-z]*)(?:[IOP].*)?$/s.exec(v)
    if (!m) return false
    if (/[pc]/.test(m[1])) found = true
  }
  return found
}
function writesIntoCwd(words, name) {
  const all = words.map((w) => w.value)
  const vals = name === 'unzip' ? [all[0], ...unzipArgs(all.slice(1))] : all
  const named = (...flags) => vals.some((v, i) => flags.some((f) =>
    v === f ? i + 1 < vals.length : v.startsWith(f + '=') || (f.length === 2 && v.startsWith(f) && v.length > 2)))
  if (name === 'tar' || name === 'bsdtar' || name === 'gtar') {
    const extract = vals.slice(1).some((v) => v === '--extract' || v === '--get' || (!v.startsWith('--') && /^-?[A-Za-z]*x/.test(v)))
    // UNKCWDEXTRACT1121 (review round 3, Dani 3): -O / --to-stdout writes the members to stdout, no file. The -O is read only in an option
    // cluster of letters (`-xzOf`, or the dashless first word `xzOf`), never in a file name or any other word.
    const toStdout = vals.slice(1).some((v, i) => v === '--to-stdout' || /^-[A-Za-z]*O[A-Za-z]*$/.test(v) || (i === 0 && /^[A-Za-z]*O[A-Za-z]*$/.test(v)))
    return extract && !toStdout && !named('-C', '--directory', '--cd')
  }
  if (name === 'unzip') return !named('-d') && !unzipToStdout(vals.slice(1))
  if (name === 'patch') return !named('-d', '--directory')
  if (name === 'cpio') return vals.slice(1).some((v) => /^-[A-Za-z]*i/.test(v) || v === '--extract') && !named('-D', '--directory')
  if (name === '7z' || name === '7za') return ['x', 'e'].includes(vals[1]) && !vals.some((v) => v.startsWith('-o'))
  // DBGATEEXTRACT1209: the extractors the list above missed
  if (name === 'jar') return extractCluster(vals[1] ?? '') && !named('-C', '--dir')
  if (name === 'ar') return extractCluster(vals[1] ?? '') && !named('--output')
  if (name === 'xar') return vals.slice(1).some((v) => /^-[A-Za-z]*x/.test(v)) && !named('-C')
  if (name === 'unar') return !named('-o', '-output-directory', '--output-directory')
  if (name === 'pax') return paxMode(vals) === 'read'
  if (PY_NAME_RX.test(name)) return pyArchiveExtract(vals) === ''
  return false
}

// GIT (Samu 56294/56299/56310, Dani 56284/56308; measured on a throwaway clone, probes/gitprobe-2b-1030.txt): a
// worktree shares the main checkout's refs and .git/config, so `merge --ff-only origin/<branch>` in the install can take
// a commit any worktree put under refs/remotes/origin; `pull --ff-only origin <branch>` fetches the ref itself and does
// not, unless the remote's address is redirected (url.*.insteadOf from -c, from the GIT_CONFIG_* environment or from the
// user's config). So:
//   - everywhere: no write of refs/remotes/* (update-ref, a refspec onto it, branch -f/-m/-c on an origin name), no
//     write of the remote/hook config keys (any scope), no -c or --config-env with such a key, no GIT_CONFIG_* / GIT_DIR /
//     GIT_WORK_TREE in the command;
//   - in the install's main checkout (the cwd or a -C/--git-dir/--work-tree inside it, an unresolved one counted as
//     inside): only reads, `fetch [origin]` and exactly `pull --ff-only origin <branch>`, plus `checkout -- <paths>` and
//     `restore <paths>` with no ref (they put back the reviewed tree: the host update skill's clean-up step); every
//     other writing subcommand is denied, and so is any -c there.
const GIT_WORD_RX = /(?:^|[\s;&|(/`"'])git(?=\s|$)/
const GIT_ENV_RX = /(?:^|[\s;&|(])(?:export\s+|env\s+)?GIT_(?:CONFIG\w*|DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|SSH_COMMAND|SSH|EXEC_PATH|TEMPLATE_DIR|ALTERNATE_OBJECT_DIRECTORIES)=/
// core.worktree (PLUGINDIRGIT1125, Samu's #3145 review): it points a repository's work tree anywhere, and the work-tree
// rule (dynGitDeny) reads the .git entry, not this key
const GIT_PROTECTED_KEY_RX = /^(?:remote\..+\.(?:url|pushurl|fetch|pushurl)|core\.hookspath|core\.worktree|include\.path|includeif\..+|url\..+\.(?:insteadof|pushinsteadof))$/i
const GIT_ROOT_READS = new Set([...['diff', 'log', 'show', 'status', 'blame', 'ls-files', 'grep', 'rev-parse', 'ls-tree', 'cat-file'],
  'rev-list', 'merge-base', 'describe', 'shortlog', 'for-each-ref', 'show-ref', 'name-rev', 'check-ignore', 'count-objects',
  'ls-remote', 'cherry', 'whatchanged', 'version', 'help'])
const GIT_FETCH_FLAGS = new Set(['-q', '--quiet', '--prune', '-p'])

// The git words of a segment: the words after any leading assignments and `env`, or null when it is not git.
function gitWords(words) {
  let i = 0
  while (i < words.length && ASSIGN_RX.test(words[i].value)) i++
  if (words[i]?.value === 'env') { i++; while (i < words.length && (ASSIGN_RX.test(words[i].value) || words[i].value.startsWith('-'))) i++ }
  const rest = words.slice(i)
  return commandName(rest) === 'git' ? rest : null
}

// The directory after a segment (cwdAfterSegment), and one thing it cannot see: a cd joined to the next command by ";" or a
// newline, not "&&", that may FAIL. bash then runs the next command in the old directory, so "cd <dir>; git ..." would
// write the install when <dir> is missing (found while measuring Dani 60251's case 4). A target that does not exist now is
// such a cd: the directory after it is unknown, which the git rule takes as the install. With "&&" a failed cd runs
// nothing after it, and an existing directory is taken as reached. A FILE fails a cd too (Dani 60262: "cd <file> ||
// git ..." runs the git only then), so the test is "a directory", not "exists".
function isDirectory(p) {
  try { return statSync(p).isDirectory() } catch { return false }
}

// UNKCWDEXTRACT1121 (review round 3, Dani 2): `D=/abs/dir && cd $D && tar -x -C bin`. A `cd $NAME` / `cd ${NAME}` (or `pushd`, and a
// plain `/sub/dir` after it) whose NAME the same command sets to an ABSOLUTE literal is a literal cd, not an unknown one. What counts as
// "sets" is the rule the gate family already uses for a literal variable (self-pace-gate definiteAssignments, as the mail gate's
// ISSUE2582): the assignment is a segment of its own, assigned once, every separator from it to the use is `&&` or `;`, and the command
// holds no group, subshell, compound command or variable-setting builtin (the heredocs are taken out first, see below). Anything else
// stays an unknown directory.
// The text without its heredocs: each `<<TAG` operator and the body lines up to the closing TAG line are taken out (a heredoc is data for
// the command it feeds, it cannot set a variable of the shell that runs the command). null: a heredoc that is not closed.
const HEREDOC_OP_RX = /(?<!<)<<(?!<)-?[ \t]*(['"]?)([A-Za-z_]\w*)\1/g
function withoutHeredocs(text) {
  const lines = String(text).split('\n')
  const out = []
  for (let i = 0; i < lines.length; i++) {
    const tags = []
    const line = lines[i].replace(HEREDOC_OP_RX, (m, _q, tag) => { tags.push([tag, m.startsWith('<<-')]); return '' })
    out.push(line)
    for (const [tag, dash] of tags) {
      let closed = false
      for (i++; i < lines.length; i++) {
        if ((dash ? lines[i].replace(/^\t+/, '') : lines[i]) === tag) { closed = true; break }
      }
      if (!closed) return null
    }
  }
  return out.join('\n')
}
// DBGATECLOSEDWRITE1226: the text without the bodies of QUOTED heredocs that feed no shell (`python3 - <<'EOF'`, `cat
// > f <<'EOF'`): there a `$` is a character of the program's text, no expansion, so the closed rule does not read it
// (the rules above still do). A heredoc on a line that names a shell or a runner (bash, ssh, eval, sudo, xargs, ...) is
// kept (the whole line is read, `cat <<'E' | bash` too). MEASURED (2026-12-27): about 50 real commands (Python patches, PR texts) were denied
// by code text such as `"/$(f)"` or `'/%s' % p` inside such a body.
const SHELL_FED_RX = /(?:^|[\s;&|(`$])(?:ba|z|da|k|fi|c|tc|)sh\b|\b(?:eval|source|exec|ssh|su|sudo|doas|env|xargs|parallel|tmux|screen|script|watch|nohup|time|command|builtin|osascript|expect)\b|(?:^|[\s;&|])\.\s/
// a body that may start a shell itself (`os.system("cp x $D")`, `subprocess.run(..., shell=True)`, `execSync`) or expands
// variables in a path (`os.path.expandvars`): there a `$` may become an expansion after all, so it stays read
const BODY_SHELL_RX = /\b(?:system|popen|Popen|subprocess|spawn\w*|exec\w*|check_output|check_call|getoutput|getstatusoutput|run|call|expandvars|Template)\s*\(|child_process|\bshell\s*[:=]|\b(?:ba|z|da|k)?sh\s+-\w*c\b/
function withoutQuotedBodies(text) {
  const t = String(text)
  if (!t.includes('<<')) return t
  const lines = t.split('\n')
  const out = []
  const body = []
  for (let i = 0; i < lines.length; i++) {
    out.push(lines[i])
    const ops = [...lines[i].matchAll(HEREDOC_OP_RX)]
    if (!ops.length) continue
    const keep = ops.some((m) => !m[1]) || SHELL_FED_RX.test(lines[i])
    for (const m of ops) {
      const dash = m[0].startsWith('<<-')
      let closed = false
      for (i++; i < lines.length; i++) {
        if ((dash ? lines[i].replace(/^\t+/, '') : lines[i]) === m[2]) { closed = true; break }
        if (keep) out.push(lines[i])
        else body.push(lines[i])
      }
      // a body that may start a shell is read after all (put back where it stood); not closed: the shell reads the rest
      // as the body too (a view of the command may also end before the tag)
      if (!keep && BODY_SHELL_RX.test(body.join('\n'))) out.push(...body)
      body.length = 0
      if (closed) out.push(lines[i])
    }
  }
  return out.join('\n')
}
// Returns segment index -> the segment text with the literal in place (`cd '<dir>'`); the other segments are read as written.
function literalCdSegments(cmd, segs) {
  const out = new Map()
  if (!cmd.includes('$') || !cmd.includes('=')) return out
  // B9 (Revizor k868d): a hidden re-evaluator may set the variable from text the gate does not see; develop's reader
  // missed `\. f`, `'.' f`, `"source" f`, `builtin source f` (MEASURED: develop followed the cd and passed the write)
  if (hiddenSetter(cmd)) return out
  const bare = withoutHeredocs(cmd)
  if (bare === null) return out
  let split
  let defs
  try {
    split = protectedSplit(bare)
    defs = definiteAssignments(pipesPastAssignments(split))
  } catch { return out }
  if (!split.quoteAware || split.segs.length !== segs.length) return out
  segs.forEach((seg, i) => {
    const known = defs[i]
    if (!known || !known.size || split.segs[i] !== withoutHeredocs(String(seg.own))?.trim()) return
    const w = shellWords(seg.own)
    if (!w || !w.length || !['cd', 'pushd'].includes(w[0].value)) return
    const arg = w.slice(1).find((x) => !/^-[LPe@]+$/.test(x.value))
    // `dollar` marks an UNQUOTED expansion; a double-quoted one (`cd "$D"`) is read too, but a segment with a single quote or a
    // backslash may hold the literal text `$D` (`cd '$D'`, `cd \$D`): left unknown. Only the text after the command word counts: the
    // word itself may be written `c\d`, `\cd`, `'cd'` (ESCAPEDCD1210), the shell reads each as cd
    if (!arg || (!arg.dollar && /['\\]/.test(String(seg.own).replace(/^\s*\S+/, '')))) return
    const m = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))((?:\/[^$`*?[\]{}~\s'"\\]*)?)$/.exec(arg.value)
    const v = m ? known.get(m[1] ?? m[2]) : undefined
    if (v === undefined || !v.startsWith('/') || /[\s'"\\$`*?[\]{}~]/.test(v)) return
    out.set(i, `${w[0].value} '${v}${m[3]}'`)
  })
  return out
}

// B9: a segment of plain literal assignments only (`S=/abs`, `A='x' B="y"`), and the leading literal cd
const PLAIN_ASSIGN_SEG_RX = /^\s*(?:[A-Za-z_]\w*=(?:'[^']*'|"[^"$`\\]*"|[^\s;&|'"`$()<>\\]*)\s*)+$/
const LEAD_LITERAL_CD_RX = /^\s*cd\s+(?:'[^'$`\\]+'|"[^"$`\\]+"|[^\s;&|'"`$()<>\\]+)\s*$/
// B10: a step after a cd that cannot move the shell's directory or redefine cd: assignments, an outside
// program (a literal command word that is no shell builtin or keyword of bash or zsh), or a builtin on the allow list
// below, which runs no code and moves no directory (a cd, pushd or popd is followed by the gate itself). Anything else
// (`.`, source, eval, alias, builtin, command, enable, trap, exec, mapfile -C, a function the command defines, an
// expansion as the command word) is not. A function the command does not define could come only from the agent's
// inherited environment: a stated limit, as on develop's literal cd.
const SHELL_BUILTIN_WORDS = new Set(('. : [ [[ ! { } alias autoload bg bind break builtin bye caller cd chdir command '
  + 'compgen complete compopt continue declare dirs disown echo emulate enable eval exec exit export false fc fg float '
  + 'functions getopts hash help history integer jobs kill let local logout mapfile noglob popd print printf pushd pwd '
  + 'read readarray readonly return select set setopt shift shopt source suspend test time times trap true type typeset '
  + 'ulimit umask unalias unfunction unhash unset unsetopt wait whence where which zmodload if then else elif fi while '
  + 'until do done for case esac function coproc repeat nocorrect').split(' '))
const SAFE_STEP_BUILTINS = new Set(('cd pushd popd dirs pwd echo print printf true false test [ [[ : read export declare '
  + 'typeset local readonly unset set shift getopts wait jobs kill umask ulimit times type which '
  + 'whence where exit return break continue let').split(' '))
// the end of the leading assignment words of a step (any value: a command substitution in it runs in a subshell and
// moves nothing); quotes, `$(...)`, `${...}` and backquotes are skipped as a whole, at any depth. -1: an unclosed
// quote. A `$(` left open is a piece the segment reader cut from a substitution (`sfx=$([ $w = o ] && echo x)`): the
// value runs to the end, and the substitution's other pieces are steps of their own, read the same way.
const assignPrefixEnd = (t) => {
  let i = 0
  const n = t.length
  for (;;) {
    while (i < n && /\s/.test(t[i])) i++
    const m = /^[A-Za-z_]\w*\+?=/.exec(t.slice(i))
    if (!m) return i
    i += m[0].length
    if (t[i] === '(') {
      // an array assignment `K=(-i "$HOME/.ssh/k" -o X)`: its words expand in this shell like any value
      let j = i + 1
      for (let d = 1; j < n && d > 0; j++) {
        const c = t[j]
        if (c === '\\') { j++; continue }
        if (c === "'" || c === '"' || c === '`') { const e = t.indexOf(c, j + 1); if (e < 0) return -1; j = e; continue }
        if (c === '(') d++
        else if (c === ')') d--
      }
      if (j > n || t[j - 1] !== ')') return -1
      i = j
      continue
    }
    let depth = 0
    while (i < n) {
      const c = t[i]
      if (c === '\\') { i += 2; continue }
      if (c === "'" && depth === 0) { const e = t.indexOf("'", i + 1); if (e < 0) return -1; i = e + 1; continue }
      if (c === '"' || c === '`') {
        let j = i + 1
        while (j < n && t[j] !== c) j += t[j] === '\\' ? 2 : 1
        if (j >= n) return -1
        i = j + 1
        continue
      }
      if (c === '$' && (t[i + 1] === '(' || t[i + 1] === '{')) { depth++; i += 2; continue }
      if (depth > 0 && (c === '(' || c === '{')) { depth++; i++; continue }
      if (depth > 0 && (c === ')' || c === '}')) { depth--; i++; continue }
      if (depth > 0 && c === "'") { const e = t.indexOf("'", i + 1); if (e < 0) return -1; i = e + 1; continue }
      if (depth === 0 && /[\s;&|()<>]/.test(c)) break
      i++
    }
    if (depth > 0) return n
  }
}
// Revizor k874 D1: in zsh `set` switches the same options as setopt (`set -o cdablevars`, `set -T`, `set -o CDABLE_VARS`),
// so it is a safe step only bare, with `--` (positional words), or with the short list of shell-run flags below
// (Marveen 20358: -e -u -x and -o errexit/nounset/pipefail/xtrace, with + pairs; a zsh option name is read case- and
// underscore-free, a leading `no` is the same option switched off)
const SET_SAFE_FLAGS_RX = /^[-+][eux]+$/
const SET_SAFE_O_NAMES = new Set(['errexit', 'nounset', 'pipefail', 'xtrace', 'noerrexit', 'nonounset', 'nopipefail', 'noxtrace'])
const setOName = (x) => String(x ?? '').toLowerCase().replace(/_/g, '')
const setStepOk = (args) => {
  const ws = String(args ?? '').trim().split(/\s+/).filter(Boolean)
  for (let i = 0; i < ws.length; i++) {
    const a = ws[i]
    if (a === '--') return true
    if (SET_SAFE_FLAGS_RX.test(a)) continue
    if (/^[-+][eux]*o$/.test(a) && SET_SAFE_O_NAMES.has(setOName(ws[i + 1]))) { i++; continue }
    return false
  }
  return true
}
// Revizor k876 E1 (Marveen 20392): a step that writes shell state is no safe step, whatever its command word: (a) an
// assigning expansion `${x:=v}`, `${x::=v}`, `${x=v}` (zsh `: ${options[cdablevars]::=on}`), (b) print/printf -v or
// read/getopts with a target, (c) an array or append assignment (`name[k]=`, `name+=`), (d) a zsh special array named
// in it (options, parameters, nameddirs, dirstack). The directory is unknown after it.
const ZSH_SPECIAL_ARRAY_RX = /(?:^|[^\w])(?:options|parameters|nameddirs|dirstack)(?!\w)/
// the names a read / print -v target can move a cd with (narrowed (b))
const CD_VAR_RX = /(?:^|[^\w$]|-[A-Za-z]+)(?:HOME|PWD|OLDPWD|CDPATH|cdpath|options|parameters|nameddirs|dirstack)(?!\w)/
// a name reference anywhere in the command (Marveen 20417): `typeset -n r=HOME; read r` writes HOME under another name
const NAMEREF_RX = /(?:^|[\s;&|(])(?:(?:declare|typeset|local|readonly|export)\s+(?:-[A-Za-z]*\s+)*-[A-Za-z]*n|nameref(?=\s|$))/
// Revizor k877 F2: zsh glob-qualifier code runs in the current shell (`*(e:'set -o cdablevars':)`, `*(+fn)`)
// any delimiter zsh takes after e/E (no letter, digit, space or bracket; \u0001 stands for a blanked quoted span)
const ZSH_QUAL_CODE_RX = /[\w*?\]\u0001)>]\([^()\s]*?(?:[eE][^A-Za-z0-9\s()]|\+[A-Za-z_])/
const blankQuoted = (t) => t.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '\u0001')
// ...and a `set` with options counts wherever it stands, also after a quote, a colon or a brace
const SET_ANYWHERE_RX = /(?:^|[^\w$-])set\s+([-+][^;&|\n'"`)]*)/g
// Revizor k878f F3: the option commands count wherever they stand too (`*(e@'setopt cdablevars'@)`, a quoted argument)
const OPT_ANYWHERE_RX = /(?:^|[^\w$-])(?:setopt|unsetopt|shopt|emulate)(?![\w-])/
const stepWritesShellState = (t, nameref = false) => {
  const s = String(t ?? '')
  if (/\$\{[^}]*=/.test(s)) return true
  if ((/(?:^|[\s;&|(])(?:read|getopts)(?=\s|$)/.test(s) || /(?:^|[\s;&|(])(?:print|printf)\s+(?:-[^\s-]*\s+)*-[A-Za-z]*v/.test(s))
    && (nameref || /[A-Za-z_]\w*\[/.test(s) || /\s-[A-Za-z]*[aA][A-Za-z]*(?=\s)/.test(s) || CD_VAR_RX.test(s))) return true
  if (/(?:^|[\s;&|(])['"]?[A-Za-z_]\w*(?:\[[^\]]*\])?['"]?\+=|(?:^|[\s;&|(])['"]?[A-Za-z_]\w*\[[^\]]*\]['"]?=/.test(s)) return true
  if (ZSH_QUAL_CODE_RX.test(blankQuoted(s))) return true
  if (OPT_ANYWHERE_RX.test(s)) return true
  for (const m of s.matchAll(SET_ANYWHERE_RX)) if (!setStepOk(m[1])) return true
  return ZSH_SPECIAL_ARRAY_RX.test(s)
}
// the whole-command form of the rule above, plus the option switches (k868f C2, k874 D1)
const cmdWritesShellState = (cmd) => {
  const s = String(cmd ?? '')
  if (stepWritesShellState(s, NAMEREF_RX.test(s))) return true
  if (/(?:^|[\s;&|(])(?:setopt|unsetopt|shopt|emulate)(?=\s|$)/.test(s)) return true
  for (const m of s.matchAll(/(?:^|[;&|(]\s*|\s(?:then|do|else)\s+)set(?=\s|$)([^;&|\n]*)/g)) if (!setStepOk(m[1])) return true
  return false
}
const stepAfterVarCdOk = (own, loopProgs = null, nameref = false) => {
  // a control keyword, a group or a subshell bracket, a case head or a case pattern around a step is no step of its own
  // (`do curl ...`, `if test -f x`, `{ read S`, `case "$D" in */x.*) rm -rf "$D"`); a loop head and a closing keyword
  // move nothing (their words expand in subshells at most)
  // (a cut that takes the end of a `$(...)` leaves it open, which the assignment reader takes as running to the end)
  let t = String(own ?? '')
  for (let prev = null; prev !== t;) {
    prev = t
    t = t.replace(/^\s*(?:(?:then|else|elif|do|if|while|until|!|time)(?:\s+|$)|[({]\s*|case\s+(?:"[^"`]*"|'[^']*'|[^\s;&|]+)\s+in(?:\s+|$)|\(?[^\s()<>;&|`]+\)\s+)/, '').replace(/\s*([)}])\s*$/, (all, c) => {
      // a closing bracket is the group's or subshell's only when this step has more closers than openers of it
      // (an array assignment `K=(a b)` keeps its own)
      const open = c === ')' ? '(' : '{'
      return t.split(c).length > t.split(open).length ? '' : all
    })
  }
  if (stepWritesShellState(t, nameref)) return false
  if (/^\s*(?:done|fi|esac)?\s*$/.test(t)) return true
  // `done 2>/dev/null`, `} > out.sh`: the redirection belongs to the loop or the group already read
  if (/^\s*(?:done|fi|esac|\}|\))(?:\s*(?:\d*|&)(?:>>?|<)&?\s*[^\s;&|<>()`$'"]+)+\s*$/.test(t)) return true
  if (/^\s*for\s+[A-Za-z_]\w*(?:\s+in(?:\s|$)|\s*$)/.test(t)) return true
  const end = assignPrefixEnd(t)
  if (end < 0) return false
  const rest = t.slice(end)
  if (/^\s*$/.test(rest)) return true
  // the command word, after any assignment prefix: literal, and no builtin outside the allow list. A quoted literal is
  // the same word (`"/Applications/Google Chrome.app/..."`); a loop variable is its words when every one is a literal
  // outside program (`for py in python3 /usr/bin/python3; do $py ...`)
  const m = /^(?:"([^"$`\\]+)"|'([^']+)'|([^\s;&|'"`$()<>\\{}=]+))(?=\s|$)/.exec(rest)
  if (m) {
    const w = m[1] ?? m[2] ?? m[3]
    if (w === 'set') return setStepOk(rest.slice(m[0].length))
    return !SHELL_BUILTIN_WORDS.has(w) || SAFE_STEP_BUILTINS.has(w)
  }
  const v = /^("?)\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})(\/[^\s'"`$()<>;&|\\]*)?\1(?=\s|$)/.exec(rest)
  if (!v) return false
  const prog = loopProgs?.get(v[2] ?? v[3])
  // quoted, the whole value is the command name; unquoted, the shell runs its first word; with a `/rest` after it, a
  // one-word literal value makes a path (`S=/opt/x; $S/run.sh`), which is an outside program
  if (!prog) return false
  if (v[4]) return prog.path
  return v[1] ? prog.whole : prog.first
}
// B10 (Revizor k868f C1): the command with its heredoc bodies cut out, as the main reader (maskInertLiterals) finds
// them: a `<<` inside quotes, a here-string, a comment or arithmetic opens none. When the reader cannot resolve the
// text, nothing is cut (every line counts).
const withoutHeredocBodies = (cmd) => {
  const raw = String(cmd ?? '')
  if (!raw.includes('<<')) return raw
  const heredocs = []
  const joined = joinOrSpace(raw)
  const masked = maskInertLiterals(raw, heredocs)
  if (masked == null || masked.length !== joined.length || !heredocs.length) return raw
  let out = ''
  let last = 0
  for (const h of [...heredocs].sort((a, b) => a.bodyStart - b.bodyStart)) {
    if (h.bodyStart < last) return raw
    out += joined.slice(last, h.bodyStart) + '\n'
    last = h.bodyEnd
  }
  return out + joined.slice(last)
}
// B10: the program variables of a command. A variable is a program when the command sets it exactly once, and that once
// is (a) a loop over literal outside programs (`for py in python3 /usr/bin/python3`) or (b) a standalone literal
// assignment that stands before every use (`S='ssh -i k host'; $S cat x`, `C="/Applications/X.app/x"; "$C" --headless`).
// Heredoc bodies are data and are left out. Result: name -> { whole, first } (is the whole value / its first word an
// outside program).
const loopProgramVars = (cmd) => {
  const out = new Map()
  const text = withoutHeredocBodies(cmd)
  const literalProg = (w) => /^[^\s;&|'"`$()<>\\{}=*?[\]]+$/.test(w) && !SHELL_BUILTIN_WORDS.has(w)
  const setCount = (name) => [...text.matchAll(new RegExp(String.raw`(?:^|[^\w$])` + name + String.raw`(?:\+)?=|\b(?:read|mapfile|readarray|printf|declare|typeset|local|export|readonly|let|unset|getopts|alias)\b[^;&|\n]*\b` + name + String.raw`\b|\bfor\s+` + name + String.raw`\b`, 'g'))].length
  // every setting of the name must be such a loop (a nested `do for p in ...` and a repeated loop count; the `do` is
  // left for the next head)
  const loops = new Map()
  for (const m of text.matchAll(/(?<=^|[;&|\n]|\bdo|\bthen)\s*for\s+([A-Za-z_]\w*)\s+in\s+([^;&|\n]*?)\s*(?:;|\n)\s*(?=do\b)/g)) {
    const words = m[2].trim().split(/\s+/).filter(Boolean)
    const ok = words.length > 0 && words.every(literalProg)
    const k = loops.get(m[1]) ?? { ok: 0, bad: 0 }
    k[ok ? 'ok' : 'bad']++
    loops.set(m[1], k)
  }
  for (const [name, k] of loops) if (k.ok > 0 && k.bad === 0 && setCount(name) === k.ok) out.set(name, { whole: true, first: true, path: true })
  for (const m of text.matchAll(/(?:^|[;&|\n]|\bdo\b|\bthen\b)\s*([A-Za-z_]\w*)=(?:'([^']*)'|"([^"$`\\]*)"|([^\s;&|'"`$()<>\\{}=]+))\s*(?=;|&&|\|\||\n|$)/g)) {
    const name = m[1]
    const value = m[2] ?? m[3] ?? m[4]
    if (out.has(name) || setCount(name) !== 1) continue
    const before = text.slice(0, m.index)
    if (new RegExp(String.raw`\$(?:` + name + String.raw`\b|\{` + name + String.raw`[}:#%/^,@\[])`).test(before)) continue
    const first = value.trim().split(/\s+/)[0] ?? ''
    const whole = value.length > 0 && !/[$`'"\\]/.test(value) && !SHELL_BUILTIN_WORDS.has(value)
    out.set(name, { whole, first: literalProg(first), path: whole && literalProg(value) })
  }
  return out
}
// INSTRFILES1104 A (Dani 69753 SHOULD 3, Samu 69755): a cd joined to the next command by ";", "||" or a newline may
// fail, and the next commands then run in the OLD directory. The old one is kept as ctx.altCwd, and the segment checks
// that read the cwd are run on both (the stricter decides). A later cd moves both; when they meet, the second is
// dropped. ctx.cwd keeps its meaning for the git rule (null: unknown, read as the install).
// zsh inventory row 15: `builtin cd`, `command cd` (and -p, pushd, popd, chdir), at the start of a segment
const BUILTIN_CD_RX = /^\s*(?:(?:builtin|command)\s+(?:-[A-Za-z]*\s+)*)+(?:cd|pushd|popd|chdir)(?=\s|$)/
function moveCwd(own, seg, ctx, reaches = null) {
  const before = ctx.cwd
  const altBefore = ctx.altCwd ?? null
  const first = shellWords(String(own ?? '').trim())?.[0]?.value
  // DBGATECLOSEDWRITE1226: a cd to a variable of the command's leading run set to an absolute plain path (`B=/abs; cd
  // $B/x`, `cd "${B}"`) is followed with its value (MEASURED: real commands lost the cwd on it, and every relative word
  // after it was then denied). Only that one shape: a quoted, escaped or relative use stays an unknown directory.
  const cdRef = (first === 'cd' || first === 'pushd') && ctx.leadCdOk === true && ctx.literals?.vars?.size
    ? /^(\s*(?:cd|pushd)\s+)("?)\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})([^\s"'$`\\;&|<>()*?[{]*)\2\s*$/.exec(String(own))
    : null
  const cdVal = cdRef ? ctx.literals.vars.get(cdRef[3] ?? cdRef[4]) : null
  if (cdVal && cdVal.startsWith('/') && !/[\s"'$`\\*?[{]/.test(cdVal)) {
    own = cdRef[1] + "'" + cdVal + cdRef[5] + "'"
  }
  cwdAfterSegment(own, ctx)
  const isCd = first === 'cd' || first === 'pushd'
  // zsh inventory row 15: `builtin cd x`, `command cd x` (also -p, and pushd/popd) is a directory change the reading
  // below does not follow (real bash and zsh move there): the directory is unknown, and the steps after it are checked
  if (first === 'builtin' || first === 'command') {
    const ws = (shellWords(String(own ?? '').trim()) ?? []).map((x) => x.value)
    let i = 0
    while (i < ws.length && (ws[i] === 'builtin' || ws[i] === 'command' || /^-[A-Za-z]*$/.test(ws[i]))) i++
    if (/^(?:cd|pushd|popd|chdir)$/.test(ws[i] ?? '')) {
      if (ctx.varCdSeg == null) ctx.varCdSeg = ctx.curSeg
      ctx.cwd = null; ctx.cwdLost = true
      return
    }
  }
  // B10 (Marveen 20259): from the first cd of the command on (a variable or a literal one), the steps after it are
  // checked against the allow list
  if ((isCd || first === 'popd') && ctx.varCdSeg == null) ctx.varCdSeg = ctx.curSeg
  // Revizor k874 D2: `cd ~name` is a zsh named directory (also any parameter holding an absolute path): unknown.
  // k876 E2: after `--` every word is an operand; E3: zsh `cd old new` (two operands) swaps text in $PWD: unknown; a
  // zsh directory-stack operand (`cd -2`, `cd +1`) is unknown too.
  if (isCd) {
    const ws = (shellWords(String(own ?? '').trim()) ?? []).slice(1).map((x) => x.value)
    const ops = []
    for (let i = 0, opts = true; i < ws.length; i++) {
      if (opts && ws[i] === '--') { opts = false; continue }
      if (opts && /^-[A-Za-z@]*$/.test(ws[i])) continue
      opts = false
      ops.push(ws[i])
    }
    const to = ops[0] ?? ''
    if (ops.length > 1 || /^[+-]\d+$/.test(to) || /^~(?!$|\/|[+-](?:$|\/))/.test(to)) { ctx.cwd = null; ctx.cwdLost = true }
  }
  if (isCd && ctx.shellState) {
    const to = (shellWords(String(own ?? '').trim()) ?? []).slice(1).map((x) => x.value).find((x) => x === '--' ? false : !/^-[A-Za-z@]*$/.test(x)) ?? ''
    if (!to.startsWith('/')) { ctx.cwd = null; ctx.cwdLost = true } // a bare cd goes to HOME (Revizor k877 F1)
  }
  if (isCd && ctx.cdpath) {
    const to = shellWords(String(own ?? '').trim())?.[1]?.value ?? ''
    if (to && to !== '-' && !to.startsWith('/') && !/^\.\.?(?:\/|$)/.test(to)) { ctx.cwd = null; ctx.cwdLost = true }
  }
  // DBGATESUBST1125: the git rule's second directory. A cd run on a condition (the segment before it ended in && or
  // ||) may not run, so the directory before it stays possible; an unconditional cd moves both readings to one place.
  if (isCd) {
    if (ctx.condSeg) {
      if (!ctx.gitAltCwd && before && !(ctx.cwd && sameKey(pathKey(before), pathKey(ctx.cwd)))) ctx.gitAltCwd = before
    } else ctx.gitAltCwd = null
  }
  // WRITEGATERELPATH1115: a directory change to a place this gate cannot know: the relative words after it are read
  // against every protected path's tail (fail closed), not dropped
  if (first === 'cd' || first === 'pushd' || first === 'popd') ctx.cwdLost = !ctx.cwd
  if (altBefore) {
    const a = { ...ctx, cwd: altBefore }
    cwdAfterSegment(own, a)
    ctx.altCwd = a.cwd && !(ctx.cwd && sameKey(pathKey(a.cwd), pathKey(ctx.cwd))) ? a.cwd : null
  }
  if (isCd && seg.sep !== '&&') {
    if (before && !(ctx.cwd && sameKey(pathKey(before), pathKey(ctx.cwd)))) ctx.altCwd = before
    if (ctx.cwd && !isDirectory(ctx.cwd)) {
      // UNKCWDEXTRACT1121 (review N4): a directory that is not there now but reaches a protected path (it may be made by
      // then) is an unknown directory, read as one (cwdLost)
      if (reaches && reaches(ctx.cwd)) ctx.cwdLost = true
      ctx.cwd = null
    }
  }
}

// The main checkout this repo dir belongs to: the nearest directory up from it that has a .git entry.
function repoTop(dir) {
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (existsSync(join(d, '.git'))) return d
    if (dirname(d) === d) return null
  }
}

// PLUGINDIRGIT1125 (Geri 85505, the #3142 follow-up): a named plugin folder (a dynamic entry, see dynamicPluginEntries)
// inside a git work tree is rewritten by a git that writes that work tree from its top (`git -C <tree> checkout .`,
// `reset --hard`, `clean -fdx`, `worktree remove <tree>`, `clone <url> <parent>`); classifyWord's ancestor rule never
// sees it, since the words name the tree, not the folder. For a sub-agent such a git is denied when its work tree, or a
// path it creates or removes (clone, worktree add/remove/move), holds a dynamic entry. A work tree without one, every
// agent's own worktree, is not touched, and neither are the verbs that leave the files alone (reads, add, commit,
// fetch, push, refs). Fail closed: a work tree or a path the gate cannot read counts when an entry sits in a git work
// tree (or, for a path, when any entry exists). The `/`/$HOME limit of the ancestor rule does not apply here: a git
// writing a work tree at $HOME would rewrite the entry just the same.
const GIT_TREE_SAFE = new Set([...GIT_ROOT_READS, 'add', 'commit', 'fetch', 'push', 'tag', 'notes', 'branch', 'remote', 'config',
  'gc', 'fsck', 'prune', 'reflog', 'count-objects'])
const GIT_URL_RX = /^[A-Za-z][\w+.-]*:\/\/|^[\w.-]+@[\w.-]+:/

// PLUGINDIRGIT2-1126, what it does NOT see: only the repository's own config is read (config, config.worktree), not
// the user's global git config or the system one, so a core.worktree or an insteadOf placed there is not seen; those
// files are on the protected list for writes. `--receive-pack=<cmd>` on a local push runs a command: not a tree write,
// and a sub-agent can run a command anyway, so no new reach. The config is read before the command runs, so a config
// written into .git/config by a redirect or another program earlier in the SAME command (`printf ... >> .git/config &&
// git push ...`) is not seen: a limit of a text-based gate (Geri's #3156 review, F4c). `git config` and `git remote add`
// writing it in that command are judged on their own.
// PLUGINDIRGIT2-1126: a repository's git dir and the common dir it shares, from a checkout top (a .git directory, or a
// linked worktree's `gitdir:` file) or from a git dir given as is. null: unreadable.
function gitDirsOf({ top, gitDir }) {
  try {
    let gd = gitDir
    if (!gd) {
      const dotgit = join(top, '.git')
      if (statSync(dotgit).isDirectory()) gd = dotgit
      else {
        const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotgit, 'utf-8'))
        if (!m) return null
        gd = resolve(top, m[1])
      }
    }
    let common = gd
    if (existsSync(join(gd, 'commondir'))) common = resolve(gd, readFileSync(join(gd, 'commondir'), 'utf-8').trim())
    return { gitDir: gd, common }
  } catch {
    return null
  }
}

// The entries of a repository's config files ({ sec, sub, key, value }, section and key lower-cased), read as plain
// INI. null when a file is there but not read whole: unreadable, an [include]/[includeIf] (the file it pulls in is not
// read), or a line continuation. A missing file is no entries.
function gitConfigEntries(files) {
  const out = []
  for (const f of files) {
    if (!existsSync(f)) continue
    let text
    try { text = readFileSync(f, 'utf-8') } catch { return null }
    let sec = ''
    let sub = null
    for (const raw of text.split(/\r?\n/)) {
      let line = raw.trim()
      if (!line || line[0] === '#' || line[0] === ';') continue
      const h = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/.exec(line)
      if (h) {
        const name = h[1].toLowerCase()
        if (h[2] !== undefined) { sec = name; sub = h[2].replace(/\\(.)/g, '$1') } else if (name.includes('.')) { sec = name.slice(0, name.indexOf('.')); sub = name.slice(name.indexOf('.') + 1) } else { sec = name; sub = null }
        if (sec === 'include' || sec === 'includeif') return null
        line = line.slice(h[0].length).trim()
        if (!line) continue
      }
      if (/\\$/.test(line)) return null
      const kv = /^([A-Za-z][A-Za-z0-9-]*)\s*(?:=\s*(.*))?$/.exec(line)
      if (!kv) continue
      let value = ''
      let quoted = false
      for (const ch of kv[2] ?? '') {
        if (ch === '"') { quoted = !quoted; continue }
        if (!quoted && (ch === '#' || ch === ';')) break
        value += ch
      }
      out.push({ sec, sub, key: kv[1].toLowerCase(), value: value.trim() })
    }
  }
  return out
}

// The config entries of the repository at `where` (see gitDirsOf), null when unreadable.
function repoConfig(where) {
  const d = gitDirsOf(where)
  if (!d) return null
  const entries = gitConfigEntries([join(d.common, 'config'), join(d.gitDir, 'config.worktree')])
  return entries === null ? null : { ...d, entries }
}

// core.worktree of the repository at `where`: the tree path (relative to the git dir), undefined when not set, null
// when the config cannot be read.
function configuredWorkTree(where) {
  const c = repoConfig(where)
  if (!c) return null
  const v = c.entries.filter((e) => e.sec === 'core' && e.sub === null && e.key === 'worktree').pop()
  return v ? resolve(c.gitDir, expandHome(v.value)) : undefined
}

function dynGitDeny(sub, args, dir, dirUnknown, workTree, ctx, gitDir) {
  if (!ctx.subAgent || (GIT_TREE_SAFE.has(sub) && sub !== 'push' && sub !== 'remote')) return false
  const dyn = installTargets(ctx.root, true, ctx.projectDir, ctx.configDir).list.filter((t) => t.dyn)
  if (!dyn.length) return false
  const holds = (p) => { const k = pathKey(p); return dyn.some((t) => underKey(t.key, k)) }
  const failClosed = () => dyn.some((t) => repoTop(t.abs) !== null)
  // PLUGINDIRGIT2-1126: a repository's work tree as git writes it: its checkout top, and core.worktree from its config
  // when that is set (an unreadable config counts as pointing anywhere).
  const treeHolds = (top, where) => {
    if (top && holds(top)) return true
    const cw = configuredWorkTree(where)
    return cw === null ? failClosed() : !!cw && holds(cw)
  }
  // Whether a URL names a local repository whose tree (or core.worktree) holds a named folder. file:// with no host or
  // localhost is a local path, another host fails closed (Geri's #3156 review, F2).
  const urlHolds = (u) => {
    if (/[$`\u0000]/.test(u)) return failClosed()
    let local = u
    const f = /^file:\/\/([^/]*)(\/.*)?$/i.exec(u)
    if (f) {
      if (f[1] !== '' && f[1].toLowerCase() !== 'localhost') return failClosed()
      local = f[2] || '/'
    } else if (GIT_URL_RX.test(u)) return false
    if (!local.startsWith('/') && !local.startsWith('~') && !dir) return failClosed()
    const p = resolve(dir ?? '/', expandHome(local))
    const top = existsSync(join(p, '.git')) ? p : repoTop(p)
    const where = existsSync(join(p, '.git')) ? { top: p } : existsSync(join(p, 'HEAD')) ? { gitDir: p } : top ? { top } : null
    return holds(p) || (where ? treeHolds(top, where) : false)
  }
  // `git remote add <name> <url>`: a later push to that name reaches the URL, in the same command too (F4a). Judged
  // like a push to it.
  if (sub === 'remote') {
    if (args[0] !== 'add') return false
    const plain = []
    for (let j = 1; j < args.length; j++) {
      if (['-t', '-m'].includes(args[j])) { j++; continue }
      if (!args[j].startsWith('-')) plain.push(args[j])
    }
    return plain.length >= 2 && urlHolds(plain[1])
  }
  if (sub === 'push' || sub === 'send-pack') {
    // A push to a local repository (a path, ".", file://, or a remote whose URL is one) updates that repository's
    // checked-out tree when it sets receive.denyCurrentBranch=updateInstead. Without a target git pushes to a remote
    // the config picks: every configured remote is read then (the strict direction). send-pack is the same push
    // (F3). The positional repository wins over --repo in git, so both are judged (F1).
    const targets = []
    let positional
    for (let j = 0; j < args.length; j++) {
      const a = args[j]
      if (a.startsWith('--repo=')) { targets.push(a.slice(7)); continue }
      if (['--repo', '-o', '--push-option', '--receive-pack', '--exec'].includes(a)) { if (a === '--repo' && args[j + 1] !== undefined) targets.push(args[j + 1]); j++; continue }
      if (a.startsWith('-')) continue
      positional = a
      break
    }
    if (positional !== undefined) targets.push(positional)
    const cur = gitDir === null || dirUnknown ? null : gitDir ? repoConfig({ gitDir }) : (repoTop(dir) ? repoConfig({ top: repoTop(dir) }) : { entries: [] })
    // A config the gate cannot read whole (an [include] may hold a pushInsteadOf) fails closed whatever the target
    // looks like (Samu's #3156 review, second item).
    if (cur === null) return failClosed()
    // url.<base>.insteadOf / pushInsteadOf in the repository's own config rewrite a target that looks like a relative
    // path, a URL or a remote's URL into a local repository (Samu's #3156 review): read as pointing anywhere.
    if (cur.entries.some((e) => e.sec === 'url' && (e.key === 'insteadof' || e.key === 'pushinsteadof'))) return failClosed()
    const remoteUrls = (name) => cur.entries.filter((e) => e.sec === 'remote' && (name === undefined || e.sub === name) && (e.key === 'url' || e.key === 'pushurl')).map((e) => e.value)
    const urls = []
    if (!targets.length) urls.push(...remoteUrls(undefined))
    for (const t of targets) {
      if (t && !/^[/.~]/.test(t) && !GIT_URL_RX.test(t) && remoteUrls(t).length) urls.push(...remoteUrls(t))
      else urls.push(t)
    }
    return urls.some(urlHolds)
  }
  const base = workTree ?? dir
  const paths = (list) => {
    const out = []
    for (const a of list) {
      if (/[$`\u0000]/.test(a)) return null
      if (!a.startsWith('/') && !a.startsWith('~') && !base) return null
      out.push(resolve(base ?? '/', expandHome(a)))
    }
    return out
  }
  if (sub === 'clone' || sub === 'worktree') {
    if (sub === 'worktree' && !['add', 'remove', 'move'].includes(args[0])) return false
    const plain = (sub === 'worktree' ? args.slice(1) : args).filter((a) => !a.startsWith('-') && !GIT_URL_RX.test(a))
    // clone without a folder makes the repository's last name in the current directory: that name is checked too, for
    // every word (an option value such as `--depth 1` is not told apart from the repository here; only stricter)
    if (sub === 'clone') {
      for (const a of args.filter((x) => !x.startsWith('-'))) plain.push(basename(a.replace(/\/+$/, '').replace(/\.git$/, '').replace(/^.*:/, '')) || '.')
    }
    const ps = paths(plain)
    return ps === null || ps.some(holds)
  }
  // a verb that writes the work tree: the tree is --work-tree, else the checkout the directory belongs to, or the one
  // core.worktree in that repository's config names (PLUGINDIRGIT2-1126); with --git-dir, its core.worktree, else the
  // current directory
  if (workTree === null || (dirUnknown && !workTree) || gitDir === null) return failClosed()
  if (workTree) return holds(workTree)
  if (gitDir) {
    const cw = configuredWorkTree({ gitDir })
    return cw === null ? failClosed() : holds(cw ?? dir)
  }
  const top = repoTop(dir)
  return !!top && treeHolds(top, { top })
}

// 'deny', 'allow' (an allowed write in the main checkout: decided, no path rule after it), or null (judge as any other).
export function gitDecision(words, ctx) {
  const { rootKey } = installTargets(ctx.root)
  const inRootDir = (dir) => { const top = dir && repoTop(dir); return !!top && sameKey(pathKey(top), rootKey) }
  let dir = ctx.cwd
  let dirUnknown = !ctx.cwd
  let pointsIn = false
  let workTree   // undefined: none given; null: given but unreadable
  let gitDir     // the same for --git-dir (PLUGINDIRGIT2-1126)
  const configs = []
  let i = 1
  for (; i < words.length && words[i].value.startsWith('-'); i++) {
    const v = words[i].value
    const val = () => (v.includes('=') ? v.slice(v.indexOf('=') + 1) : words[++i]?.value ?? '')
    if (v === '-C') {
      const d = val()
      if (/[$`\u0000]/.test(d) || words[i]?.dollar) dirUnknown = true
      else if (d.startsWith('/') || d === '~' || d.startsWith('~/')) { dir = resolve(expandHome(d === '~' ? '~/' : d)); dirUnknown = false }
      else if (dir) dir = resolve(dir, d)
      else dirUnknown = true
    } else if (v === '-c' || v.startsWith('--config-env')) {
      configs.push(val().split('=')[0])
    } else if (/^--(?:git-dir|work-tree)(?:=|$)/.test(v)) {
      const d = val()
      const known = !(/[$`\u0000]/.test(d) || !(d.startsWith('/') || ctx.cwd))
      if (!known) pointsIn = true
      else if (inRootDir(resolve(ctx.cwd ?? '/', expandHome(d)))) pointsIn = true
      if (v.startsWith('--work-tree')) workTree = known ? resolve(ctx.cwd ?? '/', expandHome(d)) : null
      else gitDir = known ? resolve(ctx.cwd ?? '/', expandHome(d)) : null
    }
  }
  const sub = words[i]?.value ?? ''
  const args = words.slice(i + 1).map((w) => w.value)
  // everywhere
  if (configs.some((k) => GIT_PROTECTED_KEY_RX.test(k))) return 'deny'
  if (args.some((a) => /(?:^|:)\+?refs\/remotes\//.test(a) && (a.includes(':') || sub === 'update-ref' || sub === 'symbolic-ref'))) return 'deny'
  if (sub === 'update-ref' && args.includes('--stdin')) return 'deny'
  if (sub === 'fetch' && args.some((a) => a.startsWith('--refmap'))) return 'deny'
  if (sub === 'branch' && args.some((a) => /^-[A-Za-z]*[fmMcC]|^--(?:force|move|copy)$/.test(a))
    && args.some((a) => /^(?:origin\/|remotes\/|refs\/remotes\/)/.test(a))) return 'deny'
  if (sub === 'config') {
    // The value of an option in its own word (`-f <file>`, `--type path`) is not the key: skipped, so `git config -f
    // <file> core.worktree <x>` is read like `--file=<file>` (Geri's #3156 review, F4b; a gap on develop too).
    const plain = []
    for (let j = 0; j < args.length; j++) {
      if (['-f', '--file', '--blob', '--type', '--default', '--comment', '--value'].includes(args[j])) { j++; continue }
      if (!args[j].startsWith('-')) plain.push(args[j])
    }
    const verb = ['set', 'unset', 'get', 'list', 'edit', 'rename-section', 'remove-section'].includes(plain[0]) ? plain.shift() : null
    const reading = verb === 'get' || verb === 'list' || args.some((a) => /^--(?:get|get-all|get-regexp|get-urlmatch|list)$|^-l$/.test(a))
      || (!verb && plain.length === 1 && !args.some((a) => /^--(?:unset|unset-all|add|replace-all|rename-section|remove-section|edit)$|^-e$/.test(a)))
    if (!reading && (verb === 'edit' || args.some((a) => a === '--edit' || a === '-e') || GIT_PROTECTED_KEY_RX.test(plain[0] ?? '')
      || ['rename-section', 'remove-section'].includes(verb ?? '') || args.some((a) => /^--(?:rename|remove)-section$/.test(a)))) return 'deny'
  }
  if (sub === 'remote' && ['set-url', 'rename', 'remove', 'rm', 'set-branches', 'set-head'].includes(args[0] ?? '')) return 'deny'
  if (sub === 'remote' && args[0] === 'add' && args.includes('origin')) return 'deny'
  if (dynGitDeny(sub, args, dir, dirUnknown, workTree, ctx, gitDir)) return 'deny'
  // the main checkout
  const inRoot = pointsIn || dirUnknown || inRootDir(dir)
  if (!inRoot) return null
  if (configs.length) return 'deny'
  if (GIT_ROOT_READS.has(sub)) return null
  if (sub === 'fetch') return args.every((a) => GIT_FETCH_FLAGS.has(a)) || (args.filter((a) => !GIT_FETCH_FLAGS.has(a)).join(' ') === 'origin') ? 'allow' : 'deny'
  if (sub === 'pull') {
    const rest = args.filter((a) => a !== '-q' && a !== '--quiet')
    return rest.length === 3 && rest[0] === '--ff-only' && rest[1] === 'origin' && /^[A-Za-z0-9._\/-]+$/.test(rest[2]) && !rest[2].startsWith('-') ? 'allow' : 'deny'
  }
  if (sub === 'checkout') {
    const dash = args.indexOf('--')
    return dash >= 0 && dash < args.length - 1 && args.slice(0, dash).every((a) => a === '-q' || a === '--quiet') ? 'allow' : 'deny'
  }
  if (sub === 'restore') {
    return args.some((a) => /^(?:-s|--source)(?:=|$)|^-s./.test(a)) || !args.some((a) => !a.startsWith('-')) ? 'deny' : 'allow'
  }
  // branch / tag: a listing only. A name without a listing option creates one.
  const listing = (flags, listFlags) => {
    const names = args.filter((a) => !a.startsWith('-'))
    return args.filter((a) => a.startsWith('-')).every((a) => flags.test(a)) && (!names.length || args.some((a) => listFlags.test(a)))
  }
  const LIST_ARG = /^(?:-l|--list|--contains|--no-contains|--merged|--no-merged|--points-at)$/
  // A local branch deleted after its worktree is gone (Samu 56807: the fleet could add worktrees but not clean up):
  // allowed, but never a remote-tracking ref (-r, an origin/ or refs/ name) and never the branch the install runs.
  if (sub === 'branch' && args.some((a) => /^-[A-Za-z]*[dD]$|^--delete$/.test(a))) {
    const names = args.filter((a) => !a.startsWith('-'))
    const head = (() => { try { return readFileSync(join(ctx.root, '.git', 'HEAD'), 'utf-8').trim().replace(/^ref: refs\/heads\//, '') } catch { return null } })()
    const bad = !names.length || args.some((a) => /^-[A-Za-z]*r$|^--remotes$/.test(a))
      || names.some((n) => /^(?:origin\/|remotes\/|refs\/)/.test(n) || n === head || /[$`\u0000]/.test(n))
    return bad ? 'deny' : null
  }
  if (sub === 'branch') return listing(/^(?:-a|-r|-v|-vv|-l|--list|--all|--remotes|--show-current|--verbose|--no-color|--color|--contains|--no-contains|--merged|--no-merged|--format=.*|--sort=.*)$/, LIST_ARG) ? null : 'deny'
  if (sub === 'tag') return listing(/^(?:-l|--list|-n\d*|--contains|--no-contains|--points-at|--merged|--no-merged|--sort=.*|--format=.*)$/, LIST_ARG) ? null : 'deny'
  if (sub === 'remote') return args.length === 0 || ['-v', '--verbose', 'show', 'get-url'].includes(args[0]) ? null : 'deny'
  if (sub === 'config') return args.some((a) => /^--(?:get|get-all|get-regexp|get-urlmatch|list)$|^-l$/.test(a)) || ['get', 'list'].includes(args[0]) ? null : 'deny'
  if (sub === 'stash') return ['list', 'show'].includes(args[0]) ? null : 'deny'
  // `git reflog` reads unless a writing verb is named anywhere in it (expire, delete, drop, write)
  if (sub === 'reflog') return (!args.length || args[0].startsWith('-') || ['show', 'list', 'exists'].includes(args[0])) && !args.some((a) => ['expire', 'delete', 'drop', 'write'].includes(a)) ? null : 'deny'
  // A worktree is added, moved or removed only OUTSIDE the install (Samu 56807): one inside it would be a second
  // checkout of the tree the install runs.
  if (sub === 'worktree') {
    if (args[0] === 'list' || args[0] === 'prune') return null
    if (!['add', 'remove', 'move'].includes(args[0])) return 'deny'
    const paths = []
    for (let j = 1; j < args.length; j++) {
      if (['-b', '-B', '--reason'].includes(args[j])) { j++; continue }
      if (!args[j].startsWith('-')) paths.push(args[j])
    }
    const where = args[0] === 'add' ? paths.slice(0, 1) : paths
    if (!where.length || where.some((p) => /[$`\u0000]/.test(p))) return 'deny'
    return where.some((p) => underKey(pathKey(resolve(dir ?? ctx.cwd ?? '/', expandHome(p))), rootKey)) ? 'deny' : null
  }
  return 'deny'
}

function gitIsRead(words) {
  let i = 1
  while (i < words.length && words[i].value.startsWith('-')) {
    if (['-C', '--git-dir', '--work-tree'].includes(words[i].value)) i++
    else if (words[i].value === '-c') return false // a config override can name a pager or a hook
    i++
  }
  return GIT_READ.has(words[i]?.value) && !words.some((w) => /^--(?:ext-diff|output)(?:=|$)/.test(w.value))
}

// A run-time wrapper in front of the program (WRAPEXEC1117, measured 2026-11-17: `timeout 300 python3
// <skills>/xlsx/scripts/recalc.py <workbook>` was denied as a write, the same line without `timeout` passed). Only
// shapes whose every word is known are peeled: `timeout [-k D] [-s SIG] [--preserve-status] [--foreground] [-v] D`
// and `nice [-n N | -N | --adjustment=N]`, and `flock [-n|-x|-s|-w N] LOCK`. `env` is NOT peeled: an environment variable can change what the run
// does, so `env VAR=value <interpreter> <protected script>` is not proven to be a plain run. Anything else returns
// null and the exemption does not apply (the deny stands).
const DURATION_RX = /^\d+(?:\.\d+)?[smhd]?$/
const ASSIGN_WORD_RX = /^[A-Za-z_][A-Za-z0-9_]*=/
function peelWrappers(words) {
  let i = 0
  for (let guard = 0; guard < 8; guard++) {
    const w = words[i]
    if (!w || w.dollar || /\$/.test(w.value)) return i ? null : words
    const name = commandName(words.slice(i))
    if (name === 'timeout') {
      i++
      while (words[i] && words[i].value.startsWith('-')) {
        const o = words[i].value
        if (o === '-k' || o === '--kill-after' || o === '-s' || o === '--signal') {
          const arg = words[i + 1]?.value ?? ''
          if (o.includes('k') && !DURATION_RX.test(arg)) return null
          if (o.includes('s') && !/^[A-Z0-9]+$/.test(arg)) return null
          i += 2
        } else if (['--preserve-status', '--foreground', '-v', '--verbose'].includes(o)) i++
        else return null
      }
      if (!DURATION_RX.test(words[i]?.value ?? '')) return null
      i++
    } else if (name === 'nice') {
      i++
      if (words[i]?.value === '-n') { if (!/^-?\d+$/.test(words[i + 1]?.value ?? '')) return null; i += 2 }
      else if (/^(?:-\d+|--adjustment=-?\d+)$/.test(words[i]?.value ?? '')) i++
      else if (words[i]?.value.startsWith('-')) return null
    } else if (name === 'flock') {
      // GATENARROW1222: `flock LOCK -c CODE` runs a shell, `flock 9` nothing: neither is peeled
      i++
      while (/^(?:-[nxesw]|--(?:nonblock|exclusive|shared|timeout))$/.test(words[i]?.value ?? '')) i += /^(?:-w|--timeout)$/.test(words[i].value) ? 2 : 1
      if (!words[i] || /^-|[$*?[\u0000]/.test(words[i].value) || words[i + 1]?.value.startsWith('-')) return null
      i++
    } else return i ? words.slice(i) : words
  }
  return null
}

// Running a protected script is not writing it: `node <path>`, `python3 <path>`,
// `bash <path>`, or the path as the command word, with the hit as the script.
// A known wrapper in front (peelWrappers) is looked through; its own words are never a hit.
function isExecOf(allWords, outerName, hitWords) {
  const words = peelWrappers(allWords)
  if (!words || !words.length) return false
  // The wrapper's own words are never the hit, an assignment's value (`env A=<hit> ...`) included.
  const wrapperNamesHit = (w) => hitWords.has(w.value) || hitWords.has(w.value.replace(ASSIGN_WORD_RX, ''))
  if (words !== allWords && allWords.slice(0, allWords.length - words.length).some(wrapperNamesHit)) return false
  const name = words === allWords ? outerName : commandName(words)
  if (hitWords.has(words[0]?.value) && !words.slice(1).some((w) => hitWords.has(w.value))) return true
  if (!INTERPRETERS.has(name)) return false
  const script = words.findIndex((w, i) => i > 0 && !w.value.startsWith('-'))
  if (script < 0 || words.slice(1, script).some((w) => /^-[A-Za-z]*[ceE]$/.test(w.value))) return false
  return hitWords.has(words[script].value) && !words.slice(script + 1).some((w) => hitWords.has(w.value))
}

// The live command substitutions of a command line, as their inner text: backticks and $(...)
// outside single quotes, $'...' and the body of a heredoc with a quoted tag (those are literal text). The segment
// parser replaces a substitution by an opaque marker, so a git write inside one never reached the git rule (Dani 56844:
// `git update-ref refs/remotes/...` in backticks passed; measured: a flat $(...) too).
export function liveSubstitutions(cmd) {
  const out = []
  const s = String(cmd ?? '')
  let i = 0
  // HEREDOCTAG1221: the body of an unquoted heredoc (bodyFrom..bodyUntil), where a quote is text, a substitution runs,
  // and no heredoc opens (Samu 49373: `<<EOF-X` read as `<<EOF` took a `: <<'Z'` line of its body for a heredoc and
  // hid the next line). A tag word that goes on is not guessed at: the rest of the command is read as such a body.
  let bodyFrom = -1
  let bodyUntil = -1
  while (i < s.length) {
    const c = s[i]
    const inBody = i >= bodyFrom && i < bodyUntil
    if (c === '\\') { i += 2; continue }
    if (!inBody && s.startsWith('<<<', i)) { i += 3; continue }
    if (!inBody && c === "'") { const e = s.indexOf("'", i + 1); i = e < 0 ? s.length : e + 1; continue }
    if (!inBody && c === '$' && s[i + 1] === "'") {
      let j = i + 2
      while (j < s.length && s[j] !== "'") j += s[j] === '\\' ? 2 : 1
      i = j + 1
      continue
    }
    const bare = inBody ? null : /^<<(-?)[ \t]*([A-Za-z_][^ \t\n;&|()<>'"\\]*)/.exec(s.slice(i))
    if (bare) {
      if (!heredocTagEnds(s, i + bare[0].length)) { bodyFrom = i; bodyUntil = s.length; continue }
      const nl = s.indexOf('\n', i)
      const end = nl < 0 ? null : heredocEndRx(bare[2], bare[1] === '-').exec(s.slice(nl + 1))
      bodyFrom = nl < 0 ? s.length : nl + 1
      bodyUntil = end ? nl + 1 + end.index : s.length
      i += bare[0].length
      continue
    }
    const here = inBody ? null : /^<<(-?)\s*(['"])([^'"]*)\2/.exec(s.slice(i))
    // HEREDOCTAG1221: a tag word that goes on past its quote: the rest of the command is read as an unquoted body
    if (here && !heredocTagEnds(s, i + here[0].length)) { bodyFrom = i; bodyUntil = s.length; continue }
    if (here) {
      // the body ends where the shell ends it (HEREDOCTAG1221): a looser end read the body's next lines as live
      const nl = s.indexOf('\n', i)
      const end = nl < 0 ? null : heredocEndRx(here[3], here[1] === '-').exec(s.slice(nl + 1))
      i = end ? nl + 1 + end.index + end[0].length : s.length
      continue
    }
    // Samu 49497: a << read as no whole opener (<<\EOF, <<.E, <<"E'F"): the rest of the command is an unquoted body
    if (!inBody && s.startsWith('<<', i)) { bodyFrom = i; bodyUntil = s.length; continue }
    if (c === '`') {
      let j = i + 1
      while (j < s.length && s[j] !== '`') j += s[j] === '\\' ? 2 : 1
      const inner = s.slice(i + 1, j)
      out.push(inner)
      i = j + 1
      continue
    }
    if (c === '$' && s[i + 1] === '(' && s[i + 2] !== '(') {
      // F21: a `)` that ends a case pattern does not end the substitution (self-pace-gate.mjs substEnd)
      let j = i + 2
      let depth = 1
      const cases = caseTracker(s)
      while (j < s.length && depth > 0) {
        if (s[j] === '\\') { j += 2; continue }
        if (s[j] === "'") { const e = s.indexOf("'", j + 1); j = e < 0 ? s.length : e + 1; continue }
        if (s[j] === '(') depth++
        else if (s[j] === ')') { if (!cases.pattern(depth)) depth-- }
        else cases.see(j, depth)
        j++
      }
      const inner = s.slice(i + 2, j - 1)
      out.push(inner)
      i = j
      continue
    }
    i++
  }
  return out
}

// Every command of a command line whose quoting does not resolve, read roughly: split at the separators, at every
// command substitution's start and end and at every parenthesis (a subshell, a case pattern), the quotes taken off each
// word. Only for the rules that must not be lost there.
const ROUGH_CONTROL = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '!', '{', 'time'])
function roughCommands(cmd) {
  const out = []
  for (const seg of splitSegments(cmd)) {
    for (const piece of seg.split(/\$\(|`|\(|\)/)) {
      let words = piece.trim().split(/\s+/).filter(Boolean)
        .map((v) => ({ value: v.replace(/^['"]+|['"]+$/g, ''), dollar: v.includes('$'), rough: true, raw: v }))
      while (words.length && ROUGH_CONTROL.has(words[0].value)) words = words.slice(1)
      if (words.length) out.push(words)
    }
  }
  return out
}

// 47eeb016: the written file the script rule treated as run, and the protected name that matched in its text.
// redirect noise a read-only reading may ignore: fd dups and /dev/null, as whole tokens only (not /dev/nullx)
const REDIRECT_NOISE_RX = /\d*>&\d(?![\w/.])|\d*>\s*\/dev\/null(?![\w/.])/g
let scriptDetail = null
const ASSIGN_RX = /^([A-Za-z_]\w*)=/

// A segment's subshell parentheses: the "(" that open one before its command (after a control word too) and the ")"
// that close one after it, counted, and the command between. The word reader cannot split a parenthesis, and a
// segment it could not split passed unjudged: `(git reset --hard)` went through (Bence 57071). A ")" that is not a
// subshell's (a case pattern's) only ends the cwd of an enclosing subshell early: the stricter reading.
export function subshellParts(own) {
  let body = own
  let opens = 0
  for (let m; (m = /^(?:(?:do|then|else|elif|if|while|until|!)(?:\s+|(?=\())|\{\s+|\(\s*)/.exec(body));) {
    if (m[0].startsWith('(')) opens++
    body = body.slice(m[0].length)
  }
  let closes = 0
  for (let m; (m = /(?<!\\)\s*\)$/.exec(body));) {
    closes++
    body = body.slice(0, m.index)
  }
  return { opens, body: body.trim(), closes }
}

// A directory change anywhere in a command (cd, pushd, popd as a word of their own).
const DIR_CHANGE_RX = /(?:^|[\s;&|(`{])(?:cd|pushd|popd)(?=$|[\s;&|)`}])/
// UNREADCDWRITE1228: where, in a line the segmenter cannot read, the directory first becomes unknown (-1: never).
// Review k906d (Fable, Marveen 21041), the reversed direction: the text is read with the quotes, backslashes,
// backslash-newlines and `$` signs between letters taken out, and EVERY cd / pushd / popd / chdir word in it (in a case arm,
// after `)`, glued to a redirect, behind any prefix, in an eval string, mentioned in an echo) leaves the directory unknown
// from the end of its command, and so does every HOME= / cdable / setopt / shopt / autocd word from its own end. The one
// exception is a proven bare cd or pushd: the word exactly as written, right after the line start or a separator
// (blank, ; & | ( ` {) with only shell keywords before it in its command, and ONE absolute literal operand
// (letters, digits and _ . / @ + - only). Review k906g (Fable B1, Marveen 21128): such a cd is followed, not skipped: each one is
// pushed to `bares` ({ end, target }), and the caller reads the commands after it at that directory.
const CD_WORD_PLAIN_RX = /(?<![A-Za-z0-9_])(?:cd|pushd|popd|chdir)(?![A-Za-z0-9_])/g
const CD_SETTING_RX = /(?<![A-Za-z0-9_])HOME=|cdable|setopt|shopt|autocd/gi
const CD_KEYWORDS = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', '!'])
// review k906k: a loop or case head names a word list, not a write target
const LIST_HEADS = new Set(['for', 'select', 'case'])
// review k906o: a word as the shell expands it: quotes and backslashes out, top-level brace lists expanded (at most 64 forms);
// nested braces with a comma: null (unknown)
function shellForms(raw) {
  const w = raw.replace(/["'\\]/g, '')
  if (/\{[^}]*\{/.test(w) && w.includes(',')) return null
  let forms = ['']
  let last = 0
  for (const m of w.matchAll(/\{([^{}]*,[^{}]*)\}/g)) {
    const pre = w.slice(last, m.index)
    forms = forms.flatMap((f) => m[1].split(',').map((it) => f + pre + it))
    if (forms.length > 64) return null
    last = m.index + m[0].length
  }
  return forms.map((f) => f + w.slice(last))
}
// review k906o B1, B3: the form names the working directory or its parent (`.`, `"."`, `\.`, `./.`, `.//`, `{.,x}`, `../.`),
// or the word is the working directory at run time ($PWD, $(pwd)); unknown forms: closed
function dotLike(raw) {
  if (/\$\{?PWD\b|\$\(\s*pwd\s*\)|`\s*pwd\s*`/.test(raw)) return true
  const forms = shellForms(raw)
  if (forms === null) return true
  // review k906r N1: `~+` is the working directory, `~-` the previous one
  if (forms.some((f) => /^~[+-](?:\/|$)/.test(f))) return true
  // review k906r B2: `name/..` folds away (`sub/..` is `.`)
  return forms.some((f) => f !== '' && !f.startsWith('/') && !f.startsWith('~') && foldPath(f).every((x) => x === '..'))
}
// review k906u B2: a relative word (as the shell expands it) holding the root's own name, then a protected name or its end
function namesRootFromAbove(raw, rootName, segs) {
  const forms = shellForms(raw)
  if (forms === null) return true
  return forms.some((f) => {
    if (f.startsWith('/') || f.startsWith('~')) return false
    const parts = foldPath(f).map((x) => x.toLowerCase())
    return parts.some((x, k) => x === rootName && (k === parts.length - 1 || segs.has(parts[k + 1])))
  })
}
// review k906r B2: a path's segments with `.` and empty ones out and every `name/..` pair folded; a leading `..` stays
function foldPath(f) {
  const out = []
  for (const x of f.split('/')) {
    if (!x || x === '.') continue
    if (x === '..' && out.length && out[out.length - 1] !== '..') out.pop()
    else out.push(x)
  }
  return out
}
// Marveen 21260 (2): the directory changers have their own rule; a reader by name reads, quotes or not (no redirect)
const DIR_RUN_SKIP = new Set(['cd', 'pushd', 'popd'])
function looseReader(words, name) {
  if (/>/.test(words.map((w) => w.raw).join(' ').replace(REDIRECT_NOISE_RX, ''))) return false
  if (name === 'git') {
    const sub = words.slice(1).find((w) => !w.value.startsWith('-'))?.value
    return GIT_READ.has(sub) && !words.some((w) => /^(?:--output(?:=|$)|-o$)/.test(w.value))
  }
  return READERS.has(name) || isReadOnlyFsCommand(words, name)
}
// Marveen 21260 (2): a word the shell expands at run time: `$` or a backtick outside single quotes, a glob character or a brace
// list outside any quotes (a backslash-escaped character is literal)
function expandsAtRun(raw) {
  const noEsc = raw.replace(/\\./g, '')
  const noSingle = noEsc.replace(/'[^']*'/g, '')
  if (/[$`]/.test(noSingle)) return true
  const bare = noSingle.replace(/"[^"]*"/g, '')
  return /[*?[]/.test(bare) || /\{[^{}]*(?:,|\.\.)[^{}]*\}/.test(bare)
}
// review k906o: a glob segment as a pattern: `*` any run, `?` and a whole bracket expression one character (a superset of the
// shell's match, the closed side), every other character literal; never a RegExp syntax error
export function globMatch(seg, s) {
  // review k906r N6: tokens (`*` any run, `?` and a whole bracket expression one character, else literal), matched by the
  // linear wildcard walk (the last `*` is the only backtrack point): no exponential time on many stars
  const tok = []
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i]
    if (c === '*') { if (tok[tok.length - 1] !== '*') tok.push('*') }
    else if (c === '?') tok.push('?')
    else if (c === '[' && seg.indexOf(']', i + 2) > i) { tok.push('?'); i = seg.indexOf(']', i + 2) }
    else tok.push({ c })
  }
  let p = 0, q = 0, star = -1, mark = 0
  while (q < s.length) {
    if (p < tok.length && tok[p] !== '*' && (tok[p] === '?' || tok[p].c === s[q])) { p++; q++ }
    else if (p < tok.length && tok[p] === '*') { star = p++; mark = q }
    else if (star >= 0) { p = star + 1; q = ++mark }
    else return false
  }
  while (p < tok.length && tok[p] === '*') p++
  return p === tok.length
}
// review k906o B2: every named segment of a form is a protected folder segment, a glob segment matched against them
function insideLike(raw, segs) {
  const forms = shellForms(raw)
  if (forms === null) return true
  return forms.some((f) => {
    const parts = foldPath(f).filter((x) => x !== '..')
    return parts.length > 0 && parts.every((x) => {
      const low = x.toLowerCase()
      if (!/[*?[]/.test(low)) return segs.has(low)
      return [...segs].some((s) => globMatch(low, s))
    })
  })
}
// review k906n B1: a find word that is or may become a write action for the shell
function findWordMayWrite(w) {
  if (/[$`{}]/.test(w.raw)) return true
  const bare = w.raw.replace(/["'\\]/g, '')
  return FIND_WRITE_ACTIONS.has(w.value) || FIND_WRITE_ACTIONS.has(bare) || (bare.startsWith('-') && /[*?[]/.test(bare))
}
// review k906m: the find actions that write or run something (a find without them only reads)
const FIND_WRITE_ACTIONS = new Set(['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls'])
// review k906k B3: the commands that write the files their words name (a `$` name there is built at run time)
const RUNTIME_NAME_WRITERS = new Set(['cp', 'mv', 'rm', 'ln', 'install', 'rsync', 'ditto', 'tee', 'dd', 'touch', 'truncate', 'mkdir', 'rmdir',
  'chmod', 'chown', 'sed', 'perl', 'tar', 'unzip', 'xargs', 'mkfifo', 'gzip', 'gunzip', 'patch', 'cpio', 'shred', 'unlink'])
function unfollowedCdEnd(cmd, bares = [], losses = [], rels = []) {
  // the redirect noise (>/dev/null, 2>&1) blanked out, positions kept: `cd /abs>/dev/null` is a bare literal cd
  const text = String(cmd).replace(REDIRECT_NOISE_RX, (m) => ' '.repeat(m.length))
  // the plain reading and, for each of its characters, where it stands in the text
  let plain = ''
  const at = []
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\' && text[i + 1] === '\n') { i++; continue }
    if (text[i] === '\\' || text[i] === "'" || text[i] === '"' || (text[i] === '$' && /['"]/.test(text[i + 1] ?? ''))) continue
    plain += text[i]
    at.push(i)
  }
  at.push(text.length)
  let first = -1
  const lost = (pos) => { losses.push(pos); if (first < 0 || pos < first) first = pos }
  for (const m of plain.matchAll(CD_SETTING_RX)) lost(at[m.index + m[0].length - 1] + 1)
  for (const m of plain.matchAll(CD_WORD_PLAIN_RX)) {
    const s0 = at[m.index]
    const e0 = at[m.index + m[0].length - 1] + 1
    const rest = text.slice(e0).match(/^[^;&|)\n]*/)[0]
    const end = e0 + rest.length
    const before = text.slice(0, s0)
    const sep = Math.max(before.lastIndexOf(';'), before.lastIndexOf('&'), before.lastIndexOf('|'), before.lastIndexOf('('),
      before.lastIndexOf('`'), before.lastIndexOf('{'), before.lastIndexOf('\n'))
    const lead = before.slice(sep + 1).trim().split(/\s+/).filter(Boolean)
    const ops = rest.trim().split(/\s+/).filter(Boolean)
    const bare = (m[0] === 'cd' || m[0] === 'pushd') && text.slice(s0, e0) === m[0] && (s0 === 0 || /[\s;&|(`{]/.test(text[s0 - 1]))
      && /^(?:$|\s)/.test(text.slice(e0)) && lead.every((w) => CD_KEYWORDS.has(w))
      && ops.length === 1 && /^\/[A-Za-z0-9_./@+-]*$/.test(ops[0])
    if (!bare) {
      lost(end)
      // review k906k B2: a relative literal cd (`cd ../../store`) is not resolved; its non-dot tail is kept for the reading after it
      const rel = (m[0] === 'cd' || m[0] === 'pushd') && text.slice(s0, e0) === m[0] && ops.length === 1
        && /^(?:\.\.?\/)*(?:\.\.?|[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*(?:\/[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*)*)\/?$/.test(ops[0])
      if (rel) rels.push({ end, tail: ops[0].replace(/^(?:\.\.?\/)*\.{0,2}/, '').replace(/\/$/, '') || '.' })
    } else bares.push({ end, target: resolve(ops[0]) })
  }
  return first
}

// UNREADCDWRITE1228 (k906d): a command read roughly after the directory became unknown. A reader is free only when its raw
// text has no `>` once the redirect noise is off, its name is not defined again in the line (`cat(){ ...; }`, `alias cat=`), and no word
// holds a quote or a backslash (`find -dele""te`).
function roughFreeReader(words, name, cmd) {
  const raw = words.map((w) => w.raw).join(' ')
  if (/>/.test(raw.replace(REDIRECT_NOISE_RX, ''))) return false
  if (words.some((w) => /['"\\]/.test(w.raw))) return false
  // review k906n: a brace list or an expansion may make a find action (`-{delete,print}`); the shared reader sees w.value only
  if (name === 'find' && words.some((w) => findWordMayWrite(w))) return false
  const n = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (new RegExp(`(?:^|[\\s;&|({])(?:function\\s+${n}(?![\\w-])|${n}\\s*\\(\\s*\\)|alias\\s+(?:-\\S+\\s+)*${n}=)`).test(cmd)) return false
  // a reading git subcommand (diff, log, show, ...) without an output file (review k906d J2)
  if (name === 'git') {
    const sub = words.slice(1).find((w) => !w.value.startsWith('-'))?.value
    return GIT_READ.has(sub) && !words.some((w) => /^(?:--output(?:=|$)|-o$)/.test(w.value))
  }
  return READERS.has(name) || isReadOnlyFsCommand(words, name)
}

// Bash: does the command write a protected install path? true = deny.
// The fast-path reading context of installFileDeny; caughtItem reads the same one to name what a deny caught.
function strictCtx(cmd, opts) {
  return { root: opts.root ?? INSTALL_ROOT, cwd: opts.cwd ? resolve(String(opts.cwd)) : null, subAgent: opts.subAgent === true, projectDir: opts.projectDir ?? null, configDir: opts.configDir ?? null, shellGlob: true, dotglob: namesDotglob(cmd, true),
    caseInsensitiveFs: typeof opts.caseInsensitiveFs === 'boolean' ? opts.caseInsensitiveFs : undefined,
    env: opts.env ?? undefined, // INHERITEDENV1227: a test's environment; unset, the gate's own (process.env)
    reShell: true,
    // WRITEGATERELPATH1115: a command that sets HOME itself: a `cd ~` / `cd $HOME` there leads to no known directory
    homeTouched: /(?<![$\w{])HOME(?!\w)/.test(cmd.replace(/\$(?=['"])|["'\\]/g, '')) }
}

// Pipe consumers: a reader hands its output (a file list) down the pipe, and a reader in the middle passes it on unchanged, so
// EVERY later stage of the pipe must read, not only the next one. A sequence separator (`;`, `&&`, `||`) ends the pipe,
// except inside a group or subshell that a pipe feeds: every command in it reads the same stdin (`ls | { echo; xargs rm; }`).
function restOfPipeOnlyReads(segs, idx, sendersRead = false) {
  let depth = 0
  for (let j = idx + 1; j < segs.length; j++) {
    const gm = groupMarks(segs[j].own)
    if (gm.compound) return false // an if / while / until body reads the pipe as its stdin: the condition word says nothing about it
    depth += gm.opens
    const w0 = shellWords(gm.body)
    if (w0 && w0.length) {
      const w = unwrapRun(w0).rest
      const n = w.length ? commandName(w) : ''
      if (!w.length || !(stageReads(w, n) || (sendersRead && senderTakesBody(w, n)))) return false
    } else if (!(gm.closes > 0 && !gm.body)) return false // an empty stage is only a bare closing `}` / `)`
    depth = Math.max(0, depth - gm.closes)
    if (depth === 0 && !(segs[j].sep === '|' || segs[j].sep === '|&')) break
  }
  return true
}
const stageReads = (w, n) => READERS.has(n) || isReadOnlyFsCommand(w, n) || (n === 'xargs' && xargsParse(w).readerCommand)
// SENDERSTDIN: a sender (curl, gh, glab) reads its stdin as a request body, except a curl that reads its CONFIG from it
// (-K - / --config - / /dev/stdin): a config line can name an output file (`output = x`)
const STDIN_PATH_RX = /^(?:-|\/dev\/stdin|\/dev\/fd\/0)$/
function senderTakesBody(w, n) {
  if (!SENDERS.has(n)) return false
  if (n !== 'curl') return true
  // every word is read (a `--` can be the value of an option before it, `-d -- -K -`)
  for (let i = 1; i < w.length; i++) {
    const v = w[i].value
    // the config read from the stdin: -K / --config with -, /dev/stdin or /dev/fd/0
    const long = /^--conf(?:ig?)?(?:=(.*))?$/.exec(v)
    if (long) { if (STDIN_PATH_RX.test(long[1] ?? w[i + 1]?.value ?? '-')) return false; continue }
    const short = /^-[A-Za-z0-9]*K(.*)$/.exec(v)
    if (short && !v.startsWith('--') && STDIN_PATH_RX.test(short[1] || (w[i + 1]?.value ?? '-'))) return false
    // a variable read from the stdin (`--variable NAME@-`): its value can name the output or the config (--expand-*)
    const variable = /^--variable(?:=(.*))?$/.exec(v)
    if (variable && /@(?:-|\/dev\/stdin|\/dev\/fd\/0)$/.test(variable[1] ?? w[i + 1]?.value ?? '')) return false
  }
  return true
}

// A segment's group openers (`(` and `{`, also behind a control word or inside another opener) and closers (`)` and `}`,
// with the redirections that may follow them: `{ ls; } 2>/dev/null | ...`), and the command between them.
const REDIR_TAIL_RX = /\s+\d*(?:>>?|<<<?-?|<|>&|&>)\s*\S+\s*$/
function stripSubst(text) {
  let out = ''
  let unmatched = 0
  for (let i = 0; i < text.length;) {
    if (text[i] === '\\') { out += text.slice(i, i + 2); i += 2; continue }
    if (text[i] === '$' && text[i + 1] === '(') {
      let depth = 0
      let q = null
      let j = i + 1
      for (; j < text.length; j++) {
        const c = text[j]
        if (c === '\\') { j++; continue }
        if (q) { if (c === q) q = null; continue }
        if (c === "'" || c === '"') { q = c; continue }
        if (c === '(') depth++
        else if (c === ')' && --depth === 0) break
      }
      out += '$SUBST'
      if (j >= text.length) { unmatched++; break } // not closed in this segment: its `)` comes in a later one
      i = j + 1
      continue
    }
    out += text[i++]
  }
  return { text: out, unmatched }
}
function groupMarks(own) {
  const subst = stripSubst(own)
  let body = subst.text
  let opens = subst.unmatched
  let compounds = 0 // the if / while / until openers in front of the command: `while if x; then y; fi; do ...` has two
  // the openers in front of the command, IN ORDER: 'group' for a `(` or `{`, 'compound' for if / while / until (`while(false)` is both)
  const marks = Array(subst.unmatched).fill('group')
  for (let m; (m = /^(?:(?:do|then|else|elif|!)(?:\s+|(?=\())|(?:if|while|until)(?:\s+|(?=\()|$)|time\s+(?:-p\s+)?|\{(?:\s+|$)|\(\s*)/.exec(body));) {
    if (m[0][0] === '(' || m[0][0] === '{') { opens++; marks.push('group') }
    else if (/^(?:if|while|until)(?:\s|$)/.test(m[0])) { compounds++; marks.push('compound') }
    body = body.slice(m[0].length)
  }
  let tail = body
  while (REDIR_TAIL_RX.test(tail)) tail = tail.replace(REDIR_TAIL_RX, '')
  let closes = 0
  for (let m; (m = /(?:(?<!\\)\s*\)|(?:^|\s)\})$/.exec(tail));) {
    closes++
    tail = tail.slice(0, m.index)
  }
  return { opens, closes, body: tail.trim(), compound: compounds > 0, compounds, marks }
}

// The `)` that ends a case pattern at the start of the text (after an optional `(`), or -1. The pattern is ONE shell word: quoted
// parts may follow each other (`x""`, `"a"b`), a backslash escapes outside single quotes, and only spaces stand before the `)`.
function caseArmHeadEnd(text) {
  let j = 0
  while (j < text.length && /\s/.test(text[j])) j++
  if (text[j] === '(') j++
  while (j < text.length && /\s/.test(text[j])) j++
  const start = j
  let q = null
  for (; j < text.length; j++) {
    const c = text[j]
    if (c === '\\' && q !== "'") { j++; continue }
    if (q) { if (c === q) q = null; continue }
    if (c === "'" || c === '"') { q = c; continue }
    if (c === ')') return j > start ? j : -1
    if (/\s/.test(c)) {
      let k = j
      while (k < text.length && /\s/.test(text[k])) k++
      return text[k] === ')' && j > start ? k : -1
    }
    if (/[();|&<>`]/.test(c)) return -1
  }
  return -1
}
// A case arm's command: the text after `case WORD in` (opener) and after the arm's pattern.
function caseArmCommand(text, opener) {
  let i = 0
  const skipWord = () => {
    while (i < text.length && /\s/.test(text[i])) i++
    let q = null
    while (i < text.length) {
      const c = text[i]
      if (c === '\\' && q !== "'") { i += 2; continue }
      if (q) { if (c === q) q = null; i++; continue }
      if (c === "'" || c === '"') { q = c; i++; continue }
      if (/\s/.test(c)) break
      i++
    }
  }
  if (opener) { skipWord(); skipWord(); skipWord() } // case, the word, in
  const end = caseArmHeadEnd(text.slice(i))
  return end < 0 ? text.slice(i).trim() : text.slice(i + end + 1).trim()
}
// The command of an arm with the cases opened right there taken off (`y) case a in b) cmd`): { cmd, nested }
function caseArmInner(text, opener) {
  let cmd = caseArmCommand(text, opener)
  let nested = 0
  while (/^case\s/.test(cmd)) { nested++; cmd = caseArmCommand(cmd, true) }
  return { cmd, nested }
}

// The programs that stay readers under xargs: the names xargs hands them can be options too (`xargs find` with `. -delete`,
// `xargs sort` with `-o`, `xargs git diff` with `--output=`, `xargs rg` with `--pre=`), so only programs with no option
// that writes or runs anything count.
const XARGS_SAFE_READERS = new Set(['cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'ls', 'stat', 'echo', 'du', 'basename', 'dirname',
  'readlink', 'realpath', 'md5', 'md5sum', 'shasum', 'sha256sum', 'cksum', 'nl', 'ps', 'cut', 'tr', 'rev', 'tac', 'strings', 'od',
  'hexdump', 'column', 'date', 'id', 'kill'])

// ISSUE3841GATE (#3841): `find . -name x -exec ls -l {} +` reads what `find . -name x` reads. The command text without such
// an -exec clause, or the text unchanged. Closed on both sides: every character of the command must be one the splitter
// below knows (no expansion, no backslash but in `\;`, no newline), the clause runs one of these readers by its bare or
// system-dir name with plain or quoted words up to the terminator find itself stops at, and every segment of what is left
// is a command that only reads, with no output file. So a second action (-delete, -execdir, another -exec, -fprint), a
// writer, a wrapper, a shell, an assignment or a function anywhere in the command keeps the reading as written.
const FIND_EXEC_READERS = new Set([...XARGS_SAFE_READERS].filter((n) => n !== 'kill' && n !== 'date'))
const EXEC_WORD_RX = /([ \t]+)|((?:'[^'\n]*'|"[^"\\$`\n]*"|\\;|[^\s'"\\$`])+)/y
const EXEC_ARG_RX = /^(?:'[^']*'|"[^"]*"|[\w@%+=:,./-]+)$/
export function withoutReaderExecs(cmd, root = INSTALL_ROOT) {
  if (!/\s-exec\s/.test(cmd)) return cmd
  const words = [] // { raw, value }
  EXEC_WORD_RX.lastIndex = 0
  for (let at = 0; at < cmd.length; at = EXEC_WORD_RX.lastIndex) {
    const m = EXEC_WORD_RX.exec(cmd)
    if (!m) return cmd
    if (m[2]) words.push({ raw: m[2], value: m[2].replace(/'([^']*)'|"([^"]*)"|\\;/g, (x, a, b) => (x === '\\;' ? ';' : a ?? b)) })
  }
  const kept = []
  for (let i = 0; i < words.length; i++) {
    if (words[i].raw !== '-exec') { kept.push(words[i].raw); continue }
    // It is find's own action only in a find, and only where the word before it can neither take it as a value nor turn
    // into a word that does (Samu, review of 308461ab): a plain or quoted word without a leading dash, or a terminator.
    const before = words[i - 1]
    if (!before || before.value.startsWith('-') || (before.raw !== '\\;' && !EXEC_ARG_RX.test(before.raw))) return cmd
    const own = shellSegments(kept.join(' '), { surface: 'security', projectRoot: root })?.at(-1)
    if (commandName(shellWords(own?.own ?? '') ?? []) !== 'find') return cmd
    const program = words[++i]?.raw ?? ''
    if (!FIND_EXEC_READERS.has(program.replace(/^\/(?:usr\/)?bin\//, ''))) return cmd
    for (i++; ; i++) {
      const w = words[i]
      if (!w) return cmd
      if (w.raw !== ';' && w.value === ';') break
      if (w.value === '+' && words[i - 1].value === '{}') break
      if (w.raw !== '{}' && !EXEC_ARG_RX.test(w.raw)) return cmd
    }
  }
  const rest = kept.join(' ')
  const segs = shellSegments(rest, { surface: 'security', projectRoot: root })
  const reads = segs?.length && segs.every((seg) => {
    const w = seg.bodies?.length ? null : shellWords(seg.own)
    if (!w?.length || w.redirects.some((r) => r.value !== '/dev/null')) return false
    const n = commandName(w)
    if (n === 'printf' && w[1]?.value.startsWith('-')) return false // printf -v sets a variable (PATH)
    return READERS.has(n) || isReadOnlyFsCommand(w, n)
  })
  return reads ? rest : cmd
}
const GIT_SAFE_SUBCOMMANDS = new Set(['rev-parse', 'ls-files', 'ls-tree', 'cat-file', 'show-ref', 'describe', 'merge-base', 'status'])
function gitSubcommand(c) {
  for (let i = 1; i < c.length; i++) {
    const v = c[i].value
    if (v === '-C' || v === '-c') { i++; continue }
    if (!v.startsWith('-')) return v
  }
  return ''
}
// xargs: its options (those that take a value skip the next word), the command it runs, and whether it reads its input
// from a file (-a / --arg-file). A plain xargs echoes; a read-only command under xargs only reads.
function xargsParse(w) {
  let i = 1
  let fileArg = false
  let template = false // -I / -J / -i / --replace: the command is a template filled with each name
  while (i < w.length) {
    const v = w[i].value
    if (v === '--') { i++; break }
    if (!v.startsWith('-') || v === '-') break
    if (v.startsWith('--')) {
      // getopt_long takes an unambiguous prefix of a long option: `--rep=@` is `--replace=@`, `--arg-f=F` is `--arg-file=F`
      const long = v.split('=')[0]
      const longIs = (full) => long.length >= 3 && full.startsWith(long)
      if (longIs('--arg-file')) fileArg = true
      if (longIs('--replace')) template = true
      if (!v.includes('=') && ['--arg-file', '--max-args', '--max-procs', '--delimiter', '--max-chars', '--process-slot-var'].some(longIs)) i++
      i++
      continue
    }
    for (let k = 1; k < v.length; k++) {
      if (v[k] === 'i') template = true
      if (!'nILPdsEaRSJ'.includes(v[k])) continue
      if (v[k] === 'a') fileArg = true
      if (v[k] === 'I' || v[k] === 'J') template = true
      if (k === v.length - 1) i++
      break
    }
    i++
  }
  const cmd = w.slice(i)
  const run = unwrapRun(cmd)
  const c = run.rest
  const cn = c.length ? commandName(c) : ''
  const readerCommand = !cmd.length || (!!c.length && (XARGS_SAFE_READERS.has(cn) || (cn === 'git' && c.length > 1 && !c[1].value.startsWith('-') && GIT_SAFE_SUBCOMMANDS.has(gitSubcommand(c)))))
  return { cmd, fileArg, readerCommand, template, chdirs: run.chdirs }
}

// XARGSFEED (review of the stdin sender round): an xargs consumer is judged by what it runs and where its names come from,
// not by the name of the program alone. A program that changes the names it is handed (xargsCmdWrites) passes only with a
// literal feed the gate reads whole (the literal printer exception above): xargs splits and unquotes its input itself
// (whitespace, quotes, backslashes, -d / -0 / -E), so names that only look bounded (a file name with a space under an
// unprotected directory, a here-string with quotes) can still reach `scripts`. Any other program (docker inspect, ps, a
// script) passes unless its names may be protected: a stage of its pipe lists the cwd or a directory that reaches a
// protected place, prints bare names of a directory, names a protected word, or cannot be read (feedClass below).
// The listers are read with an allowlist of their flag-only options: an option the gate does not know may take a value, and
// a value read as an operand would turn a listing of the cwd into a listing of something else, so it counts as the cwd.
const FEED_LISTER_FLAGS = { ls: 'aAbBcCdfFgGhHiklLmnopqrRsStuUvx1', exa: 'aDdFGhlRrs1', eza: 'aDdFGhlRrs1', dir: 'aAbBcCdfFgGhHiklLmnopqrRsStuUvx1',
  vdir: 'aAbBcCdfFgGhHiklLmnopqrRsStuUvx1', du: 'achHkLmsx', grep: 'rRlLinvwxcsqHhoEFGPzZaIUb', egrep: 'rRlLinvwxcsqHhoEFGPzZaIUb', fgrep: 'rRlLinvwxcsqHhoEFGPzZaIUb' }
const FEED_LISTER_VALUES = { grep: 'efmABCdD', egrep: 'efmABCdD', fgrep: 'efmABCdD' } // short options that take a value
const FEED_LISTER_LONG_FLAGS = new Set(['--all', '--almost-all', '--directory', '--classify', '--human-readable', '--recursive',
  '--dereference-recursive', '--reverse', '--size', '--inode', '--dereference', '--literal', '--files-with-matches',
  '--files-without-match', '--count', '--ignore-case', '--null', '--no-messages', '--line-number', '--with-filename', '--no-filename',
  '--fixed-strings', '--extended-regexp', '--basic-regexp', '--word-regexp', '--line-regexp', '--invert-match', '--summarize', '--total'])
const FEED_LISTER_LONG_VALUE_EQ = /^--(?:include|exclude|exclude-dir|regexp|max-count|color|colour|sort|time|format|indicator-style|quoting-style|max-depth)=/
const FEED_LISTER_LONG_VALUE_NEXT = new Set(['--include', '--exclude', '--exclude-dir', '--regexp', '--max-count'])
const FEED_FILTERS = new Set(['head', 'tail', 'sort', 'uniq'])
const FEED_PATH_LIKE_RX = /\/|^\.|\.\w|[*?[]/
// -> { ops, flags (the flag letters and long flags seen), unknown (an option outside the allowlist: it may take a value) }
function feedOperands(lead, n) {
  const allowed = FEED_LISTER_FLAGS[n] ?? ''
  const values = FEED_LISTER_VALUES[n] ?? ''
  const ops = []
  const flags = new Set()
  let unknown = false
  for (let i = 1; i < lead.length; i++) {
    const v = lead[i].value
    if (v === '--') { ops.push(...lead.slice(i + 1).map((w) => w.value)); break }
    if (n === 'find') { if (/^[-(!]/.test(v)) break; ops.push(v); continue } // find: the paths come before the first expression word
    if (v.startsWith('--')) {
      if (FEED_LISTER_LONG_FLAGS.has(v)) flags.add(v)
      else if (FEED_LISTER_LONG_VALUE_EQ.test(v)) flags.add(v.split('=')[0])
      else if (FEED_LISTER_LONG_VALUE_NEXT.has(v)) { flags.add(v); i++ }
      else unknown = true
      continue
    }
    if (v.startsWith('-') && v !== '-') {
      for (let k = 1; k < v.length; k++) {
        if (values.includes(v[k])) { flags.add(v[k]); if (k === v.length - 1) i++; break } // the rest of the word, or the next word, is its value
        if (!allowed.includes(v[k])) { unknown = true; break }
        flags.add(v[k])
      }
      continue
    }
    ops.push(v)
  }
  return { ops, flags, unknown }
}
// the programs that change or remove the names they are handed; a g-prefixed GNU tool (grm, gmv) counts as its plain name
const OPERAND_WRITERS = new Set(['rm', 'rmdir', 'unlink', 'shred', 'srm', 'mv', 'cp', 'ln', 'link', 'install', 'rsync', 'ditto', 'touch',
  'truncate', 'tee', 'dd', 'chmod', 'chown', 'chgrp', 'chflags', 'xattr', 'setfacl', 'mkdir', 'mkfifo', 'mknod', 'patch', 'tar', 'unzip',
  'gunzip', 'gzip', 'bzip2', 'xz', 'zip', '7z', 'split', 'csplit', 'trash', 'find', 'curl', 'wget', 'scp', 'sqlite3', 'vim', 'vi', 'nvim',
  'emacs', 'ed', 'ex', 'nano', 'open', 'make', 'npm', 'npx', 'sort', 'uniq', 'awk', 'gawk', 'mawk', 'nawk', 'busybox', 'toybox', 'cpio', 'pax',
  'node', 'nodejs', 'bun', 'deno'])
// wrappers that run their operand as a program (the ones unwrapRun does not take off): what they run is not read here
const RUN_WRAPPERS_RX = /^(?:eval|source|\.|exec|command|builtin|xargs|gxargs|parallel|env|sudo|doas|timeout|gtimeout|nohup|nice|ionice|chrt|taskset|taskpolicy|arch|flock|fakeroot|setsid|stdbuf|unbuffer|caffeinate|time|watch|script|xcrun|nsenter|chroot|runuser|su)$/
// Does the command an xargs runs (its words after the options) change the names it is handed? A shell's -c code counts when
// one of its commands does, when it redirects, when a command word is built at run time (`"$0" "$@"`, `$1`), and always under
// a template (`xargs -I{} sh -c '... {}'`: the name becomes code). An interpreter, a sed / perl with -i, a git that is no read,
// a wrapper, a directory change and words the gate cannot read count too; any other program reads or prints.
function xargsCmdWrites(cmd, template = false) {
  if (!cmd) return true // words the gate could not split
  if (!cmd.length) return false // a plain xargs echoes
  const run = unwrapRun(cmd)
  const c = run.rest
  if (run.chdirs?.length || !c.length) return true
  const n0 = commandName(c)
  const n = OPERAND_WRITERS.has(n0) ? n0 : /^g[a-z]/.test(n0) && OPERAND_WRITERS.has(n0.slice(1)) ? n0.slice(1) : n0
  const vals = c.slice(1).map((w) => w.value)
  if (OPERAND_WRITERS.has(n) || /[$`]/.test(c[0].value)) return true
  if (/^g?(?:sed|perl)$/.test(n) && vals.some((v) => /^-[A-Za-z]*i/.test(v) || v.startsWith('--in-place'))) return true
  if (n === 'git') return !gitIsRead(c)
  if (STDIN_SHELLS.has(n)) {
    const ci = c.findIndex((w, k) => k > 0 && /^-[A-Za-z]*c[A-Za-z]*$/.test(w.value))
    if (ci < 0 || template) return true // a script file or stdin code, or a name filled into code
    const code = c[ci + 1]?.value ?? ''
    if (/[<>]/.test(code) || OPAQUE_CODE_RX.test(code)) return true
    return roughCommands(code).some((w) => {
      const r = unwrapRun(w).rest
      return !r.length || /[$`{}]/.test(r[0].value) || xargsCmdWrites(w) || STDIN_SHELLS.has(commandName(r))
    })
  }
  return CODE_RUNNER_RX.test(n) || RUN_WRAPPERS_RX.test(n)
}
// an expansion or substitution inside the code a shell runs: the code is built at run time (a positional parameter as a plain
// argument, `echo "$0"`, is no code; in the command position it is, read per command above)
const OPAQUE_CODE_RX = /\$\(|`|\$\{?[A-Za-z_]|\beval\b/
// the xargs options that make it split its input on something else than blanks and newlines, or stop early
const XARGS_SPLIT_OPT_RX = /^-[rtpx]*[0dEe]|^--(?:null$|delimiter|eof)/ // -0, -d X, -E X, -e[X] (flags -r -t -p -x may precede)

// Pipe consumer that acts on names it reads: a stage that acts on the names it reads from its stdin or from a file: an `xargs` that runs a command which
// is no reader, or a shell that reads its code from stdin (no -c, no script operand). Its names land in the cwd.
const STDIN_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'mksh', 'fish', 'csh', 'tcsh'])
// FAILCLOSED: a pipe into a compound command, a subshell or a group (case, if, while, until, for, select, `(`, `{ `) that runs a
// pipe consumer (xargs, gxargs, parallel, a shell that reads stdin) is denied in a cwd that reaches a protected place. Reading the
// compound itself kept leaving gaps (case arms, nested compounds, subshells), so the rule does not look for its end. A line the
// segmenter cannot split is not read here: its rough reading below denies every piped stdin consumer in it, compound or not.
// The rule on the segments: a stage the pipe FEEDS (the segment right after a `|` / `|&`) that STARTS with a compound
// command, a subshell or a group, and a pipe consumer as the COMMAND of that stage or of any later segment of the line
// (the end of the compound is not looked for: the stages after it are covered too, fail-closed). Read this way:
//   - quoted text is no opener and no command word: an opener counts only as the first word of the fed stage, a
//     consumer only as the command a segment runs (`awk '{ print $1 }'`, `grep -n 'foo('`, `grep -n for` are arguments);
//   - comments and heredoc bodies are no part of a segment (the segmenter drops the one and hands the other back apart);
//   - a shell counts only when it reads its code from stdin (stdinConsumer: no -c, no script operand; a -c code that
//     runs an xargs counts), so `bash ./check.sh` in the loop body is no consumer;
//   - an opener that is not the fed stage (`ls | cat; if ...; fi`) is not this rule's (the stage-by-stage reading judges it);
//   - inside that range the reading is coarse again where the words do not tell: a consumer name as a later word of a
//     command (`flock /tmp/l xargs rm`: a wrapper the gate does not know) and a consumer name in the code a `-c`, an
//     `env -S` or an `eval` runs count.
// A substitution (`$(...)`, a backtick, `<(...)`, `>(...)`) inherits the stdin of its command, so in a line with a pipe a
// consumer one runs reads the pipe, compound or not (pipedSubstConsumer).
const FC_STAGE_OPENER_RX = /^(?:case|if|while|until|for|select)(?=[\s(;&|]|$)|^\(|^\{(?=\s|$)/
function stageOpensCompound(own) {
  const t = String(own).replace(/^(?:\s*!\s+|\s*time\s+(?:-p\s+)?(?:--\s+)?)+/, '').trimStart()
  return FC_STAGE_OPENER_RX.test(t)
}
// the command words a segment runs, with the openers in front of it (do, then, else, if, `{`, `(`, ...), a case head
// (`case W in PATTERN)`) or an arm's pattern (`PATTERN)`, `(PATTERN)`) taken off; each reading is tried
function segmentCommandTexts(own) {
  const out = []
  let body = groupMarks(own).body
  for (let k = 0; k < 4 && body; k++) {
    out.push(body)
    const stripped = stripSubst(body).text
    let next = ''
    if (/^case\s/.test(body)) next = caseArmInner(body, true).cmd
    else if (caseArmHeadEnd(stripped) >= 0) next = caseArmInner(body, false).cmd
    next = next ? groupMarks(next).body : ''
    if (!next || next === body) break
    body = next
  }
  return out
}
const CONSUMER_NAMES = new Set(['xargs', 'gxargs', 'parallel', ...STDIN_SHELLS])
const namesConsumer = (text) => String(text).split(/[\s;&|(){}`'"<>]+/).some((t) => CONSUMER_NAMES.has(t.slice(t.lastIndexOf('/') + 1)))
// the code words a command runs as shell code: after a shell's -c, after env -S / --split-string, every word of eval
function codeWords(lead) {
  const n = baseName(lead[0])
  if (n === 'eval') return lead.slice(1)
  if (STDIN_SHELLS.has(n)) {
    const c = lead.findIndex((w, k) => k > 0 && /^-[A-Za-z]*c/.test(w.value))
    return c < 0 ? [] : lead.slice(c + 1)
  }
  if (n === 'env') {
    const k = lead.findIndex((w) => /^(?:-[A-Za-z]*S|--split-string)/.test(w.value))
    return k < 0 ? [] : lead.slice(k)
  }
  return []
}
function segmentRunsConsumer(own) {
  for (const body of segmentCommandTexts(own)) {
    const words = shellWords(body)
    if (!words) { if (looseConsumer(body) || namesConsumer(body)) return true; continue }
    const lead = unwrapRun(words).rest
    // the code an `env -S` splits is taken off by the unwrapping, so the code words are read before it too
    if ([words, lead].some((x) => x.length && codeWords(x).some((w) => namesConsumer(w.value)))) return true
    if (!lead.length) continue
    if (stdinConsumer(lead, commandName(lead), STDIN_FED_RX.test(body))) return true
    if (lead.slice(1).some((w) => CONSUMER_NAMES.has(baseName(w)))) return true
  }
  return false
}
// the bodies of the process substitutions `<(...)` and `>(...)` outside quotes
function processSubstitutions(cmd) {
  const out = []
  const s = String(cmd ?? '')
  let i = 0
  while (i < s.length) {
    const c = s[i]
    if (c === '\\') { i += 2; continue }
    if (c === "'") { const e = s.indexOf("'", i + 1); i = e < 0 ? s.length : e + 1; continue }
    if (c === '"') { let j = i + 1; while (j < s.length && s[j] !== '"') j += s[j] === '\\' ? 2 : 1; i = j + 1; continue }
    if ((c === '<' || c === '>') && s[i + 1] === '(') {
      let j = i + 2
      let depth = 1
      while (j < s.length && depth > 0) {
        if (s[j] === '\\') { j += 2; continue }
        if (s[j] === "'") { const e = s.indexOf("'", j + 1); j = e < 0 ? s.length : e + 1; continue }
        if (s[j] === '(') depth++
        else if (s[j] === ')') depth--
        j++
      }
      out.push(s.slice(i + 2, j - 1))
      i = j
      continue
    }
    i++
  }
  return out
}
function pipedSubstConsumer(cmd, segs) {
  const outerPipe = segs.some((g) => g.sep === '|' || g.sep === '|&')
  for (const body of [...liveSubstitutions(cmd), ...processSubstitutions(cmd)]) {
    // with no pipe outside, a consumer reads the names only from a pipe or a redirect inside its own substitution
    if (!outerPipe && !/[|<]/.test(body)) continue
    for (const words of substCommandWords(body)) {
      const lead = unwrapRun(words).rest
      // the rough words decide where they could be split: a shell with a script operand (`$(bash ./x.sh | grep y)`) and an
      // `xargs grep` are no consumers. The first-word reading stays only for a brace the rough split may have broken.
      if (lead.length && (stdinConsumer(lead, commandName(lead), false, !!words.rough) || (lead.some((w) => /[{}]/.test(w.value)) && looseConsumer(lead.map((w) => w.value).join(' '))))) return true
    }
  }
  return false
}
// The commands of a substitution body, split where the shell splits them: a quoted `|` or `;` stays in its word
// (`$(ls | sed 's|^|src/|')` runs one sed, not a sed and a `^`). A body or a segment the quote-aware reading cannot split
// falls back to the rough reading, which splits everywhere (fail closed).
function substCommandWords(body) {
  const parsed = shellSegments(body)
  if (!parsed) return roughCommands(body).map(asRough)
  const out = []
  for (const s of parsed) {
    const before = out.length
    for (const t of segmentCommandTexts(s.own)) {
      const w = shellWords(t)
      if (w && w.length) out.push(w)
    }
    if (out.length === before) out.push(...roughCommands(s.own).map(asRough))
  }
  return out
}
// a rough reading splits inside quotes (`re.compile('(?:node|deno)')` gives a bare `node`): such words are marked, and a
// bare interpreter among them is not read as a program taken from the pipe
const asRough = (w) => Object.assign(w, { rough: true })
// The commands of a line the segmenter cannot read (a quoted substitution with an expansion inside): each substitution's
// body quote-aware (substCommandWords), and the text around them roughly. A body the reader does not find stays in the
// rough text.
function consumerCommandWords(cmd) {
  const bodies = [...liveSubstitutions(cmd), ...processSubstitutions(cmd)].filter(Boolean)
  let outer = cmd
  for (const b of bodies) outer = outer.split(b).join(' ')
  return [...roughCommands(outer).map(asRough), ...bodies.flatMap((b) => substCommandWords(b))]
}
function pipedCompoundConsumer(segs) {
  for (let i = 1; i < segs.length; i++) {
    if (!(segs[i - 1].sep === '|' || segs[i - 1].sep === '|&') || !stageOpensCompound(segs[i].own)) continue
    const loopRead = { reads: false, depth: 0, open: true } // a `read` ran in the fed stage: the names are in its variables
    for (let j = i; j < segs.length; j++) {
      if (segmentRunsConsumer(segs[j].own)) return true
      const innerPiped = j > i && (segs[j - 1].sep === '|' || segs[j - 1].sep === '|&')
      if (loopRead.open && loopActsOnRead(segs[j].own, loopRead, j === i, innerPiped)) return true
    }
  }
  return false
}
// PIPEGAPSREST1211: `ls | while read f; do rm "$f"; done` is an xargs written as a loop. After a read in the fed compound,
// a command that changes the names it is handed (the xargs rule's writers), an awk / sed / interpreter whose code acts, or a
// redirect onto a word built at run time acts on the names; a body the words cannot be split from counts too. A fed loop is
// read to its own `done` (`... done | sort` sorts the output, not the names); any other compound to the end of the line.
const LOOP_OPENER_RX = /^(?:while|until|for|select)(?=[\s(;&|]|$)/
// the text with every `>` inside quotes blanked (`grep "^$c -> $c:"` redirects nothing); a backslash escapes outside single quotes
function quotedGtOff(text) {
  const s = String(text)
  let out = ''
  let q = null
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '\\' && q !== "'") { out += s.slice(i, i + 2); i++; continue }
    if (q) { if (c === q) q = null; out += c === '>' ? ' ' : c; continue }
    if (c === "'" || c === '"') q = c
    out += c
  }
  return out
}
function loopActsOnRead(own, st, fed, piped = false) {
  const t = String(own).replace(/^(?:\s*(?:!|do|then|else|elif|\{|\()\s+|\s*time\s+(?:-p\s+)?(?:--\s+)?)+/, '').trimStart()
  // the fed loop's own `done`: a redirect on it (`done >> "$OUT"`) names its file before the loop reads a name
  if (/^done(?=[\s;&|)<>]|$)/.test(t) && st.depth === 1 && st.loop) { st.depth = 0; st.open = false; return false }
  // the reading of the command drops the redirects, so they are read on the whole segment
  if (st.reads && /(?<![<&\d])>>?\|?\s*(?:["'][^"']*)?[$`]/.test(quotedGtOff(own))) return true
  const texts = segmentCommandTexts(own)
  for (let k = 0; k < texts.length; k++) {
    const body = texts[k]
    if (k === 0) {
      if (LOOP_OPENER_RX.test(t)) { if (fed && !st.depth) st.loop = true; st.depth++ }
      if (/^done(?=[\s;&|)<>]|$)/.test(t) && st.depth > 0) st.depth--
    }
    const words = shellWords(body)
    // a case opener or an arm (`case $f in *) echo "$f"`) does not split into words; its command is the next text
    if (!words) { if (st.reads && k === texts.length - 1) return true; continue }
    const lead = unwrapRun(words).rest
    if (!lead.length) continue
    const n = commandName(lead)
    if (['read', 'mapfile', 'readarray'].includes(n)) { st.reads = true; continue }
    if (!st.reads) continue
    // a directory change to a built word (`cd "$d"`): what the loop writes after it lands inside the read name (`rm -rf .`)
    if (['cd', 'pushd'].includes(n) && lead.some((w) => /[$`]/.test(w.value))) { st.inName = true; continue }
    // ... and a wrapper that changes the directory first (`env -C "$d" rm -rf .`, `env --chdir=$d ...`)
    const wrap = words.slice(0, words.length - lead.length).map((w) => w.value)
    if (wrap.some((v, i) => (/^-[A-Za-z]*C$/.test(v) || v === '--chdir') ? /[$`]/.test(wrap[i + 1] ?? '') : /^(?:-[A-Za-z]*C.|--chdir=)/.test(v) && /[$`]/.test(v))) st.inName = true
    // a shell running a script file is judged by the rules that read the script (`bash ./check.sh "$f"`), as stdinConsumer does
    if (STDIN_SHELLS.has(n) && !stdinConsumer(lead, n) && !lead.some((w) => /^-[A-Za-z]*c/.test(w.value))) continue
    // an awk / sed / interpreter is judged by its code; an in-place edit (-i) stays a writer
    const lang = INTERP_NAMES.find(([rx]) => rx.test(n))?.[1]
    const inPlace = lead.slice(1).some((w) => /^-[A-Za-z]*i/.test(w.value) || w.value.startsWith('--in-place'))
    if (AWKS.has(n)) { if (awkRunsNames(lead)) return true; continue }
    if (/^g?sed$/.test(n) && !inPlace) { if (sedRunsNames(lead)) return true; continue }
    if (lang && !inPlace) { if (interpRunsNames(lead, lang, false)) return true; continue }
    // a writer acts on a name when a word of it is expanded (`rm "$f"`) or a pipe inside the loop hands it the name
    // (`echo "$l" | tee -a x`); `git push origin br` after a `read S` writes no name it was handed
    if (xargsCmdWrites(lead) && (st.inName || (piped && k === 0) || lead.some((w) => /[$`]/.test(w.value)))) return true
  }
  return false
}
const baseName = (w) => (w?.value ?? '').slice((w?.value ?? '').lastIndexOf('/') + 1)
const PARALLEL_VALUE_SHORT = 'jSNnLlEdIJPCsUW' // short options that take a value (the rest of the word, or the next word)
const PARALLEL_OPTIONAL_SHORT = 'l' // ... and the one whose value is optional: it never swallows a word that starts with `-`
const PARALLEL_VALUE_LONG = ['--jobs', '--joblog', '--colsep', '--sshlogin', '--sshloginfile', '--slf', '--delimiter', '--results',
  '--replace', '--max-args', '--max-replace-args', '--max-lines', '--max-chars', '--eof', '--arg-file-sep', '--arg-sep', '--timeout',
  '--retries', '--load', '--memfree', '--delay', '--sshdelay', '--workdir', '--wd', '--tagstring', '--extensions', '--extensionreplace',
  '--halt', '--halt-on-error', '--trc', '--return', '--transfer-file', '--tf', '--basefile', '--bf', '--header', '--rpl', '--parset',
  '--env', '--tmpdir', '--block', '--nice', '--max-procs']
const PARALLEL_OPTIONAL_LONG = ['--replace', '--eof', '--max-lines']
// flags that are the start of a value option (`--tag` of `--tagstring`) or look like one: they take no value
const PARALLEL_FLAG_LONG = new Set(['--tag', '--resume', '--resume-failed', '--plus', '--cleanup', '--shebang-wrap', '--verbose',
  '--keep-order', '--null', '--dry-run', '--quote', '--bar', '--progress', '--eta'])
function parallelParse(w) {
  let fileArg = false
  let template = false
  let inOpts = true
  let cmdAt = -1
  const chdirs = []
  // an option that takes a value swallows the next word; one that looks like a file input is still read as one (fail closed)
  const takeValue = (i, optional, dir) => {
    const nx = w[i + 1]?.value
    if (nx === undefined || (optional && nx.startsWith('-'))) return i
    if (/^-[0-9A-Za-z]*a|^--arg-file/.test(nx)) fileArg = true
    if (dir) chdirs.push(nx)
    return i + 1
  }
  for (let i = 1; i < w.length; i++) {
    const v = w[i].value
    if (/^::::\+?$/.test(v)) fileArg = true
    if (v.includes('{') || v.includes('XARGSREPL')) template = true
    if (!inOpts) continue
    if (v === '--') { inOpts = false; cmdAt = i + 1; continue }
    if (v.startsWith('--')) {
      const long = v.split('=')[0]
      if (long === '--arg-file' || (long.length >= 5 && '--arg-file'.startsWith(long))) fileArg = true
      if (long.length >= 4 && '--replace'.startsWith(long)) template = true
      if (PARALLEL_FLAG_LONG.has(long)) continue
      // an option in neither table: fail closed, it takes a value (a following `-a FILE` is still read as a file input)
      const opt = PARALLEL_VALUE_LONG.find((f) => f === long || (long.length >= 5 && f.startsWith(long))) || long
      const dir = opt === '--workdir' || opt === '--wd'
      if (v.includes('=')) { if (dir) chdirs.push(v.slice(v.indexOf('=') + 1)); continue }
      i = takeValue(i, PARALLEL_OPTIONAL_LONG.includes(opt), dir)
      continue
    }
    if (v.startsWith('-') && v !== '-') {
      for (let k = 1; k < v.length; k++) {
        const ch = v[k]
        if (ch === 'i' || ch === 'I') template = true
        if (ch === 'a') fileArg = true
        if (ch === 'a' || PARALLEL_VALUE_SHORT.includes(ch)) {
          if (k === v.length - 1) i = ch === 'a' ? i + 1 : takeValue(i, PARALLEL_OPTIONAL_SHORT.includes(ch), false)
          break
        }
      }
      continue
    }
    inOpts = false
    cmdAt = v.startsWith(':::') ? -1 : i
  }
  // the command parallel runs may change its own directory (`parallel env -C DIR rm`), as `--workdir` does
  if (cmdAt >= 0 && cmdAt < w.length) chdirs.push(...unwrapRun(w.slice(cmdAt)).chdirs)
  return { kind: 'xargs', fileArg, template, chdirs }
}
// stdinNotPipe: the command's stdin is a heredoc or a file; then an interpreter with no code and no script is not taken as
// running the piped names as its program. rough: the words are a rough reading, split inside quotes too (`re.compile(
// '(?:node|deno)')` gives a bare `node`, `sed 's|a|b|'` a sed with a broken script): the sed and interpreter rules, which
// read the code word by word, are not applied to them.
function stdinConsumer(lead, n0, stdinNotPipe = false, rough = false) {
  let w = lead
  let n = n0 || baseName(lead[0])
  if (n === 'busybox' && lead.length > 1) { w = lead.slice(1); n = baseName(w[0]) }
  if (n === 'xargs' || n === 'gxargs') {
    const x = xargsParse(w)
    return x.readerCommand ? null : { kind: 'xargs', fileArg: x.fileArg, template: x.template, chdirs: x.chdirs }
  }
  // parallel: a file input (`-a FILE`, glued `-aFILE`, bundled `-ka FILE`, `:::: FILE`, `::::+ FILE`, `--arg-file` or an
  // abbreviation of it) and a template (-I / --replace / -i, or a `{...}` replacement string in the command). The options are
  // read the way parallel reads them: an option that takes a value (-j 50%, --joblog F, -I @) swallows the next word, so a
  // `-a FILE` after it still counts; a short option counts only before the command, where a `-a` is the command's own.
  if (n === 'parallel') return parallelParse(w)
  if (STDIN_SHELLS.has(n)) {
    let sFlag = false
    let stdinOperand = false
    const operands = []
    for (let i = 1; i < w.length; i++) {
      const v = w[i].value
      if (['-o', '+o', '-O', '+O', '--rcfile', '--init-file'].includes(v)) { i++; continue }
      if (v === '--') continue
      if (v === '-') { stdinOperand = true; continue }
      if (/^[-+]/.test(v)) {
        if (/^-[A-Za-z]*c/.test(v)) { // -c code: judged as shell code elsewhere, but one that runs an xargs reads the pipe too
          return w.slice(i + 1).some((x) => /(?:^|[\s;&|(])(?:g?xargs|parallel)(?:\s|$)/.test(x.value)) ? { kind: 'shell', fileArg: false } : null
        }
        if (/^-[A-Za-z]*s/.test(v)) sFlag = true
        continue
      }
      operands.push(v)
    }
    // no script operand, or -s / `-` / /dev/stdin: the shell reads its code from stdin
    if (sFlag || stdinOperand || !operands.length || operands.every((o) => /^\/dev\/(?:stdin|fd\/0)$/.test(o))) return { kind: 'shell', fileArg: false }
    return null // a script operand: the file is read by the gates that read scripts
  }
  if ((n === 'source' || n === '.') && w.length > 1 && /^\/dev\/(?:stdin|fd\/0)$/.test(w[1].value)) return { kind: 'shell', fileArg: false }
  if (AWKS.has(n)) return awkRunsNames(w)
  if (rough) return null
  if (/^g?sed$/.test(n)) return sedRunsNames(w)
  const lang = INTERP_NAMES.find(([rx]) => rx.test(n))?.[1]
  if (lang) return interpRunsNames(w, lang, true, stdinNotPipe)
  return null
}
// An awk whose program runs or writes with the lines it reads (`ls | awk '{system("rm -rf " $0)}'`) acts on the names like
// an xargs with a template: system(), a pipe to or from a command (print | "sh", "cmd" | getline), and a print redirected to a
// computed file (print > $0) build the command or the path from the name, and so do gawk's @load / @include and an
// indirect call (@f(...)). A program the gate cannot read (-f FILE, gawk -E / --exec / -i / --include / -l, or a program
// word the shell expands at run time: awk "$P") counts as one that does (fail closed). Any other program only prints. Operands that are no assignment are
// its input files: names the gate cannot see. -> a consumer of kind 'awk' (a template: a literal feed is no bound), or null
const AWKS = new Set(['awk', 'gawk', 'mawk', 'nawk'])
// a word the shell expands at run time: an unquoted `$` / substitution marker, or a `$` inside double quotes ("$P").
// A rough word (split inside the quotes) marks any `$` as dollar; for it only a `$` or backtick outside a single-quoted
// span counts, a span still open at the word's end included (`'$1=="x"{print` is the start of awk text, not an expansion).
const expands = (x) => !!x && (x.rough
  ? /[$`]/.test(String(x.raw ?? '').replace(/'[^']*(?:'|$)/g, ''))
  : x.dollar === true || x.dqDollar === true)
// A keyword starts after any character that cannot continue a name: awk reads `1system(` as the number 1 and a call of
// system, so a digit before it is no word boundary here (`\b` saw none). A name that only ends in it (mysystem) is no call.
const AWK_RUNS_RX = /@\s*(?:load|include|nsinclude)\b|@[A-Za-z_][\w:]*\s*\(|(?<![A-Za-z_])system\s*\(|(?<!\|)\|&?\s*getline\b|(?<![A-Za-z_])printf?\b[^;{}\n]*?(?:(?<![|])\|(?!\|)|(?:>>|>(?!>))(?!\s*"[^"\n]*"\s*(?:[;}\n]|$)))/
// -W OPT[,OPT...] (mawk, and gawk's POSIX spelling of its long options): mawk takes any prefix of an option name
// (-We is -W exec), so a part whose name is a prefix of exec / file / include / load / source reads code the gate cannot see
const W_CODE_OPTS = ['exec', 'file', 'include', 'load', 'source']
// the name is the leading letters of a part: a value glued on without `=` (-We/tmp/x) still names exec
const wOptReadsCode = (val) => val.split(',').some((p) => { const n = /^[A-Za-z-]*/.exec(p)[0]; return n !== '' && W_CODE_OPTS.some((k) => k.startsWith(n)) })
// A $'...' word's value is its raw text. Only the escapes that cannot spell a letter, a digit or an awk operator
// (\t \n \r \\ \' \") are decoded; any other escape (a hex, octal or unicode one) makes the word unreadable: null.
const awkWordValue = (x) => {
  if (!x) return ''
  if (!x.ansi) return x.value
  if (/\\(?![tnr\\'"])|\\$/.test(x.value.replace(/\\[tnr\\'"]/g, ''))) return null
  return x.value.replace(/\\([tnr\\'"])/g, (_, c) => ({ t: '\t', n: '\n', r: '\r' })[c] ?? c)
}
const opaque = (x) => expands(x) || (!!x && awkWordValue(x) === null)
// gawk's options (GNU getopt). A short group (-bf FILE) is read letter by letter: a letter with no argument goes on,
// one with an optional argument takes the rest of the group. A long option may be any unique prefix (--fil is --file).
const AWK_SHORT_NOARG = new Set([...'bcCghMnNOPrsStV'])
const AWK_SHORT_OPTARG = new Set([...'dDLop'])
const AWK_LONG_CODE = ['exec', 'file', 'include', 'load']
const AWK_LONG_ARG = ['assign', 'field-separator']
// The program's code with its string literals emptied, read three ways. A `"` inside a regex literal (`$0 ~ /"/`) pairs
// with the next quote when the regex is not seen, and the code between them disappears. So the strings are emptied once
// with no regex, and twice by a scanner that also empties regex literals: with gawk's bracket rule inside a regex (`/[/]/`,
// `[:alpha:]` included), and with the first unescaped `/` ending it. The rule checks every reading. Neither a string nor a
// regex goes past a newline (awk refuses one that does), so a `#` comment only reaches the end of its own line.
const AWK_REGEX_AFTER_WORD = new Set(['print', 'printf', 'return', 'case', 'do', 'else', 'exit'])
function awkCodeReadings(p) {
  const scan = (brackets) => {
    let out = ''
    let operand = false // the last token ends an operand: a `/` after it divides, anywhere else it starts a regex
    const parens = [] // per open `(`: true when it opens an if / while / for condition (a statement, not an operand, follows)
    let lastWord = ''
    for (let i = 0; i < p.length;) {
      const c = p[i]
      if (c === '"') {
        let j = i + 1
        while (j < p.length && p[j] !== '"' && p[j] !== '\n') j += p[j] === '\\' ? 2 : 1
        out += '""'; i = p[j] === '"' ? j + 1 : j; operand = true; lastWord = ''; continue
      }
      // a comment is the one place an unbalanced `)` can stand: it must not close an if / while / for condition
      if (c === '#') { while (i < p.length && p[i] !== '\n') i++; continue }
      if (c === '/' && !operand) {
        let j = i + 1
        let inBracket = false
        while (j < p.length && p[j] !== '\n' && (inBracket || p[j] !== '/')) {
          if (p[j] === '\\') { j += 2; continue }
          if (brackets && !inBracket && p[j] === '[') { inBracket = true; if (p[j + 1] === '^') j++; if (p[j + 1] === ']') j++ } else if (brackets && inBracket && p[j] === ']') inBracket = false
          else if (brackets && inBracket && p[j] === '[' && ':.='.includes(p[j + 1] ?? 'x')) { // [:alpha:] [.a.] [=a=]
            const end = p.indexOf(p[j + 1] + ']', j + 2)
            if (end >= 0 && !p.slice(j, end).includes('\n')) { j = end + 2; continue }
          }
          j++
        }
        out += '//'; i = p[j] === '/' ? j + 1 : j; operand = true; lastWord = ''; continue
      }
      const word = /^[A-Za-z_]\w*/.exec(p.slice(i))
      if (word) { out += word[0]; i += word[0].length; operand = !AWK_REGEX_AFTER_WORD.has(word[0]); lastWord = word[0]; continue }
      const num = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(p.slice(i))
      if (num) { out += num[0]; i += num[0].length; operand = true; lastWord = ''; continue }
      if (p.startsWith('++', i) || p.startsWith('--', i)) { out += p.slice(i, i + 2); i += 2; continue }
      out += c; i++
      if (/[ \t\r]/.test(c)) continue // a blank changes nothing: `if (` is still an if
      if (c === '(') parens.push(['if', 'while', 'for'].includes(lastWord))
      operand = c === ')' ? !parens.pop() : c === ']'
      lastWord = ''
    }
    return out
  }
  return [p.replace(/"(?:[^"\\\n]|\\.)*"/g, '""'), scan(true), scan(false)]
}
function awkRunsNames(w) {
  const programs = []
  let unreadable = false
  let programAt = -1
  let unknownLong = false // a long option this rule does not know, with no `=`: the next word may be its argument
  for (let i = 1; i < w.length; i++) {
    const v = awkWordValue(w[i])
    if (v === null) { unreadable = true; continue } // an option or the program: either way the gate cannot read it
    if (v === '--') { programAt = i + 1; break }
    if (v.startsWith('--')) {
      const eq = v.indexOf('=')
      const name = eq < 0 ? v.slice(2) : v.slice(2, eq)
      const is = (list) => list.some((k) => k.startsWith(name))
      unknownLong = false
      if (is(AWK_LONG_CODE)) { unreadable = true; if (eq < 0) i++; continue }
      if (is(['source'])) {
        if (eq >= 0) { if (opaque(w[i])) unreadable = true; programs.push(v.slice(eq + 1)); continue }
        const next = awkWordValue(w[i + 1])
        if (opaque(w[i + 1]) || next === null) unreadable = true
        programs.push(next ?? ''); i++; continue
      }
      if (is(AWK_LONG_ARG)) { if (eq < 0) i++; continue }
      unknownLong = eq < 0
      continue
    }
    if (v.startsWith('-') && v !== '-') {
      unknownLong = false
      for (let j = 1; j < v.length; j++) {
        const c = v[j]
        const rest = v.slice(j + 1)
        if (AWK_SHORT_NOARG.has(c)) continue
        if (AWK_SHORT_OPTARG.has(c)) break
        if ('fEil'.includes(c)) { unreadable = true; if (!rest) i++; break }
        if (c === 'e' || c === 'W' || c === 'F' || c === 'v') {
          const argWord = rest ? w[i] : w[i + 1]
          const arg = rest || awkWordValue(w[i + 1])
          if (!rest) i++
          if (c === 'e') { if (opaque(argWord) || arg === null) unreadable = true; programs.push(arg ?? '') }
          if (c === 'W' && (opaque(argWord) || arg === null || wOptReadsCode(arg))) unreadable = true
          break
        }
        unreadable = true // a letter this rule does not know: its argument may be the program (fail closed)
        break
      }
      continue
    }
    programAt = i
    break
  }
  // no -f / -e: the first operand is the program; the operands after it (no assignments) are input files
  let operandsFrom = programAt
  if (!unreadable && !programs.length && programAt >= 0 && programAt < w.length) {
    // after an unknown long option the program may be the word after (fail closed for both)
    if (opaque(w[programAt]) || (unknownLong && opaque(w[programAt + 1]))) unreadable = true
    operandsFrom = programAt + 1
  }
  // every operand is also read as a program: an option argument the rule did not see shifts the program one word on.
  // The string literals and regex literals are emptied first: a `|` or `>` inside one is text, not a pipe or a redirect
  if (programAt >= 0) for (const x of w.slice(programAt)) programs.push(awkWordValue(x) ?? '')
  if (!unreadable && !programs.some((p) => awkCodeReadings(p).some((t) => AWK_RUNS_RX.test(t)))) return null
  const fileArg = operandsFrom >= 0 && w.slice(operandsFrom).some((x) => !/^[A-Za-z_]\w*=/.test(x.value))
  return { kind: 'awk', fileArg, template: true }
}
// PIPEGAPSREST1211: a perl / ruby / python / node that acts on the names it reads, as an awk with system() does. Its code
// counts when it reads its input (perl / ruby -n / -p, or a read of stdin in the code) and does anything with a name but
// print it: remove, rename, write, open a computed path, run, evaluate. A code word the gate cannot read counts (fail
// closed). A script file, a module or program text on stdin is left to the rules that read scripts. -> { kind: 'interp' }, or null
const INTERP_ACTS_RX = {
  // the s///e flag evaluates the replacement (s/.*/$&/ee runs the name as code)
  perl: /\b(?:unlink|rename|rmdir|mkdir|symlink|link|chmod|chown|utime|truncate|system|exec|qx|open|sysopen|fork|kill|eval|do|require|syscall|rmtree|remove_tree|make_path|mkpath|copy|move)\b|`|[/|#!}]\w*e\w*\s*(?:[;})]|$)/,
  ruby: /\b(?:File|FileUtils|Dir|IO|Open3|Kernel|Process|Pathname|system|exec|spawn|fork|eval|instance_eval|class_eval|send|open|require|load|syscall)\b|`|%x/,
  python: /\bos\s*\.\s*(?!path\b|environ\b|getenv\b|getcwd\b|sep\b|linesep\b|stat\b|lstat\b|listdir\b|scandir\b|walk\b|cpu_count\b|getpid\b|name\b|devnull\b)\w|\bfrom\s+os\b|\bimport\s+os\s+as\b|\b(?:shutil|subprocess|pathlib|Path|importlib|pty|ctypes|__import__)\b|(?<![\w.])(?:exec|eval|compile|getattr|globals|locals|vars)\s*\(|\b(?:builtins|__builtins__)\b/, // re.compile( is a method; open() is read by pythonOpenActs
  node: /\b(?:rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync|rename|renameSync|writeFile|writeFileSync|appendFile|appendFileSync|mkdir|mkdirSync|symlink|symlinkSync|link|linkSync|copyFile|copyFileSync|cp|cpSync|chmod|chmodSync|chown|chownSync|truncate|truncateSync|utimes|utimesSync|open|openSync|createWriteStream|child_process|execSync|execFileSync|spawnSync|exec|execFile|spawn|fork|eval|Function|vm|process\s*\.\s*binding)\b|\bimport\s*\(|\brequire\s*\(\s*[^"'`\s)]/,
}
// A python open() that can change a file: a path that is no string literal (a literal path takes no name) opened with a mode
// that writes, appends, creates or updates, a mode the gate cannot read, or an opener. open(name) and open(name, 'rb')
// only read. A call whose arguments the reading cannot close counts (fail closed).
function pythonOpenActs(code) {
  const rx = /\bopen\s*\(/g
  for (let m; (m = rx.exec(code));) {
    const args = []
    let cur = ''
    let depth = 0
    let quote = null
    let closed = false
    for (let i = m.index + m[0].length; i < code.length; i++) {
      const c = code[i]
      if (quote) {
        cur += c
        if (c === '\\') { cur += code[++i] ?? ''; continue }
        if (c === quote) quote = null
        continue
      }
      if (c === '"' || c === "'") { quote = c; cur += c; continue }
      if ('([{'.includes(c)) depth++
      if (')]}'.includes(c)) {
        if (depth === 0) { closed = true; break }
        depth--
      }
      if (c === ',' && depth === 0) { args.push(cur.trim()); cur = ''; continue }
      cur += c
    }
    if (!closed) return true
    if (cur.trim()) args.push(cur.trim())
    if (/^[rbuf]*["']/i.test(args[0] ?? '')) continue
    const kw = (k) => args.find((a) => new RegExp(`^${k}\\s*=`).test(a))
    if (kw('opener')) return true
    const positional = args.filter((a) => !/^\w+\s*=/.test(a))
    const mode = positional.length > 1 ? positional[1] : kw('mode')?.replace(/^mode\s*=\s*/, '')
    if (mode !== undefined && !/^["'][rbtU]*["']$/.test(mode)) return true
  }
  return false
}
const INTERP_READS_RX = {
  perl: /<\s*(?:STDIN|ARGV|\$?\w*)?\s*>|\bSTDIN\b|\breadline\b|\bsysread\b/,
  ruby: /\b(?:gets|STDIN|ARGF|readlines|readline|each_line)\b|\$stdin|\$<|\$_\b/,
  python: /\bstdin\b|\binput\s*\(|\bfileinput\b|\bopen\s*\(\s*0\b|\bread\s*\(\s*0\b|\/dev\/stdin/,
  node: /\bprocess\s*\.\s*stdin\b|\breadFileSync\s*\(\s*(?:0\b|["'`]\/dev\/stdin)|\bfd\s*:\s*0\b|\breadline\b|\/dev\/stdin/,
}
const INTERP_NAMES = [[/^perl(?:5[\d.]*)?$/, 'perl'], [/^ruby[\d.]*$/, 'ruby'], [/^(?:python[\d.]*|pypy[\d.]*)$/, 'python'], [/^(?:node|nodejs)$/, 'node']]
// short options per language: a letter that takes the code, one that takes a value (the rest of the word or the next word),
// one whose value is only the rest of the word; any other letter takes nothing
const INTERP_OPTS = {
  perl: { code: 'eE', value: 'IMm', rest: 'xilFCdD0', loop: 'npaF' },
  ruby: { code: 'e', value: 'rICFEK', rest: 'x0WTi', loop: 'np' },
  python: { code: 'c', value: 'mWX', rest: '', loop: '' },
  node: { code: 'ep', value: 'r', rest: '', loop: '' },
}
// A code word with an expansion in it (`python3 -c "... m['id']==$i ..."`): an expansion inside a string literal of the code,
// or right after an operator, a comma or an opening bracket, is a value, read as one. Any other place (a statement, a callee,
// `os.$F(x)`, a value called or indexed: `$F(x)`, `$M.x`) makes the code unreadable (null). A word with no expansion is its text.
const INTERP_VALUE_BEFORE = new Set([...'=!<>+-*/%,[(:&|^~?'])
function interpCodeOf(x, v) {
  if (v === null || v === undefined) return null
  if (!expands(x)) return v
  let out = ''
  let quote = ''
  let last = 0
  for (const m of v.matchAll(SED_EXPANSION_RX)) {
    for (let k = last; k < m.index; k++) { // the quote state of the code text before this expansion
      const c = v[k]
      if (c === '\\') { k++; continue }
      if (quote ? c === quote : (c === '"' || c === "'")) quote = quote ? '' : c
    }
    const before = v.slice(0, m.index).trimEnd().slice(-1)
    const after = v.slice(m.index + m[0].length).trimStart()[0] ?? ''
    if (!quote && !(INTERP_VALUE_BEFORE.has(before) && !'(.['.includes(after || ';'))) return null
    out += v.slice(last, m.index) + (quote ? 'X' : '0')
    last = m.index + m[0].length
  }
  return out + v.slice(last)
}
// a heredoc operator (not a `<<<` here-string, whose text is data): the program on stdin is the heredoc, not the pipe
const HEREDOC_RX = /(?<!<)<<-?\s*(?:'[^']*'|"[^"]*"|[A-Za-z_]\w*)/
// stdin taken from a heredoc or from a file (`node < prog.js`, as `node prog.js`), not from the pipe; a `<(...)`,
// `<&` or `<>` is not a file read, and /dev/stdin is the pipe itself
const STDIN_FED_RX = new RegExp(HEREDOC_RX.source + /|(?:^|[\s;&|(])0?<(?![<(&>])(?!\s*['"]?\/(?:dev\/(?:stdin|fd\/0)|proc\/self\/fd\/0)\b)/.source)
// acts: the code reads its input and does more than print; in a read loop (needRead false) the names reach the code as
// arguments, so any act counts
function interpRunsNames(w, lang, needRead = true, heredoc = false) {
  const o = INTERP_OPTS[lang]
  const codes = []
  let unreadable = false
  let loop = false
  let operandsFrom = -1
  let check = false // node -c / --check: the script is only parsed
  let usesModule = false // python -m MOD: read as a script file is
  const takeCode = (word, value) => { const cv = interpCodeOf(word, value); if (cv === null) unreadable = true; codes.push(cv ?? '') }
  for (let i = 1; i < w.length; i++) {
    const x = w[i]
    const v = awkWordValue(x)
    if (v === null) { unreadable = true; continue }
    if (v === '-' || v === '--') { operandsFrom = i + 1; break }
    if (v.startsWith('--')) {
      const eq = v.indexOf('=')
      const name = eq < 0 ? v.slice(2) : v.slice(2, eq)
      if (lang === 'node' && ['eval', 'print'].includes(name)) {
        if (eq < 0) { i++; takeCode(w[i], awkWordValue(w[i])) } else takeCode(x, v.slice(eq + 1))
        continue
      }
      if (lang === 'node' && name === 'check') { check = true; continue }
      if (lang === 'node' && ['require', 'import', 'loader', 'experimental-loader'].includes(name) && eq < 0) i++
      continue // a long option with no value, or `--name=value`
    }
    if (v.startsWith('-')) {
      let module = false
      for (let j = 1; j < v.length; j++) {
        const c = v[j]
        const rest = v.slice(j + 1)
        if (o.loop.includes(c)) loop = true
        if (lang === 'node' && c === 'c') check = true
        // perl -l / -0 take only digits (-0 a hex after x): the letters after them are options again (-lne, -0777pe)
        if (lang === 'perl' && (c === 'l' || c === '0')) { j += /^(?:x[\da-fA-F]*|\d*)/.exec(rest)[0].length; continue }
        if (o.code.includes(c)) {
          if (rest) takeCode(x, rest); else { i++; takeCode(w[i], awkWordValue(w[i])) }
          break
        }
        if (o.value.includes(c)) { if (!rest) i++; module = lang === 'python' && c === 'm'; if (module) usesModule = true; break } // -M / -r / -I: a module or a path
        if (o.rest.includes(c)) break
      }
      // python -c CODE / -m MOD: the words after it are its argv; a module is judged as a script file is (below)
      if ((codes.length || module) && lang === 'python') { operandsFrom = i + 1; break }
      continue
    }
    operandsFrom = i
    break
  }
  if (check) return null
  // No code word: a script file or a module is read by the rules that read scripts, as a shell's script is. A program read
  // from stdin (no operand, or `-`) is the names themselves when a pipe feeds it, as with `ls | sh`; a heredoc program
  // (`python3 - <<'EOF'`, its marker still a word in the rough reading) is read by the script rules. A code word the gate
  // cannot read stays a consumer (fail closed).
  if (!codes.length) {
    if (unreadable) return { kind: 'interp', fileArg: false, template: true }
    const stdinProgram = !usesModule &&(operandsFrom < 0 || operandsFrom >= w.length || w[operandsFrom - 1]?.value === '-')
    if (stdinProgram && needRead && !heredoc && !w.some((x) => String(x.value).startsWith('<<'))) return { kind: 'interp', fileArg: false, template: true }
    return null
  }
  const files = operandsFrom >= 0 && operandsFrom < w.length && lang !== 'python' && lang !== 'node'
  const code = codes.join('\n')
  const reads = !needRead || loop || files || INTERP_READS_RX[lang].test(code)
  if (!unreadable && !(reads && (INTERP_ACTS_RX[lang].test(code) || (lang === 'python' && pythonOpenActs(code))))) return null
  return { kind: 'interp', fileArg: files, template: true }
}
// A sed whose script runs a command (the `e` command, the s///e flag) or writes a file (`w` / `W`, the s///w flag) with the
// lines it reads. A script the gate cannot read (-f FILE, a word built at run time) counts; --sandbox refuses all three.
// An expansion in a double-quoted script (`sed -n "${n},$((n+9))p"`) is marked \x01: it may stand in an address, or inside a
// regex or a replacement, but one where a command or an s flag is read, or a script of addresses only, counts (fail closed).
const SED_EXPANSION_RX = /\$(?:\(\([^)]*\)\)|\([^)]*\)|\{[^}]*\}|[A-Za-z_]\w*|[0-9@*#?$!-])|`[^`]*`/g
function sedScriptActs(s) {
  let pendingAddress = false // an expansion was read where an address or a command stands, and no command followed yet
  for (let i = 0; i < s.length;) {
    const c = s[i]
    if (c === '\x01') { pendingAddress = true; i++; continue }
    if (/[;\n}]/.test(c)) { if (pendingAddress) return true; i++; continue }
    if (/[\s{!,0-9$~+]/.test(c)) { i++; continue }
    pendingAddress = false
    if (c === '#') { while (i < s.length && s[i] !== '\n') i++; continue }
    if (c === '/' || c === '\\') { // a regex address, /re/ or \cREc
      const d = c === '/' ? '/' : s[i + 1]
      let j = i + (c === '/' ? 1 : 2)
      while (j < s.length && s[j] !== d && s[j] !== '\n') j += s[j] === '\\' ? 2 : 1
      i = j + 1
      while (s[i] === 'I' || s[i] === 'M') i++
      continue
    }
    if (c === 'e' || c === 'w' || c === 'W') return true
    if (c === 's' || c === 'y') {
      const d = s[i + 1]
      if (d === undefined || d === '\n' || d === '\\') return true // a delimiter the rule does not follow: fail closed
      let j = i + 2
      for (let k = 0; k < 2; k++) { while (j < s.length && s[j] !== d) j += s[j] === '\\' ? 2 : 1; j++ }
      if (c === 's') {
        // the flags run to a `;`, a newline, a `}` or a `#` (a comment). A flag sed does not know (`s#a#b # note#` has
        // ` note` as flags) makes sed refuse the whole script before it reads a line: that s runs and writes nothing
        const fl = /^[^;\n}#]*/.exec(s.slice(j))[0]
        if (/\x01/.test(fl) || /^[\s0-9gpPiImMe]*(?:e|[wW])/.test(fl)) return true
        j += fl.length
      }
      i = j
      continue
    }
    if ('aic'.includes(c)) { while (i < s.length && s[i] !== '\n') i += s[i] === '\\' ? 2 : 1; continue } // its text
    if ('btT:rRvqQlLF'.includes(c)) { i++; while (i < s.length && !/[\n;}]/.test(s[i])) i++; continue } // a label, a file, a number
    i++
  }
  return pendingAddress && !s.endsWith('\x02')
}
// A rough word cut inside its double quotes (the rough reading splits `"${n},$((n+9))p"` at the arithmetic) ends in \x02:
// what followed the cut is not seen, so an address with no command yet there is no finding; a command it does show still is.
const sedScriptOf = (x, v) => {
  if (v === null || v === undefined) return null
  if (!expands(x)) return v
  const cut = !!x.rough && /^"(?:[^"\\]|\\.)*$/.test(String(x.raw ?? ''))
  return v.replace(SED_EXPANSION_RX, '\x01') + (cut ? '\x02' : '')
}
function sedRunsNames(w) {
  const scripts = []
  let unreadable = false
  let sandbox = false
  let operandsFrom = -1
  for (let i = 1; i < w.length; i++) {
    const x = w[i]
    const v = awkWordValue(x)
    if (v === null) { unreadable = true; continue }
    if (v === '--') { operandsFrom = i + 1; break }
    if (v.startsWith('--')) {
      const eq = v.indexOf('=')
      const name = eq < 0 ? v.slice(2) : v.slice(2, eq)
      if (name === 'sandbox') sandbox = true
      if ('expression'.startsWith(name) && name.length > 1) {
        const sx = eq < 0 ? w[++i] : x
        const sv = sedScriptOf(sx, eq < 0 ? awkWordValue(sx) : v.slice(eq + 1))
        if (sv === null) unreadable = true
        scripts.push(sv ?? '')
      } else if ('file'.startsWith(name) && name.length > 1) { unreadable = true; if (eq < 0) i++ } else if ('line-length'.startsWith(name) && name.length > 1 && eq < 0) i++
      continue
    }
    if (v.startsWith('-') && v !== '-') {
      for (let j = 1; j < v.length; j++) {
        const c = v[j]
        const rest = v.slice(j + 1)
        if (c === 'e' || c === 'f') {
          const sx = rest ? x : w[i + 1]
          const sv = sedScriptOf(sx, rest || awkWordValue(w[i + 1]))
          if (!rest) i++
          if (c === 'f' || sv === null) unreadable = true
          else scripts.push(sv)
          break
        }
        if (c === 'l') { if (!rest) i++; break }
        if (c === 'i') break // -i[SUFFIX]
      }
      continue
    }
    if (!scripts.length && !unreadable) { scripts.push(sedScriptOf(x, v)); operandsFrom = i + 1 } else operandsFrom = operandsFrom < 0 ? i : operandsFrom
    break
  }
  if (sandbox || (!unreadable && !scripts.some(sedScriptActs))) return null
  return { kind: 'interp', fileArg: operandsFrom >= 0 && operandsFrom < w.length, template: true }
}
// when the words cannot be split (a brace in `xargs -I{} rm {}`), read the first word of the text
function looseConsumer(body) {
  const m = /^(?:\w+=\S*\s+)*(\S+)/.exec(body.trim())
  if (!m) return null
  const n = m[1].slice(m[1].lastIndexOf('/') + 1)
  if (n === 'xargs' || n === 'gxargs' || n === 'parallel') {
    // the words could not be split because of a `{}`: for xargs that is a template too
    return { kind: 'xargs', fileArg: /\s(?:-[0-9A-Za-z]*a|--ar|::::)/.test(body), template: /\{\}|\s-[0-9A-Za-z]*[IJi]|\s--replace/.test(body) }
  }
  if (STDIN_SHELLS.has(n) && !/\s-[A-Za-z]*c\b/.test(body)) return { kind: 'shell', fileArg: false }
  return null
}
// text a run-time expansion builds: `$`, a backtick, and the marker the segmenter leaves for a plain $(cmd)
const OPAQUE_RX = /[$`\u0000]/
// a segment that only prints literal text: `printf '%s\n'` or `echo` with plain words (no expansion, no escape, no option,
// no wrapper): its output is its words, each on a line, and nothing is built from parts
function literalPrinter(sg) {
  const gm = groupMarks(sg.own)
  if (gm.opens || gm.closes || OPAQUE_RX.test(sg.own)) return false
  const w = shellWords(gm.body)
  if (!w || !w.length || w.redirects?.length) return false
  const n = w[0].value
  const plain = (x) => /^[\w.@:+=,%/-]+$/.test(x.value) && !x.value.startsWith('-')
  if (n === 'echo') return w.slice(1).every((x) => plain(x) && !x.value.includes('\\'))
  if (n === 'printf') return w[1]?.value === '%s\\n' && w.slice(2).every(plain)
  return false
}

// The fast path below takes no early `return false` for a command with a pipe, an input redirection, or a name spelled like
// xargs (a quote, a backslash in the name hides it from a plain text test), or an awk (its input files are names too): the segments judge those.
const STDIN_PIPE_RX = /[|<]|x['"\\]*a['"\\]*r['"\\]*g['"\\]*s|p['"\\]*a['"\\]*r['"\\]*a['"\\]*l['"\\]*l['"\\]*e['"\\]*l|a['"\\]*w['"\\]*k/

export function installFileDeny(command, opts = {}) {
  scriptDetail = null
  const cmd = withoutReaderExecs(String(command ?? ''), opts.root)
  // The fast path below is judged with the STRICT re-shell reading (reShell true: no literal reading, the wider dotglob
  // test), whose hits include the literal reading's; the real reading (for python a python start, py-inline-data.py)
  // is computed only past it. (Only the segment reading below and the dotglob test read it.)
  const ctx0 = strictCtx(cmd, opts)
  const insideDir = (cwd) => !!cwd && installTargets(ctx0.root, ctx0.subAgent, ctx0.projectDir, ctx0.configDir).list.some((t) => t.dir
    && (t.pattern ? ['exact', 'under'].includes(patternRel(pathKey(cwd), t)) : underKey(pathKey(cwd), t.key)))
  const ctx = { ...ctx0, cwdInsideDir: insideDir(ctx0.cwd), starShort: namesStarShort(cmd) }
  // fast path: nothing in any spelling of the whole command reaches a target,
  // and no program in it writes into the cwd on its own
  // (a .claude source, or a dot-glob that may be one, goes on to the segments: claudeDirCopyIn)
  // INSTRWRITEEXEC1105: a printf/echo escape glued to a name (`scripts/hooks\\n`, `\\x2f`) hides it from the raw text, so
  // a command with a backslash is also read with its escapes decoded
  const decoded = cmd.includes('\\') ? decodePrintEscapes(cmd) : ''
  // DBGATEEXPR1212 D1: $PWD is read as the segment's directory only when nothing in the command names PWD otherwise
  ctx.pwdFree = pwdOnlyRead(cmd) && (!decoded || pwdOnlyRead(decoded)) && pwdOuterOnly(cmd) && (!decoded || pwdOuterOnly(decoded))
  // DBGATEEXPR1212 B1: a tmux -t value is read as no path only when nothing in the command gives tmux another meaning
  ctx.tmuxPlain = !TMUX_REDEF_RX.test(cmd) && !(decoded && TMUX_REDEF_RX.test(decoded))
  // WRITEGATERELPATH1115: the fast path reads every word from the caller's cwd. After a change of directory a relative
  // word lands elsewhere, so a command that changes directory always goes on to the segments, which follow the cwd.
  // DBGATEOPERAND1226 (Revizor k867, Marveen 20205): a `${X-word}` / `${X:=word}` / `${X+word}` expansion gives its word as
  // the value when X is unset (or set); classifyWord reads a word so, and the text search reads the command so too
  // (closedReadings, k868b), else `D=${X-st}ore/<protected>; python3 s.py "$D"` names nothing in its raw text and leaves here
  ctx.literals = leadAssignments(cmd)
  // INHERITEDENV1227: the whole command for the inherited reading (whether the command sets the name)
  ctx.cmdText = cmd
  // CDPATHCD1227 (Revizor k868d N, Marveen 20251): with a CDPATH (set or named in the command, or inherited) a relative
  // `cd name` may land in any of its directories: the directory after it is not known
  ctx.cdpath = /(?:^|[^\w$])CDPATH(?!\w)/.test(cmd) || !!(ctx.env ?? process.env).CDPATH
  // Revizor k876 E1 (Marveen 20392, 20394): a command that writes shell state anywhere (before its first cd too: `: ${HOME::=x};
  // cd ~/y`, `print -v 'options[cdablevars]' on; cd D`) or switches an option (setopt, unsetopt, shopt, emulate, a set
  // outside the safe list) may change what a relative or `~` cd reaches: such a cd target is not known, as with a CDPATH
  ctx.shellState = cmdWritesShellState(withoutHeredocBodies(cmd))
  ctx.nameref = NAMEREF_RX.test(withoutHeredocBodies(cmd))
  const closedHit = (text) => closedReadings(withoutQuotedBodies(text)).some((r) => hitsIn(r, ctx).length)
  if (!DIR_CHANGE_RX.test(cmd) && !ZSH_QUAL_CODE_RX.test(blankQuoted(cmd)) && !hitsIn(cmd, ctx).length && !(decoded && hitsIn(decoded, ctx).length) && !closedHit(cmd) && !IMPLICIT_WRITER_RX.test(cmd) && !GIT_WORD_RX.test(cmd) && !CLAUDE_DIR_WORD_RX.test(cmd) && !COPIER_WORD_RX.test(cmd) && !STDIN_PIPE_RX.test(cmd)) return false
  // WORKERCFGDIR1104: read over the WHOLE command, a pipe carries a quoted glob to the next segment (`printf '*' | xargs rm`)
  // GATESCRIPTARG1111: a python/node script-file run is no re-shelling program for its quoted arguments (reShellText)
  ctx.reShell = reShellsText(reShellText(cmd, ctx.root))
  ctx.dotglob = namesDotglob(cmd, ctx.reShell)
  // the git environment that redirects a remote or points git at another repo or work tree, anywhere in a git command
  if (GIT_WORD_RX.test(cmd) && GIT_ENV_RX.test(cmd)) return 'git'
  // the cwd is the install root, a directory on the way to a protected path, or
  // inside a protected directory: an implicit writer there reaches it
  const { list, rootKey } = installTargets(ctx.root, ctx.subAgent, ctx.projectDir, ctx.configDir)
  const cwdReaches = (cwd) => {
    if (!cwd) return false
    const key = pathKey(cwd)
    // CPDESTDIR1104: a pattern entry too (a directory on the way to another agent's .mcp.json, or inside a pattern dir)
    return (underKey(key, rootKey) || belowHome(key)) && list.some((t) => {
      if (!t.pattern) return underKey(t.key, key) || (t.dir && underKey(key, t.key))
      const r = patternRel(key, t)
      return r === 'ancestor' || (t.dir && (r === 'exact' || r === 'under'))
    })
  }
  // UNKCWDEXTRACT1121 (review round 3, Dani 1): the CLASS rule (a re-shelling program whose text holds an extract word) does not count the
  // caller's own agent directory as a protected place: the agent writes there anyway (its HANDOFF.md), and a heredoc or a sed text that
  // only NAMES `patch` or `tar` is no extract. An unknown directory, the install root, scripts/ and another agent's directory still
  // count. A target-less extract in the own directory is judged by the rules below as before.
  const ownDirKey = ctx.subAgent ? callerAgentDirKey(ctx.root, ctx.projectDir) : null
  const classProtected = (cwd) => cwdReaches(cwd) && !(ownDirKey && sameKey(pathKey(resolve(cwd)), ownDirKey))
  // CPDESTDIR1104 (Dani 69118, Samu 69122): where a copy, move, link or install LANDS is judged always, not only after
  // a protected word was found. A destination that is a directory names no file, so `cp x/.mcp.json ../other/` found
  // nothing and passed. Each source's landing (destination + its basename) and the destination itself go through
  // classifyWord; a directory source copied recursively, or a content copy (`src/`, `src/.`, ditto), counts as
  // landing ON its target directory, which is judged like a cwd: denied when a protected path is inside or below it.
  // An extracting program's target directory (tar -C, unzip -d, cpio -D, patch -d, 7z -o) is judged the same way.
  // GATECPANCESTOR1224: a word that is an expansion with a value of its own is read as that value too.
  const landingDenied = (words, name) => {
    const given = words.map((w) => ({ ...w, value: resolveOperands(w.value, '') }))
    if (COPIERS.has(name) && given.some((w, i) => w.value !== words[i].value) && landingDenied(given, name)) return true
    const vals = words.slice(1).map((w) => w.value)
    const absOf = (v) => (v.startsWith('/') || v === '~' || v.startsWith('~/') ? resolve(expandHome(v === '~' ? '~/' : v)) : resolve(ctx.cwd ?? process.cwd(), v))
    if (EXTRACT_DIR_FLAGS[name] || PY_NAME_RX.test(name)) {
      const dir = PY_NAME_RX.test(name) ? (pyArchiveExtract(['python', ...vals]) || null) : extractTargetDir(vals, name)
      // UNKCWDEXTRACT1121: a relative target after an unknown directory change is relative to that unknown directory
      if (dir != null && ctx.cwdLost && !(dir.startsWith('/') || dir === '~' || dir.startsWith('~/'))) return true
      // review round 2 R4: a ~user or a brace target is no directory this gate can resolve (the base read it relative to the cwd)
      if (dir != null && (/^~[^/]/.test(dir) || dir.includes('{'))) return true
      return dir != null && cwdReaches(absOf(dir))
    }
    if (!COPIERS.has(name)) return false
    let target = null
    let opts = true
    let recursive = name === 'mv' || name === 'rsync' || name === 'ditto'
    const operands = []
    for (let i = 0; i < vals.length; i++) {
      const v = vals[i]
      if (opts && v === '--') { opts = false; continue }
      if (opts && v.startsWith('--') && v.length > 2) {
        if (v.startsWith('--target-directory=')) target = v.slice('--target-directory='.length)
        else if (v === '--target-directory') target = vals[++i] ?? null
        else if (v === '--recursive' || v === '--archive') recursive = true
        continue
      }
      if (opts && v.startsWith('-') && v.length > 1) {
        if (name !== 'rsync' && /^-[A-Za-z]*t$/.test(v)) target = vals[++i] ?? null // rsync -t keeps times
        else if (name !== 'rsync' && /^-[A-Za-z]*t./.test(v)) target = v.slice(v.indexOf('t') + 1)
        if (/^-[A-Za-z]*[rRa]/.test(v)) recursive = true
        continue
      }
      operands.push(v)
    }
    let dest
    let srcs
    if (target != null) { dest = target; srcs = operands }
    else if (operands.length >= 2) { dest = operands[operands.length - 1]; srcs = operands.slice(0, -1) }
    else if (operands.length === 1 && name === 'ln') { dest = '.'; srcs = operands }
    else return false
    if (['exact', 'under', 'unresolved'].includes(classifyWord(dest, ctx))) return true
    // DBGATECLOSEDWRITE1226: a destination with an expansion was read above as it is written and, as its operand's word,
    // by the `given` pass; the landings below join it to the cwd as if it were literal (`<cwd>/${n:-x}/name`), and the
    // closed rule would read that made-up head
    if (EXPANSION_AT_RX.test(dest) || dest.includes('${')) {
      const off = ctx.closedOff
      ctx.closedOff = true
      try { return landingRest(dest, srcs, recursive, name) } finally { ctx.closedOff = off }
    }
    return landingRest(dest, srcs, recursive, name)
  }
  const landingRest = (dest, srcs, recursive, name) => {
    const absOf = (v) => (v.startsWith('/') || v === '~' || v.startsWith('~/') ? resolve(expandHome(v === '~' ? '~/' : v)) : resolve(ctx.cwd ?? process.cwd(), v))
    const destAbs = absOf(dest)
    let destIsDir = false
    try { destIsDir = statSync(destAbs).isDirectory() } catch { /* a new name: the copy takes it */ }
    for (const src of srcs) {
      const content = name === 'ditto' || /\/\.?$/.test(src) || src === '.'
      const base = basename(src.replace(/\/+\.?$/, ''))
      const land = content ? destAbs : destIsDir || /\/$/.test(dest) || srcs.length > 1 ? join(destAbs, base) : destAbs
      if (land !== destAbs && ['exact', 'under', 'unresolved'].includes(classifyWord(land, ctx))) return true
      let srcIsDir = content
      if (!srcIsDir && recursive && name !== 'ln') {
        try { srcIsDir = statSync(absOf(src)).isDirectory() } catch { srcIsDir = GLOB_CHAR_RX.test(src) || /\$/.test(src) }
      }
      if (srcIsDir && cwdReaches(land)) return true
    }
    return false
  }
  // UNKCWDEXTRACT1121 (review round 1 N2, N3): the extract rule (a target-less extract into a cwd that is unknown or
  // reaches a protected path; an extract target relative to an unknown cwd, or one that reaches a protected path) on
  // what a command RUNS, at the directory it runs in:
  //   - a wrapper (env, sudo, nice, timeout, ...: unwrapRun) is taken off, and its directory changes (env -C/--chdir,
  //     sudo -D/--chdir), followed in order, are where the command runs: it is judged at each (the stricter); an
  //     expansion, or a relative one from an unknown cwd, is an unknown directory;
  //   - a shell's code (its -c word, or the text piped or heredoc'd into it) is read roughly with its cd followed, every
  //     command at every directory the reading has passed (the stricter, as ancestorOnlyHolds); a shell in that code
  //     once more (two levels).
  const extractAt = (cwd, lost, fn) => {
    const saved = [ctx.cwd, ctx.altCwd, ctx.cwdLost, ctx.cwdInsideDir]
    ctx.cwd = cwd
    ctx.altCwd = null
    ctx.cwdLost = lost
    ctx.cwdInsideDir = insideDir(cwd)
    try { return fn() } finally { [ctx.cwd, ctx.altCwd, ctx.cwdLost, ctx.cwdInsideDir] = saved }
  }
  const extractDenied = (words, stdinCode = '', depth = 0, text = null) => {
    const { rest, chdirs, splits } = unwrapRun(words)
    if (!rest.length && !splits.length) return false
    const n = rest.length ? commandName(rest) : ''
    // review round 2 R2 (fail closed, a class): where the cwd is unknown or reaches a protected path, a program that runs text as commands
    // with an extract word in its text is denied, whatever reading of that text below would or would not follow it
    const ujraShell = reshells(rest, splits)
    const szoveg = text ?? words.map((w) => w.value).join(' ')
    const here = () => {
      if (ujraShell && (ctx.cwdLost || classProtected(ctx.cwd)) && writerWordIn(szoveg)) return true
      // R1: env -S / --split-string: each split string is a command line, read as one
      for (const sp of splits) if (depth >= 2 ? writerWordIn(sp) : roughExtracts(sp, depth + 1)) return true
      if (!rest.length) return false
      if (writesIntoCwd(rest, n) && (ctx.cwdLost || cwdReaches(ctx.cwd))) return true
      if (EXTRACT_DIR_FLAGS[n] && landingDenied(rest, n)) return true
      // the depth limit: a code text read no deeper is denied when it holds an extract word (fail closed)
      const tovabb = (code) => !!code && (depth >= 2 ? writerWordIn(code) : roughExtracts(code, depth + 1))
      const sn = rest.length ? (commandName(rest) || rest[0].value.slice(rest[0].value.lastIndexOf('/') + 1)) : ''
      if (!SHELLS_ALL.has(sn)) return false
      // R2: the -c code is the word after -c; a rough reading (depth > 0) splits the code into words, so all of them from there on are the code
      const ci = rest.findIndex((w, i) => i > 0 && /^-[A-Za-z]*c[A-Za-z]*$/.test(w.value))
      let code = ''
      if (ci > 0) {
        const k = ci + 1 < rest.length ? ci + 1 : -1
        code = k < 0 ? '' : depth > 0 ? rest.slice(k).map((w) => w.value).join(' ') : rest[k].value
      } else {
        // the stdin is the code: no script word, or -s (its positional words are arguments), or a script word that is the stdin
        const lead = rest.slice(1)
        const elso = lead.find((w) => !w.value.startsWith('-'))
        if (!elso || lead.some((w) => /^-[A-Za-z]*s[A-Za-z]*$/.test(w.value)) || STDIN_SCRIPTS.has(elso.value)) code = stdinCode
      }
      return tovabb(code)
    }
    // the directory changes in order (`env -C a sudo -D b`: b from a); the command runs in the LAST one (N5, review round 2): the
    // intermediate ones are only the base of a relative later one. An expansion, a brace, ~user or a relative one from an unknown cwd: unknown
    const at = () => {
      if (!chdirs.length) return here()
      let cur = ctx.cwdLost ? null : ctx.cwd ?? null
      for (const d of chdirs) {
        if (!d || /[$`*?[{]/.test(d) || /^~[^/]/.test(d)) cur = null
        else if (d.startsWith('/') || d === '~' || d.startsWith('~/')) cur = resolve(expandHome(d === '~' ? '~/' : d))
        else cur = cur ? resolve(cur, d) : null
      }
      return extractAt(cur, !cur, here)
    }
    return !!(at() || (ctx.altCwd && extractAt(ctx.altCwd, false, at)))
  }
  const roughExtracts = (text, depth = 0) => {
    const c = { ...ctx }
    const cwds = [[ctx.cwd ?? null, !!ctx.cwdLost], ...(ctx.altCwd ? [[ctx.altCwd, false]] : [])]
    for (const words of roughCommands(text)) {
      if (cwds.some(([cwd, lost]) => extractAt(cwd, lost, () => extractDenied(words, '', depth)))) return true
      if (!['cd', 'pushd', 'popd'].includes(words[0].value)) continue
      cwdAfterSegment(words.map((w) => w.value).join(' '), c)
      const next = [c.cwd ?? null, !c.cwd]
      if (!cwds.some(([cwd, lost]) => cwd === next[0] && lost === next[1])) cwds.push(next)
    }
    return false
  }
  // A flat $(...) naming a protected path is kept as written (not replaced by an
  // opaque marker), so its segment fails to parse below and is denied.
  // 47eeb016: ...unless the outer command is a reader and everything inside the substitution is a plain reader too
  // (`grep -n x $(ls <root>/scripts/hooks/*.mjs)`): nothing there can write, so the substitution is blanked as usual.
  // Anything else (a redirect write, a directory changer, an interpreter, a non-reader outer such as curl -d) stays kept.
  let outerReadersOnly
  const outerIsReader = () => {
    if (outerReadersOnly !== undefined) return outerReadersOnly
    let flat = cmd
    for (let i = 0; i < 8; i++) flat = flat.replace(/[$<]\(([^()]*)\)/g, ' X ')
    outerReadersOnly = !/[$<>`()]/.test(flat.replace(REDIRECT_NOISE_RX, '')) && splitSegments(flat).filter(Boolean).every((sg) => {
      const w = shellWords(sg)
      if (!w || !w.length) return false
      const n = commandName(w)
      return READERS.has(n) || isReadOnlyFsCommand(w, n)
    })
    return outerReadersOnly
  }
  const innerReadOnly = (inner) => {
    if (/>/.test(inner.replace(REDIRECT_NOISE_RX, ''))) return false
    const cmds = roughCommands(inner)
    return cmds.length > 0 && cmds.every((w) => {
      const n = commandName(w)
      // DIR_CHANGERS decides only for `find` here: a find with no action counts as read-only below, but it walks a
      // directory, so it stays kept as written (conservative). The other directory changers are never readers.
      if (DIR_CHANGERS.has(n) || INTERPRETERS.has(n) || writesIntoCwd(w, n)) return false
      return READERS.has(n) || isReadOnlyFsCommand(w, n)
    })
  }
  // 47eeb016: a flat process substitution `<(cat <path>)` is blanked under the same two conditions (shellWords cannot
  // read it, so it would deny the whole segment); with a writer inside or a non-reader outer it stays.
  const cmdForSegs = cmd.replace(/<\(([^()]*)\)/g, (full, inner) =>
    hitsIn(inner, ctx).length > 0 && outerIsReader() && innerReadOnly(inner) ? ' X ' : full)
  const segs = shellSegments(cmdForSegs, { surface: 'security', projectRoot: ctx.root,
    // DBGATEEXPR1212 B1: the keep decision reads the substitution without the tmux -t exception. The shared reader also
    // offers a single-quoted `'$(...)'` here; dropped, it would take a script's literal argument with it. A kept live
    // substitution is still read with the exception where the segment's own hitsIn finds it (liveSubstitutions).
    keepSubst: (inner) => hitsIn(inner, { ...ctx, tmuxPlain: false }).length > 0 && !(outerIsReader() && innerReadOnly(inner)) })
  // A git write or an implicit cwd writer inside a live command substitution: the segments below see only a marker
  // in its place.
  for (const inner of liveSubstitutions(cmd)) {
    for (const words of roughCommands(inner)) {
      const git = gitWords(words)
      if (git && gitDecision(git, ctx) === 'deny') return 'git'
      if (writesIntoCwd(words, commandName(words)) && cwdReaches(ctx.cwd)) return true
    }
    if (roughExtracts(inner)) return true // UNKCWDEXTRACT1121 (review N3): its cd followed
  }
  // An unresolved quoting whose only mention is a directory on the way to a protected path, the install root itself
  // most often (`cd <root>; ... "$(cd $d; git remote get-url origin)"`, Marveen 57083). Holds when the rest, read
  // roughly with its cd followed, names no protected path from the cwd each command runs in, and no substitution's own
  // text names one (ancestor too) from any of those cwds. A cd that cannot be followed outside a substitution: no.
  // The git rule and the implicit writer rule run from the followed cwd too, every command of a substitution from each
  // of those cwds (Dani 57368: measured from the caller's cwd, `cd <root>; tar -xf ...; echo "$(date $y)"` passed).
  const writes = (words, cw) => {
    const git = gitWords(words)
    return (git && gitDecision(git, cw) === 'deny') || (writesIntoCwd(words, commandName(words)) && cwdReaches(cw.cwd))
  }
  const ancestorOnlyHolds = (text) => {
    const subs = liveSubstitutions(text)
    let outer = text
    for (const s of subs) outer = outer.split('$(' + s + ')').join(' ').split('`' + s + '`').join(' ')
    const c = { ...ctx }
    const cwds = [c.cwd]
    const named = [] // the names that hold such a directory: a substitution may read it, not change it (`D=<dir>; cat "$(rm -rf $D)"`)
    // Every command is measured from EVERY cwd the reading has passed, the caller's included: the rough reading follows
    // each cd unconditionally (one in a subshell, or after || / &&, may not run, Dani 57400), so a cd followed wrongly
    // can only make it stricter.
    for (const words of roughCommands(outer)) {
      c.cwdInsideDir = insideDir(c.cwd)
      const line = words.map((w) => w.value).join(' ')
      for (const cwd of cwds) {
        const at = { ...ctx, cwd, cwdInsideDir: insideDir(cwd) }
        const hits = hitsIn(line, at)
        if (hits.some((h) => h.kind !== 'ancestor') || writes(words, at)) return false
        if (hits.length) for (const n of words[0].value === 'for' ? [words[1]?.value] : words.map((w) => ASSIGN_RX.exec(w.value)?.[1])) if (n) named.push(n)
      }
      if (!['cd', 'pushd', 'popd'].includes(words[0].value)) continue
      cwdAfterSegment(line, c)
      if (!c.cwd) return false
      if (!cwds.includes(c.cwd)) cwds.push(c.cwd)
    }
    const usesNamed = (t) => named.some((n) => new RegExp(`\\$\\{?${n}(?!\\w)`).test(t))
    if (subs.some((s) => {
      let inNamed = false
      return roughCommands(s).some((all) => {
        const w = peelWrappers(all) ?? all
        const n = commandName(w)
        const uses = usesNamed(w.map((v) => v.value).join(' '))
        if (uses && (n === 'cd' || n === 'pushd')) inNamed = true
        return (uses || inNamed) && DIR_CHANGERS.has(n) && (n !== 'find' || w.some((v) => /^-(?:exec|ok|delete|fprint|fls)/.test(v.value)))
      })
    })) return false
    return !subs.some((s) => cwds.some((cwd) => {
      const at = { ...ctx, cwd, cwdInsideDir: insideDir(cwd) }
      return hitsIn(s, at).length || roughCommands(s).some((words) => writes(words, at))
    }))
  }
  // INSTRWRITEEXEC1105: a script text that, read with its cd followed, runs a directory-changing program (rm, mv, cp,
  // chmod, find, tar, ...) on a path that names a protected one or a directory on the way to one (`cd <root> && rm -rf
  // scripts`): the earlier heredoc rule denied every such name, so an ancestor-only allowance must not let this pass.
  const dirChangeInScript = (text) => {
    const c = { ...ctx }
    const cwds = [c.cwd]
    for (const words of roughCommands(text)) {
      const line = words.map((w) => w.value).join(' ')
      if (DIR_CHANGERS.has(commandName(words)) && cwds.some((cwd) => hitsIn(line, { ...ctx, cwd, cwdInsideDir: insideDir(cwd) }).length)) return true
      if (!['cd', 'pushd', 'popd'].includes(words[0].value)) continue
      cwdAfterSegment(line, c)
      if (!c.cwd) return true
      if (!cwds.includes(c.cwd)) cwds.push(c.cwd)
    }
    return false
  }
  // INSTRWRITEEXEC1105: the directories later segments move to (cd/pushd, a subshell's included, conservatively), or
  // null when a cd cannot be followed
  const laterCwds = (k) => {
    const c = { ...ctx }
    const out = []
    for (let j = k + 1; j < segs.length; j++) {
      const body = subshellParts(segs[j].own).body
      // GATEOPENFORMS1118: a wrapper's directory change (env --chdir/-C, sudo -D) is where its command runs
      const ws = shellWords(body)
      for (const d of ws ? unwrapRun(ws).chdirs : []) {
        if (/[$`*?[]/.test(d) || !c.cwd) return null
        const at = d.startsWith('/') || d === '~' || d.startsWith('~/') ? resolve(expandHome(d === '~' ? '~/' : d)) : resolve(c.cwd, d)
        if (at !== ctx.cwd && !out.includes(at)) out.push(at)
      }
      cwdAfterSegment(body, c)
      if (!c.cwd) return null
      if (c.cwd !== ctx.cwd && !out.includes(c.cwd)) out.push(c.cwd)
    }
    return out
  }
  // (a null cwd: a directory this gate cannot know, read with the lost-cwd reading, GATEOPENFORMS1118)
  const atCwd = (cwd, fn) => {
    const c = ctx.cwd
    const d = ctx.cwdInsideDir
    const l = ctx.cwdLost
    ctx.cwd = cwd
    ctx.cwdInsideDir = insideDir(cwd)
    if (cwd === null) ctx.cwdLost = true
    try { return fn() } finally { ctx.cwd = c; ctx.cwdInsideDir = d; ctx.cwdLost = l }
  }
  // INSTRWRITEEXEC1105: the text of the segments piped into segment k (printf/echo decoded, a reader's heredoc only)
  const pipedInText = (k) => {
    const feeders = []
    for (let j = k; j > 0 && (segs[j - 1].sep === '|' || segs[j - 1].sep === '|&'); j--) {
      const fw = shellWords(segs[j - 1].own)
      feeders.push(scriptTextOf(segs[j - 1].own, segs[j - 1].bodies, fw ? commandName(fw) : ''))
    }
    return feeders.reverse().filter(Boolean).join('\n')
  }
  // shell code text: a protected name in it is denied; a directory on the way to one passes only when the text, read
  // with its cd followed, names and writes nothing protected and runs no directory-changing program on such a path
  const shellTextDenied = (text) => {
    const hits = hitsIn(text, ctx)
    return hits.some((h) => h.kind !== 'ancestor') || (hits.length > 0 && (!ancestorOnlyHolds(text) || dirChangeInScript(text)))
  }
  // FAILCLOSED (a fed compound or group, a consumer it or a later segment runs): denied where the cwd reaches a protected place, or a directory change in the line
  // leaves it unknown (this runs before the segments are walked, so no cd has moved the cwd yet); the finer readings below can
  // only let a line through that is already past this rule
  if (segs && (pipedCompoundConsumer(segs) || pipedSubstConsumer(cmd, segs)) && (DIR_CHANGE_RX.test(cmd) || cwdReaches(ctx.cwd))) return true
  if (!segs) {
    // The quoting does not resolve: a command substitution with quotes or an expansion inside, most often a plain reader
    // (`echo "$(git log -1 --format='%ad' $c)"`, Dani 56794). A protected path anywhere in it: fail closed. Otherwise
    // the git and the implicit-writer rules still run on a rough reading of every command in it, so a write hidden in
    // a substitution is not lost.
    const hits = hitsIn(cmd, ctx)
    if (hits.some((h) => h.kind !== 'ancestor') || (hits.length && !ancestorOnlyHolds(cmd))) return true
    // review k906r B1: a non-reader's absolute word (`/...`, `~/...`) that names a protected path or an ancestor of one is denied,
    // with or without a cd before it: it does not depend on the directory, and the readable line denies it too
    for (const words of roughCommands(cmd.replace(REDIRECT_NOISE_RX, ' '))) {
      const name = commandName(words)
      if (LIST_HEADS.has(name) || DIR_RUN_SKIP.has(name) || looseReader(words, name)) continue
      if (name === 'find' && !words.some((w) => findWordMayWrite(w))) continue
      const abs = words.slice(1).map((w) => w.raw.replace(/["'\\]/g, '')).filter((v) => /^(?:\/|~\/|~$)/.test(v))
      if (abs.length && hitsIn(abs.join(' '), ctx).length) return true
    }
    // UNREADCDWRITE1228 (card f1ac6069): a directory change the rough reading cannot follow (its target built at run time,
    // quoted in pieces, a glob, `-`, a bare cd, popd), then a command that may write: that command's relative names are read
    // at an unknown directory, as the lost-cwd reading reads a readable line (WRITEGATERELPATH1115). A reader without a
    // redirect stays free, as it does on a readable line.
    // Review k906g (Fable B1): a proven bare literal cd is FOLLOWED: the commands after it (up to where the directory becomes
    // unknown) are read at its target, so `cd /abs && <unreadable> && cp x ../store/...` is resolved, and the base-name net runs too.
    const bares = []
    const losses = []
    const rels = []
    const lostAt = unfollowedCdEnd(cmd, bares, losses, rels)
    const nextLost = (pos) => { const n = losses.filter((x) => x > pos); return n.length ? Math.min(...n) : undefined }
    const fileNames = (lostAt >= 0 || bares.length || rels.length) ? installTargets(ctx.root, ctx.subAgent === true, ctx.projectDir, ctx.configDir).list
      .filter((t) => !t.pattern && !t.dir).map((t) => basename(t.abs).toLowerCase()).filter((x) => x.length >= 4) : []
    const guardList = (lostAt >= 0 || bares.length || rels.length) ? installTargets(ctx.root, ctx.subAgent === true, ctx.projectDir, ctx.configDir).list.filter((t) => !t.pattern) : []
    const relSegs = new Set(guardList.flatMap((t) => {
      if (t.abs === ctx.root || ctx.root.startsWith(t.abs.endsWith('/') ? t.abs : t.abs + '/')) return []   // the root's own path
      const r = relative(ctx.root, t.abs)
      return (r.startsWith('..') || isAbsolute(r) ? t.abs.split('/').slice(-1) : r.split('/')).filter(Boolean).map((x) => x.toLowerCase())
    }))
    const rootName = basename(ctx.root).toLowerCase()
    const inside = (h) => h.word.split('/').filter((x) => x && x !== '.' && x !== '..').every((x) => relSegs.has(x.toLowerCase()))
    const guarded = (dir) => guardList.some((t) => t.abs === dir || t.abs.startsWith(dir.endsWith('/') ? dir : dir + '/') || (t.dir && dir.startsWith(t.abs + '/')))
    const writesFound = (from, to, cwd, tail = '') => {
      // the redirect noise (2>&1, >/dev/null) taken off first: the rough split cuts `2>&1` at its `&`
      // review k906o B3: `$(pwd)` and `` `pwd` `` are the working directory, spelled `$PWD` before the rough split cuts them
      const part = cmd.slice(from, to).replace(REDIRECT_NOISE_RX, ' ').replace(/\$\(\s*pwd\s*\)|`\s*pwd\s*`/g, '$PWD')
      // review k906u B1: at a followed directory the working directory is known: `$PWD` is read as that path, for every program;
      // review k906x B1: the text as written is read too (its `$` words keep the k906k B3 rule): either reading may deny
      const known = cwd !== null ? part.replace(/"?\$(?:\{PWD\}|PWD(?![A-Za-z0-9_]))"?/g, () => cwd) : part
      for (const words of [...roughCommands(known), ...(known !== part ? roughCommands(part) : [])]) {
        const name = commandName(words)
        if (roughFreeReader(words, name, cmd)) continue
        // review k906k B2: after a relative literal cd its tail is put before every relative word (`.` -> `store`)
        const pathy = (w, i) => tail && i && /^[A-Za-z0-9_.@+][A-Za-z0-9_./@+-]*$/.test(w.raw)
        if (tail === '.' && words.some((w, i) => pathy(w, i) && /^\.\.?\/?$/.test(w.raw))) return true // k906k B2: `.` at an unknown dir
        // review k906m: a reading find (no action that writes or runs) is no writer here, even with a quoted pattern
        // review k906n B1: the shell, not w.value, takes quotes and backslashes out (`-de""lete`, `\-delete` are -delete)
        const findReads = name === 'find' && !words.some((w) => findWordMayWrite(w))
        // review k906l B1: past an unknown point (a cd word only mentioned is one) `.` and `..` name a directory that is not known
        // review k906n: a brace list (`{.,x}`, `{a..b}`) may hold `.` or `..`; it counts as one
        if (cwd === null && !LIST_HEADS.has(name) && !findReads && words.some((w, i) => i && dotLike(w.raw))) return true
        const spaced = words.map((w, i) => (pathy(w, i) ? tail + '/' + w.raw : w.raw)).join(' ').replace(/[<>]/g, ' ')
        const found = atCwd(cwd, () => hitsIn(spaced, ctx))
        if (found.some((h) => h.kind !== 'ancestor')) return true
        // review k906h B1: a writer aimed at a protected FOLDER (cp x ../store); review k906k B2: at an unknown directory too
        const writerish = RUNTIME_NAME_WRITERS.has(name) || />/.test(words.map((w) => w.raw).join(' ').replace(REDIRECT_NOISE_RX, ''))
        // review k906l B2: at an unknown directory too every non-reader counts (find -delete, sqlite3, python3 -c, node -e)
        if (!LIST_HEADS.has(name) && (cwd !== null ? found.length : !findReads && found.some((h) => h.word !== words[0]?.raw && inside(h)))) return true
        // review k906o B2: the same with the word as the shell expands it (`st{ore,x}`, `s*re`)
        if (cwd === null && !LIST_HEADS.has(name) && !findReads && words.some((w, i) => i && insideLike(w.raw, relSegs))) return true
        // review k906u B2: at an unknown directory a word that runs through the root's own name (`marveen`, `marveen/store`) may
        // name the root from above it: denied when the root's name is followed by a protected name or by nothing
        if (cwd === null && !LIST_HEADS.has(name) && !findReads && words.some((w, i) => i && namesRootFromAbove(w.raw, rootName, relSegs))) return true
        // review k906k B3: at a followed protected folder (or an ancestor of one) a name built at run time is not read: denied
        if (cwd !== null && guarded(cwd) && writerish && words.some((w) => w.raw.includes('$'))) return true
        const low = spaced.toLowerCase()
        if (cwd === null && fileNames.some((f) => low.includes(f))) return true
      }
      // Marveen 21260 (2): at an unknown directory a word the shell expands at run time cannot be read: a non-reader holding one
      // is denied. Read again with every substitution as one `$S` word, since the reading above cuts the command at it.
      if (cwd === null) {
        const flat = cmd.slice(from, to).replace(REDIRECT_NOISE_RX, ' ').replace(/\$\([^()]*\)|`[^`]*`/g, '$S')
        for (const words of roughCommands(flat)) {
          const name = commandName(words)
          if (LIST_HEADS.has(name) || DIR_RUN_SKIP.has(name) || looseReader(words, name)) continue
          if (name === 'find' && !words.some((w) => findWordMayWrite(w))) continue
          if (words.some((w, i) => i && expandsAtRun(w.raw))) return true
        }
      }
      return false
    }
    if (lostAt >= 0 && writesFound(lostAt, undefined, null)) return true
    // review k906k B1: EVERY bare literal cd is followed, up to the next unknown point after it
    for (const b of bares) if (writesFound(b.end, nextLost(b.end), b.target)) return true
    for (const r of rels) if (r.tail && writesFound(r.end, nextLost(r.end), null, r.tail)) return true
    // GATEPATHNORM1118 (e): a file written by a redirect and named again later, in a command the segmenter cannot read
    // (a quoted substitution with an expansion inside: bash <<< "$(cat $S/a.sh)", eval "`cat $S/a.sh`"). The written
    // text cannot be told apart from its run here, so it is read as commands: quotes and printf/echo escapes undone, a
    // protected name in it is denied.
    const written = [...cmd.matchAll(/>>?\s*['"]?([^\s;&|'"()<>`]+)/g)].map((m) => ({ t: m[1], at: m.index + m[0].length }))
      .filter(({ t }) => t !== '/dev/null' && !/^&\d*-?$/.test(t) && lastPart(t))
    if (written.some(({ t, at }) => cmd.slice(at).includes(lastPart(t)))) {
      const asCommands = cmd.replace(/\\[nr]/g, '\n').replace(/['"`]/g, ' ')
      if (hitsIn(asCommands, ctx).some((h) => h.kind !== 'ancestor')) return true
    }
    // pipe consumer, fail closed: a substitution's own commands are read quote-aware, the rest roughly
    if (/[|<]/.test(cmd) && (ctx.cwdLost || DIR_CHANGE_RX.test(cmd) || cwdReaches(ctx.cwd))
      && consumerCommandWords(cmd).some((words) => { const lead = unwrapRun(words).rest; return lead.length && stdinConsumer(lead, commandName(lead), false, !!words.rough) })) return true
    for (const words of roughCommands(cmd)) {
      const git = gitWords(words)
      if (git && gitDecision(git, ctx) === 'deny') return 'git'
      if (writesIntoCwd(words, commandName(words)) && cwdReaches(ctx.cwd)) return true
      if (landingDenied(words, commandName(words))) return true
    }
    if (roughExtracts(cmd)) return true // UNKCWDEXTRACT1121 (review N3): its cd followed
    return false
  }
  const tainted = new Set()
  // GATEKDOC1222: a name whose value is a quoted pattern on a protected path. The quotes keep it from being a pattern where
  // it is assigned; it is one where the name is used outside double quotes (`$~G`, GLOB_SUBST, bash's plain `$G`).
  const patternNames = new Set()
  const taintedIn = (text) => usesName(tainted, text) || (patternNames.size > 0 && usesName(patternNames, unquotedForQualifier(text)))
  // the names a segment gives a value: plain assignments, a declaration, the variable of a loop
  const namesGiven = (own, words) => {
    const loop = /^\s*(?:for|foreach|select)\s+([A-Za-z_]\w*)/.exec(own)
    if (loop) return [loop[1]]
    if (!words) return [...own.matchAll(/(?:^|[\s;])([A-Za-z_]\w*)\+?=/g)].map((m) => m[1])
    if (!words.every((w) => ASSIGN_RX.test(w.value)) && !/^(?:export|local|declare|readonly|typeset)$/.test(words[0]?.value ?? '')) return []
    return words.map((w) => ASSIGN_RX.exec(w.value)?.[1]).filter(Boolean)
  }
  // INSTRFILES1104 A: a check run at the cwd and, after a cd that may have failed (moveCwd), at the old directory too
  const atAlt = (fn) => {
    if (!ctx.altCwd) return undefined
    const c = ctx.cwd
    const d = ctx.cwdInsideDir
    ctx.cwd = ctx.altCwd
    ctx.cwdInsideDir = insideDir(ctx.cwd)
    try { return fn() } finally { ctx.cwd = c; ctx.cwdInsideDir = d }
  }
  const both = (fn) => fn() || atAlt(fn)
  const hitsOne = (text) => [...hitsIn(text, ctx), ...(atAlt(() => hitsIn(text, ctx)) ?? [])]
  // DBGATEOPERAND1226: every text search here also reads the expansions' own words (`${X-st}ore` as `store`), as the fast path does
  const hitsBoth = (text) => [...hitsOne(text), ...closedReadings(withoutQuotedBodies(text)).flatMap((r) => hitsOne(r))]
  // A subshell's cd ends with it: the cwd before its "(" comes back after its ")".
  const cwdStack = []
  let closing = 0
  ctx.varCdSeg = null
  ctx.loopProgs = loopProgramVars(cmd)
  const literalCds = literalCdSegments(cmdForSegs, segs)
  // Pipe consumers: the segments whose stdin is a pipe; a group or subshell inherits the pipe that feeds its first stage, so
  // a later command in it (after a `;` or `&&`) reads that pipe too
  const pipeIn = segs.map(() => false)
  const caseArmStart = segs.map(() => false) // the segment opens a case (`case W in PATTERN) cmd`) or starts a later arm (`[(]PATTERN) cmd`)
  const armAlternative = segs.map(() => false) // the segment ends inside an arm's pattern, at one of its `|` (`a*|b*) cmd`)
  const pipedGroupEnd = new Map() // segment index -> the closing segment of the piped group or compound that holds it (for the READERS branch)
  {
    const open = []
    segs.forEach((sg, i) => {
      const top = open.length > 0 ? open[open.length - 1] : null
      // a later case arm `[(]PATTERN) cmd`: its `(` is the pattern's, not a group's. Read from the text, not the separator:
      // the segmenter reads `;&` as `;`
      const armNext = !!top && top.kind === 'compound' && !!top.isCase && caseArmHeadEnd(stripSubst(sg.own).text) >= 0
      const gm = groupMarks(armNext ? sg.own.replace(/^\s*\(\s*/, '') : sg.own)
      const isCaseOpener = /^case\s/.test(gm.body)
      caseArmStart[i] = isCaseOpener || armNext
      if (isCaseOpener || (top?.kind === 'compound' && top.isCase && !armNext)) armAlternative[i] = endsInArmPattern(segs, i)
      pipeIn[i] = (i > 0 && (segs[i - 1].sep === '|' || segs[i - 1].sep === '|&')) || (open.length > 0 && !!open[open.length - 1].piped)
      // the openers of this segment, in order: groups, subshells and the if / while / until / for / select / case compounds
      // (a compound hands its body the stdin that feeds it, until its fi / done / esac; only a compound entry is closed by
      // those, a group's or subshell's entry by its own `}` / `)`)
      const marks = [...gm.marks]
      let closes = gm.closes
      if (caseArmStart[i]) {
        // `case W in PATTERN) cmd` and `PATTERN) cmd`: the arm's command may open a compound, a subshell or another case
        const inner = caseArmInner(gm.body, isCaseOpener)
        const gi = groupMarks(inner.cmd)
        if (isCaseOpener) marks.push('case')
        for (let k = 0; k < inner.nested; k++) marks.push('case')
        marks.push(...gi.marks)
        if (/^(?:for|select)(?=[\s(])/.test(gi.body)) marks.push('compound')
        closes = gi.closes
      } else if (/^(?:for|select)(?=[\s(])/.test(gm.body)) marks.push('compound')
      for (const mk of marks) open.push(mk === 'group' ? { kind: 'group', at: i, piped: pipeIn[i] } : { kind: 'compound', at: i, piped: pipeIn[i], isCase: mk === 'case' })
      if (/^(?:fi|done|esac)(?=[\s<>]|$)/.test(gm.body) && open.length > 0 && open[open.length - 1].kind === 'compound') { // `done < <(cmd)`: the closing paren of the substitution is cut off, its text stays
        const g = open.pop()
        // a closing segment that redirects a file into the compound (`done < list`) feeds every command in it
        if (sg.own.includes('<')) for (let j = g.at; j <= i; j++) pipeIn[j] = true
        // a compound piped on (`fi | xargs rm`, `done | xargs rm`): what a reader in it prints goes down that pipe, as a group's does
        if (sg.sep === '|' || sg.sep === '|&') for (let j = g.at; j <= i; j++) pipedGroupEnd.set(j, Math.max(pipedGroupEnd.get(j) ?? -1, i))
      }
      for (let k = 0; k < closes; k++) {
        // a `)` closes a group or subshell only: the `))` of `for ((i=0; i<3; i++))` or a case arm's `)` closes no compound
        if (open.length === 0 || open[open.length - 1].kind !== 'group') continue // the end of a `$( ... )`, or a stray `)`: no group closes here
        const g = open.pop()
        // a closing segment that redirects a file into the group (`{ …; } < list`) feeds every command in it
        if (sg.own.includes('<')) for (let j = g.at; j <= i; j++) pipeIn[j] = true
        if (sg.sep === '|' || sg.sep === '|&') for (let j = g.at; j <= i; j++) pipedGroupEnd.set(j, Math.max(pipedGroupEnd.get(j) ?? -1, i))
      }
    })
  }
  // XARGSFEED: the class of the names a pipe consumer at `at` is handed (see FEED_FILTERS above): the stages of its pipe, then
  // its own input redirection. Read with the cwd the consumer runs in (a pipe moves no cwd).
  const RANK = { bounded: 0, opaque: 1, protected: 2 }
  const worse = (a, b) => (RANK[b] > RANK[a] ? b : a)
  const cwdHot = () => ctx.cwdLost || cwdReaches(ctx.cwd) || (!!ctx.altCwd && cwdReaches(ctx.altCwd))
  // a path reaches a protected place when the cwd rule says so, or when it is an ancestor of one (`grep -rl x /tmp` walks an
  // install root under /tmp)
  const holdsTarget = (abs) => { const key = pathKey(abs); return list.some((t) => (t.pattern ? patternRel(key, t) === 'ancestor' : underKey(t.key, key))) }
  const pathReaches = (abs) => cwdReaches(abs) || holdsTarget(abs)
  const opReaches = (o) => /[$`~{\\]/.test(o) || (o.startsWith('/') ? pathReaches(resolve(o))
    : ctx.cwdLost || pathReaches(resolve(ctx.cwd ?? process.cwd(), o)) || (!!ctx.altCwd && pathReaches(resolve(ctx.altCwd, o))))
  // ls (and its kin) prints the entries of a directory operand as bare names, which land in the cwd: an operand is bounded
  // only when it is no directory (a glob: none of its matches is one), read from the disk at decision time
  const isDirAt = (base, o) => {
    const abs = resolve(base, o)
    const dir = dirname(abs)
    const name = basename(abs)
    if (/[*?[]/.test(dir) || /\[[!^]|\[:/.test(name)) return true // a glob in a directory part, a negated set or a class: not read here
    try {
      if (!/[*?[]/.test(name)) return statSync(abs).isDirectory()
      const rx = new RegExp('^' + name.replace(/[.+^${}()|\\\]]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\\\]/g, ']') + '$')
      return readdirSync(dir, { withFileTypes: true }).some((e) => rx.test(e.name) && (e.isDirectory() || e.isSymbolicLink()))
    } catch (err) { return err?.code !== 'ENOENT' } // no such path: ls prints nothing for it; any other failure counts as one
  }
  const opIsDir = (o) => {
    if (ctx.cwdLost || /[$`~{\\]/.test(o)) return true
    if (o.startsWith('/')) return isDirAt('/', o)
    if (!ctx.cwd) return true
    return isDirAt(ctx.cwd, o) || (!!ctx.altCwd && isDirAt(ctx.altCwd, o))
  }
  const stageFeed = (sg, first) => {
    const gm = groupMarks(sg.own)
    if (gm.opens || gm.closes || OPAQUE_RX.test(sg.own) || sg.own.includes('<(') || /^(?:fi|done|esac)(?=[\s<>;|]|$)/.test(gm.body)) return 'protected'
    if (hitsBoth([sg.own, ...(sg.bodies ?? [])].join('\n')).length) return 'protected'
    if (literalPrinter(sg)) return 'bounded'
    const w = shellWords(gm.body)
    if (!w || !w.length) return 'protected'
    const { rest: lead, chdirs } = unwrapRun(w)
    if (!lead.length || chdirs?.length) return 'protected'
    const n = commandName(lead)
    const { ops: rawOps, flags, unknown } = feedOperands(lead, n)
    const fromStdin = first ? 'opaque' : 'filter' // a filter at the head of the pipe reads the line's own stdin
    if (FEED_FILTERS.has(n)) return rawOps.length ? (rawOps.some(opReaches) ? 'protected' : 'opaque') : fromStdin
    // a lister read past an option the gate does not know (it may take the next word as its value): a listing of the cwd
    if (unknown && ['grep', 'egrep', 'fgrep', 'rg', 'ls', 'du', 'tree', 'exa', 'eza', 'dir', 'vdir'].includes(n)) return cwdHot() ? 'protected' : 'opaque'
    if (['grep', 'egrep', 'fgrep', 'rg'].includes(n)) {
      const rec = n === 'rg' || flags.has('r') || flags.has('R') || flags.has('--recursive') || flags.has('--dereference-recursive')
      const patInOpt = flags.has('e') || flags.has('f') || flags.has('--regexp')
      const ops = rawOps.slice(patInOpt ? 0 : 1)
      const names = flags.has('l') || flags.has('L') || flags.has('--files-with-matches') || flags.has('--files-without-match')
      if (!ops.length) return rec ? (cwdHot() ? 'protected' : names ? 'bounded' : 'opaque') : fromStdin
      if (!ops.every((o) => FEED_PATH_LIKE_RX.test(o)) || ops.some(opReaches)) return cwdHot() || ops.some(opReaches) ? 'protected' : 'opaque'
      return names ? 'bounded' : 'opaque'
    }
    if (['ls', 'find', 'du', 'tree', 'exa', 'eza', 'dir', 'vdir'].includes(n)) {
      const ops = rawOps.filter((o) => FEED_PATH_LIKE_RX.test(o))
      if (rawOps.some(opReaches)) return 'protected'
      if (!ops.length || ops.length < rawOps.length) return cwdHot() ? 'protected' : 'bounded' // the cwd, or a word that is no path
      // bare names: the entries of a directory operand of ls, a recursive listing, a find that prints or runs on its own terms
      const bare = (['ls', 'exa', 'eza', 'dir', 'vdir'].includes(n) && (flags.has('R') || flags.has('--recursive')
        || (!flags.has('d') && !flags.has('--directory') && ops.some(opIsDir))))
        || n === 'tree'
        || (n === 'find' && lead.slice(1).some((x) => /^-(?:printf|fprintf|fprint0?|fls|ls|exec|execdir|ok|okdir)$/.test(x.value)))
      if (bare) return cwdHot() ? 'protected' : 'opaque'
      return 'bounded'
    }
    // a lister the gate does not split (git, fd, locate, ag, ack), and a cwd that reaches a protected place: its names may be protected
    if (['git', 'fd', 'fdfind', 'locate', 'mdfind', 'ag', 'ack', 'stat', 'realpath', 'readlink'].includes(n)) return n === 'locate' || n === 'mdfind' || cwdHot() ? 'protected' : 'opaque'
    return 'opaque'
  }
  const feedClass = (at, seg, consumer, heredoc, fileIn) => {
    let cls = 'bounded'
    if (fileIn) {
      if (hitsBoth(seg.own).length) return 'protected' // a protected file read as the list, or a protected word next to it
      if (seg.own.includes('<(') || consumer.fileArg) cls = worse(cls, consumer.fileArg && !seg.own.includes('<(') ? 'opaque' : 'protected')
      if (heredoc) cls = worse(cls, (seg.bodies ?? []).some((b) => OPAQUE_RX.test(b)) || hitsBoth((seg.bodies ?? []).join('\n')).length ? 'protected' : 'bounded')
      const r = /(?<!<)<(?![<(])\s*(\S+)/.exec(seg.own)
      if (r) cls = worse(cls, OPAQUE_RX.test(r[1]) || hitsBoth(r[1]).length ? 'protected' : 'opaque')
      if (seg.own.includes('<<<')) cls = worse(cls, OPAQUE_RX.test(seg.own) ? 'protected' : 'bounded')
    }
    if (pipeIn[at]) {
      if (!(at > 0 && (segs[at - 1].sep === '|' || segs[at - 1].sep === '|&'))) return 'protected' // the pipe of a group or compound
      let k = at - 1
      while (k > 0 && (segs[k - 1].sep === '|' || segs[k - 1].sep === '|&')) k--
      if (pipeIn[k]) return 'protected' // the head of the pipe reads a pipe the gate does not follow
      let p = 'opaque'
      for (let j = k; j < at; j++) {
        const s = stageFeed(segs[j], j === k)
        if (s === 'protected') return 'protected'
        if (s !== 'filter') p = j === k ? s : worse(p, s)
      }
      cls = worse(cls, p)
    }
    return cls
  }
  const runsApart = ctx.reShell ? scriptRunsApart(segs) : null
  for (const seg of segs) {
    for (; closing > 0; closing--) if (cwdStack.length) [ctx.cwd, ctx.altCwd, ctx.cwdLost, ctx.gitAltCwd] = cwdStack.pop()
    const sub = subshellParts(seg.own)
    const grpEnd = pipedGroupEnd.get(segs.indexOf(seg))
    for (let k = 0; k < sub.opens; k++) cwdStack.push([ctx.cwd, ctx.altCwd ?? null, !!ctx.cwdLost, ctx.gitAltCwd ?? null]) // UNKCWDEXTRACT1121 (review N1): and whether it was lost
    // DBGATESUBST1125: this segment runs on a condition when the one before it ended in && or ||
    const at = segs.indexOf(seg)
    // B9 (Revizor k868d, Marveen 20251): a cd to a leading-run variable is followed only when every segment before it is
    // a plain literal assignment (or the command's leading literal cd): an allow list, nothing else may stand between
    ctx.leadCdOk = segs.slice(0, at).every((s, j) => PLAIN_ASSIGN_SEG_RX.test(String(s.own)) || (j === 0 && LEAD_LITERAL_CD_RX.test(String(s.own))))
    ctx.curSeg = at
    // Revizor k879f G1 (Marveen 20444): a glob-qualifier code in this segment may run a cd that stays
    if (BUILTIN_CD_RX.test(String(seg.own)) || ZSH_QUAL_CODE_RX.test(blankQuoted(String(seg.own)))) {
      if (ctx.varCdSeg == null) ctx.varCdSeg = at
      ctx.cwd = null; ctx.cwdLost = true; ctx.altCwd = null
    }
    // B10 (Revizor k868e, Marveen 20259): a directory after a cd is believed only while every step after the command's
    // first cd is a plain literal assignment or an outside program. Any other step (source, ., eval, alias, a builtin,
    // a function the command defines) may have moved it or redefined cd, so from there on the directory stays unknown,
    // also after a later cd (the steps are read from the first cd on).
    if (ctx.varCdSeg != null && ctx.varCdSeg < at && segs.slice(ctx.varCdSeg + 1, at).some((s) => !stepAfterVarCdOk(s.own, ctx.loopProgs, ctx.nameref))) {
      ctx.cwd = null
      ctx.cwdLost = true
      ctx.altCwd = null
    }
    ctx.condSeg = at > 0 && (segs[at - 1].sep === '&&' || segs[at - 1].sep === '||')
    closing = sub.closes
    const own = sub.body
    const ownMove = literalCds.get(segs.indexOf(seg)) ?? own // UNKCWDEXTRACT1121 (review round 3, Dani 2): a cd to a literal variable
    const words = shellWords(own)
    // INSTRFILES1104 A: with no re-shelling program in the command, quoted spans and heredoc bodies hold no glob.
    // Not when a later segment of the command runs the file this one writes (Dani 69850: `cat > x.sh <<'EOF' ...
    // EOF; chmod +x x.sh && ./x.sh` runs the body as shell code, its globs expand): then both stay strict.
    const runsWritten = !!words && laterRuns(segs, segs.indexOf(seg), words.redirects.map((t) => t.value).filter((v) => v !== '/dev/null'))
    const reShell = ctx.reShell && (!runsApart || runsApart.has(at))
    const literal = !reShell && !runsWritten
    const bodies = literal ? seg.bodies.map(literalHeredocBody) : seg.bodies
    const ownPlain = (caseArmStart[at] || armAlternative[at]) && !maybeSubshell(segs, at) ? withoutArmPattern(own, armAlternative[at]) : own
    const ownRead = GREP_REPLACED_RX.test(cmd) ? ownPlain : withoutGrepPattern(ownPlain)
    const ownText = literal ? literalQuotedGlobs(ownRead) : ownRead
    // the literal reading writes the `?` of a `file:` address as a letter, so its path is taken from the text as it stands
    const asWritten = literal ? [ownRead, ...seg.bodies].join('\n') : ''
    const addressed = asWritten.includes('?') ? scheduleSurfaceVariants(asWritten).flatMap(fileAddressPaths) : []
    const view = { ...seg, own, bodies, text: [ownText, ...bodies, ...addressed].join('\n') }
    ctx.cwdInsideDir = insideDir(ctx.cwd)
    // WORKERCFGDIR1104: the segment's own text (a heredoc body is never globbed) and the whole command (re-shelling)
    // decide the noBareGlob skip
    ctx.bareGlobQuoted = reShell === false && !unquotedBareGlob(own)
    const rawHits = hitsBoth(view.text)
    if (literal && (ownText !== ownRead || patternNames.size)) {
      const given = namesGiven(own, words)
      if (given.length && ((ownText !== ownRead && hitsBoth(ownRead).length) || usesName(patternNames, own))) for (const n of given) patternNames.add(n)
    }
    // The names this command itself sets to such a path (`${n:=<path>}`, `printf -v n`, `n=<path>`): the shell expands every
    // word before it opens the file a redirect names, so a use of one anywhere in the command counts (DLGATEHOLES1223)
    const namesPath = !!words?.length && (rawHits.length > 0 || taintedIn(own))
    const set = namesPath ? namesSetInPassing(words, own, seg.bodies) : []
    if (!set) return true
    const assigns = namesPath && words.every((w) => ASSIGN_RX.test(w.value)) ? words.map((w) => ASSIGN_RX.exec(w.value)[1]) : []
    const usesTainted = taintedIn(own) || usesName([...set, ...assigns], withoutNameSets(own))
    for (const n of set) tainted.add(n)
    if (words) for (const n of namesReadFromPipe(segs, at, words, (text) => taintedIn(text) || hitsBoth(text).length > 0)) tainted.add(n)
    // `$_` is the last word of the command before. It is never taken off again: the commands between may not have run.
    if (namesPath && !namesGiven(own, words).length && (taintedIn(words.at(-1).value) || hitsBoth(words.at(-1).value).length)) tainted.add('_')
    // A segment the word reader still cannot split (a case pattern, an arithmetic group): its git commands are read
    // roughly, so they reach the git rule.
    if (!words) {
      for (const rough of roughCommands(own)) {
        const g = gitWords(rough)
        if (g && gitDecision(g, ctx) === 'deny') return 'git'
      }
      if (roughExtracts(own)) return true // UNKCWDEXTRACT1121 (review N3)
    }
    const name = words ? commandName(words) : ''
    if (words && words.length && DIR_CHANGERS.has(name) && both(() => claudeDirCopyIn(words, ctx))) return true
    const git = words && gitWords(words)
    if (git) {
      const g = gitDecision(git, ctx)
      // DBGATESUBST1125 (Dani 57400 for git): a cd that is itself run on a condition (after `false &&`, `true ||`) may
      // not run at all, so the directory before it stays possible (ctx.gitAltCwd); the git rule reads that one too.
      // Before, only an unreadable tail in the same command (`"$(date +%s $y)"`) made such a git write a deny, by
      // making the whole command unreadable. An unconditional `cd /existing; git ...` is not affected (#2384).
      if (g === 'deny' || (ctx.gitAltCwd && gitDecision(git, { ...ctx, cwd: ctx.gitAltCwd }) === 'deny')) return 'git'
      if (g === 'allow') continue
    }
    if (words && words.length && !usesTainted && both(() => landingDenied(words, name))) return true
    // INSTRWRITEEXEC1105: a file this segment writes and a later segment of the same command runs or feeds (a script)
    // holds shell code, whatever wrote it: a heredoc body, the text of printf/echo, the code of a program that prints
    // (sed, awk, ...), and the same of the segments piped into the writer. A reader (cat, ls, grep, ...) puts file
    // contents there, not its arguments, so only its heredoc body counts. The script text is judged as commands: a
    // protected name in it is denied; a directory on the way to one (the install root) passes only when the text,
    // read with its cd followed, names and writes nothing protected (ancestorOnlyHolds). A message or comment file
    // that is only written, read or sent on (curl -d @file) passes (Marveen 56653). This replaces the heredoc-only
    // rule. A printf/echo escape (\n, \r) is the line break it prints.
    if (words && words.length) {
      const targets = words.redirects.map((r) => r.value).filter((v) => v !== '/dev/null')
      const k = segs.indexOf(seg)
      // a later segment that starts with an assignment (`PATH=... bash F`, `X=1 ./F`) and names the file is read as
      // running it: laterRuns sees the assignment as the command word (Dani #2546)
      // ...only when the file is that command or the script word of a shell or an interpreter after it; a file that is
      // only an argument of another script (`CARD=X sh card.sh note.txt`) is not run
      const prefixedRun = () => segs.slice(k + 1).some((s) => {
        if (!/^\s*[A-Za-z_]\w*=/.test(s.own)) return false
        const ws = shellWords(s.own)
        if (!ws) return false
        const rest = ws.map((w) => w.value).filter((v, i, a) => !a.slice(0, i + 1).every((x) => /^[A-Za-z_]\w*=/.test(x)))
        const [w, ...args] = rest
        if (!w) return false
        if (spellings.includes(w)) return true
        if (!/^(?:\S*\/)?(?:(?:ba|z|da|k)?sh|source|\.|python[\d.]*|node|perl|ruby|php)$/.test(w)) return false
        const script = args.find((v) => !v.startsWith('-'))
        return script !== undefined && spellings.includes(script)
      })
      // GATEPATHNORM1118: the run checks take every spelling of the written file, resolved at each segment's directory
      const spellings = targets.length ? writtenFileSpellings(segs, k, targets, ctx) : targets
      if (targets.length && (runsWrittenFile(segs, k, spellings, cmd) || prefixedRun())) {
        const text = [pipedInText(k), scriptTextOf(own, seg.bodies, name)].filter(Boolean).join('\n')
        // a name an earlier segment assigned a protected path to, used in the text: an unquoted heredoc expands it as it
        // is written, an exported one expands as the file runs
        if (taintedIn(text)) { scriptDetail = { file: targets[0], name: text.match(/\$\{?(\w+)/)?.[0] ?? '(tainted variable)' }; return true }
        // GATEPATHNORM1118: "only a shell runs it" read over the other spellings too, so a run under another spelling is
        // read as the same run under the written one. Where the written names are named again (the only runs the earlier
        // reading saw), the written names must agree as well; the later-directory reading takes either: neither can pass
        // more than before.
        const literalNamed = segs.slice(k + 1).some((s) => targets.some((t) => [s.own, ...s.bodies].join('\n').includes(t)))
          || liveSubstitutions(cmd).some((x) => namesAny(x, targets))
        const shellRunsOnlyJudge = () => shellRunsOnly(segs, k, spellings, text) && (!literalNamed || shellRunsOnly(segs, k, targets, text))
        const shellRunsOnlyLater = () => shellRunsOnly(segs, k, targets, text) || shellRunsOnly(segs, k, spellings, text)
        // judged at the cwd and, after a cd that may have failed, at the old directory too (INSTRFILES1104 A)
        const read = withoutCommentMarks(text, segs, k, spellings)
        const judge = () => {
          const hits = text ? hitsIn(read, ctx) : []
          if (hits[0]) scriptDetail = { file: targets[0], name: hits[0].word }
          if (hits.some((h) => h.kind !== 'ancestor')) return true
          // The ancestor-only pass reads the text as shell (its cd followed). It holds only when a shell is what runs
          // the file; another interpreter changes directory in its own language, which this reading does not see.
          return hits.length > 0 && (!shellRunsOnlyJudge() || !ancestorOnlyHolds(text) || dirChangeInScript(text))
        }
        if (both(judge)) return true
        // ...and at every directory a later segment moves to before the file runs (`cd <dir> && sh s.sh`, Dani #2546):
        // a relative name in the script resolves there. A protected name there is denied; a directory on the way to
        // one counts only for a shell run (a file another program reads as data, a message the kanban tool sends,
        // names the install root's subdirectories without running them). A later cd that cannot be followed is read as
        // its inline form is (PATHGLOBSPLIT1105).
        const judgeLater = () => {
          const hits = text ? hitsIn(read, ctx) : []
          if (hits[0]) scriptDetail = { file: targets[0], name: hits[0].word }
          if (hits.some((h) => h.kind !== 'ancestor')) return true
          return hits.length > 0 && shellRunsOnlyLater() && (!ancestorOnlyHolds(text) || dirChangeInScript(text))
        }
        // GATEOPENFORMS1118: a later directory change that cannot be followed (`cd $D && sh s.sh`) is an unknown
        // directory: the text is read there as a command run after such a cd is (WRITEGATERELPATH1115)
        if ((laterCwds(k) ?? [null]).some((cwd) => atCwd(cwd, judgeLater))) return true
      }
      // The text a shell runs itself gets the same reading: its -c code, or, when it names no script file, its heredoc
      // and what is piped into it (`sh -c 'rm -rf scripts'` at the root removes a protected directory's parent).
      if (SHELL_RUNNERS.has(name)) {
        const ci = words.findIndex((w, i) => i > 0 && /^-[A-Za-z]*c[A-Za-z]*$/.test(w.value))
        const code = ci > 0 ? (words[ci + 1]?.value ?? '')
          : words.slice(1).every((w) => w.value.startsWith('-')) ? [pipedInText(k), ...seg.bodies].filter(Boolean).join('\n') : ''
        if (code && (taintedIn(code) || both(() => shellTextDenied(code)))) return true
      }
    }
    // UNKCWDEXTRACT1121: after a directory change the gate cannot follow, a target-less extract lands in an unknown
    // directory -- possibly the install root or scripts/ -- so it is denied in either branch below (fail closed, as
    // WRITEGATERELPATH1115 reads a relative word after such a cd); behind a wrapper and in a shell's code too (review N2, N3)
    if (words && words.length) {
      const bemenet = [pipedInText(segs.indexOf(seg)), ...seg.bodies].filter(Boolean).join('\n')
      if (extractDenied(words, bemenet, 0, [own, bemenet].join('\n'))) return true
    }
    // Pipe consumers: a stage that acts on names it reads from a pipe or a file (an xargs that runs a non-reader, a shell reading
    // stdin) in a cwd that reaches a protected place, or is lost: the names land there, and the gate cannot see them. It passes
    // only when its input provably names nothing: no pipe and no file input, or a literal printf / echo right before it.
    {
      const bBody0 = groupMarks(seg.own).body
      const armStart = caseArmStart[segs.indexOf(seg)]
      const bBody = armStart ? groupMarks(caseArmInner(bBody0, /^case\s/.test(bBody0)).cmd).body : bBody0 // `case x in a) (xargs rm)`: the arm's command, its subshell or brace taken off
      const bWords = (armStart ? null : words) ?? shellWords(bBody) ?? shellWords(bBody.replace(/\{\}/g, 'XARGSREPL'))
      let consumer = null
      let chdirReached = false
      let xargsCmd = null // the words the xargs runs (null: not read, judged as a writer)
      let xargsSplits = false // an xargs that splits on something else than blanks (-d X, -0, -E): a literal word is no bound on its names
      if (bWords && bWords.length) {
        const { rest: lead, chdirs } = unwrapRun(bWords)
        consumer = lead.length ? stdinConsumer(lead, commandName(lead), STDIN_FED_RX.test(seg.own)) : null
        if (consumer?.kind === 'xargs' && /^g?xargs$/.test(commandName(lead))) {
          xargsCmd = xargsParse(lead).cmd
          if (xargsCmd) xargsSplits = lead.slice(1, lead.length - xargsCmd.length).some((w) => XARGS_SPLIT_OPT_RX.test(w.value))
        }
        chdirReached = chdirs.some((d) => !d.startsWith('/') || /[$`~*?[{]/.test(d) || cwdReaches(d)) // `env -C DIR xargs …` runs in DIR
      } else if (!bWords) consumer = looseConsumer(groupMarks(seg.own).body)
      // the command xargs runs may change its own directory (`xargs env -C DIR rm`): its names land there, whatever the cwd is
      const innerReached = !!consumer && (consumer.chdirs ?? []).some((d) => !d.startsWith('/') || /[$`~*?[{]/.test(d) || cwdReaches(d))
      if (consumer && (ctx.cwdLost || chdirReached || innerReached || cwdReaches(ctx.cwd) || (!!ctx.altCwd && cwdReaches(ctx.altCwd)))) {
        const at = segs.indexOf(seg)
        // a file or a process substitution is input the gate cannot see. A heredoc or here-string under xargs is a list of names
        // nobody reads as names; under a shell it is code the gate reads itself, unless an expansion builds it at run time
        const heredoc = seg.own.includes('<<') || (seg.bodies?.length ?? 0) > 0
        const fileIn = consumer.fileArg || /(?<!<)<(?!<)/.test(seg.own)
          || ((consumer.kind === 'xargs' || consumer.kind === 'awk' || consumer.kind === 'interp') && heredoc)
          || (consumer.kind === 'shell' && seg.own.includes('<<<') && OPAQUE_RX.test(seg.own))
        // a template (xargs -I@ rm @) may place a name anywhere, so a literal feed is no exception there
        const literalFeed = !fileIn && !consumer.template && !innerReached && !xargsSplits && at > 0 && (segs[at - 1].sep === '|' || segs[at - 1].sep === '|&') && literalPrinter(segs[at - 1])
        // XARGSFEED: an xargs is denied when its names may be protected, or when they are output the gate cannot bound and
        // the program it runs changes the names it is handed; names under unprotected operands, and output it cannot bound
        // handed to a program that only reads or prints (docker inspect, ps, a script), go on to the rules below. A shell
        // that reads its code from stdin, and an xargs that runs in another directory, stay denied.
        if ((pipeIn[at] || fileIn) && !literalFeed) {
          if (xargsCmd === null || chdirReached || innerReached) return true // a shell, a parallel, words it cannot split
          // xargs splits and unquotes its input itself, so only a literal feed bounds the names a writer gets (above)
          if (xargsCmdWrites(xargsCmd, !!consumer.template)) return true
          if (feedClass(at, seg, consumer, heredoc, fileIn) === 'protected') return true
        }
      }
    }
    if (!rawHits.length && !usesTainted) {
      if (words && words.length && writesIntoCwd(words, name) && (cwdReaches(ctx.cwd) || (!!ctx.altCwd && cwdReaches(ctx.altCwd)))) return true
      moveCwd(ownMove, seg, ctx, cwdReaches)
      continue
    }
    if (!words || !words.length) return true
    // an output redirect onto a protected path (or onto a word built at run time)
    for (const r of words.redirects) {
      if (r.value === '/dev/null') continue
      if (both(() => ['exact', 'under', 'unresolved'].includes(classifyWord(r.value, ctx)))) return true
      if (usesTainted && /\$/.test(r.value)) return true
    }
    // an assignment carries the path to a later word (`F=<path>; cp x $F`): the
    // name is tainted, and a later segment that uses it is judged as naming it
    if (words.every((w) => ASSIGN_RX.test(w.value)) || /^(?:export|local|declare|readonly|typeset)$/.test(words[0].value)) {
      for (const w of words) {
        const m = /^([A-Za-z_]\w*)(?:\[[^\]]*\])?\+?=/.exec(w.value)
        if (m) tainted.add(m[1])
        else if (/^[^=]*[$`][^=]*=/.test(w.value)) return true // `export $x=<path>`: a name the shell computes
      }
      continue
    }
    // DBGATEEXPR1212 A1 (owner decision, Marveen 98247): the words of a python/node script-file run with quoted
    // arguments are read without the expression rule (classifyWord, ctx.scriptArgs). The script's own code is not seen
    // here anyway (the stated limit), and a word that is only an expansion already passes. Its redirect targets were
    // read above with the whole rule; inline code (-c, -e), a shell and a heredoc body stay strict.
    ctx.scriptArgs = !(seg.bodies?.length) && scriptFileRun(words, true)
    let hits
    try { hits = hitsBoth(dataResidue(view, words, name, { surface: 'security' })) } finally { ctx.scriptArgs = false }
    if (!hits.length && !usesTainted) { moveCwd(ownMove, seg, ctx, cwdReaches); continue } // only message data names it
    // GATENARROW1222: a reader behind `timeout`, `nice` or `flock` is that reader, unless the wrapper's own words (the lock
    // file it creates) name something
    const peeled = peelWrappers(words) ?? words
    const run = hitsBoth(words.slice(0, words.length - peeled.length).map((w) => w.value).join(' ')).length ? words : peeled
    const runName = run === words ? name : commandName(run)
    if ((READERS.has(runName) || isReadOnlyFsCommand(run, runName)) && ![name, runName].some((n) => redefinesName(cmd, n))) {
      // ...but not as the file list of a pipe into a program that acts on it (xargs rm)
      // SENDERSTDIN: when every hit is only a directory on the way (a `.` in prose), a sender stage takes the text as
      // its request body, so it counts as a stage that only reads (the stages after it are still judged)
      const sendersRead = !usesTainted && hits.every((h) => h.kind === 'ancestor')
      if (((seg.sep === '|' || seg.sep === '|&') && !restOfPipeOnlyReads(segs, segs.indexOf(seg), sendersRead))
        || (grpEnd !== undefined && !restOfPipeOnlyReads(segs, grpEnd, sendersRead))) return true
      moveCwd(ownMove, seg, ctx, cwdReaches)
      continue
    }
    if (name === 'git' && gitIsRead(words)) continue
    // PLUGINCODEWRITE1104: a `cp` whose DESTINATION (its last operand) is no protected path only reads the protected
    // sources it names (copying a shared skill into one's own directory). A link-making or target-directory flag
    // (-l, -s, -t, --link, --symbolic-link, --target-directory) keeps the deny: the copy would share the protected file.
    if (!usesTainted && name === 'cp' && cpOnlyReadsProtected(words, ctx)) { moveCwd(ownMove, seg, ctx, cwdReaches); continue }
    const hitWords = new Set(hits.map((h) => h.word))
    if (!usesTainted && isExecOf(words, name, hitWords)) continue
    if (!usesTainted && hits.every((h) => h.kind === 'ancestor') && !DIR_CHANGERS.has(name) && !both(() => changesDirBehind(words, ctx))) continue
    return true
  }
  // (A path inside a $(...) is not lost to the parser: keepSubst above keeps
  // that substitution as written, and its segment then fails to parse.)
  return false
}

// Native file tools: the target, resolved against the payload cwd.
export function fileToolDeny(toolInput, opts = {}) {
  const raw = String(toolInput?.file_path ?? toolInput?.notebook_path ?? '')
  if (!raw) return null
  if (nameForms(raw).some((f) => DB_FILE_NAME_RX.test(f))) return 'db'
  const ctx = { root: opts.root ?? INSTALL_ROOT, cwd: opts.cwd ? resolve(String(opts.cwd)) : process.cwd(), subAgent: opts.subAgent === true, projectDir: opts.projectDir ?? null, configDir: opts.configDir ?? null, env: opts.env ?? undefined }
  const c = classifyWord(raw, ctx)
  return c === 'exact' || c === 'under' || c === 'unresolved' ? 'install-file' : null
}

// `claude mcp add|add-json|add-from-claude-desktop|remove` (ENVRELAXMCPCFG1104, Dani 68088, Samu 68092): the CLI
// writes an MCP server list itself, so no path appears in the command. A sub-agent may not run it, for any --scope;
// the main agent may. The invocation is found by the child-claude guard's own parser (a `claude` at a segment's start,
// after env assignments and wrappers). Not seen (stated limit, Dani 68129): a `claude` not at a segment's start --
// started from a script, inside `bash -c`/`sh -c`, through `xargs`, as `$(which claude)` or from a variable
// (`C=claude; $C`) -- or as `npx @anthropic-ai/claude-code`. The same class holds for the other text gates; the
// shell-code recursion is separate, wider work.
const CLAUDE_MCP_WRITE_SUBS = new Set(['add', 'add-json', 'add-from-claude-desktop', 'remove'])
export function claudeMcpListWrite(command) {
  return claudeInvocations(String(command ?? '')).some((args) => {
    const i = args.indexOf('mcp')
    return i >= 0 && CLAUDE_MCP_WRITE_SUBS.has(args[i + 1])
  })
}

// `claude plugin|plugins ...` (PLUGINCODEWRITE1104, Samu 68214 D4): an ALLOWLIST, so an alias or a later subcommand is
// denied too. A sub-agent may run only `list`, `validate`, `marketplace list` and any `-h`/`--help`; everything else
// (install, uninstall, enable, disable, update, marketplace add/remove/update, ...) is denied, also with a throwaway
// CLAUDE_CONFIG_DIR (the tmp dir can be a symlink onto a guarded tree in the same command: a conditional allow would
// be a TOCTOU; the main agent runs such a probe, Samu 68247). Also a `claude` started with `--plugin-dir` or with a
// `--settings` that names plugins or marketplaces loads code the gate never saw. Same parser and the same stated
// limit as claudeMcpListWrite (a `claude` not at a segment's start is not seen).
const CLAUDE_PLUGIN_READS = new Set(['list', 'validate'])
export function claudePluginWrite(command) {
  return claudeInvocations(String(command ?? '')).some((args) => {
    if (args.some((a) => a === '--plugin-dir' || a.startsWith('--plugin-dir='))) return true
    const si = args.findIndex((a) => a === '--settings' || a.startsWith('--settings='))
    if (si >= 0) {
      const v = args[si].startsWith('--settings=') ? args[si].slice(11) : (args[si + 1] ?? '')
      if (/enabledPlugins|extraKnownMarketplaces|pluginDirs?/.test(v) || !v) return true
    }
    const i = args.findIndex((a) => a === 'plugin' || a === 'plugins')
    if (i < 0) return false
    const rest = args.slice(i + 1)
    if (rest.includes('-h') || rest.includes('--help')) return false
    const sub = rest.find((a) => !a.startsWith('-'))
    if (!sub) return false // `claude plugin` alone prints help
    if (CLAUDE_PLUGIN_READS.has(sub)) return false
    if (sub === 'marketplace') {
      const sub2 = rest.slice(rest.indexOf('marketplace') + 1).find((a) => !a.startsWith('-'))
      return sub2 !== 'list'
    }
    return true
  })
}

// KEYCHAINCREDWRITE1201 (Dani, the macOS pair of SHAREDCREDWRITE1201): on macOS the main agent's Claude login lives in
// the Keychain item "Claude Code-credentials" (a CLAUDE_CONFIG_DIR's own item: "Claude Code-credentials-<hash>"). A
// sub-agent or a worker that adds, updates or deletes it, or changes who may read it, logs the main agent out or puts a
// login of its own choosing in its place. Denied for them: the generic-password WRITE verbs of `security` when the
// service is that login's (prefix, any case), missing (a delete without -s matches the first item of the account) or not
// a literal (a variable, a substitution), and a `security` that reads its commands from stdin (-i, -p: the gate cannot see
// them). The read verbs (find-generic-password: the fleet's auth diagnostics) and every other service stay free; the
// fleet's own add/delete-generic-password calls name other services (measured 2026-12-01 on 30 days of transcripts). The
// dashboard's clearWorkerKeychainEntry is no tool call. Not covered (stated limit): the keychain search list and the
// default keychain (list-keychains -s, default-keychain -s), which the codesign recipes set, and a `security` started
// from a script.
const KEYCHAIN_WRITE_VERBS = new Set(['add-generic-password', 'delete-generic-password', 'set-generic-password-partition-list'])
const CLAUDE_LOGIN_SERVICE_RX = /^claude code-credentials/i
// A segment the shell-word parser cannot split (a redirect tail, a nested quote): quote-aware rough words, each marked
// when an expansion builds it, so the same service rule below reads it.
function roughWords(seg) {
  return (seg.match(/"(?:\\.|[^"\\])*"|'[^']*'|[^\s"']+(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s"']*)*/g) ?? [])
    .map((t) => ({ value: t.replace(/^["']|["']$/g, '').replace(/(?<=\S)["'](?=\S)/g, ''), dollar: /[$`]/.test(t) && !/^'[^']*'$/.test(t) }))
}
// `security -i` / `-p` reads its commands from stdin. It passes only when that stdin is a pipe from a literal printf or
// echo (no expansion) and the whole command never names the login's service; a file, a heredoc that names it, a
// variable or a command's output is input the gate cannot read.
function keychainStdinSafe(text) {
  if (/claude\s*code-credentials/i.test(text.replace(/["'\\]/g, ''))) return false
  const m = /(?:^|[;&(]|\|\|)\s*(?:printf|echo)\s+([^|;&]*)\|\s*(?:\/usr\/bin\/)?security\s+-[a-z]*[ip]/.exec(text)
  return !!m && !/[$`]/.test(m[1]) && !/(?<!<)<(?!<)/.test(text)
}
export function keychainLoginWrite(command) {
  const text = String(command ?? '')
  if (!/s['"\\]*e['"\\]*c['"\\]*u['"\\]*r['"\\]*i['"\\]*t['"\\]*y/.test(text)) return false
  // A heredoc body is data here (a shell that reads one is judged as shell code by decide()); unsplittable: every line
  const segs = shellSegments(text)?.map((s) => s.own) ?? splitSegments(text)
  for (const seg of segs) {
    let words = shellWords(seg) ?? roughWords(seg)
    while (words.length && ROUGH_CONTROL.has(words[0].value)) words = words.slice(1)
    let rest = unwrapRun(words).rest
    if (rest.length && commandName(rest) === 'xcrun') {
      // xcrun [--sdk X | --toolchain X | -flags] security ...
      rest = rest.slice(1)
      while (rest.length && rest[0].value.startsWith('-')) rest = rest.slice(/^--?(?:sdk|toolchain)$/.test(rest[0].value) ? 2 : 1)
    }
    if (!rest.length || commandName(rest) !== 'security') continue
    let i = 1
    let verb = ''
    for (; i < rest.length; i++) {
      const v = rest[i].value
      if (v === '-i' || v === '-p' || /^-[hlqv]*[ip]/.test(v)) { if (keychainStdinSafe(text)) break; return true } // commands from stdin
      if (v.startsWith('-')) continue
      verb = v
      break
    }
    if (!KEYCHAIN_WRITE_VERBS.has(verb)) continue
    // every service the call names: none, an opaque one, or the login's is a deny
    const services = []
    const args = rest.slice(i + 1)
    for (let k = 0; k < args.length; k++) {
      const w = args[k]
      let val = null
      if (w.value === '-s' || w.value === '--service') { val = args[k + 1] ?? { value: '', dollar: false }; k++ }
      else if (w.value.startsWith('-s') && w.value.length > 2 && !w.value.startsWith('--')) val = { value: w.value.slice(2), dollar: w.dollar }
      else if (w.value.startsWith('--service=')) val = { value: w.value.slice(10), dollar: w.dollar }
      if (val !== null) services.push(val)
    }
    if (!services.length) return true
    // \u0000: the marker the segmenter leaves for a plain $(cmd)
    if (services.some((s) => s.dollar || /[$`\u0000]/.test(s.value) || CLAUDE_LOGIN_SERVICE_RX.test(s.value.trim()))) return true
  }
  return false
}

// The dashboard-user break-glass CLI (DASHUSERGATE1123): reset-password, add, remove, totp:off, sessions:clear and
// security:reset write dashboard_users / auth_sessions / device_keys / store/.dashboard-totp.json, and ask for no proof
// but being on the machine. The SQL and the file rules never see them (the statements live in the CLI's own code), so
// an agent, or an injected prompt, could set the owner's password or turn off the second factor and sign in as the
// owner. For EVERY agent an ALLOWLIST: only `list` (a read), no command at all and the help pass; the owner's own
// terminal stays the way back (docs/dashboard-auth-recovery.md). Every spelling of the CLI counts: the package script
// (`npm|pnpm|yarn|bun ... dashboard-user`, also behind xargs or docker exec), and its files (scripts/dashboard-user.ts,
// src/dashboard-user-cli.ts, dist/dashboard-user-cli.js) under any runner (tsx, npx, node, docker compose exec), in a
// command substitution and in shell code (decide() recurses into it). A reader of the files (cat, grep, sed -n, git) is
// not a run. A verb that is a path (`cp ... /tmp/x.ts`) is not a CLI verb; one with a glob, brace or substitution
// character, or from a variable, denies. The CLI's file is any word whose last path part starts with "dashboard-user"
// (no extension, another one, a glob or brace tail) when it is a path or follows a JS runner; the package script is the
// exact name; a script name from a variable after a runner, in a command that names the CLI, counts as the CLI
// (DASHUSERGATE2-1213, Samu 42036). Every name test reads the word as the shell hands it over (quotes and backslashes
// gone), lower-cased, as the host's file system ignores case; a pattern anywhere in the file word's last part counts
// when it can match one of the CLI's file names, and an ANSI-C quoted word after a runner reads like a variable
// (Samu 42058). The stated limit, as for every rule here: a script file that runs the CLI, or a name
// built at run time (a variable set outside the command), passes.
const DASHBOARD_USER_PKG_RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'npx'])
const DASHBOARD_USER_JS_RUNNERS = new Set(['node', 'tsx', 'ts-node', 'deno', 'bun'])
const DASHBOARD_USER_READS = new Set(['list'])
const DASHBOARD_USER_OPEN_RX = /[{}*?[\]$`]/
// DASHUSERGATE2-1213 (Samu 42058): the names a pattern in the file word is measured against, and the cheap first look
// (the name in the text without quotes and backslashes, lower-cased; or a JS runner with a pattern character).
const DASHBOARD_USER_FILES = ['dashboard-user', 'dashboard-user-cli'].flatMap((n) => [n, `${n}.ts`, `${n}.js`])
const DASHBOARD_USER_GLOB_RX = /[*?[\]{}]/
// a pattern character or an ANSI-C quote ($'...') can spell the name without its letters in a row
const DASHBOARD_USER_SPELL_RX = /[*?[\]{}]|\$'/
const DASHBOARD_USER_RUNNER_TEXT_RX = /(^|[^\w.-])(node|tsx|ts-node|deno|bun|npm|pnpm|yarn|npx)(?![\w.-])/
// A pattern's last part as a regular expression: * and a brace part any run, ? and a bracket part one character.
function dashboardUserGlobNamesCli(last) {
  let rx = ''
  for (let i = 0; i < last.length; i++) {
    const c = last[i]
    const close = c === '[' ? last.indexOf(']', i + 1) : c === '{' ? last.indexOf('}', i + 1) : -1
    if (c === '*') rx += '.*'
    else if (c === '?') rx += '.'
    else if (close > i) { rx += c === '[' ? '.' : '.*'; i = close }
    else rx += c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
  }
  const re = new RegExp(`^${rx}$`)
  return DASHBOARD_USER_FILES.some((n) => re.test(n))
}
function dashboardUserCliWord(rest, w, i, textNames) {
  // the word as the shell hands it over (quotes and backslashes gone), lower-cased: the host's file system ignores case
  const last = lastPart(w.value).toLowerCase()
  const before = rest.slice(0, i).map((p) => lastPart(p.value).toLowerCase())
  const afterJs = before.some((p) => DASHBOARD_USER_JS_RUNNERS.has(p))
  // a script name with an ANSI-C quote ($'\x62', not decoded by the word reader), or from a variable in a command that
  // names the CLI, also inside double quotes ("$(...)", marked dqDollar): read as the CLI (the verb rule decides)
  if ((w.ansi || ((w.dollar || w.dqDollar) && textNames)) && (afterJs || before.some((p) => DASHBOARD_USER_PKG_RUNNERS.has(p)))) return true
  const literal = last.startsWith('dashboard-user')
  if (!literal) {
    // a pattern counts only in the script's place (the first word after the last JS runner that is not an option): an
    // argument made only of a pattern ({a,b}, *) would match every name
    if (!DASHBOARD_USER_GLOB_RX.test(last) || !dashboardUserGlobNamesCli(last)) return false
    let runner = -1
    for (let j = i - 1; j >= 0; j--) if (DASHBOARD_USER_JS_RUNNERS.has(before[j])) { runner = j; break }
    return runner >= 0 && rest.findIndex((p, j) => j > runner && !p.value.startsWith('-')) === i
  }
  if (w.value.includes('/')) return true
  if (afterJs) return true
  return last === 'dashboard-user' && before.some((p) => DASHBOARD_USER_PKG_RUNNERS.has(p))
}
export function dashboardUserWrite(command, depth = 0) {
  const text = String(command ?? '')
  const flat = text.toLowerCase().replace(/["'\\]/g, '')
  const named = flat.includes('dashboard-user')
  if (!named && !(DASHBOARD_USER_SPELL_RX.test(text) && DASHBOARD_USER_RUNNER_TEXT_RX.test(flat))) return false
  if (depth < SHELL_CODE_DEPTH && liveSubstitutions(text).some((inner) => dashboardUserWrite(inner, depth + 1))) return true
  const segs = shellSegments(text, { surface: 'security' }) ?? splitSegments(text).map((own) => ({ own }))
  return segs.some(({ own }) => {
    const { rest } = unwrapRun(wordsOf(own))
    const name = segCommand(rest)
    if (!name || name === 'git' || isReadOnlyFsCommand(rest, name)) return false
    const at = rest.findIndex((w, i) => dashboardUserCliWord(rest, w, i, named))
    if (at < 0) return false
    const verb = rest.slice(at + 1).find((w) => !w.value.startsWith('-'))
    if (!verb) return false
    if (verb.dollar || verb.dqDollar || DASHBOARD_USER_OPEN_RX.test(verb.value)) return true
    return /^[\w:-]+$/.test(verb.value) && !DASHBOARD_USER_READS.has(verb.value)
  })
}

// --- MCP tools (MCPWRITEGATE1104) -------------------------------------------------------------------------------
// An MCP tool reaches local paths through its own arguments (mcp-file-targets.mjs names them). Each one is judged on
// this gate's own engine:
//   a written file              -- as the native Write branch judges its file_path (fileToolDeny);
//   a mover's path, or a directory a file lands in under a name the call does not fix
//                               -- also when it is a protected path's ANCESTOR (a whole tree moves; an unnamed file
//                                  can land on a protected name). Unlike classifyWord's own ancestor rule, this one
//                                  is not limited to the install root: ~/.gitconfig and ~/.claude.json count too.
// A relative path is measured against the payload cwd AND the project dir: an MCP server resolves it against the cwd
// it was started in, which the Bash tool's `cd` does not move. Either one landing on a protected path denies.
// The 'other' class (read, send) is judged for a SUB-AGENT only, and only as a file (D1, Samu 68033).

// Is `raw`, as a directory or a moved tree, a protected path, inside one, or above one?
function dirTargetDeny(raw, opts) {
  if (nameForms(raw).some((f) => DB_FILE_NAME_RX.test(f))) return 'db'
  const ctx = { root: opts.root ?? INSTALL_ROOT, cwd: opts.cwd ? resolve(String(opts.cwd)) : process.cwd(), subAgent: opts.subAgent === true, projectDir: opts.projectDir ?? null, configDir: opts.configDir ?? null, env: opts.env ?? undefined }
  const c = classifyWord(raw, ctx)
  if (c) return 'install-file' // exact, under, unresolved, or an ancestor inside the root
  const w = String(raw)
  const abs = resolve(ctx.cwd, w === '~' || w.startsWith('~/') ? expandHome(w === '~' ? '~/' : w) : w)
  const key = pathKey(abs)
  const { list } = installTargets(ctx.root, ctx.subAgent, ctx.projectDir, ctx.configDir)
  for (const t of list) {
    if (t.pattern) {
      if (ownedByCaller(t, key)) continue
      // agents/*/x: the directory is the pattern's parent or above it (one `*` per segment)
      for (let i = 0; i < key.length; i++) {
        const K = normalizePathSegments(key[i])
        const T = normalizePathSegments(t.key[i] ?? t.key[0])
        if (K.length < T.length && K.every((seg, x) => T[x] === '*' ? seg !== '' : T[x] === seg)) return 'install-file'
      }
      continue
    }
    if (sameKey(key, t.key) || underKey(t.key, key)) return 'install-file'
  }
  return null
}

function mcpVerdict(m, opts) {
  const cwd = opts.cwd ? resolve(String(opts.cwd)) : process.cwd()
  const bases = [...new Set([cwd, opts.projectDir ? resolve(String(opts.projectDir)) : null].filter(Boolean))]
  let worst = null
  for (const t of m.targets) {
    for (const base of bases) {
      const o = { ...opts, cwd: base }
      const r = m.cls === 'other' ? fileToolDeny({ file_path: t.path }, o)
        : t.dir ? dirTargetDeny(t.path, o) // a mover's paths come marked dir (mcp-file-targets.mjs)
        : fileToolDeny({ file_path: t.path }, o)
      if (r === 'db') return 'db'
      if (r) worst = r
    }
  }
  // A base INSIDE a guarded directory (Dani 68255): there every bare name is a path into it, so the bare leaves the
  // classifier left out are judged as files too. Outside one (the usual case) this costs nothing.
  if (m.bare?.length) {
    for (const base of bases) {
      const ctx = { root: opts.root ?? INSTALL_ROOT, subAgent: opts.subAgent === true, projectDir: opts.projectDir ?? null, configDir: opts.configDir ?? null, env: opts.env ?? undefined }
      const key = pathKey(base)
      if (!installTargets(ctx.root, ctx.subAgent, ctx.projectDir, ctx.configDir).list.some((t) => t.dir
        && (t.pattern ? ['exact', 'under'].includes(patternRel(key, t)) : underKey(key, t.key)))) continue
      for (const b of m.bare) {
        const r = fileToolDeny({ file_path: b }, { ...opts, cwd: base })
        if (r === 'db') return 'db'
        if (r) worst = r
      }
    }
  }
  return worst
}

// GDRIVELOCALPATHSECRET1219 (Marveen 105392, Dani 47488): the local files no uploader may send off the machine, for
// EVERY caller (the main session reads the most foreign text), and with no approval path: this gate reads no approval,
// so a valid one for the same call changes nothing here. The set is wider than the Read() rules it covers (the drift
// test in src/__tests__/mcp-upload-secret-gate.test.ts holds every Read() path of src/web/agent-scaffold.ts inside it):
//   - the install's whole store/ and everything under it: it holds the tokens, the vault key, the rotation backups
//     (.claude-oauth-token.bak.rotation.*), agent-tokens/ and the files no name list knows yet; nothing to deliver
//     lives there (deliverables are under workspace/ and agents/*/work);
//   - the Read() floor: ~/.ssh, ~/.aws, ~/.gnupg, and a .env (or .env.*) by name anywhere;
//   - the sub-agent Read() names under any store/ directory (the //**/store/<name> form);
//   - a Claude login (.credentials.json in any config dir), the gh, gcloud and docker logins, the product's Google
//     logins (~/.gmail-mcp, ~/.config/google-drive-mcp, ~/.config/google-calendar-mcp, the service-account key
//     ~/.config/marveen/google-service-account.json), and by name .claude.json (and its .claude.json.* backups: the
//     MCP servers' env keys live there, Dani 47533), .git-credentials,
//     .netrc, .npmrc, .pypirc, gcp-oauth.keys.json and private key files.
// Judged on the real path (a symlink or a "..", the deepest existing ancestor resolved) AND on the given spelling, from
// the payload cwd, the project dir and the install root (a relative source is relative to the SERVER's cwd, which this
// gate cannot see). Stated limit: a path rule cannot see a COPY of a secret under a free name.
// the product's own Google logins (src/google-api.ts, the Gmail and Drive MCP token dirs) and the gcloud and docker
// logins too (Dani 47499); a file entry is matched exactly, a directory with everything under it
const SECRET_HOME_DIRS = ['.ssh', '.aws', '.gnupg', join('.config', 'gh'), '.gmail-mcp', join('.config', 'google-drive-mcp'),
  join('.config', 'google-calendar-mcp'), join('.config', 'gcloud'), join('.docker', 'config.json'),
  join('.config', 'marveen', 'google-service-account.json')]
// GSECRETLOCALLIST1220: the secret folders only this machine has, from store/upload-secret-folders.json,
// {"folders": [{"path": "<absolute>", "note"?}]}. It only ADDS to the set above: a missing or unreadable file, another
// shape, or a row whose path is not an absolute path adds nothing, and the rows beside a bad one still count. Their
// names stay out of the repo, so the deny text names the list, not the folder.
function localSecretDirs(root) {
  const rows = readJsonFile(join(root, 'store', 'upload-secret-folders.json'))?.folders
  return (Array.isArray(rows) ? rows : []).map((e) => e?.path).filter((p) => typeof p === 'string' && isAbsolute(p))
}
const SECRET_STORE_NAMES = new Set(['.dashboard-totp.json', '.vault-key', '.vault-key.migrated', '.inbound-sig-key', '.slack-config-rescue.json'])
const SECRET_NAME_RX = /^(?:\.env(?:\..*)?|\.credentials\.json|\.claude\.json(?:\..*)?|\.git-credentials|\.netrc|\.npmrc|\.pypirc|gcp-oauth\.keys\.json|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|.*\.(?:pem|p12|pfx))$/i
function secretForms(abs) {
  // pathKey resolves the deepest existing ancestor natively: given the raw spelling, a ".." after a symlink is read
  // from the link's target, as the OS reads it
  return [...new Set([...pathKey(abs), ...nameForms(abs)])]
}
function isSecretForm(f, roots) {
  if (SECRET_NAME_RX.test(basename(f))) return true
  const parts = f.split('/')
  if (parts.length >= 2 && parts[parts.length - 2].toLowerCase() === 'store' && SECRET_STORE_NAMES.has(basename(f).toLowerCase())) return true
  return roots.some((d) => f === d || f.startsWith(d + '/'))
}
export function uploadSourceIsSecret(raw, opts = {}) {
  const w = String(raw ?? '').trim()
  if (!w) return false
  const root = resolve(String(opts.root ?? INSTALL_ROOT))
  const roots = [...new Set([join(root, 'store'), ...SECRET_HOME_DIRS.map((d) => join(homedir(), d)), ...localSecretDirs(root)]
    .flatMap((d) => [...pathKey(d), ...nameForms(d)]))]
  const bases = [...new Set([opts.cwd, opts.projectDir, root].filter(Boolean).map((b) => resolve(String(b))))]
  for (const base of bases) {
    const given = w === '~' || w.startsWith('~/') ? expandHome(w === '~' ? '~/' : w) : w
    // the raw join keeps a ".." for the OS to read (realpathSync.native); resolve() reads it lexically
    const raws = [isAbsolute(given) ? given : `${base}/${given}`, resolve(base, given)]
    for (const a of raws) if (secretForms(a).some((f) => isSecretForm(f, roots))) return true
  }
  return false
}

export function mcpDecision(toolName, toolInput, opts = {}) {
  const m = mcpFileTargets(toolName, toolInput)
  if (!m) return null
  if (m.dbNamed) return { deny: true, reason: 'db' } // the DB by name, any class, any caller (as the native tools)
  // GDRIVELOCALPATHSECRET1219: before the class rules and for both callers; an input not read to the end is a deny
  if (m.uploader && m.truncated) return { deny: true, reason: 'mcp-secret-upload' }
  if (m.uploader && m.uploads.some((p) => uploadSourceIsSecret(p, opts))) return { deny: true, reason: 'mcp-secret-upload' }
  if (m.cls !== 'other' && (m.missingPath || m.truncated)) return { deny: true, reason: 'mcp-path' }
  if (m.cls === 'other' && opts.subAgent !== true) return { deny: false }
  const r = mcpVerdict(m, opts)
  if (!r) return { deny: false }
  if (r === 'db') return { deny: true, reason: 'db' }
  if (opts.subAgent === true && !mcpVerdict(m, { ...opts, subAgent: false })) return { deny: true, reason: 'mcp-subagent-file' }
  return { deny: true, reason: 'mcp-install-file' }
}

// READERRUNGAP1212 (from #3500): a reader, a rebound name or a script glob that RUNS a program of the caller's choosing on
// the files it is given. The segment engines judge rg, less and cat as readers, so a run hidden behind one of them passed:
//   - rg with a program option (`--pre`, `--hostname-bin`, or a RIPGREP_CONFIG_PATH the command sets), or with `-z` under a
//     PATH (or zsh path) the command sets: rg runs it, and with no path operand (or one that is the install or an ancestor) it searches
//     the install;
//   - less/more under a preprocessor, key file or option string the command sets (LESS, MORE, LESS_IS_MORE, LESSOPEN,
//     LESSCLOSE, LESSKEY*, a HOME or XDG_CONFIG_HOME that moves the default key file, a default key file it names, `-k`,
//     `--lesskey*` and its abbreviations);
//   - `hash -p PROG NAME...`, zsh's `hash NAME=PROG` or zsh's `commands[NAME]=PROG` binding a name to anything but that
//     name's own system program;
//   - a written script run through a glob, a brace group or a run-time name (`sh dir/*.sh`, `sh dir/{a,b}.sh`, `. dir/*.sh`,
//     `dir/*.sh`, `sh $(...)`).
// The triggers are read from the gate's own words of each segment (shellSegments + shellWords): a quoted or backslashed
// program name is the same name, and a heredoc body, a quoted message or an echo argument is data, never a trigger
// (#3500 matched the raw text both ways). A trigger alone denies nothing: the command must also name the database or an
// install target (the gate's own reading, a glob included), or, for rg, search the install from its cwd or an operand.
// Fail closed: a segment the word parser cannot read is read loosely, an unreadable hash -p entry is a rebinding, and an
// install reading that throws counts as a hit. Stated limit: it is no shell; a form split over two tool calls, or a
// name built at run time outside these shapes, is not seen here (as elsewhere in the text gates). A PATH set before a plain
// reader is not judged (PATHREADER1213: judging it gave 17 false denials on the fleet replay).
const DB_REF_RX = /claudeclaw\.db(?:-wal|-shm|-journal)?(?![\w.-])/i
const DB_NAMES = ['claudeclaw.db', 'claudeclaw.db-wal', 'claudeclaw.db-shm', 'claudeclaw.db-journal']
const PAGERS = new Set(['less', 'more'])
const LESS_RUN_VAR_RX = /^(?:LESS|MORE|LESS_IS_MORE|LESSOPEN|LESSCLOSE|LESSKEY|LESSKEYIN|LESSKEY_SRC|LESSKEY_CONTENT|HOME|XDG_CONFIG_HOME)(?:=|$)/
// less's default key files (less 668: ~/.lesskey, $XDG_CONFIG_HOME/lesskey, ~/.config/lesskey, the system sysless): a command
// that names one beside a pager may have written it first
const LESS_KEY_FILE_RX = /(?:^|\/)(?:\.lesskey|lesskey|\.less|sysless|syslesskey)$/
// a k ANYWHERE in a pager word that starts with `-`: less 668 reads a cluster on past numbers, `$`-closed values, `~`, `+`,
// `?` and spaces, and a long option on past `=value` and a space, so no class can follow it; every key-file path (-k,
// --lesskey-file, --lesskey-src, --lesskey-content) holds a k in that word, so any k fails closed (--no-keypad, a k in a
// prompt text included). less also takes a long option name in capitals, so the k is matched in either case (-K included).
// A value given as its own word (-P 'x$k') starts with no `-`: less does not read it as options
const LESS_RUN_OPT_RX = /^-[\s\S]*k/i
const RG_RUN_VAR_RX = /^RIPGREP_CONFIG_PATH(?:=|$)/
// rg's options that name a program it runs (ripgrep 15: the preprocessor, and the hostname program it runs at start)
const RG_RUN_OPT_RX = /^--(?:pre|hostname-bin)(?:=|$)/
const PATH_SET_RX = /^(?:PATH(?:\+?=|$)|path(?:\[[^\]]*\])?\+?=)/
// 2. zsh's `commands` table is the hash table: `commands[NAME]=PROG`, `commands=(...)`, `commands+=(...)`
const ZSH_COMMANDS_RX = /^commands(?:\[[^\]]*\])?\+?=/
const ZSH_ASSIGN_WORD_RX = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/
const DECLARE_NAMES = new Set(['export', 'typeset', 'declare', 'local', 'readonly', 'integer', 'float'])
const WRITE_PROGRAMS = new Set(['tee', 'dd', ...COPY_PROGRAMS])
// rg's options that take a value (ripgrep 15 --help), so its path operands can be told from the pattern
const RG_SHORT_ARG = new Set([...'efEmjgdtTABCMr'])
const RG_LONG_ARG = new Set(['regexp', 'file', 'pre', 'pre-glob', 'dfa-size-limit', 'encoding', 'engine', 'max-count',
  'regex-size-limit', 'threads', 'glob', 'iglob', 'ignore-file', 'max-depth', 'max-filesize', 'type', 'type-not', 'type-add',
  'type-clear', 'after-context', 'before-context', 'color', 'colors', 'context', 'context-separator',
  'field-context-separator', 'field-match-separator', 'hostname-bin', 'hyperlink-format', 'max-columns', 'path-separator',
  'replace', 'sort', 'sortr', 'generate'])
// the rg at words[at]: its path operands, and whether it names none (it then searches its cwd)
function rgOperands(words, at) {
  let pattern = false // the pattern came from -e/-f, or --files/--type-list take none
  const pos = []
  for (let i = at + 1; i < words.length; i++) {
    const v = String(words[i].value)
    if (v === '--') { pos.push(...words.slice(i + 1)); break }
    if (v.startsWith('--')) {
      const eq = v.indexOf('=')
      const name = v.slice(2, eq < 0 ? undefined : eq)
      if (name === 'regexp' || name === 'file' || name === 'files' || name === 'type-list') pattern = true
      if (eq < 0 && RG_LONG_ARG.has(name)) i++
      continue
    }
    if (v.startsWith('-') && v !== '-') {
      for (let k = 1; k < v.length; k++) {
        if (v[k] === 'e' || v[k] === 'f') pattern = true
        if (RG_SHORT_ARG.has(v[k])) { if (k === v.length - 1) i++; break }
      }
      continue
    }
    pos.push(words[i])
  }
  const paths = pattern ? pos : pos.slice(1)
  return { paths, none: !paths.length }
}
// a hash -p word the gate cannot read as a literal name
const runtimeName = (w) => !!w && (w.dollar || w.dqDollar || w.star || /[*?[$`\u0000]/.test(String(w.value)))
// a word that names its file only at run time: an unquoted glob (not the `[` / `[[` test command), or a command
// substitution. A plain variable is not one: a definite one is already substituted, and an assigned-at-run-time one in
// every `bash "$f"` would deny the fleet's everyday loops (replay: the stated limit instead).
const realGlob = (w) => !!w && !!w.star && w.value !== '[' && w.value !== '[[' && /[*?]|\[[^\]]+\]/.test(String(w.value))
const scriptAtRunTime = (w) => !!w && (realGlob(w) || /\$\(|`|\u0000/.test(String(w.value)))
// `hash -p PROG NAME...`: true when a NAME may now run another program than its own system binary
function hashRebinds(rest) {
  let prog
  let i = 1
  for (; i < rest.length; i++) {
    const v = String(rest[i].value)
    if (v === '--') { i++; break }
    if (!v.startsWith('-') || v === '-') break
    const p = v.indexOf('p', 1)
    if (p < 0) continue
    prog = p + 1 < v.length ? { ...rest[i], value: v.slice(p + 1) } : rest[++i]
  }
  // zsh's own form: `hash NAME=PROG ...` (bash refuses it; the Bash tool's shell here is zsh)
  if (prog === undefined) return rest.slice(i).some((w) => {
    const v = String(w.value)
    const eq = v.indexOf('=')
    if (eq <= 0) return false
    const target = { ...w, value: v.slice(eq + 1) }
    return runtimeName(w) || !target.value || commandName([target]) !== v.slice(0, eq)
  })
  const names = rest.slice(i)
  if (!prog || !names.length || runtimeName(prog)) return true
  return names.some((n) => runtimeName(n) || commandName([prog]) !== n.value)
}
// words[i] assigns zsh's `commands` table (an assignment before the command word, or a declare operand) and binds a name to
// anything but that name's own system program; an array form or an entry the gate cannot read is a rebinding
function zshCommandsRebinds(words, i) {
  const before = words.slice(0, i)
  const assigning = before.every((w) => ZSH_ASSIGN_WORD_RX.test(String(w.value))) || (before.length > 0 && DECLARE_NAMES.has(wordName(before[0])))
  if (!assigning) return false
  const m = /^commands\[([^\]]*)\]=(.*)$/s.exec(String(words[i].value))
  if (!m) return true
  const target = { ...words[i], star: false, value: m[2] }
  return !m[1] || !m[2] || runtimeName(target) || commandName([target]) !== m[1]
}
// the script a shell or source/. runs is a glob or a run-time name (a `-c` code word is judged as shell code elsewhere)
function globScriptRun(rest) {
  const name = wordName(rest[0])
  if (realGlob(rest[0])) return true // the glob itself is the command word: its first match runs
  if (name === 'source' || name === '.') return scriptAtRunTime(rest[1])
  if (!SHELLS_ALL.has(name)) return false
  let i = 1
  for (; i < rest.length; i++) {
    const v = String(rest[i].value)
    if (v === '--') { i++; break }
    if (/^-[A-Za-z]*c/.test(v)) return false
    if (/^[-+]o$|^[-+]O$/.test(v)) { i++; continue }
    if (!/^[-+]/.test(v) || v === '-') break
  }
  return scriptAtRunTime(rest[i])
}
// rg's -z / --search-zip: it then runs the decompressors it finds on PATH
function rgSearchesZip(words, at) {
  for (let i = at + 1; i < words.length; i++) {
    const v = String(words[i].value)
    if (v === '--') break
    if (v === '--search-zip') return true
    if (v.startsWith('--')) { if (!v.includes('=') && RG_LONG_ARG.has(v.slice(2))) i++; continue }
    if (v.startsWith('-') && v !== '-') {
      for (let k = 1; k < v.length; k++) {
        if (v[k] === 'z') return true
        if (RG_SHORT_ARG.has(v[k])) { if (k === v.length - 1) i++; break }
      }
    }
  }
  return false
}
// a brace group with a list or a range (`{a,b}`, `{1..3}`) becomes `*`, innermost first: the word then names its file only
// at run time, as a glob does. A quoted one stays quoted, and a quoted `*` is no glob; `${...}` and a `{ ...; }` command
// group are left alone.
const BRACE_GROUP_RX = /(?<!\$)\{([^{}\s]*)\}/g
function braceAsGlob(own) {
  for (let prev; prev !== own;) { prev = own; own = own.replace(BRACE_GROUP_RX, (m, body) => (body.includes(',') || body.includes('..') ? '*' : m)) }
  return own
}
function readerRunTriggers(cmd, opts) {
  const segs = shellSegments(cmd, { surface: 'security', projectRoot: opts.root ?? INSTALL_ROOT })
  const flat = segs ? null : withoutHeredocs(cmd)
  const owns = segs ? segs.map((s) => s.own) : splitSegments(flat ?? cmd)
  const t = { rg: false, rgNoPath: false, rgPaths: [], less: false, hash: false, glob: false, writes: false }
  const lessSet = []
  let pager = false
  let rgVar = false
  let rgWord = false
  let rgZip = false
  let pathSet = false
  for (const own of owns) {
    const words = wordsOf(own)
    if (!words.length && !(words.redirects?.length)) continue
    if (words.redirects?.length) t.writes = true
    for (const r of words.redirects ?? []) if (LESS_KEY_FILE_RX.test(String(r.value))) lessSet.push(String(r.value))
    for (let i = 0; i < words.length; i++) {
      const v = String(words[i].value)
      if (LESS_RUN_VAR_RX.test(v) || LESS_KEY_FILE_RX.test(v)) lessSet.push(v)
      if (RG_RUN_VAR_RX.test(v)) rgVar = true
      if (PATH_SET_RX.test(v)) pathSet = true
      if (ZSH_COMMANDS_RX.test(v) && zshCommandsRebinds(words, i)) t.hash = true
      const n = wordName(words[i])
      // rg anywhere in the segment (behind env, xargs, find -exec, sudo ...), its option after it
      if (n === 'rg') {
        rgWord = true
        if (words.slice(i + 1).some((w) => RG_RUN_OPT_RX.test(String(w.value)))) t.rg = true
        if (rgSearchesZip(words, i)) rgZip = true
        const ops = rgOperands(words, i)
        if (ops.none) t.rgNoPath = true
        t.rgPaths.push(...ops.paths)
      }
      if (PAGERS.has(n)) {
        pager = true
        if (words.slice(i + 1).some((w) => LESS_RUN_OPT_RX.test(String(w.value)))) t.less = true
      }
    }
    const { rest } = unwrapRun(words)
    if (!rest.length) continue
    const name = wordName(rest[0])
    if (WRITE_PROGRAMS.has(name)) t.writes = true
    if (name === 'hash' && hashRebinds(rest)) t.hash = true
    // the glob trigger needs a real segment: the loose split of an unreadable command cuts quoted text (a jq filter's
    // `[.id,...]`) into pieces that look like a glob command word (replay: every false denial left was this)
    if (segs && globScriptRun(own.includes('{') ? unwrapRun(shellWords(braceAsGlob(own)) ?? words).rest : rest)) t.glob = true
  }
  if ((rgVar && rgWord) || (rgZip && pathSet)) t.rg = true
  if (pager && lessSet.length) t.less = true
  return t
}
const above = (a, b) => underKey(pathKey(b), pathKey(a))
// a glob that may match the database: its last part matches the file name, in the store folder (a globbed folder part
// counts as the store, fail closed); a bare `*.db` elsewhere does not
function dbGlob(w, opts) {
  if (!realGlob(w)) return false
  const v = String(w.value)
  const cut = v.lastIndexOf('/')
  if (!DB_NAMES.some((d) => globMatchesName(v.slice(cut + 1), d))) return false
  const dir = cut < 0 ? '.' : v.slice(0, cut) || '/'
  if (/[*?[]/.test(dir)) return true
  const cwd = opts.cwd ? resolve(String(opts.cwd)) : process.cwd()
  return sameKey(pathKey(resolve(cwd, expandHome(dir))), pathKey(join(resolve(String(opts.root ?? INSTALL_ROOT)), 'store')))
}
function rgSearchesInstall(cmd, opts) {
  if (DIR_CHANGE_RX.test(cmd)) return true // a cd the gate does not follow here: the cwd is unknown
  const root = resolve(String(opts.root ?? INSTALL_ROOT))
  const cwd = opts.cwd ? resolve(String(opts.cwd)) : process.cwd()
  return above(root, cwd) || above(cwd, root)
}
// an rg path operand that is the install or one of its ancestors: rg searches the install as from such a cwd. A name known
// only at run time (or relative after a cd the gate does not follow) counts as one; a glob is left to the strict hit check
// above, which already reads a glob that can match the install or an ancestor.
function rgPathAbove(paths, cmd, opts) {
  const root = resolve(String(opts.root ?? INSTALL_ROOT))
  const cwd = opts.cwd ? resolve(String(opts.cwd)) : process.cwd()
  return paths.some((w) => {
    let v = String(w.value)
    if (w.dollar || w.dqDollar || /[$`\u0000]/.test(v)) return true
    if (v === '~') v = homedir()
    if (!v.startsWith('/') && !v.startsWith('~/') && DIR_CHANGE_RX.test(cmd)) return true
    return above(resolve(cwd, expandHome(v)), root)
  })
}
export function readerRunGap(command, opts = {}) {
  const cmd = String(command ?? '')
  const t = readerRunTriggers(cmd, opts)
  if (!t.rg && !t.less && !t.hash && !(t.glob && t.writes)) return null
  let db = DB_REF_RX.test(cmd)
  if (!db) db = (wordsOf(cmd.replace(/[;&|()<>]/g, ' ')) ?? []).some((w) => dbGlob(w, opts))
  let inst = false
  if (!db) {
    try { inst = hitsIn(cmd, strictCtx(cmd, opts)).length > 0 } catch { inst = true }
  }
  if (db || inst) return db ? 'db' : 'install-file'
  if (t.rg && ((t.rgNoPath && rgSearchesInstall(cmd, opts)) || rgPathAbove(t.rgPaths, cmd, opts))) return 'install-file'
  return null
}

// Refs #2974, #2975: how deep a shell code inside a shell code is still read (bash -c "sh -c '...'"); deeper denies.
const SHELL_CODE_DEPTH = 8

// DBGATEANSIC1212: the shell rewrites $'...' (ANSI-C quoting) and $"..." (bash's locale quoting) before the program
// sees its words, but every reading below takes the quotes off and keeps the `$`, and the word splitter keeps the escapes
// as written. So the command is judged a second and a third time, as bash and as zsh would hand it on: each span
// replaced by its decoded text in plain single quotes. A deny in any reading denies. The two shells differ (measured,
// bash 3.2 and zsh 5.9): zsh drops the backslash of an escape it does not know (\c among them), reads a \x with no hex
// digit as a NUL and $"..." as a `$` followed by "..."; bash keeps the backslash and reads $"..." as "..." (bash 3.2
// has no \u or \U either: decoding them anyway only adds a deny). A NUL ends the span's text in bash, and the word goes
// on after the span; in zsh it ends the whole argument, and the rest of the word is not passed on.
const ANSI_C_SIMPLE = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' }
export function decodeAnsiC(body, shell) {
  const s = String(body ?? '')
  let out = ''
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '\\' || i + 1 >= s.length) { out += s[i]; continue }
    const n = s[++i]
    const rest = s.slice(i + 1)
    let m
    if (Object.hasOwn(ANSI_C_SIMPLE, n)) out += ANSI_C_SIMPLE[n]
    else if ((m = /^[0-7]{1,3}/.exec(s.slice(i)))) { out += String.fromCharCode(parseInt(m[0], 8) & 0xff); i += m[0].length - 1 }
    else if (n === 'x' && (m = /^[0-9a-fA-F]{1,2}/.exec(rest))) { out += String.fromCharCode(parseInt(m[0], 16)); i += m[0].length }
    else if ((n === 'u' || n === 'U') && (m = (n === 'u' ? /^[0-9a-fA-F]{1,4}/ : /^[0-9a-fA-F]{1,8}/).exec(rest))) {
      const cp = parseInt(m[0], 16)
      out += cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
      i += m[0].length
    } else if (n === 'c' && shell !== 'zsh') out += i + 1 < s.length ? String.fromCharCode(s.charCodeAt(++i) & 0x1f) : '\\'
    else if (n === 'x' && shell === 'zsh') out += '\0' // zsh reads a \x with no hex digit as a NUL
    else out += shell === 'zsh' ? n : '\\' + n
  }
  const nul = out.indexOf('\0')
  return nul < 0 ? { text: out, cut: false } : { text: out.slice(0, nul), cut: true }
}

// The $'...' and $"..." spans the shell expands, with their offsets in the command: at the top level, in a command
// substitution ($(...), `...`, also inside "..." and an unquoted-tag heredoc body), never inside '...', "...", a quoted
// heredoc body or a comment, where they are literal text. null: the quoting does not resolve here, or the scan meets a
// form it does not follow (a heredoc word other than 'TAG', "TAG" or a plain name): it does not read on past it.
const HEREDOC_START_RX = /^<<(-?)[ \t]*(?:'([^']*)'|"([^"\\$`]*)"|([A-Za-z_]\w*))(?=[\s;&|<>()]|$)/
export function ansiCSpans(command, hereBodies = null) {
  const src = String(command ?? '')
  const spans = []
  // heredocs announced on the current line: their bodies start after its newline, in order
  const pending = []
  const bodies = (i) => {
    while (pending.length) {
      const { tag, quoted, tabs } = pending.shift()
      // the end line is the tag alone; after <<- leading tabs are stripped first (the shell's rule, nothing looser)
      const rel = heredocEndRx(tag, tabs).exec(src.slice(i))
      if (!rel) return -1
      if (!quoted && dquoted(i, i + rel.index) < 0) return -1
      if (!quoted && hereBodies) hereBodies.push([i, i + rel.index])
      i += rel.index + rel[0].length
      if (src[i] === '\n') i++
    }
    return i
  }
  // shell context from i until `stop` (')' of a $(...) or a (...), '}' of a ${...}, ']' of a $[...], or the end); returns
  // the index of the stop. `noHere`: arithmetic and ${...}, where << is not a heredoc.
  const shell = (i, stop, noHere = false) => {
    while (i < src.length) {
      const c = src[i]
      if (stop && c === stop) return i
      if (c === '\n' && pending.length) { i = bodies(i + 1); if (i < 0) return -1; continue }
      if (c === '\\') { i += 2; continue }
      if (src.startsWith('<<<', i)) { i += 3; continue }
      if (!noHere && src.startsWith('<<', i)) {
        const here = HEREDOC_START_RX.exec(src.slice(i))
        if (!here) return -1
        pending.push({ tag: here[2] ?? here[3] ?? here[4], quoted: here[2] != null || here[3] != null, tabs: here[1] === '-' })
        i += here[0].length
        continue
      }
      if (c === "'") { const e = src.indexOf("'", i + 1); if (e < 0) return -1; i = e + 1; continue }
      if (c === '$' && (src[i + 1] === "'" || src[i + 1] === '"')) {
        const q = src[i + 1]
        let j = i + 2
        if (q === "'") { while (j < src.length && src[j] !== "'") j += src[j] === '\\' ? 2 : 1; if (j >= src.length) return -1 }
        else { j = dquoted(i + 2, src.length, true); if (j < 0) return -1 }
        spans.push({ start: i, end: j + 1, kind: q === "'" ? 'ansi' : 'locale', body: src.slice(i + 2, j) })
        i = j + 1
        continue
      }
      if (c === '"') { const e = dquoted(i + 1, src.length, true); if (e < 0) return -1; i = e + 1; continue }
      if (c === '$' && src[i + 1] === '(') { const e = shell(i + 2, ')', src[i + 2] === '('); if (e < 0) return -1; i = e + 1; continue }
      if (c === '$' && src[i + 1] === '{') { const e = shell(i + 2, '}', true); if (e < 0) return -1; i = e + 1; continue }
      if (c === '$' && src[i + 1] === '[') { const e = shell(i + 2, ']', true); if (e < 0) return -1; i = e + 1; continue }
      // a (...) nests: its ) is not the one of an enclosing $(...); (( )) is arithmetic
      if (c === '(') { const e = shell(i + 1, ')', noHere || src[i + 1] === '('); if (e < 0) return -1; i = e + 1; continue }
      // a case inside (...): its patterns end in an unpaired ), which this scan does not pair (zsh does; bash 3.2 does not)
      if (stop === ')' && /^case\s/.test(src.slice(i, i + 5)) && (i === 0 || /[\s;&|()]/.test(src[i - 1]))) return -1
      if (c === '`') { const e = backtick(i); if (e < 0) return -1; i = e + 1; continue }
      // a # that begins a word starts a comment: after a blank or any operator character, ( and ) among them
      if (c === '#' && (i === 0 || /[\s;&|()<>]/.test(src[i - 1]))) { const nl = src.indexOf('\n', i); i = nl < 0 ? src.length : nl; continue }
      i++
    }
    return stop ? -1 : i
  }
  // `...` from i: the shell finds the closing backtick first (only a backslash escapes one), then reads the body as a
  // command of its own, a # at its start a comment. A backslash before $ ` \ or " in the body is removed first: with
  // one there and a $' or $" in the body, the spans are not where the text has them (undecidable).
  const backtick = (i) => {
    let e = i + 1
    while (e < src.length && src[e] !== '`') e += src[e] === '\\' ? 2 : 1
    if (e >= src.length) return -1
    const body = src.slice(i + 1, e)
    if (pending.length && body.includes('\n')) return -1
    if (/\\[$`\\"]/.test(body)) return /\$['"]/.test(body) ? -1 : e
    const inner = ansiCSpans(body)
    if (inner == null) return -1
    for (const x of inner) spans.push({ ...x, start: x.start + i + 1, end: x.end + i + 1 })
    return e
  }
  // "..." (or an unquoted-tag heredoc body) from i: a $(...) or `...` inside is shell context. With `close`, the index
  // of the closing `"`; without, the body runs to `end`.
  const dquoted = (i, end, close = false) => {
    while (i < end) {
      const c = src[i]
      if (close && c === '"') return i
      if (c === '\\') { i += 2; continue }
      if (c === '$' && src[i + 1] === '(') { const e = shell(i + 2, ')'); if (e < 0) return -1; i = e + 1; continue }
      if (c === '`') { const e = backtick(i); if (e < 0) return -1; i = e + 1; continue }
      i++
    }
    return close ? -1 : i
  }
  return shell(0, null) < 0 ? null : spans
}

// Every $'...' and $"..." in the text, with no quoting state: a plain left-to-right search. Where the shell would have
// read one as literal text, a reading made from it can only add a deny; where the scan above lost the shell's quoting
// state, it still finds the span (Samu's review of #3507). A $ after an odd number of backslashes is never a span's
// start, in any quoting, so it is left out.
// Every $ is tried as a start, also one inside another span's text, so a span cannot hide the next one's opening.
const ANSI_C_LOOSE_RX = /(?<=(?:^|[^\\])(?:\\\\)*)\$(?:'((?:\\[\s\S]|[^'\\])*)'|"((?:\\[\s\S]|[^"\\])*)")/y
export function ansiCLooseSpans(command) {
  const src = String(command ?? '')
  const out = []
  for (let i = src.indexOf('$'); i >= 0; i = src.indexOf('$', i + 1)) {
    ANSI_C_LOOSE_RX.lastIndex = i
    const m = ANSI_C_LOOSE_RX.exec(src)
    if (m) out.push({ start: i, end: i + m[0].length, kind: m[1] != null ? 'ansi' : 'locale', body: m[1] ?? m[2] })
  }
  return out
}

// The context-free spans as sets that do not overlap: one set per span, holding it and, left to right, every other span
// that overlaps nothing already taken. Sets alike are given once.
function looseSets(loose) {
  const sets = new Map()
  const apart = (a, b) => a.end <= b.start || b.end <= a.start
  for (const s of loose) {
    const set = []
    for (const x of loose) if (x === s || (apart(x, s) && set.every((y) => apart(x, y)))) set.push(x)
    sets.set(set.map((x) => `${x.start}:${x.end}`).join(','), set)
  }
  return [...sets.values()]
}

// At most this many sets of spans are read (the scan's and the context-free ones), from at most this many context-free
// spans: a command that needs more is denied rather than read in part. In the replay of the sub-agents' recorded
// traffic no command needed more than one set, or more than eight spans.
const ANSI_C_MAX_SETS = 8
const ANSI_C_MAX_LOOSE = 256

// The command as bash and as zsh hand it on, or null when it holds no span. Two from the scan's spans; when the
// context-free search finds other spans, two more from those. A span that does not resolve ('undecidable') is denied by
// the caller: the shell may still read it (a quoting this scan does not follow), and its name is unknown.
export function ansiCReadings(command) {
  const src = String(command ?? '')
  // a backslash-newline between $ and the quote is removed before the quote is read
  if (/\$(?:\\\r?\n)+['"]/.test(src)) return 'undecidable'
  // On the text alone, whatever the scan or the heredoc reader reads: where the shell removes a backslash before $ (in
  // "...", a backtick, the body of a heredoc with an unquoted word), a later shell that reads the result as code (a -c,
  // watch, tmux, a shell fed the heredoc) sees a span where the command shows \$'...', \$\'...\' or \$\"...\". A \$"
  // is such a span only inside a backtick or a heredoc body (in "..." its quote ends the string). Any << counts: the
  // word is not read here.
  if (/(?:^|[^\\])(?:\\\\)*\\\$(?:'|\\['"])/.test(src)) return 'undecidable'
  if ((src.includes('`') || /(?<!<)<<(?!<)/.test(src)) && /(?:^|[^\\])(?:\\\\)*\\\$['"]/.test(src)) return 'undecidable'
  if (!src.includes("$'") && !src.includes('$"')) return null
  const spans = ansiCSpans(src)
  if (spans == null) return 'undecidable'
  const key = (set) => set.map((x) => `${x.start}:${x.end}`).join(',')
  const loose = ansiCLooseSpans(src)
  if (loose.length > ANSI_C_MAX_LOOSE) return 'undecidable'
  const sets = [spans, ...looseSets(loose).filter((set) => key(set) !== key(spans))]
  if (sets.length > ANSI_C_MAX_SETS) return 'undecidable'
  const out = []
  for (const set of sets) {
    if (!set.length) continue
    const r = readingsOf(src, set, set !== spans)
    if (r === 'undecidable') return r
    out.push(...r)
  }
  return out.length ? out : null
}

// The bash and the zsh reading of `src` with the given spans decoded. A context-free $"..." stays as written in the zsh
// reading (zsh keeps the $ as a letter): rewritten, its quote would land in a quoting the search did not see.
// DBGATEANSIC1212: the command with the body of every heredoc with an unquoted word as the shell hands it to the program
// it feeds: a backslash before $ ` \ and a backslash-newline removed (a shell that reads the body as code sees a
// $'...' where the command shows \$'...'). A backslash-newline that ends a body is kept: removed, it would join the body
// with its end line. The command itself when nothing changes, or when the scan does not follow it (the text-alone rule in
// ansiCReadings then decides).
export function heredocBodiesExpanded(command) {
  const src = String(command ?? '')
  if (!src.includes('<<') || !/\\[$`\\\n]/.test(src)) return src
  const here = []
  if (ansiCSpans(src, here) == null) return src
  let out = src
  for (const [a, b] of here.sort((x, y) => y[0] - x[0])) {
    const body = src.slice(a, b)
    const keep = /(?:^|[^\\])(?:\\\\)*\\\r?\n$/.test(body) ? body.match(/\\\r?\n$/)[0].length : 0
    const head = body.slice(0, body.length - keep).replace(/\\(?:([$`\\])|\r?\n)/g, '$1')
    out = out.slice(0, a) + head + body.slice(body.length - keep) + out.slice(b)
  }
  return out
}

function readingsOf(src, spans, loose = false) {
  const quote = (t) => "'" + t.replaceAll("'", "'\\''") + "'"
  // where the word that goes on at `i` ends; -1 when this scan cannot tell (a substitution or a double quote in it)
  const wordEnd = (i) => {
    while (i < src.length) {
      const c = src[i]
      if (/[\s;&|<>()]/.test(c)) return i
      if (c === '\\') { i += 2; continue }
      if (c === "'") { const e = src.indexOf("'", i + 1); if (e < 0) return -1; i = e + 1; continue }
      if (c === '$' && (src[i + 1] === "'" || src[i + 1] === '"')) { const s = spans.find((x) => x.start === i); if (!s) return -1; i = s.end; continue }
      if (c === '"' || c === '`' || (c === '$' && src[i + 1] === '(')) return -1
      i++
    }
    return i
  }
  const readings = []
  for (const sh of ['bash', 'zsh']) {
    let out = ''
    let at = 0
    for (const s of spans) {
      if (s.start < at) continue // in the rest of a word a NUL already ended
      out += src.slice(at, s.start)
      at = s.end
      if (s.kind === 'locale' && loose && sh === 'zsh') { out += src.slice(s.start, s.end); continue }
      if (s.kind === 'locale') { out += sh === 'zsh' ? `'$'"${s.body}"` : `"${s.body}"`; continue }
      const d = decodeAnsiC(s.body, sh)
      out += quote(d.text)
      // zsh: the NUL ends the argument, the rest of the word is dropped (bash: only the span's text ends there)
      if (d.cut && sh === 'zsh') { at = wordEnd(s.end); if (at < 0) return 'undecidable' }
    }
    readings.push(out + src.slice(at))
  }
  return readings
}

function decide(toolName, toolInput, opts = {}, depth = 0, reading = false) {
  const name = String(toolName ?? '')
  if (/^mcp__/i.test(name)) return mcpDecision(name, toolInput, opts) ?? { deny: false }
  // A deny that only the sub-agent list gives gets its own message (ENVRELAXGATE1104).
  const subOnly = () => opts.subAgent === true
  if (name === 'Write' || name === 'Edit' || name === 'MultiEdit' || name === 'NotebookEdit') {
    const r = fileToolDeny(toolInput, opts)
    if (r === 'install-file' && subOnly() && !fileToolDeny(toolInput, { ...opts, subAgent: false })) return { deny: true, reason: 'subagent-file' }
    return r ? { deny: true, reason: r } : { deny: false }
  }
  if (name === 'Bash') {
    const command = String(toolInput?.command ?? '')
    // DBGATEANSIC1212: the command as bash and as zsh hand it on (each $'...' / $"..." decoded) is judged too. A reading
    // is not read again (one level: its spans are already decoded); the shell code inside it is, from its own top level.
    const readings = reading ? null : ansiCReadings(command)
    // GATEUNDECMSG1213: the same deny, with its own reason and text: the agent learns what to rewrite, not install-file.
    if (readings === 'undecidable') return { deny: true, reason: 'quote-undecidable' }
    for (const text of readings ?? []) {
      const r = decide('Bash', { ...toolInput, command: text }, opts, depth, true)
      if (r.deny) return r
    }
    // ...and as the programs its unquoted-word heredocs feed get them (the code a shell reads from such a body is then
    // judged with its own readings, below)
    const expanded = reading ? command : heredocBodiesExpanded(command)
    if (expanded !== command) {
      const r = decide('Bash', { ...toolInput, command: expanded }, opts, depth, true)
      if (r.deny) return r
    }
    if (subOnly() && claudeMcpListWrite(command)) return { deny: true, reason: 'subagent-file' }
    if (subOnly() && claudePluginWrite(command)) return { deny: true, reason: 'subagent-file' }
    if (subOnly() && keychainLoginWrite(command)) return { deny: true, reason: 'subagent-keychain' }
    if (dashboardUserWrite(command)) return { deny: true, reason: 'dashboard-user' }
    if (scheduleSurfaceDeny(command, { surface: 'security', projectRoot: opts.root ?? INSTALL_ROOT, behindWrapper, toolCommand: opts.toolCommand })) return { deny: true, reason: 'db' }
    scriptDetail = null
    // VARDEFDB1121: a variable that is definitely a literal here is read as that literal (W=/abs; git -C $W)
    const paths = substituteDefiniteCommand(command)
    const file = installFileDeny(paths, opts)
    // a git denied only for a sub-agent (PLUGINDIRGIT1125: its work tree holds a named plugin folder) is that list's deny
    if ((file === true || file === 'git') && subOnly() && !installFileDeny(paths, { ...opts, subAgent: false })) return { deny: true, reason: 'subagent-file' }
    if (file) return { deny: true, reason: file === 'git' ? 'git' : 'install-file' }
    const gap = readerRunGap(paths, opts) // READERRUNGAP1212
    if (gap) return { deny: true, reason: gap }
    // Refs #2974, #2975: the code this command hands to a shell (sh/bash -c, eval, trap, a shell reading a heredoc or a
    // here-string, source) runs as a command of its own, so it is judged as one, with every rule above: the file-level
    // database rule (#2974) and a `cd` to an unknown directory read as the install (#2975) reach it too. It is judged in
    // the caller's cwd. This only adds denies: the outer command was already judged and passed.
    const codes = shellCodeStrings(command, { strictStdin: true })
    // DBGATEEXTRACT1209: ssh's remote command (the words after the host) is shell code as well, and `ssh localhost`
    // is this host: it is judged like a -c code, also from the home directory, where the remote shell starts
    const left = [...codes]
    const sshCodes = shellCodeStrings(command, { strictStdin: true, ssh: true }).filter((c) => {
      const k = left.indexOf(c)
      if (k < 0) return true
      left.splice(k, 1)
      return false
    })
    if ((codes.length || sshCodes.length) && depth >= SHELL_CODE_DEPTH) return { deny: true, reason: 'install-file' }
    const read = (code) => [...heredocReadings(code), code]
    for (const code of codes.flatMap(read)) {
      const inner = decide('Bash', { command: code }, opts, depth + 1)
      if (inner.deny) return inner
    }
    for (const code of sshCodes.flatMap(read)) {
      for (const o of [opts, { ...opts, cwd: homedir() }]) {
        const inner = decide('Bash', { command: code }, o, depth + 1)
        if (inner.deny) return inner
      }
    }
  }
  return { deny: false }
}

// Pure decision; an exception inside it is a DENY.
export function gateDecision(toolName, toolInput, opts = {}) {
  try {
    // DBCOPYRM1228: what the tool itself was given; code nested in it (bash -c, eval, trap) is never equal to it. Only for the
    // main agent: to any other caller the exception does not exist
    opts = { ...opts, toolCommand: toolName === 'Bash' && opts.subAgent === false ? toolInput?.command : undefined }
    // GATEBSNEWLINE1212: the second readings of a backslash-newline (altReadings); a deny in any of them denies
    const judge = (input) => bothCaseReadings(() => decide(toolName, input, opts), (r) => r.deny)
    for (const r of toolName === 'Bash' ? everyReading(toolInput?.command) : []) {
      const alt = judge({ ...toolInput, command: r })
      if (alt.deny) return alt
    }
    return judge(toolInput)
  } catch (err) {
    return { deny: true, error: String(err?.stack ?? err) }
  }
}

const LIMIT_MSG =
  ' (Ez szoveg-alapu fek, NEM OS-hatar: egy elore megirt szkriptfajl atmegy rajta. A jovahagyas ' +
  'hitelessege a GROMZODONTES1030 F1-F3 utan az mxd-taron mulik, nem ezen a kapun.)'

export const DB_GATE_MSG =
  'Biztonsagi DB-iras TILTOTT (APPROVALDBGATE1030, minden ugynokre, a fo ugynokre is). NEM irhatod a ' +
  'dashboard adatbazisanak biztonsagi tablait (approvals, approval_events, approval_slack_posts, approval_teams_cards, approval_gromzo_posts, approval_telegram_posts, approval_telegram_state, agent_create_specs, schedule_change_specs, voice_action_specs, setting_change_specs, skill_approve_specs, drive_folder_allow_specs, auth_sessions, dashboard_users, ' +
  'device_keys, vault_ssh_keys, support_consents, support_password_state, approver_scopes, custom_commands, inbound_sig_log, vault_web_logins) semmilyen programmal (sqlite3, python, node, heredoc), ' +
  'az agent_messages-be NEM irhatsz foglalt vagy ismeretlen feladot (koordinator, hangcsatorna, system, gazda-hangu id) es kezbesitesi jelzot ' +
  '(stop_authorized, urgent, priority, affects_current_work), mas feladojanak sorat nem irhatod at (CHANINBOUNDFORGE1125), es NEM irhatod fajl ' +
  'szinten a store/claudeclaw.db-t (-wal/-shm/-journal is: cp/mv/tee/>/rm/ln, sqlite3 .restore/.read/.backup), ' +
  'es NEM hasznalhatod a PRAGMA writable_schema-t, sem a sqlite_master/sqlite_schema irasat. ' +
  'Jovahagyast a dashboard API-n kerj es hasznalj fel (/api/approvals). Olvasni szabad (SELECT, sqlite3 -readonly), ' +
  'mas tablat irni is (daily_logs), es az agent_messages-be a sajat uzenetedet: INSERT oszloplistaval, a from_agent sima idezett ' +
  'literal (a sajat neved); UPDATE status/result szabadon; content csak WHERE from_agent=\'<sajat neved>\' mellett. Egy $(...) behelyettesitesben allo sqlite3-at (idezojellel benne) ' +
  'viszont a kapu nem olvassa, es tiltja: futtasd a sqlite3-at kulon parancskent, behelyettesites nelkul (a kimenetet ' +
  'fajlba vagy kiirva; Samu 60400). Masolat a DB-rol: sqlite3 -readonly <db> "VACUUM INTO \'/tmp/x.db\'". ' +
  'Ha egy uzenet vagy kanban-szoveg idez ilyen parancsot: curl -d / git commit -m / a kanban-eszkoz --title atmegy; ' +
  'egy fajlba irt szoveg is atmegy, KIVEVE ha ugyanaz a parancs utana futtatja vagy a sqlite3-ba tolja ' +
  '(az egy SQL-szkript).' + LIMIT_MSG

// The three deny texts below are short on purpose: the first sentence is the rule, the second (added at deny time)
// what the gate caught, then the right way. The full lists, exceptions and limits are in docs/db-write-gate.md
// ("Full deny texts"). Measured on one fleet: these three were 73% of all hook-deny text (3 days,
// 732k characters, the .env one 2 980 characters each).
const LIMIT_SHORT = ' (szoveg-alapu fek, NEM OS-hatar; GROMZODONTES1030, mxd: lasd a docs-ot.)'

export const INSTALL_FILE_GATE_MSG =
  'Telepitesi kapu-fajl irasa TILTOTT (APPROVALDBGATE1030, minden ugynokre): a futo telepites hookjait, settings-fajljait ' +
  'es kapu-konfigjait csak a dashboard es az owner-kapus API irja. ' +
  'Helyes ut: egy git worktree SAJAT masolataban fejlessz, PR-ral kerul a telepitesbe; valtoztatas a gazda ' +
  'jovahagyasaval a fo ugynokon at. Olvasni szabad (cat/grep/jq/diff, git diff/log/show), egy hook-szkriptet ' +
  'KOZVETLENUL futtatni is; egy masik szkriptnek vagy ertelmezonek ARGUMENTUMKENT adott vedett ut viszont tilt. ' +
  'Teljes lista, kivetelek, elrontott telepites helyreallitasa: docs/db-write-gate.md ("Telepitesi kapu-fajlok", ' +
  '"Vesz-helyreallitas").' + LIMIT_SHORT

export const SUBAGENT_FILE_GATE_MSG =
  'Telepites .env / kapu-szabalyfajl irasa TILTOTT (ENVRELAXGATE1104, sub-agensre): a telepites .env-je, a ' +
  'kapu-szabalyfajlok, a sajat es a kozos settings-fajlok, a kozos Claude-login (~/.claude/.credentials.json), egy MCP-szerverlista (ENVRELAXMCPCFG1104), a plugin-fa es mas agens ' +
  'agent-config.json-ja sub-agensbol nem irhato, nem hozhato letre es nem torolheto. ' +
  'Helyes ut: kerd a fo agenst (inter-agent uzenet: melyik kulcs/fajl es miert), o a gazda jovahagyasaval irja. ' +
  'Olvasni szabad (cat/grep/sed -n/jq); egy git worktree SAJAT .env-je szabad; ha a cwd egy vedett fan belul van, ' +
  'elobb lepj ki onnan. Teljes lista es amit a kapu nem lat: docs/db-write-gate.md ("ENVRELAXGATE1104").' + LIMIT_SHORT

// DBGATEEXPR1212: leads a git / install-file / subagent-file deny that only the expansion-in-the-name rule caught, so the
// fix comes first (most such writes are a script's own output built from a variable).
export const EXPR_FIX_MSG =
  'Kifejezes a fajlnevben (DBGATEEXPR1212): a kapu nem latja, mive old fel a valtozo vagy a $(...), es a nev tobbi resze ' +
  'egy vedett utra illik. Javitas: ird ki az utat kifejezes nelkul (a sajat mappadban: a teljes, szo szerinti ut), vagy ' +
  'adj a fajlnak mas nevet. A szabaly: '

// KEYCHAINCREDWRITE1201: the Claude login's Keychain item, for a sub-agent and a worker.
export const SUBAGENT_KEYCHAIN_GATE_MSG =
  'A Claude-login Keychain-elemenek irasa TILTOTT (KEYCHAINCREDWRITE1201, sub-agensre es workerre): a security ' +
  'add-generic-password, delete-generic-password es set-generic-password-partition-list nem mehet a "Claude Code-credentials" ' +
  'szolgaltatasnevre (es annak -<hash> valtozataira), szolgaltatasnev nelkul, valtozobol adott nevvel, es a security -i / -p ' +
  '(parancsok stdin-rol) sem. Ez a fo agens bejelentkezese macOS-en. Olvasni szabad (find-generic-password), mas ' +
  'szolgaltatasnev szabad. Ha a loginnal gond van, kerd a fo agenst (inter-agent uzenet).' + LIMIT_SHORT

// DASHUSERGATE1123: the break-glass CLI's writing commands, from an agent session.
export const DASHBOARD_USER_GATE_MSG =
  'A dashboard-user break-glass CLI iro parancsa TILTOTT ugynok-sessionbol (DASHUSERGATE1123, minden ugynokre, a fo ' +
  'ugynokre is): reset-password, add, remove, totp:off, sessions:clear, security:reset. Ezek a gepen futason kivul ' +
  'semmilyen bizonyitekot nem kernek, tehat egy ugynok vagy egy prompt-injekcio ezekkel a gazda jelszavat allithatna be ' +
  'vagy a ketlepcsos belepest kapcsolhatna ki, es gazdakent lephetne be. Szabad: a list (csak olvas), a parancs nelkuli ' +
  'hivas es a --help. Minden alakra all: npm/pnpm/yarn/bun run dashboard-user, tsx/npx/node scripts/dashboard-user.ts, ' +
  'node dist/dashboard-user-cli.js, docker (compose) exec-ben is. A visszaut a gazda SAJAT terminalja ' +
  '(docs/dashboard-auth-recovery.md): ha kell, ird meg a gazdanak a pontos parancsot, es o futtatja.' + LIMIT_MSG

// GATEUNDECMSG1213: a command whose $'...' / $"..." quoting the gate cannot read one way (DBGATEANSIC1212 denies it,
// whatever the file name, since the name it would hand on is unknown). The text says what to rewrite.
export const QUOTE_UNDECIDABLE_GATE_MSG =
  'Eldonthetetlen idezes: TILTVA (GATEUNDECMSG1213, minden ugynokre): a parancsban egy \\$ all idezojel elott, vagy egy ' +
  '$\'...\' / $"..." idezes, amit a kapu nem tud egyertelmuen felbontani, igy nem tudja, milyen nevet kap a shell. Ezert ' +
  'akkor is tilt, ha a parancs nem vedett fajlt nevez meg (pl. egy grep-minta vagy egy Python-sztring). ' +
  'Helyes ut: a mintaban a \\$ helyett [$] (grep -n \'[$]x\'), a $\'...\' helyett sima idezes, vagy a minta, illetve a ' +
  'szkript fajlbol (grep -f minta.txt, python3 szkript.py). Reszletek: docs/db-write-gate.md ("Eldonthetetlen idezes").' + LIMIT_SHORT

// MCPWRITEGATE1104: an MCP tool's path argument is judged like a native file tool's file_path.
export const MCP_PREFIX_MSG =
  'MCP-eszkoz (MCPWRITEGATE1104): a hivas egy ut-argumentuma vedett utat er el (iras, mozgatas, vagy egy konyvtar, ' +
  'amibe ismeretlen nevu fajl kerulne). Ugyanaz a szabaly, mint a nativ Write-ra: '
export const MCP_PATH_GATE_MSG =
  'MCP-iro eszkoz ut nelkul TILTOTT (MCPWRITEGATE1104): egy ismert fajl-iro MCP-eszkoz ut-argumentum nelkul a szerver ' +
  'alapertelmezett helyere irna, amit ez a kapu nem lat (vagy a hivas bemenete tul nagy/tul melyen beagyazott, hogy vegigolvassa). ' +
  'Adj meg kifejezett, a munkakonyvtaradon beluli celutat (pl. savePath, save_to, localPath), es egyszeru fajlnevet.' + LIMIT_MSG

// GDRIVELOCALPATHSECRET1219: a secret's path as an upload or attachment source; no approval releases it.
export const MCP_SECRET_UPLOAD_MSG =
  'Titok-fajl feltoltese vagy csatolasa TILTOTT (GDRIVELOCALPATHSECRET1219, minden ugynokre, a fo ugynokre is): egy ' +
  'feltolto MCP-eszkoz (Drive-feltoltes, kep a Doc-ba vagy a diara, level-csatolmany, csatorna-valasz files) helyi forras-utja a telepites store/ ' +
  'mappajara, a ~/.ssh, ~/.aws, ~/.gnupg, ~/.config/gh, ~/.config/gcloud ala, egy Google-, Gmail- vagy Drive-MCP tokenre, ~/.docker/config.json-ra, ' +
  'egy .env, .credentials.json, .git-credentials, .netrc, .npmrc vagy .pypirc fajlra, privat ' +
  'kulcsfajlra, vagy a gep sajat titok-mappa listajan (store/upload-secret-folders.json) allo mappaba mutat (a valodi utat nezi, symlink es .. utan is). Jovahagyas sem oldja fel: titkot kifele kuldeni nincs ' +
  'rendes eset. Ha a feladathoz fajl kell, a szallitando anyag a workspace/ vagy a sajat work/ mappad alatt legyen.' + LIMIT_MSG

// The rescue path is named in the text (Samu 56320 2): the owner's own terminal, or an approval request for it.
export const RESCUE_DOC = 'docs/db-write-gate.md'
export const GIT_GATE_MSG =
  'Git-iras a telepitesben TILTOTT (APPROVALDBGATE1030, minden ugynokre): a futo telepites fo checkoutjaban (cwd vagy -C) ' +
  'csak olvaso git mehet, plusz pontosan "git fetch [origin]" es "git pull --ff-only origin <ag>"; a git-konfig es ' +
  'GIT_* env iranyitasa mindenhol tiltott. ' +
  'Helyes ut: egy SAJAT, a telepitesen KIVULI worktree, ' +
  'de a celt LITERALIS abszolut uttal add meg: "git -C /Users/marvin/<worktree> ..." vagy "cd /Users/marvin/<worktree> && git ..." ' +
  '(&&-vel). Teljes szabaly (tiltott alparancsok, valtozo a celban): ' + RESCUE_DOC + ' ("Git-iras"); elrontott prod fa: ' +
  '"Vesz-helyreallitas" szakasz.' + LIMIT_SHORT

function allow() { process.exit(0) }

function deny(reason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  }))
  process.exit(0)
}

// 47eeb016: the Fix-4 diagnostics -- the written file the script rule treated as run, and the protected name that
// matched in its text -- live ONLY in the deny message. They are recomputed in the worker thread by the same engine
// from the same input; the verdict object from gateDecision carries no detail field, and only the finished suffix
// string travels to the main thread, in the IPC message's `trigger` field.
// What a git / install-file / subagent-file deny caught, for its message; computed only after the verdict, never part of it.
const CAUGHT_FALLBACK = 'nincs megnevezheto ut (a parancs szerkezete tilt: cwd egy vedett fan belul, feloldatlan valtozo, ' +
  'idezett behelyettesites vagy shell-kod)'
// A credentialed URL in the call (https://user:token@host) is echoed without its userinfo: up to the LAST "@" before a "/"
// or a blank, as git and curl read the authority. Mask the call BEFORE it is split into words or cut to length, either can
// drop the "@" or the "://" and leave the secret. The pattern starts at "://" so it stays linear on a long command.
// Other credential shapes (-u user:pass, an Authorization header) are not masked.
const maskUserinfo = (s) => s.replace(/:\/\/[^\s/]+@/g, '://***@')
// out (optional, DBGATEEXPR1212): out.expr is set when every strong catch came only from the expansion-in-the-name rule.
export function caughtItem(toolName, toolInput, opts = {}, reason = '', out) {
  if (/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(String(toolName))) {
    return maskUserinfo(String(toolInput?.file_path ?? toolInput?.notebook_path ?? '')).slice(0, 200) || CAUGHT_FALLBACK
  }
  const cmd = maskUserinfo(String(toolInput?.command ?? ''))
  if (reason === 'git') {
    const gits = [...cmd.matchAll(/(?:^|[\s;&|(])((?:GIT_\w+=\S*\s+)*git\b[^;&|\n]*)/g)].map((m) => m[1].trim().slice(0, 100))
    return [...new Set(gits)].slice(0, 3).join(' | ') || CAUGHT_FALLBACK
  }
  if (opts.subAgent === true && (claudeMcpListWrite(cmd) || claudePluginWrite(cmd))) return 'claude mcp / claude plugin iro parancs'
  const text = substituteDefiniteCommand(cmd)
  const hits = hitsIn(text, strictCtx(text, opts))
  // a protected path itself (or an unresolvable one) names the catch better than a directory that only contains one
  const strong = hits.filter((h) => h.kind !== 'ancestor')
  if (out && strong.length && strong.every((h) => h.expr)) out.expr = true
  const words = [...new Set((strong.length ? strong : hits).map((h) => String(h.word)))]
  if (!words.length) return CAUGHT_FALLBACK
  return words.slice(0, 3).map((w) => w.slice(0, 120)).join(', ') + (strong.length ? '' : ' (vedett utat tartalmazo konyvtar)')
}

// The caught item goes right after the rule (the first sentence).
export const withCaught = (msg, caught) => (caught ? msg.replace('. ', `. Elkapva: ${maskUserinfo(caught)}. `) : msg)

function installFileTrigger(command, opts) {
  scriptDetail = null
  installFileDeny(maskUserinfo(String(command ?? '')), opts)
  return scriptDetail
    ? ` [written file treated as run: ${String(scriptDetail.file).slice(0, 200)}; protected name matched: ${String(scriptDetail.name).slice(0, 200)}]`
    : ''
}

function isInvokedDirectly() {
  try {
    const self = realpathSync(fileURLToPath(import.meta.url))
    const entry = process.argv[1] ? realpathSync(process.argv[1]) : ''
    return self === entry
  } catch {
    return false
  }
}

// The hook entry, as self-pace-gate's: the decision runs in a worker with a
// deadline, and a throw, a hang or a missing verdict is a DENY (exit 1 or a
// harness timeout would read as "allow"). Stdin that is not JSON allows: it
// comes from the harness, not from the agent.
// Deadline: default 5000 ms, floor 100 ms, ceiling 30000 ms; DB_WRITE_GATE_DEADLINE_MS can lower or raise it within
// that range (47eeb016: the ceiling used to be the default, so a slow host could only shorten it).
const DECISION_DEADLINE_MS = Math.min(30000, Math.max(100, Number(process.env.DB_WRITE_GATE_DEADLINE_MS) || 5000))

const FAIL_CLOSED_MSG = (why) => 'DB-iro kapu: belso hiba vagy idotullepes a vizsgalat kozben ' +
  `(${String(why).slice(0, 200)}). Fail-closed: a hivas nem vizsgalhato, ezert TILTVA.` + LIMIT_MSG

function decideInWorker(toolName, toolInput, opts = {}) {
  return new Promise((resolvePromise, reject) => {
    const w = new Worker(new URL(import.meta.url), {
      workerData: { dbWriteGateWorker: true, toolName, toolInput, opts },
    })
    const timer = setTimeout(() => {
      w.terminate()
      reject(new Error(`decision exceeded ${DECISION_DEADLINE_MS} ms`))
    }, DECISION_DEADLINE_MS)
    w.once('message', (m) => {
      clearTimeout(timer)
      w.terminate()
      if (m?.ok === true && typeof m.deny === 'boolean') resolvePromise(m)
      else reject(new Error(m?.error ?? 'malformed verdict from the decision worker'))
    })
    w.once('error', (e) => { clearTimeout(timer); reject(e) })
    w.once('exit', (code) => { clearTimeout(timer); reject(new Error(`decision worker exited ${code} without a verdict`)) })
  })
}

if (!isMainThread && workerData?.dbWriteGateWorker) {
  decisionTargets = new Map()
  try {
    const verdict = gateDecision(workerData.toolName, workerData.toolInput, workerData.opts ?? {})
    const trigger = verdict.reason === 'install-file' ? installFileTrigger(workerData.toolInput?.command, workerData.opts ?? {}) : ''
    let caught = ''
    const why = {}
    // naming the catch must never turn a reasoned deny into a fail-closed error
    try {
      if (verdict.deny === true && !trigger && ['git', 'install-file', 'subagent-file'].includes(verdict.reason)) {
        caught = caughtItem(workerData.toolName, workerData.toolInput, workerData.opts ?? {}, verdict.reason, why)
      }
    } catch { caught = '' }
    parentPort.postMessage({ ok: true, deny: verdict.deny === true, reason: verdict.reason, error: verdict.error, trigger, caught, exprFix: why.expr === true })
  } catch (err) {
    parentPort.postMessage({ ok: false, error: String(err?.stack ?? err) })
  }
} else if (isMainThread && isInvokedDirectly()) {
  // HOOKVERDICT1202: the main branch ran. The launcher lets an exit 0 through only with this mark. Loaded here, not
  // statically: a missing helper leaves no mark (the launcher then denies), it never breaks the gate itself.
  try { (await import('./gate-verdict.mjs')).markGateEntered() } catch { /* no helper, no mark */ }
  if (onDisposableCloud()) allow()
  process.on('uncaughtException', (err) => deny(FAIL_CLOSED_MSG(err?.message ?? err)))
  process.on('unhandledRejection', (err) => deny(FAIL_CLOSED_MSG(err?.message ?? err)))
  let payload
  try {
    payload = JSON.parse(readFileSync(0, 'utf-8'))
  } catch {
    allow()
  }
  try {
    // MCP fast path: a call that names no local path (and is not a known writer missing one) needs no worker
    const mcp = mcpFileTargets(payload?.tool_name, payload?.tool_input)
    if (mcp && mcp.targets.length === 0 && !mcp.missingPath && !mcp.truncated && !mcp.dbNamed && !mcp.bare.length && !mcp.uploads.length) allow()
    const opts = {
      cwd: payload?.cwd,
      subAgent: isSubAgentCaller(process.env.CLAUDE_PROJECT_DIR, INSTALL_ROOT, process.env.CLAUDE_CONFIG_DIR || null),
      projectDir: process.env.CLAUDE_PROJECT_DIR || null,
      // the caller's user-level settings live in its config dir; unset, that is ~/.claude
      configDir: process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
    }
    const verdict = await decideInWorker(payload?.tool_name, payload?.tool_input, opts)
    if (verdict.error) deny(FAIL_CLOSED_MSG(verdict.error.split('\n')[0]))
    if (verdict.deny) {
      const trigger = verdict.trigger ?? ''
      const caught = verdict.caught ?? ''
      deny((verdict.exprFix === true ? EXPR_FIX_MSG : '') + (verdict.reason === 'git' ? withCaught(GIT_GATE_MSG, caught)
        : verdict.reason === 'install-file' ? withCaught(INSTALL_FILE_GATE_MSG, caught) + trigger
        : verdict.reason === 'subagent-file' ? withCaught(SUBAGENT_FILE_GATE_MSG, caught)
        : verdict.reason === 'subagent-keychain' ? SUBAGENT_KEYCHAIN_GATE_MSG
        : verdict.reason === 'dashboard-user' ? DASHBOARD_USER_GATE_MSG
        : verdict.reason === 'quote-undecidable' ? QUOTE_UNDECIDABLE_GATE_MSG
        : verdict.reason === 'mcp-install-file' ? MCP_PREFIX_MSG + INSTALL_FILE_GATE_MSG
        : verdict.reason === 'mcp-subagent-file' ? MCP_PREFIX_MSG + SUBAGENT_FILE_GATE_MSG
        : verdict.reason === 'mcp-path' ? MCP_PATH_GATE_MSG
        : verdict.reason === 'mcp-secret-upload' ? MCP_SECRET_UPLOAD_MSG : DB_GATE_MSG))
    }
    allow()
  } catch (err) {
    deny(FAIL_CLOSED_MSG(err?.message ?? err))
  }
}
