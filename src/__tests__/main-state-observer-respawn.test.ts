// MAINSTATEOBSRESPAWN1222: every main respawn carries the agent-state-observer mod that channels.sh loads when .env has
// MAIN_AGENT_STATE_OBSERVER=1 (MAINSTATEOBS1212). Before: the three in-process respawns (buildMainSessionRespawnCmd)
// and the two out-of-process ones (channel-watchdog.sh, stuck-modal-guard.sh) rebuilt the launch command without it,
// so the mod was gone after the first recovery. Covered here:
//   - mainAgentStateObserverLaunchEnv: the same decision and text as the sub-agent prefix;
//   - buildMainSessionRespawnCmd: the prefix once, right after MARVEEN_MAIN_SESSION_ID, and nothing when absent;
//   - mainStateObserverRespawnEnv: reads a throwaway project root's .env byte-exactly, measures the CLI only for 1,
//     never throws;
//   - scripts/main-state-observer-env.sh, run in bash against a stub node writing to fd 3;
//   - the two shell call sites, cut out of the real scripts and executed, plus source pins; the three in-process call
//     sites, counted, each deciding the prefix before its reaps (review on #3761).
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  mainAgentStateObserverLaunchEnv,
  stateObserverLaunchEnv,
  STATE_OBSERVER_PLUGIN_DIR,
  STATE_OBSERVER_STATE_DIR,
} from '../web/state-observer.js'
import { shSingleQuote } from '../web/agent-process.js'
import { buildMainSessionRespawnCmd, mainStateObserverRespawnEnv } from '../web/channel-monitor.js'
import { mainConfigDecisionForTest } from '../web/main-config-decision.js'

const REPO = process.cwd()
const read = (rel: string) => readFileSync(join(REPO, rel), 'utf8')
const HELPER = join(REPO, 'scripts', 'main-state-observer-env.sh')

let root: string
beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'mainobs-respawn-')) })
afterAll(() => { rmSync(root, { recursive: true, force: true }) })

// ---------------------------------------------------------------------------------------------------------------
// a) mainAgentStateObserverLaunchEnv
// ---------------------------------------------------------------------------------------------------------------
describe('mainAgentStateObserverLaunchEnv', () => {
  const on = { flag: '1' as string | undefined, installedCli: '2.1.300' as string | null, mainAgentId: 'alfa' }

  it('on (flag 1, CLI at or above 2.1.287): exactly the sub-agent prefix for the main agent id', () => {
    for (const installedCli of ['2.1.287', '2.1.300']) {
      const env = mainAgentStateObserverLaunchEnv({ ...on, installedCli }, shSingleQuote)
      expect(env, installedCli).toBe(stateObserverLaunchEnv(true, 'alfa', shSingleQuote))
      expect(env).toBe(
        `export CLAUDE_CODE_PLUGIN_DIRS=${shSingleQuote(STATE_OBSERVER_PLUGIN_DIR)} MARVEEN_AGENT_ID='alfa' MARVEEN_STATE_OBSERVER_DIR=${shSingleQuote(STATE_OBSERVER_STATE_DIR)} && `,
      )
    }
  })

  it('passes the plugin and state dirs through', () => {
    expect(mainAgentStateObserverLaunchEnv(on, shSingleQuote, '/p', '/s')).toBe(stateObserverLaunchEnv(true, 'alfa', shSingleQuote, '/p', '/s'))
    expect(mainAgentStateObserverLaunchEnv(on, shSingleQuote, '/p', '/s')).toBe("export CLAUDE_CODE_PLUGIN_DIRS='/p' MARVEEN_AGENT_ID='alfa' MARVEEN_STATE_OBSERVER_DIR='/s' && ")
  })

  it("flag not the literal 1 ('0', '1\\r', ' 1', '', undefined, 'true'): ''", () => {
    for (const flag of ['0', '1\r', ' 1', '1 ', '', undefined, 'true']) {
      expect(mainAgentStateObserverLaunchEnv({ ...on, flag }, shSingleQuote), JSON.stringify(flag)).toBe('')
    }
  })

  it("CLI below the floor or unmeasured: ''", () => {
    for (const installedCli of ['2.1.286', '2.1.200', null]) {
      expect(mainAgentStateObserverLaunchEnv({ ...on, installedCli }, shSingleQuote), String(installedCli)).toBe('')
    }
  })

  it("an empty main agent id: '' even when everything else is on", () => {
    expect(mainAgentStateObserverLaunchEnv({ ...on, mainAgentId: '' }, shSingleQuote)).toBe('')
  })

  it('quotes a hostile id into one inert word', () => {
    const env = mainAgentStateObserverLaunchEnv({ ...on, mainAgentId: "a'; touch x; echo '" }, shSingleQuote)
    const r = spawnSync('bash', ['-c', `${env} printf '%s' "$MARVEEN_AGENT_ID"`], { encoding: 'utf8' })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe("a'; touch x; echo '")
  })
})

