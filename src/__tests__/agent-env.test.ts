// The per-agent "env" field (src/web/agent-env.ts): a sub-agent's own NON-SECRET environment variables, set by the owner.
//
// What is proven here:
//   1. The reserved list refuses every class, fail-closed: path and loader variables, the proxies in any letter case,
//      CLAUDE_* / ANTHROPIC_*, this install's own variables (MARVEEN_* and every name the code reads, from the
//      generated list), and what #2497 stripped from settings.json for (NODE_OPTIONS, BASH_ENV).
//   2. A value is one line of at most ENV_VALUE_MAX characters; one bad entry refuses the whole save, and the error
//      points to the Vault for secrets.
//   3. The generated list covers every name the code reads today (the generator's --check), so a new env read without
//      a regeneration fails here.
//   4. The field reaches the agent's process: the launch exports run in a real shell and the child sees the values
//      byte for byte (quotes, $, backticks inert); a stored entry that fails the check is not exported; the launch
//      command exports them right after the state fence and BEFORE every other fixed export, so the launcher's own
//      value wins on a clash.
//   5. PUT /api/agents/:name: owner only (the token is refused, and nothing is written), a refused entry writes
//      nothing, null clears, and the main agent is refused (nothing would apply it).
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { checkAgentEnv, isReservedEnvName, agentEnvLaunchExports, ENV_VALUE_MAX, ENV_ENTRIES_MAX } from '../web/agent-env.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

// The engine of an agent is in the owner's boundary store, so this file has a store folder of its own.
const STORE = mkdtempSync(join(tmpdir(), 'agent-env-store-'))
vi.mock('../config.js', async (original) => ({ ...await original<typeof import('../config.js')>(), get STORE_DIR() { return STORE } }))
afterAll(() => { rmSync(STORE, { recursive: true, force: true }) })

