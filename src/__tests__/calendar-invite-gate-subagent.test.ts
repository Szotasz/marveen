// GCALGATESUB1219: the calendar and sharing gate (scripts/hooks/calendar-invite-gate.py) ran only in the main session,
// whose tracked .claude/settings.json wires it; a sub-agent with a Calendar or Drive MCP server wrote and shared
// without it. Every sub-agent's generated settings now carry the gate under the tracked entry's matcher, with an
// absolute command (a sub-agent's $CLAUDE_PROJECT_DIR is agents/<name>, which has no scripts/), and the
// dashboard-restart pass repairs a settings file that lacks it or carries an older form.
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CALENDAR_INVITE_GATE_MATCHER,
  GATE_FAIL_CLOSED_TAG,
  agentGetsGovernanceGates,
  agentSettingsPath,
  ensureGovernanceGateCommands,
  failClosedGateRun,
  injectCalendarInviteGate,
  writeAgentSettingsFromProfile,
} from '../web/agent-scaffold.js'
import { loadProfileTemplate } from '../web/profiles.js'
import { AGENTS_BASE_DIR } from '../web/agent-config.js'
import { MAIN_AGENT_ID, PROJECT_ROOT } from '../config.js'

const GATE = join(PROJECT_ROOT, 'scripts', 'hooks', 'calendar-invite-gate.py')
const LAUNCHER = join(PROJECT_ROOT, 'scripts', 'hooks', 'gate-run.sh')
const SCRIPT = 'calendar-invite-gate.py'

type Entry = { matcher: string; hooks: Array<{ type: string; command: string; timeout: number; onFailure?: string }> }
type Settings = { hooks: { PreToolUse: Entry[] } }
const gateEntries = (s: Settings) => s.hooks.PreToolUse.filter((e) => JSON.stringify(e).includes(SCRIPT))

const trackedEntry = (): Entry => {
  const tracked = JSON.parse(readFileSync(join(PROJECT_ROOT, '.claude', 'settings.json'), 'utf-8')) as Settings
  const found = gateEntries(tracked)
  expect(found).toHaveLength(1)
  return found[0]
}

const TEST_AGENT = 'calendar-gate-subagent-probe'
const agentRoot = () => join(AGENTS_BASE_DIR, TEST_AGENT)
function cleanup(): void {
  const root = agentRoot()
  if (!existsSync(root)) return
  if (!root.startsWith(join(AGENTS_BASE_DIR, TEST_AGENT))) throw new Error(`refusing: ${root}`)
  if (existsSync(join(root, 'CLAUDE.md')) || existsSync(join(root, 'HANDOFF.md'))) throw new Error(`refusing: ${root} looks live`)
  rmSync(root, { recursive: true, force: true })
}
beforeEach(cleanup)
afterEach(cleanup)

const render = (): Settings => {
  mkdirSync(join(agentRoot(), '.claude'), { recursive: true })
  writeAgentSettingsFromProfile(TEST_AGENT, loadProfileTemplate('default'))
  return JSON.parse(readFileSync(agentSettingsPath(TEST_AGENT), 'utf-8'))
}

