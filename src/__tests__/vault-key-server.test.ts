// GROMZOVOICEPROVIDER1207 (step 5): the install's side of a key the owner sends from the Gromzo app. mxd is a fake
// socket here; the vault and the settings are in-memory. Dani 38725's conditions on this side are asserted: the
// Slack notice for every write (4), the audit line without the key (5), the key and its length nowhere (6), and a
// voice setting that pointed elsewhere is never a silent no-op (7).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { logger } from '../logger.js'
import { MxdDashError, type MxdDashReply } from '../web/mxd-dash.js'
import {
  APP_KEYS_MAX, KEY_MAX_BYTES, LABEL_RE, VAULT_KEY_ALARM_EVERY_MS, VOICE_KEY_SETTINGS, fingerprintOf, readHanded, resetVaultKeyAlarmForTest, savedNotice,
  VAULT_KEY_MIN_ROUND_MS, VAULT_KEY_START_HOLD_MS, VAULT_KEY_WAIT_TIMEOUT_MS, serveOneVaultKey, startVaultKeyServer, vaultIdFor, vaultKeyPauseMs, type VaultKeyDeps,
} from '../web/vault-key-server.js'

const KEY = 'PLANTED-key-value-0123456789abcdef' // the pattern every output is searched for
const ID = '0123456789abcdef'
const handed = (over: Record<string, unknown> = {}) => ({ id: ID, kind: 'voice', name: 'openai', key: KEY, device: 'OWNERDEV1', device_name: 'Szabi iPhone', ...over })

type Sent = { verb: string } & Record<string, unknown>
function deps(reply: MxdDashReply | Error, over: Partial<VaultKeyDeps> & { settings?: Record<string, string>; vault?: Map<string, string> } = {}) {
  const sent: Sent[] = []
  const notices: string[] = []
  const vault = over.vault ?? new Map<string, string>()
  const labels = new Map<string, string>()
  const settings: Record<string, string> = { VOICE_LIVE_OPENAI_VAULT_ID: '', ...(over.settings ?? {}) }
  const d: VaultKeyDeps = {
    call: async (req) => {
      sent.push(req as Sent)
      if (req.verb === 'vault_key_wait') {
        if (reply instanceof Error) throw reply
        return reply
      }
      return { ok: true, sent: true }
    },
    hasSecret: (id) => vault.has(id),
    secretIds: () => [...vault.keys()],
    setSecret: (id, label, value) => { vault.set(id, value); labels.set(id, label) },
    setting: (k) => settings[k] ?? '',
    knowsSetting: (k) => k in settings,
    setSetting: (k, v) => { settings[k] = v; return { ok: true } },
    notify: async (t) => { notices.push(t); return true },
    now: () => new Date(Date.UTC(2026, 11, 7, 22, 0, 0)),
    timeZone: 'Europe/Lisbon',
    ...over,
  }
  return { d, sent, notices, vault, settings, labels }
}

