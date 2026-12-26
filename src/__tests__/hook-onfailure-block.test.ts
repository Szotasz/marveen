// HOOKONFAILURE1203: every fail-closed gate hook carries `"onFailure": "block"`, and no other hook does.
//
// Claude Code's `onFailure` defaults to "continue": a hook that cannot start, hits the hook timeout, exits with
// anything but 0/2 or prints invalid JSON is reported and the tool call goes through. Only "block" turns that into a
// deny. The marker that says "fail-closed" is FAIL_CLOSED_MARK in the command (failClosedGateRun writes it); the
// intentionally fail-open hooks (the `[ -f X ] && exec ...; exit 0` wrapper, channel-image-resize, the plain
// browser-content-notice call) must stay without the field: under "block" a resizer failure would stop every Read.
//
// Hermetic: PROJECT_ROOT is a temp dir (with the tmp-path registration guard switched off for it, or every hook
// command under /tmp would be refused), the shipped script names are touched there as empty files, and the real
// template is copied in. The tracked .claude/settings.json and the template are read from the repo, never written.
import { describe, it, expect, vi, afterAll, beforeEach } from 'vitest'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const REPO = join(__dirname, '..', '..')
const ROOT = mkdtempSync(join(tmpdir(), 'hook-onfailure-'))
afterAll(() => rmSync(ROOT, { recursive: true, force: true }))

vi.mock('../config.js', async (orig) => ({
  ...(await orig<typeof import('../config.js')>()),
  PROJECT_ROOT: ROOT, STORE_DIR: join(ROOT, 'store'), MAIN_AGENT_ID: 'marveen',
}))
// The temp ROOT lives under /tmp, which isUnsafeHookCommand refuses by design; this test is the one place that wants
// it accepted.
vi.mock('../web/tmp-root-prefixes.js', async (orig) => ({
  ...(await orig<typeof import('../web/tmp-root-prefixes.js')>()),
  TMP_ROOT_PREFIXES: [],
}))
// writeAgentSettingsFromProfile and ensureMainScopeExtraHookEntries run the extras digest check, which may announce a
// change to the owner (MAINEXTRAHOOKS1123 (c)). No notice may leave the test.
vi.mock('../notify.js', async (orig) => ({ ...(await orig<typeof import('../notify.js')>()), notifySecurityEvent: vi.fn(async () => {}) }))

// Every shipped script name exists in ROOT (empty files): the registration guard checks existence only.
for (const dir of ['scripts', join('scripts', 'hooks')]) {
  mkdirSync(join(ROOT, dir), { recursive: true })
  for (const d of readdirSync(join(REPO, dir), { withFileTypes: true })) {
    if (d.isFile()) writeFileSync(join(ROOT, dir, d.name), '')
  }
}
mkdirSync(join(ROOT, 'templates'), { recursive: true })
copyFileSync(join(REPO, 'templates', 'settings.json.template'), join(ROOT, 'templates', 'settings.json.template'))
mkdirSync(join(ROOT, 'store'), { recursive: true })

const scaffold = await import('../web/agent-scaffold.js')
const { gateHookHandler, hookCommand, pythonHookCommand, ensureAgentHooks, agentSettingsPath, ensureMainScopeBashEgressParser,
  writeAgentSettingsFromProfile, ensureMainScopeExtraHookEntries } = scaffold
type ProfileTemplate = import('../web/profiles.js').ProfileTemplate
const { markFailClosedHandlers } = await import('../web/hook-fail-closed.js')
const { FAIL_CLOSED_MARK } = await import('../web/hook-registration-guard.js')
const { withWorkerGates } = await import('../web/agent-worker.js')
const { mainSenderRoleGateEntry } = await import('../web/main-extra-plugins-settings.js')
const { applyExtraHookEntries, EXTRA_HOOK_MARK } = await import('../web/extra-hook-entries.js')

type Handler = Record<string, unknown> & { type?: string; command?: string; onFailure?: unknown }
type Group = { matcher?: string; hooks?: Handler[] }

function handlers(settings: Record<string, unknown>): Handler[] {
  const hooks = (settings.hooks ?? {}) as Record<string, Group[]>
  return Object.values(hooks).flatMap((groups) => (Array.isArray(groups) ? groups : []).flatMap((g) => g.hooks ?? []))
}
const marked = (h: Handler) => typeof h.command === 'string' && h.command.includes(FAIL_CLOSED_MARK)

