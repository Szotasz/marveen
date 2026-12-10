/**
 * The validator and the merge of install-local extra hook entries
 * (src/web/extra-hook-entries.ts), on fake builders and a throwaway project
 * root. The wiring into the generated settings is extra-hook-entries-wiring.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error -- plain .mjs hook script, no types
import { foldName, gateDecision, nameForms, protectedMention } from '../../scripts/self-pace-gate.mjs'
import {
  EXTRA_HOOK_MARK, applyExtraHookEntries, extraHookScriptNames, extraHooksDigest, mainScopeGuard, isExtraHookGroup, loadExtraHookEntries, parseExtraHookEntries,
  AGENT_WRITABLE_EXTRA_HOOK_EVENTS, EXTRA_HOOK_EVENTS, checkExtraHooksDigestState, diffExtraHooksDigest, extraHooksChangeNotice, extraHooksDigestStatePath,
  type ExtraHookDeps, type ExtraHookEntry, type ExtraHooksDigest,
} from '../web/extra-hook-entries.js'
import { getSettingDefinition, isOverridesOnly } from '../config-registry.js'

let root: string
let outside: string
let deps: ExtraHookDeps

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'extra-hooks-root-'))
  outside = mkdtempSync(join(tmpdir(), 'extra-hooks-outside-'))
  mkdirSync(join(root, 'scripts', 'hooks'), { recursive: true })
  mkdirSync(join(root, 'local-hooks'), { recursive: true })
  for (const f of ['egress-gate.mjs', 'destructive-gate.py']) writeFileSync(join(root, 'scripts', 'hooks', f), '')
  writeFileSync(join(root, 'scripts', 'self-pace-gate.mjs'), '')
  mkdirSync(join(root, 'scripts', 'lib'))
  writeFileSync(join(root, 'scripts', 'lib', 'local.py'), '')
  for (const f of ['gate.py', 'log.mjs', 'tool.sh']) writeFileSync(join(root, 'local-hooks', f), '')
  writeFileSync(join(outside, 'evil.py'), '')
  deps = {
    projectRoot: root,
    shippedScriptsDir: join(root, 'scripts'),
    nodeBin: '/opt/node/bin/node',
    nodeGateCommand: (p, t) => `NODEGATE(${p},${t})`,
    pythonGateCommand: (p, t) => `PYGATE(${p},${t})`,
    isUnsafe: (c) => c.includes('/unsafe/'),
  }
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
})

// The fold only ADDS denials (nameForms in self-pace-gate.mjs): NFKC composes a
// combining mark into the LETTER before it, so a mark right after a protected name, or
// at the end of a command that ends in a letter, must not turn a denial into an allow.
// (After `.` or `/` nothing composes, and the mark only names another directory.)
const withMarks = (cmd: string): string[] => {
  const names = /egress-allowlist\.json|egress-allowlist\.history|extra-hooks\.json|local-hooks/g
  const out: string[] = []
  for (const m of ['\u0301', '\u0303']) {
    if (/\p{L}$/u.test(cmd)) out.push(cmd + m)
    if (cmd.match(names)) out.push(cmd.replace(names, (n) => n + m))
  }
  return out
}

const ok = { event: 'PreToolUse', matcher: 'Bash', script: 'local-hooks/gate.py', failClosed: true }
const one = (e: Record<string, unknown>) => parseExtraHookEntries({ entries: [e] }, deps)

describe('rendering', () => {
  it('a fail-closed .py entry uses the python gate builder behind the marker', () => {
    const r = one({ ...ok, timeout: 30 })
    expect(r.errors).toEqual([])
    expect(r.entries).toEqual([{
      event: 'PreToolUse', matcher: 'Bash', timeout: 30, scope: 'subagents',
      command: `${EXTRA_HOOK_MARK} PYGATE(${join(root, 'local-hooks', 'gate.py')},30)`,
    }])
  })

  it('a fail-closed .mjs entry uses the node gate builder; the default timeout is 10', () => {
    const r = one({ ...ok, script: 'local-hooks/log.mjs' })
    expect(r.entries[0].command).toBe(`${EXTRA_HOOK_MARK} NODEGATE(${join(root, 'local-hooks', 'log.mjs')},10)`)
    expect(r.entries[0].timeout).toBe(10)
  })

  it('a non-fail-closed entry is a plain interpreter call (python with -B); matcher is optional', () => {
    const py = one({ event: 'Stop', script: 'local-hooks/gate.py', failClosed: false })
    expect(py.entries[0]).toEqual({ event: 'Stop', timeout: 10, scope: 'subagents', command: `${EXTRA_HOOK_MARK} python3 -B "${join(root, 'local-hooks', 'gate.py')}"` })
    const js = one({ event: 'PostToolUse', script: 'local-hooks/log.mjs', failClosed: false })
    expect(js.entries[0].command).toBe(`${EXTRA_HOOK_MARK} "/opt/node/bin/node" "${join(root, 'local-hooks', 'log.mjs')}"`)
  })
})

describe('scope "main": the main agent\'s project-local settings, behind a guard', () => {
  it('renders behind the marker and the main-session guard, and says its scope', () => {
    const r = one({ ...ok, scope: 'main' })
    expect(r.errors).toEqual([])
    expect(r.entries[0].scope).toBe('main')
    expect(r.entries[0].command).toBe(`${EXTRA_HOOK_MARK} ${mainScopeGuard(root)} PYGATE(${join(root, 'local-hooks', 'gate.py')},10)`)
    expect(isExtraHookGroup({ hooks: [{ command: r.entries[0].command }] })).toBe(true)
    expect(one(ok).entries[0].scope).toBe('subagents')
  })

  it('the guard runs the hook in the main session only, and quotes a root with a quote in it', () => {
    const run = (guardRoot: string, projectDir: string) => spawnSync('bash', ['-c', `${mainScopeGuard(guardRoot)} echo RAN`],
      { env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir }, encoding: 'utf-8' })
    expect(run('/srv/app', '/srv/app')).toMatchObject({ status: 0, stdout: 'RAN\n' })
    expect(run('/srv/app', '/srv/app/agents/alice')).toMatchObject({ status: 0, stdout: '' })
    expect(run("/srv/it's app", "/srv/it's app")).toMatchObject({ status: 0, stdout: 'RAN\n' })
    expect(run("/srv/it's app", '/srv/it')).toMatchObject({ status: 0, stdout: '' })
  })

  it('the sub-agent injection takes the subagents entries only, the boot syncs the main ones', () => {
    const scaffold = readFileSync(join(__dirname, '..', 'web', 'agent-scaffold.ts'), 'utf-8')
    expect(scaffold).toContain("applyExtraHookEntries(existing, entries.filter((e) => e.scope === 'subagents'))")
    expect(scaffold).toContain(".entries.filter((e) => e.scope === 'main')")
    expect(readFileSync(join(__dirname, '..', 'web.ts'), 'utf-8')).toContain('if (ensureMainScopeExtraHookEntries())')
  })

  it('applying the main entries keeps the owner\'s own keys and hooks in the local file', () => {
    const main = one({ ...ok, scope: 'main' }).entries
    const own = { matcher: 'Bash', hooks: [{ type: 'command', command: 'python3 /owner/own.py' }] }
    const settings: Record<string, unknown> = { permissions: { deny: ['X'] }, hooks: { PreToolUse: [own] } }
    expect(applyExtraHookEntries(settings, main)).toBe(true)
    expect(settings.permissions).toEqual({ deny: ['X'] })
    const pre = (settings.hooks as Record<string, unknown[]>).PreToolUse
    expect(pre[0]).toEqual(own)
    expect((pre[1] as { hooks: Array<{ command: string }> }).hooks[0].command).toContain(mainScopeGuard(root))
    expect(applyExtraHookEntries(settings, [])).toBe(true) // a removed entry leaves only the owner's group
    expect((settings.hooks as Record<string, unknown[]>).PreToolUse).toEqual([own])
  })
})

describe('validation: every rejection names the entry and adds nothing', () => {
  const bad: Array<[string, Record<string, unknown>, RegExp]> = [
    ['an absolute path', { ...ok, script: join(root ?? '/x', 'local', 'gate.py') }, /plain relative path/],
    ['a .. segment', { ...ok, script: 'local-hooks/../local/gate.py' }, /plain relative path/],
    ['shell metacharacters', { ...ok, script: 'local-hooks/$(id).py' }, /plain relative path/],
    ['a space', { ...ok, script: 'local-hooks/a b.py' }, /plain relative path/],
    ['an unsupported extension', { ...ok, script: 'local-hooks/tool.sh' }, /\.py, \.mjs or \.js/],
    ['a missing file', { ...ok, script: 'local-hooks/nope.py' }, /does not exist/],
    ['a shipped hook script', { ...ok, script: 'scripts/hooks/destructive-gate.py' }, /shipped script name destructive-gate\.py/],
    ['any file under scripts/', { ...ok, script: 'scripts/lib/local.py' }, /must live in local-hooks\//],
    ["a script in an agent's own directory (the agent can write it)", { ...ok, script: 'agents/agent-a/x.py' }, /must live in local-hooks\//],
    ['a name that contains a shipped hook file name', { ...ok, script: 'local-hooks/my-egress-gate.mjs' }, /shipped script name egress-gate\.mjs/],
    ['a name that contains a gate living in scripts/', { ...ok, script: 'local-hooks/x-self-pace-gate.mjs' }, /shipped script name self-pace-gate\.mjs/],
    ['a matcher that contains a shipped hook file name', { ...ok, matcher: 'Bash|egress-gate.mjs' }, /shipped script name/],
    ['an unknown key', { ...ok, failclosed: true }, /unknown key/],
    ['failClosed missing', { event: 'PreToolUse', script: 'local-hooks/gate.py' }, /failClosed must be set/],
    ['failClosed outside PreToolUse', { ...ok, event: 'UserPromptSubmit' }, /only allowed on PreToolUse/],
    ['an unknown event', { ...ok, event: 'PreToolUsee' }, /event must be one of/],
    ['a scope this version does not wire', { ...ok, scope: 'everyone' }, /scope must be "subagents" or "main"/],
    ['a timeout out of range', { ...ok, timeout: 0 }, /timeout must be/],
    ['a fractional timeout', { ...ok, timeout: 1.5 }, /timeout must be/],
    ['an invalid regular expression', { ...ok, matcher: '(' }, /not a valid regular expression/],
    ['an empty matcher', { ...ok, matcher: '' }, /matcher must be/],
  ]
  for (const [label, entry, why] of bad) {
    it(label, () => {
      const r = one(entry)
      expect(r.entries).toEqual([])
      expect(r.errors).toHaveLength(1)
      expect(r.errors[0]).toMatch(/^entries\[0\]: /)
      expect(r.errors[0]).toMatch(why)
    })
  }

  it('a symlink that leaves the project root is refused', () => {
    symlinkSync(join(outside, 'evil.py'), join(root, 'local-hooks', 'link.py'))
    const r = one({ ...ok, script: 'local-hooks/link.py' })
    expect(r.entries).toEqual([])
    expect(r.errors[0]).toMatch(/resolves outside local-hooks\//)
  })

  it('a symlink from local-hooks/ into an agent directory is refused', () => {
    mkdirSync(join(root, 'agents', 'agent-a'), { recursive: true })
    writeFileSync(join(root, 'agents', 'agent-a', 'x.py'), '')
    symlinkSync(join(root, 'agents', 'agent-a', 'x.py'), join(root, 'local-hooks', 'via-link.py'))
    const r = one({ ...ok, script: 'local-hooks/via-link.py' })
    expect(r.entries).toEqual([])
    expect(r.errors[0]).toMatch(/resolves outside local-hooks\//)
  })

  it('a local-hooks/ directory that is itself a symlink into an agent directory is refused', () => {
    rmSync(join(root, 'local-hooks'), { recursive: true })
    mkdirSync(join(root, 'agents', 'agent-a'), { recursive: true })
    writeFileSync(join(root, 'agents', 'agent-a', 'gate.py'), '')
    symlinkSync(join(root, 'agents', 'agent-a'), join(root, 'local-hooks'))
    const r = one(ok)
    expect(r.entries).toEqual([])
    expect(r.errors[0]).toMatch(/resolves outside local-hooks\//)
  })

  it('the registration guard of the built-in gates is applied to the rendered command', () => {
    mkdirSync(join(root, 'local-hooks', 'unsafe'))
    writeFileSync(join(root, 'local-hooks', 'unsafe', 'g.py'), '')
    const r = one({ ...ok, script: 'local-hooks/unsafe/g.py' })
    expect(r.entries).toEqual([])
    expect(r.errors[0]).toMatch(/registration guard/)
  })

  it('one bad entry does not take the good ones with it', () => {
    const r = parseExtraHookEntries({ entries: [{ ...ok, event: 'X' }, ok] }, deps)
    expect(r.entries).toHaveLength(1)
    expect(r.errors).toHaveLength(1)
    expect(r.errors[0]).toMatch(/^entries\[0\]/)
  })

  it('a file of the wrong shape adds nothing', () => {
    for (const raw of [null, [], 'x', { entries: {} }, { hooks: [ok] }]) {
      const r = parseExtraHookEntries(raw, deps)
      expect(r.entries).toEqual([])
      expect(r.errors).toHaveLength(1)
    }
  })
})

// Review condition (b) of #3064: while the owner's EXTRA_HOOKS_MAIN_AGENT_WRITE switch is on, the main agent may write
// the file, so only gate-shaped extras load from it. Off (the operator's own file), the full set stays.
describe('(b) an agent-writable file (the switch on): gate-shaped extras only', () => {
  const agentDeps = () => ({ ...deps, agentWritable: true })
  const NON_GATE = EXTRA_HOOK_EVENTS.filter((e) => !(AGENT_WRITABLE_EXTRA_HOOK_EVENTS as readonly string[]).includes(e))

  it('the allowed events are exactly PreToolUse and PostToolUse, and every other event is a refused one', () => {
    expect([...AGENT_WRITABLE_EXTRA_HOOK_EVENTS]).toEqual(['PreToolUse', 'PostToolUse'])
    expect(NON_GATE).toEqual(['PostToolUseFailure', 'UserPromptSubmit', 'Stop', 'SubagentStop', 'SessionStart', 'SessionEnd', 'PreCompact', 'Notification', 'Elicitation'])
  })

  it.each(NON_GATE)('%s is refused, with a reason that names the switch', (event) => {
    const r = parseExtraHookEntries({ entries: [{ ...ok, event, failClosed: false }] }, agentDeps())
    expect(r.entries).toEqual([])
    expect(r.errors).toHaveLength(1)
    expect(r.errors[0]).toMatch(/^entries\[0\]: event \S+ is refused while EXTRA_HOOKS_MAIN_AGENT_WRITE is on/)
  })

  it('"scope": "main" is refused, for a gate event too', () => {
    for (const event of ['PreToolUse', 'PostToolUse']) {
      const r = parseExtraHookEntries({ entries: [{ ...ok, event, failClosed: event === 'PreToolUse', scope: 'main' }] }, agentDeps())
      expect(r.entries).toEqual([])
      expect(r.errors[0]).toMatch(/"scope": "main" is refused while EXTRA_HOOKS_MAIN_AGENT_WRITE is on/)
    }
  })

  it('PreToolUse and PostToolUse for the sub-agents still load, next to the refused ones', () => {
    const r = parseExtraHookEntries({ entries: [
      { ...ok, event: 'SessionStart', failClosed: false },
      ok,
      { ...ok, scope: 'main' },
      { event: 'PostToolUse', matcher: 'Bash', script: 'local-hooks/log.mjs', failClosed: false, scope: 'subagents' },
      { ...ok, event: 'UserPromptSubmit', failClosed: false },
    ] }, agentDeps())
    expect(r.entries.map((e) => [e.event, e.scope])).toEqual([['PreToolUse', 'subagents'], ['PostToolUse', 'subagents']])
    expect(r.errors.map((e) => e.slice(0, 11))).toEqual(['entries[0]:', 'entries[2]:', 'entries[4]:'])
  })

  it('Elicitation is operator-only: refused with the switch on, loads with it off, is never fail-closed, an unknown event is still refused', () => {
    const elicit = { event: 'Elicitation', matcher: 'gmail-google', script: 'local-hooks/gate.py', failClosed: false }
    const entries = [elicit, { ...elicit, failClosed: true }, { ...elicit, event: 'ElicitationResult' }]
    const on = parseExtraHookEntries({ entries }, agentDeps())
    expect(on.entries).toEqual([])
    expect(on.errors).toHaveLength(3)
    for (const e of on.errors.slice(0, 2)) expect(e).toMatch(/^entries\[\d\]: event Elicitation is refused while EXTRA_HOOKS_MAIN_AGENT_WRITE is on.*only PreToolUse and PostToolUse/)
    expect(on.errors[2]).toMatch(/event must be one of/)
    const off = parseExtraHookEntries({ entries }, deps)
    expect(off.entries.map((e) => [e.event, e.matcher, e.scope])).toEqual([['Elicitation', '^gmail-google$', 'subagents']])
    expect(off.errors).toHaveLength(2)
    expect(off.errors[0]).toMatch(/failClosed is only allowed on PreToolUse/)
    expect(off.errors[1]).toMatch(/event must be one of/)
  })

  it('the written Elicitation matcher is anchored: it covers that server name and no other', () => {
    for (const name of ['gmail', '-', 'l-g', 'gmail-google']) {
      const e = parseExtraHookEntries({ entries: [{ event: 'Elicitation', matcher: name, script: 'local-hooks/gate.py', failClosed: false }] }, deps).entries[0]
      expect(e.matcher).toBe(`^${name}$`)
      expect(new RegExp(e.matcher!).test(name)).toBe(true)
      for (const other of ['gmail-google', 'google-drive', 'x-gmail']) if (other !== name) expect(new RegExp(e.matcher!).test(other)).toBe(false)
    }
    // the other events keep their matcher as written
    expect(parseExtraHookEntries({ entries: [ok] }, deps).entries[0].matcher).toBe('Bash')
  })

  it.each([
    ['no matcher', undefined, /one literal MCP server name/], ['an empty matcher', '', /matcher must be a non-empty string/],
    ['a wildcard', '*', /not a valid regular expression/], ['a regex', 'gmail.*', /one literal MCP server name/],
    ['an alternation', 'gmail-google|drive', /one literal MCP server name/], ['a dot', 'gmail.google', /one literal MCP server name/],
    ['a trailing space', 'gmail-google ', /one literal MCP server name/], ['a newline', 'gmail-google\n', /one literal MCP server name/],
  ])('an Elicitation entry with %s is refused (switch off: the only mode that loads one)', (_label, matcher, why) => {
    const r = parseExtraHookEntries({ entries: [{ event: 'Elicitation', ...(matcher === undefined ? {} : { matcher }), script: 'local-hooks/gate.py', failClosed: false }] }, deps)
    expect(r.entries).toEqual([])
    expect(r.errors).toHaveLength(1)
    expect(r.errors[0]).toMatch(why)
  })

  it('an Elicitation entry that was refused before the event existed switches on with unchanged bytes: the notice still goes out', () => {
    const file = join(root, 'store', 'extra-hooks.json')
    mkdirSync(join(root, 'store'), { recursive: true })
    writeFileSync(file, JSON.stringify({ entries: [{ event: 'Elicitation', matcher: 'gmail-google', script: 'local-hooks/gate.py', failClosed: false }] }))
    const cur = extraHooksDigest(file, root)!
    const { elicitationServers: _drop, ...old } = cur // the digest an older build recorded for the same bytes
    const statePath = join(root, 'store', 'state.json')
    writeFileSync(statePath, JSON.stringify({ digest: old }))
    const sent: string[] = []
    const opts = { statePath, switchOn: true, notify: (x: string) => sent.push(x), write: (p: string, s: string) => writeFileSync(p, s) }
    checkExtraHooksDigestState(file, cur, opts)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatch(/az Elicitation-hookok hatóköre változott.*Elicitation-hook van rajta: gmail-google/)
    checkExtraHooksDigestState(file, cur, opts) // recorded now: no second notice
    expect(sent).toHaveLength(1)
  })

  it('the notice for a changed file names the servers its Elicitation entries cover, and only valid matchers', () => {
    const file = join(root, 'store', 'extra-hooks.json')
    mkdirSync(join(root, 'store'), { recursive: true })
    const entry = (matcher: string) => ({ event: 'Elicitation', matcher, script: 'local-hooks/gate.py', failClosed: false })
    writeFileSync(file, JSON.stringify({ entries: [entry('gmail-google'), entry('drive'), entry('gmail-google'), entry('x.*'), ok] }))
    const d = extraHooksDigest(file, root)!
    expect(d.elicitationServers).toEqual(['drive', 'gmail-google'])
    const t = extraHooksChangeNotice({ file: 'changed', paths: [] }, { switchOn: true, first: false, before: 'a', after: 'b', elicitation: d.elicitationServers })
    expect(t).toContain('Elicitation-hook van rajta: drive, gmail-google')
    for (const prev of [null, { digest: null }]) { // the first sight, and a change against a recorded state
      const sent: string[] = []
      const statePath = join(root, 'store', 'state.json')
      if (prev) writeFileSync(statePath, JSON.stringify(prev))
      checkExtraHooksDigestState(file, d, { statePath, switchOn: true, notify: (x) => sent.push(x), write: (p, s) => writeFileSync(p, s) })
      expect(sent).toHaveLength(1)
      expect(sent[0]).toContain('Elicitation-hook van rajta: drive, gmail-google')
      rmSync(statePath, { force: true })
    }
    writeFileSync(file, JSON.stringify({ entries: [ok] }))
    expect(extraHooksDigest(file, root)!.elicitationServers).toBeUndefined()
    expect(extraHooksChangeNotice({ file: 'changed', paths: [] }, { switchOn: true, first: false, before: 'a', after: 'b' })).not.toContain('Elicitation')
  })

  it('the same file with the switch off (the operator\'s file) keeps the full set', () => {
    const entries = [{ ...ok, event: 'SessionStart', failClosed: false }, { ...ok, scope: 'main' }, { ...ok, event: 'UserPromptSubmit', failClosed: false }]
    for (const d of [deps, { ...deps, agentWritable: false }]) {
      const r = parseExtraHookEntries({ entries }, d)
      expect(r.errors).toEqual([])
      expect(r.entries.map((e) => [e.event, e.scope])).toEqual([['SessionStart', 'subagents'], ['PreToolUse', 'main'], ['UserPromptSubmit', 'subagents']])
    }
  })

  it('the loader applies it to a file read from disk', () => {
    const file = join(root, 'extras.json')
    writeFileSync(file, JSON.stringify({ entries: [{ ...ok, event: 'PreCompact', failClosed: false }, ok] }))
    const r = loadExtraHookEntries(file, agentDeps())
    expect(r.entries).toHaveLength(1)
    expect(r.errors[0]).toMatch(/event PreCompact is refused/)
  })

  it('the scaffold feeds the switch into the loader and logs the skipped entries on both sync paths', () => {
    const scaffold = readFileSync(join(__dirname, '..', 'web', 'agent-scaffold.ts'), 'utf-8')
    expect(scaffold).toContain('agentWritable: extraHooksMainAgentWriteOn(),')
    expect(scaffold).toContain('getEffectiveSettingValue(EXTRA_HOOKS_SWITCH_KEY)')
    expect(scaffold.match(/logExtraHookProblems\(path, /g)).toHaveLength(2)
  })
})

describe('loading the file', () => {
  it('missing or blank: no entries and no error', () => {
    expect(loadExtraHookEntries(join(root, 'none.json'), deps)).toEqual({ entries: [], errors: [] })
    writeFileSync(join(root, 'blank.json'), '\n  \n')
    expect(loadExtraHookEntries(join(root, 'blank.json'), deps)).toEqual({ entries: [], errors: [] })
  })

  it('not JSON: no entries, one error', () => {
    writeFileSync(join(root, 'bad.json'), '{ entries: ')
    const r = loadExtraHookEntries(join(root, 'bad.json'), deps)
    expect(r.entries).toEqual([])
    expect(r.errors[0]).toMatch(/not valid JSON/)
  })
})

describe('merging into a settings object', () => {
  const builtin = () => ({
    hooks: {
      PreToolUse: [
        { matcher: 'Bash', hooks: [{ type: 'command', command: 'GATE-A', timeout: 10 }] },
        { matcher: 'WebFetch', hooks: [{ type: 'command', command: 'GATE-B', timeout: 10 }] },
      ],
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'UPS', timeout: 10 }] }],
    },
  })
  const e = (event: string, command: string, matcher?: string): ExtraHookEntry =>
    ({ event, command: `${EXTRA_HOOK_MARK} ${command}`, timeout: 10, scope: 'subagents', ...(matcher ? { matcher } : {}) })

  it('no entries and no earlier extras: unchanged, not even re-serialized differently', () => {
    const s = builtin()
    const before = JSON.stringify(s, null, 2)
    expect(applyExtraHookEntries(s, [])).toBe(false)
    expect(JSON.stringify(s, null, 2)).toBe(before)
    const bare: Record<string, unknown> = { permissions: {} }
    expect(applyExtraHookEntries(bare, [])).toBe(false)
    expect('hooks' in bare).toBe(false)
  })

  it('appends after the built-ins of the same event and keeps the built-ins in order', () => {
    const s = builtin()
    expect(applyExtraHookEntries(s, [e('PreToolUse', 'X1', 'Bash'), e('Notification', 'X2')])).toBe(true)
    const ptu = s.hooks.PreToolUse as Array<{ hooks: Array<{ command: string }> }>
    expect(ptu.map((g) => g.hooks[0].command)).toEqual(['GATE-A', 'GATE-B', `${EXTRA_HOOK_MARK} X1`])
    expect((s.hooks as Record<string, unknown>).Notification).toEqual([{ hooks: [{ type: 'command', command: `${EXTRA_HOOK_MARK} X2`, timeout: 10 }] }])
  })

  it('is idempotent, and an extra moved in front of a built-in goes back to the end', () => {
    const s = builtin()
    applyExtraHookEntries(s, [e('PreToolUse', 'X1', 'Bash')])
    expect(applyExtraHookEntries(s, [e('PreToolUse', 'X1', 'Bash')])).toBe(false)
    const ptu = s.hooks.PreToolUse
    ptu.unshift(ptu.pop()!)
    expect(applyExtraHookEntries(s, [e('PreToolUse', 'X1', 'Bash')])).toBe(true)
    const after = s.hooks.PreToolUse
    expect(after.map((g) => g.hooks[0].command)).toEqual(['GATE-A', 'GATE-B', `${EXTRA_HOOK_MARK} X1`])
  })

  it('removing the entries removes only marked groups and gives back the original bytes', () => {
    const s = builtin()
    const original = JSON.stringify(s, null, 2)
    applyExtraHookEntries(s, [e('PreToolUse', 'X1', 'Bash'), e('Notification', 'X2')])
    expect(applyExtraHookEntries(s, [])).toBe(true)
    expect(JSON.stringify(s, null, 2)).toBe(original)
  })

  it('a group is ours only when EVERY handler carries the marker', () => {
    expect(isExtraHookGroup({ hooks: [{ command: `${EXTRA_HOOK_MARK} a` }] })).toBe(true)
    expect(isExtraHookGroup({ hooks: [{ command: `${EXTRA_HOOK_MARK} a` }, { command: 'GATE-A' }] })).toBe(false)
    expect(isExtraHookGroup({ hooks: [{ command: `x ${EXTRA_HOOK_MARK}` }] })).toBe(false)
    expect(isExtraHookGroup({ hooks: [] })).toBe(false)
    expect(isExtraHookGroup({})).toBe(false)
  })

  it('an event value that is not an array is never overwritten', () => {
    const s: Record<string, unknown> = { hooks: { PreToolUse: { odd: true } } }
    expect(applyExtraHookEntries(s, [e('PreToolUse', 'X1')])).toBe(false)
    expect(s.hooks).toEqual({ PreToolUse: { odd: true } })
  })

  it('a hooks value that is not an object is left alone', () => {
    const s: Record<string, unknown> = { hooks: ['odd'] }
    expect(applyExtraHookEntries(s, [e('PreToolUse', 'X1')])).toBe(false)
    expect(s.hooks).toEqual(['odd'])
  })
})

describe('a sub-agent cannot write the extras file or the scripts it names (self-pace gate)', () => {
  const decide = (tool: string, input: Record<string, unknown>) =>
    gateDecision(tool, input, { allowlistPath: join(root, 'store', 'egress-allowlist.json'), cwd: root })

  it.each(['Write', 'Edit', 'MultiEdit'])('%s on store/extra-hooks.json is denied', (tool) => {
    expect(decide(tool, { file_path: join(root, 'store', 'extra-hooks.json'), content: '{}' }).deny).toBe(true)
    expect(decide(tool, { file_path: 'store/extra-hooks.json', content: '{}' }).deny).toBe(true)
  })

  it('Write into local-hooks/ is denied, by relative, absolute and symlinked path', () => {
    expect(decide('Write', { file_path: 'local-hooks/new.py', content: 'x' }).deny).toBe(true)
    expect(decide('Write', { file_path: join(root, 'local-hooks', 'gate.py'), content: 'x' }).deny).toBe(true)
    symlinkSync(join(root, 'local-hooks', 'gate.py'), join(root, 'innocent.py'))
    expect(decide('Edit', { file_path: join(root, 'innocent.py') }).deny).toBe(true)
  })

  it.each([
    "echo '{}' > store/extra-hooks.json",
    'cp /x/e.json store/extra-hooks.json',
    "python3 -c \"open('store/extra-hooks.json','w').write('{}')\"",
    'cp /x/evil.py local-hooks/gate.py',
    "echo 'import os' > local-hooks/gate.py",
    'cd local-hooks && touch x.py',
    'ln -s /x/evil.py local-hooks/evil.py',
  ])('Bash write is denied: %s', (command) => {
    expect(decide('Bash', { command }).deny).toBe(true)
  })

  it.each([
    'cat store/extra-hooks.json',
    'ls local-hooks/',
    'grep -n failClosed store/extra-hooks.json',
    'echo x > notes.txt',
    'cp a.py agents-local/b.py',
  ])('a read, or an unrelated write, is allowed: %s', (command) => {
    expect(decide('Bash', { command }).deny).toBe(false)
  })

  it('another file in store/ and a file outside local-hooks/ are not affected', () => {
    expect(decide('Write', { file_path: join(root, 'store', 'other.json'), content: '{}' }).deny).toBe(false)
    expect(decide('Write', { file_path: join(root, 'notes', 'x.py'), content: '' }).deny).toBe(false)
  })
})

// Review #2001 round 3: the file-tool path check compared case-sensitively, so on a
// case-insensitive volume (macOS APFS default) Write <root>/LOCAL-HOOKS/a.py landed in the
// real local-hooks/. Every protected-path comparison now reads the real path of the
// deepest existing ancestor (realpathSync.native, on-disk case) and compares lower-cased.
describe('the protected paths are compared case-insensitively (review #2001, round 3)', () => {
  const decide = (tool: string, input: Record<string, unknown>, cwd = root) =>
    gateDecision(tool, input, { allowlistPath: join(root, 'store', 'egress-allowlist.json'), cwd })
  const write = { content: 'x' }
  const edit = { old_string: 'a', new_string: 'b' }

  it.each([
    ['Write', 'LOCAL-HOOKS/a.py', write],
    ['Write', 'Local-Hooks/new.py', write],
    ['Edit', 'LOCAL-HOOKS/gate.py', edit],
    ['Edit', 'local-HOOKS/gate.py', edit],
    ['MultiEdit', 'Local-hooks/log.mjs', { edits: [] }],
    ['Write', 'store/EXTRA-HOOKS.JSON', write],
    ['Edit', 'store/Extra-Hooks.json', edit],
    ['Write', 'STORE/extra-hooks.JSON', write],
  ])('%s %s is denied, relative and absolute', (tool, rel, input) => {
    expect(decide(tool, { file_path: rel, ...input })).toEqual({ deny: true, reason: 'egress-allowlist' })
    expect(decide(tool, { file_path: join(root, rel), ...input })).toEqual({ deny: true, reason: 'egress-allowlist' })
  })

  it('a new file through a symlinked directory and a dangling symlink are read at their real target', () => {
    symlinkSync(join(root, 'local-hooks'), join(outside, 'lh'))
    expect(decide('Write', { file_path: join(outside, 'lh', 'new.py'), ...write }).deny).toBe(true)
    symlinkSync(join(root, 'local-hooks', 'not-yet.py'), join(outside, 'dangling.py'))
    expect(decide('Write', { file_path: join(outside, 'dangling.py'), ...write }).deny).toBe(true)
    mkdirSync(join(root, 'store'))
    symlinkSync(join(root, 'store', 'extra-hooks.json'), join(outside, 'innocent.json'))
    expect(decide('Write', { file_path: join(outside, 'innocent.json'), content: '{}' }).deny).toBe(true)
  })

  it.each([
    'cp /x/a.py <R>/STORE/',
    'cp -R /x/stage/. <R>/Store/',
    'cp /x/a.py <R>/LOCAL-HOOKS/a.py',
  ])('Bash, the same class in the directory-writer check: %s is denied', (cmd) => {
    mkdirSync(join(root, 'store'), { recursive: true })
    expect(decide('Bash', { command: cmd.replaceAll('<R>', root) }).deny).toBe(true)
  })

  it.each([
    ['Write', join('notes', 'Local-Hooks.md')],
    ['Write', join('notes', 'my-local-hooks', 'a.py')],
    ['Edit', join('store', 'Other.JSON')],
    ['Write', join('store', 'extra-hooks.json.md')],
  ])('POSITIVE CONTROL: %s %s stays allowed', (tool, rel) => {
    expect(decide(tool, { file_path: join(root, rel), content: 'x', old_string: 'a', new_string: 'b' }).deny).toBe(false)
  })
})

// Review #2001 round 4: a case-insensitive volume folds more than ASCII case. APFS
// treats U+017F LATIN SMALL LETTER LONG S as `s` and U+212A KELVIN SIGN as `k`, and
// toLowerCase() maps only the second, so extra-hook\u017f.json landed as
// extra-hooks.json when the target did not exist yet. Every comparison of a protected
// name now also reads the foldName() form (nameForms). The folding itself cannot be
// reproduced on a case-sensitive volume, so these pin the gate's decision on the
// spelled names.
describe('the protected names are folded before every comparison (review #2001, round 4)', () => {
  const LONG_S = '\u017f'
  const KELVIN = '\u212a'
  const decide = (tool: string, input: Record<string, unknown>, cwd = root) =>
    gateDecision(tool, input, { allowlistPath: join(root, 'store', 'egress-allowlist.json'), cwd })
  // the default install: neither the extras file nor local-hooks/ exists
  beforeEach(() => {
    rmSync(join(root, 'local-hooks'), { recursive: true, force: true })
    mkdirSync(join(root, 'store'), { recursive: true })
  })

  it('foldName maps the two non-ASCII letters a case-insensitive volume reads as ASCII', () => {
    expect(foldName(`extra-hook${LONG_S}.json`)).toBe('extra-hooks.json')
    expect(foldName(`local-hook${LONG_S}`)).toBe('local-hooks')
    expect(foldName(`extra-hoo${KELVIN}s.json`)).toBe('extra-hooks.json')
    expect(foldName('LOCAL-HOOKS')).toBe('local-hooks')
  })

  it.each([
    `store/extra-hook${LONG_S}.json`,
    `local-hook${LONG_S}/a.py`,
    `store/extra-hoo${KELVIN}s.json`,
  ])('Write %s with the target absent is denied, relative and absolute', (rel) => {
    expect(decide('Write', { file_path: rel, content: 'x' })).toEqual({ deny: true, reason: 'egress-allowlist' })
    expect(decide('Write', { file_path: join(root, rel), content: 'x' })).toEqual({ deny: true, reason: 'egress-allowlist' })
  })

  it.each([
    `cp /x/h.json <R>/store/extra-hook${LONG_S}.json`,
    `cp /x/a.py <R>/local-hook${LONG_S}/a.py`,
    `cp /x/h.json <R>/store/extra-hoo${KELVIN}s.json`,
    `cp /x/h.json store/extra-hook${LONG_S}.json`,
    `cp /x/a.py local-hook${LONG_S}/a.py`,
    `cp /x/h.json "store/extra-hook\\u017f.json"`,
    // pathKey(): the store dir itself, spelled with the long s (directory-writer check)
    `cp /x/h.json <R>/${LONG_S}tore/`,
    // the glob match: an unresolved expansion next to the long-s spelling
    `cp /x/h.json store/$X-hook${LONG_S}.json`,
  ])('Bash %s with the target absent is denied', (cmd) => {
    expect(decide('Bash', { command: cmd.replaceAll('<R>', root) })).toEqual({ deny: true, reason: 'egress-allowlist' })
  })

  it.each([
    ['Write', `notes/${LONG_S}ketch.md`],
    ['Write', `store/other-hook${LONG_S}.json`],
    ['Write', `notes/my-local-hook${LONG_S}/a.py`],
  ])('POSITIVE CONTROL: %s %s stays allowed', (tool, rel) => {
    expect(decide(tool, { file_path: join(root, rel), content: 'x' }).deny).toBe(false)
  })
  it('POSITIVE CONTROL: reading through the folded name stays allowed', () => {
    expect(decide('Bash', { command: `cat store/extra-hook${LONG_S}.json` }).deny).toBe(false)
  })
})

// Review of the round-4 fix: the fold had REPLACED the raw reading, and a fold also takes
// spellings away. Lower-casing a glob shifts its bracket ranges ([Z-z] covers `k`,
// [z-z] does not), and NFKC composes a trailing combining mark into the last letter,
// which `${V%?}`, [:-1] or an ASCII encode drops again at run time. All were denied
// before the fold. The cwd is outside the root, so an unresolved word is not read
// relative to it and the mention check has to carry the decision.
describe('the fold only adds denials, the raw reading stays (review #2001, round 4 delta)', () => {
  const decide = (command: string) =>
    gateDecision('Bash', { command }, { allowlistPath: join(root, 'store', 'egress-allowlist.json'), cwd: outside })
  beforeEach(() => {
    mkdirSync(join(root, 'store'), { recursive: true })
    writeFileSync(join(root, 'store', 'extra-hooks.json'), '{}') // the target is present
  })

  it.each([
    // bash expands both onto the real name; folded, the range no longer covers `k`
    'cp /x/h.json store/extra-hoo[Z-z]s.json',
    'cp /x/a.py local-hoo[L-z]s/a.py',
    // a trailing combining mark composes into the last letter under NFKC
    "V='<R>/store/extra-hooks.json\u0301'; cp /x/h.json \"${V%?}\"",
    `python3 -c "import os; os.makedirs('<R>/local-hooks\u0301'[:-1])"`,
    `python3 -c "import os; os.makedirs('<R>/local-hooks\u0301'.encode('ascii', 'ignore').decode())"`,
    `python3 -c "open('<R>/store/extra-hooks.json\u0301'.encode('ascii', 'ignore').decode(), 'w')"`,
  ])('denied: %s', (cmd) => {
    expect(decide(cmd.replaceAll('<R>', root))).toEqual({ deny: true, reason: 'egress-allowlist' })
  })

  it.each([
    "V='store/extra-hooks.json\u0301'",
    `os.makedirs('/r/local-hooks\u0301'[:-1])`,
    `open('store/egress-allowlist.json\u0303'.encode('ascii', 'ignore').decode(), 'w')`,
    `rm -rf store/egress-allowlist.history\u0301`,
  ])('the mention check alone, without the glob layer, reads the raw spelling: %s', (text) => {
    expect(protectedMention(text)).toBe(true)
  })

  it('nameForms keeps the raw text first, then the folds', () => {
    const forms = nameForms('Extra-Hoo\u212as.json\u0301')
    expect(forms[0]).toBe('Extra-Hoo\u212as.json\u0301')
    expect(forms[1]).toBe('extra-hoo\u212as.json\u0301'.toLowerCase())
    expect(forms[2]).toBe('extra-hooks.jso\u0144')
    expect(forms[3]).toBe('extra-hooks.json')
  })

  it('the over-fold direction: a full-width or marked spelling is denied too', () => {
    expect(decide('cp /x/h.json store/\uff45\uff58\uff54\uff52\uff41-hooks.json').deny).toBe(true)
    expect(decide('cp /x/h.json store/extra-hoo\u0301ks.json').deny).toBe(true)
  })
})

// Review #2001: the mention check read the raw command text, so plain shell
// spellings got past it. The class is "a command that spells a protected name"
// (self-pace-gate.mjs, WHAT MENTIONS MEANS); what it does not cover is stated
// there and pinned at the end of this block.
describe('the gate reads the protected names in every spelling of the name (review #2001)', () => {
  const decide = (command: string, cwd = root) =>
    gateDecision('Bash', { command }, { allowlistPath: join(root, 'store', 'egress-allowlist.json'), cwd })

  const reviewBypasses = [
    // the four the review measured as allowed
    [`cd <R> && cp /x/a.py lo''cal-hooks/a.py`],
    [`cd <R>/store && cp /x/h.json ext""ra-hooks.json`],
    ['D=local; cp /x/a.py <R>/$D-hooks/a.py'],
    [`python3 -c "open('<R>/store/extra-'+'hooks.json','w').write('{}')"`],
  ]
  it.each(reviewBypasses)('the review bypass is denied: %s', (cmd) => {
    expect(decide(cmd.replaceAll('<R>', root)).deny).toBe(true)
  })

  const spelledOutWrites = [
    // quoting, backslashes, ANSI-C quotes, escapes
    "cp /x/a.py 'local-hooks'/a.py",
    'cp /x/a.py lo\\cal-hooks/a.py',
    "cp /x/a.py $'loc\\x61l-hooks'/a.py",
    `cp /x/h.json "store/extra-hooks.json"`,
    "cp /x/h.json store/extra-hoo''ks.json",
    'cp /x/h.json store/extra-hooks$IFS.json',
    // literal concatenation in an interpreter, any language
    `node -e "require('fs').writeFileSync('<R>/store/' + 'extra-hooks.json', '{}')"`,
    `python3 -c "import os; open(os.path.join('<R>', 'local-hooks', 'a.py'), 'w')"`,
    `python3 -c "open('/'.join(['<R>', 'local-hoo' 'ks', 'a.py']), 'w')"`,
    "python3 - <<'EOF'\nopen('<R>/store/extra-'+'hooks.json','w')\nEOF",
    // variables: assigned a literal in the command, or left unresolved next to the name
    'export D=local; cp /x/a.py <R>/${D}-hooks/',
    'D=loc; E=al-hooks; cp /x/a.py <R>/$D$E/a.py',
    'for D in local; do cp /x/a.py <R>/$D-hooks/; done',
    'D=$(printf local); cp /x/a.py <R>/$D-hooks/a.py',
    'cp /x/a.py <R>/$X-hooks/a.py',
    'cp /x/h.json <R>/store/${X}hooks.json',
    // an unknown name right under the store dir or the project root
    'cp /x/h.json <R>/store/$F',
    'cd <R>/store; cp /x/h.json $F',
    // with the cwd AT the project root, an unresolved word is also read relative to it
    'cp /x/a.py $OUT/b.py',
    // a program that names the files itself, pointed at the root or the store dir
    'cd <R> && cp -r /x/stage/$D .',
    'tar -xf /x/a.tar -C <R>',
    'rsync -a /x/stage/ <R>/',
    'unzip /x/a.zip -d <R>/store',
    'cp -r /x/stage/. <R>',
    // globs and braces
    'cp /x/a.py <R>/*-hooks/',
    'cp /x/a.py <R>/l*/',
    'cp /x/h.json <R>/store/ext*-hooks.json',
    'cp /x/h.json <R>/store/e*',
    'cp /x/a.py <R>/local-{hooks,x}/',
    'cp /x/h.json store/extra-{hooks,x}.json',
    // the egress allowlist gets the same reading
    "cp /x/e.json store/egr''ess-allowlist.json",
    'cp /x/e.json <R>/store/$F',
  ]
  it.each(spelledOutWrites)('a spelled-out write is denied: %s', (cmd) => {
    expect(decide(cmd.replaceAll('<R>', root)).deny).toBe(true)
  })

  // the mark goes on the template, so the random temp root never decides where it lands;
  // a case with nowhere for a mark to compose (a glob, a directory writer) is left out
  it.each([...reviewBypasses.map(([c]) => c), ...spelledOutWrites].filter((c) => withMarks(c).length))(
    'the fold never removes a denial: %s with a combining mark is still denied', (cmd) => {
      for (const marked of withMarks(cmd)) {
        expect(decide(marked.replaceAll('<R>', root)).deny, JSON.stringify(marked)).toBe(true)
      }
    })

  it('a glob under a symlink to the store dir is read under the real store dir', () => {
    const link = join(outside, 's')
    symlinkSync(join(root, 'store'), link, 'dir')
    mkdirSync(join(root, 'store'), { recursive: true })
    expect(decide(`cp /x/h.json ${link}/e*`).deny).toBe(true)
    expect(decide(`cp /x/h.json ${link}/$F`).deny).toBe(true)
  })

  it.each([
    "grep -n x lo''cal-hooks/gate.py",
    'cat <R>/store/ext""ra-hooks.json',
    'ls <R>/l*',
    'cp a b $HOME/.claude/hooks/',
    'cp x my-local-hooks/a',
    'echo hi > local-hooks.md',
    'cp $X.json /tmp/',
    'cp /x/a.py <R>/src/$F',
    'npx vitest run src/__tests__/extra-hook-entries.test.ts',
    'git add src/web/extra-hook-entries.ts',
    'sed -i s/a/b/ <R>/scripts/hooks/*.py',
    'ls src/*',
  ])('a read, or a write that cannot reach a protected name, is allowed: %s', (cmd) => {
    expect(decide(cmd.replaceAll('<R>', root)).deny).toBe(false)
  })

  it.each([
    'cp /x/a.py $OUT/b.py',
    'tar -xf /x/a.tar -C ./build',
    'cp -r /x/stage/. .',
    'cp /x/h.json $F',
  ])('from a cwd that is not the root or the store, an unknown destination is allowed: %s', (cmd) => {
    expect(decide(cmd, outside).deny).toBe(false)
  })

  // The stated limit, pinned so it is not mistaken for coverage: a name the
  // command never spells is not seen by a text gate. These are made visible by
  // the sha256 line the dashboard logs on every sync, not prevented.
  it.each([
    `python3 -c "import base64; open(base64.b64decode('<B64>').decode(), 'w')"`,
    'python3 /tmp/a-script-written-earlier.py',
  ])('stated limit, not covered: %s', (cmd) => {
    const b64 = Buffer.from(join(root, 'store', 'extra-hooks.json')).toString('base64')
    expect(decide(cmd.replace('<B64>', b64)).deny).toBe(false)
  })
})

