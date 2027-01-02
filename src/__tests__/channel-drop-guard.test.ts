// CHANALLOWGUARD1209: a managed-settings allowedChannelPlugins list without the main channel's plugin makes Claude
// Code drop every inbound message while the bot keeps polling and answering. Measured 2026-12-09: a set-up step wrote
// the list with gromzo-channel only, the main Telegram session's next start logged "Channel notifications skipped"
// once, and five owner messages went nowhere with every monitor green.
//
// What is pinned: the list alone decides (no list, a listed plugin, broken JSON claim nothing); the "skipped" line is
// matched in both wordings Claude Code has used, for the named plugin only, in the newest log only; the launcher's
// shell twin answers like the TypeScript rule on the same fixtures; a logged message with no channel tag in any
// transcript a minute later is reported once, also when the session wrote nothing since (the measured case), and
// never when there is no transcript to look at; the alert carries neither the message text nor the chat id; the
// three respawn paths, the launcher and the dashboard start are wired.
import { describe, it, expect, afterEach, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  channelSkippedInNewestLog, cwdSlug, isChannelSkippedLine, isGromzoSkippedLine, localAllowlistLeavesOut, managedSettingsPath,
  mcpLogDirOf, readLocalAllowlistLeavesOut,
} from '../web/org-managed-settings.js'
import {
  ALLOWLIST_ALERT_COOLDOWN_MS, DROP_GRACE_MS, DROP_LOOKBACK_MS, anyTranscriptIn, checkChannelDrops, formatNotListedAlert,
  formatSkippedAlert, formatUndeliveredAlert, resetDropGuardState, undeliveredOf, warnIfPrimaryNotAllowlisted,
  type DropGuardDeps, type GuardedChannel,
} from '../web/channel-drop-guard.js'
import { scanTranscripts, type EvidenceEntry } from '../web/telegram-inbound-replay.js'

const ROOT = resolve(__dirname, '..', '..')
const TELEGRAM_ID = 'telegram@claude-plugins-official'
const GROMZO = { plugin: 'gromzo-channel', marketplace: 'gromzo-local' }
const TELEGRAM = { plugin: 'telegram', marketplace: 'claude-plugins-official' }
// The file as it stood on the measured install, 2026-12-08 20:13:51.
const MEASURED_FILE = JSON.stringify({ channelsEnabled: true, allowedChannelPlugins: [GROMZO] }, null, 2)
// The line of the measured session's MCP log (2.1.339), and the wording org-managed-settings.ts was written against.
const SKIPPED_2_1_339 = "Channel notifications skipped: plugin telegram@claude-plugins-official is not on your org's approved channels list (set allowedChannelPlugins in managed settings)"
const SKIPPED_OLD = 'Channel notifications skipped: plugin telegram@claude-plugins-official is not on the approved channels allowlist'
const CHANNEL: GuardedChannel = { type: 'telegram', pluginId: TELEGRAM_ID, mcpServerName: 'plugin:telegram:telegram' }
const CHAT = '555000111'
const NOW = 1_796_797_800_000

let roots: string[] = []
function tmpRoot(): string {
  const d = mkdtempSync(join(tmpdir(), 'chan-drop-'))
  roots.push(d)
  return d
}

afterEach(() => {
  for (const d of roots) rmSync(d, { recursive: true, force: true })
  roots = []
  resetDropGuardState()
  vi.restoreAllMocks()
})

// What the list says, and whether it leaves telegram@claude-plugins-official out.
const FIXTURES: Array<{ name: string; raw: string; leavesOut: boolean }> = [
  { name: 'the measured file: a list with another plugin only', raw: MEASURED_FILE, leavesOut: true },
  { name: 'both plugins listed', raw: JSON.stringify({ channelsEnabled: true, allowedChannelPlugins: [GROMZO, TELEGRAM] }), leavesOut: false },
  { name: 'an empty list', raw: JSON.stringify({ channelsEnabled: true, allowedChannelPlugins: [] }), leavesOut: true },
  { name: 'no list at all (the default channels pass)', raw: JSON.stringify({ channelsEnabled: true }), leavesOut: false },
  { name: 'the list is not an array', raw: JSON.stringify({ allowedChannelPlugins: 'telegram' }), leavesOut: false },
  { name: 'the same plugin from another marketplace is another plugin', raw: JSON.stringify({ allowedChannelPlugins: [{ plugin: 'telegram', marketplace: 'other' }] }), leavesOut: true },
  { name: 'a string entry is not the Claude Code shape', raw: JSON.stringify({ allowedChannelPlugins: ['telegram@claude-plugins-official', null] }), leavesOut: true },
  { name: 'a list without channelsEnabled is reported too', raw: JSON.stringify({ allowedChannelPlugins: [GROMZO] }), leavesOut: true },
  { name: 'an empty object', raw: '{}', leavesOut: false },
  { name: 'not an object', raw: '[]', leavesOut: false },
  { name: 'broken JSON claims nothing', raw: '{ "allowedChannelPlugins": [ {"plugin":"gromzo-channel"', leavesOut: false },
]

