import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// after node:os / node:path on purpose: importing node:fs runs the vi.mock factory below
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'

// SELFGATED: a pinned script that is itself the approval gate. Same fs mock pattern as
// email-send-gate-script-exception.test.ts: accessSync is stubbed so the temp script counts as unwritable
// (one path can be made writable), and the exceptions file is served from memory.
const accessProbe = vi.hoisted(() => ({ writablePath: null as string | null }))
const file = vi.hoisted(() => ({ content: '{}' }))
const autonomy = vi.hoisted(() => ({ content: '{}' }))
afterEach(() => { accessProbe.writablePath = null; file.content = '{}'; autonomy.content = '{}' })
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>()
  return { ...fs, accessSync: (...args: Parameters<typeof fs.accessSync>) => {
    if (String(args[0]) === accessProbe.writablePath) return
    throw Object.assign(new Error('permission probe'), { code: 'EACCES' })
  }, readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
    // the gate reads it as bytes (strict UTF-8, MCPSENDANCHOR1218), as the real readFileSync returns without an encoding
    if (String(args[0]).endsWith('/store/agent-send-exceptions.json')) return args[1] === undefined && typeof file.content === 'string' ? Buffer.from(file.content, 'utf8') : file.content
    if (String(args[0]).endsWith('/store/autonomy-config.json')) return autonomy.content
    return fs.readFileSync(...args)
  } }
})
// @ts-expect-error -- plain .mjs hook script, no types
import { agentSelfGatedException, agentScriptException, gateDecision, readAgentSendExceptions, readEmailSendLevel, validSelfGatedException, setNodeVersionProbeOverride } from '../../scripts/email-send-gate.mjs'

const agent = 'selfgated-agent'
const root = realpathSync(mkdtempSync(join(tmpdir(), 'self-gated-exception-')))
afterAll(() => { rmSync(root, { recursive: true, force: true }) })
const script = join(root, 'sender.mjs')
// A body that sends, and passes the builtins-only loader scan (the grant requires both).
const scriptBody = "#!/usr/bin/env node\nawait fetch('https://graph.microsoft.com/v1.0/me/sendMail', { method: 'POST' })\n"
writeFileSync(script, scriptBody)
const sha = createHash('sha256').update(scriptBody).digest('hex')
const readDir = join(root, 'channels')
const writeDir = join(root, 'state')
const configFile = join(root, 'config.json')
mkdirSync(join(readDir, 'telegram'), { recursive: true })
mkdirSync(writeDir)
writeFileSync(configFile, '{}')
const linkDir = join(root, 'channels-link')
symlinkSync(readDir, linkDir)
const plainFile = join(root, 'plain.txt')
writeFileSync(plainFile, 'x')

const entry = {
  scripts: [{ path: script, sha256: sha }], modes: ['code', 'send'],
  valueArgs: ['--draft-id', '--code'], repeatableArgs: ['--note'], booleanArgs: ['--dry-run'],
  readFiles: [configFile], readDir, writeDir,
}
const config = { selfGated: { [agent]: entry } }
const grants = `--allow-fs-read=${script} --allow-fs-read=${configFile} --allow-fs-read=${readDir} --allow-fs-read=${writeDir} --allow-fs-write=${writeDir}`
const command = `node --permission ${grants} ${script} send --draft-id abc123 --code 654321`
const match = (cmd: string, cfg: unknown = config, name: string | null = agent) => agentSelfGatedException(cmd, name, cfg)
const decide = (cmd: string, cfg: unknown = config, name: string | null = agent) =>
  gateDecision('Bash', { command: cmd }, () => true, process.cwd(), name, () => cfg)
beforeEach(() => { setNodeVersionProbeOverride(() => 'v22.22.2') })
afterEach(() => { setNodeVersionProbeOverride(null) })

