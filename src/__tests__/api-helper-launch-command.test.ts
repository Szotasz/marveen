// Refs #3486, PR 3497: synthetic executables only; no OS identity changes or remote calls.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { build, transform } from 'esbuild'
import { apiHelperLaunchPrefix } from '../web/api-helper-launch-command.js'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'api-helper-launch-command-')))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
const readText = (path: string): string | undefined => { try { return readFileSync(path, 'utf8') } catch { return undefined } }
const sh = (command: string, env: NodeJS.ProcessEnv = {}, cwd?: string) =>
  spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env }, ...(cwd ? { cwd } : {}) })

function withRuntime<T>(runtime: string, fn: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process, 'execPath')!
  Object.defineProperty(process, 'execPath', { ...original, value: runtime })
  try { return fn() } finally { Object.defineProperty(process, 'execPath', original) }
}

it.each([
  { host: null, runAsUser: 'synthetic-user' },
  { host: 'synthetic.invalid' },
  { host: 'synthetic.invalid', runAsUser: 'synthetic-user' },
])('allows the CLI marker with inaccessible router runtime for target %j', target => {
  const runtime = join(root, 'private node')
  writeFileSync(runtime, '#!/bin/sh\nexit 0\n', { mode: 0o600 })
  const marker = join(root, 'cli-marker')
  const cli = `printf launched > ${quote(marker)}`
  expect(spawnSync('/bin/sh', ['-c', cli]).status).toBe(0)
  expect(existsSync(marker)).toBe(true)
  rmSync(marker)

  const prefix = withRuntime(runtime, () => apiHelperLaunchPrefix(root, 'worker', '', '/synthetic/claude', target, join(root, 'CLAUDE.md')))
  const result = spawnSync('/bin/sh', ['-c', prefix + cli], { encoding: 'utf8' })
  expect(result.status, result.stderr).toBe(0)
  expect(existsSync(marker)).toBe(true)
  expect(prefix).toBe('')
})

it('agent-process passes the actual tmux target after unconditional fallback restoration', () => {
  const source = readFileSync(join(import.meta.dirname, '../web/agent-process.ts'), 'utf8')
  expect(source).toContain("apiHelperLaunchPrefix(PROJECT_ROOT, name, apiHelperFlags, claudeBin(), startTarget, name === MAIN_AGENT_ID ? join(PROJECT_ROOT, 'CLAUDE.md') : join(agentDir(name), 'CLAUDE.md'))}${claudeBin()} ${apiHelperFlags}")
  const targetAt = source.indexOf('const startTarget = agentTmuxTarget(name)')
  const commandAt = source.indexOf('const buildLaunchCmd = ')
  expect(source.indexOf('ensureApiHelperSection(name)')).toBeLessThan(targetAt)
  const scaffoldAt = source.indexOf('rewriteAgentClaudeMdOnStart(name, profile)')
  expect(scaffoldAt).toBeGreaterThan(0)
  expect(scaffoldAt).toBeLessThan(targetAt)
  expect(targetAt).toBeLessThan(commandAt)
  expect(source).toContain("runTmux(startTarget, ['new-session', '-d', '-s', session, buildLaunchCmd(dir)]")
  expect(source).toContain("['new-session', '-d', '-s', session, buildLaunchCmd(fallbackCwd)]")
  expect(source).toContain("const umaskPrefix = startTarget.runAsUser ? 'umask 002 && ' : ''")
})

it('channel-monitor passes the main agent root CLAUDE.md to the same prefix', () => {
  const source = readFileSync(join(import.meta.dirname, '../web/channel-monitor.ts'), 'utf8')
  expect(source).toContain("apiHelperLaunchPrefix(PROJECT_ROOT, opts.mainAgentId ?? MAIN_AGENT_ID, helperFlags, opts.claudePath, undefined, join(PROJECT_ROOT, 'CLAUDE.md')), opts.claudePath,")
})


it('the shell scripts build the same brace group around the preflight', () => {
  // Each script's own launch line: the preflight call it writes, and the group it must build around it.
  // scripts/watchdog.sh relaunches a sub-agent inside a double-quoted `CMD` string, so its quotes are escaped
  // (`\"`) and its restore path (the relaunched agent's own file) is its own.
  const call = '{ node $(sh_single_quote "$INSTALL_DIR/dist/web/api-helper-launch.js")'
  const group = '|| node $(sh_single_quote "$INSTALL_DIR/scripts/api-helper-restore.cjs") $(sh_single_quote "$INSTALL_DIR/CLAUDE.md") || :; } && $CLAUDE'
  const WATCHDOG_CALL = '{ node \\"$INSTALL_DIR/dist/web/api-helper-launch.js\\"'
  const WATCHDOG_GROUP = '|| node \\"$INSTALL_DIR/scripts/api-helper-restore.cjs\\" \\"$AGENT_DIR/CLAUDE.md\\" || :; } && ${CLAUDE_BIN}'
  for (const [file, count, callText, groupText] of [
    ['channel-watchdog.sh', 1, call, group],
    ['stuck-modal-guard.sh', 1, call, group],
    ['channels.sh', 2, call, group],
    ['watchdog.sh', 1, WATCHDOG_CALL, WATCHDOG_GROUP],
  ] as const) {
    const source = readFileSync(join(import.meta.dirname, '../../scripts', file), 'utf8')
    expect(source.split(groupText).length - 1, file).toBe(count)
    expect(source.split(callText).length - 1, file).toBe(count)
    expect(source).not.toContain('could not run and its restore script failed too')
  }
  // The fatal form is gone: no script joins its CLI to the preflight with a plain `&&`, and each preflight call
  // is written once per launch line.
  const watchdog = readFileSync(join(import.meta.dirname, '../../scripts', 'watchdog.sh'), 'utf8')
  expect(watchdog).not.toContain('--unsupported-watchdog-launch &&')
  expect(watchdog.split('dist/web/api-helper-launch.js').length - 1).toBe(1)
})