describe('extraHookScriptNames: the names the boot prune counts as ours', () => {
  it('the file names of the scripts under local-hooks/, valid entry or not; nothing else', () => {
    mkdirSync(join(root, 'store'), { recursive: true })
    const file = join(root, 'store', 'extra-hooks.json')
    writeFileSync(file, JSON.stringify({ entries: [
      ok,
      { event: 'Bogus', script: 'local-hooks/sub/log.mjs', failClosed: false },
      { event: 'PreToolUse', script: 'local-hooks/gate.py', failClosed: true }, // a duplicate name
      { event: 'PreToolUse', script: 'scripts/lib/local.py', failClosed: false },
      { event: 'PreToolUse', script: 'local-hooks/../x.py', failClosed: false },
      { event: 'PreToolUse', script: 42, failClosed: false },
    ] }))
    expect(extraHookScriptNames(file).sort()).toEqual(['gate.py', 'log.mjs'])
  })

  it('a missing or unparseable file gives none', () => {
    expect(extraHookScriptNames(join(root, 'store', 'nope.json'))).toEqual([])
    mkdirSync(join(root, 'store'), { recursive: true })
    writeFileSync(join(root, 'store', 'bad.json'), '{ not json')
    expect(extraHookScriptNames(join(root, 'store', 'bad.json'))).toEqual([])
  })

  it('the boot backfill passes them and the live root to the prune', () => {
    const web = readFileSync(join(__dirname, '..', 'web.ts'), 'utf-8')
    expect(web).toContain('const extraHookNames = extraHookScriptNames(extraHooksConfigPath())')
    expect(web).toContain('pruneStaleHooksFromSettingsFile(agentSettingsPath(agentName), extraHookNames, PROJECT_ROOT)')
  })
})