describe('validSelfGatedException', () => {
  it('accepts the full entry and a minimal one', () => {
    expect(validSelfGatedException(entry)).toBe(true)
    expect(validSelfGatedException({ scripts: entry.scripts, modes: ['send'], valueArgs: [], repeatableArgs: [], booleanArgs: [] })).toBe(true)
  })
  it.each([
    ['unknown key', { ...entry, extra: 1 }],
    ['no modes', { ...entry, modes: [] }],
    ['mode word shape', { ...entry, modes: ['Send'] }],
    ['mode with a dash first', { ...entry, modes: ['-send'] }],
    ['duplicate mode', { ...entry, modes: ['send', 'send'] }],
    ['--to as value flag', { ...entry, valueArgs: ['--to'] }],
    ['--cc as repeatable flag', { ...entry, repeatableArgs: ['--cc'] }],
    ['--subject as boolean flag', { ...entry, booleanArgs: ['--subject'] }],
    ['--body-file', { ...entry, valueArgs: ['--body-file'] }],
    ['--attach', { ...entry, repeatableArgs: ['--attach'] }],
    ['--bcc', { ...entry, valueArgs: ['--bcc'] }],
    ['--envelope-sha256', { ...entry, valueArgs: ['--envelope-sha256'] }],
    ['flag in two lists', { ...entry, booleanArgs: ['--code'] }],
    ['flag shape', { ...entry, valueArgs: ['-x'] }],
    ['relative readDir', { ...entry, readDir: 'channels' }],
    ['readDir with a trailing slash', { ...entry, readDir: `${readDir}/` }],
    ['writeDir with ..', { ...entry, writeDir: `${writeDir}/../state` }],
    ['writeDir with a comma', { ...entry, writeDir: `${writeDir},${readDir}` }],
    ['readDir not a string', { ...entry, readDir: [readDir] }],
    ['readFiles with //', { ...entry, readFiles: [`${root}//config.json`] }],
    ['duplicate readFiles', { ...entry, readFiles: [configFile, configFile] }],
    ['bad script sha', { ...entry, scripts: [{ path: script, sha256: 'A'.repeat(64) }] }],
    ['no scripts', { ...entry, scripts: [] }],
  ])('rejects %s', (_name, bad) => {
    expect(validSelfGatedException(bad)).toBe(false)
  })
})

describe('readAgentSendExceptions with selfGated', () => {
  it('returns valid selfGated entries next to the agents map', () => {
    file.content = JSON.stringify({ agents: {}, selfGated: { [agent]: entry, broken: { ...entry, modes: [] } } })
    expect(readAgentSendExceptions()).toEqual({ agents: {}, selfGated: { [agent]: entry } })
  })
  it('works without an agents map', () => {
    file.content = JSON.stringify({ selfGated: { [agent]: entry } })
    expect(readAgentSendExceptions()).toEqual({ selfGated: { [agent]: entry } })
  })
  it('drops the selfGated entry of a name the agents map holds, even by an invalid entry', () => {
    file.content = JSON.stringify({ agents: { [agent]: { invalid: true } }, selfGated: { [agent]: entry } })
    expect(readAgentSendExceptions()).toEqual({ agents: {}, selfGated: {} })
  })
  it('ignores a non-object selfGated', () => {
    file.content = JSON.stringify({ selfGated: [entry] })
    expect(readAgentSendExceptions()).toEqual({})
    file.content = 'null'
    expect(readAgentSendExceptions()).toEqual({})
  })
})