it('the prefix is the preflight, the restore script and a fall-through inside one brace group', () => {
  const prefix = apiHelperLaunchPrefix('/r', 'a', '--x', '/c', undefined, '/r/CLAUDE.md')
  expect(prefix).toBe(`{ ${quote(process.execPath)} '/r/dist/web/api-helper-launch.js' 'a' '/c' --x || ${quote(process.execPath)} '/r/scripts/api-helper-restore.cjs' '/r/CLAUDE.md' || :; } && `)
})

// ---- The launch paths, run for real ------------------------------------------------------
// PR 3497. Every sink that carries the preflight is run the way a pane runs it, against a
// stand-in install: the REAL preflight source (compiled here), the REAL receipt module
// (compiled here, called by the stand-in scaffold) and the REAL restore script of scripts/.
// The CLI does with its guidance what the real one does: it loads CLAUDE.md from its working
// directory. It records that text and its argv, and the tests read both.

const REPO = process.cwd()
const FLAGS = "--dangerously-skip-permissions --settings '/synthetic/settings file.json' --model 'synthetic model'"
const EXPECTED_ARGS = ['--dangerously-skip-permissions', '--settings', '/synthetic/settings file.json', '--model', 'synthetic model']
const MAIN = 'synthetic-main'
// The receipt's location, a literal contract: <install>/store/api-helper-restore/<sha256 of the CLAUDE.md real path>.json
const receiptOf = (projectRoot: string, file: string) =>
  join(projectRoot, 'store', 'api-helper-restore', createHash('sha256').update(realpathSync(file)).digest('hex') + '.json')
// The scaffold's generated-block markers (the receipt and the restore script work on these).
const BEGIN = '<!-- BEGIN GENERATED: api-helper (auto-generated, do not edit by hand) -->'
const END = '<!-- END GENERATED: api-helper -->'
const SETUP_PASSED = "printf 'SETUP-RAN-AND-PASSED\\n' && "
const SETUP_FAILED = 'false && '
const MESSAGE = 'api-helper: the preflight could not run; the complete inline Dashboard guidance was put back from the receipt ('
const compiled: { preflight?: string; receipt?: string } = {}
const installs: string[] = []
beforeAll(async () => {
  compiled.preflight = (await transform(readFileSync(join(REPO, 'src/web/api-helper-launch.ts'), 'utf8'), { loader: 'ts', format: 'esm', target: 'node22' })).code
  const out = await build({
    entryPoints: [join(REPO, 'src/web/api-helper-restore-receipt.ts')], bundle: true, platform: 'node', format: 'esm', packages: 'external', write: false,
  })
  compiled.receipt = out.outputFiles[0].text
})
afterAll(() => {
  for (const dir of installs) {
    // The node_modules link goes first, by itself: its target is the repository's.
    try { if (lstatSync(join(dir, 'node_modules')).isSymbolicLink()) unlinkSync(join(dir, 'node_modules')) } catch { /* none */ }
    rmSync(dir, { recursive: true, force: true })
  }
})

/** The complete inline text, as the start-time scaffold leaves it (with a hand-inserted line). */
function fullBody(agent: string, home: string): string {
  const helper = `bash ${quote(join(home, 'scripts', 'marveen-api.sh'))}`
  return [
    '## Dashboard calls: the helper (this OVERRIDES the curl recipes)',
    'COMPLETE LINE: every dashboard call goes through one helper.',
    '```bash',
    `${helper} memory-search ${agent} KULCSSZO --category warm`,
    '```',
    '- COMPLETE LINE: add the `--strict` switch for an absence claim.',
    '- Exit code: 0 = all right; 1 = the server returned an error; 2 = bad call or no token.',
  ].join('\n')
}
const SHORT = ['## Dashboard calls: the helper (this OVERRIDES the curl recipes)', 'Recipes and error handling: read `/synthetic/docs/rules/api-helper.en.md` when needed.'].join('\n')
/** The owner's text around the generated block, whose body is `\n<body>\n`. */
const claudeMd = (body: string): string =>
  ['# Agent', '', 'Owner intro: keep this line byte for byte.', '', BEGIN, body, END, '', '## Hand-written rules', 'Hand-written closing line.', ''].join('\n')

