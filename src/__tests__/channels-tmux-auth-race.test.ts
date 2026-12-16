// CHANNELSAUTHRACE923: the channels session came up "Not logged in" when the
// dashboard's worker session created the tmux server first (measured on a
// container restart, 2026-09-23, tmux 3.3a). Replayed here with a REAL tmux on
// an isolated socket, running the auth block cut verbatim out of
// scripts/channels.sh -- the race itself, not a model of it.
// The pane writes its answer to a temp file and renames it: a shell creates
// the `>` target before writing, and a faster machine (CI, #1534) read the
// empty file.
// The race test runs the REAL primary launch lines cut out of channels.sh (with
// a stand-in $CLAUDE), and a source pin covers both new-session call sites, so
// dropping the wiring (not just the helper) turns the suite red (#1534 review).
import { describe, it, expect, afterEach } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, existsSync, writeFileSync, chmodSync, statSync, lstatSync, symlinkSync, utimesSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const SH = readFileSync(join(__dirname, '..', '..', 'scripts', 'channels.sh'), 'utf-8')
const HAS_TMUX = spawnSync('tmux', ['-V']).status === 0

function authBlock(): string {
  const start = SH.indexOf('_tmux_set_auth_globals() {')
  const end = SH.indexOf('unset _auth_file', start)
  if (start < 0 || end < 0) throw new Error('auth block not found in channels.sh')
  // LAUNCHQUOTEREST1008: AUTH_PANE_ENV quotes the auth file with the script's
  // own sh_single_quote, defined earlier in channels.sh; the cut-out block needs
  // that definition too (read from the script, not copied).
  const helper = (SH.match(/^sh_single_quote\(\) \{.*\}$/m) ?? [''])[0]
  expect(helper, 'sh_single_quote definition in channels.sh').not.toBe('')
  return helper + '\n' + SH.slice(start, end + 'unset _auth_file'.length)
}

const PRIMARY_LAUNCH = '$TMUX new-session -d -s "$SESSION" -c "$INSTALL_DIR"'

// The primary launch as shipped: the new-session line (with its continuation)
// through the _tmux_set_auth_globals call that must follow it.
function primaryLaunch(): string {
  const start = SH.indexOf(PRIMARY_LAUNCH)
  const end = SH.indexOf('_tmux_set_auth_globals', start)
  if (start < 0 || end < 0) throw new Error('primary launch not found in channels.sh')
  return SH.slice(start, end + '_tmux_set_auth_globals'.length)
}

// This fixture has no runtime dist. Accept only the exact preflight argv the
// sliced launch is expected to send; never delegate to the host Node runtime.
function preflightShim(root: string, cli: string) {
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
  const args = [join(root, 'dist/web/api-helper-launch.js'), 'marveen', cli, '--dangerously-skip-permissions']
  const trace = join(root, 'preflight-trace')
  writeFileSync(join(bin, 'node'), `#!/bin/sh
if [ "$#" -eq 4 ] && ${args.map((arg, i) => `[ "$${i + 1}" = ${q(arg)} ]`).join(' && ')}; then
  printf 'preflight\\n' >> ${q(trace)}
  exit 0
fi
printf 'unexpected preflight argv\\n' >&2
exit 97
`, { mode: 0o755 })
  return { bin, args, trace, paneEnvAssignment: 'MCP_BATCH_ENV=' + q(`export PATH=${q(bin + ':/usr/bin:/bin')} && `) }
}

let dir = ''
let sock = ''
afterEach(() => {
  if (sock) spawnSync('tmux', ['-S', sock, 'kill-server'])
  if (dir) rmSync(dir, { recursive: true, force: true })
})

function bash(script: string, env: Record<string, string> = {}): string {
  return execFileSync('bash', ['-c', script], {
    encoding: 'utf-8',
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
  })
}

