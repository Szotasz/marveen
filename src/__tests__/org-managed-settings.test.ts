// GROMZOORGWARN1129: the organization's claude.ai managed settings (remote-settings.json) and the newest Gromzo MCP
// log, read for the dashboard's warning. What is pinned: no file, {} and a non-object are "no organization settings";
// a policy key without gromzo-channel@gromzo-local allowed is a block (channels off, no allowlist, not listed, another
// marketplace); broken JSON and an oversized file claim nothing; only the NEWEST session log counts, so a fixed and
// restarted agent is not warned about by its old log; another "skipped" reason is not this one.
import { describe, it, expect, beforeEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cachedFor, channelEntryOf, claudeCacheRoot, cwdSlug, GROMZO_MCP_LOG_DIR, gromzoSkippedInNewestLog, isGromzoSkippedLine,
  orgBlockRows, orgChannelVerdict, readOrgChannelVerdict, REMOTE_SETTINGS_MAX_BYTES,
} from '../web/org-managed-settings.js'

const ENTRY = channelEntryOf('gromzo-channel@gromzo-local')
const GROMZO = { plugin: 'gromzo-channel', marketplace: 'gromzo-local' }
const TELEGRAM = { plugin: 'telegram', marketplace: 'claude-plugins-official' }
const SKIPPED = 'Channel notifications skipped: plugin gromzo-channel@gromzo-local is not on the approved channels allowlist'
const logLine = (debug: string) => JSON.stringify({ debug, timestamp: '2026-11-29T08:00:00.000Z', sessionId: 's', cwd: '/x' }) + '\n'

describe('the organization settings verdict (pure)', () => {
  it('the plugin id splits into the Claude Code entry shape', () => {
    expect(ENTRY).toEqual(GROMZO)
  })

  it('no file, {} and a non-object: no organization settings, nothing to warn about', () => {
    for (const raw of [null, '{}', '[]', 'null', '"x"', '42']) {
      expect(orgChannelVerdict(raw, ENTRY), String(raw)).toEqual({ policy: false, unreadable: false, block: null })
    }
  })

  it('broken JSON: unreadable, and no block is claimed', () => {
    expect(orgChannelVerdict('{"channelsEnabled": tr', ENTRY)).toEqual({ policy: false, unreadable: true, block: null })
  })

  it('a policy key with channels not enabled: channels-off', () => {
    expect(orgChannelVerdict(JSON.stringify({ permissions: { deny: [] } }), ENTRY).block).toBe('channels-off')
    expect(orgChannelVerdict(JSON.stringify({ channelsEnabled: false, allowedChannelPlugins: [GROMZO] }), ENTRY).block).toBe('channels-off')
  })

  it('channels on without an allowlist (the case seen): no-allowlist', () => {
    expect(orgChannelVerdict(JSON.stringify({ channelsEnabled: true }), ENTRY)).toEqual({ policy: true, unreadable: false, block: 'no-allowlist' })
    expect(orgChannelVerdict(JSON.stringify({ channelsEnabled: true, allowedChannelPlugins: 'gromzo-channel' }), ENTRY).block).toBe('no-allowlist')
  })

  it('an allowlist without gromzo-channel, or with it under another marketplace: not-listed', () => {
    expect(orgChannelVerdict(JSON.stringify({ channelsEnabled: true, allowedChannelPlugins: [TELEGRAM] }), ENTRY).block).toBe('not-listed')
    expect(orgChannelVerdict(JSON.stringify({ channelsEnabled: true, allowedChannelPlugins: [{ plugin: 'gromzo-channel', marketplace: 'other' }] }), ENTRY).block).toBe('not-listed')
    expect(orgChannelVerdict(JSON.stringify({ channelsEnabled: true, allowedChannelPlugins: ['gromzo-channel@gromzo-local', null] }), ENTRY).block).toBe('not-listed')
  })

  it('channels on and gromzo-channel@gromzo-local listed: allowed', () => {
    expect(orgChannelVerdict(JSON.stringify({ channelsEnabled: true, allowedChannelPlugins: [TELEGRAM, GROMZO] }), ENTRY)).toEqual({ policy: true, unreadable: false, block: null })
  })
})

describe('reading remote-settings.json', () => {
  let dir = ''
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'orgwarn-cfg-')) })

  it('no file: no settings; a file with the seen shape: no-allowlist', () => {
    expect(readOrgChannelVerdict(dir, ENTRY).block).toBeNull()
    writeFileSync(join(dir, 'remote-settings.json'), JSON.stringify({ channelsEnabled: true }))
    expect(readOrgChannelVerdict(dir, ENTRY).block).toBe('no-allowlist')
  })

  it('an oversized file is not read: unreadable, no block', () => {
    writeFileSync(join(dir, 'remote-settings.json'), JSON.stringify({ channelsEnabled: true, pad: 'x'.repeat(REMOTE_SETTINGS_MAX_BYTES) }))
    expect(readOrgChannelVerdict(dir, ENTRY)).toEqual({ policy: false, unreadable: true, block: null })
  })
})