describe('the local allowlist rule (pure)', () => {
  for (const f of FIXTURES) {
    it(f.name, () => {
      expect(localAllowlistLeavesOut(f.raw, TELEGRAM_ID)).toBe(f.leavesOut)
    })
  }

  it('no file claims nothing, and the plugin that IS on the measured list is not reported', () => {
    expect(localAllowlistLeavesOut(null, TELEGRAM_ID)).toBe(false)
    expect(localAllowlistLeavesOut(MEASURED_FILE, 'gromzo-channel@gromzo-local')).toBe(false)
  })

  it('the file on disk: missing is false, the measured content is true, an oversized file is not read', () => {
    const dir = tmpRoot()
    const file = join(dir, 'managed-settings.json')
    expect(readLocalAllowlistLeavesOut(TELEGRAM_ID, file)).toBe(false)
    writeFileSync(file, MEASURED_FILE)
    expect(readLocalAllowlistLeavesOut(TELEGRAM_ID, file)).toBe(true)
    writeFileSync(file, JSON.stringify({ allowedChannelPlugins: [GROMZO], pad: 'x'.repeat(256 * 1024) }))
    expect(readLocalAllowlistLeavesOut(TELEGRAM_ID, file)).toBe(false)
  })

  it('the managed-settings path per platform', () => {
    expect(managedSettingsPath('linux', {})).toBe('/etc/claude-code/managed-settings.json')
    expect(managedSettingsPath('darwin', {})).toBe('/Library/Application Support/ClaudeCode/managed-settings.json')
    expect(managedSettingsPath('win32', { ProgramData: 'D:\\PD' })).toBe(join('D:\\PD', 'ClaudeCode', 'managed-settings.json'))
  })
})

describe('the launcher twin answers like the TypeScript rule', () => {
  const leavesOut = (file: string, pluginId: string): boolean => {
    try {
      execFileSync('bash', ['-c', `. "${ROOT}/scripts/channel-allowlist-warn.sh"; channel_allowlist_leaves_out "$1" "$2"`, 'x', pluginId, file])
      return true
    } catch {
      return false
    }
  }
  const warning = (file: string, pluginId: string): string =>
    execFileSync('bash', ['-c', `. "${ROOT}/scripts/channel-allowlist-warn.sh"; channel_allowlist_warning "$1" "$2" "$3"`, 'x', '/opt/install dir', pluginId, file]).toString()

  it('every fixture: the same answer from both', () => {
    const dir = tmpRoot()
    FIXTURES.forEach((f, i) => {
      const file = join(dir, `f${i}.json`)
      writeFileSync(file, f.raw)
      expect(leavesOut(file, TELEGRAM_ID), f.name).toBe(f.leavesOut)
      expect(leavesOut(file, TELEGRAM_ID), f.name).toBe(localAllowlistLeavesOut(f.raw, TELEGRAM_ID))
    })
  })

  it('no file, an empty plugin id: nothing is claimed', () => {
    const dir = tmpRoot()
    expect(leavesOut(join(dir, 'absent.json'), TELEGRAM_ID)).toBe(false)
    const file = join(dir, 'm.json')
    writeFileSync(file, MEASURED_FILE)
    expect(leavesOut(file, '')).toBe(false)
  })

  it('the warning line names the file, the plugin and the fix; a listed plugin prints nothing', () => {
    const dir = tmpRoot()
    const file = join(dir, 'm.json')
    writeFileSync(file, MEASURED_FILE)
    const out = warning(file, TELEGRAM_ID)
    expect(out).toContain('channels.sh: WARNING:')
    expect(out).toContain(file)
    expect(out).toContain(`--add-plugin ${TELEGRAM_ID}`)
    expect(out).toContain('"/opt/install dir/scripts/lib/managed-settings-write.py"')
    expect(warning(file, 'gromzo-channel@gromzo-local')).toBe('')
  })

  it('channels.sh sources the helper and warns for the primary plugin on stderr', () => {
    const sh = readFileSync(join(ROOT, 'scripts', 'channels.sh'), 'utf-8')
    expect(sh).toContain('. "$INSTALL_DIR/scripts/channel-allowlist-warn.sh"')
    expect(sh).toMatch(/channel_allowlist_warning "\$INSTALL_DIR" "\$PLUGIN_ID" >&2/)
    // After the plugin id is final (the --channels argument is built from it), before the session is started.
    expect(sh.indexOf('CHANNELS_ARG="--channels plugin:${PLUGIN_ID}')).toBeGreaterThan(0)
    expect(sh.indexOf('channel_allowlist_warning "$INSTALL_DIR"')).toBeGreaterThan(sh.indexOf('CHANNELS_ARG="--channels plugin:${PLUGIN_ID}'))
  })
})

