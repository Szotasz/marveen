import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// HOOKGLOBALPRUNE1207: the pre-v1.38 user-global copies of the main agent's hooks, which the repo-shipped project
// settings now also run. Every path here is a temp dir: nothing touches the real home.

const writeHook = { corruptNext: false }
vi.mock('../web/atomic-write.js', async (orig) => {
  const real = await orig<typeof import('../web/atomic-write.js')>()
  return {
    ...real,
    atomicWriteFileSync: (path: string, data: string | Buffer, opts?: { mode?: number }) => {
      if (writeHook.corruptNext && path.endsWith('user-settings.json')) {
        writeHook.corruptNext = false
        return real.atomicWriteFileSync(path, '{"hooks": ', opts)
      }
      return real.atomicWriteFileSync(path, data, opts)
    },
  }
})

import {
  pruneUserScopeDuplicateHookEntries,
  pruneUserScopeDuplicateHooksFile,
  PRE_V138_INSTALLER_HOOK_COPIES,
  KNOWN_HOOK_SCRIPTS,
} from '../web/hook-registration-guard.js'

let dir: string
let root: string
let userHooksDir: string
let userSettingsPath: string
let projectSettings: string
let projectLocal: string
let backupDir: string

// The pre-v1.38 template form the scaffold wrote into the user scope.
const tplCmd = (r: string, script: string) => `bash -c '[ -f ${r}/scripts/hooks/${script} ] && exec python3 ${r}/scripts/hooks/${script}; exit 0'`
// The repo-shipped project form.
const projCmd = (script: string) => `python3 "$CLAUDE_PROJECT_DIR/scripts/hooks/${script}"`
const group = (command: string, matcher?: string) => ({ ...(matcher !== undefined ? { matcher } : {}), hooks: [{ type: 'command', command }] })

const PROJECT = {
  hooks: {
    UserPromptSubmit: [
      group(projCmd('voice-reply-directive.py')),
      group(projCmd('provenance-gate.py')),
      group(projCmd('telegram_progress.py')),
    ],
    PostToolUse: [
      group(projCmd('tool-log-capture.py')),
      group(projCmd('telegram_progress_reply_clear.py'), 'telegram.*reply'),
    ],
    PreToolUse: [
      group(projCmd('channel-image-resize.sh'), 'Read'),
      group(projCmd('outgoing-copy-gate.py'), 'Bash'),
    ],
    Stop: [group(projCmd('telegram_progress_clear.py'))],
  },
}