let logged: string[] = []
beforeEach(() => {
  logged = []
  resetVaultKeyAlarmForTest()
  for (const level of ['info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => { logged.push(JSON.stringify(args)) }) as never)
  }
})
afterEach(() => { vi.restoreAllMocks() })

/** Dani 38725 (6): neither the key nor its length in anything that leaves the write. */
function noKeyAnywhere(sent: Sent[], notices: string[]) {
  const outputs = [...logged, ...notices, ...sent.filter((s) => s.verb !== 'vault_key_wait').map((s) => JSON.stringify(s))]
  for (const o of outputs) {
    expect(o).not.toContain(KEY)
    expect(o).not.toContain('PLANTED')
    expect(o).not.toMatch(new RegExp(`\\b${KEY.length}\\b`))
  }
}

describe('a key from the owner device', () => {
  it('a voice key goes to the fixed vault id, the setting points at it, the owner hears it on Slack, mxd gets the fingerprint', async () => {
    const { d, sent, notices, vault, settings } = deps({ ok: true, key: handed() })
    expect(await serveOneVaultKey(d)).toBe('saved')
    expect(vault.get('voice-live-openai')).toBe(KEY)
    expect(settings.VOICE_LIVE_OPENAI_VAULT_ID).toBe('voice-live-openai')
    expect(sent[1]).toEqual({ verb: 'vault_key_result', id: ID, fingerprint: fingerprintOf(KEY), replaced: false })
    expect(fingerprintOf(KEY)).toMatch(/^[0-9a-f]{8}$/)
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain('openai')
    expect(notices[0]).toContain('Szabi iPhone (OWNERDEV1)')
    expect(notices[0]).toContain(fingerprintOf(KEY))
    expect(notices[0]).toContain('Új kulcs')
    expect(notices[0]).toContain('dashboard Vault oldalán a(z) voice-live-openai')
    // Dani 38725 (5): one audit line, the read line's shape, without the value.
    const audit = logged.filter((l) => l.includes('"vault-write"'))
    expect(audit).toHaveLength(1)
    expect(audit[0]).toContain('"principal":"gromzo-device:OWNERDEV1"')
    expect(audit[0]).toContain('"id":"voice-live-openai"')
    noKeyAnywhere(sent, notices)
  })

  it('a replaced key says CSERE, and a setting that pointed elsewhere is switched and named (never silent)', async () => {
    const vault = new Map([['voice-live-openai', 'old-value-xxxxxxxx']])
    const { d, sent, notices, settings } = deps({ ok: true, key: handed() }, { vault, settings: { VOICE_LIVE_OPENAI_VAULT_ID: 'my-own-openai' } })
    expect(await serveOneVaultKey(d)).toBe('saved')
    expect(sent[1]).toMatchObject({ replaced: true })
    expect(notices[0]).toContain('CSERE')
    expect(settings.VOICE_LIVE_OPENAI_VAULT_ID).toBe('voice-live-openai')
    expect(notices[0]).toContain('eddig a(z) my-own-openai bejegyzésre mutatott')
    noKeyAnywhere(sent, notices)
  })

  it('a setting that cannot be switched is told, not swallowed; an install without the setting keeps the key', async () => {
    const a = deps({ ok: true, key: handed() }, { settings: { VOICE_LIVE_OPENAI_VAULT_ID: 'other' }, setSetting: () => ({ ok: false }) })
    expect(await serveOneVaultKey(a.d)).toBe('saved')
    expect(a.notices[0]).toContain('nem sikerült átállítani (other)')
    const b = deps({ ok: true, key: handed({ name: 'gemini' }) })
    expect(await serveOneVaultKey(b.d)).toBe('saved')
    expect(b.vault.get('voice-live-gemini')).toBe(KEY)
    expect(b.settings.VOICE_LIVE_GEMINI_VAULT_ID).toBeUndefined()
  })

  it('a general key goes under its own prefix and touches no setting', async () => {
    const { d, vault, settings, notices, sent, labels } = deps({ ok: true, key: handed({ kind: 'api', name: 'stripe-live' }) })
    expect(await serveOneVaultKey(d)).toBe('saved')
    expect(vault.get('gromzo-key-stripe-live')).toBe(KEY)
    expect(labels.get('gromzo-key-stripe-live')).toBe('Gromzo: stripe-live')
    expect(settings).toEqual({ VOICE_LIVE_OPENAI_VAULT_ID: '' })
    expect(notices[0]).toContain('stripe-live')
    expect(vaultIdFor({ kind: 'api', label: 'openai' })).not.toBe(vaultIdFor({ kind: 'voice', provider: 'openai' }))
    noKeyAnywhere(sent, notices)
  })

  it('Dani 38757 L2-L3: a general key is ALWAYS written under gromzo-key-, so it never reaches a voice key or another entry', async () => {
    for (const label of ['voice-live-elevenlabs', 'ssh-main', 'web-login-x', 'a', '0', 'x'.repeat(48)]) {
      const vault = new Map([['voice-live-elevenlabs', 'voice-value-xxxx'], ['ssh-main', 'ssh-value-xxxx']])
      const { d, settings } = deps({ ok: true, key: handed({ kind: 'api', name: label }) }, { vault, settings: { VOICE_LIVE_ELEVENLABS_VAULT_ID: 'voice-live-elevenlabs' } })
      expect(await serveOneVaultKey(d)).toBe('saved')
      expect(vault.get(`gromzo-key-${label}`)).toBe(KEY)
      expect(vault.get('voice-live-elevenlabs')).toBe('voice-value-xxxx')
      expect(vault.get('ssh-main')).toBe('ssh-value-xxxx')
      expect(settings.VOICE_LIVE_ELEVENLABS_VAULT_ID).toBe('voice-live-elevenlabs')
      expect([...vault.keys()].filter((k) => !['voice-live-elevenlabs', 'ssh-main'].includes(k)).every((k) => k.startsWith('gromzo-key-'))).toBe(true)
    }
    for (const bad of ['../x', '-a', 'Stripe', 'a_b', 'a.b', 'a b', 'á', 'x'.repeat(49), '@x', 'a`b', '']) {
      expect(LABEL_RE.test(bad)).toBe(false)
      const { d, vault } = deps({ ok: true, key: handed({ kind: 'api', name: bad }) })
      expect(await serveOneVaultKey(d)).toBe('refused')
      expect(vault.size).toBe(0)
    }
  })

  it('Dani 38757 L5: up to 8192 bytes, several lines allowed, no other control character, not blank, taken as is', async () => {
    const pem = '-----BEGIN KEY-----\r\nAAAA\tBBBB\nCCCC\n-----END KEY-----\n'
    for (const ok of [pem, ' x ', 'é'.repeat(KEY_MAX_BYTES / 2), 'a']) {
      const { d, vault } = deps({ ok: true, key: handed({ key: ok }) })
      expect(await serveOneVaultKey(d)).toBe('saved')
      expect(vault.get('voice-live-openai')).toBe(ok)
    }
    for (const bad of ['é'.repeat(KEY_MAX_BYTES / 2) + 'a', '', ' \n\t ', 'abc\u0000def', 'abc\u001b[2Jdef', 'abc\u0085def']) {
      const { d, vault, sent } = deps({ ok: true, key: handed({ key: bad }) })
      expect(await serveOneVaultKey(d)).toBe('refused')
      expect(vault.size).toBe(0)
      expect(sent[1]).toEqual({ verb: 'vault_key_result', id: ID, error: 'bad_key' })
    }
  })

  it('Dani 38757 L6: at most 50 general keys; a new label beyond it is refused, a replacement is not', async () => {
    const full = () => new Map(Array.from({ length: APP_KEYS_MAX }, (_, i) => [`gromzo-key-k${i}`, 'v-xxxxxxxx'] as [string, string]))
    const a = deps({ ok: true, key: handed({ kind: 'api', name: 'one-more' }) }, { vault: full() })
    expect(await serveOneVaultKey(a.d)).toBe('refused')
    expect(a.sent[1]).toEqual({ verb: 'vault_key_result', id: ID, error: 'too_many_keys' })
    expect(a.vault.has('gromzo-key-one-more')).toBe(false)
    expect(a.notices).toEqual([])
    const b = deps({ ok: true, key: handed({ kind: 'api', name: 'k7' }) }, { vault: full() })
    expect(await serveOneVaultKey(b.d)).toBe('saved')
    expect(b.sent[1]).toMatchObject({ replaced: true })
    expect(b.notices[0]).toContain('CSERE')
    // Other entries do not count, and a voice key is not limited by it.
    const other = new Map(Array.from({ length: 80 }, (_, i) => [`ssh-${i}`, 'v-xxxxxxxx'] as [string, string]))
    expect(await serveOneVaultKey(deps({ ok: true, key: handed({ kind: 'api', name: 'fresh' }) }, { vault: other }).d)).toBe('saved')
    expect(await serveOneVaultKey(deps({ ok: true, key: handed() }, { vault: full() }).d)).toBe('saved')
    expect(APP_KEYS_MAX).toBe(50)
    expect(KEY_MAX_BYTES).toBe(8192)
  })

  it('a vault write that fails is a fixed code to mxd, no notice of a save, nothing of the key', async () => {
    const { d, sent, notices } = deps({ ok: true, key: handed() }, { setSecret: () => { throw new Error(`disk full while writing ${KEY}`) } })
    expect(await serveOneVaultKey(d)).toBe('refused')
    expect(sent[1]).toEqual({ verb: 'vault_key_result', id: ID, error: 'vault_write_failed' })
    expect(notices).toEqual([])
    noKeyAnywhere(sent, notices)
  })

  it('a malformed hand-over is not written: with an id it is answered with a code, without one it is not answered', async () => {
    for (const bad of [
      handed({ kind: 'voice', name: 'anthropic' }), handed({ kind: 'api', name: '../x' }), handed({ kind: 'api', name: 'Stripe' }),
      handed({ key: '' }), handed({ key: `a\u0000${KEY}` }), handed({ device: '../dev' }), handed({ kind: 'other' }),
    ]) {
      const { d, sent, vault, notices } = deps({ ok: true, key: bad })
      expect(await serveOneVaultKey(d)).toBe('refused')
      expect(vault.size).toBe(0)
      expect(sent[1]).toEqual({ verb: 'vault_key_result', id: ID, error: 'bad_key' })
      noKeyAnywhere(sent, notices)
    }
    const { d, sent } = deps({ ok: true, key: handed({ id: 'nope' }) })
    expect(await serveOneVaultKey(d)).toBe('bad_reply')
    expect(sent).toHaveLength(1)
    expect(readHanded(null)).toEqual({ ok: false, id: null })
  })

  it('the device name is a reading aid: control characters and markup are dropped', () => {
    const r = readHanded(handed({ device_name: 'Szabi\n<b>iPhone</b>' }))
    expect(r.ok && r.handed.deviceName).toBe('SzabibiPhoneb')
    const n = readHanded(handed({ device_name: 7 }))
    expect(n.ok && n.handed.deviceName).toBe('-')
  })
})

describe('Samu\'s review on #3378', () => {
  it('1: the result goes back before the owner notice, and a result that did not reach mxd still gets the notice', async () => {
    const order: string[] = []
    const a = deps({ ok: true, key: handed() }, { notify: async () => { order.push('notice'); return true } })
    const call = a.d.call
    a.d.call = async (req, ms) => { if (req.verb === 'vault_key_result') order.push('result'); return call(req, ms) }
    expect(await serveOneVaultKey(a.d)).toBe('saved')
    expect(order).toEqual(['result', 'notice'])
    const notices: string[] = []
    const b = deps({ ok: true, key: handed() }, { notify: async (t) => { notices.push(t); return true } })
    const callB = b.d.call
    b.d.call = async (req, ms) => { if (req.verb === 'vault_key_result') throw new Error('timeout'); return callB(req, ms) }
    expect(await serveOneVaultKey(b.d)).toBe('not_delivered')
    expect(b.vault.get('voice-live-openai')).toBe(KEY)
    expect(notices).toHaveLength(1)
    noKeyAnywhere(b.sent, notices)
  })

  it('2: a notice that was not delivered (false or a rejection) leaves one trace line with the id, never the value', async () => {
    for (const notify of [async () => false, async () => { throw new Error(`slack down ${KEY}`) }]) {
      logged = []
      const { d, sent } = deps({ ok: true, key: handed() }, { notify })
      expect(await serveOneVaultKey(d)).toBe('saved')
      const lines = logged.filter((l) => l.includes('vault-write-notice-undelivered'))
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('"id":"voice-live-openai"')
      noKeyAnywhere(sent, [])
    }
    logged = []
    await serveOneVaultKey(deps({ ok: true, key: handed() }).d)
    expect(logged.filter((l) => l.includes('vault-write-notice-undelivered'))).toEqual([])
  })

  it('3: an idle round that comes back at once is followed by a pause; the loop cannot spin', async () => {
    // Each round yields to the event loop (setImmediate), so a loop without the pause cannot starve the test: it
    // runs a bounded number of rounds and the count check fails instead of hanging.
    const pauses: number[] = []
    let rounds = 0
    const d = deps({ ok: true, key: null }).d
    d.call = async () => { rounds += 1; await new Promise((r) => setImmediate(r)); return { ok: true, key: null } }
    const server = startVaultKeyServer(d, async (ms) => { pauses.push(ms) })
    while (rounds < 5) await new Promise((r) => setImmediate(r))
    server.stop()
    await new Promise((r) => setImmediate(r))
    expect(pauses.length).toBeGreaterThanOrEqual(rounds - 1)
    expect(pauses.every((ms) => ms === VAULT_KEY_MIN_ROUND_MS)).toBe(true)
    expect(VAULT_KEY_MIN_ROUND_MS).toBeGreaterThanOrEqual(1_000)
    expect(vaultKeyPauseMs('idle')).toBe(0)
  })

  it('Dani 6230173610: the call limit is above mxd\'s own wait, so an idle wait is never reported as an error', () => {
    const MXD_WAIT_S = 20 // marveen-mxd src/vault_key.rs WAIT_S
    expect(VAULT_KEY_WAIT_TIMEOUT_MS).toBeGreaterThan(MXD_WAIT_S * 1000)
  })
})

describe('VAULTKEYREADY1208: the loop says once when the key path waits at mxd', () => {
  const IDLE = { ok: true, key: null }
  const OLD = { ok: false, error: 'unknown_verb' }
  /** Runs the loop over the scripted replies (an Error is thrown by the call), then stops it; the ready lines. */
  async function readyLines(replies: unknown[]): Promise<string[]> {
    const d = deps(IDLE).d
    let i = 0
    let done!: () => void
    const finished = new Promise<void>((r) => { done = r })
    // A call after the script hangs: every scripted round was fully handled (logged) before it is made.
    d.call = async () => {
      if (i >= replies.length) { done(); return new Promise(() => {}) as never }
      const r = replies[i++]
      await new Promise((res) => setImmediate(res))
      if (r instanceof Error) throw r
      return r as never
    }
    const server = startVaultKeyServer(d, async () => {})
    await finished
    server.stop()
    return logged.filter((l) => l.includes('vault key server: ready'))
  }

  it('unsupported, then idle: one ready line; idle after idle: no new one', async () => {
    expect(await readyLines([OLD, IDLE, IDLE, IDLE])).toEqual([JSON.stringify([{ round: 'idle' }, 'vault key server: ready'])])
  })

  it('ready, then unsupported, then idle again: a second ready line', async () => {
    expect(await readyLines([OLD, IDLE, IDLE, OLD, IDLE, IDLE])).toHaveLength(2)
  })

  it('idle at once at start: one ready line; mxd down, then idle: one more', async () => {
    expect(await readyLines([IDLE, IDLE])).toHaveLength(1)
    logged = []
    expect(await readyLines([IDLE, new MxdDashError('not_running'), IDLE, IDLE])).toHaveLength(2)
  })

  it('the line carries the round name only, and a saved key in between also ends the idle state', async () => {
    // The saved round makes two calls: the wait that brings the key, and the put of the result.
    const lines = await readyLines([IDLE, { ok: true, key: handed() }, { ok: true }, IDLE])
    expect(lines).toHaveLength(2)
    for (const l of lines) expect(JSON.parse(l)).toEqual([{ round: 'idle' }, 'vault key server: ready'])
    expect(logged.some((l) => l.includes(KEY))).toBe(false)
  })

  it('an idle round is still never logged as a round', async () => {
    await readyLines([IDLE, IDLE, IDLE])
    expect(logged.filter((l) => l.includes('vault key server: round'))).toEqual([])
  })
})

describe('the waiting connection', () => {
  it('nothing within the wait is idle; mxd missing or too old backs off', async () => {
    expect(await serveOneVaultKey(deps({ ok: true, key: null }).d)).toBe('idle')
    expect(await serveOneVaultKey(deps(new MxdDashError('not_running')).d)).toBe('mxd_down')
    expect(await serveOneVaultKey(deps({ ok: false, error: 'unknown_verb' }).d)).toBe('unsupported')
    expect(vaultKeyPauseMs('mxd_down')).toBe(60_000)
    expect(vaultKeyPauseMs('idle')).toBe(0)
    expect(vaultKeyPauseMs('busy')).toBe(5_000)
  })

  it('Dani 38725 (2): another waiting process raises an alarm, at most once per period; a dropped key always does', async () => {
    let t = Date.UTC(2026, 11, 7, 22, 0, 0)
    const notices: string[] = []
    const now = () => new Date(t)
    const notify = async (s: string) => { notices.push(s) }
    expect(await serveOneVaultKey(deps({ ok: false, error: 'already_waiting' }, { now, notify }).d)).toBe('busy')
    // VAULTKEYRESTARTALARM1208: the process's start is held; still there after the hold, the alarm.
    expect(notices).toHaveLength(0)
    t += VAULT_KEY_START_HOLD_MS
    expect(await serveOneVaultKey(deps({ ok: false, error: 'already_waiting' }, { now, notify }).d)).toBe('busy')
    expect(await serveOneVaultKey(deps({ ok: false, error: 'already_waiting' }, { now, notify }).d)).toBe('busy')
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain('másik folyamat')
    t += VAULT_KEY_ALARM_EVERY_MS
    await serveOneVaultKey(deps({ ok: false, error: 'already_waiting' }, { now, notify }).d)
    expect(notices).toHaveLength(2)
    // Dani 38801: the FIRST waiter hears a second one too (contended_idle), on the same period as already_waiting.
    expect(await serveOneVaultKey(deps({ ok: false, error: 'contended_idle' }, { now, notify }).d)).toBe('busy')
    expect(notices).toHaveLength(2)
    t += VAULT_KEY_ALARM_EVERY_MS
    expect(await serveOneVaultKey(deps({ ok: false, error: 'contended_idle' }, { now, notify }).d)).toBe('busy')
    expect(notices).toHaveLength(3)
    expect(notices[2]).toContain('másik folyamat')
    expect(notices[2]).not.toContain('el lett dobva')
    // One period for both states: right after a contended_idle alarm, already_waiting is quiet.
    await serveOneVaultKey(deps({ ok: false, error: 'already_waiting' }, { now, notify }).d)
    expect(notices).toHaveLength(3)
    t += VAULT_KEY_ALARM_EVERY_MS
    await serveOneVaultKey(deps({ ok: false, error: 'already_waiting' }, { now, notify }).d)
    expect(notices).toHaveLength(4)
    notices.splice(2, 2)
    expect(await serveOneVaultKey(deps({ ok: false, error: 'contended' }, { now, notify }).d)).toBe('contended')
    expect(await serveOneVaultKey(deps({ ok: false, error: 'contended' }, { now, notify }).d)).toBe('contended')
    expect(notices).toHaveLength(4)
    expect(notices[3]).toContain('el lett dobva')
  })

  it('VAULTKEYRESTARTALARM1208: only the start is held; the hold ends at its end or at the first own wait, for good', async () => {
    let t = Date.UTC(2026, 11, 8, 14, 15, 19)
    const notices: string[] = []
    const now = () => new Date(t)
    const notify = async (s: string) => { notices.push(s) }
    const busy = () => serveOneVaultKey(deps({ ok: false, error: 'already_waiting' }, { now, notify }).d)
    const idle = () => serveOneVaultKey(deps({ ok: true, key: null } as MxdDashReply, { now, notify }).d)
    // The restart as measured (31 s): busy rounds 5 s apart while the old wait lives, then the wait is this process's.
    for (let i = 0; i <= 6; i++) {
      expect(await busy()).toBe('busy')
      t += 5_000
    }
    expect(await serveOneVaultKey(deps({ ok: false, error: 'contended_idle' }, { now, notify }).d)).toBe('busy')
    expect(notices).toHaveLength(0)
    expect(await idle()).toBe('idle')
    // The hold is over, though the start is less than its length ago: the next busy round alarms at once.
    expect(t - Date.UTC(2026, 11, 8, 14, 15, 19)).toBeLessThan(VAULT_KEY_START_HOLD_MS)
    expect(await busy()).toBe('busy')
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain('másik folyamat')

    // A start that never gets its own wait: held until the end of the hold, then the alarm.
    resetVaultKeyAlarmForTest()
    const start = t
    expect(await busy()).toBe('busy')
    t = start + VAULT_KEY_START_HOLD_MS - 1
    expect(await busy()).toBe('busy')
    expect(notices).toHaveLength(1)
    t = start + VAULT_KEY_START_HOLD_MS
    expect(await busy()).toBe('busy')
    expect(notices).toHaveLength(2)

    // A dropped key is reported at once, inside the hold too.
    resetVaultKeyAlarmForTest()
    expect(await busy()).toBe('busy')
    expect(await serveOneVaultKey(deps({ ok: false, error: 'contended' }, { now, notify }).d)).toBe('contended')
    expect(notices).toHaveLength(3)
    expect(notices[2]).toContain('el lett dobva')
  })

  it('VAULTKEYRESTARTALARM1208 (Dani 39191): a waiter that comes and goes while running alarms on its first busy round', async () => {
    let t = Date.UTC(2026, 11, 8, 16, 0, 0)
    const notices: string[] = []
    const now = () => new Date(t)
    const notify = async (s: string) => { notices.push(s) }
    // A process that has been running: its start ended with its own wait.
    expect(await serveOneVaultKey(deps({ ok: true, key: null } as MxdDashReply, { now, notify }).d)).toBe('idle')
    t += 10 * 60_000
    // Dani's rhythm: the other one holds the slot for five rounds 5 s apart, lets one empty wait through, 20 s later again.
    const alarmsAt: number[] = []
    for (let cycle = 0; cycle < 15; cycle++) {
      for (let i = 0; i < 5; i++) {
        const before = notices.length
        expect(await serveOneVaultKey(deps({ ok: false, error: 'already_waiting' }, { now, notify }).d)).toBe('busy')
        if (notices.length > before) alarmsAt.push(cycle * 5 + i)
        t += 5_000
      }
      expect(await serveOneVaultKey(deps({ ok: true, key: null } as MxdDashReply, { now, notify }).d)).toBe('idle')
      t += 20_000
    }
    // The first busy round alarms, and the period limits the rest (15 cycles of 45 s: one more after 10 minutes).
    expect(alarmsAt[0]).toBe(0)
    expect(alarmsAt).toHaveLength(2)
  })

  it('the notice is built without the key and says where to undo it', () => {
    const text = savedNotice({ for: { kind: 'voice', provider: 'elevenlabs' }, device: 'D1', deviceName: 'iPhone' }, 'abcdef01', true, '', '2026. 12. 07. 22:00')
    expect(text).toContain('elevenlabs')
    expect(text).toContain('CSERE')
    expect(text).toContain('voice-live-elevenlabs')
    expect(Object.keys(VOICE_KEY_SETTINGS)).toEqual(['elevenlabs', 'openai', 'gemini'])
  })
})

describe('the wiring', () => {
  it('the dashboard starts the server with the live vault, settings and the owner notice', async () => {
    const { readFileSync } = await import('node:fs')
    const web = readFileSync(new URL('../web.ts', import.meta.url), 'utf8')
    expect(web).toContain('const vaultKeyServer = servicesOff ? undefined : startLiveVaultKeyServer()')
    expect(web).toContain('vaultKeyServer?.stop()')
    const live = readFileSync(new URL('../web/vault-key-live.ts', import.meta.url), 'utf8')
    expect(live).toContain('notify: (text) => notifyOwner(text),')
    expect(live).toContain('setSecret,')
  })
})