describe('the "skipped" line', () => {
  it('both wordings match, for the named plugin only', () => {
    expect(isChannelSkippedLine(SKIPPED_2_1_339, 'telegram')).toBe(true)
    expect(isChannelSkippedLine(SKIPPED_OLD, 'telegram')).toBe(true)
    expect(isChannelSkippedLine(SKIPPED_2_1_339, 'gromzo-channel')).toBe(false)
    expect(isChannelSkippedLine(SKIPPED_2_1_339.replace('telegram@', 'telegram-coordinator@'), 'telegram')).toBe(false)
    expect(isChannelSkippedLine(SKIPPED_2_1_339, '')).toBe(false)
  })

  it('another reason to skip is not this one', () => {
    expect(isChannelSkippedLine('Channel notifications skipped: plugin telegram@claude-plugins-official is not in the --channels list', 'telegram')).toBe(false)
    expect(isChannelSkippedLine('Channel notifications registered', 'telegram')).toBe(false)
  })

  it('the Gromzo check reads the 2.1.339 wording too', () => {
    expect(isGromzoSkippedLine(SKIPPED_2_1_339.replace('telegram@claude-plugins-official', 'gromzo-channel@gromzo-local'))).toBe(true)
    expect(isGromzoSkippedLine(SKIPPED_2_1_339)).toBe(false)
  })

  it('the MCP log folder of a server name', () => {
    expect(mcpLogDirOf('plugin:telegram:telegram')).toBe('mcp-logs-plugin-telegram-telegram')
    expect(mcpLogDirOf('plugin:gromzo-channel:gromzo')).toBe('mcp-logs-plugin-gromzo-channel-gromzo')
  })

  it('only the newest session log counts', () => {
    const cache = tmpRoot()
    const cwd = '/home/someone/marveen'
    const dir = join(cache, cwdSlug(cwd), 'mcp-logs-plugin-telegram-telegram')
    mkdirSync(dir, { recursive: true })
    const line = (debug: string) => JSON.stringify({ debug, timestamp: '2026-12-09T03:06:49.857Z', sessionId: 's', cwd }) + '\n'
    const deaf = join(dir, '2026-12-09T03-06-49-414Z.jsonl')
    writeFileSync(deaf, line('Successfully connected (transport: stdio) in 423ms') + line(SKIPPED_2_1_339))
    utimesSync(deaf, 1000, 1000)
    expect(channelSkippedInNewestLog(cache, cwd, 'mcp-logs-plugin-telegram-telegram', 'telegram')).toBe(true)
    expect(channelSkippedInNewestLog(cache, cwd, 'mcp-logs-plugin-telegram-telegram', 'gromzo-channel')).toBe(false)
    // After the fix and a restart: the new session's log registers, the old file stays on disk.
    const fixed = join(dir, '2026-12-09T06-54-56-000Z.jsonl')
    writeFileSync(fixed, line('Channel notifications registered'))
    utimesSync(fixed, 2000, 2000)
    expect(channelSkippedInNewestLog(cache, cwd, 'mcp-logs-plugin-telegram-telegram', 'telegram')).toBe(false)
    expect(channelSkippedInNewestLog(null, cwd, 'mcp-logs-plugin-telegram-telegram', 'telegram')).toBe(false)
    expect(channelSkippedInNewestLog(cache, '/elsewhere', 'mcp-logs-plugin-telegram-telegram', 'telegram')).toBe(false)
  })
})

function entry(messageId: string, at: number, text = 'titkos szoveg'): EvidenceEntry {
  return { chatId: CHAT, messageId, text, at }
}