// A bare `start-server` forks a server that has no session; it exits a moment
// later, not at once. A client that lands inside that window reaches the live
// server and `set-environment -g` succeeds (rc 0), so the tests below that
// assert "the server is gone" flaked under load (15/400 runs with 2x-core CPU
// load in a container, tmux 3.3a). This waits, up to 5 s, for the server to be
// really gone. Measured on tmux 3.3a: `list-sessions` on a live empty server
// answers rc 0 with no output; on an exited one rc 1 and "no server running",
// and the socket FILE stays behind after the exit, so its existence is no
// probe. Another tmux version may remove the socket on exit; `list-sessions`
// then says "error connecting to <sock> (No such file or directory)", which
// also means gone (not measured on other versions). If the server is still
// there after 5 s the test fails loudly, here, instead of measuring the race.
function waitServerGone(s: string): string {
  const gone = `tmux -S ${s} list-sessions 2>&1 >/dev/null | grep -Eq 'no server running|No such file or directory'`
  return `for _ in $(seq 1 50); do ${gone} && break; sleep 0.1; done; ${gone} || { echo 'server did not exit after start-server' >&2; exit 1; }`
}

describe('the fixture preflight shim', () => {
  it('accepts precisely the expected argv and rejects changed or additional invocations', () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'tmuxpreflight-')))
    const shim = preflightShim(dir, join(dir, 'fake-claude'))
    const run = (args: string[]) => spawnSync(join(shim.bin, 'node'), args, { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } })
    const accepted = run(shim.args)
    expect(accepted.error).toBeUndefined()
    expect(accepted.status).toBe(0)
    expect(readFileSync(shim.trace, 'utf8')).toBe('preflight\n')
    for (const args of [
      [], ['--version'], shim.args.slice(0, -1), [...shim.args, '--continue'],
      ...shim.args.map((_arg, i) => shim.args.map((arg, j) => i === j ? 'unexpected' : arg)),
    ]) {
      const rejected = run(args)
      expect(rejected.error).toBeUndefined()
      expect(rejected.status).toBe(97)
      expect(rejected.stderr).toBe('unexpected preflight argv\n')
    }
    expect(readFileSync(shim.trace, 'utf8')).toBe('preflight\n')
  })
})