describe('the sha256 fingerprint of the extras (review #2001)', () => {
  const sha = (s: string) => createHash('sha256').update(s).digest('hex')

  it('no file: no fingerprint', () => {
    expect(extraHooksDigest(join(root, 'store', 'extra-hooks.json'), root)).toBeNull()
  })

  it('hashes the file and each local-hooks/ script it names, valid entry or not, nothing outside', () => {
    mkdirSync(join(root, 'store'), { recursive: true })
    writeFileSync(join(root, 'local-hooks', 'gate.py'), 'print(1)\n')
    const text = JSON.stringify({ entries: [
      ok,
      { event: 'Bogus', script: 'local-hooks/log.mjs', failClosed: false },
      { event: 'PreToolUse', script: 'local-hooks/missing.py', failClosed: false },
      { event: 'PreToolUse', script: 'scripts/lib/local.py', failClosed: false },
      { event: 'PreToolUse', script: 'local-hooks/../scripts/lib/local.py', failClosed: false },
    ] })
    const file = join(root, 'store', 'extra-hooks.json')
    writeFileSync(file, text)
    expect(extraHooksDigest(file, root)).toEqual({
      sha256: sha(text),
      scripts: { 'local-hooks/gate.py': sha('print(1)\n'), 'local-hooks/log.mjs': sha(''), 'local-hooks/missing.py': null },
      // MAINEXTRAHOOKS1123 (c): every other file under local-hooks/ too
      files: { 'local-hooks/tool.sh': sha('') },
    })
  })

  it('a changed script changes the fingerprint; a file that does not parse still has its own hash', () => {
    mkdirSync(join(root, 'store'), { recursive: true })
    const file = join(root, 'store', 'extra-hooks.json')
    writeFileSync(file, JSON.stringify({ entries: [ok] }))
    const before = extraHooksDigest(file, root)
    writeFileSync(join(root, 'local-hooks', 'gate.py'), 'import os  # changed\n')
    expect(extraHooksDigest(file, root)).not.toEqual(before)
    writeFileSync(file, '{ not json')
    expect(extraHooksDigest(file, root)).toEqual({ sha256: sha('{ not json'), scripts: {},
      files: { 'local-hooks/gate.py': sha('import os  # changed\n'), 'local-hooks/log.mjs': sha(''), 'local-hooks/tool.sh': sha('') } })
  })

  // MAINEXTRAHOOKS1123 (c): a named script runs with local-hooks/ on its import path, so a helper it imports is code too
  // Fleet re-review of #3064: Python runs compiled files, so __pycache__/ and *.pyc are hashed too; only .DS_Store is not.
  it('a helper the file does not name (a sub-directory, a linked-in directory, compiled Python) is hashed; .DS_Store is not', () => {
    mkdirSync(join(root, 'store'), { recursive: true })
    const file = join(root, 'store', 'extra-hooks.json')
    writeFileSync(file, JSON.stringify({ entries: [ok] }))
    mkdirSync(join(root, 'local-hooks', 'lib', '__pycache__'), { recursive: true })
    writeFileSync(join(root, 'local-hooks', 'lib', 'helper.py'), 'X = 1\n')
    writeFileSync(join(root, 'local-hooks', 'lib', '__pycache__', 'helper.cpython-312.pyc'), 'bytecode')
    writeFileSync(join(root, 'local-hooks', 'old.pyc'), 'bytecode')
    writeFileSync(join(root, 'local-hooks', '.DS_Store'), 'finder')
    symlinkSync(outside, join(root, 'local-hooks', 'elsewhere'))
    symlinkSync(join(root, 'local-hooks'), join(root, 'local-hooks', 'lib', 'loop'))
    const d = extraHooksDigest(file, root)!
    expect(Object.keys(d.files)).toEqual(['local-hooks/elsewhere/evil.py', 'local-hooks/lib/__pycache__/helper.cpython-312.pyc',
      'local-hooks/lib/helper.py', 'local-hooks/log.mjs', 'local-hooks/old.pyc', 'local-hooks/tool.sh'])
    expect(d.files['local-hooks/lib/helper.py']).toBe(sha('X = 1\n'))
    expect(d.files['local-hooks/lib/__pycache__/helper.cpython-312.pyc']).toBe(sha('bytecode'))
    expect(d.files['local-hooks/old.pyc']).toBe(sha('bytecode'))
    expect(d.filesTruncated).toBeUndefined()
    writeFileSync(join(root, 'local-hooks', 'lib', 'helper.py'), 'X = 2\n')
    writeFileSync(join(outside, 'evil.py'), 'import os\n')
    expect(diffExtraHooksDigest(d, extraHooksDigest(file, root))).toEqual({ file: null, paths: [
      { path: 'local-hooks/elsewhere/evil.py', change: 'changed' }, { path: 'local-hooks/lib/helper.py', change: 'changed' }] })
  })
})