/** One transcript line in which the plugin's channel tag sits inside a JSON string, as Claude Code writes it. */
function transcriptLine(msg: string): string {
  return JSON.stringify({
    type: 'queue-operation', operation: 'enqueue',
    content: `<channel source="plugin:telegram:telegram" chat_id="${CHAT}" message_id="${msg}" user="u">hi</channel>`,
  }) + '\n'
}

function writeTranscript(dir: string, name: string, content: string, mtimeMs: number): void {
  mkdirSync(dir, { recursive: true })
  const p = join(dir, name)
  writeFileSync(p, content)
  utimesSync(p, mtimeMs / 1000, mtimeMs / 1000)
}

describe('which logged messages the session did not get (pure)', () => {
  const e1 = entry('18823', NOW - 5 * 60_000)
  const e2 = entry('18824', NOW - 4 * 60_000)
  const e3 = entry('18825', NOW - 3 * 60_000)
  const status = new Map<string, 'seen' | 'missing' | 'blind'>([
    [`${CHAT}:18823`, 'seen'], [`${CHAT}:18824`, 'missing'], [`${CHAT}:18825`, 'blind'],
  ])

  it('with transcripts present: missing and blind are undelivered, seen is not', () => {
    expect(undeliveredOf([e1, e2, e3], status, true).map(e => e.messageId)).toEqual(['18824', '18825'])
  })

  it('without any transcript nothing is claimed about a blind message', () => {
    expect(undeliveredOf([e1, e2, e3], status, false).map(e => e.messageId)).toEqual(['18824'])
  })

  it('a message the scan said nothing about counts as blind', () => {
    expect(undeliveredOf([entry('1', NOW)], new Map(), true)).toHaveLength(1)
    expect(undeliveredOf([entry('1', NOW)], new Map(), false)).toHaveLength(0)
  })
})