// ---------------------------------------------------------------------------------------------------------------
// b) buildMainSessionRespawnCmd
// ---------------------------------------------------------------------------------------------------------------
describe('buildMainSessionRespawnCmd: stateObserverEnv', () => {
  const PREFIX = "export CLAUDE_CODE_PLUGIN_DIRS='/x/plugins/agent-state-observer' MARVEEN_AGENT_ID='alfa' MARVEEN_STATE_OBSERVER_DIR='/x/store/mod-state' && "
  const CORE = PREFIX.replace(/ && $/, '')
  const build = (extra: Record<string, unknown> = {}) => buildMainSessionRespawnCmd({
    claudePath: '/usr/local/bin/claude',
    pluginId: 'telegram@claude-plugins-official',
    model: 'claude-opus-5-5',
    config: mainConfigDecisionForTest(),
    channelStateEnv: { name: 'TELEGRAM_STATE_DIR', dir: '/opt/marveen/.claude/channels/telegram' },
    continueSession: false,
    mainAgentId: 'alfa',
    ...extra,
  } as never)

  it('the prefix exactly once, directly after the MARVEEN_MAIN_SESSION_ID export, before claude', () => {
    const cmd = build({ stateObserverEnv: PREFIX })
    expect(cmd.split('CLAUDE_CODE_PLUGIN_DIRS=').length - 1).toBe(1)
    expect(cmd).toContain(`&& export MARVEEN_MAIN_SESSION_ID='alfa' && ${CORE} && export MCP_SERVER_CONNECTION_BATCH_SIZE=`)
    expect(cmd.indexOf(CORE)).toBeLessThan(cmd.indexOf('/usr/local/bin/claude'))
  })

  it('no doubled && (the trailing && of the helper text is dropped), also when the value has none', () => {
    for (const v of [PREFIX, CORE]) {
      const cmd = build({ stateObserverEnv: v })
      expect(cmd, v).not.toMatch(/&&\s*&&/)
      expect(cmd, v).toContain(`${CORE} && export MCP_SERVER_CONNECTION_BATCH_SIZE=`)
    }
  })

  it("'' or absent: byte-identical to the command without the field", () => {
    const without = build()
    expect(without).not.toContain('CLAUDE_CODE_PLUGIN_DIRS')
    expect(build({ stateObserverEnv: '' })).toBe(without)
    expect(build({ stateObserverEnv: undefined })).toBe(without)
  })

  it('the only difference with the field set is the one inserted segment', () => {
    expect(build({ stateObserverEnv: PREFIX }).replace(` && ${CORE}`, '')).toBe(build())
  })

  it('in a bash pane the prefix lands in the environment next to MARVEEN_MAIN_SESSION_ID', () => {
    const cmd = build({ stateObserverEnv: PREFIX })
    // run the export chain up to (not including) the MCP exports: PATH, state dir, main id, observer
    const chain = cmd.slice(0, cmd.indexOf(' && export MCP_SERVER_CONNECTION_BATCH_SIZE='))
    const r = spawnSync('bash', ['-c', `${chain} && printf '%s|%s|%s|%s' "$MARVEEN_MAIN_SESSION_ID" "$CLAUDE_CODE_PLUGIN_DIRS" "$MARVEEN_AGENT_ID" "$MARVEEN_STATE_OBSERVER_DIR"`],
      { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: root } })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe('alfa|/x/plugins/agent-state-observer|alfa|/x/store/mod-state')
  })
})