describe('the reserved names, fail-closed', () => {
  const classes: Record<string, string[]> = {
    'paths and the loader': ['PATH', 'HOME', 'NODE_PATH', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'PYTHONPATH', 'TMPDIR', 'SHELL'],
    'what #2497 stripped from settings.json for': ['NODE_OPTIONS', 'BASH_ENV', 'ENV', 'SHELLOPTS', 'PS4', 'PROMPT_COMMAND'],
    'proxies, any case': ['HTTP_PROXY', 'https_proxy', 'All_Proxy', 'no_proxy', 'NO_PROXY', 'ftp_proxy'],
    'Claude Code and Anthropic': ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'claude_code_anything', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'MAX_THINKING_TOKENS', 'DISABLE_AUTOUPDATER'],
    'this install': ['MARVEEN_TELEGRAM_REACTION', 'MARVEEN_ANYTHING_NEW', 'DASHBOARD_TOKEN', 'MAIN_AGENT_ID', 'DB_WRITE_GATE_DEADLINE_MS', 'SELF_PACE_GATE_DEADLINE_MS', 'BASH_EGRESS_VENDOR_HOSTS', 'HOOK_ERRLOG_PATH'],
    'channels': ['TELEGRAM_STATE_DIR', 'SLACK_BOT_TOKEN', 'DISCORD_STATE_DIR'],
    'TLS trust and git': ['SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS', 'GIT_SSH_COMMAND', 'GIT_CONFIG_GLOBAL'],
    'read by a runtime at process start': ['OPENSSL_CONF', 'OPENSSL_MODULES', 'openssl_conf',
      'OPENSSL_ENGINES', 'ELECTRON_RUN_AS_NODE', 'GCONV_PATH', 'LOCPATH', 'NLSPATH', 'GLIBC_TUNABLES', 'SSLKEYLOGFILE'],
    'build tools': ['GRADLE_OPTS', 'GRADLE_USER_HOME', 'MAVEN_OPTS', 'DOTNET_ROOT', 'YARN_RC_FILENAME', 'COREPACK_HOME', 'GOPROXY', 'GOTOOLCHAIN'],
    'shell and tool startup': ['ZDOTDIR', 'zdotdir', 'GREP_OPTIONS', 'LESS', 'MAKEFLAGS', 'GOFLAGS', 'RUSTC_WRAPPER', 'CARGO_HOME',
      'DOCKER_HOST', 'DOCKER_CONFIG', 'KUBECONFIG', 'HOMEBREW_PREFIX', 'NVM_DIR', 'PYENV_ROOT'],
  }
  for (const [cls, names] of Object.entries(classes)) {
    it(`refuses ${cls}`, () => {
      for (const n of names) expect(isReservedEnvName(n), n).toBe(true)
    })
  }
  it('lets an ordinary per-agent name through', () => {
    for (const n of ['TEAM_AGENT_LABEL', 'MY_TOOL_MODE', 'project_region', 'TOOLBOX_ROLE']) expect(isReservedEnvName(n), n).toBe(false)
  })
  it('the generator collects every source class: process.env, a plugin hook\'s env.get, Python os.environ, shell ${X:-}', async () => {
    const { collectReservedNames } = await import(pathToFileURL(join(ROOT, 'scripts', 'gen-agent-env-reserved.mjs')).href) as { collectReservedNames: () => string[] }
    const names = new Set(collectReservedNames())
    // src/platform.ts process.env['MARVEEN_ENV']; plugins/telegram-reaction $.env.get('MARVEEN_TELEGRAM_REACTION_EMOJIS');
    // scripts/hooks/browser-content-notice.py os.environ.get("BROWSER_CONTENT_LOG"); scripts/guard-run.sh ${GUARD_RUN_BASH:-bash}.
    for (const n of ['MARVEEN_ENV', 'MARVEEN_TELEGRAM_REACTION_EMOJIS', 'BROWSER_CONTENT_LOG', 'GUARD_RUN_BASH']) {
      expect(names.has(n), n).toBe(true)
      expect(isReservedEnvName(n), n).toBe(true)
    }
  })
  it('the generator collects a name that is not written at the read: a helper, a computed key, a constant, a plain $NAME', async () => {
    const { collectReservedNames } = await import(pathToFileURL(join(ROOT, 'scripts', 'gen-agent-env-reserved.mjs')).href) as { collectReservedNames: (root?: string) => string[] }
    const root = mkdtempSync(join(tmpdir(), 'agent-env-gen-'))
    try {
      const files: Record<string, string> = {
        'src/a.ts': `const x = envValue('TS_HELPER', '5'); const y = readEnvFile(['TS_LIST_A', "TS_LIST_B"]); export const SOME_KEY = 'TS_CONSTANT'; const OTHER = 'TS_NO_KEY'`,
        'src/b.ts': `import { SOME_KEY } from './a.js'\nconst z = process.env[SOME_KEY]`,
        'src/c.ts': `const limit = (key: string) => process.env[key]\nlimit('TS_COMPUTED')`,
        'scripts/d.py': `def num(name):\n    return os.environ.get(name)\nnum("PY_COMPUTED")\n`,
        'scripts/e.py': `v = _env("PY_HELPER") or env_path("PY_PATH", "/proc/x")\n`,
        'scripts/f.sh': `SH_OWN=1\necho "$SH_OWN" "$SH_PLAIN" "\${SH_BRACED}"\nfor SH_LOOP in a b; do echo "$SH_LOOP"; done\n`,
        'plugins/p.mjs': '', 'vendor/v.mjs': '',
      }
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, name)), { recursive: true })
        writeFileSync(join(root, name), text)
      }
      expect(collectReservedNames(root)).toEqual([
        'PY_COMPUTED', 'PY_HELPER', 'PY_PATH', 'SH_BRACED', 'SH_PLAIN', 'TS_COMPUTED', 'TS_CONSTANT', 'TS_HELPER', 'TS_LIST_A', 'TS_LIST_B',
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
    // the gates' own switches that are read this way
    for (const n of ['FLEET_LEAD_ID', 'PROVENANCE_DIRECTIVE_MAX_AGE_S', 'CREDENTIAL_GATE_CONFIG', 'SENDER_ROLE_GATE_MAX_BYTES', 'LEDGER_CONTEXT_WINDOW', 'AGENT_API_ORIGIN', 'HEAVY_JOB_MEMINFO']) {
      expect(isReservedEnvName(n), n).toBe(true)
    }
  })
  it('the generated list covers every name the code reads today (regenerate after adding an env read)', () => {
    const out = execFileSync(process.execPath, [join(ROOT, 'scripts', 'gen-agent-env-reserved.mjs'), '--check'], { encoding: 'utf8' })
    expect(out).toMatch(/^ok: \d+ names covered/)
  })
})