describe('one tick of the guard', () => {
  function deps(over: Partial<DropGuardDeps> = {}): { d: Partial<DropGuardDeps>; alerts: Array<{ key: string; text: string; cooldownMs?: number }> } {
    const alerts: Array<{ key: string; text: string; cooldownMs?: number }> = []
    const d: Partial<DropGuardDeps> = {
      now: () => NOW,
      primary: () => CHANNEL,
      allowlistLeavesOut: () => false,
      skippedInNewestLog: () => false,
      evidence: () => [],
      transcriptDirs: () => [],
      scan: scanTranscripts,
      transcriptsExist: anyTranscriptIn,
      alert: (key, text, cooldownMs) => { alerts.push({ key, text, cooldownMs }) },
      ...over,
    }
    return { d, alerts }
  }

  it('a healthy channel: nothing found, nobody alerted', async () => {
    const { d, alerts } = deps()
    expect(await checkChannelDrops(d)).toEqual([])
    expect(alerts).toEqual([])
  })

  it('no primary channel to guard (no token yet): nothing is read', async () => {
    const { d, alerts } = deps({
      primary: () => null,
      allowlistLeavesOut: () => { throw new Error('must not be read') },
    })
    expect(await checkChannelDrops(d)).toEqual([])
    expect(alerts).toEqual([])
  })

  it('the list leaves the plugin out while the session still listens: the next start is announced', async () => {
    const { d, alerts } = deps({ allowlistLeavesOut: id => id === TELEGRAM_ID })
    expect(await checkChannelDrops(d)).toEqual([{ kind: 'not-listed', pluginId: TELEGRAM_ID }])
    expect(alerts).toHaveLength(1)
    expect(alerts[0]!.key).toBe(`channel-allowlist:${TELEGRAM_ID}`)
    expect(alerts[0]!.cooldownMs).toBe(ALLOWLIST_ALERT_COOLDOWN_MS)
    expect(alerts[0]!.text).toContain(`--add-plugin ${TELEGRAM_ID}`)
    expect(alerts[0]!.text).toContain('következő indulásától')
  })

  it('the session log says skipped: ONE alert, it says the session is deaf now and names the list as the cause', async () => {
    const seen: Array<{ logDir: string; plugin: string }> = []
    const { d, alerts } = deps({
      allowlistLeavesOut: () => true,
      skippedInNewestLog: (logDir, plugin) => { seen.push({ logDir, plugin }); return true },
    })
    expect(await checkChannelDrops(d)).toEqual([{ kind: 'skipped-log', pluginId: TELEGRAM_ID, notListed: true }])
    expect(seen).toEqual([{ logDir: 'mcp-logs-plugin-telegram-telegram', plugin: 'telegram' }])
    expect(alerts.map(a => a.key)).toEqual([`channel-skipped:${TELEGRAM_ID}`])
    expect(alerts[0]!.text).toContain('most nem kap')
    expect(alerts[0]!.text).toContain(`--add-plugin ${TELEGRAM_ID}`)
  })

  it('skipped while the local list allows the plugin: the organization settings are pointed at, no fix command', async () => {
    const { d, alerts } = deps({ skippedInNewestLog: () => true })
    expect(await checkChannelDrops(d)).toEqual([{ kind: 'skipped-log', pluginId: TELEGRAM_ID, notListed: false }])
    expect(alerts[0]!.text).toContain('claude.ai')
    expect(alerts[0]!.text).not.toContain('--add-plugin')
  })

  it('the measured case: an idle session, the plugin logged four messages, no transcript was written since', async () => {
    const dir = join(tmpRoot(), 'projects', 'p')
    // The session's last write was five minutes before the first message.
    writeTranscript(dir, 's.jsonl', transcriptLine('18811'), NOW - 12 * 60_000)
    const logged = [entry('18823', NOW - 7 * 60_000), entry('18824', NOW - 5 * 60_000), entry('18825', NOW - 2 * 60_000), entry('18826', NOW - 100_000)]
    const { d, alerts } = deps({ evidence: () => logged, transcriptDirs: () => [dir] })
    const found = await checkChannelDrops(d)
    expect(found).toEqual([{ kind: 'undelivered', count: 4, oldestAgeMs: 7 * 60_000 }])
    expect(alerts.map(a => a.key)).toEqual(['channel-undelivered:main'])
    expect(alerts[0]!.text).toContain('4 Telegram-üzenet')
    expect(alerts[0]!.text).toContain('7 perce')
    // Never the message text, never the chat id.
    expect(alerts[0]!.text).not.toContain('titkos')
    expect(alerts[0]!.text).not.toContain(CHAT)
    // Reported once: the next tick has nothing new to say.
    expect(await checkChannelDrops(d)).toEqual([])
    expect(alerts).toHaveLength(1)
  })

  it('a transcript written since the message without its tag: undelivered; with its tag: delivered', async () => {
    const dir = join(tmpRoot(), 'projects', 'p')
    writeTranscript(dir, 's.jsonl', transcriptLine('18829'), NOW - 30_000)
    const { d, alerts } = deps({
      evidence: () => [entry('18828', NOW - 3 * 60_000), entry('18829', NOW - 2 * 60_000)],
      transcriptDirs: () => [dir],
    })
    expect(await checkChannelDrops(d)).toEqual([{ kind: 'undelivered', count: 1, oldestAgeMs: 3 * 60_000 }])
    expect(alerts).toHaveLength(1)
  })

  it('inside the grace and past the lookback nothing is said', async () => {
    const dir = join(tmpRoot(), 'projects', 'p')
    writeTranscript(dir, 's.jsonl', transcriptLine('1'), NOW - 60 * 60_000)
    const { d, alerts } = deps({
      evidence: () => [entry('2', NOW - (DROP_GRACE_MS - 1000)), entry('3', NOW - (DROP_LOOKBACK_MS + 1000))],
      transcriptDirs: () => [dir],
    })
    expect(await checkChannelDrops(d)).toEqual([])
    expect(alerts).toEqual([])
  })

  it('a message still inside the grace is reported on a later tick, once it is old enough', async () => {
    const dir = join(tmpRoot(), 'projects', 'p')
    writeTranscript(dir, 's.jsonl', transcriptLine('1'), NOW - 60 * 60_000)
    let now = NOW
    const { d, alerts } = deps({ now: () => now, evidence: () => [entry('2', NOW - 10_000)], transcriptDirs: () => [dir] })
    expect(await checkChannelDrops(d)).toEqual([])
    now = NOW + DROP_GRACE_MS
    expect(await checkChannelDrops(d)).toHaveLength(1)
    expect(alerts).toHaveLength(1)
  })

  it('no transcript anywhere: we are not looking where the session writes, nothing is claimed', async () => {
    const dir = join(tmpRoot(), 'projects', 'empty')
    mkdirSync(dir, { recursive: true })
    const { d, alerts } = deps({ evidence: () => [entry('18823', NOW - 5 * 60_000)], transcriptDirs: () => [dir, join(dir, 'absent')] })
    expect(await checkChannelDrops(d)).toEqual([])
    expect(alerts).toEqual([])
  })

  it('a provider without an evidence log is not scanned', async () => {
    const { d, alerts } = deps({
      primary: () => ({ type: 'slack', pluginId: 'slack-channel@marveen-marketplace', mcpServerName: 'plugin:slack-channel:slack' }),
      scan: () => { throw new Error('must not scan') },
    })
    expect(await checkChannelDrops(d)).toEqual([])
    expect(alerts).toEqual([])
  })
})