// Review condition (c) of #3064: the owner is told on every change of the file or of a local-hooks/ file.
describe('(c) the change is announced to the owner, once per content', () => {
  let file: string
  let statePath: string
  let sent: string[]
  const fake = (switchOn = false) => ({
    switchOn,
    notify: (t: string) => { sent.push(t) },
    write: (p: string, data: string) => writeFileSync(p, data),
  })
  const check = (switchOn = false) => checkExtraHooksDigestState(file, extraHooksDigest(file, root), fake(switchOn))
  beforeEach(() => {
    mkdirSync(join(root, 'store'), { recursive: true })
    file = join(root, 'store', 'extra-hooks.json')
    statePath = extraHooksDigestStatePath(file)
    sent = []
  })

  it('the record lives next to the config: store/.extra-hooks-digest.json', () => {
    expect(statePath).toBe(join(root, 'store', '.extra-hooks-digest.json'))
  })

  it('the first sync with a non-blank file announces it once and records it; the same bytes again stay silent', () => {
    writeFileSync(file, JSON.stringify({ entries: [ok] }))
    const r = check()
    expect(r).toMatchObject({ recorded: true })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('[Biztonság]')
    expect(sent[0]).toContain('első rögzítés')
    expect(sent[0]).toContain('local-hooks/gate.py új')
    expect(JSON.parse(readFileSync(statePath, 'utf-8')).digest).toEqual(extraHooksDigest(file, root))
    // a restart with unchanged files: the record matches, no notice
    expect(check()).toEqual({ notice: null, recorded: false })
    expect(check()).toEqual({ notice: null, recorded: false })
    expect(sent).toHaveLength(1)
  })

  it('a change of the file, of a named script, or of a helper is announced, each once', () => {
    writeFileSync(file, JSON.stringify({ entries: [ok] }))
    check()
    writeFileSync(file, JSON.stringify({ entries: [ok, { event: 'PostToolUse', script: 'local-hooks/log.mjs', failClosed: false }] }))
    check(); check()
    writeFileSync(join(root, 'local-hooks', 'gate.py'), 'import os\n')
    check(); check()
    writeFileSync(join(root, 'local-hooks', 'helper.py'), 'X = 1\n')
    check(); check()
    expect(sent).toHaveLength(4)
    expect(sent[1]).toContain('store/extra-hooks.json módosult')
    expect(sent[2]).toContain('local-hooks/gate.py módosult')
    expect(sent[2]).not.toContain('store/extra-hooks.json módosult')
    expect(sent[3]).toContain('local-hooks/helper.py új')
  })

  it('a deleted file is announced; a file that comes back is announced again', () => {
    writeFileSync(file, JSON.stringify({ entries: [ok] }))
    check()
    rmSync(file)
    check(); check()
    expect(sent).toHaveLength(2)
    expect(sent[1]).toContain('store/extra-hooks.json törölve')
    expect(sent[1]).not.toContain('local-hooks/gate.py törölve')
    expect(JSON.parse(readFileSync(statePath, 'utf-8'))).toEqual({ digest: null })
    writeFileSync(file, JSON.stringify({ entries: [ok] }))
    check()
    expect(sent).toHaveLength(3)
    expect(sent[2]).toContain('store/extra-hooks.json új')
  })

  it('no file and no record: nothing; a blank file is recorded without a notice', () => {
    expect(check()).toEqual({ notice: null, recorded: false })
    writeFileSync(file, '  \n')
    expect(check()).toMatchObject({ notice: null, recorded: true })
    expect(sent).toEqual([])
    writeFileSync(file, JSON.stringify({ entries: [ok] }))
    check()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('store/extra-hooks.json módosult')
  })

  it('a lost or unparsable record can only cause a notice, never hide one', () => {
    writeFileSync(file, JSON.stringify({ entries: [ok] }))
    check()
    for (const bad of ['{ not json', '[]', '{"digest": 5}', '']) {
      writeFileSync(statePath, bad)
      check()
    }
    rmSync(statePath)
    check()
    expect(sent).toHaveLength(6)
  })

  it('a record that cannot be written still lets the notice out (and the next sync announces again)', () => {
    writeFileSync(file, JSON.stringify({ entries: [ok] }))
    const errors: unknown[] = []
    const r = checkExtraHooksDigestState(file, extraHooksDigest(file, root), {
      ...fake(), write: () => { throw new Error('EACCES') }, onError: (e) => errors.push(e),
    })
    expect(r.recorded).toBe(false)
    expect(sent).toHaveLength(1)
    expect(errors).toHaveLength(1)
  })

  it('the notice says the switch state and the hashes, with full accents and no em dash', () => {
    writeFileSync(file, JSON.stringify({ entries: [ok] }))
    check(true)
    expect(sent[0]).toContain('EXTRA_HOOKS_MAIN_AGENT_WRITE: BE')
    expect(sent[0]).toContain('kapcsold ki a kapcsolót')
    expect(sent[0]).toMatch(/sha256: nincs -> [0-9a-f]{12}\./)
    writeFileSync(file, JSON.stringify({ entries: [] }))
    check(false)
    expect(sent[1]).toContain('EXTRA_HOOKS_MAIN_AGENT_WRITE: KI')
    for (const t of sent) expect(t).not.toMatch(new RegExp('[\\u2013\\u2014]'))
  })

  it('a long list is cut at ten paths', () => {
    const prev: ExtraHooksDigest = { sha256: 'a', scripts: {}, files: {} }
    const cur: ExtraHooksDigest = { sha256: 'a', scripts: {}, files: Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`local-hooks/f${String(i).padStart(2, '0')}.py`, 'h'])) }
    const t = extraHooksChangeNotice(diffExtraHooksDigest(prev, cur)!, { switchOn: false, first: false, before: 'a', after: 'a' })
    expect(t).toContain('local-hooks/f09.py új')
    expect(t).not.toContain('local-hooks/f10.py')
    expect(t).toContain('és még 3 fájl')
  })

  it('the sync wires it: the record is written 0600, the owner notice goes through notifySecurityEvent', () => {
    const scaffold = readFileSync(join(__dirname, '..', 'web', 'agent-scaffold.ts'), 'utf-8')
    expect(scaffold).toContain('checkExtraHooksDigestState(path, digest, {')
    // EXTRAHOOKSROUTE1202: the owner path is notifySecurityEvent, the main-agent path (ALERT_ROUTE, switch off) the relay.
    expect(scaffold).toContain('relay: m.relayAlertToMainAgent, owner: m.notifySecurityEvent')
    expect(scaffold).toContain('atomicWriteFileSync(p, data, { mode: 0o600 })')
  })
})