describe('the newest Gromzo MCP log', () => {
  let cache = ''
  const cwd = '/Users/someone/Marveen/agents/helper'
  let logDir = ''
  const write = (name: string, body: string, ageS: number) => {
    const f = join(logDir, name)
    writeFileSync(f, body)
    const t = new Date(Date.now() - ageS * 1000)
    utimesSync(f, t, t)
  }
  beforeEach(() => {
    cache = mkdtempSync(join(tmpdir(), 'orgwarn-cache-'))
    logDir = join(cache, cwdSlug(cwd), GROMZO_MCP_LOG_DIR)
    mkdirSync(logDir, { recursive: true })
  })

  it('the working dir is keyed with every non-alphanumeric character as "-"', () => {
    expect(cwdSlug('/Users/a.b/Claude_Claw/agents/x')).toBe('-Users-a-b-Claude-Claw-agents-x')
  })

  it('the skipped line in the newest log: seen', () => {
    write('2026-11-29T07-00-00-000Z.jsonl', logLine('Connected'), 600)
    write('2026-11-29T08-00-00-000Z.jsonl', logLine('Connected') + logLine(SKIPPED), 10)
    expect(gromzoSkippedInNewestLog(cache, cwd)).toBe(true)
  })

  it('fixed and restarted: the old log has the line, the newer one does not, so there is no signal', () => {
    write('2026-11-29T07-00-00-000Z.jsonl', logLine(SKIPPED), 600)
    write('2026-11-29T08-00-00-000Z.jsonl', logLine('Connected'), 10)
    expect(gromzoSkippedInNewestLog(cache, cwd)).toBe(false)
  })

  it('another skipped reason is not this one; no folder, no cache root: no signal', () => {
    write('a.jsonl', logLine('Channel notifications skipped: server did not declare claude/channel capability'), 10)
    expect(gromzoSkippedInNewestLog(cache, cwd)).toBe(false)
    expect(isGromzoSkippedLine(SKIPPED)).toBe(true)
    expect(gromzoSkippedInNewestLog(cache, '/nowhere/else')).toBe(false)
    expect(gromzoSkippedInNewestLog(null, cwd)).toBe(false)
  })

  it('a file that is not .jsonl does not count as the newest log', () => {
    write('a.jsonl', logLine(SKIPPED), 600)
    write('notes.txt', 'newer, not a log', 10)
    expect(gromzoSkippedInNewestLog(cache, cwd)).toBe(true)
  })

  it('the cache root: macOS Library/Caches, Linux XDG or ~/.cache, nothing elsewhere', () => {
    expect(claudeCacheRoot('darwin', {}, '/h')).toBe('/h/Library/Caches/claude-cli-nodejs')
    expect(claudeCacheRoot('linux', {}, '/h')).toBe('/h/.cache/claude-cli-nodejs')
    expect(claudeCacheRoot('linux', { XDG_CACHE_HOME: '/c' }, '/h')).toBe('/c/claude-cli-nodejs')
    expect(claudeCacheRoot('win32', {}, '/h')).toBeNull()
  })
})

describe('the rows to warn about', () => {
  it('a row per agent with a block or the log line; an allowed agent has none', () => {
    const cache = mkdtempSync(join(tmpdir(), 'orgwarn-rows-'))
    const site = (agent: string, settings: unknown, logged: boolean) => {
      const configDir = mkdtempSync(join(tmpdir(), `orgwarn-${agent}-`))
      if (settings !== undefined) writeFileSync(join(configDir, 'remote-settings.json'), JSON.stringify(settings))
      const cwd = `/srv/marveen/agents/${agent}`
      if (logged) {
        const d = join(cache, cwdSlug(cwd), GROMZO_MCP_LOG_DIR)
        mkdirSync(d, { recursive: true })
        writeFileSync(join(d, 'x.jsonl'), logLine(SKIPPED))
      }
      return { agent, configDir, cwd }
    }
    const rows = orgBlockRows([
      site('blocked', { channelsEnabled: true }, false),
      site('fine', { channelsEnabled: true, allowedChannelPlugins: [GROMZO] }, false),
      site('none', undefined, false),
      site('logonly', {}, true),
    ], 'gromzo-channel@gromzo-local', cache)
    expect(rows).toEqual([
      { agent: 'blocked', reason: 'no-allowlist', logSeen: false },
      { agent: 'logonly', reason: null, logSeen: true },
    ])
  })
})

describe('the time-boxed cache', () => {
  it('computes once per window', () => {
    let t = 0
    let n = 0
    const get = cachedFor(10_000, () => ++n, () => t)
    expect([get(), get()]).toEqual([1, 1])
    t = 9_999
    expect(get()).toBe(1)
    t = 10_000
    expect(get()).toBe(2)
  })
})
