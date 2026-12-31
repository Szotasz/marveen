// DEVKEYNOTICE1229: what a pairing command says about the owner's notice, through the REAL sender on a gromzo install, with
// the store in a scratch directory. The command is a process of its own: it holds no relay sink and never sees the channel
// alive, so its notice waits in the pending file, and that is not "sent".
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const INSTALL = vi.hoisted(() => ({ root: '' }))
const SETTINGS = vi.hoisted(() => ({ v: {} as Record<string, string> }))
const SLACK = vi.hoisted(() => ({ ok: true }))
vi.mock('../settings-store.js', () => ({ getEffectiveSettingValue: (k: string) => SETTINGS.v[k] ?? '' }))
vi.mock('../slack-notify.js', () => ({ sendSlackNotification: async () => ({ ok: SLACK.ok, error: 'down' }) }))
vi.mock('../config.js', async (orig) => {
  const a = await orig<typeof import('../config.js')>()
  const { mkdtempSync: mk, mkdirSync: md } = await import('node:fs')
  const { tmpdir: td } = await import('node:os')
  const { join: j } = await import('node:path')
  INSTALL.root = mk(j(td(), 'pairing-notice-install-'))
  md(j(INSTALL.root, 'store'))
  return { ...a, CHANNEL_PROVIDER: 'gromzo' as const, CHANNEL_TOKEN: '', CHANNEL_CHAT_ID: '', ALERT_CHAT_ID: '', STORE_DIR: j(INSTALL.root, 'store') }
})

const notify = await import('../notify.js')
const { printThenNotify } = await import('../bridge-device-key.js')
const fmt = await import('../gromzo-pending-line.js')
const pendingFile = () => join(INSTALL.root, 'store', fmt.GROMZO_PENDING_ALERTS_FILE)
const kept = () => (existsSync(pendingFile()) ? readFileSync(pendingFile(), 'utf-8').split('\n').filter(Boolean) : [])

const device = { installId: '3f0c2f3e-6a1b-4c55-9a77-0d8f5b1c2e90', name: 'Nova MacBook', again: false, ownKey: true }
const pair = async () => {
  const out: string[] = []
  await printThenNotify('KEY BLOCK mvk_secret\n', device, { write: (t) => { out.push(t) } })
  return out
}

beforeEach(() => {
  notify.setOwnerRelaySink(null)
  notify.setGromzoPendingCheck(null)
  notify.setGromzoMainLive(false)
  SETTINGS.v = {}
  SLACK.ok = true
  rmSync(pendingFile(), { recursive: true, force: true })
})

describe('the owner notice of a pairing command on a gromzo install', () => {
  it('waits in the pending file: the command says queued, not sent, and the file holds no key', async () => {
    expect(await pair()).toEqual(['KEY BLOCK mvk_secret\n', 'MARVEEN_OWNER_NOTICE=queued\n'])
    expect(kept()).toHaveLength(1)
    expect(fmt.parsePendingLine(kept()[0])!.text).toContain('"Nova MacBook"')
    expect(kept()[0]).not.toContain('mvk_secret')
  })

  it('that cannot be kept either is none; the key was printed all the same', async () => {
    mkdirSync(pendingFile())
    expect(await pair()).toEqual(['KEY BLOCK mvk_secret\n', 'MARVEEN_OWNER_NOTICE=none\n'])
  })

  it('that the main agent took is sent', async () => {
    const seen: string[] = []
    notify.setOwnerRelaySink((_from, text) => { seen.push(text); return true })
    notify.setGromzoPendingCheck(() => false)
    expect((await pair())[1]).toBe('MARVEEN_OWNER_NOTICE=sent\n')
    expect(seen).toHaveLength(1)
    expect(kept()).toEqual([])
  })

  it('that Slack took is sent, though a copy waits for Gromzo; when Slack fails only the copy is left', async () => {
    SETTINGS.v = { NOTIFY_SLACK_TARGET: 'D0OWNER000' }
    expect((await pair())[1]).toBe('MARVEEN_OWNER_NOTICE=sent\n')
    expect(kept()).toHaveLength(1)
    SLACK.ok = false
    expect((await pair())[1]).toBe('MARVEEN_OWNER_NOTICE=queued\n')
  })

  it('notifyOwner itself answers as before: true for a kept notice too', async () => {
    expect(await notify.notifyOwner('proba')).toBe(true)
    expect(kept()).toHaveLength(1)
  })
})
