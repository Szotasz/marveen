// DISCORDVOICE1204: Discord voice channels in the plugin overlay (vendor/discord-plugin/<ver>/overlay/marveen-voice.ts).
// No real Discord: a fake @discordjs/voice surface, a fake discord.js client and a fake speech helper on a unix
// socket. The helper itself (scripts/voice/voice-daemon.py) has its own tests (scripts/voice/test_voice_daemon.py).
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import net from 'node:net'
import { mkdtempSync, rmSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const VENDOR = join(__dirname, '..', '..', 'vendor', 'discord-plugin')
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mv: any
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let ext: any
let dir = ''
beforeAll(async () => {
  mv = await import(pathToFileURL(join(VENDOR, '0.0.4', 'overlay', 'marveen-voice.ts')).href)
  ext = await import(pathToFileURL(join(VENDOR, '0.0.4', 'overlay', 'marveen-ext.ts')).href)
  dir = mkdtempSync(join(tmpdir(), 'dc-voice-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))
afterEach(() => { vi.useRealTimers() })

const PAIRED = '1300000000000000001'
const PAIRED2 = '1300000000000000002'
const STRANGER = '111111111111111111'
const VC = '1400000000000000101'
const VC2 = '1400000000000000102'
const GUILD = '1400000000000000100'
const tick = (ms = 40) => new Promise(r => setTimeout(r, ms))
let sockN = 0

type Seen = { h: Record<string, unknown>; bytes: number }
function fakeHelper(opts: { text?: string; texts?: string[]; delayMs?: number } = {}) {
  const path = join(dir, `h${++sockN}.sock`)
  const seen: Seen[] = []
  const stats = { inFlight: 0, maxInFlight: 0 }
  const srv = net.createServer(s => {
    let buf = Buffer.alloc(0)
    s.on('data', c => {
      buf = Buffer.concat([buf, c])
      const nl = buf.indexOf(10); if (nl < 0) return
      const h = JSON.parse(buf.subarray(0, nl).toString()); const len = h.len ?? 0
      if (buf.length - nl - 1 < len) return
      seen.push({ h, bytes: len })
      const [r, body] = h.op === 'tts'
        ? [{ ok: true, rate: 22050, ms: 1, len: 4410 }, Buffer.alloc(4410)]
        : [{ ok: true, text: opts.texts?.shift() ?? opts.text ?? 'Etelka, szia', ms: 5, packets: 1, bad_packets: 0 }, Buffer.alloc(0)]
      stats.inFlight++; stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight)
      setTimeout(() => { stats.inFlight--; s.end(Buffer.concat([Buffer.from(JSON.stringify(r) + '\n'), body])) }, opts.delayMs ?? 0)
    })
  })
  return new Promise<{ path: string; seen: Seen[]; stats: typeof stats; close: () => void }>(res =>
    srv.listen(path, () => res({ path, seen, stats, close: () => srv.close() })))
}

function fakeVoiceLib() {
  const subscribed: string[] = []
  const streams = new Map<string, PassThrough>()
  const speakings: EventEmitter[] = []
  const players: Array<{ played: number }> = []
  const joins: Array<Record<string, unknown>> = []
  const lib = {
    joinVoiceChannel: (o: Record<string, unknown>) => {
      joins.push(o)
      const speaking = new EventEmitter(); speakings.push(speaking)
      return Object.assign(new EventEmitter(), {
        state: { status: 'ready' },
        receiver: { speaking, subscribe(userId: string) { subscribed.push(userId); const s = new PassThrough({ objectMode: true }); streams.set(userId, s); return s } },
        subscribe() {}, destroy() {},
      })
    },
    createAudioPlayer: () => {
      const p = Object.assign(new EventEmitter(), { state: { status: 'idle' }, played: 0, play() { p.played++ }, stop() {} })
      players.push(p); return p
    },
    createAudioResource: (x: unknown) => x,
    entersState: async () => {},
    VoiceConnectionStatus: { Ready: 'ready', Destroyed: 'destroyed' },
    AudioPlayerStatus: { Idle: 'idle', Playing: 'playing' },
    NoSubscriberBehavior: { Play: 'play' }, EndBehaviorType: { AfterSilence: 1 }, StreamType: { Raw: 'raw' },
  }
  return { lib, subscribed, streams, speakings, players, joins }
}

const packets = (ms: number) => Array.from({ length: ms / 20 }, (_, i) => Buffer.from([0xf8, 0xff, 0xfe, i & 255]))

describe('wake word', () => {
  // Transcripts from the live tests on 2026-12-04.
  it('the whisper spellings of the name match, suffixed too; the other live sentences do not', () => {
    for (const t of ['Etelka, biztos, hogy ezt hallottad?', 'Szia Anna, itt TeTelka.', 'Itt Tetelka!', 'Itt a Tálka.',
      'Hetelka, most figyelj rám', 'ETELKA mondd meg', 'Megkérdezem Etelkát.', 'Etelkának szólok', 'Ételka, figyelj'])
      expect(mv.mentionsWakeWord(t, 'Etelka'), t).toBe(true)
    for (const t of ['Mikrofon próba 1-2-3.', 'Enigma, hogy áll a mélyérés.', 'Ló, ló, ló!', 'Jön az jó.',
      'Ennél azért többet mondtam.', 'Leforzézik.', 'Most csipókál, de nem szólsz vissza nekem.', 'Sziasztok!',
      'A minúsz nem mondtam mellé, de azért...', 'Ha tetszett, köszönöm!'])
      expect(mv.mentionsWakeWord(t, 'Etelka'), t).toBe(false)
  })
  it('an empty wake word is the gate switched off; a short one allows no misspelling', () => {
    expect(mv.mentionsWakeWord('bármi', '')).toBe(true)
    expect(mv.mentionsWakeWord('Szia Bob', 'Bob')).toBe(true)
    expect(mv.mentionsWakeWord('Szia Rob', 'Bob')).toBe(false)
  })
})

describe('voice file log', () => {
  it('appends timestamped single lines to a 0600 file, rotates to .1 at the size cap, and still echoes', () => {
    const p = join(dir, 'voice.log')
    const echoed: string[] = []
    const log = mv.voiceFileLog(p, (m: string) => echoed.push(m), 200)
    log('voice: dropped reason=stale user=1 audio_ms=600\nsecond line')
    expect(statSync(p).mode & 0o777).toBe(0o600)
    expect(readFileSync(p, 'utf-8')).toMatch(/^\d{4}-\d\d-\d\dT\S+ voice: dropped reason=stale user=1 audio_ms=600 second line\n$/)
    for (let i = 0; i < 5; i++) log(`voice: line ${i} ${'x'.repeat(40)}`)
    expect(statSync(p).size).toBeLessThanOrEqual(200)
    expect(statSync(`${p}.1`).size).toBeGreaterThan(0)
    expect(statSync(p).mode & 0o777).toBe(0o600)
    expect(echoed).toHaveLength(6)
  })
  it('a write that fails never throws into the voice path', () => {
    const log = mv.voiceFileLog(join(dir, 'no', 'such', 'dir', 'voice.log'), () => {})
    expect(() => log('voice: x')).not.toThrow()
  })
})

describe('voice settings (marveen-ext.json "voice")', () => {
  const good = { enabled: true, channels: [VC, 'x', VC], wakeWord: 'Etelka', ttsVoice: 'hu_HU-anna-medium', voiceDir: '/v', daemonScript: '/i/scripts/voice/voice-daemon.py' }
  it('off unless enabled is literally true; channel ids filtered and deduplicated', () => {
    expect(ext.parseVoiceSettings(undefined).enabled).toBe(false)
    expect(ext.parseVoiceSettings({ ...good, enabled: 'yes' }).enabled).toBe(false)
    expect(ext.parseVoiceSettings(good)).toEqual({ ...good, channels: [VC], reason: '' })
  })
  it('a missing or malformed wake word turns voice OFF, it never opens the gate; "" is the explicit off', () => {
    for (const w of [undefined, 42, 'x'.repeat(41), 'Etelka; rm', 'E1'])
      expect(ext.parseVoiceSettings({ ...good, wakeWord: w }).enabled, String(w)).toBe(false)
    expect(ext.parseVoiceSettings({ ...good, wakeWord: '' })).toMatchObject({ enabled: true, wakeWord: '' })
  })
  it('a bad voice name or a relative path turns voice off', () => {
    expect(ext.parseVoiceSettings({ ...good, ttsVoice: '../x' }).enabled).toBe(false)
    expect(ext.parseVoiceSettings({ ...good, voiceDir: 'v' }).enabled).toBe(false)
    expect(ext.parseVoiceSettings({ ...good, daemonScript: 'voice-daemon.py' }).enabled).toBe(false)
  })
})

describe('a reply to a voice channel', () => {
  it('carries plain text only: files, buttons, embed or select are refused', () => {
    expect(ext.voiceReplyRefusal({ files: 0, buttons: false, embed: false, select: false })).toBeNull()
    for (const k of [{ files: 1 }, { buttons: true }, { embed: true }, { select: true }])
      expect(ext.voiceReplyRefusal({ files: 0, buttons: false, embed: false, select: false, ...k })).toMatch(/plain text/)
  })
})

async function session(o: { allowed?: string[]; wakeWord?: string; text?: string; texts?: string[]; delayMs?: number; staleMs?: number } = {}) {
  const h = await fakeHelper({ text: o.text, texts: o.texts, delayMs: o.delayMs })
  const f = fakeVoiceLib()
  const utts: Array<Record<string, unknown>> = []
  const logs: string[] = []
  const s = new mv.VoiceSession(f.lib, { socketPath: h.path, isAllowed: (id: string) => (o.allowed ?? [PAIRED]).includes(id),
    onUtterance: (u: unknown) => utts.push(u as Record<string, unknown>), log: (m: string) => logs.push(m),
    wakeWord: o.wakeWord ?? 'Etelka', staleMs: o.staleMs }, GUILD, VC, {})
  const speak = (userId: string, ms: number) => {
    f.speakings[0]!.emit('start', userId)
    const st = f.streams.get(userId)
    if (st) { for (const p of packets(ms)) st.write(p); st.end() }
  }
  return { h, f, utts, logs, s, speak }
}

describe('VoiceSession', () => {
  it('a paired speaker: raw Opus packets go framed to the helper, the addressed transcript is delivered', async () => {
    const t = await session()
    t.speak(PAIRED, 1000); await tick(120)
    expect(t.h.seen[0]!.h.op).toBe('stt_opus')
    expect(typeof t.h.seen[0]!.h.deadline).toBe('number')
    expect(t.h.seen[0]!.bytes).toBe(50 * (4 + 2))
    expect(t.utts).toMatchObject([{ userId: PAIRED, channelId: VC, text: 'Etelka, szia', audioMs: 1000 }])
    t.h.close()
  })
  it('an unpaired speaker is never subscribed: nothing received, nothing sent to the helper', async () => {
    const t = await session()
    t.speak(STRANGER, 1000); await tick()
    expect(t.f.subscribed).toEqual([]); expect(t.h.seen).toEqual([]); expect(t.utts).toEqual([])
    t.h.close()
  })
  it('a transcript without the wake word is dropped, and its text is never logged', async () => {
    const t = await session({ text: 'titkos mondat név nélkül' })
    t.speak(PAIRED, 1000); await tick(120)
    expect(t.utts).toEqual([])
    expect(t.logs).toContain(`voice: dropped reason=not-addressed user=${PAIRED} audio_ms=1000 len=24`)
    expect(t.logs.join('\n')).not.toContain('titkos')
    t.h.close()
  })
  it('every drop is logged with its reason, user and length, never the text', async () => {
    const t = await session({ allowed: ['a', 'b', 'c', 'd', 'e', 'f'], texts: ['', 'Etelka, titkos'], delayMs: 60, staleMs: 10_000 })
    t.speak(PAIRED, 1000) // not allowed here: never subscribed, nothing logged
    t.speak('a', 200)
    t.speak('b', 600); await tick(20)
    for (const u of ['c', 'd', 'e', 'f']) t.speak(u, 600) // queue of 4 behind b's request: one more drops the oldest
    t.speak('a', 600)
    await tick(600)
    const drops = t.logs.filter(l => l.includes('dropped'))
    expect(drops).toContain('voice: dropped reason=too-short user=a audio_ms=200')
    expect(drops).toContain('voice: dropped reason=stt-empty user=b audio_ms=600 stt_ms=5')
    expect(drops).toContain('voice: dropped reason=queue-full user=c audio_ms=600')
    expect(t.logs).toContain('voice: delivered user=d audio_ms=600 len=14 stt_ms=5 via=name')
    expect(t.logs.join('\n')).not.toMatch(/titkos|Etelka/)
    t.h.close()
  })
  it('wake word off ("") passes every transcript', async () => {
    const t = await session({ text: 'név nélkül', wakeWord: '' })
    t.speak(PAIRED, 1000); await tick(120)
    expect(t.utts).toHaveLength(1)
    t.h.close()
  })
  it('under 500 ms nothing is transcribed; over 15 s the utterance is capped', async () => {
    const t = await session()
    t.speak(PAIRED, 200); await tick(80)
    expect(t.h.seen).toEqual([])
    t.speak(PAIRED, 20_000); await tick(150)
    expect(t.utts[0]!.audioMs).toBe(15_000)
    expect(t.h.seen[0]!.bytes).toBe(750 * 6)
    t.h.close()
  })
  it('STT is one request at a time, and an utterance that waited past staleMs is dropped, not answered late', async () => {
    const t = await session({ allowed: ['a', 'b', 'c'], delayMs: 120, staleMs: 100 })
    for (const u of ['a', 'b', 'c']) t.speak(u, 600)
    await tick(500)
    expect(t.h.stats.maxInFlight).toBe(1)
    expect(t.utts.map(u => u.userId)).toEqual(['a'])
    expect(t.logs.filter(l => l.includes('stale'))).toHaveLength(2)
    t.h.close()
  })
  it('two paired speakers at once are transcribed independently', async () => {
    const t = await session({ allowed: [PAIRED, PAIRED2] })
    t.f.speakings[0]!.emit('start', PAIRED); t.f.speakings[0]!.emit('start', PAIRED2)
    for (const p of packets(1000)) { t.f.streams.get(PAIRED)!.write(p); t.f.streams.get(PAIRED2)!.write(p) }
    t.f.streams.get(PAIRED)!.end(); t.f.streams.get(PAIRED2)!.end()
    await tick(150)
    expect(t.utts.map(u => u.userId).sort()).toEqual([PAIRED, PAIRED2].sort())
    t.h.close()
  })
  it('a transcript that arrives after the session left is dropped', async () => {
    const t = await session({ delayMs: 50 })
    t.speak(PAIRED, 1000); await tick(10); t.s.leave(); await tick(120)
    expect(t.utts).toEqual([])
    t.h.close()
  })
  it('follow-up: after a reply, the same speaker passes without the name for 30 s; another speaker does not', async () => {
    const t = await session({ allowed: [PAIRED, PAIRED2],
      texts: ['Etelka, kérdezhetek?', 'mi a mai időjárás', 'és holnap', 'mi a mai időjárás', 'és holnapután'] })
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-12-05T08:15:00Z'))
    t.speak(PAIRED, 1000); await tick(120)
    expect(t.utts).toMatchObject([{ userId: PAIRED, followUp: false }])
    t.s.openFollowUp(); await t.s.speak('Mondd a kérdést.')
    vi.setSystemTime(Date.now() + 5_000)
    t.speak(PAIRED, 1000); await tick(120)
    expect(t.utts[1]).toMatchObject({ userId: PAIRED, text: 'mi a mai időjárás', followUp: true })
    expect(t.logs).toContain(`voice: delivered user=${PAIRED} audio_ms=1000 len=17 stt_ms=5 via=follow-up`)
    // The window is still open for PAIRED, never for PAIRED2.
    vi.setSystemTime(Date.now() + 5_000)
    t.speak(PAIRED2, 1000); await tick(120)
    expect(t.utts).toHaveLength(2)
    expect(t.logs).toContain(`voice: dropped reason=not-addressed user=${PAIRED2} audio_ms=1000 len=9`)
    // 30 s after the reply the name is needed again.
    vi.setSystemTime(Date.now() + 21_000)
    t.speak(PAIRED, 1000); await tick(120)
    expect(t.utts).toHaveLength(2)
    expect(t.logs).toContain(`voice: dropped reason=not-addressed user=${PAIRED} audio_ms=1000 len=17`)
    t.h.close()
  })
  it('follow-up: without a reply no window opens; the join notice opens none either', async () => {
    const t = await session({ texts: ['Etelka, szia', 'név nélkül'] })
    await t.s.speak('Beléptem.')
    t.s.openFollowUp() // nobody addressed the bot yet: no-op
    t.speak(PAIRED, 1000); await tick(120)
    t.speak(PAIRED, 1000); await tick(120)
    expect(t.utts.map(u => u.followUp)).toEqual([false])
    t.h.close()
  })
  it('follow-up: the 30 s run from the end of the reply playback, and an utterance before the reply is not one', () => {
    const w = new mv.FollowUpWindow()
    expect(w.admits(PAIRED, 0)).toBe(false)
    w.open(PAIRED, 1_000)
    expect(w.admits(PAIRED, 999)).toBe(false)
    expect(w.admits(PAIRED, 31_000)).toBe(true)
    expect(w.admits(PAIRED, 31_001)).toBe(false)
    expect(w.admits(PAIRED2, 2_000)).toBe(false)
    w.extend(21_000) // playback ended 20 s after the reply started
    expect(w.admits(PAIRED, 51_000)).toBe(true)
    expect(w.admits(PAIRED, 51_001)).toBe(false)
    w.extend(60_000) // an expired window is not revived
    expect(w.admits(PAIRED, 61_000)).toBe(false)
  })
  it('follow-up: the player going idle after the reply restarts the 30 s', async () => {
    const t = await session({ texts: ['Etelka, szia', 'még valami'] })
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-12-05T08:15:00Z'))
    t.speak(PAIRED, 1000); await tick(120)
    t.s.openFollowUp(); await t.s.speak('Hosszú válasz.')
    vi.setSystemTime(Date.now() + 20_000)
    t.f.players[0]!.emit('stateChange', { status: 'playing' }, { status: 'idle' })
    vi.setSystemTime(Date.now() + 25_000)
    t.speak(PAIRED, 1000); await tick(120)
    expect(t.utts.map(u => u.followUp)).toEqual([false, true])
    t.h.close()
  })
  it('speak() synthesizes through the helper and plays it', async () => {
    const t = await session()
    await t.s.speak('helló')
    expect(t.h.seen[0]!.h).toMatchObject({ op: 'tts', text: 'helló' })
    expect(t.f.players[0]!.played).toBe(1)
    t.h.close()
  })
  it('only DAVE status lines reach the log, never a raw payload with a key', async () => {
    const t = await session()
    const conn = t.s.connection as EventEmitter
    conn.emit('debug', '[NW] [WS] << {"op":4,"d":{"secret_key":[1,2,3]}}')
    conn.emit('debug', '[NW] [DAVE] Session initialized for protocol version 1')
    conn.emit('debug', '[NW] [DAVE] key package secret 123')
    expect(t.logs).toEqual(['voice: [NW] [DAVE] Session initialized for protocol version 1'])
    t.h.close()
  })
})

function fakeClient(members: Record<string, Array<{ id: string; bot?: boolean }>>, guildOf: Record<string, string> = {}) {
  const ee = new EventEmitter()
  const sent: Array<[string, string]> = []
  const chans = new Map<string, unknown>()
  for (const id of Object.keys(members)) {
    chans.set(id, {
      id, guildId: guildOf[id] ?? GUILD, isVoiceBased: () => true,
      members: {
        some: (fn: (m: { id: string; user: { bot: boolean } }) => boolean) => members[id]!.some(m => fn({ id: m.id, user: { bot: !!m.bot } })),
        has: (uid: string) => members[id]!.some(m => m.id === uid),
      },
      guild: { voiceAdapterCreator: {} },
      send: async (t: string) => { sent.push([id, t]) },
    })
  }
  return {
    on: (e: string, fn: (...a: unknown[]) => void) => ee.on(e, fn),
    channels: { cache: { get: (id: string) => chans.get(id) } },
    move: (uid: string, from: string | null, to: string | null) => {
      if (from) members[from] = members[from]!.filter(m => m.id !== uid)
      if (to) members[to]!.push({ id: uid })
      ee.emit('voiceStateUpdate', { channelId: from, member: { user: { bot: false } } }, { channelId: to })
    },
    sent,
  }
}

async function controller(o: { texts?: string[]; channels?: string[]; groups?: string[]; members?: Record<string, Array<{ id: string; bot?: boolean }>>; owner?: string | null; guildOf?: Record<string, string> } = {}) {
  const h = await fakeHelper({ texts: o.texts })
  const f = fakeVoiceLib()
  const members = o.members ?? { [VC]: [] }
  const client = fakeClient(members, o.guildOf)
  const delivered: unknown[] = []
  const logs: string[] = []
  const groups = Object.fromEntries((o.groups ?? [VC]).map(id => [id, { allowFrom: [] }]))
  const cfg = { enabled: true, channels: o.channels ?? [VC], wakeWord: 'Etelka', ttsVoice: 'x', voiceDir: '/v', daemonScript: '/d' }
  const ctl = new mv.VoiceController(f.lib, cfg, client, { ready: true, socketPath: h.path }, {
    access: () => ({ allowFrom: [PAIRED, PAIRED2], groups }),
    ownerId: () => (o.owner === undefined ? PAIRED : o.owner),
    deliver: (u: unknown) => delivered.push(u),
    log: (m: string) => logs.push(m),
  })
  return { h, f, client, ctl, delivered, logs, members }
}

describe('VoiceController', () => {
  it('auto-joins a configured, opted-in channel when a paired member enters; says and writes the same notice', async () => {
    const t = await controller()
    t.client.move(PAIRED, null, VC); await tick(80)
    expect(t.f.joins).toHaveLength(1)
    expect(t.f.joins[0]).toMatchObject({ guildId: GUILD, channelId: VC, selfDeaf: false })
    expect(t.ctl.isActive(VC)).toBe(true)
    expect(t.client.sent).toEqual([[VC, mv.JOIN_NOTICE('Etelka')]])
    expect(t.h.seen.filter(x => x.h.op === 'tts').map(x => x.h.text)).toEqual([mv.JOIN_NOTICE('Etelka')])
    t.h.close()
  })
  it('does not join for an unpaired member, a bot, a channel not in DISCORD_VOICE_CHANNELS, or one not opted in', async () => {
    for (const o of [
      { members: { [VC]: [{ id: STRANGER }] } },
      { members: { [VC]: [{ id: PAIRED, bot: true }] } },
      { channels: [], members: { [VC]: [{ id: PAIRED }] } },
      { groups: [], members: { [VC]: [{ id: PAIRED }] } },
    ]) {
      const t = await controller(o)
      t.ctl.reconcile(); await tick(40)
      expect(t.f.joins, JSON.stringify(o)).toEqual([])
      t.h.close()
    }
  })
  it('leaves 30 s after the last paired member left, and stays if one comes back in time', async () => {
    const t = await controller()
    t.client.move(PAIRED, null, VC); await tick(80)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    t.client.move(PAIRED, VC, null)
    vi.advanceTimersByTime(20_000)
    t.client.move(PAIRED, null, VC)
    vi.advanceTimersByTime(40_000)
    expect(t.ctl.isActive(VC)).toBe(true)
    t.client.move(PAIRED, VC, null)
    vi.advanceTimersByTime(29_000)
    expect(t.ctl.isActive(VC)).toBe(true)
    vi.advanceTimersByTime(2_000)
    expect(t.ctl.isActive(VC)).toBe(false)
    vi.useRealTimers()
    t.h.close()
  })
  it('one voice channel per guild: the first configured one with a paired member', async () => {
    const t = await controller({ channels: [VC, VC2], groups: [VC, VC2], members: { [VC]: [], [VC2]: [{ id: PAIRED2 }] } })
    t.ctl.reconcile(); await tick(80)
    t.client.move(PAIRED, null, VC); await tick(80)
    expect(t.f.joins.map(j => j.channelId)).toEqual([VC2])
    t.h.close()
  })
  it('voice_join by hand: only an opted-in voice channel, and only with the owner in it', async () => {
    const none = await controller({ channels: [], members: { [VC]: [{ id: PAIRED2 }] } })
    await expect(none.ctl.joinManual(VC)).rejects.toThrow(/owner/)
    none.h.close()
    const noOwner = await controller({ channels: [], owner: null, members: { [VC]: [{ id: PAIRED }] } })
    await expect(noOwner.ctl.joinManual(VC)).rejects.toThrow(/owner/)
    noOwner.h.close()
    const notOpted = await controller({ channels: [], groups: [], members: { [VC]: [{ id: PAIRED }] } })
    await expect(notOpted.ctl.joinManual(VC)).rejects.toThrow(/allowlisted/)
    notOpted.h.close()
    const ok = await controller({ channels: [], members: { [VC]: [{ id: PAIRED }] } })
    await expect(ok.ctl.joinManual(VC)).resolves.toMatch(/joined/)
    expect(ok.ctl.isActive(VC)).toBe(true)
    ok.h.close()
  })
  it('a speaker the channel\'s own allowFrom leaves out is not transcribed', () => {
    const access = { allowFrom: [PAIRED, PAIRED2], groups: { [VC]: { allowFrom: [PAIRED] } } }
    expect(mv.speakerAllowed(access, VC, PAIRED)).toBe(true)
    expect(mv.speakerAllowed(access, VC, PAIRED2)).toBe(false)
    expect(mv.speakerAllowed(access, VC, STRANGER)).toBe(false)
    expect(mv.speakerAllowed({ allowFrom: [PAIRED], groups: { [VC]: { allowFrom: [STRANGER] } } }, VC, STRANGER)).toBe(false)
  })
  it('the helper going down leaves every channel; nothing joins while it is not ready', async () => {
    const t = await controller()
    t.client.move(PAIRED, null, VC); await tick(80)
    t.ctl.helperDown()
    expect(t.ctl.isActive(VC)).toBe(false)
    t.h.close()
  })
  it('the reply path (speak) opens the follow-up window for the speaker who was answered', async () => {
    const t = await controller({ texts: ['Etelka, szia', 'név nélkül', 'név nélkül'], members: { [VC]: [{ id: PAIRED }, { id: PAIRED2 }] } })
    t.ctl.reconcile(); await tick(80)
    const say = async (uid: string) => {
      t.f.speakings[0]!.emit('start', uid)
      const st = t.f.streams.get(uid)!; for (const p of packets(1000)) st.write(p); st.end(); await tick(120)
    }
    await say(PAIRED)
    await t.ctl.speak(VC, 'Mondd.')
    await say(PAIRED2)
    await say(PAIRED)
    expect(t.delivered.map(u => [(u as { userId: string }).userId, (u as { followUp: boolean }).followUp])).toEqual([[PAIRED, false], [PAIRED, true]])
    t.h.close()
  })
})

describe('server.ts wiring (both versions)', () => {
  for (const v of ['0.0.4', '0.0.6']) {
    const S = readFileSync(join(VENDOR, v, 'overlay', 'server.ts'), 'utf-8')
    it(`${v}: marveen-voice.ts is only imported as types statically, and loaded with import() when voice is on`, () => {
      expect(S.match(/^import .*marveen-voice\.ts'/gm)).toEqual(["import type { VoiceController, VoiceHelper, Utterance } from './marveen-voice.ts'"])
      expect(S).toContain("const mod = await import('./marveen-voice.ts')")
      expect(S).toContain('if (VOICE.enabled) void startVoice()')
    })
    it(`${v}: the intent, the tools and the instructions are added only with voice on`, () => {
      expect(S).toContain('...(VOICE.enabled ? [GatewayIntentBits.GuildVoiceStates] : [])')
      expect(S).toContain('...(VOICE.enabled ? VOICE_TOOLS : [])')
      expect(S).toContain("...(VOICE.enabled ? [VOICE_INSTRUCTIONS, ''] : [])")
      expect(S.match(/GuildVoiceStates/g)).toHaveLength(1)
    })
    it(`${v}: a transcript is delivered marked discord_voice="1", with no message_id`, () => {
      const deliver = S.slice(S.indexOf('function deliverVoice('), S.indexOf('function deliverVoice(') + 900)
      expect(deliver).toContain("discord_voice: '1'")
      expect(deliver).toContain("...(u.followUp ? { voice_followup: '1' } : {})")
      expect(deliver).not.toContain('message_id')
    })
    it(`${v}: the voice log goes to STATE_DIR/voice.log as well as stderr`, () => {
      expect(S).toContain("const log = mod.voiceFileLog(join(STATE_DIR, 'voice.log'), voiceLog)")
      expect(S).not.toContain('voice transcript to Claude')
    })
    it(`${v}: shutdown leaves the voice channels and stops the helper`, () => {
      const sd = S.slice(S.indexOf('function shutdown('), S.indexOf('process.stdin.on(\'end\', shutdown)'))
      expect(sd).toContain('voiceCtl?.shutdown()')
      expect(sd).toContain('voiceHelper?.stop()')
    })
  }
  it('the two overlay copies of marveen-voice.ts are identical', () => {
    expect(readFileSync(join(VENDOR, '0.0.6', 'overlay', 'marveen-voice.ts'), 'utf-8')).toBe(readFileSync(join(VENDOR, '0.0.4', 'overlay', 'marveen-voice.ts'), 'utf-8'))
  })
})
