// CHANALLOWGUARD1209 follow-up (#3424 review, note 1): the guard's DEFAULT dependencies. channel-drop-guard.test.ts
// injects every dependency, so a default that looked in a wrong place passed all of it. The review left three
// mutants green: primary() without the mainChannelUnconfigured check, the evidence log read from a wrong dir, and
// the "skipped" log read for a wrong working dir.
//
// Here one tick runs on the resolved defaults against a temp tree. Injected: `now` (the fixture's clock) and
// `allowlistLeavesOut` (its default reads the machine-wide managed-settings.json, which a test must not depend on;
// that reader has its own test on a temp file). Everything else is the default: the configured-channel rule, the
// provider's plugin id and MCP server name, the MCP log of THIS install's working dir, the plugin's state dir, the
// main session's transcript dirs, the scan, and the owner alert.
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const sandbox = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs') as typeof import('node:fs')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const path = require('node:path') as typeof import('node:path')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require('node:os') as typeof import('node:os')
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chan-drop-defaults-')))
  const install = path.join(root, 'install')
  const home = path.join(root, 'home')
  fs.mkdirSync(path.join(install, 'store'), { recursive: true })
  fs.mkdirSync(home)
  return { root, install, home, sent: [] as Array<{ key: string; text: string; cooldownMs: number | undefined; ownerDirect: boolean | undefined }> }
})
vi.mock('../config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config.js')>()
  return { ...actual, PROJECT_ROOT: sandbox.install, STORE_DIR: join(sandbox.install, 'store'), CHANNEL_PROVIDER: 'telegram' }
})
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, default: { ...actual, homedir: () => sandbox.home }, homedir: () => sandbox.home }
})
// The default alert is the dashboard's own owner message: recorded here, never sent.
vi.mock('../web/routine-alert.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../web/routine-alert.js')>()
  return {
    ...actual,
    sendOwnerActionAlert: (key: string, text: string, opts: { cooldownMs?: number; ownerDirect?: boolean } = {}) => {
      sandbox.sent.push({ key, text, cooldownMs: opts.cooldownMs, ownerDirect: opts.ownerDirect })
      return true
    },
  }
})

import { ALLOWLIST_ALERT_COOLDOWN_MS, checkChannelDrops, resetDropGuardState } from '../web/channel-drop-guard.js'
import { cwdSlug } from '../web/org-managed-settings.js'
import { encodeClaudeProjectDir } from '../claude-project-dir.js'

const TELEGRAM_ID = 'telegram@claude-plugins-official'
const SKIPPED = "Channel notifications skipped: plugin telegram@claude-plugins-official is not on your org's approved channels list (set allowedChannelPlugins in managed settings)"
const CHAT = '555000111'
const NOW = 1_796_797_800_000
const MINUTE = 60 * 1000

// Where each default has to look, spelled out here and not asked from the code under test.
const TOKEN_ENV = join(sandbox.install, '.claude', 'channels', 'telegram', '.env')
const STATE_DIR = join(sandbox.root, 'plugin-state')
const CACHE_ROOT = process.platform === 'darwin'
  ? join(sandbox.home, 'Library', 'Caches', 'claude-cli-nodejs')
  : join(sandbox.home, '.cache', 'claude-cli-nodejs')
const MCP_LOG_DIR = join(CACHE_ROOT, cwdSlug(sandbox.install), 'mcp-logs-plugin-telegram-telegram')
// The isolated main-agent config root; the shared one (<home>/.claude) is a default too.
const TRANSCRIPT_DIR = join(sandbox.install, '.channels-config', 'projects', encodeClaudeProjectDir(sandbox.install))

const ENV_KEYS = ['HOME', 'TELEGRAM_STATE_DIR', 'XDG_CACHE_HOME', 'MAIN_AGENT_CONFIG_DIR'] as const
const savedEnv = new Map<string, string | undefined>()

function write(file: string, content: string, mtimeMs?: number): void {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, content)
  if (mtimeMs !== undefined) utimesSync(file, mtimeMs / 1000, mtimeMs / 1000)
}

const configure = (): void => write(TOKEN_ENV, 'TELEGRAM_BOT_TOKEN=fixture-not-a-token\n')
const logEvidence = (messageId: string, at: number): void =>
  write(join(STATE_DIR, 'inbound-evidence.jsonl'), JSON.stringify({ chat_id: CHAT, message_id: messageId, text: 'the owner wrote this', at }) + '\n')
const logSkipped = (dir: string = MCP_LOG_DIR): void =>
  write(join(dir, '2026-12-09T03-06-12-000Z.jsonl'), JSON.stringify({ debug: SKIPPED }) + '\n')
/** A transcript the session wrote after the message, with or without the message's channel tag. */
const writeTranscript = (messageId: string | null): void => {
  const line = messageId === null
    ? { type: 'user', message: { role: 'user', content: 'something else' } }
    : { type: 'user', message: { role: 'user', content: `<channel source="plugin:telegram:telegram" chat_id="${CHAT}" message_id="${messageId}">hi</channel>` } }
  write(join(TRANSCRIPT_DIR, 'session.jsonl'), JSON.stringify(line) + '\n', NOW)
}