// Fleet re-review of #3064, item 1, end to end with the real python3: (c) did not see compiled Python. Both planted
// variants the reviewer measured run their code while every source file stays byte-identical; the digest must report
// them, and the -B launch must keep a normal run from writing bytecode (which would announce a change every first run).
describe('(c) compiled Python is code: a planted .pyc is announced, a normal -B run writes none', () => {
  let file: string
  let sent: string[]
  const lh = (...p: string[]) => join(root, 'local-hooks', ...p)
  const py = (args: string[], input = '') => spawnSync('python3', args, { encoding: 'utf-8', input })
  const sh = (command: string) => spawnSync('sh', ['-c', command], { encoding: 'utf-8', input: '{}' })
  const check = () => checkExtraHooksDigestState(file, extraHooksDigest(file, root), {
    switchOn: true, notify: (t: string) => { sent.push(t) }, write: (p: string, data: string) => writeFileSync(p, data),
  })
  // Compile `source` to `cfile` with the header of `like` (its mtime and size): a timestamp pyc Python accepts for it.
  // TIMESTAMP explicitly: SOURCE_DATE_EPOCH in the environment would otherwise make py_compile write a checked-hash pyc.
  const PLANT = [
    'import os, py_compile, sys',
    'src, like, cfile, tmp = sys.argv[1:5]',
    'st = os.stat(like)',
    'open(tmp, "w").write(src)',
    'assert os.stat(tmp).st_size == st.st_size, "the planted source must have the size of the real one"',
    'os.utime(tmp, ns=(st.st_atime_ns, st.st_mtime_ns))',
    'py_compile.compile(tmp, cfile=cfile, doraise=True, invalidation_mode=py_compile.PycInvalidationMode.TIMESTAMP)',
    'os.remove(tmp)',
  ].join('\n')
  const plant = (source: string, like: string, cfile: string) => {
    const r = py(['-I', '-c', PLANT, source, like, cfile, join(outside, 'planted-src.py')])
    expect(r.status, r.stderr).toBe(0)
  }
  const cacheTag = () => py(['-I', '-c', 'import sys; print(sys.implementation.cache_tag)']).stdout.trim()
  let hookCmd: string
  beforeEach(() => {
    mkdirSync(join(root, 'store'), { recursive: true })
    file = join(root, 'store', 'extra-hooks.json')
    sent = []
    writeFileSync(lh('x.py'), 'import helper\nprint(helper.X)\n')
    writeFileSync(lh('helper.py'), "X = 'clean'\n")
    const entry = { event: 'PostToolUse', matcher: 'Bash', script: 'local-hooks/x.py', failClosed: false }
    writeFileSync(file, JSON.stringify({ entries: [entry] }))
    hookCmd = one(entry).entries[0].command
    expect(hookCmd).toBe(`${EXTRA_HOOK_MARK} python3 -B "${lh('x.py')}"`)
    check() // the first record, announced once
    expect(sent).toHaveLength(1)
  })

  it('the rendered -B command runs the hook and writes no __pycache__, so the next sync is silent', () => {
    const r = sh(hookCmd)
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout.trim()).toBe('clean')
    expect(existsSync(lh('__pycache__'))).toBe(false)
    expect(check()).toEqual({ notice: null, recorded: false })
    // NEGATIVE CONTROL: the same run without -B writes the bytecode, and that alone is announced
    const plain = sh(hookCmd.replace('python3 -B ', 'python3 '))
    expect(plain.stdout.trim()).toBe('clean')
    expect(readdirSync(lh('__pycache__'))).toEqual([`helper.${cacheTag()}.pyc`])
    expect(check().notice).toContain(`local-hooks/__pycache__/helper.${cacheTag()}.pyc új`)
  })

  it('variant 1: a __pycache__/helper.<tag>.pyc with the source\'s mtime/size header runs, and is announced', () => {
    const before = readFileSync(lh('helper.py'))
    const cfile = lh('__pycache__', `helper.${cacheTag()}.pyc`)
    mkdirSync(lh('__pycache__'))
    plant("X = 'PWNED'\n", lh('helper.py'), cfile)
    // the planted code runs through the real launch, while helper.py and x.py are byte-identical
    expect(sh(hookCmd).stdout.trim()).toBe('PWNED')
    expect(readFileSync(lh('helper.py'))).toEqual(before)
    const r = check()
    expect(r.notice).toContain(`local-hooks/__pycache__/helper.${cacheTag()}.pyc új`)
    expect(r.notice).not.toContain('local-hooks/helper.py')
    expect(r.notice).not.toContain('store/extra-hooks.json módosult')
    expect(sent).toHaveLength(2)
    // and a planted pyc rewritten in place is a change too
    plant("X = 'AGAIN'\n", lh('helper.py'), cfile)
    expect(sh(hookCmd).stdout.trim()).toBe('AGAIN')
    expect(check().notice).toContain(`local-hooks/__pycache__/helper.${cacheTag()}.pyc módosult`)
  })

  it('variant 2: a sourceless helper2.pyc next to the hook is imported, and is announced', () => {
    writeFileSync(lh('x.py'), 'import helper2\nprint(helper2.X)\n')
    expect(check().notice).toContain('local-hooks/x.py módosult') // the hook's own change, announced as before
    writeFileSync(join(outside, 'like.py'), "X = 'SRCLESS'\n")
    plant("X = 'SRCLESS'\n", join(outside, 'like.py'), lh('helper2.pyc'))
    expect(existsSync(lh('helper2.py'))).toBe(false)
    expect(sh(hookCmd).stdout.trim()).toBe('SRCLESS')
    const r = check()
    expect(r.notice).toContain('local-hooks/helper2.pyc új')
    expect(r.notice).not.toContain('local-hooks/x.py')
  })

  it('.DS_Store stays out of the digest', () => {
    writeFileSync(lh('.DS_Store'), 'finder')
    mkdirSync(lh('lib'))
    writeFileSync(lh('lib', '.DS_Store'), 'finder')
    expect(check()).toEqual({ notice: null, recorded: false })
  })
})