function run(now = '2026-12-07T10:00:00.000Z') {
  return pruneUserScopeDuplicateHooksFile({
    userSettingsPath,
    projectSettingsPaths: [projectSettings, projectLocal],
    liveRoot: root,
    userHooksDir,
    backupDir,
    now: () => new Date(now),
  })
}
const readUser = () => JSON.parse(readFileSync(userSettingsPath, 'utf-8'))
const backups = () => (existsSync(backupDir) ? readdirSync(backupDir) : [])

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hookglobalprune-'))
  root = join(dir, 'install')
  mkdirSync(join(root, '.claude'), { recursive: true })
  userHooksDir = join(dir, 'home', '.claude', 'hooks')
  mkdirSync(userHooksDir, { recursive: true })
  userSettingsPath = join(dir, 'home', '.claude', 'user-settings.json')
  projectSettings = join(root, '.claude', 'settings.json')
  projectLocal = join(root, '.claude', 'settings.local.json')
  backupDir = join(root, 'store', 'hook-prune-backups')
  writeFileSync(projectSettings, JSON.stringify(PROJECT, null, 2))
  writeHook.corruptNext = false
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('pruneUserScopeDuplicateHooksFile', () => {
  it('removes the pre-v1.38 template copy of a project hook and keeps every other key', () => {
    const user = {
      env: { FOO: '1' },
      permissions: { allow: ['Bash(ls)'] },
      hooks: { UserPromptSubmit: [group(tplCmd(root, 'voice-reply-directive.py'))] },
    }
    const raw = JSON.stringify(user, null, 2)
    writeFileSync(userSettingsPath, raw)
    const removed = run()
    expect(removed.map((r) => r.event)).toEqual(['UserPromptSubmit'])
    const after = readUser()
    expect(after.hooks).toEqual({})
    expect(after.env).toEqual({ FOO: '1' })
    expect(after.permissions).toEqual({ allow: ['Bash(ls)'] })
    // backup = the file exactly as it was
    expect(backups()).toHaveLength(1)
    expect(readFileSync(join(backupDir, backups()[0]), 'utf-8')).toBe(raw)
  })

  it('removes the four pre-v1.38 installer copies from the user hooks dir', () => {
    const py = '/usr/bin/python3'
    writeFileSync(userSettingsPath, JSON.stringify({
      hooks: {
        UserPromptSubmit: [group(`${py} ${userHooksDir}/telegram_progress.py`)],
        Stop: [group(`${py} ${userHooksDir}/telegram_progress_clear.py`)],
        PostToolUse: [group(`${py} ${userHooksDir}/telegram_progress_reply_clear.py`, 'telegram.*reply')],
        PreToolUse: [group(`${userHooksDir}/channel-image-resize.sh`, 'Read')],
      },
    }))
    expect(run()).toHaveLength(4)
    expect(readUser().hooks).toEqual({})
  })

  it('the installer-copy list is a subset of the known hook scripts', () => {
    for (const n of PRE_V138_INSTALLER_HOOK_COPIES) expect(KNOWN_HOOK_SCRIPTS).toContain(n)
  })

  it('treats an absent matcher, "" and "*" as the same match-all matcher', () => {
    writeFileSync(userSettingsPath, JSON.stringify({ hooks: { PostToolUse: [group(tplCmd(root, 'tool-log-capture.py'), '*')] } }))
    expect(run()).toHaveLength(1)
  })

  it('never removes a gate that lives only in the user scope', () => {
    const user = { hooks: { PreToolUse: [group(`node ${root}/scripts/hooks/egress-gate.mjs`, 'WebFetch')] } }
    writeFileSync(userSettingsPath, JSON.stringify(user))
    expect(run()).toEqual([])
    expect(readUser()).toEqual(user)
    expect(backups()).toEqual([])
  })

  it('keeps a copy whose matcher differs from the project entry (it may cover another tool)', () => {
    const user = { hooks: { PreToolUse: [group(`python3 ${root}/scripts/hooks/outgoing-copy-gate.py`, 'Bash|mcp__x__send')] } }
    writeFileSync(userSettingsPath, JSON.stringify(user))
    expect(run()).toEqual([])
    expect(readUser()).toEqual(user)
  })

  it('keeps a copy registered on a different event than the project entry', () => {
    const user = { hooks: { PreToolUse: [group(tplCmd(root, 'provenance-gate.py'))] } }
    writeFileSync(userSettingsPath, JSON.stringify(user))
    expect(run()).toEqual([])
    expect(readUser()).toEqual(user)
  })

  it('keeps a known hook from a FOREIGN root and reports it, without writing', () => {
    const other = join(dir, 'second-install')
    const user = { hooks: { UserPromptSubmit: [group(tplCmd(other, 'voice-reply-directive.py'))] } }
    writeFileSync(userSettingsPath, JSON.stringify(user))
    expect(run()).toEqual([])
    expect(readUser()).toEqual(user)
    expect(backups()).toEqual([])
    const settings = JSON.parse(JSON.stringify(user))
    const res = pruneUserScopeDuplicateHookEntries(settings, PROJECT.hooks, { liveRoot: root, userHooksDir })
    expect(res.removed).toEqual([])
    expect(res.foreignKept).toEqual([{ event: 'UserPromptSubmit', basename: 'voice-reply-directive.py', root: other }])
  })

  it('keeps a command that runs a second script besides the duplicated one', () => {
    const user = { hooks: { UserPromptSubmit: [group(`python3 ${root}/scripts/hooks/voice-reply-directive.py; python3 ${root}/scripts/hooks/my-local-extra.py`)] } }
    writeFileSync(userSettingsPath, JSON.stringify(user))
    expect(run()).toEqual([])
    expect(readUser()).toEqual(user)
  })

  it('a non-installer script in the user hooks dir is not ours', () => {
    const user = { hooks: { UserPromptSubmit: [group(`python3 ${userHooksDir}/voice-reply-directive.py`)] } }
    writeFileSync(userSettingsPath, JSON.stringify(user))
    expect(run()).toEqual([])
    expect(readUser()).toEqual(user)
  })

  it('keeps foreign hooks in the same group and drops only ours', () => {
    const foreign = { type: 'command', command: 'python3 /opt/tools/my-own-hook.py' }
    writeFileSync(userSettingsPath, JSON.stringify({
      hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: tplCmd(root, 'voice-reply-directive.py') }, foreign] }] },
    }))
    expect(run()).toHaveLength(1)
    expect(readUser().hooks).toEqual({ UserPromptSubmit: [{ hooks: [foreign] }] })
  })

  it('is repeatable: the second run neither writes nor backs up', () => {
    writeFileSync(userSettingsPath, JSON.stringify({ hooks: { UserPromptSubmit: [group(tplCmd(root, 'voice-reply-directive.py'))] } }))
    expect(run('2026-12-07T10:00:00.000Z')).toHaveLength(1)
    const bytes = readFileSync(userSettingsPath, 'utf-8')
    expect(run('2026-12-07T11:00:00.000Z')).toEqual([])
    expect(readFileSync(userSettingsPath, 'utf-8')).toBe(bytes)
    expect(backups()).toHaveLength(1)
  })

  it.each([
    ['missing', () => rmSync(projectSettings)],
    ['unparseable', () => writeFileSync(projectSettings, '{ not json')],
    ['local file unparseable', () => writeFileSync(projectLocal, '{ not json')],
  ])('removes nothing when the project settings are %s', (_label, breakIt) => {
    const raw = JSON.stringify({ hooks: { UserPromptSubmit: [group(tplCmd(root, 'voice-reply-directive.py'))] } })
    writeFileSync(userSettingsPath, raw)
    breakIt()
    expect(run()).toEqual([])
    expect(readFileSync(userSettingsPath, 'utf-8')).toBe(raw)
    expect(backups()).toEqual([])
  })

  it('counts a project entry from settings.local.json', () => {
    writeFileSync(projectLocal, JSON.stringify({ hooks: { PreToolUse: [group(projCmd('egress-gate.mjs'), 'WebFetch')] } }))
    writeFileSync(userSettingsPath, JSON.stringify({ hooks: { PreToolUse: [group(`node ${root}/scripts/hooks/egress-gate.mjs`, 'WebFetch')] } }))
    expect(run()).toHaveLength(1)
  })

  it('leaves a user file with duplicate JSON keys alone', () => {
    // The LAST "hooks" wins in JSON.parse, and it holds a removable entry: a rewrite would drop the first block for good.
    const raw = `{"hooks": {"Stop": []}, "hooks": {"UserPromptSubmit": [${JSON.stringify(group(tplCmd(root, 'voice-reply-directive.py')))}]}}`
    writeFileSync(userSettingsPath, raw)
    expect(run()).toEqual([])
    expect(readFileSync(userSettingsPath, 'utf-8')).toBe(raw)
  })

  it('restores the backup when the written file does not read back as written', () => {
    const raw = JSON.stringify({ hooks: { UserPromptSubmit: [group(tplCmd(root, 'voice-reply-directive.py'))] } })
    writeFileSync(userSettingsPath, raw)
    writeHook.corruptNext = true
    expect(run()).toEqual([])
    expect(readFileSync(userSettingsPath, 'utf-8')).toBe(raw)
  })
})

