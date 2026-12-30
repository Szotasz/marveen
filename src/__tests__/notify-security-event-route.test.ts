import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// NOTIFYNOTARGETSILENT1218 (Marveen 103972): notifySecurityEvent used to return early, without a log line, when there
// was neither a Telegram owner chat nor a Slack target, so a Gromzo install (no token; the owner is reached through the
// main agent) lost every security event in silence. It now takes notifyOwner's route: relayed on a Gromzo install, and
// a skip line where no route exists. The five events below are the notices of five of the ten call sites: the three
// dashboard-user-cli.ts ones, the hooks-file change (agent-scaffold.ts) and the bridge ports (bridge-service-ports.ts).
const { cfg, settings, lines, fmt } = vi.hoisted(() => ({
  cfg: { provider: 'gromzo', token: '', chatId: '', store: '/tmp/notify-security-event-route/store' },
  fmt: { throws: false },
  settings: {} as Record<string, string>,
  lines: [] as string[],
}))

vi.mock('../config.js', () => ({
  get CHANNEL_PROVIDER() { return cfg.provider },
  get CHANNEL_TOKEN() { return cfg.token },
  get CHANNEL_CHAT_ID() { return cfg.chatId },
  get ALLOWED_CHAT_ID() { return cfg.chatId },
  ALERT_CHAT_ID: '',
  MAIN_AGENT_ID: 'marveen',
  PROJECT_ROOT: '/tmp/notify-security-event-route',
  get STORE_DIR() { return cfg.store },
}))
vi.mock('../channel-provider.js', () => ({
  getProvider: () => ({
    formatMessage: (t: string) => { if (fmt.throws) throw new Error('provider broke'); return t },
    splitMessage: (t: string) => [t],
    sendMessage: vi.fn(async () => ({ status: 200, messageId: 1 })),
  }),
  channelStateDir: (p: string) => `/tmp/notify-security-event-route/none/${p}`,
}))
vi.mock('../settings-store.js', () => ({ getEffectiveSettingValue: (k: string) => settings[k] ?? '' }))
vi.mock('../logger.js', () => {
  const rec = (level: string) => (...a: unknown[]) => { lines.push(`${level} ${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}`) }
  return { logger: { info: rec('info'), warn: rec('warn'), error: rec('error'), debug: rec('debug') } }
})
vi.mock('../test-run-marker.js', () => ({ markIfTestRun: (t: string) => t }))

import { notifySecurityEvent, setOwnerRelaySink, setGromzoPendingCheck } from '../notify.js'
import { extraHooksChangeNotice } from '../web/extra-hook-entries.js'

const BEFORE = 'a'.repeat(64)
const AFTER = 'b'.repeat(64)
// The five callers: src/dashboard-user-cli.ts (break-glass password reset, security reset, 2FA off),
// src/web/agent-scaffold.ts (extra-hooks.json, through the real builder here), src/web/routes/bridge-service-ports.ts.
const EVENTS: Array<[string, string]> = [
  ['break-glass password reset', '🔑 Jelszó-reset a dashboard CLI-ből (break-glass): "alice". Ha nem te voltál, a gépen fut valami a nevedben.'],
  ['2FA switched off', '🔑 Kétlépcsős belépés kikapcsolva a dashboard CLI-ből (break-glass): "alice". Ha nem te voltál, a gépen fut valami a nevedben.'],
  ['security reset', '🚨 Biztonsági reset futott a dashboard CLI-ből: 2 eszközkulcs visszavonva, 3 böngésző-munkamenet törölve. A hozzáférési token és a jelszavak változatlanok.'],
  ['extra-hooks.json', extraHooksChangeNotice({ file: 'changed', paths: [{ path: 'local-hooks/x.sh', change: 'new' }] }, { switchOn: false, first: false, before: BEFORE, after: AFTER })],
  ['bridge ports', '🔌 Bridge port-lista változott (a dashboardról): + 5432 -- az eszköz SSH-kulcsa mostantól ezekre a helyi portokra forwardolhat.'],
]