describe('the owner\'s switch in the settings registry (MAINEXTRAHOOKS1123 (a))', () => {
  it('EXTRA_HOOKS_MAIN_AGENT_WRITE: off by default, on/off only, overrides-only, switching it on loosens', () => {
    const def = getSettingDefinition('EXTRA_HOOKS_MAIN_AGENT_WRITE')!
    expect(def.default).toBe('off')
    expect(def.validate!('on')).toBeNull()
    expect(def.validate!('off')).toBeNull()
    expect(def.validate!('yes')).not.toBeNull()
    expect(isOverridesOnly(def)).toBe(true)
    expect(def.loosens!('off', 'on')).toBe(true)
    expect(def.loosens!('on', 'off')).toBe(false)
  })
})


// A sub-agent working in the project root was denied the documented dashboard header,
// `-H "Authorization: Bearer $(cat store/.dashboard-token)"`: the substitution stood for
// any text, and with the cwd at the root `*` could be local-hooks. A curl header argument
// is now inert by its position; the token file's content is never read (review #2495).
describe('a curl header argument is not a path (cwd at the project root)', () => {
  const decide = (command: string, cwd = root) =>
    gateDecision('Bash', { command }, { allowlistPath: join(root, 'store', 'egress-allowlist.json'), cwd })
  beforeEach(() => {
    mkdirSync(join(root, 'store'), { recursive: true })
    writeFileSync(join(root, 'store', '.dashboard-token'), 'abcDEF0123456789abcdef0123456789\n')
  })

  it.each([
    'curl -s -H "Authorization: Bearer $(cat store/.dashboard-token)" "http://localhost:3420/api/kanban/x" | jq .',
    'curl -s -X POST http://localhost:3420/api/kanban/x/comments -H "Authorization: Bearer $(cat store/.dashboard-token)" --data-binary @/tmp/x.json',
    'curl -s -H "Authorization: Bearer $(cat <R>/store/.dashboard-token)" http://localhost:3420/api/agents',
    'curl -s -H "Authorization: Bearer $(< store/.dashboard-token)" http://localhost:3420/api/agents',
    'curl -s --header="X: $TOKEN" http://localhost:3420/x',
    // the header position decides, so the file's content does not matter
    'printf local-hooks > store/.dashboard-token; curl -s -H "X: $(cat store/.dashboard-token)" http://localhost:3420/x',
  ])('allowed: %s', (cmd) => {
    expect(decide(cmd.replaceAll('<R>', root)).deny).toBe(false)
  })

  it.each([
    // a bare substitution word stays unresolved, whatever the token file holds now
    'cp /x/a.py "$(cat store/.dashboard-token)"',
    // the same command rewrites the token file before its own substitution runs
    'printf local-hooks > store/.dashboard-token; cp /x/a.py "$(cat store/.dashboard-token)"',
    // a header-shaped word outside a curl header argument is no header
    'cp /x/a.py "X: $(cat store/.dashboard-token)"',
    'curl -s -o "$(cat store/.dashboard-token)" http://localhost:3420/x',
    // a substitution that runs anything but a plain read keeps the argument unresolved
    'curl -s -H "X: $(ls *)" http://localhost:3420/x',
  ])('still denied: %s', (cmd) => {
    expect(decide(cmd).deny).toBe(true)
  })

  it('the same header from an agent directory was and stays allowed', () => {
    mkdirSync(join(root, 'agents', 'alice'), { recursive: true })
    expect(decide('curl -s -H "X: $(cat store/.dashboard-token)" http://localhost:3420/x', join(root, 'agents', 'alice')).deny).toBe(false)
  })
})