describe('matcher coverage: a broader literal project matcher', () => {
  const withProject = (matcher: string) =>
    writeFileSync(projectSettings, JSON.stringify({ hooks: { PostToolUse: [group(projCmd('skill-usage-capture.py'), matcher)] } }))
  const userWith = (matcher: string) => {
    const user = { hooks: { PostToolUse: [group(tplCmd(root, 'skill-usage-capture.py'), matcher)] } }
    writeFileSync(userSettingsPath, JSON.stringify(user))
    return user
  }

  it('removes the user copy when the project tool list is a superset (old "Skill|Read" vs project "Skill|Read|Bash")', () => {
    withProject('Skill|Read|Bash')
    userWith('Skill|Read')
    expect(run()).toHaveLength(1)
    expect(readUser().hooks).toEqual({})
  })

  it('keeps the user copy when ITS tool list is the broader one', () => {
    withProject('Skill|Read')
    const user = userWith('Skill|Read|Bash')
    expect(run()).toEqual([])
    expect(readUser()).toEqual(user)
  })

  it('keeps the user copy when either side has a regex character in a tag', () => {
    withProject('Skill|Read|Bash')
    const user = userWith('Skill|Rea.*')
    expect(run()).toEqual([])
    expect(readUser()).toEqual(user)
    withProject('Skill|Read|mcp__.*')
    userWith('Skill|Read')
    expect(run()).toEqual([])
  })

  it('keeps a match-all user copy next to a narrower literal project entry', () => {
    withProject('Skill|Read|Bash')
    const user = userWith('*')
    expect(run()).toEqual([])
    expect(readUser()).toEqual(user)
  })
})

