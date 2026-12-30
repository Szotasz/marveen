// The intake watcher reads the main agent's Telegram token from the same place
// every other reader does (channelStateDir). It used to read the global
// ~/.claude/channels/telegram/.env unconditionally; after the #915 migration that
// file no longer exists, the watcher got a null token and silently skipped the
// main agent on every tick.
import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAIN_AGENT_ID } from '../config.js'
import { agentDir } from '../web/agent-config.js'
import { channelEnvPathFor } from '../web/channel-intake-monitor.js'
import { channelStateDir } from '../channel-provider.js'

const saved = { state: process.env.TELEGRAM_STATE_DIR, home: process.env.HOME }
afterEach(() => {
  if (saved.state === undefined) delete process.env.TELEGRAM_STATE_DIR
  else process.env.TELEGRAM_STATE_DIR = saved.state
  process.env.HOME = saved.home
})

describe('channelEnvPathFor: the main agent follows channelStateDir', () => {
  it('honours the TELEGRAM_STATE_DIR override, like the plugin itself', () => {
    const dir = mkdtempSync(join(tmpdir(), 'intake-state-'))
    try {
      process.env.TELEGRAM_STATE_DIR = dir
      expect(channelEnvPathFor(MAIN_AGENT_ID)).toBe(join(dir, '.env'))
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('a migrated install (no legacy .env): the install-scoped dir, not ~/.claude', () => {
    const home = mkdtempSync(join(tmpdir(), 'intake-home-'))
    try {
      delete process.env.TELEGRAM_STATE_DIR
      process.env.HOME = home
      const got = channelEnvPathFor(MAIN_AGENT_ID)
      expect(got).toBe(join(channelStateDir('telegram'), '.env'))
      expect(got.startsWith(join(home, '.claude'))).toBe(false)
    } finally { rmSync(home, { recursive: true, force: true }) }
  })

  it('a sub-agent keeps its own channel dir', () => {
    expect(channelEnvPathFor('zara')).toBe(join(agentDir('zara'), '.claude', 'channels', 'telegram', '.env'))
  })
})