/** The invariant: marked handlers say "block", every other handler has no onFailure at all. */
function expectOnlyMarkedBlock(settings: Record<string, unknown>, label: string): { marked: number; other: number } {
  let m = 0
  let o = 0
  for (const h of handlers(settings)) {
    if (marked(h)) { m++; expect(h.onFailure, `${label}: ${String(h.command).slice(0, 80)}`).toBe('block') }
    else { o++; expect('onFailure' in h, `${label}: ${String(h.command ?? h.type).slice(0, 80)}`).toBe(false) }
  }
  return { marked: m, other: o }
}

const tplText = () => readFileSync(join(REPO, 'templates', 'settings.json.template'), 'utf-8')
const resolvedTemplate = () => JSON.parse(tplText().split('{{PROJECT_ROOT}}').join(ROOT)) as Record<string, unknown>

// The fail-open shapes the normalizer must never touch (the real template and scaffold forms).
const FAIL_OPEN_EXIT0 = { type: 'command', command: "bash -c '[ -f /x/scripts/hooks/memory-frontmatter-gate.py ] && exec python3 -I -S /x/scripts/hooks/memory-frontmatter-gate.py; exit 0'", timeout: 10 }
const IMAGE_RESIZE = { type: 'command', command: "bash -c '[ -f /x/scripts/hooks/channel-image-resize.sh ] && exec bash /x/scripts/hooks/channel-image-resize.sh; exit 0'", timeout: 15 }
const BROWSER_NOTICE = { type: 'command', command: 'python3 -I -S "/x/scripts/hooks/browser-content-notice.py"', timeout: 10 }

describe('(a) gateHookHandler', () => {
  it('is a command hook with onFailure "block"; the timeout is passed through, default 10', () => {
    expect(gateHookHandler('CMD', 15)).toEqual({ type: 'command', command: 'CMD', timeout: 15, onFailure: 'block' })
    expect(gateHookHandler('CMD')).toEqual({ type: 'command', command: 'CMD', timeout: 10, onFailure: 'block' })
    // key order matters for the shell twin of the main --settings file (byte comparison)
    expect(Object.keys(gateHookHandler('CMD'))).toEqual(['type', 'command', 'timeout', 'onFailure'])
  })
})

describe('(b) markFailClosedHandlers', () => {
  const gate = () => ({ type: 'command', command: pythonHookCommand(join(ROOT, 'scripts', 'hooks', 'destructive-gate.py')), timeout: 10 })

  it('sets "block" on an old fail-closed handler and leaves the fail-open shapes alone', () => {
    const s = { hooks: { PreToolUse: [
      { matcher: 'Bash', hooks: [gate()] },
      { matcher: 'Write|Edit|MultiEdit', hooks: [{ ...FAIL_OPEN_EXIT0 }] },
      { matcher: 'Read', hooks: [{ ...IMAGE_RESIZE }] },
    ], PostToolUse: [{ matcher: 'WebSearch', hooks: [{ ...BROWSER_NOTICE }] }] } }
    expect(markFailClosedHandlers(s)).toBe(true)
    expect(s.hooks.PreToolUse[0].hooks[0]).toEqual({ ...gate(), onFailure: 'block' })
    expect(s.hooks.PreToolUse[1].hooks[0]).toEqual(FAIL_OPEN_EXIT0)
    expect(s.hooks.PreToolUse[2].hooks[0]).toEqual(IMAGE_RESIZE)
    expect(s.hooks.PostToolUse[0].hooks[0]).toEqual(BROWSER_NOTICE)
  })

  it('is idempotent: a second pass changes nothing', () => {
    const s = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [gate(), { ...FAIL_OPEN_EXIT0 }] }] } }
    expect(markFailClosedHandlers(s)).toBe(true)
    const once = JSON.stringify(s)
    expect(markFailClosedHandlers(s)).toBe(false)
    expect(JSON.stringify(s)).toBe(once)
  })

  it('turns a marked "continue" into "block"; leaves an unmarked "continue" as it is', () => {
    const s = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ ...gate(), onFailure: 'continue' }, { ...FAIL_OPEN_EXIT0, onFailure: 'continue' }] }] } }
    expect(markFailClosedHandlers(s)).toBe(true)
    expect(s.hooks.PreToolUse[0].hooks[0].onFailure).toBe('block')
    expect(s.hooks.PreToolUse[0].hooks[1].onFailure).toBe('continue')
  })

  it('ignores non-command handlers and malformed blocks without throwing', () => {
    const agentHook = { type: 'agent', prompt: `say ${FAIL_CLOSED_MARK}` }
    const s: Record<string, unknown> = { hooks: { PreCompact: [{ hooks: [agentHook] }], Odd: 'x', PreToolUse: [null, { hooks: 'y' }] } }
    expect(markFailClosedHandlers(s)).toBe(false)
    expect(agentHook).toEqual({ type: 'agent', prompt: `say ${FAIL_CLOSED_MARK}` })
    expect(markFailClosedHandlers({})).toBe(false)
    expect(markFailClosedHandlers({ hooks: [] })).toBe(false)
  })
})