describe('agentSelfGatedException', () => {
  it('matches the exact invocation', () => {
    expect(match(command)).toEqual({ script, mode: 'send', selfGated: true })
    expect(match(`node --permission ${grants} ${script} code --draft-id abc123`)).toEqual({ script, mode: 'code', selfGated: true })
  })
  it('accepts the grants in any order, /usr/bin/env node, booleans and repeated repeatables', () => {
    const shuffled = `--allow-fs-write=${writeDir} --allow-fs-read=${readDir} --allow-fs-read=${script}`
    expect(match(`/usr/bin/env node --permission ${shuffled} ${script} send --dry-run --note a --note b --draft-id x`))
      .toEqual({ script, mode: 'send', selfGated: true })
    expect(match(`/usr/bin/node --permission --allow-fs-read=${script} ${script} send`)).toEqual({ script, mode: 'send', selfGated: true })
  })
  it.each([
    ['no script read grant', `node --permission --allow-fs-read=${readDir} ${script} send`],
    ['a read outside the entry', `node --permission ${grants} --allow-fs-read=${plainFile} ${script} send`],
    ['a write to the read dir', `node --permission ${grants} --allow-fs-write=${readDir} ${script} send`],
    ['a write to a file', `node --permission ${grants} --allow-fs-write=${configFile} ${script} send`],
    ['a duplicate read', `node --permission ${grants} --allow-fs-read=${script} ${script} send`],
    ['a duplicate write', `node --permission ${grants} --allow-fs-write=${writeDir} ${script} send`],
    ['a trailing slash', `node --permission --allow-fs-read=${script} --allow-fs-read=${readDir}/ ${script} send`],
    ['a dot-dot read', `node --permission --allow-fs-read=${script} --allow-fs-read=${readDir}/../channels ${script} send`],
    ['a comma read list', `node --permission --allow-fs-read=${script},${root} ${script} send`],
    ['an empty read', `node --permission --allow-fs-read= --allow-fs-read=${script} ${script} send`],
    ['an undeclared mode', `node --permission ${grants} ${script} draft --draft-id x`],
    ['no mode', `node --permission ${grants} ${script}`],
    ['an unknown flag', `node --permission ${grants} ${script} send --to someone@example.invalid`],
    ['a repeated value flag', `node --permission ${grants} ${script} send --code 1 --code 2`],
    ['a repeated boolean', `node --permission ${grants} ${script} send --dry-run --dry-run`],
    ['a value starting with a dash', `node --permission ${grants} ${script} send --code -1`],
    ['a missing value', `node --permission ${grants} ${script} send --code`],
    ['a positional word', `node --permission ${grants} ${script} send extra`],
    ['a shell operator', `node --permission ${grants} ${script} send; true`],
    ['a substitution', `node --permission ${grants} ${script} send --code $(id)`],
    ['an interpreter off the list', `/tmp/x/node --permission ${grants} ${script} send`],
    ['no --permission', `node ${grants} ${script} send`],
    ['another node flag', `node --permission --allow-child-process ${grants} ${script} send`],
    ['another script', `node --permission --allow-fs-read=${configFile} ${configFile} send`],
  ])('refuses %s', (_name, cmd) => {
    expect(match(cmd)).toBeNull()
  })
  it('refuses a changed script, a writable script, and the version probe below the floor', () => {
    expect(match(command, { selfGated: { [agent]: { ...entry, scripts: [{ path: script, sha256: 'b'.repeat(64) }] } } })).toBeNull()
    accessProbe.writablePath = root
    expect(match(command)).toBeNull()
    accessProbe.writablePath = null
    setNodeVersionProbeOverride(() => 'v22.12.0')
    expect(match(command)).toBeNull()
  })
  it('refuses a symlinked, missing or non-directory granted directory, and a directory read as a file', () => {
    const withDirs = (over: object) => ({ selfGated: { [agent]: { ...entry, ...over } } })
    expect(match(`node --permission --allow-fs-read=${script} --allow-fs-read=${linkDir} ${script} send`, withDirs({ readDir: linkDir }))).toBeNull()
    const missing = join(root, 'missing')
    expect(match(`node --permission --allow-fs-read=${script} --allow-fs-write=${missing} ${script} send`, withDirs({ writeDir: missing }))).toBeNull()
    expect(match(`node --permission --allow-fs-read=${script} --allow-fs-read=${plainFile} ${script} send`, withDirs({ readDir: plainFile }))).toBeNull()
    // a real directory below a symlinked parent: lstat says directory, the real path differs
    const viaLink = join(linkDir, 'telegram')
    expect(match(`node --permission --allow-fs-read=${script} --allow-fs-read=${viaLink} ${script} send`, withDirs({ readDir: viaLink }))).toBeNull()
    // a directory named in readFiles is held to the file rule
    const { readDir: _omit, ...noReadDir } = entry
    expect(match(`node --permission --allow-fs-read=${script} --allow-fs-read=${readDir} ${script} send`,
      { selfGated: { [agent]: { ...noReadDir, readFiles: [readDir] } } })).toBeNull()
  })
  it('positive controls for the directory cases above', () => {
    const withDirs = (over: object) => ({ selfGated: { [agent]: { ...entry, ...over } } })
    expect(match(`node --permission --allow-fs-read=${script} --allow-fs-read=${readDir} ${script} send`, withDirs({}))).not.toBeNull()
    expect(match(`node --permission --allow-fs-read=${script} --allow-fs-write=${writeDir} ${script} send`, withDirs({}))).not.toBeNull()
    const inner = join(readDir, 'telegram')
    expect(match(`node --permission --allow-fs-read=${script} --allow-fs-read=${inner} ${script} send`, withDirs({ readDir: inner }))).not.toBeNull()
  })
  it('runs the version probe last, and never for a refused shape', () => {
    const probe = vi.fn(() => 'v22.22.2')
    setNodeVersionProbeOverride(probe)
    expect(match(`node --permission ${grants} ${script} send --to x`)).toBeNull()
    expect(probe).not.toHaveBeenCalled()
    match(command)
    expect(probe).toHaveBeenCalledWith('node')
  })
  it('is per agent, and an agents grant for the same name excludes it', () => {
    expect(match(command, config, 'other-agent')).toBeNull()
    expect(match(command, config, null)).toBeNull()
    expect(match(command, { ...config, agents: { [agent]: {} } })).toBeNull()
  })
  // NOVAMACSEND1209: no platform branch; on darwin the interpreter rule and the version probe decide, as on Linux
  // (the real probe on a root-owned, symlinked and writable node: email-send-gate-script-exception.test.ts).
  it('on darwin follows the same rule: a trusted runtime matches, an untrusted one does not', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    try {
      Object.defineProperty(process, 'platform', { value: 'darwin' })
      setNodeVersionProbeOverride(() => 'v22.22.2')
      expect(match(command)).not.toBeNull()
      setNodeVersionProbeOverride(() => null) // the probe refuses a symlinked or writable node: no version
      expect(match(command)).toBeNull()
    } finally { Object.defineProperty(process, 'platform', platform) }
  })
})