// The real pre-v1.38 template (templates/settings.json.template at 76fa2a61^, hooks only; the PreCompact agent
// prompt is shortened, only its type matters here), plus what the two old installers merged into the same file
// (install-telegram-progress-hook.sh: into the no-matcher groups and a "telegram.*reply" group;
// install-channel-image-hook.sh: a "Read" group). The project side is this checkout's own .claude/settings.json.
const PRE_V138_TEMPLATE_HOOKS = `{
  "PreCompact": [{ "matcher": "auto", "hooks": [{ "type": "agent", "prompt": "(shortened)", "timeout": 180 }] }],
  "SessionStart": [
    { "matcher": "compact|resume|clear", "hooks": [{ "type": "command", "command": "python3 {{PROJECT_ROOT}}/scripts/hooks/taskstate-replay.py", "timeout": 15 }] },
    { "matcher": "clear", "hooks": [{ "type": "command", "command": "python3 {{PROJECT_ROOT}}/scripts/hooks/clear-replay.py", "timeout": 15 }] }
  ],
  "SessionEnd": [{ "hooks": [{ "type": "command", "command": "python3 {{PROJECT_ROOT}}/scripts/hooks/clear-capture.py", "timeout": 15 }] }],
  "PostToolUse": [
    { "matcher": "Skill|Read", "hooks": [{ "type": "command", "command": "bash -c '[ -f {{PROJECT_ROOT}}/scripts/hooks/skill-usage-capture.py ] && exec python3 {{PROJECT_ROOT}}/scripts/hooks/skill-usage-capture.py; exit 0'", "timeout": 10 }] },
    { "matcher": "*", "hooks": [{ "type": "command", "command": "bash -c '[ -f {{PROJECT_ROOT}}/scripts/hooks/tool-log-capture.py ] && exec python3 {{PROJECT_ROOT}}/scripts/hooks/tool-log-capture.py; exit 0'", "timeout": 10 }] }
  ],
  "UserPromptSubmit": [{ "hooks": [
    { "type": "command", "command": "bash -c '[ -f {{PROJECT_ROOT}}/scripts/hooks/staleness-guard.py ] && exec python3 {{PROJECT_ROOT}}/scripts/hooks/staleness-guard.py; exit 0'", "timeout": 10 },
    { "type": "command", "command": "bash -c '[ -f {{PROJECT_ROOT}}/scripts/hooks/provenance-gate.py ] && exec python3 {{PROJECT_ROOT}}/scripts/hooks/provenance-gate.py; exit 0'", "timeout": 10 },
    { "type": "command", "command": "bash -c '[ -f {{PROJECT_ROOT}}/scripts/hooks/channel-inbox-drain.py ] && exec python3 {{PROJECT_ROOT}}/scripts/hooks/channel-inbox-drain.py; exit 0'", "timeout": 5 },
    { "type": "command", "command": "bash -c '[ -f {{PROJECT_ROOT}}/scripts/hooks/voice-reply-directive.py ] && exec python3 {{PROJECT_ROOT}}/scripts/hooks/voice-reply-directive.py; exit 0'", "timeout": 60 },
    { "type": "command", "command": "bash -c '[ -f {{PROJECT_ROOT}}/scripts/hooks/claude-usage.py ] && exec python3 {{PROJECT_ROOT}}/scripts/hooks/claude-usage.py; exit 0'", "timeout": 45 }
  ] }]
}`