describe('(c) ensureAgentHooks on a sub-agent', () => {
  const NAME = 'onfailure-probe'
  const settingsPath = () => agentSettingsPath(NAME)
  const scopes = () => ({ user: join(ROOT, 'no-user', 'settings.json'), project: join(ROOT, 'no-project', 'settings.json') })
  const read = () => JSON.parse(readFileSync(settingsPath(), 'utf-8')) as Record<string, unknown>
  const commandCounts = (s: Record<string, unknown>) => {
    const counts = new Map<string, number>()
    for (const [event, groups] of Object.entries((s.hooks ?? {}) as Record<string, Group[]>)) {
      for (const g of groups) for (const h of g.hooks ?? []) {
        const k = `${event}\n${g.matcher ?? ''}\n${h.command ?? h.type}`
        counts.set(k, (counts.get(k) ?? 0) + 1)
      }
    }
    return counts
  }
  beforeEach(() => rmSync(join(ROOT, 'agents'), { recursive: true, force: true }))

  it('a fresh agent: the template\'s 5 fail-closed entries come out with onFailure, the fail-open ones without', () => {
    expect(ensureAgentHooks(NAME, scopes())).toBe(true)
    const s = read()
    const { marked: m, other } = expectOnlyMarkedBlock(s, 'fresh')
    expect(m).toBe(5)
    expect(other).toBeGreaterThan(5)
    // the fail-open template hooks are there, and without the field (a "block" on the resizer would stop every Read)
    for (const script of ['channel-image-resize.sh', 'memory-frontmatter-gate.py', 'googlechat-thread-guard.py', 'marveen-commands.py']) {
      const found = handlers(s).filter((h) => String(h.command).includes(script))
      expect(found.length, script).toBeGreaterThan(0)
      for (const h of found) expect('onFailure' in h, script).toBe(false)
    }
    for (const n of commandCounts(s).values()) expect(n).toBe(1)
  })

  it('an existing agent written before the change catches up in place: no duplicate, idempotent', () => {
    // The pre-change state: the template hooks without any onFailure, plus a built-in gate the spawn wrote
    // (self-pace) and one with a stale "continue".
    const old = resolvedTemplate()
    for (const h of handlers(old)) delete h.onFailure
    const pre = (old.hooks as Record<string, Group[]>).PreToolUse
    pre.push({ matcher: 'Bash', hooks: [{ type: 'command', command: hookCommand(join(ROOT, 'scripts', 'self-pace-gate.mjs')), timeout: 10 }] })
    pre.push({ matcher: 'WebFetch', hooks: [{ type: 'command', command: hookCommand(join(ROOT, 'scripts', 'hooks', 'egress-gate.mjs')), timeout: 10, onFailure: 'continue' }] })
    mkdirSync(join(ROOT, 'agents', NAME, '.claude'), { recursive: true })
    writeFileSync(settingsPath(), JSON.stringify(old, null, 2))
    const before = commandCounts(old)

    expect(ensureAgentHooks(NAME, scopes())).toBe(true)
    const s = read()
    const { marked: m } = expectOnlyMarkedBlock(s, 'upgraded')
    expect(m).toBe(7) // the template's 5 plus the two spawn-written gates
    expect(commandCounts(s)).toEqual(before)
    // converged: the next boot writes nothing
    expect(ensureAgentHooks(NAME, scopes())).toBe(false)
  })
})

