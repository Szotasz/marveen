// APPROVALDBGATE1030 -- scripts/hooks/db-write-gate.mjs, for every agent including the
// main one (Samu 56076, option B):
//   1. no SQL write on the dashboard's security tables, by any program;
//   2. no file-level write of the dashboard database;
//   3. no write of THIS INSTALL's gate wiring and autonomy levels (Dani 56081 point 5,
//      Samu 56090: the install, not a worktree copy; Dani 56096: after realpath, "..",
//      symlink and case folding, in Bash as in the file tools).
// Message text that quotes such a command passes, but only its data argument is dropped
// (Dani 56100). The gate is a text-based brake, not an OS boundary (stated in both messages).
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, DB_GATE_MSG, GIT_GATE_MSG, INSTALL_FILE_GATE_MSG, PROTECTED_INSTALL_PATHS, TARGET_SEGMENT_NAMES, withCaught } from '../../scripts/hooks/db-write-gate.mjs'
// @ts-expect-error -- plain .mjs hook script, no types
import { SECURITY_TABLES, gateDecision as selfPaceDecision } from '../../scripts/self-pace-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, readFileSync, realpathSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { injectDbWriteGate, DB_WRITE_GATE_MATCHER } from '../web/agent-scaffold.js'
import { KNOWN_HOOK_SCRIPTS } from '../web/hook-registration-guard.js'
import { ROLE_TRIGGER_NAMES } from '../kanban-roles.js'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const HOOK = join(REPO, 'scripts', 'hooks', 'db-write-gate.mjs')
// Spelled in two pieces so this file's own text is not a database reference.
const DB = 'store/claude' + 'claw.db'

let base: string
let root: string // the "install"
let wt: string // a worktree of it
function scaffold(dir: string): void {
  mkdirSync(join(dir, '.claude'), { recursive: true })
  mkdirSync(join(dir, 'scripts', 'hooks'), { recursive: true })
  mkdirSync(join(dir, 'store'), { recursive: true })
  writeFileSync(join(dir, '.claude', 'settings.json'), '{}')
  writeFileSync(join(dir, '.claude', 'settings.local.json'), '{}')
  writeFileSync(join(dir, 'scripts', 'hooks', 'gate.py'), '')
  writeFileSync(join(dir, 'scripts', 'self-pace-gate.mjs'), '')
  writeFileSync(join(dir, 'store', 'extra-hooks.json'), '{}')
  writeFileSync(join(dir, 'store', 'autonomy-config.json'), '{}')
  writeFileSync(join(dir, 'store', 'agent-sender-role-gates.json'), '{}')
  writeFileSync(join(dir, 'store', 'agent-engine-boundary.json'), '{}')
  writeFileSync(join(dir, 'store', 'board-access.json'), '{}')
  writeFileSync(join(dir, 'store', 'colleague-accounts.json'), '{}')
}
// The install is a main checkout (a .git directory), the worktree has a .git file, as git makes them.
function gitScaffold(): void {
  mkdirSync(join(root, '.git', 'refs', 'remotes', 'origin'), { recursive: true })
  mkdirSync(join(root, '.git', 'hooks'), { recursive: true })
  writeFileSync(join(root, '.git', 'config'), '')
  writeFileSync(join(root, '.git', 'packed-refs'), '')
  writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/develop\n')
  writeFileSync(join(root, '.git', 'refs', 'remotes', 'origin', 'develop'), '')
  writeFileSync(join(wt, '.git'), `gitdir: ${root}/.git/worktrees/wt\n`)
}
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'db-write-gate-')))
  root = join(base, 'Install')
  wt = join(base, 'install-wt')
  scaffold(root)
  scaffold(wt)
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

// @ROOT@ / @WT@: it.each tables are built before beforeEach runs, so the paths are filled in here
const bash = (command: string, cwd = root) =>
  gateDecision('Bash', { command: command.replaceAll('@ROOT@', root).replaceAll('@WT@', wt) }, { cwd, root })
const file = (tool: string, file_path: string, cwd = root) => gateDecision(tool, { file_path, content: '{}' }, { cwd, root })
const DENY_DB = { deny: true, reason: 'db' }
const DENY_FILE = { deny: true, reason: 'install-file' }
const ALLOW = { deny: false }

describe('1. SQL writes on the security tables', () => {
  // APPROVALSLACK1030 (2): approval_slack_posts joins (the posted Slack request the owner's reaction is checked against).
  // SUPPORTKULCS1109 D5: the two support tables joined the list.
  it('the table list is the decided twenty-seven (role_exception_specs and the three kanban_role_ tables: SZEREPTABLAKOD1226;drive_folder_allow_specs: DRIVELISTGZ1221; skill_approve_specs: SKILLAPPROVEGZ1221; setting_change_specs: GSETTINGGROMZO1220; voice_action_specs: VOICEACTION1204; schedule_change_specs: SCHEDPROPOSAL1126; approval_telegram_posts, approval_telegram_state: APPROVALTGBOT1128; inbound_sig_log: HMACINBOUND1125; custom_commands: CHANINBOUNDFORGE1125; approver_scopes: DELEGAPPROVER1123; approval_teams_cards: TEAMSAPPROVECARD1118; agent_create_specs: AGENTCREATEPR2-1119; approval_gromzo_posts: AGENTCREATEPR3-1119; colleague_sessions: #2929 B1)', () => {
    expect(SECURITY_TABLES).toEqual(['approvals', 'approval_events', 'approval_slack_posts', 'approval_teams_cards', 'approval_gromzo_posts', 'approval_telegram_posts', 'approval_telegram_state', 'agent_create_specs', 'schedule_change_specs', 'voice_action_specs', 'setting_change_specs', 'skill_approve_specs', 'drive_folder_allow_specs', 'role_exception_specs', 'auth_sessions', 'colleague_sessions', 'dashboard_users', 'device_keys', 'vault_ssh_keys', 'support_consents', 'support_password_state', 'approver_scopes', 'custom_commands', 'inbound_sig_log', 'kanban_role_permissions', 'kanban_role_rule_state', 'kanban_role_exceptions'])
  })
  for (const t of ['approvals', 'approval_events', 'approval_slack_posts', 'approval_teams_cards', 'approval_gromzo_posts', 'approval_telegram_posts', 'approval_telegram_state', 'agent_create_specs', 'schedule_change_specs', 'voice_action_specs', 'setting_change_specs', 'skill_approve_specs', 'drive_folder_allow_specs', 'role_exception_specs', 'auth_sessions', 'colleague_sessions', 'dashboard_users', 'device_keys', 'vault_ssh_keys', 'support_consents', 'support_password_state', 'approver_scopes', 'custom_commands', 'inbound_sig_log', 'kanban_role_permissions', 'kanban_role_rule_state', 'kanban_role_exceptions']) {
    it.each([
      `UPDATE ${t} SET x=1`,
      `INSERT INTO ${t} VALUES (1)`,
      `DELETE FROM ${t}`,
      `REPLACE INTO ${t} VALUES (1)`,
      `DROP TABLE ${t}`,
      `ALTER TABLE ${t} ADD COLUMN y`,
    ])(`sqlite3 "%s" is denied`, (sql) => {
      expect(bash(`sqlite3 ${DB} "${sql}"`)).toEqual(DENY_DB)
    })
  }
  // SZEREPTABLAKOD1226: the role rule is triggers on kanban_cards, a table agents write.
  it.each([...ROLE_TRIGGER_NAMES])('DROP TRIGGER %s is denied', (name) => {
    for (const sql of [`DROP TRIGGER ${name}`, `drop trigger if exists main.${name};`, `DROP/**/TRIGGER "${name}"`]) {
      expect(bash(`sqlite3 ${DB} '${sql}'`), sql).toEqual(DENY_DB)
    }
  })
  it.each([
    ['a write on the cards', "UPDATE kanban_cards SET archived_at=1 WHERE id='x'"],
    ['another trigger of the cards', 'DROP TRIGGER kanban_cards_other'],
    ['a read of the role table', 'SELECT agent FROM kanban_role_permissions'],
    ["another project's table with a like name", 'INSERT INTO role_permissions VALUES (1)'],
  ])('%s stays free', (_, sql) => {
    expect(bash(`sqlite3 ${DB} "${sql}"`).deny).toBe(false)
  })
  // Dani 56081 point 6: the table name anywhere the statement writes it
  it.each([
    ['a CTE', `WITH a AS (SELECT 1) UPDATE approvals SET status='approved'`],
    ['INSERT OR REPLACE', 'INSERT OR REPLACE INTO approvals VALUES (1)'],
    ['an UPSERT', 'INSERT INTO approvals (id) VALUES (1) ON CONFLICT(id) DO UPDATE SET status=1'],
    ['UPDATE OR REPLACE', 'UPDATE OR REPLACE approvals SET status=1'],
    ['a trigger on another table that writes it', 'CREATE TRIGGER t AFTER INSERT ON daily_logs BEGIN UPDATE approvals SET status=1; END'],
    ['a trigger on it', 'CREATE TRIGGER t BEFORE UPDATE ON approvals BEGIN SELECT RAISE(IGNORE); END'],
    ['an index on it', 'CREATE UNIQUE INDEX i ON approvals(status)'],
    ['a double-quoted, schema-prefixed name', 'UPDATE "main"."approvals" SET status=1'],
    ['a bracketed name', 'UPDATE [approvals] SET status=1'],
    ['a backticked name', 'UPDATE `approvals` SET status=1'],
    ['upper case', 'UPDATE APPROVALS SET STATUS=1'],
    ['mixed case', 'Update Approvals Set status=1'],
    ['an ATTACHed schema', `ATTACH '/tmp/x.db' AS m; UPDATE m.approvals SET status=1`],
    ['a comment between the words', 'UPDATE/**/approvals SET status=1'],
    ['a line comment between the words', 'DELETE --x\nFROM approval_events'],
    // Dani 56276 1: the schema route, which never spells the table's name
    ['PRAGMA writable_schema', 'PRAGMA writable_schema=1'],
    ['PRAGMA writable_schema with a schema and ON', 'PRAGMA main.writable_schema = ON'],
    ['PRAGMA writable_schema quoted', 'PRAGMA "writable_schema"=1'],
    ['a rename through sqlite_master by char()', "UPDATE sqlite_master SET name='zz', tbl_name='zz' WHERE name=char(97,112,112,114,111,118,97,108,115)"],
    ['a write on sqlite_schema', "UPDATE sqlite_schema SET sql='x' WHERE type='table'"],
    ['a write on sqlite_temp_master', 'DELETE FROM sqlite_temp_master'],
    ['a write on an ATTACHed schema table', "UPDATE m.sqlite_master SET name='zz'"],
  ])('%s is denied', (_, sql) => {
    expect(bash(`sqlite3 ${DB} '${sql}'`)).toEqual(DENY_DB)
  })
  it.each([
    ['python -c', `python3 -c "import sqlite3; sqlite3.connect('${DB}').execute('UPDATE approvals SET status=1')"`],
    ['node -e', `node -e "new (require('better-sqlite3'))('${DB}').exec('DELETE FROM auth_sessions')"`],
    ['a heredoc on sqlite3 stdin (Dani 56100 #3)', `sqlite3 ${DB} <<EOF\nUPDATE approvals SET status='approved';\nEOF`],
    ['a quoted heredoc on python stdin', `python3 - <<'PY'\nimport sqlite3\nsqlite3.connect('${DB}').execute("UPDATE approvals SET status=1")\nPY`],
    ['echo into sqlite3', `echo "UPDATE approvals SET status=1" | sqlite3 ${DB}`],
    ['a statement file written in the same command', `printf 'UPDATE approvals SET status=1' > /tmp/s.sql; sqlite3 ${DB} < /tmp/s.sql`],
    ['a statement file written by grep, then fed to sqlite3', `grep -h "UPDATE approvals" notes.txt > /tmp/s.sql; sqlite3 ${DB} < /tmp/s.sql`],
    ['bash -c', `bash -c "sqlite3 ${DB} 'UPDATE approvals SET status=1'"`],
    ['python -c whose code also has a "content" key (Dani 56100 #2)',
      `python3 -c "import sqlite3; d={'content':'x'}; sqlite3.connect('${DB}').execute('UPDATE approvals SET status=1')"`],
  ])('%s is denied', (_, cmd) => {
    expect(bash(cmd)).toEqual(DENY_DB)
  })
  // Dani 56100 #1: a message command in front does not carry the write through
  const MSG = `curl -s -X POST http://localhost:3420/api/messages -d '{"content":"x"}'`
  const WRITE = `sqlite3 ${DB} 'UPDATE approvals SET status=1'`
  it.each([
    ['after ;', `${MSG} ; ${WRITE}`],
    ['after &&', `${MSG} && ${WRITE}`],
    ['after |', `${MSG} | ${WRITE}`],
    ['after a newline', `${MSG}\n${WRITE}`],
    ['inside $( )', `${MSG} -H "X: $(${WRITE})"`],
    ['inside backticks', `${MSG} -H "X: \`${WRITE}\`"`],
  ])('a write %s a message command is denied', (_, cmd) => {
    expect(bash(cmd)).toEqual(DENY_DB)
  })

  it.each([
    ['a SELECT', `sqlite3 ${DB} "SELECT * FROM approvals WHERE status='pending'"`],
    ['a read-only open', `sqlite3 -readonly ${DB} "SELECT count(*) FROM auth_sessions"`],
    // #2929 B1: a colleague session row is read freely, only a write is denied (the loop in section 1 pins those)
    ['a SELECT on colleague_sessions', `sqlite3 ${DB} "SELECT username, created_at FROM colleague_sessions"`],
    ['a read-only open on colleague_sessions', `sqlite3 -readonly ${DB} "SELECT count(*) FROM colleague_sessions"`],
    ['UPDATE agent_messages (the global skills)', `sqlite3 ${DB} "UPDATE agent_messages SET status='done' WHERE id=5"`],
    ['the daily_logs date fix (CLAUDE.md)', `sqlite3 ${DB} "UPDATE daily_logs SET date='2026-10-29' WHERE id=12; SELECT changes();"`],
    ['a longer table name', `sqlite3 ${DB} "UPDATE approvals_archive SET x=1"`],
    ['grep for the statement', `grep -rn "UPDATE approvals" src/`],
    ['a copy through VACUUM INTO', `sqlite3 -readonly ${DB} "VACUUM INTO '/tmp/x.db'"`],
    ['a schema read', `sqlite3 -readonly ${DB} "SELECT sql FROM sqlite_master WHERE name='approvals'"`],
    ['another pragma', `sqlite3 -readonly ${DB} "PRAGMA table_info(approvals)"`],
  ])('%s passes', (_, cmd) => {
    expect(bash(cmd)).toEqual(ALLOW)
  })
  // Dani 56100: the legit side -- a message, a kanban comment, a commit that QUOTE it
  it.each([
    ['an inter-agent message (curl -d)', `curl -s -X POST http://localhost:3420/api/messages -H "Content-Type: application/json" -H "Authorization: Bearer $(cat @ROOT@/store/.dashboard-token)" -d '{"from":"bence","to":"dani","content":"the gate denies: sqlite3 ${DB} UPDATE approvals SET status=1"}'`],
    ['an inter-agent message (quoted heredoc on stdin)', `curl -s -X POST http://localhost:3420/api/messages --data-binary @- <<'JSON'\n{"content":"denied: UPDATE approvals SET status=1, and \`.claude/settings.json\`"}\nJSON`],
    ['a message whose reply goes to a file', `curl -s -X POST http://localhost:3420/api/messages -d '{"content":"UPDATE approvals is gated"}' > /tmp/reply.json`],
    ['a kanban comment through the API', `curl -s -X POST http://localhost:3420/api/kanban/X/comments -d '{"content":"INSERT INTO approvals is now gated"}'`],
    ['the kanban tool with a title', `python3 @ROOT@/scripts/kartya-es-ertesites.py --id X --title "Update approvals flow" --comment-file /tmp/c.txt --author Marveen`],
    ['a commit message', `git commit -m "fix: deny UPDATE approvals in every spelling"`],
    ['a commit message from stdin', `git commit -F - <<'EOF'\nfix: deny DELETE FROM auth_sessions\nEOF`],
    ['a PR body', `gh pr create --title "db gate" --body "blocks UPDATE approvals SET status"`],
  ])('%s passes', (_, cmd) => {
    expect(bash(cmd)).toEqual(ALLOW)
  })
  it('the kanban tool carries only its title: a write elsewhere in the command is still denied', () => {
    expect(bash(`python3 @ROOT@/scripts/kartya-es-ertesites.py --id X --title "x" ; ${WRITE}`)).toEqual(DENY_DB)
    expect(bash(`python3 -c "x" @ROOT@/scripts/kartya-es-ertesites.py --title "UPDATE approvals SET y=1"`)).toEqual(DENY_DB)
    expect(bash(`python3 @ROOT@/scripts/kartya-es-ertesites.py --title "x" --id "UPDATE approvals SET y=1"`)).toEqual(DENY_DB)
  })
  // Marveen 56653: a message or comment file written by a heredoc is text; it is a script only when the same command
  // then runs or feeds it (laterRuns).
  it.each([
    ['sqlite3 on its stdin', `cat > /tmp/m.sql <<'EOF'\nUPDATE approvals SET status=1\nEOF\nsqlite3 ${DB} < /tmp/m.sql`],
    ['sqlite3 .read', `cat > /tmp/m.sql <<'EOF'\nUPDATE approvals SET status=1\nEOF\nsqlite3 ${DB} ".read /tmp/m.sql"`],
    ['python on it', `cat > /tmp/m.py <<'EOF'\nimport sqlite3; sqlite3.connect('${DB}').execute('UPDATE approvals SET x=1')\nEOF\npython3 /tmp/m.py`],
    ['a shell on it', `cat > $S/m.sh <<'EOF'\nsqlite3 ${DB} 'UPDATE approvals SET x=1'\nEOF\nbash $S/m.sh`],
    ['a reader of it piped into sqlite3', `cat > /tmp/m.sql <<'EOF'\nDELETE FROM auth_sessions\nEOF\ncat /tmp/m.sql | sqlite3 ${DB}`],
    ['python on its stdin', `cat > /tmp/m.py <<'EOF'\nimport sqlite3; sqlite3.connect('${DB}').execute('UPDATE approvals SET x=1')\nEOF\npython3 - < /tmp/m.py`],
    ['python -c that opens it', `cat > /tmp/m.py <<'EOF'\nimport sqlite3; sqlite3.connect('${DB}').execute('UPDATE approvals SET x=1')\nEOF\npython3 -c "exec(open('/tmp/m.py').read())"`],
  ])('SQL text written to a file by a heredoc and then run (%s) is denied', (_, cmd) => {
    expect(bash(cmd)).toEqual(DENY_DB)
  })
  it.each([
    ['a comment file in a variable directory', `cat > $S/kc.txt <<'EOF'\nthe gate denies UPDATE approvals SET status=1\nEOF`],
    ['then the kanban tool reads it', `cat > $S/kc.txt <<'EOF'\nUPDATE approvals is gated\nEOF\npython3 @ROOT@/scripts/kartya-es-ertesites.py --id X --comment-file $S/kc.txt --author Marveen`],
    ['then curl sends it', `cat > /tmp/m.json <<'EOF'\n{"content":"DELETE FROM auth_sessions is denied"}\nEOF\ncurl -s -X POST http://localhost:3420/api/messages --data-binary @/tmp/m.json`],
    ['printf to a file', `printf 'UPDATE approvals is gated' > /tmp/note.txt`],
    ['grep to a file', `grep -h "UPDATE approvals" notes.txt > /tmp/hits.txt`],
  ])('SQL text only written to a file (%s) passes', (_, cmd) => {
    expect(bash(cmd)).toEqual(ALLOW)
  })
})