describe('checkAgentEnv', () => {
  it('accepts plain names and one-line values; null and {} mean no env', () => {
    expect(checkAgentEnv({ TEAM_AGENT_LABEL: 'helper', MY_TOOL_MODE: '', TOOLBOX_QUOTED: `it's "x" $HOME \`id\`` })).toEqual({
      ok: true, env: { TEAM_AGENT_LABEL: 'helper', MY_TOOL_MODE: '', TOOLBOX_QUOTED: `it's "x" $HOME \`id\`` },
    })
    expect(checkAgentEnv(null)).toEqual({ ok: true, env: {} })
    expect(checkAgentEnv({})).toEqual({ ok: true, env: {} })
  })
  it('refuses the whole value for one bad entry, names every refused one, and points to the Vault', () => {
    const r = checkAgentEnv({ TEAM_AGENT_LABEL: 'ok', PATH: '/tmp', http_proxy: 'http://x' })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.rejected).toEqual([{ name: 'PATH', reason: 'reserved' }, { name: 'http_proxy', reason: 'reserved' }])
    expect(r.error).toContain('nothing was saved')
    expect(r.error).toContain('Vault')
  })
  it('refuses invalid names', () => {
    for (const n of ['1ABC', 'A-B', 'A B', 'A=B', 'ÁRVÍZ', 'X'.repeat(129)]) {
      const r = checkAgentEnv({ [n]: 'v' })
      expect(r.ok, n).toBe(false)
      if (!r.ok) expect(r.rejected[0].reason).toBe('invalid_name')
    }
  })
  it('refuses a line break, a carriage return, NUL, a tab and DEL in a value', () => {
    for (const v of ['a\nb', 'a\rb', 'a\0b', 'a\tb', 'a\u007fb', '\n']) {
      const r = checkAgentEnv({ OK_NAME: v })
      expect(r.ok, JSON.stringify(v)).toBe(false)
      if (!r.ok) expect(r.rejected[0].reason).toBe('control_character')
    }
  })
  it(`a value of ${ENV_VALUE_MAX} characters is fine, one more is refused`, () => {
    expect(checkAgentEnv({ OK_NAME: 'é'.repeat(ENV_VALUE_MAX) }).ok).toBe(true)
    const r = checkAgentEnv({ OK_NAME: 'é'.repeat(ENV_VALUE_MAX + 1) })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.rejected[0].reason).toBe('too_long')
  })
  it('refuses a non-string value, a non-object and too many entries', () => {
    for (const v of [1, true, null, ['x'], { a: 1 }]) {
      const r = checkAgentEnv({ OK_NAME: v })
      expect(r.ok, JSON.stringify(v)).toBe(false)
    }
    for (const v of ['A=B', ['A=B'], 7]) expect(checkAgentEnv(v).ok).toBe(false)
    const many = Object.fromEntries(Array.from({ length: ENV_ENTRIES_MAX + 1 }, (_, i) => [`V${i}`, 'x']))
    expect(checkAgentEnv(many).ok).toBe(false)
  })
})