describe('the matcher', () => {
  it('is the tracked main-agent entry\'s matcher, verbatim', () => {
    expect(CALENDAR_INVITE_GATE_MATCHER).toBe(trackedEntry().matcher)
  })
  const fires = (tool: string) => new RegExp(CALENDAR_INVITE_GATE_MATCHER).test(tool)
  it('fires on the calendar writes and the Drive sharing tools of both servers in use', () => {
    for (const t of ['create-event', 'create-events', 'update-event', 'delete-event', 'respond-to-event', 'manage-accounts']) {
      expect(fires(`mcp__server-google-calendar-mcp__${t}`)).toBe(true)
    }
    for (const t of ['createCalendarEvent', 'updateCalendarEvent', 'deleteCalendarEvent', 'shareFile', 'addPermission', 'updatePermission', 'removePermission']) {
      expect(fires(`mcp__google-drive__${t}`)).toBe(true)
    }
  })
  it('fires on the google-drive image tools that can make a public link, and on no other server\'s (GSHAREDFOLDERGATE1219)', () => {
    for (const t of ['insertLocalImage', 'insertSlidesLocalImage', 'replaceSlideImage']) {
      expect(fires(`mcp__google-drive__${t}`)).toBe(true)
      expect(fires(`mcp__x__${t}`)).toBe(false)
    }
  })
  it('does not fire on a calendar read, another server\'s generic Drive names or a native tool', () => {
    for (const t of ['mcp__server-google-calendar-mcp__list-events', 'mcp__server-google-calendar-mcp__get-event',
      'mcp__x__uploadFile', 'mcp__x__copyFile', 'mcp__x__createFolder', 'mcp__x__readGoogleDoc', 'Bash']) expect(fires(t)).toBe(false)
  })
  // GSHAREDFOLDERGATE1219 PR-1: the gate judges every google-drive tool by its own table (a read passes there), so the
  // whole server reaches it, and every drive-google tool too (its unmeasured writers are denied in the gate).
  it('fires on every google-drive and drive-google tool, reads included', () => {
    for (const t of ['mcp__google-drive__listPermissions', 'mcp__google-drive__readGoogleDoc', 'mcp__google-drive__createGoogleDoc',
      'mcp__google-drive__moveItem', 'mcp__google-drive__someFutureTool', 'mcp__drive-google__search_files',
      'mcp__drive-google__create_file']) expect(fires(t)).toBe(true)
  })
  // GCALCONNGATE1224
  it('fires on every connectors.hu Google and iCloud calendar tool whatever the server is called, and on the writers by their own names', () => {
    for (const server of ['iroda', 'connectors-hu', 'claude_ai_Connectors', 'x__y']) {
      for (const t of ['google_workspace_share_drive_file', 'google_workspace_list_calendars', 'google_workspace_some_future_tool',
        'icloud_calendar_create_event', 'icloud_calendar_get_event']) expect(fires(`mcp__${server}__${t}`)).toBe(true)
    }
    for (const t of ['create_calendar_event', 'update_calendar_event', 'delete_calendar_event', 'share_drive_file', 'create_drive_folder',
      'upload_drive_file', 'update_drive_file_content', 'move_drive_file', 'rename_drive_file', 'delete_drive_file']) {
      expect(fires(`mcp__sajat__${t}`)).toBe(true)
    }
    for (const t of ['mcp__iroda__other_connector_get_item', 'mcp__sajat__list_drive_files', 'mcp__google_workspace_x']) expect(fires(t)).toBe(false)
  })
})

describe('a sub-agent\'s generated settings', () => {
  it('carry exactly one gate entry: the tracked matcher, the absolute gate and launcher, fail-closed', () => {
    const [entry, ...rest] = gateEntries(render())
    expect(rest).toEqual([])
    expect(entry.matcher).toBe(trackedEntry().matcher)
    expect(entry.hooks).toHaveLength(1)
    const h = entry.hooks[0]
    expect(h.onFailure).toBe('block')
    expect(h.command).not.toContain('$CLAUDE_PROJECT_DIR')
    expect(h.command).toContain(`"${GATE}"`)
    expect(h.command).toContain(`/bin/sh "${LAUNCHER}" gate=${SCRIPT} mark `)
    for (const p of [GATE, LAUNCHER]) expect(existsSync(p)).toBe(true)
  })

  it('a second render keeps one entry', () => {
    render()
    expect(gateEntries(render())).toHaveLength(1)
  })

  it('the injector replaces an older entry instead of adding a second one', () => {
    const s: Record<string, unknown> = { hooks: { PreToolUse: [{ matcher: 'create-event', hooks: [{ type: 'command', command: `python3 "$CLAUDE_PROJECT_DIR/scripts/hooks/${SCRIPT}"` }] }] } }
    injectCalendarInviteGate(s)
    injectCalendarInviteGate(s)
    const found = gateEntries(s as Settings)
    expect(found.map((e) => e.matcher)).toEqual([CALENDAR_INVITE_GATE_MATCHER])
  })
})

