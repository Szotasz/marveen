// #1305 (ISSUE1305HOOKSCOPE): the tracked .claude/settings.json is the
// AUTHORITATIVE registration surface for the main agent's fleet hooks. The
// scaffold refuses to write them anywhere else (hook-scope-main-refusal
// pins that), so if an entry silently falls out of this file, nothing
// re-adds it -- the hook just stops firing. This anchor makes such a drop
// loud: the full expected set is spelled out, per event.
//
// Portability is part of the contract: every command must resolve through
// $CLAUDE_PROJECT_DIR (the file ships to every install), and the WebFetch
// egress gate must keep its fail-CLOSED preamble -- the user-global variant
// pinned a machine-local node path, which is exactly what broke in the
// owner's own sessions (#1305) and what a "simplifying" edit would
// reintroduce.
import { describe, it, expect } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(__dirname, '..', '..')
const SETTINGS_PATH = join(ROOT, '.claude', 'settings.json')

interface HookEntry { matcher?: string; hooks?: Array<{ type?: string; command?: string; timeout?: number }> }
type Hooks = Record<string, HookEntry[]>

const settings = JSON.parse(readFileSync(SETTINGS_PATH, 'utf-8')) as { hooks?: Hooks }
const hooks: Hooks = settings.hooks ?? {}