// ---------------------------------------------------------------------------------------------------------------
// c) mainStateObserverRespawnEnv on a throwaway project root
// ---------------------------------------------------------------------------------------------------------------
describe('mainStateObserverRespawnEnv (throwaway project root, never the live .env)', () => {
  let n = 0
  function proj(env: string | null): string {
    const dir = join(root, `proj-${++n}`)
    mkdirSync(dir, { recursive: true })
    if (env !== null) writeFileSync(join(dir, '.env'), env)
    return dir
  }
  const expected = (id: string) => stateObserverLaunchEnv(true, id, shSingleQuote)

  it("flag 1 and a CLI above the floor: the prefix with the .env's MAIN_AGENT_ID, the CLI measured once", () => {
    const cli = vi.fn(() => '2.1.300')
    expect(mainStateObserverRespawnEnv(proj('MAIN_AGENT_ID=alfa\nMAIN_AGENT_STATE_OBSERVER=1\n'), cli)).toBe(expected('alfa'))
    expect(cli).toHaveBeenCalledTimes(1)
  })

  it("the floor itself (2.1.287) loads", () => {
    expect(mainStateObserverRespawnEnv(proj('MAIN_AGENT_ID=alfa\nMAIN_AGENT_STATE_OBSERVER=1\n'), () => '2.1.287')).toBe(expected('alfa'))
  })

  it("flag missing, 0, empty, or no .env at all: '' and the CLI is NOT measured", () => {
    for (const env of ['MAIN_AGENT_ID=alfa\n', 'MAIN_AGENT_ID=alfa\nMAIN_AGENT_STATE_OBSERVER=0\n', 'MAIN_AGENT_STATE_OBSERVER=\n', 'MAIN_AGENT_STATE_OBSERVER=true\n', null]) {
      const cli = vi.fn(() => '2.1.300')
      expect(mainStateObserverRespawnEnv(proj(env), cli), String(env)).toBe('')
      expect(cli, String(env)).not.toHaveBeenCalled()
    }
  })

  it("a CRLF-saved .env (1\\r) or a padded 1: '' (byte-exact, as channels.sh's grep|cut), CLI not measured", () => {
    for (const env of ['MAIN_AGENT_ID=alfa\r\nMAIN_AGENT_STATE_OBSERVER=1\r\n', 'MAIN_AGENT_STATE_OBSERVER= 1\n', 'MAIN_AGENT_STATE_OBSERVER=1 \n']) {
      const cli = vi.fn(() => '2.1.300')
      expect(mainStateObserverRespawnEnv(proj(env), cli), JSON.stringify(env)).toBe('')
      expect(cli).not.toHaveBeenCalled()
    }
  })

  it("CLI unmeasurable (null) or below the floor: ''", () => {
    for (const v of [null, '2.1.200', '2.1.286']) {
      expect(mainStateObserverRespawnEnv(proj('MAIN_AGENT_ID=alfa\nMAIN_AGENT_STATE_OBSERVER=1\n'), () => v), String(v)).toBe('')
    }
  })

  it('no MAIN_AGENT_ID, or an empty one: marveen', () => {
    expect(mainStateObserverRespawnEnv(proj('MAIN_AGENT_STATE_OBSERVER=1\n'), () => '2.1.300')).toBe(expected('marveen'))
    expect(mainStateObserverRespawnEnv(proj('MAIN_AGENT_ID=\nMAIN_AGENT_STATE_OBSERVER=1\n'), () => '2.1.300')).toBe(expected('marveen'))
  })

  it('the first MAIN_AGENT_STATE_OBSERVER line wins (as grep | head -1)', () => {
    expect(mainStateObserverRespawnEnv(proj('MAIN_AGENT_STATE_OBSERVER=0\nMAIN_AGENT_STATE_OBSERVER=1\n'), () => '2.1.300')).toBe('')
    expect(mainStateObserverRespawnEnv(proj('MAIN_AGENT_STATE_OBSERVER=1\nMAIN_AGENT_STATE_OBSERVER=0\n'), () => '2.1.300')).toBe(expected('marveen'))
  })

  it("a throwing CLI measure: '' and nothing thrown", () => {
    const p = proj('MAIN_AGENT_ID=alfa\nMAIN_AGENT_STATE_OBSERVER=1\n')
    expect(() => mainStateObserverRespawnEnv(p, () => { throw new Error('spawn claude ENOENT') })).not.toThrow()
    expect(mainStateObserverRespawnEnv(p, () => { throw new Error('spawn claude ENOENT') })).toBe('')
  })

  it('its output fed to the builder gives the prefix once, after the main id', () => {
    const env = mainStateObserverRespawnEnv(proj('MAIN_AGENT_ID=alfa\nMAIN_AGENT_STATE_OBSERVER=1\n'), () => '2.1.300')
    const cmd = buildMainSessionRespawnCmd({
      claudePath: '/c', pluginId: 'telegram@claude-plugins-official', model: 'm', config: mainConfigDecisionForTest(),
      channelStateEnv: { name: 'TELEGRAM_STATE_DIR', dir: '/s' }, continueSession: false, mainAgentId: 'alfa', stateObserverEnv: env,
    } as never)
    expect(cmd).toContain(`&& export MARVEEN_MAIN_SESSION_ID='alfa' && ${env.replace(/ && $/, '')} && export MCP_`)
  })
})

// ---------------------------------------------------------------------------------------------------------------
// d) scripts/main-state-observer-env.sh, run in bash against a stub node
// ---------------------------------------------------------------------------------------------------------------
const GOOD = "export CLAUDE_CODE_PLUGIN_DIRS='/x/plugins/agent-state-observer' MARVEEN_AGENT_ID='alfa' MARVEEN_STATE_OBSERVER_DIR='/x/store/mod-state' && "

/** A stand-in install: the two files the helper checks for (empty), the real helper, a stub node that records its
 *  arguments to $STUB_ARGS, writes noise to stdout and stderr, and $STUB_OUT to fd 3, then exits $STUB_RC. */