interface StandIn { projectRoot: string; capture: string; cli: string }
function standIn(name: string, parent: string = tmpdir()): StandIn {
  const projectRoot = mkdtempSync(join(parent, `api-helper-launch-${name.replace(/\W+/g, '-')}-`))
  installs.push(projectRoot)
  const capture = join(projectRoot, 'capture')
  for (const dir of ['capture', 'dist/web', 'scripts']) mkdirSync(join(projectRoot, dir), { recursive: true })
  writeFileSync(join(projectRoot, 'package.json'), '{"type":"module"}\n')
  // The compiled receipt module keeps its npm imports external: resolve them in the repository's node_modules.
  symlinkSync(join(REPO, 'node_modules'), join(projectRoot, 'node_modules'))
  writeFileSync(join(projectRoot, 'scripts', 'api-helper-restore.cjs'), readFileSync(join(REPO, 'scripts', 'api-helper-restore.cjs'), 'utf8'))
  writeFileSync(join(projectRoot, 'dist/web/api-helper-launch.js'), compiled.preflight!)
  writeFileSync(join(projectRoot, 'dist/web/api-helper-restore-receipt.js'), compiled.receipt!)
  writeFileSync(join(projectRoot, 'dist/config.js'), 'export const PROJECT_ROOT = process.env.SYNTHETIC_PROJECT_ROOT\n')
  // The stand-in scaffold shortens the generated block, then records the receipt like the real one.
  writeFileSync(join(projectRoot, 'dist/web/agent-scaffold.js'), [
    "import { readFileSync, writeFileSync, appendFileSync } from 'node:fs'",
    "import { join } from 'node:path'",
    "import { recordApiHelperRestoreReceipt } from './api-helper-restore-receipt.js'",
    'export function ensureApiHelperSection(name, launch) {',
    '  if (!launch) return',
    "  appendFileSync(process.env.TRACE, 'preflight\\n')",
    '  if (!process.env.SYNTHETIC_SHORTEN) return',
    '  const file = process.env.SYNTHETIC_CLAUDE_MD',
    "  const text = readFileSync(file, 'utf8')",
    "  const full = '\\n' + readFileSync(file + '.complete', 'utf8') + '\\n'",
    "  const short = '\\n' + readFileSync(file + '.short', 'utf8') + '\\n'",
    "  if (!text.includes(full)) throw new Error('synthetic scaffold: no complete block to shorten')",
    '  writeFileSync(file, text.replace(full, () => short))',
    "  recordApiHelperRestoreReceipt(join(process.env.SYNTHETIC_PROJECT_ROOT, 'store'), file, full, short)",
    '}',
  ].join('\n'))
  const cli = join(projectRoot, 'synthetic-claude')
  writeFileSync(cli, [
    '#!/bin/sh',
    'if [ "${1:-}" = --version ]; then echo synthetic; exit 0; fi',
    'cat "$PWD/CLAUDE.md" > "$TRACE.input"',
    "printf 'cli\\n' >> \"$TRACE\"",
    'printf "%s\\0" "$@" > "$TRACE.args"',
    'exit "${SYNTHETIC_CLI_EXIT:-0}"',
  ].join('\n'), { mode: 0o700 })
  return { projectRoot, capture, cli }
}

/** A launch sink is one place that starts the CLI: the shell command a pane runs, which is
 * setup, preflight, then the CLI with its flags. `setup` stands for the script's env-export
 * slot right before the preflight. */
interface Sink {
  name: string
  /** The agent it launches: its id, its CLAUDE.md, the directory the CLI starts in. */
  target: (i: StandIn) => { agent: string; file: string; cwd: string }
  build: (i: StandIn, setup: string) => string
}
const scriptLines = (file: string) => readFileSync(join(REPO, 'scripts', file), 'utf8').split('\n')
const shQuoteDef = (file: string) => scriptLines(file).find(l => l.startsWith('sh_single_quote()'))!

/** A shell sink is the shipped script's own command line, evaluated for real with the launch
 * variables set the way the script sets them. `evaluate` receives the line(s) and returns what
 * the script hands to the shell (for channels.sh: what it hands to tmux). */
