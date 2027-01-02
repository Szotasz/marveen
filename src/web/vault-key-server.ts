// GROMZOVOICEPROVIDER1207 (step 5): the install's side of a key the owner types in the Gromzo app.
//
// The owner's verified device sends the key to the main agent's mxd as an Olm to-device message; mxd admits it
// (the owner gates, read at the moment) and hands it to the ONE dashboard connection that waits (`vault_key_wait`).
// This loop is that connection: it writes the key into the vault under a FIXED id the install builds (the app never
// names a vault id), points the voice provider's setting at it, tells the owner on Slack, leaves an audit line, and
// answers mxd (`vault_key_result`) with the fingerprint or a fixed code; mxd sends that to the device.
//
// Owner decision (Marveen 38716, 38720, 38749): the key comes in from the owner's verified phone over the existing
// encrypted path, with no approval on the machine; a replaced key is reported on Slack, not held for approval.
// Dani 38725, held here: the Slack notice for EVERY write (4), an audit line without the key (5), the key and its
// length in no error, log line or reply (6), and a voice setting that pointed elsewhere is never a silent no-op (7).
//
// THE KEY goes from mxd's reply into setSecret and nowhere else: not logged, not in an error, not in the action log,
// not in the notice. Its fingerprint (the first 8 hex digits of its sha256, Dani 38703) is what the owner sees.

import { createHash } from 'node:crypto'

import { logger } from '../logger.js'
import { MxdDashError, type MxdDashCall, type MxdDashReply } from './mxd-dash.js'

/** mxd holds a `vault_key_wait` for 20 s (marveen-mxd vault_key.rs WAIT_S): the call's own limit is above it. */
export const VAULT_KEY_WAIT_TIMEOUT_MS = 30_000
/** The pause after a round that found mxd missing or too old for the verb. */
export const VAULT_KEY_BACKOFF_MS = 60_000
/** The pause after another connection was waiting, or a key was dropped because of one. */
export const VAULT_KEY_BUSY_MS = 5_000

/** At most one "another process waits" alarm per this long: a second dashboard that keeps waiting is one alarm,
 *  not one every few seconds. A dropped key is always reported (it is an event, not a state). */
export const VAULT_KEY_ALARM_EVERY_MS = 10 * 60_000
let lastBusyAlarmMs = -Infinity
/** VAULTKEYRESTARTALARM1208: a restart leaves the old process's wait alive at mxd until its own timeout, so the new
 *  process hears already_waiting for a while with no second process anywhere (measured 12-08 14:15:19-14:15:50 and
 *  15:01:43-15:02:13). Only that start is held: from this process's first round, for well above mxd's 20 s wait, and
 *  the hold ends for good at its end or at the first wait answered for this process (Dani 39191). Later, the first
 *  busy round alarms as before. A dropped key (contended) is reported at once, in the hold too. */
export const VAULT_KEY_START_HOLD_MS = 60_000
/** When the start hold ends (null: no round yet in this process; -Infinity: over). */
let startHoldUntilMs: number | null = null
export function resetVaultKeyAlarmForTest(): void { lastBusyAlarmMs = -Infinity; startHoldUntilMs = null }

/** The voice providers and the setting each one's vault id lives in (the same closed list as mxd's). */
export const VOICE_KEY_SETTINGS: Readonly<Record<string, string>> = {
  elevenlabs: 'VOICE_LIVE_ELEVENLABS_VAULT_ID',
  openai: 'VOICE_LIVE_OPENAI_VAULT_ID',
  gemini: 'VOICE_LIVE_GEMINI_VAULT_ID',
}

export type VaultKeyRound =
  | 'idle' // nothing came within the wait
  | 'saved'
  | 'refused' // the key was not written; the device was told why
  | 'not_delivered' // written or refused, but the result did not reach mxd
  | 'busy' // another connection is waiting (an alarm went to the owner)
  | 'contended' // a key was dropped because a second connection tried to wait (an alarm went to the owner)
  | 'unsupported' // this mxd does not know the verb
  | 'mxd_down'
  | 'bad_reply'