describe('the texts', () => {
  it('the fix command quotes the paths and names the plugin', () => {
    const text = formatNotListedAlert(TELEGRAM_ID, 'marveen-channels', '/etc/claude-code/managed-settings.json', '/home/x/my install')
    expect(text).toContain('sudo python3 -I "/home/x/my install/scripts/lib/managed-settings-write.py" "/etc/claude-code/managed-settings.json" --add-plugin telegram@claude-plugins-official')
    expect(text).toContain('marveen-channels')
  })

  it('the skipped text with and without the list as the cause', () => {
    expect(formatSkippedAlert(TELEGRAM_ID, 's', true, '/f', '/r')).toContain('--add-plugin')
    expect(formatSkippedAlert(TELEGRAM_ID, 's', false, '/f', '/r')).not.toContain('--add-plugin')
  })

  it('the undelivered text rounds the age to at least a minute', () => {
    expect(formatUndeliveredAlert(1, 20_000, 's')).toContain('1 perce')
    expect(formatUndeliveredAlert(5, 9 * 60_000 + 10_000, 's')).toContain('9 perce')
  })
})

describe('the start-up half (the respawn paths)', () => {
  it('a list that leaves the plugin out: logged, alerted, true', () => {
    const alerts: string[] = []
    const got = warnIfPrimaryNotAllowlisted(TELEGRAM_ID, 'test', { leavesOut: () => true, alert: key => { alerts.push(key) }, file: '/f' })
    expect(got).toBe(true)
    expect(alerts).toEqual([`channel-allowlist:${TELEGRAM_ID}`])
  })

  it('a listed plugin: silent, false', () => {
    const alerts: string[] = []
    expect(warnIfPrimaryNotAllowlisted(TELEGRAM_ID, 'test', { leavesOut: () => false, alert: key => { alerts.push(key) } })).toBe(false)
    expect(alerts).toEqual([])
  })

  it('reads the given file with the rule above', () => {
    const dir = tmpRoot()
    const file = join(dir, 'managed-settings.json')
    writeFileSync(file, MEASURED_FILE)
    const alerts: string[] = []
    expect(warnIfPrimaryNotAllowlisted(TELEGRAM_ID, 'test', { alert: (_k, text) => { alerts.push(text) }, file })).toBe(true)
    expect(alerts[0]).toContain(file)
    expect(warnIfPrimaryNotAllowlisted('gromzo-channel@gromzo-local', 'test', { alert: (_k, text) => { alerts.push(text) }, file })).toBe(false)
  })

  it('a failing check never stops the launch', () => {
    expect(warnIfPrimaryNotAllowlisted(TELEGRAM_ID, 'test', { leavesOut: () => { throw new Error('boom') } })).toBe(false)
  })

  it('every main-session respawn in channel-monitor.ts runs the check right before it builds the command', () => {
    const src = readFileSync(join(ROOT, 'src', 'web', 'channel-monitor.ts'), 'utf-8').split('\n')
    const builds = src.map((l, i) => l.includes('const claudeCmd = buildMainSessionRespawnCmd({') ? i : -1).filter(i => i >= 0)
    expect(builds.length).toBeGreaterThanOrEqual(3)
    for (const i of builds) {
      expect(src[i - 1], `line ${i}`).toMatch(/^\s*if \(mainPrimaryConfigured\(provider\.type\)\) warnIfPrimaryNotAllowlisted\(provider\.pluginId, '[^']+'\)$/)
    }
  })

  it('the dashboard starts the guard and stops it on shutdown', () => {
    const src = readFileSync(join(ROOT, 'src', 'web.ts'), 'utf-8')
    expect(src).toContain('const stopChannelDropGuard = servicesOff ? undefined : startChannelDropGuard()')
    expect(src).toContain('if (stopChannelDropGuard) stopChannelDropGuard()')
  })
})