describe('the main agent', () => {
  // No render here: the main agent's settings path is the owner's user-scope settings (see destructive-gate-wiring).
  it('is outside the governance gates, and the spawn call is guarded by that predicate', () => {
    expect(agentGetsGovernanceGates(MAIN_AGENT_ID)).toBe(false)
    const src = readFileSync(join(PROJECT_ROOT, 'src', 'web', 'agent-scaffold.ts'), 'utf-8')
    expect(src).toContain('  if (agentGetsGovernanceGates(name)) injectCalendarInviteGate(existing)\n')
  })
  it('the tracked entry, run as the main session runs it, judges the connectors.hu tools (GCALCONNGATE1224)', () => {
    const entry = trackedEntry()
    const run = (tool_name: string, tool_input: Record<string, unknown>) => {
      expect(new RegExp(entry.matcher).test(tool_name)).toBe(true)
      return spawnSync('/bin/sh', ['-c', entry.hooks[0].command], {
        input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: PROJECT_ROOT, session_id: 'probe' }),
        encoding: 'utf8', timeout: 20_000, cwd: PROJECT_ROOT, env: { ...process.env, CLAUDE_PROJECT_DIR: PROJECT_ROOT, MARVEEN_MAIN_SESSION_ID: MAIN_AGENT_ID },
      })
    }
    // both denied before the approvals are read: nothing here depends on the install's store
    for (const [tool, input] of [
      ['mcp__iroda__google_workspace_delete_drive_file', { fileId: 'probe', permanent: true }],
      ['mcp__iroda__icloud_calendar_some_future_tool', {}],
    ] as const) {
      const r = run(tool, input)
      expect(r.stderr).not.toContain(GATE_FAIL_CLOSED_TAG)
      expect(r.stderr).toContain('Ez a hivas jovahagyassal sem mehet')
      expect(r.status).toBe(2)
    }
    expect(run('mcp__iroda__google_workspace_list_calendars', {}).status).toBe(0)
  })
})

describe('the dashboard-restart pass (ensureGovernanceGateCommands)', () => {
  const rewrite = (edit: (s: Settings) => void) => {
    render()
    const path = agentSettingsPath(TEST_AGENT)
    const s = JSON.parse(readFileSync(path, 'utf-8')) as Settings
    edit(s)
    writeFileSync(path, JSON.stringify(s, null, 2))
    return path
  }
  const expectRepaired = (path: string) => {
    expect(ensureGovernanceGateCommands(TEST_AGENT)).toBe(true)
    const after = JSON.parse(readFileSync(path, 'utf-8')) as Settings
    expect(gateEntries(after)).toEqual(gateEntries(render()))
    expect(gateEntries(after)).toHaveLength(1)
    expect(ensureGovernanceGateCommands(TEST_AGENT)).toBe(false) // no churn on the next pass
  }

  it('adds the gate to a settings file that has none (every sub-agent before this change)', () => {
    expectRepaired(rewrite((s) => { s.hooks.PreToolUse = s.hooks.PreToolUse.filter((e) => !JSON.stringify(e).includes(SCRIPT)) }))
  })
  it('replaces a narrowed matcher', () => {
    expectRepaired(rewrite((s) => { for (const e of gateEntries(s)) e.matcher = '^mcp__.+__(create-event|delete-event)$' }))
  })
  it('replaces the matcher of before the connectors.hu tools (GCALCONNGATE1224)', () => {
    const before = CALENDAR_INVITE_GATE_MATCHER.replace('|^mcp__.+__(google_workspace|icloud_calendar)_.*$', '')
      .replace(/\|create_calendar_event.*delete_drive_file\)/, ')')
    expect(before.endsWith('|manage-accounts|create-events)$')).toBe(true)
    expectRepaired(rewrite((s) => { for (const e of gateEntries(s)) e.matcher = before }))
  })
  it('replaces a hand-written $CLAUDE_PROJECT_DIR entry that has the right matcher', () => {
    expectRepaired(rewrite((s) => {
      for (const e of gateEntries(s)) {
        e.hooks[0].command = failClosedGateRun(`python3 -I -S "$CLAUDE_PROJECT_DIR/scripts/hooks/${SCRIPT}"`, SCRIPT, 10, '$CLAUDE_PROJECT_DIR')
      }
    }))
  })
  it('leaves a correct settings file alone', () => {
    render()
    expect(ensureGovernanceGateCommands(TEST_AGENT)).toBe(false)
  })
})