function install(name: string, opts: { dist?: boolean; mjs?: boolean; helper?: boolean; env?: string | null } = {}): string {
  const dir = join(root, name)
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  mkdirSync(join(dir, 'dist', 'web'), { recursive: true })
  mkdirSync(join(dir, 'store'), { recursive: true })
  if (opts.dist !== false) writeFileSync(join(dir, 'dist', 'web', 'state-observer.js'), '')
  if (opts.mjs !== false) writeFileSync(join(dir, 'scripts', 'main-agent-state-observer.mjs'), '')
  if (opts.helper !== false) writeFileSync(join(dir, 'scripts', 'main-state-observer-env.sh'), readFileSync(HELPER))
  if (opts.env !== undefined && opts.env !== null) writeFileSync(join(dir, '.env'), opts.env)
  writeFileSync(join(dir, 'node-stub'),
    '#!/bin/sh\nprintf \'%s|%s\\n\' "$MARVEEN_CONTRACT_FD" "$*" > "$STUB_ARGS"\necho noise-on-stdout\necho noise-on-stderr >&2\nprintf \'%s\' "$STUB_OUT" >&3\nexit "${STUB_RC:-0}"\n',
    { mode: 0o755 })
  return dir
}

function runHelper(dir: string, a: { node?: string; flag: string; id?: string; claude?: string; log?: string; out?: string; rc?: string }) {
  const log = a.log ?? join(dir, 'store', 'channels-failures.log')
  const args = join(dir, 'stub-args')
  rmSync(args, { force: true })
  if (existsSync(join(dir, 'store'))) writeFileSync(join(dir, 'store', 'channels-failures.log'), '')
  const r = spawnSync('bash', ['-c', 'set -u; . "$1"; out="$(main_state_observer_env "$2" "$3" "$4" "$5" "$6" "$7")"; rc=$?; printf \'%s|%s\' "$rc" "$out"',
    'x', HELPER, dir, a.node ?? join(dir, 'node-stub'), a.flag, a.id ?? 'alfa', a.claude ?? '/x/claude', log],
    { encoding: 'utf8', env: { ...process.env, STUB_OUT: a.out ?? GOOD, STUB_ARGS: args, STUB_RC: a.rc ?? '0' } })
  const sep = r.stdout.indexOf('|')
  return {
    status: r.status,
    rc: Number(r.stdout.slice(0, sep)),
    out: r.stdout.slice(sep + 1),
    log: (() => { try { return readFileSync(log, 'utf8') } catch { return '' } })(),
    ran: existsSync(args),
    args: existsSync(args) ? readFileSync(args, 'utf8') : '',
  }
}