describe('the real pre-v1.38 user file against the shipped project settings', () => {
  it('removes every duplicate; keeps only the PreCompact agent prompt and claude-usage (not in the project)', () => {
    const hooks = JSON.parse(PRE_V138_TEMPLATE_HOOKS.replaceAll('{{PROJECT_ROOT}}', root))
    const py = '/usr/bin/python3'
    hooks.UserPromptSubmit[0].hooks.push({ type: 'command', command: `${py} ${userHooksDir}/telegram_progress.py`, timeout: 15 })
    hooks.Stop = [{ hooks: [{ type: 'command', command: `${py} ${userHooksDir}/telegram_progress_clear.py`, timeout: 15 }] }]
    hooks.PostToolUse.push({ matcher: 'telegram.*reply', hooks: [{ type: 'command', command: `${py} ${userHooksDir}/telegram_progress_reply_clear.py`, timeout: 15 }] })
    hooks.PreToolUse = [{ matcher: 'Read', hooks: [{ type: 'command', command: `${userHooksDir}/channel-image-resize.sh` }] }]
    writeFileSync(userSettingsPath, JSON.stringify({ hooks }))
    writeFileSync(projectSettings, readFileSync(join(__dirname, '..', '..', '.claude', 'settings.json'), 'utf-8'))

    const removed = run()
    expect(removed).toHaveLength(13)
    expect(removed.some((r) => r.command.includes('skill-usage-capture.py'))).toBe(true)
    const after = readUser().hooks
    expect(Object.keys(after).sort()).toEqual(['PreCompact', 'UserPromptSubmit'])
    expect(after.PreCompact[0].hooks[0].type).toBe('agent')
    expect(after.UserPromptSubmit[0].hooks).toHaveLength(1)
    expect(after.UserPromptSubmit[0].hooks[0].command).toContain('claude-usage.py')
  })
})

describe('wiring (web.ts)', () => {
  const src = readFileSync(join(__dirname, '..', 'web.ts'), 'utf-8')
  it('runs once per boot inside the hook-registration branch, on the main agent user settings, backups under store/', () => {
    const branch = src.indexOf('if (!hookDecision.register) {')
    const loop = src.indexOf('forEachAgentIsolated([MAIN_AGENT_ID, ...listAllAgentNames()], (agentName) => {')
    const call = src.indexOf('pruneUserScopeDuplicateHooksFile({')
    expect(branch).toBeGreaterThan(0)
    expect(call).toBeGreaterThan(branch)
    expect(call).toBeLessThan(loop)
    const block = src.slice(call, src.indexOf('})', call))
    expect(block).toContain('userSettingsPath: mainUserSettings')
    expect(block).toContain("join(PROJECT_ROOT, '.claude', 'settings.json')")
    expect(block).toContain("join(STORE_DIR, 'hook-prune-backups')")
    expect(src).toContain('const mainUserSettings = agentSettingsPath(MAIN_AGENT_ID)')
  })
})