export interface VaultKeyDeps {
  call: (request: Parameters<MxdDashCall>[0], timeoutMs: number) => Promise<MxdDashReply>
  /** The vault: whether an entry exists, and the write (throws on failure). */
  hasSecret: (id: string) => boolean
  /** The ids of every vault entry (only counted, for the general keys' limit). */
  secretIds: () => string[]
  setSecret: (id: string, label: string, value: string) => void
  /** A setting's effective value, whether the install knows the setting, and the override write. */
  setting: (key: string) => string
  knowsSetting: (key: string) => boolean
  setSetting: (key: string, value: string) => { ok: boolean }
  /** The owner's Slack (notifyOwner); never throws to the caller's harm. */
  notify: (text: string) => Promise<unknown>
  now: () => Date
  timeZone: string
}

const ID_RE = /^[0-9a-f]{16}$/
const PROVIDER_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
/** The general key's label (Dani 38757 L1), the same rule as mxd's label_ok: taken as is, never rewritten. */
export const LABEL_RE = /^[a-z0-9][a-z0-9-]{0,47}$/
const DEVICE_RE = /^[A-Za-z0-9_.-]{1,64}$/
/** The largest key in UTF-8 bytes (Dani 38757 L5), the same as mxd's KEY_MAX_BYTES. */
export const KEY_MAX_BYTES = 8192
/** The most general keys from the app (Dani 38757 L6): a NEW label beyond it is refused, a replacement is not. */
export const APP_KEYS_MAX = 50
/** A key's value (Dani 38757 L5): at most KEY_MAX_BYTES, more than white space, no control character but line feed,
 *  carriage return and tab (a PEM key is several lines). Taken as is. */
const isKey = (s: string) =>
  Buffer.byteLength(s, 'utf8') <= KEY_MAX_BYTES && s.trim() !== '' && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(s)

export type KeyFor = { kind: 'voice'; provider: string } | { kind: 'api'; label: string }

interface Handed { id: string; for: KeyFor; key: string; device: string; deviceName: string }

/** mxd's `key` object, checked. Anything else is not written; with a valid id it is answered with a code. */
export function readHanded(v: unknown): { ok: true; handed: Handed } | { ok: false; id: string | null } {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, id: null }
  const r = v as Record<string, unknown>
  const id = typeof r.id === 'string' && ID_RE.test(r.id) ? r.id : null
  if (id === null) return { ok: false, id: null }
  if (typeof r.key !== 'string' || !isKey(r.key)) return { ok: false, id }
  if (typeof r.device !== 'string' || !DEVICE_RE.test(r.device)) return { ok: false, id }
  const deviceName = typeof r.device_name === 'string' ? r.device_name.replace(/[^\p{L}\p{N} ._'()-]/gu, '').slice(0, 64) || '-' : '-'
  let keyFor: KeyFor
  if (r.kind === 'voice' && typeof r.name === 'string' && PROVIDER_RE.test(r.name) && r.name in VOICE_KEY_SETTINGS) {
    keyFor = { kind: 'voice', provider: r.name }
  } else if (r.kind === 'api' && typeof r.name === 'string' && LABEL_RE.test(r.name)) {
    keyFor = { kind: 'api', label: r.name }
  } else {
    return { ok: false, id }
  }
  return { ok: true, handed: { id, for: keyFor, key: r.key, device: r.device, deviceName } }
}

/** The general keys' own namespace (Dani 38757 L2): the install puts it in front, so a general key can never reach
 *  a voice key, an ssh or web-login entry, or anything else of the owner's. */
export const APP_KEY_PREFIX = 'gromzo-key-'

/** The vault id a key goes to: fixed by the install, by what the key is for (the app never names one). */
export function vaultIdFor(f: KeyFor): string {
  return f.kind === 'voice' ? `voice-live-${f.provider}` : `${APP_KEY_PREFIX}${f.label}`
}

function vaultLabelFor(f: KeyFor): string {
  return f.kind === 'voice' ? `Élő hang: ${f.provider} kulcs (a Gromzo appból)` : `Gromzo: ${f.label}`
}

/** The first 8 hex digits of the key's sha256: what the owner and the app see instead of the key. */
export function fingerprintOf(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 8)
}

function when(d: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('hu-HU', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(d)
  } catch {
    return d.toISOString()
  }
}