describe('main_state_observer_env (scripts/main-state-observer-env.sh, in bash)', () => {
  it('a valid prefix on fd 3: printed as is, rc 0; node got fd 3, the flag, the id and the claude binary', () => {
    const dir = install('ok')
    const r = runHelper(dir, { flag: '1' })
    expect(r.status).toBe(0)
    expect(r.rc).toBe(0)
    expect(r.out).toBe(GOOD)
    expect(r.args).toBe(`3|${join(dir, 'scripts', 'main-agent-state-observer.mjs')} 1 alfa /x/claude\n`)
  })

  it("node's stdout and stderr go to the log, never into the prefix", () => {
    const r = runHelper(install('noise'), { flag: '1' })
    expect(r.out).toBe(GOOD)
    expect(r.log).toContain('noise-on-stdout')
    expect(r.log).toContain('noise-on-stderr')
  })

  it('an empty main agent id is passed as marveen', () => {
    expect(runHelper(install('noid'), { flag: '1', id: '' }).args).toMatch(/ 1 marveen \/x\/claude\n$/)
  })

  it('two lines, or ; | & or a backtick between the prefix and the trailing &&: nothing, a WARN line, rc 0', () => {
    const dir = install('bad')
    for (const bad of [
      GOOD + '\n' + GOOD,
      "export CLAUDE_CODE_PLUGIN_DIRS='/x'\nrm -rf / && ",
      'export CLAUDE_CODE_PLUGIN_DIRS=x; echo INJ && ',
      'export CLAUDE_CODE_PLUGIN_DIRS=x | cat && ',
      'export CLAUDE_CODE_PLUGIN_DIRS=x & touch y && ',
      'export CLAUDE_CODE_PLUGIN_DIRS=`id` && ',
    ]) {
      const r = runHelper(dir, { flag: '1', out: bad })
      expect(r.rc, bad).toBe(0)
      expect(r.out, bad).toBe('')
      expect(r.log, bad).toMatch(/WARN main-agent-state-observer\.mjs printed a multi-line or command-separator value/)
    }
  })

  it('an unexpected value (wrong head, no trailing &&): nothing, a WARN line, rc 0', () => {
    const dir = install('unexpected')
    for (const bad of ['rm -rf /', "export CLAUDE_CODE_PLUGIN_DIRS='/x'", "export FOO='/x' && "]) {
      const r = runHelper(dir, { flag: '1', out: bad })
      expect(r.rc, bad).toBe(0)
      expect(r.out, bad).toBe('')
      expect(r.log, bad).toMatch(/WARN main-agent-state-observer\.mjs printed an unexpected value/)
    }
  })

  it('the helper prints nothing (or fails): nothing, no helper log line, rc 0', () => {
    const dir = install('empty')
    const r = runHelper(dir, { flag: '1', out: '' })
    expect(r).toMatchObject({ rc: 0, out: '', ran: true })
    expect(r.log).not.toMatch(/main-state-observer-env:/)
    const f = runHelper(dir, { flag: '1', out: '', rc: '3' })
    expect(f).toMatchObject({ rc: 0, out: '' })
  })

  it('flag not the literal 1: nothing, no log, rc 0, and node is NOT run', () => {
    const dir = install('off')
    for (const flag of ['', '0', '1\r', ' 1', 'true']) {
      const r = runHelper(dir, { flag })
      expect(r, JSON.stringify(flag)).toMatchObject({ rc: 0, out: '', ran: false, log: '' })
    }
  })

  it('no node, no dist, or no helper script: nothing, an "observer skipped" line, rc 0, node not run', () => {
    const cases: Array<[string, string | undefined]> = [
      ['no-node', ''],
      ['no-dist', undefined],
      ['no-mjs', undefined],
    ]
    for (const [name, node] of cases) {
      const dir = install(name, { dist: name !== 'no-dist', mjs: name !== 'no-mjs' })
      const r = runHelper(dir, { flag: '1', ...(node !== undefined ? { node } : {}) })
      expect(r, name).toMatchObject({ rc: 0, out: '', ran: false })
      expect(r.log, name).toMatch(/MAIN_AGENT_STATE_OBSERVER=1 but node or the dist build is missing -- observer skipped/)
    }
  })

  it('an unwritable log path still gives rc 0 and nothing', () => {
    const dir = install('nolog', { dist: false })
    const r = runHelper(dir, { flag: '1', log: join(dir, 'missing-dir', 'x.log') })
    expect(r).toMatchObject({ status: 0, rc: 0, out: '' })
  })
})

// The real helper chain, end to end: the shell helper -> the REAL scripts/main-agent-state-observer.mjs -> the REAL
// state-observer.ts (transpiled), on a real node; its output must equal the in-process prefix for the same dirs.
describe('parity: the shell path and the in-process path give the same text', () => {
  it('main_state_observer_env with the real .mjs == mainAgentStateObserverLaunchEnv', async () => {
    const ts = (await import('typescript')).default
    const proj = join(root, 'parity')
    mkdirSync(join(proj, 'scripts'), { recursive: true })
    mkdirSync(join(proj, 'dist', 'web'), { recursive: true })
    mkdirSync(join(proj, 'store'), { recursive: true })
    writeFileSync(join(proj, 'package.json'), '{"type":"module"}')
    writeFileSync(join(proj, 'scripts', 'main-agent-state-observer.mjs'), readFileSync(join(REPO, 'scripts', 'main-agent-state-observer.mjs')))
    const tr = (from: string, to: string) => writeFileSync(to, ts.transpileModule(read(from), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText)
    tr('src/web/state-observer.ts', join(proj, 'dist', 'web', 'state-observer.js'))
    tr('src/claude-cli-support.ts', join(proj, 'dist', 'claude-cli-support.js'))
    writeFileSync(join(proj, 'dist', 'config.js'), `export const PROJECT_ROOT = ${JSON.stringify(proj)}\nexport const STORE_DIR = ${JSON.stringify(join(proj, 'store'))}\n`)
    const log = join(proj, 'store', 'channels-failures.log')
    const run = (cli: string, id: string) => spawnSync('bash', ['-c', 'set -u; . "$1"; printf \'%s\' "$(main_state_observer_env "$2" "$3" 1 "$4" /nonexistent/claude "$5")"',
      'x', HELPER, proj, process.execPath, id, log], { encoding: 'utf8', env: { ...process.env, MARVEEN_CLAUDE_CLI_VERSION: cli } })
    for (const id of ['alfa', 'marveen', "o'brien"]) {
      const r = run('2.1.300', id)
      expect(r.status, r.stderr).toBe(0)
      expect(r.stdout, id).toBe(mainAgentStateObserverLaunchEnv({ flag: '1', installedCli: '2.1.300', mainAgentId: id }, shSingleQuote,
        join(proj, 'plugins', 'agent-state-observer'), join(proj, 'store', 'mod-state')))
      expect(r.stdout, id).not.toBe('')
    }
    expect(run('2.1.200', 'alfa').stdout).toBe('')
  })
})

// ---------------------------------------------------------------------------------------------------------------
// e) the call sites: the two shell launchers (executed and pinned) and the three in-process respawns (counted)
// ---------------------------------------------------------------------------------------------------------------
const SOURCE_LINE = '. "$INSTALL_DIR/scripts/main-state-observer-env.sh" 2>/dev/null || main_state_observer_env() { :; }'

function quoteFn(sh: string): string {
  const q = sh.split('\n').find((l) => l.startsWith('sh_single_quote() '))
  expect(q).toBeDefined()
  return q!
}

/** The script lines from the first line containing `from` through the first later line containing `to`. */
function cut(sh: string, from: string, to: string): string {
  const lines = sh.split('\n')
  const a = lines.findIndex((l) => l.includes(from))
  expect(a, from).toBeGreaterThan(-1)
  const b = lines.findIndex((l, i) => i > a && l.includes(to))
  expect(b, to).toBeGreaterThan(a)
  return lines.slice(a, b + 1).join('\n')
}

function evalPrefix(prefix: string): string {
  const r = spawnSync('bash', ['-c', `${prefix} printf '%s|%s|%s' "$MARVEEN_MAIN_SESSION_ID" "\${CLAUDE_CODE_PLUGIN_DIRS-<unset>}" "\${MARVEEN_AGENT_ID-<unset>}"`],
    { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } })
  expect(r.status, r.stderr).toBe(0)
  return r.stdout
}