describe.skipIf(!HAS_TMUX)('channels.sh tmux auth (real tmux, isolated socket)', () => {
  it('root cause: start-server alone keeps no server, so set-environment -g is lost', () => {
    dir = mkdtempSync(join(tmpdir(), 'tmuxrace-'))
    sock = join(dir, 's')
    const out = bash(`tmux -S ${sock} start-server; ${waitServerGone(sock)}; tmux -S ${sock} set-environment -g X 1 2>&1; echo rc=$?`)
    expect(out).toMatch(/no server running/)
  })

  it('the worker wins the race: the channels pane (launched by the real channels.sh lines) still has the token, and the server global env gets it after new-session', () => {
    dir = mkdtempSync(join(tmpdir(), 'tmuxrace-'))
    mkdirSync(join(dir, 'store'))
    sock = join(dir, 's')
    const out = join(dir, 'pane-env')
    // stand-in for the claude binary: report the token the pane got, then idle
    const fake = join(dir, 'fake-claude')
    const shim = preflightShim(dir, fake)
    writeFileSync(fake, `#!/bin/sh\necho cli >> ${shim.trace}\nprintenv CLAUDE_CODE_OAUTH_TOKEN > ${out}.tmp; mv ${out}.tmp ${out}; sleep 30\n`)
    chmodSync(fake, 0o755)
    const log = bash(`
      TMUX="tmux -S ${sock}"
      SESSION=channels INSTALL_DIR=${dir} CLAUDE=${fake}
      STATE_DIR_ENV= MCP_BATCH_ENV= CFG_ENV= MODEL_FLAG= PLUGIN_ID=x EXTRA_CHANNELS=
      ${shim.paneEnvAssignment}
      ${authBlock()}
      echo "tmux=$(tmux -V) auth=\${AUTH_PANE_ENV:+set}"
      # the dashboard worker creates the server first, WITHOUT the token
      env -u CLAUDE_CODE_OAUTH_TOKEN tmux -S ${sock} new-session -d -s worker "sleep 30"
      ${primaryLaunch()}
    `, { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-test' })
    // the pane sources a 0600 file instead of receiving the token in argv (TOKENARGV929)
    expect(log).toMatch(/auth=set$/m)
    expect(statSync(join(dir, 'store', '.channels-pane-auth')).mode & 0o777).toBe(0o600)
    for (let i = 0; i < 100 && !existsSync(out); i++) execFileSync('sleep', ['0.1'])
    expect(readFileSync(out, 'utf-8').trim()).toBe('sk-ant-oat01-test')
    expect(readFileSync(shim.trace, 'utf8')).toBe('preflight\ncli\n')
    const globalEnv = execFileSync('tmux', ['-S', sock, 'show-environment', '-g', 'CLAUDE_CODE_OAUTH_TOKEN'], { encoding: 'utf-8' })
    expect(globalEnv.trim()).toBe('CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-test')
  })

  it('without the fix (no -e, no second set-environment) the same race leaves the pane without the token', () => {
    dir = mkdtempSync(join(tmpdir(), 'tmuxrace-'))
    sock = join(dir, 's')
    const out = join(dir, 'pane-env')
    bash(`
      tmux -S ${sock} start-server
      ${waitServerGone(sock)}
      tmux -S ${sock} set-environment -g CLAUDE_CODE_OAUTH_TOKEN "$CLAUDE_CODE_OAUTH_TOKEN" 2>/dev/null
      env -u CLAUDE_CODE_OAUTH_TOKEN tmux -S ${sock} new-session -d -s worker "sleep 30"
      tmux -S ${sock} new-session -d -s channels "printenv CLAUDE_CODE_OAUTH_TOKEN > ${out}.tmp; echo rc=\\$? >> ${out}.tmp; mv ${out}.tmp ${out}; sleep 30"
    `, { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-test' })
    for (let i = 0; i < 100 && !existsSync(out); i++) execFileSync('sleep', ['0.1'])
    expect(readFileSync(out, 'utf-8')).not.toContain('sk-ant-oat01-test')
  })

  it('no token configured: nothing sourced, no auth file, nothing breaks', () => {
    dir = mkdtempSync(join(tmpdir(), 'tmuxrace-'))
    mkdirSync(join(dir, 'store'))
    sock = join(dir, 's')
    const n = bash(`TMUX="tmux -S ${sock}"; INSTALL_DIR=${dir}; ${authBlock()}; echo "[\${AUTH_PANE_ENV}]"`)
    expect(n.trim().split('\n').pop()).toBe('[]')
    expect(existsSync(join(dir, 'store', '.channels-pane-auth'))).toBe(false)
  })

  // #1647 review (Geri): the auth file is written to a NEW 0600 file and renamed
  // over the name, so a pre-existing wider-mode file or a planted symlink never
  // receives the value.
  it('a pre-existing 0644 auth file: replaced by a 0600 file, never written in place', () => {
    dir = mkdtempSync(join(tmpdir(), 'tmuxauthfile-'))
    mkdirSync(join(dir, 'store'))
    const f = join(dir, 'store', '.channels-pane-auth')
    writeFileSync(f, 'old\n')
    chmodSync(f, 0o644)
    const ino = statSync(f).ino
    bash(`TMUX="tmux -S ${join(dir, 's')}"; INSTALL_DIR=${dir}; ${authBlock()}`, { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-filemode' })
    expect(statSync(f).mode & 0o777).toBe(0o600)
    expect(statSync(f).ino).not.toBe(ino) // a new file, not the old one truncated
    expect(readFileSync(f, 'utf-8')).toContain('sk-ant-oat01-filemode')
  })

  it('a symlink planted at the auth path: its target is never written, the link itself is replaced', () => {
    dir = mkdtempSync(join(tmpdir(), 'tmuxauthfile-'))
    mkdirSync(join(dir, 'store'))
    const target = join(dir, 'elsewhere')
    writeFileSync(target, 'untouched\n')
    chmodSync(target, 0o644)
    const f = join(dir, 'store', '.channels-pane-auth')
    symlinkSync(target, f)
    bash(`TMUX="tmux -S ${join(dir, 's')}"; INSTALL_DIR=${dir}; ${authBlock()}`, { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-symlink' })
    expect(readFileSync(target, 'utf-8')).toBe('untouched\n')
    expect(lstatSync(f).isSymbolicLink()).toBe(false)
    expect(statSync(f).mode & 0o777).toBe(0o600)
  })

  // The file write is the new failure mode (the old `-e` path had none). Each
  // failure is NAMED, never silent, and the launch goes on.
  it('mktemp fails: a named WARN in channels-failures.log and stderr, no AUTH_PANE_ENV, the block does not abort', () => {
    dir = mkdtempSync(join(tmpdir(), 'tmuxauthfail-'))
    mkdirSync(join(dir, 'store'))
    const out = bash(`TMUX="tmux -S ${join(dir, 's')}"; INSTALL_DIR=${dir}; mktemp() { return 1; }; ${authBlock()}; echo "[\${AUTH_PANE_ENV}]"`, { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-failprobe' })
    expect(out.trim().split('\n').pop()).toBe('[]')
    expect(readFileSync(join(dir, 'store', 'channels-failures.log'), 'utf-8')).toContain('pane auth file NOT written (mktemp failed)')
    expect(existsSync(join(dir, 'store', '.channels-pane-auth'))).toBe(false)
  })

  it('the write fails (temp file not writable): named WARN, temp file removed, no AUTH_PANE_ENV, token never in the log', () => {
    if (process.getuid && process.getuid() === 0) return // root ignores file modes
    dir = mkdtempSync(join(tmpdir(), 'tmuxauthfail-'))
    mkdirSync(join(dir, 'store'))
    const out = bash(`TMUX="tmux -S ${join(dir, 's')}"; INSTALL_DIR=${dir}; mktemp() { local f; f="$(command mktemp "$@")" || return 1; chmod 0400 "$f"; printf '%s\\n' "$f"; }; ${authBlock()}; echo "[\${AUTH_PANE_ENV}]"`, { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-failprobe' })
    expect(out.trim().split('\n').pop()).toBe('[]')
    const log = readFileSync(join(dir, 'store', 'channels-failures.log'), 'utf-8')
    expect(log).toContain('pane auth file NOT written (write failed)')
    expect(log).not.toContain('sk-ant-oat01-failprobe')
    expect(readdirSync(join(dir, 'store')).filter((n) => n.startsWith('.channels-pane-auth'))).toEqual([])
  })

  it('a stale temp file left by a killed launch is swept', () => {
    dir = mkdtempSync(join(tmpdir(), 'tmuxauthfile-'))
    mkdirSync(join(dir, 'store'))
    const stale = join(dir, 'store', '.channels-pane-auth.AbCdEf')
    writeFileSync(stale, 'export CLAUDE_CODE_OAUTH_TOKEN=old\n')
    const tenMinAgo = new Date(Date.now() - 10 * 60_000)
    utimesSync(stale, tenMinAgo, tenMinAgo)
    bash(`TMUX="tmux -S ${join(dir, 's')}"; INSTALL_DIR=${dir}; ${authBlock()}`, { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-sweep' })
    expect(existsSync(stale)).toBe(false)
    expect(existsSync(join(dir, 'store', '.channels-pane-auth'))).toBe(true)
  })

  it('a FRESH temp file (a concurrent launch between its mktemp and mv) is left alone', () => {
    dir = mkdtempSync(join(tmpdir(), 'tmuxauthfile-'))
    mkdirSync(join(dir, 'store'))
    const live = join(dir, 'store', '.channels-pane-auth.LiVeOn')
    writeFileSync(live, 'export CLAUDE_CODE_OAUTH_TOKEN=other\n', { mode: 0o600 })
    bash(`TMUX="tmux -S ${join(dir, 's')}"; INSTALL_DIR=${dir}; ${authBlock()}`, { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-sweep' })
    expect(existsSync(live)).toBe(true)
    expect(existsSync(join(dir, 'store', '.channels-pane-auth'))).toBe(true)
  })

  it('a temp file that vanished before the write is re-created 0600, even under a permissive umask', () => {
    dir = mkdtempSync(join(tmpdir(), 'tmuxauthfile-'))
    mkdirSync(join(dir, 'store'))
    // mktemp succeeds, then the file disappears (e.g. swept by another launch)
    // before the write: `>>` creates a NEW file, which takes the umask.
    const vanishingMktemp = `mktemp() { local f; f="$(command mktemp "$@")" || return 1; rm -f "$f"; printf '%s\\n' "$f"; }`
    bash(`umask 022; ${vanishingMktemp}; TMUX="tmux -S ${join(dir, 's')}"; INSTALL_DIR=${dir}; ${authBlock()}`, { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-mode' })
    expect(statSync(join(dir, 'store', '.channels-pane-auth')).mode & 0o777).toBe(0o600)
  })

  it('a token with quotes, $, backticks and a newline round-trips through the file unchanged, and CFG_ENV (after it) still wins', () => {
    dir = mkdtempSync(join(tmpdir(), 'tmuxauthfile-'))
    mkdirSync(join(dir, 'store'))
    const nasty = "a'b\"c$HOME`id`\nd"
    const sourced = bash(`TMUX="tmux -S ${join(dir, 's')}"; INSTALL_DIR=${dir}; ${authBlock()}; . "\$INSTALL_DIR/store/.channels-pane-auth" && printf '%s' "\$CLAUDE_CODE_OAUTH_TOKEN"`, { CLAUDE_CODE_OAUTH_TOKEN: nasty })
    expect(sourced).toBe(nasty)
    // the pane command order: auth file first, then CFG_ENV's own export wins
    const winner = bash(`TMUX="tmux -S ${join(dir, 's')}"; INSTALL_DIR=${dir}; ${authBlock()}; eval "\${AUTH_PANE_ENV}export CLAUDE_CODE_OAUTH_TOKEN=mode-own && printf '%s' \\"\\$CLAUDE_CODE_OAUTH_TOKEN\\""`, { CLAUDE_CODE_OAUTH_TOKEN: nasty })
    expect(winner).toBe('mode-own')
  })

  // TOKENARGV929: when OUR new-session creates the tmux server, the server
  // process keeps that command line for life. The token must appear in NO
  // process's command line. Counted, never printed.
  const TOKEN = 'sk-ant-oat01-argvprobe929'
  // Only the processes of THIS test's tmux: the server (its command line holds
  // the socket path) and whatever runs under it. A whole-host count would also
  // see the shell that launched the test run, if its own command text holds the
  // probe string -- that is the caller, not what channels.sh leaves behind.
  const countInPs = () => {
    const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf-8' }).split('\n')
      .map((l) => { const m = /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(l); return m ? { pid: +m[1], ppid: +m[2], cmd: m[3] } : null })
      .filter((r): r is { pid: number; ppid: number; cmd: string } => r !== null)
    const ours = new Set(rows.filter((r) => r.cmd.includes(sock)).map((r) => r.pid))
    expect(ours.size).toBeGreaterThan(0) // the tmux server was found: the count below measures something
    for (let grew = true; grew;) {
      grew = false
      for (const r of rows) if (!ours.has(r.pid) && ours.has(r.ppid)) { ours.add(r.pid); grew = true }
    }
    return rows.filter((r) => ours.has(r.pid)).reduce((n, r) => n + r.cmd.split(TOKEN).length - 1, 0)
  }

  it('the token is in no process command line when the channels launch creates the tmux server', () => {
    dir = mkdtempSync(join(tmpdir(), 'tmuxargv-'))
    mkdirSync(join(dir, 'store'))
    sock = join(dir, 's')
    const out = join(dir, 'pane-env')
    const fake = join(dir, 'fake-claude')
    const shim = preflightShim(dir, fake)
    writeFileSync(fake, `#!/bin/sh\necho cli >> ${shim.trace}\nprintenv CLAUDE_CODE_OAUTH_TOKEN > ${out}.tmp; mv ${out}.tmp ${out}; sleep 30\n`)
    chmodSync(fake, 0o755)
    bash(`
      TMUX="tmux -S ${sock}"
      SESSION=channels INSTALL_DIR=${dir} CLAUDE=${fake} STATE_ENV_VAR=TELEGRAM_STATE_DIR
      STATE_DIR_ENV= MCP_BATCH_ENV= CFG_ENV= MODEL_FLAG= PLUGIN_ID=x EXTRA_CHANNELS=
      ${shim.paneEnvAssignment}
      ${authBlock()}
      ${primaryLaunch()}
    `, { CLAUDE_CODE_OAUTH_TOKEN: TOKEN })
    for (let i = 0; i < 100 && !existsSync(out); i++) execFileSync('sleep', ['0.1'])
    // the pane still got the token ...
    expect(readFileSync(out, 'utf-8').trim()).toBe(TOKEN)
    expect(readFileSync(shim.trace, 'utf8')).toBe('preflight\ncli\n')
    // ... and no command line carries it, the tmux server's included
    expect(countInPs()).toBe(0)
  })

  it('negative control: the old "new-session -e TOKEN=..." launch leaves the token in the server command line', () => {
    dir = mkdtempSync(join(tmpdir(), 'tmuxargv-'))
    sock = join(dir, 's')
    bash(`tmux -S ${sock} new-session -d -s channels -e "CLAUDE_CODE_OAUTH_TOKEN=$CLAUDE_CODE_OAUTH_TOKEN" "sleep 30"`, { CLAUDE_CODE_OAUTH_TOKEN: TOKEN })
    expect(countInPs()).toBeGreaterThan(0)
  })
})

// The start-server call runs after the state-dir export. Under
// `set -g exit-empty off` the server it forks survives and would carry the main
// session's state dir in its environ and global env. Runs the REAL line cut out
// of channels.sh against an isolated socket with such a config.
// The server's environment is read with `ps eww`, which works on Linux and
// macOS (macOS has no /proc). A marker exported next to the state dir must show
// up there, so the negative check cannot pass on a ps that prints no env.
const START_SERVER_LINES = SH.split('\n').filter(l => /^(?!\s*#).*\$TMUX start-server/.test(l))

describe.skipIf(!HAS_TMUX)('channels.sh start-server leaves the state-dir var out of the server (real tmux)', () => {
  it('with exit-empty off, the server and a later session do not inherit the main state dir', () => {
    expect(START_SERVER_LINES).toHaveLength(1)
    dir = mkdtempSync(join(tmpdir(), 'tmuxss-'))
    sock = join(dir, 's')
    const conf = join(dir, 'tmux.conf')
    writeFileSync(conf, 'set -g exit-empty off\n')
    const out = join(dir, 'pane-env')
    bash(`
      TMUX="tmux -S ${sock} -f ${conf}"
      STATE_ENV_VAR=TELEGRAM_STATE_DIR
      export TELEGRAM_STATE_DIR=/main/chan
      export TMUXSS_MARKER=present
      ${START_SERVER_LINES[0]}
      env -u TELEGRAM_STATE_DIR tmux -S ${sock} new-session -d -s worker "printenv TELEGRAM_STATE_DIR > ${out}.tmp; echo rc=\\$? >> ${out}.tmp; mv ${out}.tmp ${out}; sleep 30"
    `)
    for (let i = 0; i < 100 && !existsSync(out); i++) execFileSync('sleep', ['0.1'])
    expect(readFileSync(out, 'utf-8')).not.toContain('/main/chan')
    const pid = execFileSync('tmux', ['-S', sock, 'display', '-p', '#{pid}'], { encoding: 'utf-8' }).trim()
    const serverEnv = execFileSync('ps', ['eww', '-p', pid], { encoding: 'utf-8' })
    expect(serverEnv).toContain('TMUXSS_MARKER=present')
    expect(serverEnv).not.toContain('TELEGRAM_STATE_DIR=/main/chan')
    expect(spawnSync('tmux', ['-S', sock, 'show-environment', '-g', 'TELEGRAM_STATE_DIR'], { encoding: 'utf-8' }).stdout).not.toContain('/main/chan')
  })
})

describe('channels.sh tmux auth wiring (source pin)', () => {
  const launches = SH.split('\n').filter(l => /^\s*(env -u "\$STATE_ENV_VAR" (\$_AKM_ENV_UNSET )?)?\$TMUX new-session -d -s "\$SESSION"/.test(l))

  // TOKENARGV929: no secret on a new-session argv; the pane sources it first.
  it('neither channels new-session call site passes an -e secret, and both pane commands source the auth file first', () => {
    expect(launches).toHaveLength(2)
    for (const l of launches) {
      expect(l).not.toContain('TMUX_AUTH_ENV')
      expect(l).not.toMatch(/\s-e\s/)
    }
    expect(SH).not.toContain('TMUX_AUTH_ENV')
    const paneCmds = SH.split('\n').filter(l => l.includes('${STATE_DIR_ENV}${MCP_BATCH_ENV}${CFG_ENV}'))
    expect(paneCmds).toHaveLength(2)
    for (const l of paneCmds) expect(l.trim().startsWith('"${AUTH_PANE_ENV}${STATE_DIR_ENV}')).toBe(true)
  })

  // TMUXSERVERREAP929: whichever launch creates the shared tmux server must not
  // hand it the main session's state-dir var -- the pre-respawn poller reap
  // matches that var in /proc environ and would kill the server (every agent
  // session with it). The pane still gets the var from the command's own export.
  it('both channels new-session call sites strip the state-dir var from the tmux client env', () => {
    expect(launches).toHaveLength(2)
    // APIKEYSCOPE1107: $_AKM_ENV_UNSET (the key off key-only) sits between the state-dir unset and $TMUX.
    for (const l of launches) expect(l.trim().startsWith('env -u "$STATE_ENV_VAR" $_AKM_ENV_UNSET $TMUX new-session')).toBe(true)
    expect(SH).toContain('$TMUX set-environment -g -u "$STATE_ENV_VAR"')
  })

  it('the start-server call strips the state-dir var as well', () => {
    expect(START_SERVER_LINES).toHaveLength(1)
    expect(START_SERVER_LINES[0].trim().startsWith('env -u "$STATE_ENV_VAR" $TMUX start-server')).toBe(true)
    expect(SH.indexOf('env -u "$STATE_ENV_VAR" $TMUX start-server')).toBeGreaterThan(SH.indexOf('export "$STATE_ENV_VAR"="$MAIN_CHAN_DIR"'))
  })

  it('the auth globals are set again right after the primary new-session', () => {
    const start = SH.indexOf(PRIMARY_LAUNCH)
    expect(start).toBeGreaterThan(SH.indexOf('_tmux_set_auth_globals() {'))
    const after = SH.slice(start).split('\n').slice(2).filter(l => !/^\s*#/.test(l))
    expect(after[0].trim()).toBe('_tmux_set_auth_globals')
  })
})

// APIKEYUNSET1018: an own-login dir (explicit / rotated) authenticates with its
// OWN login only. The auth file carries ANTHROPIC_API_KEY as well as the fleet
// token when .env has one, and the pane sources it BEFORE CFG_ENV, so the
// own-login CFG_ENV must drop both. Runs the shipped lines, not a copy: the auth
// block and the own-login CFG_ENV assignment, in the pane command's order.
// No tmux is needed: the block only defines _tmux_set_auth_globals.
describe('own-login CFG_ENV drops every credential the auth file sourced (APIKEYUNSET1018)', () => {
  const OWN_LOGIN_CFG = (SH.match(/^\s*CFG_ENV="export CLAUDE_CONFIG_DIR=\$\(sh_single_quote "\$_cfg_dir"\) && unset [^"\n]*"$/m) ?? [''])[0].trim()
  const PROBE = `printf '[%s|%s|%s]' "\${CLAUDE_CODE_OAUTH_TOKEN-unset}" "\${ANTHROPIC_API_KEY-unset}" "\${CLAUDE_CONFIG_DIR-unset}"`
  const CREDS = { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-ownloginprobe', ANTHROPIC_API_KEY: 'sk-ant-api03-ownloginprobe' }

  it('the own-login CFG_ENV line is found in channels.sh', () => {
    expect(OWN_LOGIN_CFG).not.toBe('')
  })

  it('CONTROL: the auth file alone hands the pane both the fleet token and the API key', () => {
    dir = mkdtempSync(join(tmpdir(), 'ownlogin-'))
    mkdirSync(join(dir, 'store'))
    const out = bash(`TMUX="tmux -S ${join(dir, 's')}"; INSTALL_DIR=${dir}; ${authBlock()}; eval "\${AUTH_PANE_ENV}${PROBE.replace(/"/g, '\\"').replace(/\$/g, '\\$')}"`, CREDS)
    expect(out).toBe(`[${CREDS.CLAUDE_CODE_OAUTH_TOKEN}|${CREDS.ANTHROPIC_API_KEY}|unset]`)
  })

  it('auth file, then the own-login CFG_ENV: no fleet token, no API key, only the dir', () => {
    dir = mkdtempSync(join(tmpdir(), 'ownlogin-'))
    mkdirSync(join(dir, 'store'))
    mkdirSync(join(dir, 'own-cfg'))
    const out = bash(`TMUX="tmux -S ${join(dir, 's')}"; INSTALL_DIR=${dir}; ${authBlock()}; _cfg_dir=${join(dir, 'own-cfg')}; ${OWN_LOGIN_CFG}; eval "\${AUTH_PANE_ENV}\${CFG_ENV}${PROBE.replace(/"/g, '\\"').replace(/\$/g, '\\$')}"`, CREDS)
    expect(out).toBe(`[unset|unset|${join(dir, 'own-cfg')}]`)
  })
})