describe('gateDecision with selfGated', () => {
  // Without the grant the command goes to the normal judges, and the script judge denies it: the sender
  // script stands behind node options (--permission and its grants), and the judge reads the script there
  // too since the interpreter-options fix #3374 (email-send-gate-interpreter-options.test.ts). #3369 review,
  // point 2: that fix had to land first, because before it this same run was not denied at all.
  it('red control: without the grant the run is denied as a script send', () => {
    expect(decide(command, {})).toEqual({ deny: true, kind: 'script-send' })
    expect(decide(command, config, 'other-agent')).toEqual({ deny: true, kind: 'script-send' })
    expect(decide(command, { ...config, agents: { [agent]: {} } })).toEqual({ deny: true, kind: 'script-send' })
  })
  it('passes the selfGated run without a recipient or approval-binding check', () => {
    expect(decide(command)).toEqual({ deny: false, kind: 'self-gated-script' })
  })
  it('reads the grant from the install file through the default reader', () => {
    file.content = JSON.stringify(config)
    expect(gateDecision('Bash', { command }, () => true, process.cwd(), agent)).toEqual({ deny: false, kind: 'self-gated-script' })
    file.content = JSON.stringify({ agents: { [agent]: { invalid: true } }, ...config })
    expect(gateDecision('Bash', { command }, () => true, process.cwd(), agent).kind).not.toBe('self-gated-script')
  })
  it('a refused shape falls through to the normal judges', () => {
    expect(decide(`node --permission ${grants} ${script} send --code 1 --code 2`).kind).not.toBe('self-gated-script')
    expect(decide(`node --permission ${grants} ${script} send --to someone@example.invalid`).kind).not.toBe('self-gated-script')
  })
  it('a selfGated grant does not turn into a send exception', () => {
    expect(agentScriptException(command, agent, config)).toBeNull()
  })
})