/** The owner's Slack notice for one write (Dani 38725 (4)). Never the key, never its length. */
export function savedNotice(h: Pick<Handed, 'for' | 'device' | 'deviceName'>, fp: string, replaced: boolean, settingNote: string, at: string): string {
  const what = h.for.kind === 'voice' ? `a(z) ${h.for.provider} hangszolgáltató kulcsa` : `egy API-kulcs (${h.for.label} címkével)`
  const lines = [
    `Kulcs mentve a vaultba a telefonodról: ${what}.`,
    `Idő: ${at}. Eszköz: ${h.deviceName} (${h.device}). Ujjlenyomat: ${fp}.`,
    replaced ? 'CSERE: ez felülírta a korábbi kulcsot ugyanezen a helyen.' : 'Új kulcs, korábbi nem volt ezen a helyen.',
  ]
  if (settingNote) lines.push(settingNote)
  lines.push(`Ha nem te küldted: a dashboard Vault oldalán a(z) ${vaultIdFor(h.for)} bejegyzést cseréld vagy töröld, és szólj.`)
  return lines.join('\n')
}

/** Writes one handed key. Returns the result for mxd, and never throws. */
export function writeHanded(h: Handed, deps: VaultKeyDeps): { fingerprint: string; replaced: boolean; settingNote: string } | { error: string } {
  const id = vaultIdFor(h.for)
  let replaced: boolean
  try {
    replaced = deps.hasSecret(id)
    if (h.for.kind === 'api' && !replaced && deps.secretIds().filter((s) => s.startsWith(APP_KEY_PREFIX)).length >= APP_KEYS_MAX) {
      return { error: 'too_many_keys' }
    }
    deps.setSecret(id, vaultLabelFor(h.for), h.key)
  } catch {
    return { error: 'vault_write_failed' }
  }
  // Dani 38725 (7): the voice setting points at the fixed id; one that pointed elsewhere is switched over, and the
  // owner's notice says so (never a silent no-op). An install that does not know the setting yet keeps the key.
  let settingNote = ''
  if (h.for.kind === 'voice') {
    const key = VOICE_KEY_SETTINGS[h.for.provider]
    if (deps.knowsSetting(key)) {
      const before = deps.setting(key).trim()
      if (before !== id) {
        const set = deps.setSetting(key, id)
        settingNote = !set.ok
          ? `A(z) ${key} beállítást nem sikerült átállítani (${before || 'üres'}): a kulcs a vaultban van, de a hang addig a régi beállítással megy.`
          : before === ''
            ? `A(z) ${key} beállítás most erre a bejegyzésre mutat.`
            : `A(z) ${key} beállítás eddig a(z) ${before} bejegyzésre mutatott, most erre.`
      }
    }
  }
  // Dani 38725 (5): the write's audit line, the read line's shape, the value never passed in.
  logger.info({ event: 'vault-write', id, principal: `gromzo-device:${h.device}`, source: 'gromzo-app', replaced }, 'vault write from the owner device')
  return { fingerprint: fingerprintOf(h.key), replaced, settingNote }
}