describe('the launch exports reach the process', () => {
  it('a real shell child sees every value byte for byte (quotes, $, backticks stay inert)', () => {
    const env = { TEAM_AGENT_LABEL: 'helper', TRICKY: `a'b"c $HOME \`id\` $(id) ; echo pwned`, EMPTY: '' }
    const { exports, skipped } = agentEnvLaunchExports(env)
    expect(skipped).toEqual([])
    const out = execFileSync('bash', ['-c', `${exports}node -e 'process.stdout.write(JSON.stringify({a:process.env.TEAM_AGENT_LABEL,t:process.env.TRICKY,e:process.env.EMPTY}))'`], {
      encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    })
    expect(JSON.parse(out)).toEqual({ a: 'helper', t: env.TRICKY, e: '' })
  })
  it('a stored entry that fails the check (a hand-edited file) is not exported; only its name is reported', () => {
    const { exports, skipped } = agentEnvLaunchExports({ GOOD_ONE: 'x', PATH: '/evil', 'BAD NAME': 'y', MULTI: 'a\nb', NUM: 5 })
    expect(exports).toBe(`export GOOD_ONE='x' && `)
    expect(skipped.sort()).toEqual(['BAD NAME', 'MULTI', 'NUM', 'PATH'])
  })
  it('nothing is exported for a missing or malformed field', () => {
    for (const v of [undefined, null, 'A=B', ['A=B'], 3]) expect(agentEnvLaunchExports(v)).toEqual({ exports: '', skipped: [] })
  })
  it('the launch command reads the field and exports it right after the state fence, before every other fixed export', () => {
    const src = readFileSync(join(ROOT, 'src', 'web', 'agent-process.ts'), 'utf8')
    const fn = src.slice(src.indexOf('export async function startAgentProcess('))
    expect(fn).toContain('const agentEnv = agentEnvLaunchExports(readAgentEnv(name))')
    const launch = fn.slice(fn.indexOf('const buildLaunchCmd = (launchCwd: string) =>'))
    const line = launch.slice(0, launch.indexOf('\n'))
    const at = line.indexOf('${agentEnv.exports}')
    expect(at).toBe(line.indexOf('${stateFence}') + '${stateFence}'.length)
    for (const fixed of ['${autoUpdaterEnv}', '${byoUnsetEnv}', '${promptSuggestionEnv}', '${channelSetup}', '${apiKeyEnv}', '${claudeConfigEnv}', '${oauthTokenEnv}', '${providerEnv}', '${codeModeEnv}', 'cd "${launchCwd}"']) {
      expect(line.indexOf(fixed), fixed).toBeGreaterThan(at)
    }
  })
})

// PUT /api/agents/:name, on the same harness as agent-write-owner-gated.test.ts.
const { initDatabase, getDb, createDashboardUser } = await import('../db.js')
const { createSession, _clearSessionCacheForTest } = await import('../web/auth-sessions.js')
const { SESSION_COOKIE_NAME } = await import('../web/auth-gate.js')
const { tryHandleAgents } = await import('../web/routes/agents.js')
const { agentDir, readAgentEnv } = await import('../web/agent-config.js')
const { writeEngineBoundaryRecord } = await import('../web/agent-engine-boundary.js')
const { PROJECT_ROOT, MAIN_AGENT_ID } = await import('../config.js')

const AGENT = '__test-agent-env-field'
const DIR = agentDir(AGENT)
const CONFIG = join(DIR, 'agent-config.json')

type Auth = { kind: 'token' | 'session' } | undefined
async function put(name: string, auth: Auth, body: unknown, headers: Record<string, string> = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as http.IncomingMessage
  req.headers = headers
  ;(req as any).url = `/api/agents/${name}`
  ;(req as any).method = 'PUT'
  const out: { status: number; body: any } = { status: 0, body: null }
  const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end(c?: string) { if (c) { try { out.body = JSON.parse(c) } catch { out.body = c } } } }
  const url = new URL(`http://127.0.0.1:3420/api/agents/${name}`)
  expect(await tryHandleAgents({ req, res, path: url.pathname, method: 'PUT', url, auth } as any, join(PROJECT_ROOT, 'web'))).toBe(true)
  return { status: out.status || 200, body: out.body }
}
let ownerId = 0
const owner = () => ({ cookie: `${SESSION_COOKIE_NAME}=${createSession({ userId: ownerId, username: 'owner' })}` })