// The full expected registration: event -> one entry per matcher group
// (order-free, duplicates count): the script basename, followed by
// ` @ <matcher>` when the group has a matcher. A change here is a REVIEWED
// decision about what runs in the main session, never a side effect.
//
// Group granularity matters because several scripts are registered under more
// than one matcher (outgoing-copy-gate.py and email-approval-gate.py: one group
// per mail surface and channel). A script-name set stays green when one of
// those groups is deleted or its matcher narrowed, and when a non-gate hook's
// matcher changes; this list does not.
//
// Both channel providers' progress hooks are listed unconditionally. That is
// deliberate: each one is provider-scoped internally and no-ops on the other
// provider's turns, so the cost of the idle set is a process spawn. Only the
// watchdog DAEMON -- which polls on a timer whether or not a turn is in
// flight -- is gated to the active CHANNEL_PROVIDER, by the two
// install-*-progress-hook.sh scripts.
const EXPECTED: Record<string, string[]> = {
  UserPromptSubmit: [
    'ledger-capture.py', 'inbox-drain.py', 'telegram-reply-directive.py',
    'provenance-gate.py', 'staleness-guard.py', 'memory-lookup-nudge.py', 'channel-inbox-drain.py',
    'voice-reply-directive.py', 'telegram_progress.py', 'slack_progress.py',
    'marveen-commands.py',
    // PELENKAGCHAT1113 (Google Chat thread guard, the recording half), a reviewed
    // decision: it only reads the prompt and writes its own state file under the
    // Google Chat plugin's state dir (ids only), no network call, no subprocess;
    // every path exits 0, so it cannot block a prompt. A no-op on a prompt with
    // no Google Chat envelope.
    'googlechat-thread-guard.py',
    // #946 (taskstate stub writer), a reviewed decision: every exit path is
    // sys.exit(0), the only cross-module import is guarded, there is no network
    // call or subprocess, and the write is atomic (os.replace). It cannot block
    // a prompt.
    'taskstate-stub.py',
  ],
  PostToolUse: [
    'ledger-outbound.py @ mcp__plugin_[^_]+_[^_]+__reply', 'tool-log-capture.py',
    'telegram_progress_reply_clear.py @ telegram.*reply', 'slack_progress_reply_clear.py @ slack.*reply',
    'skill-usage-capture.py @ Skill|Read|Bash', 'memory-frontmatter-bash-gate.py @ Bash',
    // The persona guard watches the main agent's own CLAUDE.md/SOUL.md and
    // every agents/*/ pair, and it must fire on EVERY tool call: the first
    // version filtered on the Write/Edit file_path and a python3 heredoc
    // walked straight past it. PostToolUse is the event that cannot be
    // dodged by choosing a different tool.
    'persona-change-notify.py',
    // MARVEENGAPS1020 (c): WebSearch and WebFetch results reach the main agent
    // framed as untrusted content (an allowlisted host's text is still external).
    'browser-content-notice.py @ WebSearch|WebFetch|^Read$|^Bash$|mcp__(gmail|gmail-v2|google-calendar|google-drive|playwright|stripe|claude_ai_Gmail|claude_ai_Google_Calendar|claude_ai_Google_Drive|claude_ai_Claude_Docs|Claude_Browser|claude-in-chrome|google-workspace|gmail-[A-Za-z0-9-]+|google-calendar-[A-Za-z0-9-]+|google-drive-[A-Za-z0-9-]+|[Cc][Oo][Nn][Nn][Ee][Cc][Tt][Oo][Rr][Ss][A-Za-z0-9_-]*|claude_ai_[Cc][Oo][Nn][Nn][Ee][Cc][Tt][Oo][Rr][Ss][A-Za-z0-9_-]*|marveen-desktop)__.*|mcp__.+__(google_workspace|icloud_mail|icloud_calendar|microsoft|minicrm|pipedrive|billingo|szamlazz_hu|unas|wise)_|mcp__.+__nav_(query_taxpayer|query_invoice_data|query_invoice_digest|query_invoice_check|query_invoice_chain_digest|query_transaction_status|query_transaction_list|manage_invoice|manage_annulment)$',
  ],
  // A failed tool call fires PostToolUseFailure, never PostToolUse
  // (TOOLLOGVAKSIKER921): without this entry tool_call_log cannot hold a 0.
  // KAPUEGYUT918: a failed Bash call can still have written a memory file.
  // BASHOUTMARKBUILD1221: a failed command's output reaches the model too, so it takes the label.
  PostToolUseFailure: ['tool-log-capture.py', 'browser-content-notice.py @ Bash', 'memory-frontmatter-bash-gate.py @ Bash'],
  PreToolUse: [
    'fleet-freeze-gate.sh @ *', // KILLSWITCH1022: every tool call denied while the fleet is frozen
    'outgoing-copy-gate.py @ Bash',
    'outgoing-copy-gate.py @ .*send_email.*',
    'outgoing-copy-gate.py @ .*manage_email.*',
    // EMAILMESSAGESMUX1108: the `email` server's `messages` multiplexer, whose
    // operation key is `action` and whose send op is `new`.
    'outgoing-copy-gate.py @ .*email__messages.*',
    'outgoing-copy-gate.py @ .*[Gg]mail.*__.*',
    'outgoing-copy-gate.py @ .*draft_email.*',
    'outgoing-copy-gate.py @ .*send_draft.*|.*update_draft.*|.*create_draft.*|.*reply_all.*|.*send_gmail_message.*|.*draft_gmail_message.*|.*[Gg][Mm][Aa][Ii][Ll].*send_message.*|.*[Gg][Mm][Aa][Ii][Ll].*reply.*|.*[Gg][Mm][Aa][Ii][Ll].*forward.*|.*send[-_]mail.*|.*send[-_]shared[-_]mailbox[-_]mail.*|.*send[-_]shared[-_]mailbox[-_]draft.*|.*send[-_]draft[-_]message.*|.*reply[-_]mail[-_]message.*|.*reply[-_]all[-_]mail[-_]message.*|.*forward[-_]mail[-_]message.*|.*reply[-_]shared[-_]mailbox[-_]mail.*|.*reply[-_]all[-_]shared[-_]mailbox[-_]mail.*|.*forward[-_]shared[-_]mailbox[-_]mail.*|.*forward[-_]calendar[-_]event.*|.*reply[-_]to[-_]group[-_]thread.*|.*draft[-_]email.*|.*create[-_]shared[-_]mailbox[-_]draft.*|.*create[-_]reply[-_]draft.*|.*create[-_]reply[-_]all[-_]draft.*|.*create[-_]forward[-_]draft.*|.*create[-_]shared[-_]mailbox[-_]reply[-_]draft.*|.*create[-_]shared[-_]mailbox[-_]reply[-_]all[-_]draft.*|.*create[-_]shared[-_]mailbox[-_]forward[-_]draft.*|.*update[-_]mail[-_]message.*|.*update[-_]shared[-_]mailbox[-_]message.*|.*icloud[-_]mail[-_]send[-_]message.*|.*send[-_]outlook[-_]message.*|.*[Mm][Aa][Ii][Ll].*__.*send[-_]message.*',
    'outgoing-copy-gate.py @ mcp__plugin_telegram_telegram__reply|mcp__plugin_telegram_telegram__edit_message',
    'outgoing-copy-gate.py @ mcp__plugin_discord_discord__reply|mcp__plugin_discord_discord__edit_message',
    'outgoing-copy-gate.py @ mcp__plugin_teams_teams__reply|mcp__plugin_teams_teams__edit_message|mcp__plugin_teams_teams__create_poll|mcp__plugin_teams_teams__dm_member|mcp__plugin_teams_teams__post_to_channel|mcp__plugin_teams_teams__send_file|mcp__plugin_teams_teams__send_activity_notification|mcp__plugin_teams_teams__status_update|mcp__plugin_teams_teams__create_planner_task|mcp__plugin_teams_teams__create_channel',
    'outgoing-copy-gate.py @ mcp__plugin_gromzo-channel_gromzo__reply|mcp__plugin_gromzo-channel_gromzo__decision_post',
    'outgoing-copy-gate.py @ mcp__plugin_slack-channel_slack__reply|mcp__plugin_slack-channel_slack__edit_message',
    'email-approval-gate.py @ Bash',
    'email-approval-gate.py @ .*send_email.*',
    'email-approval-gate.py @ .*manage_email.*',
    'email-approval-gate.py @ .*email__messages.*',
    'email-approval-gate.py @ .*[Gg]mail.*__.*',
    'email-approval-gate.py @ .*draft_email.*',
    'email-approval-gate.py @ .*send_draft.*|.*update_draft.*|.*create_draft.*|.*reply_all.*|.*send_gmail_message.*|.*draft_gmail_message.*|.*[Gg][Mm][Aa][Ii][Ll].*send_message.*|.*[Gg][Mm][Aa][Ii][Ll].*reply.*|.*[Gg][Mm][Aa][Ii][Ll].*forward.*|.*send[-_]mail.*|.*send[-_]shared[-_]mailbox[-_]mail.*|.*send[-_]shared[-_]mailbox[-_]draft.*|.*send[-_]draft[-_]message.*|.*reply[-_]mail[-_]message.*|.*reply[-_]all[-_]mail[-_]message.*|.*forward[-_]mail[-_]message.*|.*reply[-_]shared[-_]mailbox[-_]mail.*|.*reply[-_]all[-_]shared[-_]mailbox[-_]mail.*|.*forward[-_]shared[-_]mailbox[-_]mail.*|.*forward[-_]calendar[-_]event.*|.*reply[-_]to[-_]group[-_]thread.*|.*draft[-_]email.*|.*create[-_]shared[-_]mailbox[-_]draft.*|.*create[-_]reply[-_]draft.*|.*create[-_]reply[-_]all[-_]draft.*|.*create[-_]forward[-_]draft.*|.*create[-_]shared[-_]mailbox[-_]reply[-_]draft.*|.*create[-_]shared[-_]mailbox[-_]reply[-_]all[-_]draft.*|.*create[-_]shared[-_]mailbox[-_]forward[-_]draft.*|.*update[-_]mail[-_]message.*|.*update[-_]shared[-_]mailbox[-_]message.*|.*icloud[-_]mail[-_]send[-_]message.*|.*send[-_]outlook[-_]message.*|.*[Mm][Aa][Ii][Ll].*__.*send[-_]message.*',
    // Card e810b0da (wiring plan 78); GSHAREDFOLDERGATE1219: every google-drive
    // and drive-google tool, each classified by the gate's own GDRIVE_TOOLS table.
    'calendar-invite-gate.py @ ^mcp__(.*[-_])?(google-drive__.*|calendar-google__.*|google-calendar__.*|drive-google__.*)$|^mcp__.+__(createCalendarEvent|updateCalendarEvent|deleteCalendarEvent|shareFile|addPermission|updatePermission|removePermission|create_event|update_event|delete_event|respond_to_event|request_access|create-event|update-event|delete-event|respond-to-event|manage-accounts|create-events|create_calendar_event|update_calendar_event|delete_calendar_event|share_drive_file|create_drive_folder|upload_drive_file|update_drive_file_content|move_drive_file|rename_drive_file|delete_drive_file)$|^mcp__.+__(google_workspace|icloud_calendar)_.*$',
    'channel-image-resize.sh @ Read', 'egress-gate.mjs @ WebFetch', 'memory-frontmatter-gate.py @ Write|Edit|MultiEdit',
    'memory-frontmatter-bash-gate.py @ Bash',
    // APPROVALDBGATE1030: security tables, the database file, the install's gate wiring
    'db-write-gate.mjs @ ^(?:Bash|Write|Edit|MultiEdit|NotebookEdit|mcp__.*)$',
    // Refuses a Bash command whose own text the shell would re-scan (a backtick
    // in double quotes, $( ) in an inline interpreter payload, ...). Fail-open on
    // any internal error, so it cannot wedge a session.
    'shell-rescan-guard.py @ Bash',
    // PELENKAGCHAT1113 (the judging half): stops a Google Chat reply whose
    // reply_to is not a thread that space was heard in. Fail-open on any
    // internal error and bounded (two stops in a row, then the call passes),
    // so it cannot silence the channel or trap a session.
    'googlechat-thread-guard.py @ mcp__plugin_googlechat_googlechat__reply',
    // WOOWEBHOOKGATE1130: a WooCommerce webhook's delivery_url must be on the host
    // allowlist (store/woo-webhook-allowed-hosts.json); fail-closed tail.
    'woo-webhook-egress-gate.mjs @ ^mcp__.*__(create|update)_webhook$',
    // GHCOMMENTMALWARE1220: nothing fetched from a foreign source is run (download
    // ledger store/download-ledger.jsonl, owner list store/download-allowed.json); fail-closed tail.
    'download-exec-gate.mjs @ Bash',
    // GCALBASHROUTE1219: from Bash the Google command line tools may only read
    'google-cli-gate.py @ Bash',
  ],
  Stop: ['marveen-commands.py', 'telegram-reply-guard.py', 'telegram_progress_clear.py', 'slack_progress_clear.py', 'login-lost-alert.py'],
  StopFailure: ['ledger-turn-failure.py', 'login-lost-alert.py'],
  SessionStart: [
    // The conversation replay also runs after a compact (compact mode: background
    // context, fail-closed trust wrapping), #3564.
    'ledger-replay.py @ startup|resume|clear|compact', 'taskstate-replay.py @ compact|resume|clear',
    'clear-replay.py @ clear', 'marveen-commands.py',
  ],
  SessionEnd: ['clear-capture.py'],
}