/** One round: wait for a key, write it, answer it. Never throws. */
export async function serveOneVaultKey(deps: VaultKeyDeps): Promise<VaultKeyRound> {
  if (startHoldUntilMs === null) startHoldUntilMs = deps.now().getTime() + VAULT_KEY_START_HOLD_MS
  let waited: MxdDashReply
  try {
    waited = await deps.call({ verb: 'vault_key_wait' }, VAULT_KEY_WAIT_TIMEOUT_MS)
  } catch (err) {
    return err instanceof MxdDashError && (err.code === 'not_running' || err.code === 'no_access') ? 'mxd_down' : 'bad_reply'
  }
  if (waited.ok !== true) {
    // Dani 38725 (2): another connection waits (already_waiting: this one is the second), one tried during this wait
    // and no key came (contended_idle, Dani 38801: this one is the first), or one tried while a key sat at mxd
    // (contended: the key was dropped). An alarm to the owner; the two states at most once per period.
    if (waited.error === 'already_waiting' || waited.error === 'contended_idle' || waited.error === 'contended') {
      const nowMs = deps.now().getTime()
      if (waited.error !== 'contended' && nowMs < startHoldUntilMs) return 'busy'
      const tell = waited.error === 'contended' || nowMs - lastBusyAlarmMs >= VAULT_KEY_ALARM_EVERY_MS
      if (waited.error !== 'contended' && tell) lastBusyAlarmMs = nowMs
      if (tell) await deps.notify(
        'FIGYELEM: a telefonról küldött kulcsok átvételére egy másik folyamat is jelentkezett a gépeden. ' +
        (waited.error === 'contended' ? 'Az épp beérkezett kulcs ezért senkihez nem került, el lett dobva. ' : '') +
        'Ha nem tudsz róla, szólj, és a telefonról most ne küldj kulcsot.',
      ).catch(() => undefined)
      return waited.error === 'contended' ? 'contended' : 'busy'
    }
    if (waited.error === 'unknown_verb' || waited.error === 'unavailable') return 'unsupported'
    return 'bad_reply'
  }
  // This process was the waiter: the start hold is over for good.
  startHoldUntilMs = -Infinity
  if (waited.key === null || waited.key === undefined) return 'idle'
  const read = readHanded(waited.key)
  if (!read.ok) {
    if (read.id === null) return 'bad_reply'
    try { await deps.call({ verb: 'vault_key_result', id: read.id, error: 'bad_key' }, 15_000) } catch { /* the device times out */ }
    return 'refused'
  }
  const h = read.handed
  const written = writeHanded(h, deps)
  const answer = 'error' in written ? { error: written.error } : { fingerprint: written.fingerprint, replaced: written.replaced }
  // The result goes back FIRST: mxd keeps a handed-out key's result place for a short time only, so a slow notice
  // must not make the app report a saved key as failed (Samu's review on #3378, 1).
  let delivered = false
  try {
    const put = await deps.call({ verb: 'vault_key_result', id: h.id, ...answer }, 15_000)
    delivered = put.ok === true
  } catch {
    delivered = false
  }
  // The owner's notice for every write, whether or not the result reached mxd: the vault changed either way.
  if (!('error' in written)) {
    let sent: unknown
    try {
      sent = await deps.notify(savedNotice(h, written.fingerprint, written.replaced, written.settingNote, when(deps.now(), deps.timeZone)))
    } catch {
      sent = false
    }
    // A write without a delivered notice leaves a trace (Samu's review, 2): the id only, never the value.
    if (sent === false) logger.warn({ event: 'vault-write-notice-undelivered', id: vaultIdFor(h.for) }, 'vault key server: the owner notice was not delivered')
  }
  if (!delivered) return 'not_delivered'
  return 'error' in written ? 'refused' : 'saved'
}

/** The shortest round: an `idle` that comes back faster than this (mxd answering at once instead of after its
 *  wait) is followed by a pause of this length, so the loop cannot spin (Samu's review, 3). A normal idle round,
 *  after mxd's 20 s wait, goes straight to the next wait: no window without a waiting connection. */
export const VAULT_KEY_MIN_ROUND_MS = 1_000

export function vaultKeyPauseMs(round: VaultKeyRound): number {
  switch (round) {
    case 'unsupported': case 'mxd_down': return VAULT_KEY_BACKOFF_MS
    case 'busy': case 'contended': case 'bad_reply': return VAULT_KEY_BUSY_MS
    default: return 0
  }
}

/** Runs the rounds until `stop()` is called. A state change is logged once, the round's name only. */
export function startVaultKeyServer(deps: VaultKeyDeps, sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): { stop: () => void } {
  let stopped = false
  let last: VaultKeyRound | null = null
  // VAULTKEYREADY1208: whether the last round was idle, so the first idle round after start or after any other
  // round says once that the key path waits at mxd (an idle round is never logged as a round).
  let ready = false
  void (async () => {
    while (!stopped) {
      let round: VaultKeyRound
      const started = Date.now()
      try {
        round = await serveOneVaultKey(deps)
      } catch {
        round = 'bad_reply'
      }
      if (round === 'idle' && Date.now() - started < VAULT_KEY_MIN_ROUND_MS && !stopped) await sleep(VAULT_KEY_MIN_ROUND_MS)
      if (round !== last && round !== 'idle') logger.info({ round }, 'vault key server: round')
      if (round !== 'idle') last = round
      if (round === 'idle' && !ready) logger.info({ round }, 'vault key server: ready')
      ready = round === 'idle'
      const pause = vaultKeyPauseMs(round)
      if (pause > 0 && !stopped) await sleep(pause)
    }
  })()
  return { stop: () => { stopped = true } }
}