describe('channel-watchdog.sh: the observer step, executed from the script text', () => {
  const rel = 'scripts/channel-watchdog.sh'
  const sh = read(rel)
  const snippet = cut(sh, 'STATE_DIR_ENV="${STATE_DIR_ENV}export MARVEEN_MAIN_SESSION_ID=', '$(main_state_observer_env ')

  function run(dir: string, out = GOOD) {
    const args = join(dir, 'stub-args')
    rmSync(args, { force: true })
    const script = `set -u\n${quoteFn(sh)}\nINSTALL_DIR=${JSON.stringify(dir)}; NODE_BIN=${JSON.stringify(join(dir, 'node-stub'))}; CLAUDE=/x/claude; STORE="$INSTALL_DIR/store"; _GZ_MAIN_ID=alfa\nSTATE_DIR_ENV="export TELEGRAM_STATE_DIR='/s' && "\n${snippet}\nprintf '%s' "$STATE_DIR_ENV"`
    const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, STUB_OUT: out, STUB_ARGS: args } })
    expect(r.status, r.stderr).toBe(0)
    return { out: r.stdout, ran: existsSync(args), args: existsSync(args) ? readFileSync(args, 'utf8') : '' }
  }

  it('flag 1: STATE_DIR_ENV ends main id + the prefix, and a pane gets both', () => {
    const dir = install('wd-on', { env: 'MAIN_AGENT_ID=alfa\nMAIN_AGENT_STATE_OBSERVER=1\n' })
    const r = run(dir)
    expect(r.out).toBe(`export TELEGRAM_STATE_DIR='/s' && export MARVEEN_MAIN_SESSION_ID='alfa' && ${GOOD}`)
    expect(r.args).toMatch(/ 1 alfa \/x\/claude\n$/)
    expect(evalPrefix(r.out)).toBe('alfa|/x/plugins/agent-state-observer|alfa')
  })

  it('flag absent, 0, or CRLF: STATE_DIR_ENV as before and node not run', () => {
    for (const env of ['MAIN_AGENT_ID=alfa\n', 'MAIN_AGENT_STATE_OBSERVER=0\n', 'MAIN_AGENT_STATE_OBSERVER=1\r\n', null]) {
      const dir = install(`wd-off-${Math.random().toString(36).slice(2)}`, { env })
      const r = run(dir)
      expect(r.out, String(env)).toBe(`export TELEGRAM_STATE_DIR='/s' && export MARVEEN_MAIN_SESSION_ID='alfa' && `)
      expect(r.ran, String(env)).toBe(false)
    }
  })

  it('a half-updated tree without the helper file: as before, no error under set -u', () => {
    const dir = install('wd-nohelper', { helper: false, env: 'MAIN_AGENT_STATE_OBSERVER=1\n' })
    const r = run(dir)
    expect(r.out).toBe(`export TELEGRAM_STATE_DIR='/s' && export MARVEEN_MAIN_SESSION_ID='alfa' && `)
    expect(r.ran).toBe(false)
  })

  it('source pins: sourced with a no-op fallback, after the main id, before the RESPAWN_CMD that carries STATE_DIR_ENV before claude', () => {
    expect(sh).toContain(SOURCE_LINE)
    const id = sh.indexOf('STATE_DIR_ENV="${STATE_DIR_ENV}export MARVEEN_MAIN_SESSION_ID=')
    const call = sh.indexOf('STATE_DIR_ENV="${STATE_DIR_ENV}$(main_state_observer_env "$INSTALL_DIR" "$NODE_BIN" "$_SO_FLAG" "${_GZ_MAIN_ID:-marveen}" "$CLAUDE" "$STORE/channels-failures.log")"')
    const respawn = sh.indexOf('\nRESPAWN_CMD=')
    expect(id).toBeGreaterThan(-1)
    expect(call).toBeGreaterThan(id)
    expect(sh.indexOf(SOURCE_LINE)).toBeGreaterThan(id)
    expect(sh.indexOf(SOURCE_LINE)).toBeLessThan(call)
    expect(respawn).toBeGreaterThan(call)
    expect(sh.slice(call, respawn)).not.toMatch(/^\s*STATE_DIR_ENV="?"?\s*$/m)
    const line = sh.slice(respawn + 1).split('\n')[0]
    expect(line.indexOf('${STATE_DIR_ENV}')).toBeGreaterThan(-1)
    expect(line.indexOf('${STATE_DIR_ENV}')).toBeLessThan(line.indexOf('$CLAUDE --dangerously'))
    expect(sh.split('main_state_observer_env "$INSTALL_DIR"').length - 1).toBe(1)
  })
})