function shellSink(name: string, file: string, cwdOf: (i: StandIn) => string, vars: (i: StandIn, cli: string, setup: string) => Record<string, string>, evaluate: (lines: string[]) => { line: string; after: string }): Sink {
  return {
    name,
    target: i => ({ agent: MAIN, file: join(i.projectRoot, 'CLAUDE.md'), cwd: cwdOf(i) }),
    build: (i, setup) => {
      const out = join(i.capture, `command-${Math.random().toString(36).slice(2)}`)
      // tmux is a stand-in that records the command it was given (channels.sh starts through it).
      writeFileSync(join(root, 'tmux'), '#!/bin/bash\nprintf "%s" "${@: -1}" > "$CAPTURED_FILE"\n', { mode: 0o700 })
      const { line, after } = evaluate(scriptLines(file))
      const script = [
        `export PATH=${quote(root)}:$PATH CAPTURED_FILE=${quote(out)} OUT=${quote(`${out}.txt`)} MAIN_AGENT_ID=${MAIN} MODEL_FLAG="--model 'synthetic model'"`,
        ...Object.entries({ INSTALL_DIR: i.projectRoot, ...vars(i, i.cli, setup) }).map(([k, v]) => `export ${k}=${quote(v)}`),
        shQuoteDef(file),
        'eval "$LINE"',
        'printf "%s" "$CAPTURED" > "$OUT"',
      ].join('\n') + '\n'
      const result = spawnSync('/bin/bash', ['-c', script], { encoding: 'utf8', env: { PATH: process.env.PATH, LINE: `${line}\n${after}` } })
      expect(result.status, result.stderr).toBe(0)
      return readFileSync(`${out}.txt`, 'utf8')
    },
  }
}
const ENV_SLOTS = { AUTH_PANE_ENV: '', STATE_DIR_ENV: '', MCP_BATCH_ENV: '', CFG_ENV: '', CUSTOM_PROVIDER_ENV: '', GROMZO_ENV: '', _AKM_ENV_UNSET: '', STATE_ENV_VAR: 'SYNTHETIC_STATE', SESSION: 'synthetic-session', FLEET_VENV_PREFIX: '', PANE_AUTH_SRC: '', GROMZO_NA_STEP: '' }
const CHANNELS_VARS = (i: StandIn, cli: string, setup: string) => ({
  ...ENV_SLOTS, CLAUDE: cli, CHANNELS_ARG: '', EXTRA_SETTINGS_FLAG: " --settings '/synthetic/settings file.json'",
  AUTH_POST_ENV: setup, TMUX: 'tmux', _CHANNELS_STARTDIR: join(i.projectRoot, 'start dir'),
})
const mainTarget = (i: StandIn) => ({ agent: MAIN, file: join(i.projectRoot, 'CLAUDE.md'), cwd: i.projectRoot })
const SINKS: Sink[] = [
  {
    // agent-process.ts: a sub-agent in its own directory, its own CLAUDE.md, the real tmux target.
    name: 'agent-process',
    target: i => ({ agent: 'worker', file: join(i.projectRoot, 'agents', 'worker', 'CLAUDE.md'), cwd: join(i.projectRoot, 'agents', 'worker') }),
    build: (i, setup) => `${setup}${apiHelperLaunchPrefix(i.projectRoot, 'worker', FLAGS, i.cli, { host: null }, join(i.projectRoot, 'agents', 'worker', 'CLAUDE.md'))}${i.cli} ${FLAGS}`,
  },
  {
    // channel-monitor.ts: the main agent's respawn, the same prefix without a tmux target.
    name: 'channel-monitor',
    target: mainTarget,
    build: (i, setup) => `${setup}${apiHelperLaunchPrefix(i.projectRoot, MAIN, FLAGS, i.cli, undefined, join(i.projectRoot, 'CLAUDE.md'))}${i.cli} ${FLAGS}`,
  },
]
// channels.sh: the cold launch (from INSTALL_DIR) and the launch from the fallback start
// directory, whose CLAUDE.md is a link to the main agent's file.
for (const [nth, name, fromStartDir] of [[0, 'channels.sh cold launch', false], [1, 'channels.sh fallback start dir', true]] as const) {
  SINKS.push(shellSink(name, 'channels.sh',
    i => (fromStartDir ? join(i.projectRoot, 'start dir') : i.projectRoot),
    (i, cli, setup) => CHANNELS_VARS(i, cli, setup),
    lines => {
      const at = lines.findIndex((l, index) => l.includes('dist/web/api-helper-launch.js') && lines.slice(0, index).filter(x => x.includes('dist/web/api-helper-launch.js')).length === nth)
      // The line before carries `env -u ... $TMUX new-session ... -c "<dir>" \`.
      // channels.sh hands its command to tmux: the stand-in recorded it in CAPTURED_FILE.
      return { line: `${lines[at - 1]}\n${lines[at]}`, after: 'CAPTURED="$(cat "$CAPTURED_FILE" 2>/dev/null)"' }
    }))
}
// channel-watchdog.sh and stuck-modal-guard.sh: their RESPAWN_CMD, assigned as the script does.
for (const [name, file, cliVar, settings, chan] of [
  ['channel-watchdog.sh', 'channel-watchdog.sh', 'CLAUDE', 'EXTRA_SETTINGS_FLAG', 'CHANNELS_ARG'],
  ['stuck-modal-guard.sh', 'stuck-modal-guard.sh', 'CLAUDE_Q', 'SETTINGS_FLAG', 'CHAN_ARG'],
] as const) {
  SINKS.push(shellSink(name, file, i => i.projectRoot, (i, cli, setup) => ({
    ...ENV_SLOTS, INSTALL_DIR: i.projectRoot, [cliVar]: cli, MODEL_FLAG: "--model 'synthetic model'", [settings]: " --settings '/synthetic/settings file.json'", [chan]: '',
    CFG_ENV: '', PANE_AUTH_POST: setup, MAIN_AGENT_ID: MAIN,
  }), lines => ({ line: lines.find(l => l.includes('RESPAWN_CMD=') && l.includes('dist/web/api-helper-launch.js'))!.replace(/^\s*local\s+/, '').trimEnd(), after: 'CAPTURED="$RESPAWN_CMD"' })))
}
const WATCHDOG_ARGS = ['--dangerously-skip-permissions', '--model', 'synthetic model', '--channels', 'plugin:synthetic@claude-plugins-official']
// scripts/watchdog.sh: the cron watchdog's sub-agent relaunch. `CMD` is what the script hands to `tmux new-session`.
// Its switch `--unsupported-watchdog-launch` is one the preflight does not model, so the preflight there never
// shortens: the order of a healthy launch is `cli` only. It has its own cases below, so it stays out of SINK_NAMES.
const watchdogSink: Sink = {
  name: 'watchdog.sh',
  target: i => ({ agent: 'worker', file: join(i.projectRoot, 'agents', 'worker', 'CLAUDE.md'), cwd: join(i.projectRoot, 'agents', 'worker') }),
  build: (i, setup) => {
    const out = join(i.capture, `command-${Math.random().toString(36).slice(2)}`)
    const line = scriptLines('watchdog.sh').find(l => l.startsWith('  CMD="') && l.includes('dist/web/api-helper-launch.js'))!
    const vars: Record<string, string> = {
      ISO_ENV: setup, FLEET_VENV_PREFIX: '', STATE_ENV_VAR: 'SYNTHETIC_STATE', CHAN_DIR: join(i.capture, 'chan'),
      CODE_MODE_ENV: '', AGENT_DIR: join(i.projectRoot, 'agents', 'worker') + '/', INSTALL_DIR: i.projectRoot,
      AGENT_ID: 'worker', CLAUDE_BIN: i.cli, MODEL: 'synthetic model', AGENT_PROVIDER: 'synthetic', SANDBOX_FLAG: '',
    }
    const script = [
      `OUT=${quote(`${out}.txt`)}`,
      ...Object.entries(vars).map(([k, v]) => `export ${k}=${quote(v)}`),
      'eval "$LINE"',
      'printf "%s" "$CMD" > "$OUT"',
    ].join('\n') + '\n'
    const r = spawnSync('/bin/bash', ['-c', script], { encoding: 'utf8', env: { PATH: process.env.PATH, LINE: line } })
    expect(r.status, r.stderr).toBe(0)
    return readFileSync(`${out}.txt`, 'utf8')
  },
}
SINKS.push(watchdogSink)
const SINK_NAMES = SINKS.filter(s => s !== watchdogSink).map(s => s.name)