// PR-B: the sink reports whether the row was queued; a queued row is logged as relayed.
const sink = vi.fn((_from: string, _content: string) => true)
beforeEach(() => {
  lines.length = 0
  sink.mockClear()
  for (const k of Object.keys(settings)) delete settings[k]
  fmt.throws = false
  cfg.provider = 'gromzo'; cfg.token = ''; cfg.chatId = ''
  cfg.store = mkdtempSync(join(tmpdir(), 'notify-secevt-'))
  setOwnerRelaySink(sink)
  setGromzoPendingCheck(() => false)
})

describe('notifySecurityEvent on an install with no Telegram owner chat and no Slack target', () => {
  it.each(EVENTS)('a Gromzo install relays the %s notice to the main agent', async (_name, text) => {
    cfg.provider = 'gromzo'; cfg.token = ''; cfg.chatId = ''
    await notifySecurityEvent(text)
    expect(sink).toHaveBeenCalledTimes(1)
    // NOTIFYGROMZOFOLLOW1218 PR-B: the sink takes (sender id, content); a security event goes as the owner-alert relay.
    expect(sink.mock.calls[0]![0]).toBe('owner-alert')
    expect(String(sink.mock.calls[0]![1])).toContain(text)
    expect(lines.some((l) => l.includes('"outcome":"relayed"'))).toBe(true)
    expect(lines.some((l) => l.includes(text))).toBe(false)
  })

  it.each(EVENTS)('with no route at all the %s notice leaves a skip line, without its text', async (_name, text) => {
    cfg.provider = 'telegram'; cfg.token = ''; cfg.chatId = ''
    await notifySecurityEvent(text)
    expect(lines.some((l) => l.startsWith('warn ') && l.includes('kihagyva'))).toBe(true)
    expect(lines.some((l) => l.includes('"outcome":"skipped"'))).toBe(true)
    expect(lines.some((l) => l.includes(text))).toBe(false)
    expect(sink).not.toHaveBeenCalled()
  })

  it('never throws into the recovery action, also when the relay fails', async () => {
    cfg.provider = 'gromzo'; cfg.token = ''
    setOwnerRelaySink(() => { throw new Error('inbox down') })
    await expect(notifySecurityEvent(EVENTS[0]![1])).resolves.toBeUndefined()
    expect(lines.some((l) => l.includes('"outcome":"failed"'))).toBe(true)
  })

  it('never throws into the recovery action when notifyOwner itself throws (a Telegram install, the provider fails)', async () => {
    cfg.provider = 'telegram'; cfg.token = 'bot-token'; cfg.chatId = '5040302010'
    fmt.throws = true
    await expect(notifySecurityEvent(EVENTS[0]![1])).resolves.toBeUndefined()
  })

  it.each(EVENTS.slice(0, 3))('the CLI process shape (no relay sink, the channel pending): the %s notice is kept, its text only in the pending file', async (_name, text) => {
    cfg.provider = 'gromzo'; cfg.token = ''; cfg.chatId = ''
    setOwnerRelaySink(null)
    setGromzoPendingCheck(() => true)
    await notifySecurityEvent(text)
    expect(lines.some((l) => l.includes('"outcome":"queued"'))).toBe(true)
    expect(lines.some((l) => l.startsWith('error ') && l.includes('NEM ment ki'))).toBe(true)
    expect(lines.some((l) => l.includes(text))).toBe(false)
    const pending = join(cfg.store, 'gromzo-owner-alerts.pending.jsonl')
    expect(existsSync(pending)).toBe(true)
    expect(readFileSync(pending, 'utf-8')).toContain(JSON.stringify(text).slice(1, -1))
  })
})

describe('what the relayed notices carry', () => {
  it('the extra-hooks notice carries a 12-character digest prefix, never the full digest', async () => {
    cfg.provider = 'gromzo'; cfg.token = ''
    await notifySecurityEvent(EVENTS[3]![1])
    const relayed = String(sink.mock.calls[0]![1])
    expect(relayed).toContain(BEFORE.slice(0, 12))
    expect(relayed).not.toContain(BEFORE)
    expect(relayed).not.toContain(AFTER)
  })

  it.each(EVENTS)('the %s notice holds no secret-shaped value (token, key, code)', (_name, text) => {
    expect(text).not.toMatch(/sk-ant-|xox[abp]-|\b\d{6}\b|-----BEGIN|[A-Za-z0-9+/]{32,}|\b[0-9a-f]{40,}\b/)
  })
})