describe('gateDecision with selfGated and the email_send autonomy level', () => {
  // SELFGATEDLEVEL1 (Szotasz #3369 review, point 3): a selfGated grant follows the
  // email_send autonomy level like an "agents" grant does (owner decision 2026-11-17):
  // at level 1 (signal-only) there is no send; 2 and 3 keep the pinned-script pass.
  const lvl = (level: number) => () => level
  it('level 1 (signal-only) denies the selfGated run', () => {
    expect(gateDecision('Bash', { command }, () => true, process.cwd(), agent, () => config, lvl(1)))
      .toEqual({ deny: true, kind: 'self-gated-level-1' })
  })
  it('level 2 and level 3 keep the selfGated pass', () => {
    expect(gateDecision('Bash', { command }, () => true, process.cwd(), agent, () => config, lvl(2)))
      .toEqual({ deny: false, kind: 'self-gated-script' })
    expect(gateDecision('Bash', { command }, () => true, process.cwd(), agent, () => config, lvl(3)))
      .toEqual({ deny: false, kind: 'self-gated-script' })
  })
  it('readEmailSendLevel clamps and falls back like email-approval-gate.py', () => {
    autonomy.content = JSON.stringify({ categories: [{ key: 'email_send', level: 3, maxLevel: 1 }] })
    expect(readEmailSendLevel()).toBe(1)
    autonomy.content = JSON.stringify({ categories: [{ key: 'email_send', level: 7 }] })
    expect(readEmailSendLevel()).toBe(3)
    autonomy.content = JSON.stringify({ categories: [{ key: 'email_send', level: 'two' }] })
    expect(readEmailSendLevel()).toBe(2)
    autonomy.content = JSON.stringify({ categories: [] })
    expect(readEmailSendLevel()).toBe(2)
    autonomy.content = 'not json'
    expect(readEmailSendLevel()).toBe(2)
  })
  it('readEmailSendLevel mirrors python int() edge semantics (bool, null, blank, fractional, numeric strings)', () => {
    const lvlOf = (level: unknown) => {
      autonomy.content = JSON.stringify({ categories: [{ key: 'email_send', level }] })
      return readEmailSendLevel()
    }
    // int(None)/int("")/int(" ") raise in python -> fail-closed 2
    expect(lvlOf(null)).toBe(2)
    expect(lvlOf('')).toBe(2)
    expect(lvlOf(' ')).toBe(2)
    expect(lvlOf(2.5)).toBe(2)
    expect(lvlOf('2.5')).toBe(2)
    // python int() TRUNCATES finite floats: int(0.5)==0 -> clamped to 1
    expect(lvlOf(0.5)).toBe(1)
    expect(lvlOf(-2.7)).toBe(1)
    expect(lvlOf(3.9)).toBe(3)
    // int(True)==1, int(False)==0 -> clamped to 1 by max(1, ...)
    expect(lvlOf(true)).toBe(1)
    expect(lvlOf(false)).toBe(1)
    // numeric strings convert like python int("2")
    expect(lvlOf('2')).toBe(2)
    expect(lvlOf(' +2 ')).toBe(2)
    expect(lvlOf('-2')).toBe(1)
    expect(lvlOf('1_0')).toBe(3)
    expect(lvlOf([2])).toBe(2)
    expect(lvlOf({})).toBe(2)
  })
  it('readEmailSendLevel clamps maxLevel booleans like python isinstance(True, int)', () => {
    autonomy.content = JSON.stringify({ categories: [{ key: 'email_send', level: 3, maxLevel: true }] })
    expect(readEmailSendLevel()).toBe(1)
    autonomy.content = JSON.stringify({ categories: [{ key: 'email_send', level: 3, maxLevel: false }] })
    expect(readEmailSendLevel()).toBe(1)
    // non-integer maxLevel is ignored by python isinstance -> no clamp
    autonomy.content = JSON.stringify({ categories: [{ key: 'email_send', level: 3, maxLevel: 2.5 }] })
    expect(readEmailSendLevel()).toBe(3)
    autonomy.content = JSON.stringify({ categories: [{ key: 'email_send', level: 3, maxLevel: '1' }] })
    expect(readEmailSendLevel()).toBe(3)
    // Documented stricter divergence: JSON.parse cannot tell 2.0 from 2, so a float maxLevel clamps here (python: 3).
    autonomy.content = '{"categories": [{"key": "email_send", "level": 3, "maxLevel": 2.0}]}'
    expect(readEmailSendLevel()).toBe(2)
    autonomy.content = '{"categories": [{"key": "email_send", "level": 3, "maxLevel": 1.0}]}'
    expect(readEmailSendLevel()).toBe(1)
  })
  it('readEmailSendLevel reads python int() strings: Unicode decimal digits and python whitespace', () => {
    const lvlOf = (level: string) => {
      autonomy.content = JSON.stringify({ categories: [{ key: 'email_send', level }] })
      return readEmailSendLevel()
    }
    expect(lvlOf('١')).toBe(1) // ARABIC-INDIC DIGIT ONE: int() == 1
    expect(lvlOf('１')).toBe(1) // FULLWIDTH DIGIT ONE
    expect(lvlOf('\u{1d7cf}')).toBe(1) // MATHEMATICAL BOLD DIGIT ONE (inside a 50-digit run)
    expect(lvlOf('\u{1d7f7}')).toBe(1) // MATHEMATICAL MONOSPACE DIGIT ONE (last set of that run)
    expect(lvlOf('-١')).toBe(1)
    expect(lvlOf('٢')).toBe(2)
    expect(lvlOf('１２')).toBe(3) // 12
    expect(lvlOf('١_٢')).toBe(3) // underscore between digits
    expect(lvlOf('\x851')).toBe(1) // NEXT LINE is python whitespace
    expect(lvlOf('1\x85')).toBe(1)
    expect(lvlOf('　1')).toBe(1)
    expect(lvlOf('\uFEFF1')).toBe(2) // BOM is not python whitespace: int() raises
    expect(lvlOf('\x1f1')).toBe(2) // ASCII \x1c-\x1f are not stripped by int() either
    expect(lvlOf('¹')).toBe(2) // SUPERSCRIPT ONE is a digit but not decimal (No): int() raises
  })
  it('readEmailSendLevel accepts python json NaN/Infinity tokens outside strings', () => {
    autonomy.content = '{"x": NaN, "y": [-Infinity, Infinity], "categories": [{"key": "email_send", "level": 1}]}'
    expect(readEmailSendLevel()).toBe(1)
    autonomy.content = '{"x": "NaN \\" Infinity", "categories": [{"key": "email_send", "level": 1}]}'
    expect(readEmailSendLevel()).toBe(1)
    autonomy.content = '{"categories": [{"key": "email_send", "level": NaN}]}'
    expect(readEmailSendLevel()).toBe(2) // int(nan) raises
    autonomy.content = '{"categories": [{"key": "email_send", "level": 1, "maxLevel": -NaN}]}'
    expect(readEmailSendLevel()).toBe(2) // not a python json token: the whole read fails
  })
  // JSON.parse rounds an integer literal of 309+ digits to +-Infinity; python json keeps the exact int.
  const huge = '1' + '0'.repeat(309)
  it('readEmailSendLevel: a level integer literal beyond the double range clamps to 1 like python, and the gate denies', () => {
    file.content = JSON.stringify(config)
    autonomy.content = `{"categories": [{"key": "email_send", "level": -${huge}}]}`
    expect(readEmailSendLevel()).toBe(1) // python: max(1, min(3, -10**309)) == 1
    expect(gateDecision('Bash', { command }, () => true, process.cwd(), agent).kind).toBe('self-gated-level-1')
  })
  it('readEmailSendLevel: a maxLevel integer literal beyond the double range clamps to 1 like python, and the gate denies', () => {
    file.content = JSON.stringify(config)
    autonomy.content = `{"categories": [{"key": "email_send", "level": 3, "maxLevel": -${huge}}]}`
    expect(readEmailSendLevel()).toBe(1) // python: isinstance(mx, int), min(3, -10**309) -> 1
    expect(gateDecision('Bash', { command }, () => true, process.cwd(), agent).kind).toBe('self-gated-level-1')
  })
  it('readEmailSendLevel: a positive integer literal beyond the double range reads 3 and clamps nothing', () => {
    autonomy.content = `{"categories": [{"key": "email_send", "level": ${huge}}]}`
    expect(readEmailSendLevel()).toBe(3) // python: max(1, min(3, 10**309)) == 3
    autonomy.content = `{"categories": [{"key": "email_send", "level": 2, "maxLevel": ${huge}}]}`
    expect(readEmailSendLevel()).toBe(2) // python: min(2, 10**309) == 2
  })
  it('readEmailSendLevel: a float literal beyond the double range is the documented difference (python: int(float inf) raises, a float maxLevel is not an int)', () => {
    autonomy.content = '{"categories": [{"key": "email_send", "level": -1e400}]}'
    expect(readEmailSendLevel()).toBe(1) // python 2: stricter here
    autonomy.content = '{"categories": [{"key": "email_send", "level": 1e400}]}'
    expect(readEmailSendLevel()).toBe(3) // python 2: both allow
    autonomy.content = '{"categories": [{"key": "email_send", "level": 3, "maxLevel": -1e400}]}'
    expect(readEmailSendLevel()).toBe(1) // python 3: stricter here
  })
  it('reads the level from the install file through the default reader', () => {
    file.content = JSON.stringify(config)
    autonomy.content = JSON.stringify({ categories: [{ key: 'email_send', level: 1 }] })
    expect(gateDecision('Bash', { command }, () => true, process.cwd(), agent).kind).toBe('self-gated-level-1')
    autonomy.content = JSON.stringify({ categories: [{ key: 'email_send', level: 3, maxLevel: 1 }] })
    expect(gateDecision('Bash', { command }, () => true, process.cwd(), agent).kind).toBe('self-gated-level-1')
    autonomy.content = '{}'
    expect(gateDecision('Bash', { command }, () => true, process.cwd(), agent).kind).toBe('self-gated-script')
  })
})