interface Launch { status: number | null; stdout: string; stderr: string; command: string; ran: boolean; args: string[]; input: string | undefined; order: string }

/** A stand-in install wired to one sink. */
function rig(sinkName: string) {
  const sink = SINKS.find(s => s.name === sinkName)!
  const i = standIn(sinkName)
  const target = sink.target(i)
  mkdirSync(target.cwd, { recursive: true })
  if (join(target.cwd, 'CLAUDE.md') !== target.file) symlinkSync(target.file, join(target.cwd, 'CLAUDE.md'))
  mkdirSync(join(target.file, '..'), { recursive: true })
  const full = fullBody(target.agent, i.projectRoot)
  const texts = { complete: claudeMd(full), shortened: claudeMd(SHORT) }
  // The receipt's name hashes the file's real path: the file stands before it is computed.
  writeFileSync(target.file, texts.complete)
  const receipt = receiptOf(i.projectRoot, target.file)
  let n = 0
  const run = (o: { setup?: string; shorten?: boolean; cliExit?: number } = {}): Launch => {
    const trace = join(i.capture, `trace-${n++}`)
    const command = sink.build(i, o.setup ?? '')
    const r = sh(`cd ${quote(target.cwd)} && ${command}`, {
      TRACE: trace, SYNTHETIC_CLAUDE_MD: target.file, SYNTHETIC_PROJECT_ROOT: i.projectRoot, SYNTHETIC_CLI_EXIT: String(o.cliExit ?? 0),
      ...(o.shorten ? { SYNTHETIC_SHORTEN: '1' } : {}),
    })
    return {
      status: r.status, stdout: r.stdout, stderr: r.stderr, command, ran: existsSync(trace), order: readText(trace) ?? '',
      args: (readText(`${trace}.args`) ?? '').split('\0').filter(Boolean), input: readText(`${trace}.input`),
    }
  }
  /** `complete`: the start-time scaffold's file. `shortened`: a healthy preflight ran once (its receipt is the real one).
   * `shortened-no-receipt`: the shortened block without any receipt. */
  const state = (s: 'complete' | 'shortened' | 'shortened-no-receipt') => {
    rmSync(receipt, { force: true })
    writeFileSync(target.file, texts.complete)
    writeFileSync(`${target.file}.complete`, full)
    writeFileSync(`${target.file}.short`, SHORT)
    if (s === 'shortened') {
      const first = run({ shorten: true })
      expect(first.order, `${first.stderr}\n${first.stdout}`).toBe('preflight\ncli\n')
      expect(readFileSync(target.file, 'utf8')).toBe(texts.shortened)
      expect(existsSync(receipt), first.stderr).toBe(true)
    } else if (s === 'shortened-no-receipt') writeFileSync(target.file, texts.shortened)
  }
  const breakPreflight = (how: 'nonzero' | 'missing-preflight' | 'missing-both') => {
    if (how === 'nonzero') { writeFileSync(join(i.projectRoot, 'dist/web/api-helper-launch.js'), "process.stderr.write('synthetic preflight failure\\n'); process.exit(42)\n"); return }
    rmSync(join(i.projectRoot, 'dist/web/api-helper-launch.js'))
    if (how === 'missing-both') {
      rmSync(join(i.projectRoot, 'dist/web/agent-scaffold.js'))
      rmSync(join(i.projectRoot, 'dist/web/api-helper-restore-receipt.js'))
    }
  }
  return { i, target, receipt, texts, state, run, breakPreflight, file: target.file }
}