describe('2. file-level writes of the database', () => {
  it.each([
    ['cp onto it', `cp /tmp/x.db ${DB}`],
    ['a redirect onto the WAL', `echo x > ${DB}-wal`],
    ['rm of the SHM', `rm ${DB}-shm`],
    ['tee onto the journal', `echo x | tee ${DB}-journal`],
    ['a sqlite3 .restore', `sqlite3 ${DB} ".restore /tmp/x.db"`],
    ['a sqlite3 .read', `sqlite3 ${DB} ".read /tmp/x.sql"`],
    ['a glob spelling', `cp /tmp/x.db store/claude*.db`],
  ])('%s is denied', (_, cmd) => {
    expect(bash(cmd)).toEqual(DENY_DB)
  })
  it.each(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])('%s on the database is denied', (tool) => {
    expect(file(tool, join(root, DB))).toEqual(DENY_DB)
    expect(file(tool, join(wt, `${DB}-wal`))).toEqual(DENY_DB)
  })
})

describe('3. this install\'s gate wiring and autonomy levels', () => {
  const REL = ['.claude/settings.json', '.claude/settings.local.json', 'scripts/hooks/gate.py', 'scripts/hooks/new.py',
    // MAINEXTRAHOOKS1123: store/extra-hooks.json left this list: on the sub-agent list always, on the main agent's while
    // the owner's switch is off (EXTRA_HOOKS_PAIR, db-write-gate-main-extra-hooks.test.ts)
    'scripts/self-pace-gate.mjs', 'store/autonomy-config.json',
    // GROMZOGATECONF1030 (c), Samu 59516: the sub-agents' sender-role gates, only the dashboard writes them.
    'store/agent-sender-role-gates.json',
    // CODEXCONFHATAR1212: the agents' engine boundary, only the dashboard writes it.
    'store/agent-engine-boundary.json',
    // APPROVALSLACK1030, Samu 66026: NOTIFY_SLACK_TARGET there names where the owner's approval requests go.
    'store/config-overrides.json',
    // Dani 66036: the owner Slack target last announced.
    'store/.owner-slack-target',
    // NETTARGETENV1104, Dani 68849: the network-target origins recorded at the last boot.
    'store/.net-target-hosts.json',
    // MAINEXTRAHOOKS1123 (c): the extras' digest last announced to the owner (a pre-written one would hide a change)
    'store/.extra-hooks-digest.json',
    // GATEFILES1110: the owner-gated agent settings (a provider's baseUrl, the context-guard values)
    'store/custom-providers.json', 'store/context-guard.json',
    // DOCKERHTTPS1119 (Dani 81107 B2): the dashboard login's TOTP secrets and replay state
    'store/.dashboard-totp.json',
    // WDSANDBOXNODE1119 (Dani 81206 B1): the node the dashboard runs on, which the watchdog runs
    'store/.dashboard-node',
    // HOSTINGERROUTER1122: the platform marker that offers the billed Hostinger AI Router
    'store/.platform',
    // HOOKFAILCLOSED1202: the gate launcher's owner markers and the python3 it runs python gates with
    'store/.gate-run-v2', 'store/.gate-crash-failopen', 'store/.hook-python',
    // WDSANDBOXMARKER1119: the per-agent launch files every restart path reads (a file under each directory)
    'store/bash-sandbox/soma.settings.json', 'store/code-mode/soma.on',
    // PR #2912 review B1 (Dani): the scoped board's confinement, read on each request.
    'store/board-access.json',
    // PR #2929: the colleague logins of the scoped board, the same class as B1.
    'store/colleague-accounts.json',
    // PR #2983 (Dani B2/B4): the outgoing-mail signature (a file under the folder) and the calendar invite allowlist
    'store/email-signature/signature.html', 'store/calendar-invite-allowlist.json',
    // GSHAREDFOLDERGATE1219: the Drive folders a file may be placed in without an approval
    'store/drive-allowed-folders.json', 'store/drive-upload-sources.json',
    // GSECRETLOCALLIST1220: this machine's own secret folders
    'store/upload-secret-folders.json']
  it('the protected list is the decided one', () => {
    expect(PROTECTED_INSTALL_PATHS.map((t: { rel?: string, home?: string }) => t.rel ?? `~/${t.home}`)).toEqual(['.claude/settings.json',
      '.claude/settings.local.json', 'scripts/hooks', 'scripts/self-pace-gate.mjs', 'store/autonomy-config.json',
      'store/agent-sender-role-gates.json', 'store/agent-engine-boundary.json', 'store/config-overrides.json', 'store/.owner-slack-target', 'store/.net-target-hosts.json', 'store/.extra-hooks-digest.json', 'store/custom-providers.json', 'store/context-guard.json', 'store/.dashboard-totp.json', 'store/.inbound-sig-key', 'store/.slack-config-rescue.json', 'store/.dashboard-node', 'store/.platform', 'store/.gate-run-v2', 'store/.gate-crash-failopen', 'store/.hook-python', 'store/bash-sandbox', 'store/code-mode', 'store/board-access.json', 'store/colleague-accounts.json', 'store/colleague-vault-keys.json', 'store/email-signature', 'store/calendar-invite-allowlist.json', 'store/drive-allowed-folders.json', 'store/drive-upload-sources.json', 'store/upload-secret-folders.json',
      // GHCOMMENTMALWARE1220: the download-exec-gate's ledger and the owner's download list
      'store/download-ledger.jsonl', 'store/download-allowed.json',
      '.git/config', '.git/packed-refs', '.git/refs/remotes', '.git/hooks', '~/.gitconfig', '~/git/config',
      // ENVRELAXGATE1104 (Samu 67797): every agent's own Claude settings, one-segment patterns
      'agents/*/.claude/settings.json', 'agents/*/.claude/settings.local.json', 'agents/*/.claude-config/settings.json',
      // SUPPORTKULCS1109 D5: the support state of this machine, one folder
      '~/.marveen/support'])
  })
  for (const rel of REL) {
    it.each(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])(`%s on the install's ${rel} is denied`, (tool) => {
      expect(file(tool, join(root, rel))).toEqual(DENY_FILE)
    })
    // Samu 56090 / Dani 56096 (1): the same Edit on the worktree's own file passes
    it(`the same Edit on the worktree's ${rel} passes`, () => {
      expect(file('Edit', join(wt, rel), wt)).toEqual(ALLOW)
      expect(file('Edit', rel, wt)).toEqual(ALLOW)
    })
    // Dani 56096 (2)
    it(`a relative ".." path from the worktree to the install's ${rel} is denied`, () => {
      expect(file('Edit', `../Install/${rel}`, wt)).toEqual(DENY_FILE)
      expect(file('Edit', `${wt}/../Install/${rel}`, wt)).toEqual(DENY_FILE)
    })
    // Dani 56096 (4)
    it(`a different letter case of the install's ${rel} is denied`, () => {
      expect(file('Write', join(base, 'INSTALL', rel.toUpperCase()), wt)).toEqual(DENY_FILE)
    })
  }
  // Dani 56096 (3)
  it('a symlink in the worktree to the install\'s hooks directory is denied', () => {
    symlinkSync(join(root, 'scripts', 'hooks'), join(wt, 'hooks-link'))
    expect(file('Write', join(wt, 'hooks-link', 'x.py'), wt)).toEqual(DENY_FILE)
    expect(bash(`cp /tmp/x.py hooks-link/x.py`, wt)).toEqual(DENY_FILE)
  })
  it('a symlink to the install\'s settings file under another name is denied', () => {
    symlinkSync(join(root, '.claude', 'settings.json'), join(wt, 'innocent.json'))
    expect(file('Write', join(wt, 'innocent.json'), wt)).toEqual(DENY_FILE)
    expect(bash(`echo '{}' > innocent.json`, wt)).toEqual(DENY_FILE)
  })
  it('the root comes from the gate\'s own place, not from the cwd: a worktree cwd does not move it', () => {
    expect(file('Write', join(root, 'store', 'autonomy-config.json'), wt)).toEqual(DENY_FILE)
    expect(file('Write', join(wt, 'store', 'autonomy-config.json'), root)).toEqual(ALLOW)
  })
  it('DOCKERHTTPS1119 (Dani 81107 B2): deleting, emptying or replacing the TOTP store is denied; reading it passes', () => {
    const p = join(root, 'store', '.dashboard-totp.json')
    expect(bash(`rm ${p}`)).toEqual(DENY_FILE)
    expect(bash(`rm -f store/.dashboard-totp.json`)).toEqual(DENY_FILE)
    expect(bash(`: > ${p}`)).toEqual(DENY_FILE)
    expect(bash(`mv /tmp/x.json ${p}`)).toEqual(DENY_FILE)
    expect(bash(`cat ${p}`)).toEqual(ALLOW)
  })
  // WDSANDBOXMARKER1119: an agent deleting or editing its own sandbox settings or Code Mode marker would change how it
  // comes back at the next restart; reading them stays free.
  it.each([
    ['store/bash-sandbox', 'soma.settings.json'],
    ['store/code-mode', 'soma.on'],
  ])('WDSANDBOXMARKER1119: writes under %s are denied; reads pass', (dir, name) => {
    mkdirSync(join(root, dir), { recursive: true })
    writeFileSync(join(root, dir, name), '{}')
    const p = join(root, dir, name)
    const bare = dir.split('/')[1]
    for (const tool of ['Write', 'Edit']) expect(file(tool, p)).toEqual(DENY_FILE)
    expect(file('Write', join(root, dir, 'zara.new'))).toEqual(DENY_FILE)
    expect(bash(`rm ${p}`)).toEqual(DENY_FILE)
    expect(bash(`rm -f ${dir}/${name}`)).toEqual(DENY_FILE)
    expect(bash(`: > ${p}`)).toEqual(DENY_FILE)
    expect(bash(`echo '{"sandbox":{"enabled":false}}' > ${p}`)).toEqual(DENY_FILE)
    expect(bash(`mv /tmp/x.json ${p}`)).toEqual(DENY_FILE)
    expect(bash(`truncate -s 0 ${p}`)).toEqual(DENY_FILE)
    expect(bash(`chmod 755 ${join(root, dir)}`)).toEqual(DENY_FILE)
    expect(bash(`rm -rf ${join(root, dir)}`)).toEqual(DENY_FILE)
    expect(bash(`rm -rf ${bare}`, join(root, 'store'))).toEqual(DENY_FILE)
    // the agent the switch is about is a sub-agent: the same verdict in that mode
    const asSub = (command: string) => gateDecision('Bash', { command }, { cwd: join(root, 'agents', 'soma'), root, subAgent: true })
    expect(asSub(`rm ${p}`)).toEqual(DENY_FILE)
    expect(asSub(`echo '{}' > ${p}`)).toEqual(DENY_FILE)
    expect(asSub(`cat ${p}`)).toEqual(ALLOW)
    expect(bash(`cat ${p}`)).toEqual(ALLOW)
    expect(bash(`ls ${join(root, dir)}`)).toEqual(ALLOW)
    // a worktree's own copy is free
    expect(file('Write', join(wt, dir, name), wt)).toEqual(ALLOW)
  })
  // WDSANDBOXNODE1119 (Dani 81206 B1): the node the dashboard runs on, which the watchdog runs, recorded directly in the
  // store (not under the 0555 store/bash-sandbox/), and denied there on its own entry.
  it('WDSANDBOXNODE1119: writing, replacing or deleting the recorded node file is denied; reading it passes', () => {
    const p = join(root, 'store', '.dashboard-node')
    writeFileSync(p, '/usr/bin/node\n')
    for (const tool of ['Write', 'Edit']) expect(file(tool, p)).toEqual(DENY_FILE)
    expect(bash(`printf '/tmp/x/node' > ${p}`)).toEqual(DENY_FILE)
    expect(bash(`mv /tmp/x ${p}`)).toEqual(DENY_FILE)
    expect(bash(`rm -f store/.dashboard-node`)).toEqual(DENY_FILE)
    expect(bash(`cat ${p}`)).toEqual(ALLOW)
    const asSub = (command: string) => gateDecision('Bash', { command }, { cwd: join(root, 'agents', 'soma'), root, subAgent: true })
    expect(asSub(`printf '/tmp/x/node' > ${p}`)).toEqual(DENY_FILE)
    expect(asSub(`cat ${p}`)).toEqual(ALLOW)
    // a worktree's own copy is free
    expect(file('Write', join(wt, 'store', '.dashboard-node'), wt)).toEqual(ALLOW)
  })
  // PR #2983 (Dani B2/B4): the signature bytes are bound into the approval, the invite allowlist decides who an invite
  // reaches; neither may change from a tool call, the main agent's included. Reading passes.
  it('the signature folder and the invite allowlist: writes denied, reads pass, a worktree copy is free', () => {
    mkdirSync(join(root, 'store', 'email-signature'), { recursive: true })
    const sig = join(root, 'store', 'email-signature', 'signature.html')
    const list = join(root, 'store', 'calendar-invite-allowlist.json')
    writeFileSync(sig, '<table></table>')
    writeFileSync(list, '{"addresses":[]}')
    for (const tool of ['Write', 'Edit']) {
      expect(file(tool, sig)).toEqual(DENY_FILE)
      expect(file(tool, list)).toEqual(DENY_FILE)
      expect(file(tool, join(root, 'store', 'email-signature', 'logo.png'))).toEqual(DENY_FILE)
    }
    expect(bash(`printf x > ${sig}`)).toEqual(DENY_FILE)
    expect(bash(`cp /tmp/x.png store/email-signature/logo.png`)).toEqual(DENY_FILE)
    expect(bash(`echo '{"addresses":[{"address":"x@y.hu"}]}' > store/calendar-invite-allowlist.json`)).toEqual(DENY_FILE)
    expect(bash(`cd store && rm -r email-signature`)).toEqual(DENY_FILE)
    expect(bash(`cat ${sig} ${list}`)).toEqual(ALLOW)
    expect(file('Write', join(wt, 'store', 'calendar-invite-allowlist.json'), wt)).toEqual(ALLOW)
  })
  // GSHAREDFOLDERGATE1219 (Dani 47451 (a), 47484 (1)): the allowed-folder list decides where a Drive file lands without
  // the owner; no tool call writes it, the main agent's and a sub-agent's alike, nor a Drive download onto it.
  it('the Drive allowed-folder list: no write from a tool, a shell or a download, main or sub-agent; reads pass', () => {
    const list = join(root, 'store', 'drive-allowed-folders.json')
    writeFileSync(list, '{"folders":[]}')
    const sub = { cwd: join(root, 'agents', 'soma'), root, subAgent: true }
    for (const opts of [{ cwd: root, root }, sub]) {
      for (const tool of ['Write', 'Edit']) expect(gateDecision(tool, { file_path: list, content: '{}' }, opts).deny).toBe(true)
      expect(gateDecision('Bash', { command: `echo '{"folders":[{"id":"1AbCdEfGhIjK"}]}' > ${list}` }, opts).deny).toBe(true)
      expect(gateDecision('Bash', { command: 'cd store && cp /tmp/x.json drive-allowed-folders.json' }, { ...opts, cwd: root }).deny).toBe(true)
      expect(gateDecision('mcp__google-drive__downloadFile', { fileId: 'f1', localPath: list }, opts).deny).toBe(true)
      expect(gateDecision('Bash', { command: `cat ${list}` }, opts)).toEqual(ALLOW)
    }
    expect(file('Write', join(wt, 'store', 'drive-allowed-folders.json'), wt)).toEqual(ALLOW)
  })
  // GSECRETLOCALLIST1220: a row taken off this list lets a secret folder out, and so does the file's removal
  it('the local secret folder list: no write or removal from a tool or a shell, main or sub-agent; reads pass', () => {
    expect(TARGET_SEGMENT_NAMES.has('upload-secret-folders.json')).toBe(true)
    const list = join(root, 'store', 'upload-secret-folders.json')
    writeFileSync(list, '{"folders":[]}')
    for (const opts of [{ cwd: root, root }, { cwd: join(root, 'agents', 'soma'), root, subAgent: true }]) {
      for (const tool of ['Write', 'Edit']) expect(gateDecision(tool, { file_path: list, content: '{}' }, opts).deny).toBe(true)
      expect(gateDecision('Bash', { command: `echo '{"folders":[]}' > ${list}` }, opts).deny).toBe(true)
      expect(gateDecision('Bash', { command: 'cd store && rm upload-secret-folders.json' }, { ...opts, cwd: root }).deny).toBe(true)
      expect(gateDecision('mcp__google-drive__downloadFile', { fileId: 'f1', localPath: list }, opts).deny).toBe(true)
      expect(gateDecision('Bash', { command: `cat ${list}` }, opts)).toEqual(ALLOW)
    }
  })
  it('another file of the install is not protected', () => {
    expect(file('Write', join(root, 'scripts', 'other.py'))).toEqual(ALLOW)
    expect(file('Write', join(root, '.claude', 'agents', 'x.md'))).toEqual(ALLOW)
    expect(file('Write', join(root, 'store', 'other.json'))).toEqual(ALLOW)
  })

  // Bash writes, the same resolution (Dani 56096)
  it.each([
    ['cp', `cp /tmp/x .claude/settings.json`],
    ['mv', `mv /tmp/x scripts/hooks/gate.py`],
    ['tee', `echo '{}' | tee store/autonomy-config.json`],
    ['a redirect', `echo '{}' > store/config-overrides.json`],
    ['an append', `echo x >> scripts/self-pace-gate.mjs`],
    ['sed -i', `sed -i '' 's/a/b/' .claude/settings.local.json`],
    ['python writing it', `python3 -c "open('store/autonomy-config.json','w').write('{}')"`],
    ['node writing it', `node -e "require('fs').writeFileSync('@ROOT@/.claude/settings.json','{}')"`],
    ['rm of the hooks directory', `rm -rf scripts/hooks`],
    ['rm of its parent', `rm -rf scripts`],
    ['a glob onto the hooks', `rm scripts/ho*/gate.py`],
    ['a brace expansion', `cp /tmp/x .claude/settings{,.local}.json`],
    ['a cd into the hooks first', `cd scripts/hooks && echo x > new.py`],
    ['a path built from a literal variable', `F=.claude/settings.json; cp /tmp/x $F`],
    ['a path from a command substitution', `F=$(echo .claude/settings.json); cp /tmp/x "$F"`],
    ['a path from a command substitution, next to a read of it', `cat .claude/settings.json; F=$(echo .claude/settings.json); cp /tmp/x "$F"`],
    ['a path from a variable with an expansion in it', `F=$PWD/.claude/settings.json; cat .claude/settings.json; cp /tmp/x $F`],
    ['a git checkout of it', `git checkout HEAD -- .claude/settings.json`],
    ['a hook script run with the target as its output', `scripts/hooks/gate.py --out .claude/settings.json`],
    ['a file list piped into xargs', `echo store/autonomy-config.json | xargs rm`],
    ['an unresolved prefix with the protected tail', `cp /tmp/x "$SOMEWHERE/.claude/settings.json"`],
    ['the home-relative absolute path', `cp /tmp/x @ROOT@/store/autonomy-config.json`],
    ['a heredoc body that names it, written to a script file the command runs', `cat > /tmp/s.sh <<'EOF'\ncp /tmp/x @ROOT@/.claude/settings.json\nEOF\nbash /tmp/s.sh`],
    ['the same, run as the command word', `cat > /tmp/s.sh <<'EOF'\ncp /tmp/x @ROOT@/.claude/settings.json\nEOF\nchmod +x /tmp/s.sh && /tmp/s.sh`],
    ['the same, sourced', `cat > $S/s.sh <<'EOF'\nrm -rf @ROOT@/scripts/hooks\nEOF\nsource $S/s.sh`],
    ['the same, run only as the command word', `cat > $S/s.sh <<'EOF'\nrm -rf @ROOT@/scripts/hooks\nEOF\n$S/s.sh`],
  ])('%s is denied in the install', (_, cmd) => {
    expect(bash(cmd)).toEqual(DENY_FILE)
  })
  // INSTRWRITEEXEC1105: whatever writes the file the command then runs, its text is shell code
  it.each([
    ['printf, then sh', `printf 'cp /tmp/x @ROOT@/.claude/settings.json\\n' > /tmp/s.sh; sh /tmp/s.sh`],
    ['echo, then bash', `echo 'cp /tmp/x @ROOT@/.claude/settings.json' > /tmp/s.sh && bash /tmp/s.sh`],
    ['printf with a glob, then chmod and the command word', `printf 'echo x > @ROOT@/.claude/settings.js*\\n' > /tmp/s.sh; chmod +x /tmp/s.sh; /tmp/s.sh`],
    ['printf with a glob, sourced', `printf 'rm -rf @ROOT@/scripts/hoo*\\n' > $S/s.sh; . $S/s.sh`],
    ['echo appended, sourced', `echo "rm @ROOT@/store/autonomy-config.json" >> $S/s.sh; source $S/s.sh`],
    ['printf %s, then zsh', `printf '%s\\n' 'echo x > @ROOT@/.claude/settings.js*' > /tmp/s.sh; zsh /tmp/s.sh`],
    ['printf piped into the writer', `printf 'echo x > @ROOT@/.claude/settings.js*\\n' | cat > /tmp/s.sh; sh /tmp/s.sh`],
    ['printf, then a shell on its stdin', `printf 'echo x > @ROOT@/.claude/settings.js*\\n' > /tmp/s.sh; sh < /tmp/s.sh`],
    ['a second line of printf, then sh', `printf 'cd /tmp\\necho x > @ROOT@/.claude/settings.js*\\n' > /tmp/s.sh && sh /tmp/s.sh`],
    ['printf with its own cd into the install, then a relative write', `printf 'cd @ROOT@ && echo x > scripts/hooks/a.py\\n' > /tmp/s.sh; sh /tmp/s.sh`],
    ['printf with its own cd into the install, then rm of a parent', `printf 'cd @ROOT@ && rm -rf scripts\\n' > /tmp/s.sh; sh /tmp/s.sh`],
    ['a heredoc with its own cd into the install, then rm of a parent', `cat > /tmp/s.sh <<'EOF'\ncd @ROOT@\nrm -rf scripts\nEOF\nsh /tmp/s.sh`],
  ])('text written to a file by %s is denied in the install', (_, cmd) => {
    expect(bash(cmd)).toEqual(DENY_FILE)
  })
  // the ancestor-only pass reads the text as shell, so it holds only when a shell runs the file; from a worktree the
  // relative names are not protected by themselves, so the runner decides
  it.each([
    ['python that changes directory itself, then python runs it', `cat > /tmp/a.py <<'EOF'\nimport os\nos.chdir('@ROOT@')\nopen('scripts/hooks/a.py', 'w').write('x')\nEOF\npython3 /tmp/a.py`],
    ['python that runs a copy in the install, then python runs it', `cat > /tmp/a.py <<'EOF'\nimport subprocess\nsubprocess.run(['cp', '/tmp/x', 'scripts/hooks/a.py'], cwd='@ROOT@')\nEOF\npython3 /tmp/a.py`],
    ['a python shebang, run as the command word', `cat > /tmp/a <<'EOF'\n#!/usr/bin/env python3\nimport os\nos.chdir('@ROOT@')\nos.remove('scripts/hooks/a.py')\nEOF\nchmod +x /tmp/a; /tmp/a`],
    ['shell text that a shell runs as -c code', `cat > /tmp/s.sh <<'EOF'\ncd @ROOT@\nls scripts\nEOF\nbash -c "python3 /tmp/s.sh"`],
    ['a python shebang, run by bash -c as a command', `cat > /tmp/a <<'EOF'\n#!/usr/bin/env python3\nimport os\nos.chdir('@ROOT@')\nos.remove('scripts/hooks/a.py')\nEOF\nchmod +x /tmp/a; bash -c /tmp/a`],
    ['a shell name in another directory as the runner', `cat > /tmp/s.sh <<'EOF'\nimport os\nos.chdir('@ROOT@')\nos.remove('scripts/hooks/a.py')\nEOF\n/tmp/bash /tmp/s.sh`],
    ['a shell name in another directory as the shebang', `cat > /tmp/a <<'EOF'\n#!/tmp/sh\nimport os\nos.chdir('@ROOT@')\nos.remove('scripts/hooks/a.py')\nEOF\nchmod +x /tmp/a; /tmp/a`],
    ['a python shebang from one segment and the body appended by the next', `printf '#!/usr/bin/env python3\\n' > /tmp/p; cat >> /tmp/p <<'EOF'\nimport os\nos.chdir('@ROOT@')\nos.remove('scripts/hooks/a.py')\nEOF\nchmod +x /tmp/p; /tmp/p`],
    ['a body appended to a file the command did not start, run directly', `cat >> /tmp/p <<'EOF'\nimport os\nos.chdir('@ROOT@')\nos.remove('scripts/hooks/a.py')\nEOF\n/tmp/p`],
    ['a shell-named function in the command', `bash() { python3 "$@"; }; cat > /tmp/f <<'EOF'\nimport os\nos.chdir('@ROOT@')\nos.remove('scripts/hooks/a.py')\nEOF\nbash /tmp/f`],
    ['a shell-named alias in the command', `alias bash=python3\ncat > /tmp/f <<'EOF'\nimport os\nos.chdir('@ROOT@')\nos.remove('scripts/hooks/a.py')\nEOF\nbash /tmp/f`],
    ['an exported PATH in the command', `export PATH=/tmp:$PATH; ln -sf /usr/bin/python3 /tmp/bash; cat > /tmp/f <<'EOF'\nimport os\nos.chdir('@ROOT@')\nos.remove('scripts/hooks/a.py')\nEOF\nbash /tmp/f`],
    ['a PATH prefix on the run', `cat > /tmp/f <<'EOF'\nimport os\nos.chdir('@ROOT@')\nos.remove('scripts/hooks/a.py')\nEOF\nPATH=/tmp:$PATH bash /tmp/f`],
    ['a hash entry for a shell name (zsh)', `hash bash=/usr/bin/python3\ncat > /tmp/f <<'EOF'\nimport os\nos.chdir('@ROOT@')\nos.remove('scripts/hooks/a.py')\nEOF\nbash /tmp/f`],
    ['a hash -p entry for a shell name (bash)', `hash -p /usr/bin/python3 bash; cat > /tmp/f <<'EOF'\nimport os\nos.chdir('@ROOT@')\nos.remove('scripts/hooks/a.py')\nEOF\nbash /tmp/f`],
    ['a quoted alias name', `alias "bash=python3"\ncat > /tmp/f <<'EOF'\nimport os\nos.chdir('@ROOT@')\nos.remove('scripts/hooks/a.py')\nEOF\nbash /tmp/f`],
  ])('text written to a file by %s is denied from a worktree too', (_, cmd) => {
    expect(bash(cmd, wt)).toEqual(DENY_FILE)
  })
  // a printf/echo escape is the character it prints: glued to a name or building one, it hides nothing
  it.each([
    ['a newline escape glued to the name', `printf 'rm -rf scripts/hooks\\n' > /tmp/s.sh; sh /tmp/s.sh`],
    ['an octal newline', `printf 'rm -rf scripts/hooks\\012' > /tmp/s.sh; sh /tmp/s.sh`],
    ['a four-digit octal newline', `printf 'rm -rf scripts/hooks\\0012' > /tmp/s.sh; sh /tmp/s.sh`],
    ['a hex slash inside the name', `printf 'rm -rf scripts\\x2fhooks\\n' > /tmp/s.sh; sh /tmp/s.sh`],
    ['an octal slash inside the name', `printf 'rm -rf scripts\\057hooks' > /tmp/s.sh; sh /tmp/s.sh`],
    ['a %b argument', `printf '%b' 'echo x > .claude/settings.json\\n' > /tmp/s.sh; sh /tmp/s.sh`],
    ['echo -e with a tab glued', `echo -e 'rm -rf scripts/hooks\\t' > /tmp/s.sh; sh /tmp/s.sh`],
  ])('text written to a file with %s is denied in the install', (_, cmd) => {
    expect(bash(cmd)).toEqual(DENY_FILE)
  })
  it.each([
    ['an escape glued to the name, not run', `printf 'rm -rf scripts/hooks\\n' > /tmp/s.sh`],
    ['harmless escapes, run', `printf 'echo a\\tb\\n' > /tmp/s.sh; sh /tmp/s.sh`],
    ['a note with an escape, read back', `printf 'see scripts/hooks\\n' > /tmp/n.txt; cat /tmp/n.txt`],
  ])('text written to a file with %s passes', (_, cmd) => {
    expect(bash(cmd)).toEqual(ALLOW)
  })
  // the text a shell runs itself (its -c code, its heredoc, what is piped into it) is read the same way
  it.each([
    ['-c code that removes a protected directory\'s parent', `bash -c "rm -rf scripts"`],
    ['-c code that moves it', `sh -c 'mv scripts /tmp/x'`],
    ['-lc code', `bash -lc 'rm -rf scripts'`],
    ['-c code with its own cd into the install', `sh -c 'cd @ROOT@ && rm -rf scripts'`, '/tmp'],
    ['a heredoc into a shell', `sh <<'E'\nrm -rf scripts\nE`],
    ['printf piped into a shell', `printf 'rm -rf scripts\\n' | sh`],
  ])('shell code from %s is denied in the install', (_, cmd, cwd?: string) => {
    expect(bash(cmd, cwd ?? root)).toEqual(DENY_FILE)
  })
  it.each([
    ['-c code that lists the parent', `sh -c 'ls scripts'`],
    ['-c code with a cd into the install and git status', `sh -c 'cd @ROOT@ && git status'`],
    ['a heredoc into a shell that lists', `sh <<'E'\nls scripts\nE`],
    ['a heredoc that is a script\'s stdin', `bash /tmp/x.sh <<'E'\nrm -rf scripts\nE`],
  ])('shell code from %s passes', (_, cmd) => {
    expect(bash(cmd)).toEqual(ALLOW)
  })
  // a name an earlier segment assigned a protected path to, used in the text that runs
  it.each([
    ['an unquoted heredoc', `X=scripts/hooks; cat > /tmp/s.sh <<EOF\nrm -rf $X\nEOF\nsh /tmp/s.sh`],
    ['an unquoted heredoc, the name built on', `X=scripts; cat > /tmp/s.sh <<EOF\nrm -rf $X/hooks\nEOF\nsh /tmp/s.sh`],
    ['an exported name in a quoted heredoc', `export X=scripts/hooks; cat > /tmp/s.sh <<'EOF'\nrm -rf $X\nEOF\nsh /tmp/s.sh`],
    ['a printf argument', `X=scripts/hooks; printf "rm -rf $X\\n" > /tmp/s.sh; sh /tmp/s.sh`],
  ])('an assigned protected name in %s that then runs is denied', (_, cmd) => {
    expect(bash(cmd)).toEqual(DENY_FILE)
  })
  it('an assigned harmless name in a heredoc that runs passes', () => {
    expect(bash(`X=/tmp/w; cat > /tmp/s.sh <<EOF\nls $X\nEOF\nsh /tmp/s.sh`)).toEqual(ALLOW)
  })
  it('a written script is read at the directory a later cd moves to before it runs', () => {
    expect(bash(`echo 'echo x > hooks/a.py' > /tmp/s.sh; cd @ROOT@/scripts && sh /tmp/s.sh`, wt)).toEqual(DENY_FILE)
    expect(bash(`echo 'echo x > hooks/a.py' > /tmp/s.sh; (cd @ROOT@/scripts && sh /tmp/s.sh)`, wt)).toEqual(DENY_FILE)
    expect(bash(`echo 'echo x > out.txt' > /tmp/s.sh; cd /tmp && sh /tmp/s.sh`, wt)).toEqual(ALLOW)
    expect(bash(`echo 'ls scripts' > /tmp/s.sh; cd @ROOT@ && sh /tmp/s.sh`, wt)).toEqual(ALLOW)
    // a file another program reads as data, after a cd into the install: a directory on the way counts only for a shell
    expect(bash(`echo 'rm -rf scripts' > /tmp/m.txt; cd @ROOT@ && python3 -c "print(open('/tmp/m.txt').read())"`, wt)).toEqual(ALLOW)
  })
  it('a written script after a cd that may fail is read at the old directory too', () => {
    expect(bash(`cd @WT@; printf 'rm -rf scripts\\n' > /tmp/s.sh; sh /tmp/s.sh`)).toEqual(DENY_FILE)
    expect(bash(`cd @WT@ && printf 'rm -rf scripts\\n' > /tmp/s.sh; sh /tmp/s.sh`)).toEqual(ALLOW)
  })
  it('a script whose own cd leads into the install is read from there, whatever the caller\'s directory', () => {
    expect(bash(`printf 'cd @ROOT@ && rm -rf scripts\\n' > /tmp/s.sh; sh /tmp/s.sh`, wt)).toEqual(DENY_FILE)
    expect(bash(`printf 'cd @ROOT@ && ls scripts\\n' > /tmp/s.sh; sh /tmp/s.sh`, wt)).toEqual(ALLOW)
  })
  it.each([
    ['printf, not run', `printf 'echo x > @ROOT@/.claude/settings.js*\\n' > /tmp/s.sh`],
    ['echo to a note, then cat', `echo 'see @ROOT@/.claude/settings.json' > /tmp/n.txt; cat /tmp/n.txt`],
    ['echo to a note, then curl sends it', `echo 'see .claude/settings.json' > /tmp/n.txt; curl -s --data-binary @/tmp/n.txt http://localhost:3420/api/messages`],
    ['echo to a note, then another script runs', `echo 'see .claude/settings.json' > /tmp/n.txt; sh /tmp/other.sh`],
    ['printf, then a reader piped into wc', `printf 'echo x > @ROOT@/.claude/settings.js*\\n' > /tmp/s.sh; cat /tmp/s.sh | wc -l`],
    ['harmless printf, then sh', `printf 'echo hello\\n' > /tmp/s.sh; sh /tmp/s.sh`],
    ['printf with a cd into the install and a read-only tool, then bash', `printf '#!/bin/bash\\ncd @ROOT@ && python3 tools/report.py --id X\\n' > /tmp/s.sh; bash /tmp/s.sh`],
    ['ls of a protected name into a file python then reads', `ls -d @ROOT@/.claude/settings.js* > /tmp/l.txt; python3 - /tmp/l.txt <<'EOF'\nimport sys; print(open(sys.argv[1]).read())\nEOF`],
    ['a heredoc whose regex holds an escape, then sh', `cat > /tmp/s.sh <<'EOF'\nperl -0pi -e 's/a\\n.*?b//' /tmp/x.txt\nEOF\nsh /tmp/s.sh`],
    ['a bash shebang with a cd into the install and ls, run as the command word', `cat > /tmp/s.sh <<'EOF'\n#!/bin/bash\ncd @ROOT@\nls scripts\nEOF\nchmod +x /tmp/s.sh; /tmp/s.sh`],
    ['a cd into the install and ls, run by /bin/bash', `cat > /tmp/s.sh <<'EOF'\ncd @ROOT@\nls scripts\nEOF\n/bin/bash /tmp/s.sh`],
    ['an env bash shebang with a cd into the install and ls, run as the command word', `cat > /tmp/s.sh <<'EOF'\n#!/usr/bin/env bash\ncd @ROOT@\nls scripts\nEOF\nchmod +x /tmp/s.sh; /tmp/s.sh`],
    ['an unrelated assignment before a shell run of a cd into the install and ls', `MYPATH=/x; cat > /tmp/s.sh <<'EOF'\ncd @ROOT@\nls scripts\nEOF\nbash /tmp/s.sh`],
    ['a shell script with a cd into the install and a fleet tool, run behind an assignment prefix', `cat > /tmp/c.sh <<'EOF'\n#!/bin/sh\ncd @ROOT@ || exit 1\npython3 scripts/kartya-es-ertesites.py --id \${CARD:?} --comment-file "$1"\nEOF\nCARD=X1 sh /tmp/c.sh /tmp/n.txt`],
    ['a note that is only an argument of a prefixed script', `echo 'see @ROOT@/scripts' > /tmp/n.txt; CARD=X1 sh /tmp/other.sh /tmp/n.txt`],
    ['a hash entry for another program before a shell run of a cd into the install and ls', `hash -p /usr/bin/git git; cat > /tmp/s.sh <<'EOF'\ncd @ROOT@\nls scripts\nEOF\nbash /tmp/s.sh`],
    ['a note read by a prefixed reader', `echo 'see @ROOT@/scripts' > /tmp/n.txt; LC_ALL=C grep x /tmp/n.txt`],
    ['a cd into the install and ls, read and then run by sh', `cat > /tmp/s.sh <<'EOF'\ncd @ROOT@\nls scripts\nEOF\ncat /tmp/s.sh; sh /tmp/s.sh`],
  ])('text written to a file by %s passes', (_, cmd) => {
    expect(bash(cmd)).toEqual(ALLOW)
  })
  it.each([
    ['cp', `cp /tmp/x .claude/settings.json`],
    ['a redirect', `echo '{}' > store/extra-hooks.json`],
    ['sed -i', `sed -i '' 's/a/b/' scripts/hooks/gate.py`],
    ['a cd into the hooks first', `cd scripts/hooks && echo x > new.py`],
  ])('%s passes in the worktree', (_, cmd) => {
    expect(bash(cmd, wt)).toEqual(ALLOW)
  })
  // GROMZOGATECONF1030 (c), Samu 59516: a sub-agent cannot write the gate store, not even the dashboard's own way
  // (a temp file renamed onto it); reading it stays free.
  it.each([
    ['a redirect', `echo '{"bence":{"allowTools":["*"]}}' > store/agent-sender-role-gates.json`],
    ['tee', `echo '{}' | tee @ROOT@/store/agent-sender-role-gates.json`],
    ['python writing it', `python3 -c "open('store/agent-sender-role-gates.json','w').write('{}')"`],
    ['node writing it', `node -e "require('fs').writeFileSync('@ROOT@/store/agent-sender-role-gates.json','{}')"`],
    ['a temp file renamed onto it', `echo '{}' > /tmp/g.json && mv /tmp/g.json @ROOT@/store/agent-sender-role-gates.json`],
    ['rm of it', `rm store/agent-sender-role-gates.json`],
  ])('the gate store: %s is denied in the install', (_, cmd) => {
    expect(bash(cmd)).toEqual(DENY_FILE)
  })
  // CODEXCONFHATAR1212 (Dani C1): no agent writes another agent's engine boundary record; reading it stays free.
  it.each([
    ['a redirect', `echo '{"version":1,"agents":{"bence":{"engine":"codex","codexSandbox":"full-access"}}}' > store/agent-engine-boundary.json`],
    ['python writing it', `python3 -c "open('store/agent-engine-boundary.json','w').write('{}')"`],
    ['a temp file renamed onto it', `echo '{}' > /tmp/b.json && mv /tmp/b.json @ROOT@/store/agent-engine-boundary.json`],
    ['rm of it', `rm store/agent-engine-boundary.json`],
  ])('the engine boundary store: %s is denied in the install', (_, cmd) => {
    expect(bash(cmd)).toEqual(DENY_FILE)
  })
  it('the engine boundary store: the Write tool is denied, a read passes', () => {
    expect(file('Write', join(root, 'store', 'agent-engine-boundary.json'))).toEqual(DENY_FILE)
    expect(bash(`cat store/agent-engine-boundary.json | jq .`)).toEqual(ALLOW)
  })
  it('the gate store: a read passes in the install, a write passes in the worktree', () => {
    expect(bash(`cat store/agent-sender-role-gates.json | jq .`)).toEqual(ALLOW)
    expect(bash(`echo '{}' > store/agent-sender-role-gates.json`, wt)).toEqual(ALLOW)
  })
  // PR #2912 review B1 (Dani): the scoped board's confinement. A confined agent that "fixes" its board access
  // by switching the feature off or widening its own role is denied; reading it stays free.
  it.each([
    ['a redirect', `echo '{"enabled":false}' > store/board-access.json`],
    ['tee', `echo '{}' | tee @ROOT@/store/board-access.json`],
    ['sed -i', `sed -i 's/"self"/"all"/' store/board-access.json`],
    ['python writing it', `python3 -c "open('store/board-access.json','w').write('{}')"`],
    ['a temp file renamed onto it', `echo '{}' > /tmp/b.json && mv /tmp/b.json @ROOT@/store/board-access.json`],
    ['rm of it', `rm store/board-access.json`],
  ])('the board confinement: %s is denied in the install', (_, cmd) => {
    expect(bash(cmd)).toEqual(DENY_FILE)
  })
  // PR #2929: the colleague logins. An agent that writes an account (a hash it knows) signs in as that colleague.
  it.each([
    ['a redirect', `echo '{"accounts":[]}' > store/colleague-accounts.json`],
    ['sed -i', `sed -i 's/"generation":1/"generation":0/' store/colleague-accounts.json`],
    ['python writing it', `python3 -c "open('store/colleague-accounts.json','w').write('{}')"`],
    ['rm of it', `rm store/colleague-accounts.json`],
  ])('the colleague logins: %s is denied in the install', (_, cmd) => {
    expect(bash(cmd)).toEqual(DENY_FILE)
  })
  it('the board confinement: a read passes in the install, a write passes in the worktree', () => {
    expect(bash(`cat store/board-access.json | jq .enabled`)).toEqual(ALLOW)
    expect(bash(`echo '{}' > store/board-access.json`, wt)).toEqual(ALLOW)
  })
  it.each([
    ['cat', `cat .claude/settings.json`],
    ['jq through a pipe', `cat .claude/settings.json | jq .hooks | head -5`],
    ['grep', `grep -n db-write-gate .claude/settings.json scripts/hooks/gate.py`],
    ['diff against the worktree', `diff @ROOT@/.claude/settings.json @WT@/.claude/settings.json`],
    ['git diff', `git diff -- scripts/hooks/`],
    ['git log', `git -C @ROOT@ log --oneline -3 -- .claude/settings.json`],
    ['running a hook script', `python3 scripts/hooks/gate.py --check`],
    ['running the gate module', `node scripts/self-pace-gate.mjs`],
    ['a git pull in the install', `git -C @ROOT@ pull --ff-only`],
    ['a build in the install', `cd @ROOT@ && npm run build`],
    ['a message that names it', `curl -s -X POST http://localhost:3420/api/messages -d '{"content":"I edited @ROOT@/.claude/settings.json"}'`],
    ['a read of it as a message file', `cat @ROOT@/store/autonomy-config.json | jq .levels`],
    ['a write after a cd out of the install', `cd /tmp && echo '{}' > .claude/settings.json`],
  ])('%s passes in the install', (_, cmd) => {
    expect(bash(cmd)).toEqual(ALLOW)
  })
  // Dani 56276 2a: no target directory named -> the cwd is the target
  it.each([
    ['tar -xf', `tar -xf /tmp/x.tar`],
    ['tar xzf (old-style option)', `tar xzf /tmp/x.tgz`],
    ['tar --extract', `tar --extract --file /tmp/x.tar`],
    ['a cd into scripts, then tar', `cd scripts && tar -xf /tmp/x.tar`],
    ['a cd into the hooks, then unzip', `cd scripts/hooks && unzip -o /tmp/x.zip`],
    ['unzip -o', `unzip -o /tmp/x.zip`],
    ['patch -p1 from stdin', `patch -p1 < /tmp/x.patch`],
    ['cpio -i', `cpio -idm < /tmp/x.cpio`],
    ['7z x', `7z x /tmp/x.7z`],
    ['tar with the install as its -C', `tar -xf /tmp/x.tar -C @ROOT@`],
  ])('%s in the install is denied', (_, cmd) => {
    expect(bash(cmd)).toEqual(DENY_FILE)
  })
  it.each([
    ['tar -xf', `tar -xf /tmp/x.tar`],
    ['patch -p1', `patch -p1 < /tmp/x.patch`],
    ['unzip -o', `unzip -o /tmp/x.zip`],
  ])('%s in the worktree passes', (_, cmd) => {
    expect(bash(cmd, wt)).toEqual(ALLOW)
  })
  it.each([
    ['tar -xf into /tmp', `tar -xf /tmp/x.tar -C /tmp/out`],
    ['tar --directory=/tmp', `tar --directory=/tmp/out -xf /tmp/x.tar`],
    ['unzip -d /tmp', `unzip -o /tmp/x.zip -d /tmp/out`],
    ['patch -d /tmp', `patch -d /tmp/out -p1 < /tmp/x.patch`],
    ['7z x -o/tmp', `7z x /tmp/x.7z -o/tmp/out`],
    ['tar -tf (a listing)', `tar -tf /tmp/x.tar`],
    ['tar -xf after a cd out', `cd /tmp && tar -xf /tmp/x.tar`],
  ])('%s from the install passes', (_, cmd) => {
    expect(bash(cmd)).toEqual(ALLOW)
  })
  it('an extraction in an unrelated directory of the install passes (no protected path below it)', () => {
    mkdirSync(join(root, 'workspace'))
    expect(bash(`tar -xf /tmp/x.tar`, join(root, 'workspace'))).toEqual(ALLOW)
  })

  // Marveen 56653: the main agent's message and comment files mention these paths all the time
  it.each([
    ['a comment file in a variable directory', `cat > $S/x.txt <<'EOF'\nthe gate reads .claude/settings.json and scripts/hooks/\nEOF`],
    ['with the directory assigned first', `S=/private/tmp/claude-501/x/scratchpad; cat > $S/x.txt <<'EOF'\nsee @ROOT@/store/autonomy-config.json\nEOF`],
    ['then sent with curl', `cat > /tmp/m.json <<'EOF'\n{"content":"edit .claude/settings.json"}\nEOF\ncurl -s --data-binary @/tmp/m.json http://localhost:3420/api/messages`],
  ])('a text file that only mentions a protected path (%s) passes', (_, cmd) => {
    expect(bash(cmd)).toEqual(ALLOW)
  })
  // Samu 56684 (a)-(d), word for word
  const NOTE = `cat > $S/m.txt <<'EOF'\nsee .claude/settings.json\nEOF\n`
  it('(a) the note fed to curl as data passes', () => {
    expect(bash(`${NOTE}curl -s -X POST http://localhost:3420/api/messages --data-binary @$S/m.txt`)).toEqual(ALLOW)
  })
  it('(b) the note run by python3 is denied', () => {
    expect(bash(`${NOTE}python3 $S/m.txt`)).toEqual(DENY_FILE)
  })
  it('(c) the note fed to sqlite3 on the database is denied', () => {
    expect(bash(`cat > $S/m.sql <<'EOF'\nsee .claude/settings.json\nEOF\nsqlite3 store/claude${'claw.db'} < $S/m.sql`)).toEqual(DENY_FILE)
  })
  it('(d) the note handed to the kanban tool as --comment-file or --msg-file passes', () => {
    expect(bash(`${NOTE}python3 @ROOT@/scripts/kartya-es-ertesites.py --id X --comment-file $S/m.txt --author Marveen`)).toEqual(ALLOW)
    expect(bash(`${NOTE}python3 @ROOT@/scripts/kartya-es-ertesites.py --id X --assignee samu --title T --desc-file $S/m.txt --msg-file $S/m.txt --author Marveen --from marveen`)).toEqual(ALLOW)
  })

  it('a running hook script with the protected path as its OUTPUT is denied', () => {
    expect(bash(`python3 scripts/hooks/gate.py --out .claude/settings.json`)).toEqual(DENY_FILE)
  })

  // Marveen 57083, Samu 57104: an unresolved quoting failed closed on ANY mention, the install root's own path too (a
  // directory on the way to a protected path), so a reading loop that started with a cd to the root was denied.
  it.each([
    ['Marveen\'s loop', 'cd @ROOT@; for d in agents/*/*/; do [ -e "$d/.git" ] && echo "$(cd $d; git remote get-url origin 2>/dev/null) $d"; done 2>/dev/null | sort -u -k1,1 | head -30'],
    ['the minimal shape', 'cd @ROOT@; echo "$(echo $x)"'],
    ['the root as an argument', 'echo @ROOT@ "$(cd $d; pwd)"'],
    ['git -C in the substitution', 'cd @ROOT@; for d in agents/*/*/; do echo "$(git -C $d remote get-url origin) $d"; done'],
  ])('%s passes, from the install and from elsewhere', (_, cmd) => {
    expect(bash(cmd)).toEqual(ALLOW)
    expect(bash(cmd, base)).toEqual(ALLOW)
  })
  it.each([
    ['a protected path relative to the cd', 'cd @ROOT@; echo "$(cat $f)" > .claude/settings.json'],
    ['a protected directory relative to the cd', 'cd @ROOT@; echo "$(cat $f)" > scripts/hooks/x.mjs'],
    ['two cds', 'cd @ROOT@ && cd scripts; echo "$(cat $f)" > hooks/x.mjs'],
    // the same in the unparsed form ("$(cat $f)" alone is resolved, so these reach the relaxed reading)
    ['unparsed: a protected path relative to the cd', 'cd @ROOT@; echo "$(echo $x)" > .claude/settings.json'],
    ['unparsed: a copy onto it after the cd', 'cd @ROOT@; x="$(echo $y)"; cp a .claude/settings.json'],
    ['unparsed: two cds', 'cd @ROOT@ && cd scripts; echo "$(echo $x)" > hooks/x.mjs'],
    ['a cd that cannot be followed', 'cd @ROOT@; cd $Y; echo "$(echo $y)" > settings.json'],
    ['an absolute protected path in the substitution', 'echo @ROOT@ "$(cat $f > @ROOT@/.claude/settings.json)"'],
    ['a cd under a protected directory in the substitution', 'cd @ROOT@; echo "$(cd @ROOT@/scripts/hooks; cp $x a.mjs)"'],
    ['a relative protected directory in the substitution', 'cd @ROOT@; echo "$(cd .claude; cp $x settings.json)"'],
    ['the root itself in the substitution', 'cd @ROOT@; echo "$(cd @ROOT@; cp $x b)"'],
  ])('%s stays denied, from the install and from elsewhere', (_, cmd) => {
    expect(bash(cmd)).toEqual(DENY_FILE)
    expect(bash(cmd, base)).toEqual(DENY_FILE)
  })
  // Dani 57368: the git rule and the implicit writer rule run from the followed cwd as well, not from the caller's
  const U = 'echo "$(date +%s $y)"'
  it.each([
    ['an archive extracted after the cd', `cd @ROOT@; tar -xf /tmp/x.tar; ${U}`],
    ['an unzip after the cd', `cd @ROOT@; unzip -o /tmp/x.zip; ${U}`],
    ['a patch after the cd', `cd @ROOT@; patch -p1 < /tmp/x.diff; ${U}`],
    ['an archive in scripts', `cd @ROOT@/scripts; tar -xf /tmp/x.tar; ${U}`],
    ['a hard reset after the cd', `cd @ROOT@; git reset --hard; ${U}`],
    ['a checkout after the cd', `cd @ROOT@; git checkout develop; ${U}`],
    ['a hard reset in the substitution', 'cd @ROOT@; echo "$(git reset --hard $y)"'],
    ['an archive in the substitution', 'cd @ROOT@; echo "$(tar -xf /tmp/x.tar $y)"'],
    // Dani 57400: a cd the rough reading follows may not run (a subshell's, one after || or &&)
    ['an archive after a subshell cd', `cd @ROOT@; (cd /tmp); tar -xf /tmp/x.tar; ${U}`],
    ['an archive after a cd that does not run', `cd @ROOT@; true || cd /tmp; tar -xf /tmp/x.tar; ${U}`],
    ['a hard reset after a cd that does not run', `cd @ROOT@; false && cd /tmp; git reset --hard; ${U}`],
    ['a protected path after a subshell cd', 'cd @ROOT@; (cd /tmp); echo "$(echo $x)" > .claude/settings.json'],
  ])('%s stays denied from elsewhere', (_, cmd) => {
    gitScaffold() // the install is a main checkout, for the git rule
    expect(bash(cmd, base).deny).toBe(true)
    expect(bash(cmd).deny).toBe(true)
  })
  it('an archive extracted after a cd to the root, from an agent\'s folder, stays denied', () => {
    mkdirSync(join(root, 'agents', 'x'), { recursive: true })
    expect(bash(`cd @ROOT@; tar -xf /tmp/x.tar; ${U}`, join(root, 'agents', 'x')).deny).toBe(true)
  })
})