beforeAll(() => { initDatabase(':memory:') })
beforeEach(() => {
  getDb().exec('DELETE FROM auth_sessions; DELETE FROM dashboard_users')
  _clearSessionCacheForTest()
  ownerId = createDashboardUser('owner', 'x'.repeat(60)).id
  rmSync(DIR, { recursive: true, force: true })
  mkdirSync(DIR, { recursive: true })
  writeFileSync(CONFIG, '{"model":"claude-opus-5"}\n')
})
afterAll(() => { rmSync(DIR, { recursive: true, force: true }) })

describe('PUT /api/agents/:name env', () => {
  it('the shared token is refused and nothing is written', async () => {
    const r = await put(AGENT, { kind: 'token' }, { env: { TEAM_AGENT_LABEL: 'x' } })
    expect(r.status).toBe(403)
    expect(readFileSync(CONFIG, 'utf8')).toBe('{"model":"claude-opus-5"}\n')
  })
  it('the owner saves it, and it reads back as saved', async () => {
    const r = await put(AGENT, { kind: 'token' }, { env: { TEAM_AGENT_LABEL: 'helper', MY_TOOL_MODE: 'fast' } }, owner())
    expect(r.status).toBe(200)
    expect(readAgentEnv(AGENT)).toEqual({ TEAM_AGENT_LABEL: 'helper', MY_TOOL_MODE: 'fast' })
    expect(JSON.parse(readFileSync(CONFIG, 'utf8')).model).toBe('claude-opus-5')
  })
  it('one reserved entry: 400 with every refused name, and nothing is written, the model in the same body neither', async () => {
    await put(AGENT, { kind: 'token' }, { env: { KEEP: 'me' } }, owner())
    const before = readFileSync(CONFIG, 'utf8')
    const r = await put(AGENT, { kind: 'token' }, { model: 'claude-sonnet-5', env: { OK_ONE: 'x', NODE_OPTIONS: '--require /tmp/x.js', Https_Proxy: 'http://x' } }, owner())
    expect(r.status).toBe(400)
    expect(r.body.rejected.map((x: { name: string }) => x.name)).toEqual(['NODE_OPTIONS', 'Https_Proxy'])
    expect(r.body.error).toContain('Vault')
    expect(readFileSync(CONFIG, 'utf8')).toBe(before)
  })
  it('null (or {}) clears the field', async () => {
    await put(AGENT, { kind: 'token' }, { env: { KEEP: 'me' } }, owner())
    expect((await put(AGENT, { kind: 'token' }, { env: null }, owner())).status).toBe(200)
    expect(readAgentEnv(AGENT)).toBeUndefined()
  })
  it('the main agent is refused: channels.sh starts it, its PUT branch is read-only for the field', async () => {
    const r = await put(MAIN_AGENT_ID, { kind: 'token' }, { env: { TEAM_AGENT_LABEL: 'x' } }, owner())
    expect(r.status).toBe(400)
    expect(String(r.body.error)).toContain('read-only')
  })
  it('a Codex agent is refused (nothing would export the field), clearing stays allowed', async () => {
    writeEngineBoundaryRecord(AGENT, { engine: 'codex', codexConfigDir: '/tmp/codex-home-env-test', codexIdentity: 'seat', codexSandbox: 'relay', origin: 'api' })
    const before = readFileSync(CONFIG, 'utf8')
    const r = await put(AGENT, { kind: 'token' }, { env: { TEAM_AGENT_LABEL: 'x' } }, owner())
    expect(r.status).toBe(400)
    expect(String(r.body.error)).toContain('Codex')
    expect(readFileSync(CONFIG, 'utf8')).toBe(before)
    expect((await put(AGENT, { kind: 'token' }, { env: null }, owner())).status).toBe(200)
  })
})