/** The shortened block with a real receipt beside the file, the way a healthy dashboard start leaves it: the
 * stand-in scaffold's own recording call, made directly. `rig().state()` cannot make this state for a sink whose
 * preflight never shortens. */
function shortenedWithReceipt(i: StandIn, agent: string, file: string) {
  mkdirSync(join(file, '..'), { recursive: true })
  const body = fullBody(agent, i.projectRoot)
  writeFileSync(file, claudeMd(body))
  writeFileSync(`${file}.complete`, body)
  writeFileSync(`${file}.short`, SHORT)
  const helper = join(i.projectRoot, 'dist', 'web', 'shorten-like-the-dashboard.mjs')
  // Like the stand-in scaffold: the receipt records the generated block's body (`\n<body>\n`), not the whole file.
  writeFileSync(helper, [
    "import { readFileSync, writeFileSync } from 'node:fs'",
    "import { join } from 'node:path'",
    "import { recordApiHelperRestoreReceipt } from './api-helper-restore-receipt.js'",
    'const file = process.argv[2]',
    "const text = readFileSync(file, 'utf8')",
    "const full = '\\n' + readFileSync(file + '.complete', 'utf8') + '\\n'",
    "const short = '\\n' + readFileSync(file + '.short', 'utf8') + '\\n'",
    'writeFileSync(file, text.replace(full, () => short))',
    "recordApiHelperRestoreReceipt(join(process.env.SYNTHETIC_PROJECT_ROOT, 'store'), file, full, short)",
  ].join('\n'))
  const r = sh(`node ${quote(helper)} ${quote(file)}`, { SYNTHETIC_PROJECT_ROOT: i.projectRoot })
  expect(r.status, r.stderr).toBe(0)
  expect(existsSync(receiptOf(i.projectRoot, file)), r.stderr).toBe(true)
  expect(readFileSync(file, 'utf8')).toBe(claudeMd(SHORT))
}

describe.each(SINK_NAMES)('launch sink %s', name => {
  it('a: successful preflight: the CLI starts right after it with the same flags, the file keeps its decision, no restore', () => {
    const t = rig(name)
    t.state('complete')
    const r = t.run({ setup: SETUP_PASSED, shorten: true })
    expect(r.order, `${r.stderr}\n${r.stdout}\n${r.command}`).toBe('preflight\ncli\n')
    expect(r.args).toEqual(EXPECTED_ARGS)
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('SETUP-RAN-AND-PASSED')
    expect(r.stderr).not.toContain('api-helper:')
    expect(r.input).toBe(t.texts.shortened)
    expect(readFileSync(t.file, 'utf8')).toBe(t.texts.shortened)
    expect(JSON.parse(readFileSync(t.receipt, 'utf8'))).toEqual({ version: 1, path: realpathSync(t.file), short: `\n${SHORT}\n`, full: `\n${fullBody(t.target.agent, t.i.projectRoot)}\n` })
  })

  it.each([
    ['b: a missing preflight', 'missing-preflight'],
    ['c: a nonzero preflight', 'nonzero'],
    ['d: a missing preflight and scaffold', 'missing-both'],
  ] as const)('%s after an earlier shortening: the CLI starts on the complete text, with its own exit code', (_label, how) => {
    const t = rig(name)
    t.state('shortened')
    t.breakPreflight(how)
    const r = t.run({ cliExit: 7 })
    expect(r.order).toBe('cli\n')
    expect(r.args).toEqual(EXPECTED_ARGS)
    expect(r.status).toBe(7)
    expect(r.input, `${r.stderr}\n${r.command}`).toBe(t.texts.complete)
    expect(readFileSync(t.file, 'utf8')).toBe(t.texts.complete)
    expect(r.stderr).toContain(MESSAGE)
  })

  it('e: the complete text already there: the file stays byte for byte and the CLI starts', () => {
    const t = rig(name)
    t.state('complete')
    t.breakPreflight('missing-both')
    const r = t.run()
    expect(r.order).toBe('cli\n')
    expect(r.args).toEqual(EXPECTED_ARGS)
    expect(r.input).toBe(t.texts.complete)
    expect(readFileSync(t.file, 'utf8')).toBe(t.texts.complete)
    expect(r.stderr).not.toContain(MESSAGE)
  })

  // Declared limit (review R1, B1), not a guarantee: without a receipt the shortened guidance stays for this
  // launch: a block the code shortened before the receipt existed, or a receipt the scaffold could not write.
  // The restore script loads nothing but Node's builtins, so it cannot generate the complete text itself.
  it('f (declared limit): no receipt and a shortened block: left as it is, the CLI still starts with the shortened guidance', () => {
    const t = rig(name)
    t.state('shortened-no-receipt')
    t.breakPreflight('missing-both')
    const r = t.run()
    expect(r.order).toBe('cli\n')
    expect(r.status).toBe(0)
    expect(r.input).toBe(t.texts.shortened)
    expect(readFileSync(t.file, 'utf8')).toBe(t.texts.shortened)
    expect(r.stderr).toContain('left as it is')
  })

  it('g: a block edited after the preflight wrote it: left as it is, the CLI starts', () => {
    const t = rig(name)
    t.state('shortened')
    t.breakPreflight('missing-both')
    writeFileSync(t.file, readFileSync(t.file, 'utf8').replace('when needed.', 'when needed. HAND EDIT'))
    const edited = readFileSync(t.file, 'utf8')
    const r = t.run()
    expect(r.order).toBe('cli\n')
    expect(r.input).toBe(edited)
    expect(readFileSync(t.file, 'utf8')).toBe(edited)
    expect(r.stderr).toContain('left as it is')
  })

  it('h: a setup step that fails before the preflight still stops the launch', () => {
    const t = rig(name)
    t.state('shortened')
    t.breakPreflight('missing-both')
    const r = t.run({ setup: SETUP_FAILED })
    expect(r.ran).toBe(false)
    expect(r.status).not.toBe(0)
    expect(readFileSync(t.file, 'utf8')).toBe(t.texts.shortened)
  })

  it('i (declared limit): the restore script missing as well: the CLI still starts with the shortened guidance', () => {
    const t = rig(name)
    t.state('shortened')
    t.breakPreflight('missing-both')
    rmSync(join(t.i.projectRoot, 'scripts', 'api-helper-restore.cjs'))
    const r = t.run({ cliExit: 5 })
    expect(r.order).toBe('cli\n')
    expect(r.args).toEqual(EXPECTED_ARGS)
    expect(r.status).toBe(5)
    expect(r.input).toBe(t.texts.shortened)
  })
})