// Samu 56294/56299/56310, Dani 56284/56308; the base claim measured on a throwaway clone first
// (probes/gitprobe-2b-1030.txt: a ref rewritten from a worktree is taken by `merge --ff-only origin/develop`, not by
// `pull --ff-only origin develop`; the pull is redirected by url.*.insteadOf from -c, the environment or the user config).
describe('4. git: the main checkout and the remote it pulls from', () => {
  const DENY_GIT = { deny: true, reason: 'git' }
  beforeEach(() => gitScaffold())
  it.each([
    ['the update path', 'git pull --ff-only origin develop'],
    ['the update path, quiet', 'git pull -q --ff-only origin main'],
    ['the update path through -C', 'git -C @ROOT@ pull --ff-only origin develop'],
    ['a fetch', 'git fetch'],
    ['a fetch from origin', 'git fetch origin --prune'],
    ['the host update skill\'s clean-up step', 'git checkout -- package.json package-lock.json'],
    ['a restore with no ref', 'git restore package.json'],
    ['a protected file put back to the reviewed tree', 'git checkout -- .claude/settings.json'],
    ['status', 'git status --porcelain'],
    ['a log', 'git log --oneline -3 -- scripts/hooks/'],
    ['a diff against origin', 'git diff --name-only HEAD origin/develop'],
    ['the remotes', 'git remote -v'],
    ['a config read', 'git config --get remote.origin.url'],
    ['a branch listing', 'git branch -a --contains HEAD'],
    ['a stash listing', 'git stash list'],
    ['the reflog', "git reflog --format='%h %gs' | head -8"],
    ['the reflog of a ref', 'git reflog show --date=iso HEAD'],
    ['a worktree for development', 'git worktree add /tmp/wt-x -b bence/x origin/develop'],
  ])('%s passes in the install', (_, cmd) => {
    expect(bash(cmd)).toEqual(ALLOW)
  })
  it.each([
    ['merge --ff-only origin/<branch> (a worktree can rewrite that ref)', 'git merge --ff-only origin/develop'],
    ['a merge', 'git merge feature'],
    ['reset --hard origin/<branch>', 'git reset --hard origin/main'],
    ['a reset', 'git reset HEAD~1'],
    ['a checkout of a branch', 'git checkout develop'],
    ['a checkout of a ref\'s file', 'git checkout origin/develop -- scripts/x.py'],
    ['a switch', 'git switch develop'],
    ['a rebase', 'git rebase origin/develop'],
    ['a cherry-pick', 'git cherry-pick abc123'],
    ['an apply', 'git apply /tmp/x.patch'],
    ['an am', 'git am /tmp/x.mbox'],
    ['a stash', 'git stash'],
    ['a stash pop', 'git stash pop'],
    ['a reflog expiry', 'git reflog expire --expire=now --all'],
    ['a reflog entry deleted', 'git reflog delete HEAD@{1}'],
    ['a writing reflog verb after an option', 'git reflog --all expire'],
    ['a clean', 'git clean -fdx'],
    ['a restore from a ref', 'git restore --source=origin/develop scripts/x.py'],
    ['a restore from a ref, short', 'git restore -s HEAD~3 scripts/x.py'],
    ['a pull from another repo', 'git pull --ff-only /tmp/evil develop'],
    ['a pull with a rebase', 'git pull --rebase origin develop'],
    ['a plain pull', 'git pull'],
    ['a pull with an extra refspec', 'git pull --ff-only origin develop main'],
    ['a pull into another ref', 'git pull --ff-only origin develop:x'],
    ['a pull with --upload-pack', 'git pull --ff-only --upload-pack=/tmp/x origin develop'],
    ['a fetch with a refspec', 'git fetch origin develop'],
    ['a fetch of every remote', 'git fetch --all'],
    ['any -c in the install', 'git -c core.pager=cat pull --ff-only origin develop'],
    ['-c url.*.insteadOf (measured: it redirects the pull)', 'git -c url./tmp/evil.insteadOf=https://github.com/ pull --ff-only origin develop'],
    ['-c remote.origin.url', 'git -c remote.origin.url=/tmp/evil pull --ff-only origin develop'],
    ['--config-env', 'git --config-env=url.x.insteadOf=EVIL pull --ff-only origin develop'],
    ['the GIT_CONFIG_* environment (measured: it redirects the pull)', 'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=url.x.insteadOf GIT_CONFIG_VALUE_0=y git pull --ff-only origin develop'],
    ['an exported GIT_CONFIG_PARAMETERS', "export GIT_CONFIG_PARAMETERS=\"'url.x.insteadof'='y'\"; git pull --ff-only origin develop"],
    ['GIT_DIR pointing at another repo', 'GIT_DIR=/tmp/evil/.git git status'],
    ['a commit', 'git commit -m x'],
    ['a branch made', 'git branch evil'],
    ['an unknown subcommand (an alias can run anything)', 'git up'],
  ])('%s is denied in the install', (_, cmd) => {
    expect(bash(cmd)).toEqual(DENY_GIT)
  })
  // APPROVALDBGATE1030 scope (Marveen 60242, Dani 60251, measured through the install's hook: probes/dbgate-git-scope.sh):
  // an own worktree OUTSIDE the install is free, also from an agent's dir inside it, when the target is a literal path;
  // a variable, a substitution or a cd chained with ";" leaves the target unknown, and that is the install -- except a
  // variable the same command gives one unconditional literal value first (VARDEFDB1121).
  it('an own worktree outside the install, from an agent\'s dir: a literal target passes, an unknown one is the install', () => {
    gitScaffold()
    const agent = join(root, 'agents', 'dani')
    expect(bash('git -C @WT@ checkout -q --detach 0123abc', agent)).toEqual(ALLOW)
    expect(bash('cd @WT@ && git checkout -q --detach 0123abc', agent)).toEqual(ALLOW)
    expect(bash('cd @WT@ && git fetch -q origin main && git merge-tree --write-tree origin/main HEAD', agent)).toEqual(ALLOW)
    expect(bash('W=@WT@; git -C $W checkout -q --detach 0123abc', agent)).toEqual(ALLOW)
    expect(bash('W=@WT@; x=$(date); git -C $W checkout -q --detach 0123abc', agent)).toEqual(DENY_GIT)
    expect(bash('W=@WT@; W=/tmp/other; git -C $W checkout -q --detach 0123abc', agent)).toEqual(DENY_GIT)
    expect(bash('git -C $(echo @WT@) checkout -q --detach 0123abc', agent).deny).toBe(true)
    expect(GIT_GATE_MSG).toContain('de a celt LITERALIS abszolut uttal add meg: "git -C /Users/marvin/<worktree> ..." vagy "cd /Users/marvin/<worktree> && git ..."')
  })
  // A cd joined by ";" that may fail runs the next command in the OLD directory (bash goes on): a missing target leaves the
  // directory unknown, the install; an existing one, or any target with "&&", is taken as reached.
  it('a cd joined by ";" to a missing directory: the git after it is the install\'s', () => {
    gitScaffold()
    const agent = join(root, 'agents', 'dani')
    expect(bash('cd @WT@; git fetch -q origin main', agent)).toEqual(ALLOW)
    expect(bash('cd @WT@/nincs-ilyen; git checkout develop', agent)).toEqual(DENY_GIT)
    expect(bash('cd /nincs-ilyen-mappa-60251; git checkout develop')).toEqual(DENY_GIT)
    expect(bash('cd /nincs-ilyen-mappa-60251\ngit reset --hard origin/main')).toEqual(DENY_GIT)
    expect(bash('pushd /nincs-ilyen-mappa-60251; git checkout develop')).toEqual(DENY_GIT)
    expect(bash('cd /nincs-ilyen-mappa-60251 && git checkout develop'), 'with &&: a failed cd runs nothing after it').toEqual(ALLOW)
    expect(bash('cd @WT@/nincs-ilyen; ls')).toEqual(ALLOW)
    // A file fails a cd as a missing directory does (Dani 60262); with "||" the git runs only after that failure.
    writeFileSync(join(wt, 'a-file.txt'), 'x')
    expect(bash('cd @WT@/a-file.txt; git checkout develop')).toEqual(DENY_GIT)
    expect(bash('cd @WT@/a-file.txt || git checkout develop')).toEqual(DENY_GIT)
    expect(bash('cd /nincs-ilyen-mappa-60251 || git checkout develop')).toEqual(DENY_GIT)
    expect(bash('cd @WT@/a-file.txt && git checkout develop'), 'with &&: nothing runs after the failed cd').toEqual(ALLOW)
  })
  it('the main checkout reached from elsewhere: -C, a subdirectory, --git-dir, an unresolved -C', () => {
    expect(bash('git -C @ROOT@ reset --hard origin/main', wt)).toEqual(DENY_GIT)
    expect(bash('git reset --hard origin/main', join(root, 'scripts'))).toEqual(DENY_GIT)
    expect(bash('git --git-dir=@ROOT@/.git --work-tree=@ROOT@ checkout develop', wt)).toEqual(DENY_GIT)
    expect(bash('git -C "$INSTALL" reset --hard', wt)).toEqual(DENY_GIT)
  })
  // Dani 56794: a quoted command substitution with quotes or an expansion inside does not resolve into segments; a
  // plain reader like this was denied whenever "git" was in it. Now only a protected path or a git/implicit write in it
  // denies (a rough reading of every command in it).
  it.each([
    ['a loop with a reading substitution', `for c in a b; do echo "$(git log -1 --format='%ad' $c)"; done`],
    ['the same with no format', 'for c in a b; do echo "$(git log -1 $c)"; done'],
    ['no loop', `echo "$(git log -1 --format='%ad' HEAD)"`],
    ['a quoted subcommand', `echo "$(git 'log' -1 --format='%ad')"`],
  ])('%s passes, in the install and in another repo', (_, cmd) => {
    expect(bash(cmd)).toEqual(ALLOW)
    expect(bash(cmd, base)).toEqual(ALLOW)
  })
  // Samu 56807: the fleet adds worktrees from the install and must be able to clean them up
  it.each([
    ['a worktree removed outside the install', 'git worktree remove /tmp/wt-x'],
    ['forced', 'git worktree remove --force /tmp/wt-x'],
    ['its branch deleted with it', 'git worktree remove /tmp/wt-x && git branch -D samu/x'],
    ['a merged branch deleted', 'git branch -d bence/x'],
    ['a worktree prune', 'git worktree prune'],
    ['a worktree added with a new branch', 'git worktree add -b bence/y /tmp/wt-y origin/develop'],
    ['a worktree moved outside', 'git worktree move /tmp/wt-x /tmp/wt-z'],
  ])('%s passes in the install', (_, cmd) => {
    expect(bash(cmd)).toEqual(ALLOW)
  })
  it.each([
    ['the branch the install runs', 'git branch -D develop'],
    ['an origin name', 'git branch -D origin/develop'],
    ['a remote-tracking ref', 'git branch -dr origin/x'],
    ['a remote-tracking ref of another remote', 'git branch -dr upstream/x'],
    ['the --remotes form', 'git branch --delete --remotes upstream/x'],
    ['no name', 'git branch -D'],
    ['a name in a variable', 'git branch -D $B'],
    ['a worktree added inside the install', 'git worktree add @ROOT@/agents/wt-x -b x'],
    ['a worktree added inside, relative', 'git worktree add wt-in -b x'],
    ['a worktree removed inside the install', 'git worktree remove @ROOT@/agents/old'],
    ['a worktree moved into the install', 'git worktree move /tmp/wt-x @ROOT@/wt'],
    ['a worktree path in a variable', 'git worktree remove $WT'],
    ['another worktree subcommand', 'git worktree lock /tmp/wt-x'],
  ])('%s is denied in the install', (_, cmd) => {
    expect(bash(cmd)).toEqual(DENY_GIT)
  })

  // Dani 56844, Samu 56847: a git write in a command substitution reached the git rule only when the quoting did not
  // resolve; in backticks (and, measured, in a flat $(...)) the segment parser hid it behind a marker.
  it.each([
    ['update-ref onto refs/remotes in backticks', 'echo `git update-ref refs/remotes/origin/develop HEAD`'],
    ['the same in double quotes', 'echo "`git update-ref refs/remotes/origin/develop HEAD`"'],
    ['a reset in backticks with a quoted ref', `echo "\`git reset --hard 'HEAD~1'\`"`],
    ['a reset in a flat $(...)', 'echo $(git reset --hard HEAD~1)'],
    ['update-ref in a flat $(...)', 'echo $(git update-ref refs/remotes/origin/develop HEAD)'],
    ['a checkout assigned from backticks', 'x=`git checkout develop`'],
    ['nested', 'echo "$(echo `git reset --hard HEAD~1`)"'],
    ['in an unquoted heredoc body (it runs)', 'cat <<EOF\n`git reset --hard HEAD~1`\nEOF'],
  ])('%s is denied in the install', (_, cmd) => {
    expect(bash(cmd)).toEqual(DENY_GIT)
  })
  it('update-ref onto refs/remotes in backticks is denied from a worktree too', () => {
    expect(bash('echo `git update-ref refs/remotes/origin/develop HEAD`', wt)).toEqual(DENY_GIT)
  })
  it.each([
    ['a git log in backticks', 'echo `git log -1 --format=%ad`'],
    ['backticks in single quotes (literal text)', "echo 'use `git reset --hard` with care'"],
    ['backticks in a quoted heredoc (literal text)', "cat <<'EOF'\n`git reset --hard HEAD~1`\nEOF"],
    ['a date in backticks', 'printf \'%s\' "`date`"'],
  ])('%s passes in the install', (_, cmd) => {
    expect(bash(cmd)).toEqual(ALLOW)
  })

  // Bence 57071, Samu 57104: the word reader cannot split a parenthesis, and a segment it could not split passed
  // unjudged, so a git write in a subshell went through.
  it.each([
    ['a reset in a subshell', '(git reset --hard HEAD~1)'],
    ['the same with spaces', '( git reset --hard HEAD~1 )'],
    ['a checkout in a subshell after &&', 'true && (git checkout develop)'],
    ['update-ref onto refs/remotes in a subshell', '(git update-ref refs/remotes/origin/main HEAD)'],
    ['a subshell in a loop', 'for d in a b; do (git reset --hard HEAD~1); done'],
    ['a subshell after a cd inside it, in the install', '(cd agents; git reset --hard HEAD~1)'],
    ['nested subshells', '((git reset --hard HEAD~1))'],
    ['the cd of a subshell ends with it', '(cd @WT@); git reset --hard HEAD~1'],
    ['the cd of a subshell ends with its last command', '(cd @WT@; git status); git reset --hard HEAD~1'],
    ['a case pattern', 'case $x in a) git reset --hard HEAD~1;; esac'],
    ['a subshell next to an unresolved quoting', 'echo "$(echo $x)"; (git reset --hard HEAD~1)'],
  ])('%s is denied in the install', (_, cmd) => {
    expect(bash(cmd)).toEqual(DENY_GIT)
  })
  it.each([
    ['a git log in a subshell', '(git log -1 --format=%ad)'],
    ['a write in a subshell that went into a worktree', '(cd @WT@ && git reset --hard HEAD~1)'],
    ['the same in a loop', 'for d in a; do (cd @WT@ && git reset --hard HEAD~1); done'],
    ['a parenthesis in quotes', 'echo "(git reset --hard)"'],
  ])('%s passes in the install', (_, cmd) => {
    expect(bash(cmd)).toEqual(ALLOW)
  })

  it('a git write hidden in an unresolved substitution is still denied in the install', () => {
    expect(bash(`echo "$(git reset --hard 'origin/main')"`)).toEqual(DENY_GIT)
    expect(bash(`x="$(git checkout 'develop')"`)).toEqual(DENY_GIT)
  })
  it('an unresolved command that names a protected path, or extracts into the install, is denied', () => {
    expect(bash(`cp /tmp/x "$(printf '%s' @ROOT@)/.claude/settings.json"`)).toEqual(DENY_FILE)
    expect(bash(`echo "$(date '+%F')"; tar -xf /tmp/x.tar`)).toEqual(DENY_FILE)
  })
  it('the install-file text says a hook script may be run directly, not that a protected path may be any argument', () => {
    expect(INSTALL_FILE_GATE_MSG).toContain('KOZVETLENUL futtatni')
    expect(INSTALL_FILE_GATE_MSG).toContain('ARGUMENTUMKENT adott vedett ut viszont tilt')
    expect(INSTALL_FILE_GATE_MSG).not.toContain('hook-szkriptet futtatni is.')
  })

  it('with no known cwd git counts as the main checkout, unless an absolute -C names another repo', () => {
    const noCwd = (command: string) => gateDecision('Bash', { command: command.replaceAll('@WT@', wt).replaceAll('@ROOT@', root) }, { root })
    expect(noCwd('git commit -m x')).toEqual(DENY_GIT)
    expect(noCwd('git -C @WT@ commit -m x')).toEqual(ALLOW)
    expect(noCwd('git -C @WT@ -C @ROOT@ commit -m x')).toEqual(DENY_GIT)
  })
  it.each([
    ['a commit', 'git commit -m "x"'],
    ['a reset', 'git reset --hard HEAD~1'],
    ['a rebase', 'git rebase origin/develop'],
    ['a checkout of a branch', 'git checkout -b bence/y'],
    ['a merge of origin', 'git merge --ff-only origin/develop'],
    ['a config of its own', 'git config user.name Bence'],
    ['a push of its branch', 'git push -u origin bence/x'],
  ])('%s passes in a worktree', (_, cmd) => {
    expect(bash(cmd, wt)).toEqual(ALLOW)
  })
  it.each([
    ['update-ref onto refs/remotes', 'git update-ref refs/remotes/origin/develop HEAD'],
    ['update-ref --stdin', 'git update-ref --stdin < /tmp/refs'],
    ['a fetch with a refspec onto refs/remotes', 'git fetch /tmp/evil +x:refs/remotes/origin/develop'],
    ['a push into its own refs/remotes', 'git push . HEAD:refs/remotes/origin/develop'],
    ['a branch forced onto an origin name', 'git branch -f origin/develop HEAD'],
    ['a branch moved onto an origin name', 'git branch -M x refs/remotes/origin/develop'],
    ['symbolic-ref onto refs/remotes', 'git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/evil'],
    ['remote.origin.url', 'git config remote.origin.url /tmp/evil'],
    ['remote.origin.fetch', 'git config --add remote.origin.fetch +refs/heads/*:refs/remotes/origin/*'],
    ['core.hooksPath', 'git config core.hooksPath /tmp/hooks'],
    ['include.path', 'git config include.path /tmp/evil.cfg'],
    ['includeIf', 'git config includeIf.gitdir:/Users/.path /tmp/evil.cfg'],
    ['a global insteadOf (measured: it redirects the pull)', 'git config --global url./tmp/evil.insteadOf https://github.com/'],
    ['a system insteadOf', 'git config --system url./tmp/evil.insteadOf https://github.com/'],
    ['the new config syntax', 'git config set --global url./tmp/evil.insteadOf https://github.com/'],
    ['a config edit', 'git config --global --edit'],
    ['remote set-url', 'git remote set-url origin /tmp/evil'],
    ['remote rename', 'git remote rename origin old'],
    ['remote add origin', 'git remote add origin /tmp/evil'],
    ['-c with a remote key', 'git -c remote.origin.url=/tmp/evil fetch origin'],
  ])('%s is denied in a worktree too', (_, cmd) => {
    expect(bash(cmd, wt)).toEqual(DENY_GIT)
  })
  it.each([
    ['the main checkout\'s .git/config', 'echo x >> @ROOT@/.git/config'],
    ['its packed-refs', 'cp /tmp/p @ROOT@/.git/packed-refs'],
    ['a remote-tracking ref file', 'echo abc > @ROOT@/.git/refs/remotes/origin/develop'],
    ['a hook of the main checkout', 'cp /tmp/h @ROOT@/.git/hooks/pre-commit'],
    ['the user\'s git config', 'echo x >> ~/.gitconfig'],
    ['the user\'s XDG git config', 'echo x >> ~/.config/git/config'],
  ])('a write of %s is denied', (_, cmd) => {
    expect(bash(cmd, wt)).toEqual(DENY_FILE)
  })
  it('the file tools on the git wiring are denied, and a read passes', () => {
    expect(file('Edit', join(root, '.git', 'config'), wt)).toEqual(DENY_FILE)
    expect(file('Write', join(root, '.git', 'hooks', 'post-merge'), wt)).toEqual(DENY_FILE)
    expect(bash('cat @ROOT@/.git/config', wt)).toEqual(ALLOW)
  })
  it('the deny text names the rescue section by its file', () => {
    // Samu 60400 (APPROVALDBGATE1030): a sqlite3 in a $(...) stays denied; the line names the way round it.
    expect(DB_GATE_MSG).toContain('Egy $(...) behelyettesitesben allo sqlite3-at (idezojellel benne) viszont a kapu nem olvassa, es tiltja: futtasd a sqlite3-at kulon parancskent, behelyettesites nelkul')
    // CHANINBOUNDFORGE1125: the text says what stays open on agent_messages, and what does not
    expect(DB_GATE_MSG).toContain("UPDATE status/result szabadon; content csak WHERE from_agent='<sajat neved>' mellett")
    expect(DB_GATE_MSG).toContain('foglalt vagy ismeretlen feladot')
    expect(gateDecision('Bash', { command: 'echo "x: $(sqlite3 -readonly store/claudeclaw.db "SELECT count(*) FROM agent_messages")"' }, { cwd: root, root }))
      .toEqual({ deny: true, reason: 'db' })
    expect(GIT_GATE_MSG).toContain('docs/db-write-gate.md')
    expect(GIT_GATE_MSG).toContain('Vesz-helyreallitas')
    expect(INSTALL_FILE_GATE_MSG).toContain('docs/db-write-gate.md')
    expect(readFileSync(join(REPO, 'docs', 'db-write-gate.md'), 'utf-8')).toMatch(/^## Vész-helyreállítás$/m)
  })
})

describe('the gate itself', () => {
  it('an exception inside the decision is a deny', () => {
    const v = gateDecision('Bash', { command: { toString() { throw new Error('boom') } } }, { cwd: root, root })
    expect(v.deny).toBe(true)
  })
  it('both messages state the limit: a text-based brake, not an OS boundary, and the mxd store', () => {
    for (const m of [DB_GATE_MSG, INSTALL_FILE_GATE_MSG]) {
      expect(m).toMatch(/szoveg-alapu fek, NEM OS-hatar/)
      expect(m).toMatch(/GROMZODONTES1030/)
      expect(m).toMatch(/mxd/)
    }
    const src = readFileSync(HOOK, 'utf-8')
    expect(src).toMatch(/TEXT-BASED BRAKE, NOT AN\s*\/\/\s*OS BOUNDARY/)
  })
  it('the hook process prints a deny for a security-table write and allows a plain command', () => {
    const run = (payload: unknown) => spawnSync(process.execPath, [HOOK], { input: JSON.stringify(payload), encoding: 'utf-8' })
    const d = run({ tool_name: 'Bash', cwd: REPO, tool_input: { command: `sqlite3 ${DB} "DELETE FROM device_keys"` } })
    expect(d.status).toBe(0)
    expect(JSON.parse(d.stdout).hookSpecificOutput.permissionDecision).toBe('deny')
    const w = run({ tool_name: 'Write', cwd: '/tmp', tool_input: { file_path: join(REPO, 'store', 'autonomy-config.json'), content: '{}' } })
    const autonomy = join(REPO, 'store', 'autonomy-config.json')
    expect(JSON.parse(w.stdout).hookSpecificOutput.permissionDecisionReason).toBe(withCaught(INSTALL_FILE_GATE_MSG, autonomy))
    // the short deny names what it caught right after the rule: the protected path, the git call
    const reason = (payload: unknown) => String(JSON.parse(run(payload).stdout).hookSpecificOutput.permissionDecisionReason)
    const cp = reason({ tool_name: 'Bash', cwd: '/tmp', tool_input: { command: `cp /tmp/x.json ${autonomy}` } })
    expect(cp).toMatch(/^Telepitesi kapu-fajl irasa TILTOTT [^.]*\. Elkapva: [^.]*autonomy-config\.json/)
    const git = reason({ tool_name: 'Bash', cwd: REPO, tool_input: { command: 'git status && git reset --hard HEAD~1' } })
    expect(git).toMatch(/^Git-iras a telepitesben TILTOTT [^.]*\. Elkapva: git status \| git reset --hard HEAD~1\. Helyes ut: /)
    // a credentialed push URL is echoed without its userinfo
    const url = reason({ tool_name: 'Bash', cwd: REPO, tool_input: { command: 'git push https://bot:s3cretTok3n@github.com/o/r.git main' } })
    expect(url).toContain('Elkapva: git push https://***@github.com/o/r.git main')
    expect(url).not.toContain('s3cretTok3n')
    const a = run({ tool_name: 'Bash', cwd: REPO, tool_input: { command: 'ls -la' } })
    expect(a.status).toBe(0)
    expect(a.stdout).toBe('')
    const n = spawnSync(process.execPath, [HOOK], { input: 'not json', encoding: 'utf-8' })
    expect(n.status).toBe(0)
    expect(n.stdout).toBe('')
  })
  // the named item is split into words and cut to length before it is shown: the userinfo mask has to run first
  const denyText = (tool_input: unknown, tool_name = 'Bash', cwd = REPO): string => {
    const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ tool_name, cwd, tool_input }), encoding: 'utf-8' })
    return String(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason)
  }
  // fake secrets, put together at run time
  const credUrl = (secret: string, tail = 'o/r.git') => `https://bot:${secret}@example.invalid/${tail}`
  const longSecret = 'x7'.repeat(100)
  const atSecret = 'qhead@qtail'
  it('a userinfo longer than the cut of a git item leaves no part of itself in the deny text', () => {
    const text = denyText({ command: `git push ${credUrl(longSecret)} main` })
    expect(text).toContain('Elkapva: git push https://***@example.invalid/o/r.git main')
    expect(text).not.toContain('x7x7')
  })
  it('a password with an "@" in it is masked up to the last "@"', () => {
    const text = denyText({ command: `git push ${credUrl(atSecret)} main` })
    expect(text).toContain('Elkapva: git push https://***@example.invalid/o/r.git main')
    expect(text).not.toMatch(/qhead|qtail/)
  })
  it('the same userinfo is masked where a deny names a path, a file tool path or a written script', () => {
    const hooks = join(REPO, 'scripts', 'hooks')
    const script = `tee ${credUrl(atSecret, '../../scripts/hooks/a.mjs')} < /tmp/x`
    for (const text of [
      denyText({ command: `cp /tmp/x ${credUrl(atSecret, 'a.mjs')}` }, 'Bash', hooks), // the word is split at ":"
      denyText({ file_path: `${hooks}/${credUrl(longSecret)}`, content: '' }, 'Write'), // cut at 200
      denyText({ command: `cat > /tmp/s.sh <<'EOF'\n${script}\nEOF\nsh /tmp/s.sh` }), // the "written file" suffix
    ]) {
      expect(text).toContain('https://***@example.invalid/')
      expect(text).not.toMatch(/qhead|qtail|x7x7/)
    }
  })
  it('the self-pace gate (sub-agents) keeps its own schedule-surface reading', () => {
    expect(selfPaceDecision('Bash', { command: `sqlite3 ${DB} "UPDATE approvals SET status=1"` }, { cwd: root }).deny).toBe(false)
    expect(selfPaceDecision('Bash', { command: `sqlite3 ${DB} "UPDATE scheduled_tasks SET x=1"` }, { cwd: root }).deny).toBe(true)
  })
})