describe('stuck-modal-guard.sh: the observer step, executed from the script text', () => {
  const rel = 'scripts/stuck-modal-guard.sh'
  const sh = read(rel)
  const snippet = cut(sh, 'local MAIN_ID_ENV', '$(main_state_observer_env ')

  function run(dir: string, out = GOOD) {
    const args = join(dir, 'stub-args')
    rmSync(args, { force: true })
    const script = `set -u\n${quoteFn(sh)}\nINSTALL_DIR=${JSON.stringify(dir)}; NODE_BIN=${JSON.stringify(join(dir, 'node-stub'))}; CLAUDE=/x/claude; STORE="$INSTALL_DIR/store"; _gz_main=alfa\ng() {\n${snippet}\nprintf '%s' "$MAIN_ID_ENV"\n}\ng`
    const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, STUB_OUT: out, STUB_ARGS: args } })
    expect(r.status, r.stderr).toBe(0)
    return { out: r.stdout, ran: existsSync(args), args: existsSync(args) ? readFileSync(args, 'utf8') : '' }
  }

  it('flag 1: MAIN_ID_ENV is main id + the prefix, and a pane gets both', () => {
    const dir = install('smg-on', { env: 'MAIN_AGENT_ID=alfa\nMAIN_AGENT_STATE_OBSERVER=1\n' })
    const r = run(dir)
    expect(r.out).toBe(`export MARVEEN_MAIN_SESSION_ID='alfa' && ${GOOD}`)
    expect(r.args).toMatch(/ 1 alfa \/x\/claude\n$/)
    expect(evalPrefix(r.out)).toBe('alfa|/x/plugins/agent-state-observer|alfa')
  })

  it('flag absent, 0, or CRLF: MAIN_ID_ENV as before and node not run', () => {
    for (const env of ['MAIN_AGENT_ID=alfa\n', 'MAIN_AGENT_STATE_OBSERVER=0\n', 'MAIN_AGENT_STATE_OBSERVER=1\r\n', null]) {
      const dir = install(`smg-off-${Math.random().toString(36).slice(2)}`, { env })
      const r = run(dir)
      expect(r.out, String(env)).toBe(`export MARVEEN_MAIN_SESSION_ID='alfa' && `)
      expect(r.ran, String(env)).toBe(false)
    }
  })

  it('a half-updated tree without the helper file: as before, no error under set -u', () => {
    const dir = install('smg-nohelper', { helper: false, env: 'MAIN_AGENT_STATE_OBSERVER=1\n' })
    const r = run(dir)
    expect(r.out).toBe(`export MARVEEN_MAIN_SESSION_ID='alfa' && `)
    expect(r.ran).toBe(false)
  })

  it('source pins: sourced with a no-op fallback, after the main id, before the RESPAWN_CMD that carries MAIN_ID_ENV before claude', () => {
    expect(sh).toContain(SOURCE_LINE)
    const id = sh.indexOf('MAIN_ID_ENV="export MARVEEN_MAIN_SESSION_ID=')
    const call = sh.indexOf('MAIN_ID_ENV="${MAIN_ID_ENV}$(main_state_observer_env "$INSTALL_DIR" "$NODE_BIN" "$_so_flag" "${_gz_main:-marveen}" "$CLAUDE" "$STORE/channels-failures.log")"')
    const respawn = sh.indexOf('local RESPAWN_CMD=')
    expect(id).toBeGreaterThan(-1)
    expect(call).toBeGreaterThan(id)
    expect(sh.indexOf(SOURCE_LINE)).toBeGreaterThan(id)
    expect(sh.indexOf(SOURCE_LINE)).toBeLessThan(call)
    expect(respawn).toBeGreaterThan(call)
    const line = sh.slice(respawn).split('\n')[0]
    expect(line.indexOf('${MAIN_ID_ENV}')).toBeGreaterThan(-1)
    expect(line.indexOf('${MAIN_ID_ENV}')).toBeLessThan(line.indexOf('$CLAUDE_Q --dangerously'))
    expect(sh.split('main_state_observer_env "$INSTALL_DIR"').length - 1).toBe(1)
  })
})