describe('the generated command, run from a sub-agent project dir (no live call: the hook runs alone)', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'calendar-gate-subagent-'))
  afterAll(() => rmSync(scratch, { recursive: true, force: true }))
  const agentDir = join(scratch, 'agents', 'helper')
  mkdirSync(join(agentDir, '.claude'), { recursive: true })
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_PROJECT_DIR: agentDir }
  delete env.MARVEEN_MAIN_SESSION_ID
  const command = (): string => {
    const s: Record<string, unknown> = {}
    injectCalendarInviteGate(s)
    return gateEntries(s as Settings)[0].hooks[0].command
  }
  const run = (tool_name: string, tool_input: Record<string, unknown>) => spawnSync('/bin/sh', ['-c', command()], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: agentDir, session_id: 'probe' }),
    encoding: 'utf8', timeout: 20_000, cwd: agentDir, env,
  })
  const expectGateDenied = (r: ReturnType<typeof run>) => {
    expect(r.stderr).not.toContain(GATE_FAIL_CLOSED_TAG)
    expect(r.stderr).toContain('NAPTAR/MEGOSZTAS JOVAHAGYASI KAPU: TILTVA')
    expect(r.status).toBe(2)
  }

  it('an event with an attendee is denied by the gate itself', () => {
    expectGateDenied(run('mcp__server-google-calendar-mcp__create-event', {
      calendarId: 'primary', summary: 'probe', start: '2030-01-01T10:00:00', end: '2030-01-01T11:00:00',
      attendees: [{ email: 'probe@example.invalid' }],
    }))
  })
  it('a Drive share is denied by the gate itself', () => {
    expectGateDenied(run('mcp__google-drive__addPermission', { fileId: 'probe', role: 'reader', type: 'user', emailAddress: 'probe@example.invalid' }))
  })
  it('an event deletion is denied by the gate itself', () => {
    expectGateDenied(run('mcp__server-google-calendar-mcp__delete-event', { calendarId: 'primary', eventId: 'gcalgatesub1219-probe-x' }))
  })
  it('a permission removal is denied by the gate itself', () => {
    expectGateDenied(run('mcp__google-drive__removePermission', { fileId: 'gcalgatesub1219-probe-x', permissionId: 'gcalgatesub1219-probe-x' }))
  })
  it('a connectors.hu share, event and deletion are denied by the gate itself (GCALCONNGATE1224)', () => {
    expectGateDenied(run('mcp__iroda__google_workspace_share_drive_file', { fileId: 'probe', email: 'probe@example.invalid' }))
    expectGateDenied(run('mcp__sajat__share_drive_file', { fileId: 'probe' }))
    expectGateDenied(run('mcp__iroda__google_workspace_create_calendar_event', { summary: 'probe', start: {}, end: {} }))
    expectGateDenied(run('mcp__iroda__icloud_calendar_create_event', { calendar_href: 'x', summary: 'probe', start: 'a', end: 'b' }))
    expectGateDenied(run('mcp__iroda__google_workspace_delete_drive_file', { fileId: 'probe', permanent: true }))
  })
  it('a connectors.hu read passes', () => {
    const r = run('mcp__iroda__google_workspace_list_calendar_events', { calendarId: 'primary' })
    expect(r.stderr).not.toContain(GATE_FAIL_CLOSED_TAG)
    expect(r.status).toBe(0)
  })
  it('a read passes', () => {
    const r = run('mcp__server-google-calendar-mcp__list-events', { calendarId: 'primary' })
    expect(r.stderr).not.toContain(GATE_FAIL_CLOSED_TAG)
    expect(r.status).toBe(0)
  })
  // GCALSUBNOATT1219 (Marveen 105103): the main session's exemption for a plain event does not reach a sub-agent.
  it('a plain event without attendees on the primary calendar is denied by the gate itself, unlike the main session', () => {
    expectGateDenied(run('mcp__server-google-calendar-mcp__create-event', {
      calendarId: 'primary', summary: 'probe', start: '2030-01-01T10:00:00', end: '2030-01-01T11:00:00',
    }))
  })
})