describe('(c2) upgradeLegacyHookCommands: a template hook that moved from fail-closed to fail-open', () => {
  const { upgradeLegacyHookCommands } = scaffold
  const script = join(ROOT, 'scripts', 'hooks', 'memory-frontmatter-gate.py')
  // The form an earlier template shipped (fail-closed, marked, "block") and the fail-open form the template ships now.
  const closedForm = () => ({ type: 'command', command: pythonHookCommand(script), timeout: 10, onFailure: 'block' })
  const openForm = () => ({ type: 'command', command: `bash -c '[ -f ${script} ] && exec python3 -I -S ${script}; exit 0'`, timeout: 10 })

  it('the old "block" goes with the old command when the template form has no onFailure', () => {
    expect(String(closedForm().command)).toContain(FAIL_CLOSED_MARK) // positive control: the old form is marked
    expect(String(openForm().command)).not.toContain(FAIL_CLOSED_MARK)
    const existing = { PreToolUse: [{ matcher: 'Write|Edit|MultiEdit', hooks: [closedForm() as Handler] }] }
    expect(upgradeLegacyHookCommands(existing, { PreToolUse: [{ matcher: 'Write|Edit|MultiEdit', hooks: [openForm()] }] })).toBe(true)
    expect(existing.PreToolUse[0].hooks[0]).toEqual(openForm())
    expect('onFailure' in existing.PreToolUse[0].hooks[0]).toBe(false)
  })

  it('the other direction still carries "block" onto an old bare gate', () => {
    const existing = { PreToolUse: [{ matcher: 'Write|Edit|MultiEdit', hooks: [openForm() as Handler] }] }
    expect(upgradeLegacyHookCommands(existing, { PreToolUse: [{ matcher: 'Write|Edit|MultiEdit', hooks: [closedForm()] }] })).toBe(true)
    expect(existing.PreToolUse[0].hooks[0]).toEqual(closedForm())
  })

  it('the template form\'s "block" replaces a stale "continue" on an old command, and the timeout comes with it', () => {
    // A bare old gate (another command, same script) that a hand edit or an older version left on "continue".
    const stale = { type: 'command', command: `python3 ${script}`, timeout: 5, onFailure: 'continue' } as Handler
    const existing = { PreToolUse: [{ matcher: 'Write|Edit|MultiEdit', hooks: [stale] }] }
    expect(upgradeLegacyHookCommands(existing, { PreToolUse: [{ matcher: 'Write|Edit|MultiEdit', hooks: [closedForm()] }] })).toBe(true)
    expect(existing.PreToolUse[0].hooks[0]).toEqual(closedForm())
    // the same command again is not an upgrade: nothing is touched, not even a hand-set onFailure
    const same = { ...closedForm(), onFailure: 'continue' } as Handler
    const again = { PreToolUse: [{ matcher: 'Write|Edit|MultiEdit', hooks: [same] }] }
    expect(upgradeLegacyHookCommands(again, { PreToolUse: [{ matcher: 'Write|Edit|MultiEdit', hooks: [closedForm()] }] })).toBe(false)
    expect(again.PreToolUse[0].hooks[0].onFailure).toBe('continue')
  })

  it('ensureAgentHooks: the downgraded hook loses "block", the marked gates keep it, and a second pass is a no-op', () => {
    rmSync(join(ROOT, 'agents'), { recursive: true, force: true })
    const NAME = 'onfailure-downgrade'
    const scopes = { user: join(ROOT, 'no-user', 'settings.json'), project: join(ROOT, 'no-project', 'settings.json') }
    // An agent written by the earlier template: memory-frontmatter-gate in its fail-closed form with "block".
    const old = resolvedTemplate()
    let replaced = 0
    for (const g of (old.hooks as Record<string, Group[]>).PreToolUse) {
      g.hooks = (g.hooks ?? []).map((h) => (String(h.command).includes('memory-frontmatter-gate.py') ? (replaced++, closedForm()) : h))
    }
    expect(replaced).toBe(1)
    mkdirSync(join(ROOT, 'agents', NAME, '.claude'), { recursive: true })
    writeFileSync(agentSettingsPath(NAME), JSON.stringify(old, null, 2))

    expect(ensureAgentHooks(NAME, scopes)).toBe(true)
    const s = JSON.parse(readFileSync(agentSettingsPath(NAME), 'utf-8')) as Record<string, unknown>
    const mfg = handlers(s).filter((h) => String(h.command).includes('memory-frontmatter-gate.py'))
    expect(mfg).toEqual([openForm()])
    expect(expectOnlyMarkedBlock(s, 'downgraded').marked).toBe(5)
    expect(ensureAgentHooks(NAME, scopes)).toBe(false)
  })
})