describe('channel-monitor.ts: all three in-process respawns pass the observer prefix', () => {
  const src = read('src/web/channel-monitor.ts')

  /** The argument object of each buildMainSessionRespawnCmd({ ... }) call, brace-matched. */
  function calls(): string[] {
    const out: string[] = []
    let at = src.indexOf('buildMainSessionRespawnCmd({')
    while (at !== -1) {
      const open = src.indexOf('{', at)
      let depth = 0
      let i = open
      for (; i < src.length; i++) {
        if (src[i] === '{') depth++
        else if (src[i] === '}' && --depth === 0) break
      }
      out.push(src.slice(open, i + 1))
      at = src.indexOf('buildMainSessionRespawnCmd({', i)
    }
    return out
  }

  it('three call sites, each passing the stateObserverEnv decided before it', () => {
    const c = calls()
    expect(c).toHaveLength(3)
    for (const body of c) expect(body).toMatch(/^\s*stateObserverEnv,$/m)
    expect(src.match(/const stateObserverEnv = mainStateObserverRespawnEnv\(\)/g)?.length).toBe(3)
    expect(src.match(/mainStateObserverRespawnEnv\(\)/g)?.length).toBe(3)
  })

  // Review on #3761: with the flag on and the CLI-version cache expired the decision runs `claude --version`
  // synchronously (up to 10 s). It is taken next to the config and custom provider decisions, before the reaps that
  // stop the running main agent, so a slow CLI does not lengthen the outage.
  /** The body of the named function, up to its closing brace at column 0. */
  function fnBody(name: string): string {
    const start = src.search(new RegExp(`\\n(?:export )?(?:async )?function ${name}\\(`))
    expect(start, `${name} not found`).toBeGreaterThan(-1)
    const end = src.indexOf('\n}\n', start + 1)
    expect(end, `${name}: closing brace not found`).toBeGreaterThan(start)
    return src.slice(start, end)
  }

  for (const [name, reaps] of [
    ['respawnMainSessionFresh', true],
    ['resumeMarveenSession', true],
    ['respawnMarveenSessionFresh', false],
  ] as const) {
    it(`${name}: the observer decision comes right after the custom provider decision, before ${reaps ? 'the reaps and ' : ''}the command`, () => {
      const body = fnBody(name)
      const decide = 'const stateObserverEnv = mainStateObserverRespawnEnv()'
      expect(body.split(decide)).toHaveLength(2)
      const at = body.indexOf(decide)
      const provider = body.indexOf('const customProviderEnv = mainCustomProviderLaunchEnv(')
      expect(provider).toBeGreaterThan(-1)
      expect(at).toBeGreaterThan(provider)
      // only comment lines between the two decisions
      expect(body.slice(provider, at).split('\n').slice(1).filter((l) => l.trim() && !l.trim().startsWith('//'))).toEqual([])
      for (const reap of ['reapChannelOrphans(', 'reapDetachedChannelClaudes(']) {
        const r = body.indexOf(reap)
        if (reaps) expect(r, `${name} calls ${reap}`).toBeGreaterThan(at)
        else expect(r, `${name} has no ${reap}`).toBe(-1)
      }
      expect(body.indexOf('buildMainSessionRespawnCmd({')).toBeGreaterThan(at)
    })
  }

  it('the builder inserts it right after the MARVEEN_MAIN_SESSION_ID line', () => {
    const id = src.indexOf('`&& export MARVEEN_MAIN_SESSION_ID=${shSingleQuote(')
    const obs = src.indexOf("...(opts.stateObserverEnv ? [`&& ${opts.stateObserverEnv.replace(/ && $/, '')}`] : []),")
    expect(id).toBeGreaterThan(-1)
    expect(obs).toBeGreaterThan(id)
    // only a comment line between them
    expect(src.slice(id, obs).split('\n').slice(1).filter((l) => l.trim() && !l.trim().startsWith('//'))).toEqual([])
  })
})