describe('project root, names and symlinks', () => {
  const body = (s: string) => claudeMd(s)
  /** The store receipt of `join(dir, 'CLAUDE.md')`, which must exist already (the name hashes its real path). */
  const receiptFor = (i: StandIn, dir: string) => {
    const file = join(dir, 'CLAUDE.md')
    expect(existsSync(file)).toBe(true)
    mkdirSync(join(i.projectRoot, 'store', 'api-helper-restore'), { recursive: true })
    writeFileSync(receiptOf(i.projectRoot, file), JSON.stringify({ version: 1, path: realpathSync(file), short: '\nSHORT\n', full: '\nFULL\n' }) + '\n')
  }
  const cliHere = (i: StandIn) => `${quote(i.cli)} ${FLAGS}`

  it('k: a project root, file names and agent names with a space and a single quote are passed intact', () => {
    const parent = join(root, "pa rent's dir")
    mkdirSync(parent, { recursive: true })
    const i = standIn("in stall's", parent)
    const agentDir = join(i.projectRoot, "agents", "we ird's agent")
    mkdirSync(agentDir, { recursive: true })
    const file = join(agentDir, 'CLAUDE.md')
    const agent = "we ird's agent"
    // 1. a healthy preflight that records the argv it received
    writeFileSync(join(i.projectRoot, 'dist/web/api-helper-launch.js'), "import { writeFileSync } from 'node:fs'\nwriteFileSync(process.env.TRACE + '.pre', process.argv.slice(2).join('\\0'))\n")
    writeFileSync(file, body('SHORT'))
    receiptFor(i, agentDir)
    const trace = join(i.capture, 't1')
    const prefix = apiHelperLaunchPrefix(i.projectRoot, agent, FLAGS, i.cli, undefined, file)
    const r1 = sh(`cd ${quote(agentDir)} && ${prefix}${cliHere(i)}`, { TRACE: trace })
    expect(r1.status, r1.stderr).toBe(0)
    expect(readText(`${trace}.pre`)!.split('\0')).toEqual([agent, i.cli, ...EXPECTED_ARGS])
    expect(readFileSync(file, 'utf8')).toBe(body('SHORT'))
    // 2. a failing preflight: the restore script gets the odd path intact
    writeFileSync(join(i.projectRoot, 'dist/web/api-helper-launch.js'), 'process.exit(3)\n')
    const trace2 = join(i.capture, 't2')
    const r2 = sh(`cd ${quote(agentDir)} && ${prefix}${cliHere(i)}`, { TRACE: trace2 })
    expect(r2.status, r2.stderr).toBe(0)
    expect(readText(`${trace2}.input`)).toBe(body('FULL'))
    expect(readText(`${trace2}.args`)!.split('\0').filter(Boolean)).toEqual(EXPECTED_ARGS)
    expect(r2.stderr).toContain(`(${file})`)
  })

  it('l: a CLAUDE.md reached through a symlink: the real file is restored', () => {
    const i = standIn('symlink')
    const real = join(i.projectRoot, 'real dir')
    const link = join(i.projectRoot, 'link dir')
    mkdirSync(real, { recursive: true })
    mkdirSync(link, { recursive: true })
    writeFileSync(join(real, 'CLAUDE.md'), body('SHORT'))
    receiptFor(i, real)
    symlinkSync(join(real, 'CLAUDE.md'), join(link, 'CLAUDE.md'))
    rmSync(join(i.projectRoot, 'dist/web/api-helper-launch.js'))
    const trace = join(i.capture, 't')
    const r = sh(`cd ${quote(link)} && ${apiHelperLaunchPrefix(i.projectRoot, MAIN, FLAGS, i.cli, undefined, join(link, 'CLAUDE.md'))}${cliHere(i)}`, { TRACE: trace })
    expect(r.status, r.stderr).toBe(0)
    expect(readFileSync(join(real, 'CLAUDE.md'), 'utf8')).toBe(body('FULL'))
    expect(lstatSync(join(link, 'CLAUDE.md')).isSymbolicLink()).toBe(true)
    expect(readText(`${trace}.input`)).toBe(body('FULL'))
  })
})