describe('(d) the tracked main settings and the template', () => {
  it('.claude/settings.json: every marked handler says "block" (27), no other handler has onFailure', () => {
    const s = JSON.parse(readFileSync(join(REPO, '.claude', 'settings.json'), 'utf-8')) as Record<string, unknown>
    // 24 since REVFOLLOW3564T65-1218: the copy gate on the Teams reply/edit_message/create_poll tools.
    // 25 since GROMZOCOPYGATE1218: the copy gate on the gromzo-channel reply tool.
    // 27 since GCALBASHROUTE1219: the Google command line gate on Bash.
    expect(expectOnlyMarkedBlock(s, '.claude/settings.json').marked).toBe(27)
  })
  it('templates/settings.json.template: every marked handler says "block" (5), no other handler has onFailure', () => {
    expect(expectOnlyMarkedBlock(JSON.parse(tplText()), 'template').marked).toBe(5)
  })
})

describe('(e) generated entries', () => {
  it('sub-agent: every built-in gate injector writes onFailure "block"; the fail-open WebSearch notice does not', () => {
    const s: Record<string, unknown> = {}
    scaffold.injectEmailSendGate(s, false, 'probe')
    scaffold.injectEmailApprovalGate(s)
    scaffold.injectSelfPaceGate(s)
    scaffold.injectDbWriteGate(s)
    scaffold.injectMxdPathGate(s)
    scaffold.injectGoogleCliGate(s)
    scaffold.injectKanbanWriteGate(s)
    scaffold.injectDigestProvenanceGate(s)
    scaffold.injectEgressGate(s)
    scaffold.injectBashEgressParser(s)
    scaffold.injectTelegramCopyGate(s)
    scaffold.injectSlackCopyGate(s)
    scaffold.injectSenderRoleGate(s, 'e30')
    scaffold.injectChildClaudeGuard(s)
    scaffold.injectDestructiveGate(s)
    scaffold.injectCredentialGate(s)
    scaffold.injectSecondReviewerGate(s)
    scaffold.injectWebSearchEnvelope(s)
    const { marked: m, other } = expectOnlyMarkedBlock(s, 'sub')
    // 17 injectors, the approval gate writes 7 groups
    expect(m).toBe(23)
    expect(other).toBeGreaterThanOrEqual(1) // the WebSearch envelope notice, fail-open on purpose
  })

  it('worker: every gate in its own settings says "block"', () => {
    const s = withWorkerGates({ hooks: { PreToolUse: [{ matcher: 'Read', hooks: [{ type: 'command', command: 'echo x' }] }] } })
    const { marked: m } = expectOnlyMarkedBlock(s as Record<string, unknown>, 'worker')
    expect(m).toBe(4)
  })

  it('main scope (.claude/settings.local.json): the parser entry is written with "block", an old one catches up', () => {
    const p = join(ROOT, 'main-scope', 'settings.local.json')
    rmSync(join(ROOT, 'main-scope'), { recursive: true, force: true })
    expect(ensureMainScopeBashEgressParser(true, p)).toBe(true)
    expect(expectOnlyMarkedBlock(JSON.parse(readFileSync(p, 'utf-8')), 'main new').marked).toBe(1)
    expect(ensureMainScopeBashEgressParser(true, p)).toBe(false)
    // An entry an earlier version wrote: same command, no onFailure; the owner's own hook stays as it is.
    const old = JSON.parse(readFileSync(p, 'utf-8')) as Record<string, unknown>
    for (const h of handlers(old)) delete h.onFailure
    ;(old.hooks as Record<string, Group[]>).PreToolUse.unshift({ matcher: 'Read', hooks: [{ ...FAIL_OPEN_EXIT0 }] })
    writeFileSync(p, JSON.stringify(old, null, 2))
    expect(ensureMainScopeBashEgressParser(true, p)).toBe(true)
    const s = JSON.parse(readFileSync(p, 'utf-8')) as Record<string, unknown>
    expect(expectOnlyMarkedBlock(s, 'main upgraded')).toEqual({ marked: 1, other: 1 })
    expect(ensureMainScopeBashEgressParser(true, p)).toBe(false)
    expect(existsSync(p)).toBe(true)
  })

  it('main --settings file: the sender-role gate entry says "block"', () => {
    expect(mainSenderRoleGateEntry('e30').hooks).toEqual([expect.objectContaining({ type: 'command', timeout: 10, onFailure: 'block' })])
  })

  it('extras: a fail-closed entry is written with "block", a plain one without', () => {
    const fc = `${EXTRA_HOOK_MARK} ${pythonHookCommand(join(ROOT, 'local-hooks', 'gate.py'), [], 10, { noBytecode: true })}`
    const plain = `${EXTRA_HOOK_MARK} python3 -B "${join(ROOT, 'local-hooks', 'log.py')}"`
    const s: Record<string, unknown> = {}
    expect(applyExtraHookEntries(s, [
      { event: 'PreToolUse', matcher: 'Bash', command: fc, timeout: 10, scope: 'subagents' },
      { event: 'Stop', command: plain, timeout: 10, scope: 'subagents' },
    ])).toBe(true)
    expect(s.hooks).toEqual({
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: fc, timeout: 10, onFailure: 'block' }] }],
      Stop: [{ hooks: [{ type: 'command', command: plain, timeout: 10 }] }],
    })
  })
})