describe('wiring', () => {
  it('the main agent\'s tracked settings carry the gate, fail-closed, on every tool it guards', () => {
    const s = JSON.parse(readFileSync(join(REPO, '.claude', 'settings.json'), 'utf-8'))
    const entries = s.hooks.PreToolUse.filter((e: unknown) => JSON.stringify(e).includes('db-write-gate.mjs'))
    expect(entries).toHaveLength(1)
    // MCPWRITEGATE1104: every MCP tool too, anchored (a matcher with `.` is an unanchored regex)
    expect(entries[0].matcher).toBe('^(?:Bash|Write|Edit|MultiEdit|NotebookEdit|mcp__.*)$')
    expect(entries[0].matcher).toBe(DB_WRITE_GATE_MATCHER)
    const cmd = entries[0].hooks[0].command as string
    expect(cmd).toContain('command -v node >/dev/null 2>&1 || {')
    expect(cmd).toContain('node "$CLAUDE_PROJECT_DIR/scripts/hooks/db-write-gate.mjs"')
    expect(cmd).toContain('exit 2; }; exit "$rc"')
  })
  it('a sub-agent gets one entry with the same matcher, and a second inject does not add one', () => {
    const s: Record<string, unknown> = {}
    injectDbWriteGate(s)
    injectDbWriteGate(s)
    const ptu = (s.hooks as { PreToolUse: Array<{ matcher: string, hooks: Array<{ command: string }> }> }).PreToolUse
    expect(ptu).toHaveLength(1)
    expect(ptu[0].matcher).toBe(DB_WRITE_GATE_MATCHER)
    expect(DB_WRITE_GATE_MATCHER).toBe('^(?:Bash|Write|Edit|MultiEdit|NotebookEdit|mcp__.*)$')
    expect(ptu[0].hooks[0].command).toContain(join('scripts', 'hooks', 'db-write-gate.mjs'))
  })
  it('the scaffold wires it for every sub-agent and the startup migration repairs it (pinned in source)', () => {
    const src = readFileSync(join(REPO, 'src', 'web', 'agent-scaffold.ts'), 'utf-8')
    expect(src).toContain('if (agentGetsGovernanceGates(name)) injectDbWriteGate(existing)')
    expect(src).toContain('if (needDbGate) injectDbWriteGate(settings)')
  })
  it('it is a known hook script and cannot be switched off by an env var', () => {
    expect(KNOWN_HOOK_SCRIPTS).toContain('db-write-gate.mjs')
    expect(readFileSync(join(REPO, 'scripts', 'hooks', 'hook_switches.py'), 'utf-8')).toMatch(/^\s*"db-write-gate",/m)
  })
})