const tick = () => checkChannelDrops({ now: () => NOW, allowlistLeavesOut: () => false })

beforeEach(() => {
  for (const k of ENV_KEYS) savedEnv.set(k, process.env[k])
  // mainConfigRoots() prefers $HOME over homedir(); the plugin's state dir is the one the plugin itself runs with.
  process.env['HOME'] = sandbox.home
  process.env['TELEGRAM_STATE_DIR'] = STATE_DIR
  delete process.env['XDG_CACHE_HOME']
  delete process.env['MAIN_AGENT_CONFIG_DIR']
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    const v = savedEnv.get(k)
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  for (const d of ['home', 'install', 'plugin-state', 'elsewhere']) rmSync(join(sandbox.root, d), { recursive: true, force: true })
  mkdirSync(join(sandbox.install, 'store'), { recursive: true })
  mkdirSync(sandbox.home)
  sandbox.sent.length = 0
  resetDropGuardState()
})

afterAll(() => {
  rmSync(sandbox.root, { recursive: true, force: true })
})

// claudeCacheRoot() knows no cache dir on Windows, so the MCP-log signal has nothing to read there.
describe.skipIf(process.platform === 'win32')('one tick on the default dependencies', () => {
  it('a deaf session: the skipped line of THIS install and the message in the plugin state dir are both found and alerted', async () => {
    configure()
    logSkipped()
    logEvidence('7001', NOW - 2 * MINUTE)
    writeTranscript(null)

    const findings = await tick()

    expect(findings).toEqual([
      { kind: 'skipped-log', pluginId: TELEGRAM_ID, notListed: false },
      { kind: 'undelivered', count: 1, oldestAgeMs: 2 * MINUTE },
    ])
    expect(sandbox.sent.map(s => [s.key, s.cooldownMs])).toEqual([
      [`channel-skipped:${TELEGRAM_ID}`, ALLOWLIST_ALERT_COOLDOWN_MS],
      ['channel-undelivered:main', undefined],
    ])
    for (const s of sandbox.sent) {
      expect(s.text).not.toContain('the owner wrote this')
      expect(s.text).not.toContain(CHAT)
    }
    // ALERTINBOX1128: the main session is deaf to the owner, so both alerts are ownerDirect: ALERT_ROUTE=main-agent
    // must not take them to the inbox of the session they are about.
    expect(sandbox.sent.map(s => s.ownerDirect)).toEqual([true, true])
  })

  it('no token in the install: there is no primary channel to guard, the same tree raises nothing', async () => {
    logSkipped()
    logEvidence('7001', NOW - 2 * MINUTE)
    writeTranscript(null)

    expect(await tick()).toEqual([])
    expect(sandbox.sent).toEqual([])
  })

  it('a skipped line in the log of another working dir is not this session', async () => {
    configure()
    logSkipped(join(CACHE_ROOT, cwdSlug(join(sandbox.root, 'elsewhere')), 'mcp-logs-plugin-telegram-telegram'))

    expect(await tick()).toEqual([])
    expect(sandbox.sent).toEqual([])
  })

  it('an evidence log outside the plugin state dir is not read', async () => {
    configure()
    // The legacy shared dir and the mocked install dir: neither is where this plugin runs (TELEGRAM_STATE_DIR is).
    for (const dir of [join(sandbox.home, '.claude', 'channels', 'telegram'), join(sandbox.install, '.claude', 'channels', 'discord')]) {
      write(join(dir, 'inbound-evidence.jsonl'), JSON.stringify({ chat_id: CHAT, message_id: '7002', text: 'x', at: NOW - 2 * MINUTE }) + '\n')
    }
    writeTranscript(null)

    expect(await tick()).toEqual([])
    expect(sandbox.sent).toEqual([])
  })

  it('the default transcript dirs are scanned: the tag in the main session transcript means delivered', async () => {
    configure()
    logEvidence('7001', NOW - 2 * MINUTE)
    writeTranscript('7001')

    expect(await tick()).toEqual([])
    expect(sandbox.sent).toEqual([])
  })

  it('an idle session (its transcript was last written before the message): undelivered, as in the measured case', async () => {
    configure()
    logEvidence('7001', NOW - 2 * MINUTE)
    write(join(TRANSCRIPT_DIR, 'session.jsonl'), JSON.stringify({ type: 'user', message: { role: 'user', content: 'earlier' } }) + '\n', NOW - 10 * MINUTE)

    expect(await tick()).toEqual([{ kind: 'undelivered', count: 1, oldestAgeMs: 2 * MINUTE }])
    expect(sandbox.sent.map(s => s.key)).toEqual(['channel-undelivered:main'])
  })

  it('no transcript where the session writes: nothing is claimed about the logged message', async () => {
    configure()
    logEvidence('7001', NOW - 2 * MINUTE)

    expect(await tick()).toEqual([])
    expect(sandbox.sent).toEqual([])
  })
})