function commands(event: string): string[] {
  return (hooks[event] ?? []).flatMap((e) => e.hooks ?? []).map((h) => h.command ?? '')
}

// The gate's own script: a gate command names the launcher (gate-run.sh) first and the gate after it (HOOKFAILCLOSED1202).
const scriptOf = (command: string) => command.match(/scripts\/hooks\/(?!gate-run\.sh)([^/\s'"]+?\.(?:py|sh|mjs))/)?.[1] ?? ''

function scriptNames(event: string): Set<string> {
  return new Set(commands(event).map(scriptOf).filter(Boolean))
}

// One descriptor per handler, in the EXPECTED form: '<script>' or '<script> @ <matcher>'.
function groupDescriptors(event: string): string[] {
  return (hooks[event] ?? []).flatMap((e) => (e.hooks ?? []).map((h) => {
    const script = scriptOf(h.command ?? '') || `<no script: ${h.command ?? ''}>`
    return e.matcher === undefined ? script : `${script} @ ${e.matcher}`
  }))
}

// The keys this file uses today. A new key (a stray `id` or `description`, a
// handler option nobody reviewed) has to be added here on purpose.
const GROUP_KEYS = new Set(['matcher', 'hooks'])
// onFailure: HOOKONFAILURE1203, "block" on every fail-closed gate (hook-onfailure-block.test.ts pins where).
const HANDLER_KEYS = new Set(['type', 'command', 'timeout', 'onFailure'])

describe('tracked .claude/settings.json hook anchor (#1305)', () => {
  it('registers exactly the expected script set per event', () => {
    expect(Object.keys(hooks).sort()).toEqual(Object.keys(EXPECTED).sort())
    for (const [event, expected] of Object.entries(EXPECTED)) {
      const names = expected.map((d) => d.split(' @ ')[0])
      expect([...scriptNames(event)].sort(), `event ${event}`).toEqual([...new Set(names)].sort())
    }
  })

  it('registers exactly the expected matcher groups per event (each group, each matcher)', () => {
    for (const [event, expected] of Object.entries(EXPECTED)) {
      expect(groupDescriptors(event).sort(), `event ${event}`).toEqual([...expected].sort())
    }
  })

  it('uses only the reviewed hook keys (matcher group: matcher, hooks; handler: type, command, timeout, onFailure)', () => {
    for (const [event, entries] of Object.entries(hooks)) {
      entries.forEach((e, i) => {
        for (const k of Object.keys(e)) expect(GROUP_KEYS.has(k), `${event}[${i}] group key ${k}`).toBe(true)
        for (const h of e.hooks ?? []) {
          for (const k of Object.keys(h)) expect(HANDLER_KEYS.has(k), `${event}[${i}] handler key ${k}`).toBe(true)
        }
      })
    }
  })

  it('every referenced script exists in scripts/hooks/', () => {
    for (const event of Object.keys(EXPECTED)) {
      for (const name of scriptNames(event)) {
        expect(existsSync(join(ROOT, 'scripts', 'hooks', name)), `missing scripts/hooks/${name}`).toBe(true)
      }
    }
  })

  it('every command is portable: $CLAUDE_PROJECT_DIR, no machine-local paths', () => {
    for (const event of Object.keys(hooks)) {
      for (const cmd of commands(event)) {
        expect(cmd, `event ${event}`).toContain('$CLAUDE_PROJECT_DIR')
        expect(cmd).not.toMatch(/\/(Users|home|opt|var)\//)
      }
    }
  })

  it('the WebFetch egress gate keeps its fail-closed preamble', () => {
    const webfetch = (hooks.PreToolUse ?? []).filter((e) => e.matcher === 'WebFetch')
    expect(webfetch).toHaveLength(1)
    const cmd = webfetch[0].hooks?.[0]?.command ?? ''
    // No node -> BLOCK (exit 2), never fail-open silence.
    expect(cmd).toMatch(/command -v node[^;]*\|\|\s*\{[^}]*exit 2/)
    expect(cmd).toContain('egress-gate.mjs')
  })
})