describe('(f) the mark passes in the settings writers', () => {
  // The repo's own default profile, read only (ROOT has no templates/profiles/).
  const profile = () => JSON.parse(readFileSync(join(REPO, 'templates', 'profiles', 'default.json'), 'utf-8')) as ProfileTemplate
  const noExtras = join(ROOT, 'no-such-extra-hooks.json')

  it('writeAgentSettingsFromProfile: the template\'s gates and an unknown old gate, written without onFailure, come out with "block"', () => {
    rmSync(join(ROOT, 'agents'), { recursive: true, force: true })
    const NAME = 'onfailure-profile'
    // An agent written before the change: the template hooks without onFailure (no inject* rewrites those), plus a
    // marked gate no injector knows (a stale "continue" on it), plus an owner's fail-open hook.
    const old = resolvedTemplate()
    for (const h of handlers(old)) delete h.onFailure
    const tplMarked = handlers(old).filter(marked).map((h) => String(h.command))
    expect(tplMarked.length).toBe(5) // positive control: the template carries marked gates the injectors do not write
    const foreignGate = hookCommand(join(ROOT, 'scripts', 'hooks', 'npm-symlink-gate.mjs'))
    expect(foreignGate).toContain(FAIL_CLOSED_MARK)
    const pre = (old.hooks as Record<string, Group[]>).PreToolUse
    pre.push({ matcher: 'Glob', hooks: [{ type: 'command', command: foreignGate, timeout: 10, onFailure: 'continue' }] })
    pre.push({ matcher: 'Read', hooks: [{ ...FAIL_OPEN_EXIT0 }] })
    mkdirSync(join(ROOT, 'agents', NAME, '.claude'), { recursive: true })
    writeFileSync(agentSettingsPath(NAME), JSON.stringify(old, null, 2))

    writeAgentSettingsFromProfile(NAME, profile(), noExtras)
    const s = JSON.parse(readFileSync(agentSettingsPath(NAME), 'utf-8')) as Record<string, unknown>
    expectOnlyMarkedBlock(s, 'profile')
    for (const cmd of [...tplMarked, foreignGate]) {
      const found = handlers(s).filter((h) => h.command === cmd)
      expect(found.length, cmd.slice(0, 80)).toBe(1)
      expect(found[0].onFailure, cmd.slice(0, 80)).toBe('block')
    }
    expect(handlers(s).filter((h) => h.command === FAIL_OPEN_EXIT0.command)).toEqual([FAIL_OPEN_EXIT0])
  })

  it('ensureMainScopeExtraHookEntries: with no extras to change, an old fail-closed entry in the file still catches up', () => {
    const p = join(ROOT, 'main-scope-extras', 'settings.local.json')
    rmSync(join(ROOT, 'main-scope-extras'), { recursive: true, force: true })
    // The --main-scope parser entry as an earlier version wrote it (no onFailure), next to the owner's fail-open hook.
    expect(ensureMainScopeBashEgressParser(true, p)).toBe(true)
    const old = JSON.parse(readFileSync(p, 'utf-8')) as Record<string, unknown>
    for (const h of handlers(old)) delete h.onFailure
    ;(old.hooks as Record<string, Group[]>).PreToolUse.unshift({ matcher: 'Read', hooks: [{ ...FAIL_OPEN_EXIT0 }] })
    writeFileSync(p, JSON.stringify(old, null, 2))
    // positive control: the file has a marked handler without the field, and the extras pass alone would not write
    expect(handlers(old).filter((h) => marked(h) && !('onFailure' in h)).length).toBe(1)
    expect(applyExtraHookEntries(JSON.parse(JSON.stringify(old)), [])).toBe(false)

    expect(ensureMainScopeExtraHookEntries(noExtras, p)).toBe(true)
    const s = JSON.parse(readFileSync(p, 'utf-8')) as Record<string, unknown>
    expect(expectOnlyMarkedBlock(s, 'main extras')).toEqual({ marked: 1, other: 1 })
    expect(ensureMainScopeExtraHookEntries(noExtras, p)).toBe(false)
  })
})