describe('launch sink watchdog.sh (the cron watchdog relaunches a sub-agent)', () => {
  /** The worker's file shortened by an earlier healthy dashboard start, and the MAIN agent's file shortened the same
   * way beside it: the restore must act on the worker's own file and leave the main agent's one as it is. */
  function shortened() {
    const t = rig('watchdog.sh')
    const mainFile = join(t.i.projectRoot, 'CLAUDE.md')
    shortenedWithReceipt(t.i, MAIN, mainFile)
    shortenedWithReceipt(t.i, 'worker', t.file)
    return { ...t, mainFile, mainShortened: readFileSync(mainFile, 'utf8'), mainReceipt: receiptOf(t.i.projectRoot, mainFile) }
  }

  it('w1: healthy preflight: the CLI starts with its flags and reads the file as it is (this preflight never shortens)', () => {
    const t = rig('watchdog.sh')
    t.state('complete')
    const r = t.run({ setup: SETUP_PASSED })
    expect(r.order, `${r.stderr}\n${r.stdout}\n${r.command}`).toBe('cli\n')
    expect(r.args).toEqual(WATCHDOG_ARGS)
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('SETUP-RAN-AND-PASSED')
    expect(r.stderr).not.toContain('api-helper:')
    expect(r.input).toBe(t.texts.complete)
    expect(readFileSync(t.file, 'utf8')).toBe(t.texts.complete)
  })

  it.each([
    ['a missing preflight', 'missing-preflight'],
    ['a nonzero preflight', 'nonzero'],
    ['a missing preflight and scaffold', 'missing-both'],
  ] as const)('w2: %s after an earlier shortening: the CLI starts on the worker\'s complete text with its own exit code, the main agent\'s file is untouched', (_label, how) => {
    const t = shortened()
    t.breakPreflight(how)
    const r = t.run({ cliExit: 7 })
    expect(r.order, `${r.stderr}\n${r.command}`).toBe('cli\n')
    expect(r.args).toEqual(WATCHDOG_ARGS)
    expect(r.status).toBe(7)
    expect(r.input).toBe(t.texts.complete)
    expect(readFileSync(t.file, 'utf8')).toBe(t.texts.complete)
    expect(r.stderr).toContain(MESSAGE)
    expect(JSON.parse(readFileSync(t.receipt, 'utf8')).restored, 'the worker\'s receipt is marked as restored').toBe(true)
    expect(readFileSync(t.mainFile, 'utf8'), 'the main agent\'s file stays as it was').toBe(t.mainShortened)
    expect(JSON.parse(readFileSync(t.mainReceipt, 'utf8')).restored, 'the main agent\'s receipt is not touched').toBeUndefined()
  })

  it('w3 (declared limit): no receipt and a shortened block: left as it is, the CLI still starts with the shortened guidance', () => {
    const t = shortened()
    rmSync(t.receipt, { force: true })
    t.breakPreflight('missing-both')
    const r = t.run()
    expect(r.order).toBe('cli\n')
    expect(r.status).toBe(0)
    expect(r.input).toBe(t.texts.shortened)
    expect(readFileSync(t.file, 'utf8')).toBe(t.texts.shortened)
    expect(r.stderr).toContain('left as it is')
  })

  it('w4 (declared limit): the restore script missing as well: the CLI still starts with the shortened guidance', () => {
    const t = shortened()
    t.breakPreflight('missing-both')
    rmSync(join(t.i.projectRoot, 'scripts', 'api-helper-restore.cjs'))
    const r = t.run({ cliExit: 5 })
    expect(r.order).toBe('cli\n')
    expect(r.args).toEqual(WATCHDOG_ARGS)
    expect(r.status).toBe(5)
    expect(r.input).toBe(t.texts.shortened)
  })

  it('w5: a setup step that fails before the preflight still stops the launch', () => {
    const t = shortened()
    t.breakPreflight('missing-both')
    const r = t.run({ setup: SETUP_FAILED })
    expect(r.ran).toBe(false)
    expect(r.status).not.toBe(0)
    expect(readFileSync(t.file, 'utf8')).toBe(t.texts.shortened)
  })
})
