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
function fakeHelper(opts: { text?: string; texts?: string[]; delayMs?: number; ttsByte?: number } = {}) {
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
        ? [{ ok: true, rate: 22050, ms: 1, len: 4410 }, Buffer.alloc(4410, opts.ttsByte ?? 0)]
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
  const players: Array<{ played: number; stopped: number; paused: number; unpaused: number; resources: unknown[]; state: { status: string } } & EventEmitter> = []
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
      const p = Object.assign(new EventEmitter(), { state: { status: 'idle' }, played: 0, stopped: 0, paused: 0, unpaused: 0, resources: [] as unknown[], play(r: unknown) { p.played++; p.resources.push(r) }, stop() { p.stopped++ }, pause() { p.paused++; return true }, unpause() { p.unpaused++; return true } })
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
const pcmSamples = async (r: AsyncIterable<Buffer>) => {
  const b: Buffer[] = []; for await (const c of r) b.push(c)
  const all = Buffer.concat(b); return Array.from({ length: all.length / 2 }, (_, i) => all.readInt16LE(i * 2))
}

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
    expect(ext.parseVoiceSettings(good)).toEqual({ ...good, channels: [VC], endSilenceMs: 800, conversationIdleMs: 120_000, mergeMs: 2200, joinNotice: '', bargeIn: true, bargeDuckPct: 25, reason: '' })
  })
  it('barge-in: on unless literally false; the duck level 0-100, anything else is the default', () => {
    expect(ext.parseVoiceSettings({ ...good, bargeIn: false, bargeDuckPct: 0 })).toMatchObject({ enabled: true, bargeIn: false, bargeDuckPct: 0 })
    for (const [b, d] of [['no', -1], [0, 101], [null, '30'], [undefined, 12.5]])
      expect(ext.parseVoiceSettings({ ...good, bargeIn: b, bargeDuckPct: d }), String([b, d])).toMatchObject({ enabled: true, bargeIn: true, bargeDuckPct: 25 })
  })
  it('applyGain: a linear ramp over the buffer, clamped to s16', () => {
    const pcm = Buffer.alloc(16); for (let i = 0; i < 8; i++) pcm.writeInt16LE(i % 2 ? -30000 : 20000, i * 2)
    const out = mv.applyGain(pcm, 1, 0.5)
    expect([out.readInt16LE(0), out.readInt16LE(2)]).toEqual([Math.round(20000 * 0.875), Math.round(-30000 * 0.875)])
    expect([out.readInt16LE(12), out.readInt16LE(14)]).toEqual([10000, -15000])
    expect(mv.applyGain(pcm, 2, 2).readInt16LE(2)).toBe(-32768)
  })
  it('the merge time and the join notice: in range / one line they are used, anything else is the default', () => {
    expect(ext.parseVoiceSettings({ ...good, mergeMs: 0, joinNotice: ' Itt {name}, hallgatlak. ' })).toMatchObject({ mergeMs: 0, joinNotice: 'Itt {name}, hallgatlak.' })
    for (const [m, n] of [[-1, 'a\nb'], [10_001, 'x'.repeat(301)], ['900', 42]])
      expect(ext.parseVoiceSettings({ ...good, mergeMs: m, joinNotice: n }), String([m, n])).toMatchObject({ enabled: true, mergeMs: 2200, joinNotice: '' })
  })
  it('the join notice: the configured text with {name} put in, or the built-in one with the name', () => {
    for (const name of ['Etelka', 'Nova']) {
      expect(mv.JOIN_NOTICE(name, 'Hi, {name} here. Say {name} to talk.')).toBe(`Hi, ${name} here. Say ${name} to talk.`)
      expect(mv.JOIN_NOTICE(name)).toContain(`(${name})`)
    }
  })
  it('the sentence-end silence and the conversation idle limit: in range they are used, anything else is the default', () => {
    expect(ext.parseVoiceSettings({ ...good, endSilenceMs: 2000, conversationIdleMs: 300_000 })).toMatchObject({ endSilenceMs: 2000, conversationIdleMs: 300_000 })
    for (const [a, b] of [[100, 1_000], [9_000, 99_000_000], ['2000', '300000'], [1500.5, null]])
      expect(ext.parseVoiceSettings({ ...good, endSilenceMs: a, conversationIdleMs: b }), String([a, b])).toMatchObject({ enabled: true, endSilenceMs: 800, conversationIdleMs: 120_000 })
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

describe('the voice instructions', () => {
  it('name the configured wake word (none is built in) and the idle limit; say an unfinished transcript needs no reply', () => {
    for (const name of ['Etelka', 'Nova']) {
      const s = ext.voiceInstructions({ wakeWord: name, conversationIdleMs: 90_000 })
      expect(s).toContain(`(${name})`)
      expect(s).toContain('After 90 s with nothing said')
      expect(s).toContain('end_voice_conversation')
      expect(s).toMatch(/plainly unfinished.*do not reply/)
      expect(s).not.toContain(name === 'Nova' ? 'Etelka' : 'Nova')
    }
    const off = ext.voiceInstructions({ wakeWord: '', conversationIdleMs: 120_000 })
    expect(off).toContain('no name needed')
    expect(off).not.toContain('end_voice_conversation')
  })
  it('the overlay code carries no built-in name and no word list for ending a conversation', () => {
    for (const v of ['0.0.4', '0.0.6']) for (const f of ['marveen-voice.ts', 'marveen-ext.ts']) {
      const code = readFileSync(join(VENDOR, v, 'overlay', f), 'utf-8').split('\n').filter(l => !/^\s*(\/\/|\*|\/\*\*)/.test(l)).join('\n')
      expect(code, `${v}/${f}`).not.toMatch(/etelka|köszönöm|koszonom|viszlát|szia\b/i)
    }
  })
})

describe('a reply to a voice channel', () => {
  it('carries plain text only: files, buttons, embed or select are refused', () => {
    expect(ext.voiceReplyRefusal({ files: 0, buttons: false, embed: false, select: false })).toBeNull()
    for (const k of [{ files: 1 }, { buttons: true }, { embed: true }, { select: true }])
      expect(ext.voiceReplyRefusal({ files: 0, buttons: false, embed: false, select: false, ...k })).toMatch(/plain text/)
  })
})

async function session(o: { allowed?: string[]; wakeWord?: string; text?: string; texts?: string[]; delayMs?: number; staleMs?: number; idleMs?: number; mergeMs?: number; bargeIn?: boolean; bargeDuckPct?: number; ttsByte?: number } = {}) {
  const h = await fakeHelper({ text: o.text, texts: o.texts, delayMs: o.delayMs, ttsByte: o.ttsByte })
  const f = fakeVoiceLib()
  const utts: Array<Record<string, unknown>> = []
  const logs: string[] = []
  const s = new mv.VoiceSession(f.lib, { socketPath: h.path, isAllowed: (id: string) => (o.allowed ?? [PAIRED]).includes(id),
    onUtterance: (u: unknown) => utts.push(u as Record<string, unknown>), log: (m: string) => logs.push(m),
    wakeWord: o.wakeWord ?? 'Etelka', staleMs: o.staleMs, conversationIdleMs: o.idleMs, mergeMs: o.mergeMs ?? 30, bargeIn: o.bargeIn, bargeDuckPct: o.bargeDuckPct }, GUILD, VC, {})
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
    expect(t.logs).toContain(`voice: dropped reason=not-addressed user=${PAIRED} audio_ms=1000 len=24 parts=1`)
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
    expect(t.logs).toContain('voice: delivered user=d audio_ms=600 len=14 stt_ms=5 parts=1 via=name')
    expect(t.logs.join('\n')).not.toMatch(/titkos|Etelka/)
    t.h.close()
  })
  it('wake word off ("") passes every transcript', async () => {
    const t = await session({ text: 'név nélkül', wakeWord: '' })
    t.speak(PAIRED, 1000); await tick(120)
    expect(t.utts).toHaveLength(1)
    t.h.close()
  })
  it('under 500 ms nothing is transcribed; speech over 15 s is not cut: chunked for STT, delivered as one turn', async () => {
    const t = await session({ texts: ['Etelka, első rész', 'második rész', 'A kérdés az, hogy mi legyen.'] })
    t.speak(PAIRED, 200); await tick(80)
    expect(t.h.seen).toEqual([])
    t.speak(PAIRED, 40_000); await tick(250)
    expect(t.h.seen.map(x => x.bytes)).toEqual([750 * 6, 750 * 6, 500 * 6])
    expect(t.utts).toHaveLength(1)
    expect(t.utts[0]).toMatchObject({ audioMs: 40_000, parts: 3, via: 'name', text: 'Etelka, első rész második rész A kérdés az, hogy mi legyen.' })
    t.h.close()
  })
  for (const NAME of ['Etelka', 'Nova']) {
    it(`${NAME}: a pause shorter than the merge time joins two stretches into one delivery`, async () => {
      const t = await session({ wakeWord: NAME, mergeMs: 200, delayMs: 30, texts: [`${NAME}, az a helyzet, hogy a természetes`, 'azt kellene kitalálnunk, hogy van.'] })
      t.speak(PAIRED, 1000); await tick(100) // a thinking pause of 100 ms, the first stretch transcribed meanwhile
      expect(t.utts).toEqual([])
      t.speak(PAIRED, 1000); await tick(400)
      expect(t.utts).toHaveLength(1)
      expect(t.utts[0]).toMatchObject({ text: `${NAME}, az a helyzet, hogy a természetes azt kellene kitalálnunk, hogy van.`, parts: 2, audioMs: 2000 })
      t.h.close()
    })
    it(`${NAME}: a pause longer than the merge time makes two deliveries`, async () => {
      const t = await session({ wakeWord: NAME, mergeMs: 100, texts: [`${NAME}, első kérdés`, 'második kérdés'] })
      t.speak(PAIRED, 1000); await tick(250)
      expect(t.utts).toHaveLength(1)
      t.speak(PAIRED, 1000); await tick(250)
      expect(t.utts.map(u => [u.text, u.via, u.parts])).toEqual([[`${NAME}, első kérdés`, 'name', 1], ['második kérdés', 'conversation', 1]])
      t.h.close()
    })
    it(`${NAME}: another speaker's stretch is never joined into the turn`, async () => {
      const t = await session({ wakeWord: NAME, allowed: [PAIRED, PAIRED2], mergeMs: 200, texts: [`${NAME}, figyelj`, `${NAME}, én is itt vagyok`, 'és még ez'] })
      t.speak(PAIRED, 1000); await tick(40)
      t.speak(PAIRED2, 1000); await tick(40)
      t.speak(PAIRED, 1000); await tick(500)
      expect(t.utts.map(u => [u.userId, u.text]).sort()).toEqual([[PAIRED, `${NAME}, figyelj és még ez`], [PAIRED2, `${NAME}, én is itt vagyok`]].sort())
      t.h.close()
    })
    it(`${NAME}: the name anywhere in the turn opens it; without it and without a conversation the whole turn drops`, async () => {
      const t = await session({ wakeWord: NAME, mergeMs: 200, texts: ['hát, izé', `${NAME}, mondd meg`, 'csak úgy', 'mondom'] })
      t.speak(PAIRED, 1000); await tick(40); t.speak(PAIRED, 1000); await tick(500)
      expect(t.utts.map(u => [u.text, u.via, u.parts])).toEqual([[`hát, izé ${NAME}, mondd meg`, 'name', 2]])
      t.h.close()
      const u = await session({ wakeWord: NAME, mergeMs: 200, texts: ['csak úgy', 'mondom'] })
      u.speak(PAIRED, 1000); await tick(40); u.speak(PAIRED, 1000); await tick(500)
      expect(u.utts).toEqual([])
      expect(u.logs).toContain(`voice: dropped reason=not-addressed user=${PAIRED} audio_ms=2000 len=15 parts=2`)
      u.h.close()
    })
  }
  it('speech that starts within the merge time holds the turn open however long it lasts', async () => {
    const t = await session({ mergeMs: 100, texts: ['Etelka, kezdem', 'és ez egy hosszú folytatás'] })
    t.speak(PAIRED, 1000); await tick(50)
    t.f.speakings[0]!.emit('start', PAIRED) // starts again 50 ms later, and talks for 300 ms
    await tick(300)
    const st = t.f.streams.get(PAIRED)!; for (const p of packets(1000)) st.write(p); st.end()
    await tick(400)
    expect(t.utts.map(u => u.parts)).toEqual([2])
    t.h.close()
  })
  it('the gap is measured by the clock, not by a timer that may run late', async () => {
    const t = await session({ mergeMs: 200, texts: ['Etelka, egy', 'kettő'] })
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-12-05T08:15:00Z'))
    t.speak(PAIRED, 1000); await tick(20)
    vi.setSystemTime(Date.now() + 5_000) // 5 s later by the clock; the merge timer has not run yet
    t.speak(PAIRED, 1000); await tick(500)
    expect(t.utts.map(u => u.parts)).toEqual([1, 1])
    t.h.close()
  })
  it('a turn is delivered only when every stretch is transcribed, even if STT is slower than the merge time', async () => {
    const t = await session({ mergeMs: 30, delayMs: 150, texts: ['Etelka, első', 'második'] })
    t.speak(PAIRED, 1000); await tick(10); t.speak(PAIRED, 1000)
    await tick(800)
    expect(t.utts.map(u => [u.text, u.parts])).toEqual([['Etelka, első második', 2]])
    t.h.close()
  })
  it('inside a turn a short stretch (a single word) is kept; outside one it is dropped as noise', async () => {
    const t = await session({ mergeMs: 200, texts: ['Etelka, mondd', 'meg'] })
    t.speak(PAIRED, 1000); await tick(40); t.speak(PAIRED, 300); await tick(500)
    expect(t.utts.map(u => [u.text, u.parts])).toEqual([['Etelka, mondd meg', 2]])
    t.speak(PAIRED, 300); await tick(100)
    expect(t.logs).toContain('voice: dropped reason=too-short user=' + PAIRED + ' audio_ms=300')
    t.h.close()
  })
  it('a stretch with no text (stt-empty) leaves the turn whole; merge 0 turns joining off', async () => {
    const t = await session({ mergeMs: 200, texts: ['Etelka, kezdem', '', 'és befejezem'] })
    t.speak(PAIRED, 1000); await tick(40); t.speak(PAIRED, 1000); await tick(40); t.speak(PAIRED, 1000); await tick(500)
    expect(t.utts.map(u => [u.text, u.parts])).toEqual([['Etelka, kezdem és befejezem', 2]])
    t.h.close()
    const z = await session({ mergeMs: 0, texts: ['Etelka, egy', 'kettő'] })
    z.speak(PAIRED, 1000); await tick(5); z.speak(PAIRED, 1000); await tick(300)
    expect(z.utts.map(u => u.parts)).toEqual([1, 1])
    z.h.close()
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
  // The conversation rules run with two names: nothing may depend on a built-in one.
  for (const NAME of ['Etelka', 'Nova']) {
    const T0 = new Date('2026-12-05T08:15:00Z')
    it(`${NAME}: the name opens a conversation; its sentences pass without the name, another speaker's do not`, async () => {
      const t = await session({ wakeWord: NAME, allowed: [PAIRED, PAIRED2],
        texts: [`${NAME}, kérdezhetek?`, 'mi a mai időjárás', 'és holnap', 'mi a mai időjárás'] })
      vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(T0)
      t.speak(PAIRED, 1000); await tick(120)
      expect(t.logs).toContain(`voice: conversation opened user=${PAIRED}`)
      // No reply is needed for the conversation to go on: an unfinished sentence can go unanswered.
      vi.setSystemTime(Date.now() + 60_000)
      t.speak(PAIRED, 1000); await tick(120)
      t.speak(PAIRED2, 1000); await tick(120)
      vi.setSystemTime(Date.now() + 100_000)
      t.speak(PAIRED, 1000); await tick(120)
      expect(t.utts.map(u => [u.userId, u.via])).toEqual([[PAIRED, 'name'], [PAIRED, 'conversation'], [PAIRED, 'conversation']])
      expect(t.logs).toContain(`voice: dropped reason=not-addressed user=${PAIRED2} audio_ms=1000 len=9 parts=1`)
      t.h.close()
    })
    it(`${NAME}: the conversation closes after the idle limit, and the name opens it again`, async () => {
      const t = await session({ wakeWord: NAME, idleMs: 30_000, texts: [`${NAME}, szia`, 'név nélkül', `${NAME}, újra`, 'megint név nélkül'] })
      vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(T0)
      t.speak(PAIRED, 1000); await tick(120)
      vi.setSystemTime(Date.now() + 31_000)
      t.speak(PAIRED, 1000); await tick(120)
      expect(t.logs).toContain(`voice: conversation closed reason=idle user=${PAIRED}`)
      t.speak(PAIRED, 1000); await tick(120)
      vi.setSystemTime(Date.now() + 29_000)
      t.speak(PAIRED, 1000); await tick(120)
      expect(t.utts.map(u => u.via)).toEqual(['name', 'name', 'conversation'])
      t.h.close()
    })
    it(`${NAME}: a reply keeps the conversation alive; a reply with end closes it`, async () => {
      const t = await session({ wakeWord: NAME, idleMs: 30_000, texts: [`${NAME}, szia`, 'kérdés', 'még egy', 'név nélkül'] })
      vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(T0)
      t.speak(PAIRED, 1000); await tick(120)
      vi.setSystemTime(Date.now() + 25_000); t.s.onReply(false); await t.s.speak('Válasz.')
      vi.setSystemTime(Date.now() + 25_000) // 50 s after the name, 25 s after the reply
      t.speak(PAIRED, 1000); await tick(120)
      t.speak(PAIRED, 1000); await tick(120)
      t.s.onReply(true); await t.s.speak('Viszlát.')
      expect(t.logs).toContain(`voice: conversation closed reason=end user=${PAIRED}`)
      t.speak(PAIRED, 1000); await tick(120)
      expect(t.utts.map(u => u.via)).toEqual(['name', 'conversation', 'conversation'])
      t.h.close()
    })
    it(`${NAME}: barge-in: the conversation's speaker talking over the reply ducks it; with text it is dropped and the sentence goes through`, async () => {
      const t = await session({ wakeWord: NAME, allowed: [PAIRED, PAIRED2], texts: [`${NAME}, szia`, 'várj, mást kérdezek', 'közbeszólok'] })
      t.speak(PAIRED, 1000); await tick(120)
      t.s.onReply(false); await t.s.speak('Egy hosszú válasz.')
      const player = t.f.players[0]!
      player.state.status = 'playing'
      // Another paired speaker, outside the conversation, cannot touch the reply.
      t.speak(PAIRED2, 1000); await tick(120)
      expect(t.logs.filter(l => l.includes('barge-in'))).toEqual([])
      // A blip under the barge-in length does not duck it either.
      t.speak(PAIRED, 200); await tick(40)
      expect(t.logs.filter(l => l.includes('barge-in'))).toEqual([])
      t.f.speakings[0]!.emit('start', PAIRED)
      const st = t.f.streams.get(PAIRED)!; for (const p of packets(900)) st.write(p) // under the probe length
      expect(t.logs).toContain(`voice: barge-in user=${PAIRED}, playback ducked`)
      expect([player.paused, player.stopped]).toEqual([0, 0]) // ducked while they speak: never paused, not dropped
      // A reply that arrives while the barge-in is undecided plays on, ducked.
      player.state.status = 'idle'; await t.s.speak('Közben jött válasz.')
      expect(player.played).toBe(2)
      player.state.status = 'playing'
      st.end(); await tick(150)
      expect([player.paused, player.stopped, player.unpaused]).toEqual([0, 1, 0])
      expect(t.logs).toContain(`voice: barge-in user=${PAIRED}, playback stopped reason=speech`)
      expect(t.utts.map(u => [u.userId, u.via])).toEqual([[PAIRED, 'name'], [PAIRED, 'conversation']])
      t.h.close()
    })
    it(`${NAME}: barge-in: a backchannel (under 600 ms) or speech with no text brings the reply back to full volume`, async () => {
      const t = await session({ wakeWord: NAME, texts: [`${NAME}, szia`, '', ''] })
      t.speak(PAIRED, 1000); await tick(120)
      t.s.onReply(false); await t.s.speak('Egy hosszú válasz.')
      const player = t.f.players[0]!
      player.state.status = 'playing'
      t.speak(PAIRED, 560); await tick(60) // "aha": long enough to be transcribed, short enough to be a backchannel
      expect(t.logs).toContain(`voice: barge-in user=${PAIRED}, playback restored reason=short`)
      t.speak(PAIRED, 900); await tick(150) // a cough the STT finds no words in
      expect(t.logs).toContain(`voice: barge-in user=${PAIRED}, playback restored reason=no-text`)
      expect([player.paused, player.unpaused, player.stopped]).toEqual([0, 0, 0])
      expect(t.utts).toHaveLength(1)
      t.h.close()
    })
    it(`${NAME}: traffic noise over a reply (the 2026-12-09 log: eight sounds, none with text) never pauses or stops it`, async () => {
      const t = await session({ wakeWord: NAME, texts: [`${NAME}, szia`, ...Array(8).fill('')] })
      t.speak(PAIRED, 1000); await tick(120)
      t.s.onReply(false); await t.s.speak('Egy húsz másodperces válasz.')
      const player = t.f.players[0]!
      player.state.status = 'playing'
      for (let i = 0; i < 8; i++) { t.speak(PAIRED, 800); await tick(120) }
      expect([player.paused, player.unpaused, player.stopped]).toEqual([0, 0, 0])
      expect(t.logs.filter(l => l.endsWith('playback ducked'))).toHaveLength(8)
      expect(t.logs.filter(l => l.endsWith('playback restored reason=no-text'))).toHaveLength(8)
      t.h.close()
    })
    it(`${NAME}: the duck reaches the reply's frames: down to 25% over one frame, back up after the barge-in`, async () => {
      const t = await session({ wakeWord: NAME, texts: [`${NAME}, szia`, ''], ttsByte: 0x10 })
      const FULL = 0x1010
      const samples = async (r: AsyncIterable<Buffer>) => {
        const b: Buffer[] = []; for await (const c of r) b.push(c)
        const all = Buffer.concat(b); return Array.from({ length: all.length / 2 }, (_, i) => all.readInt16LE(i * 2))
      }
      t.speak(PAIRED, 1000); await tick(120)
      t.s.onReply(false); await t.s.speak('Válasz.')
      const player = t.f.players[0]!
      player.state.status = 'playing'
      t.f.speakings[0]!.emit('start', PAIRED)
      const st = t.f.streams.get(PAIRED)!; for (const p of packets(900)) st.write(p)
      const ducked = await samples(player.resources[0] as AsyncIterable<Buffer>)
      const frame = mv.PCM_FRAME_BYTES / 2
      expect(ducked[0]).toBeLessThan(FULL); expect(ducked[0]).toBeGreaterThan(FULL * 0.9) // a ramp, not a step
      expect(ducked[frame - 1]).toBe(Math.round(FULL * 0.25))
      expect(new Set(ducked.slice(frame))).toEqual(new Set([Math.round(FULL * 0.25)]))
      st.end(); await tick(150)
      expect(t.logs).toContain(`voice: barge-in user=${PAIRED}, playback restored reason=no-text`)
      player.state.status = 'idle'; await t.s.speak('Még egy.')
      const back = await samples(player.resources[1] as AsyncIterable<Buffer>)
      expect(back[0]).toBeLessThan(FULL * 0.3) // back up over one frame, from where it was
      expect(new Set(back.slice(frame))).toEqual(new Set([FULL]))
      t.h.close()
    })
    it(`${NAME}: the duck level is the configured one, not the built-in 25%`, async () => {
      const t = await session({ wakeWord: NAME, bargeDuckPct: 40, texts: [`${NAME}, szia`, ''], ttsByte: 0x10 })
      const FULL = 0x1010
      t.speak(PAIRED, 1000); await tick(120)
      t.s.onReply(false); await t.s.speak('Válasz.')
      const player = t.f.players[0]!
      player.state.status = 'playing'
      t.f.speakings[0]!.emit('start', PAIRED)
      const st = t.f.streams.get(PAIRED)!; for (const p of packets(900)) st.write(p)
      const ducked = await pcmSamples(player.resources[0] as AsyncIterable<Buffer>)
      expect(new Set(ducked.slice(mv.PCM_FRAME_BYTES / 2))).toEqual(new Set([Math.round(FULL * 0.4)]))
      st.end(); await tick(150)
      t.h.close()
    })
    it(`${NAME}: barge-in: speech still undecided after 15 s brings the reply back to full volume, it does not stop it`, async () => {
      const t = await session({ wakeWord: NAME, texts: [`${NAME}, szia`, ''], ttsByte: 0x10 })
      const FULL = 0x1010
      t.speak(PAIRED, 1000); await tick(120)
      t.s.onReply(false); await t.s.speak('Egy hosszú válasz.')
      const player = t.f.players[0]!
      player.state.status = 'playing'
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      t.f.speakings[0]!.emit('start', PAIRED)
      const st = t.f.streams.get(PAIRED)!; for (const p of packets(900)) st.write(p) // under the probe length: no early decision
      await new Promise(r => setImmediate(r))
      expect(t.logs).toContain(`voice: barge-in user=${PAIRED}, playback ducked`)
      vi.advanceTimersByTime(14_000)
      expect(t.logs.filter(l => l.includes('reason=hold-limit'))).toEqual([])
      vi.advanceTimersByTime(1_000)
      expect(t.logs).toContain(`voice: barge-in user=${PAIRED}, playback restored reason=hold-limit`)
      expect([player.paused, player.stopped]).toEqual([0, 0])
      vi.useRealTimers()
      const back = await pcmSamples(player.resources[0] as AsyncIterable<Buffer>)
      expect(back[0]).toBe(FULL) // never ducked by a frame: the hold limit came before the player pulled one
      st.end(); await tick(150)
      t.h.close()
    })
    it(`${NAME}: after words stop a ducked reply, the next reply starts at full volume, not ramping up from the duck`, async () => {
      const t = await session({ wakeWord: NAME, texts: [`${NAME}, szia`, 'várj', 'várj, mást kérdezek'], ttsByte: 0x10 })
      const FULL = 0x1010
      t.speak(PAIRED, 1000); await tick(120)
      t.s.onReply(false); await t.s.speak('Válasz.')
      const player = t.f.players[0]!
      player.state.status = 'playing'
      t.f.speakings[0]!.emit('start', PAIRED)
      const st = t.f.streams.get(PAIRED)!; for (const p of packets(900)) st.write(p)
      const ducked = await pcmSamples(player.resources[0] as AsyncIterable<Buffer>) // the player pulled ducked frames
      expect(ducked.at(-1)).toBe(Math.round(FULL * 0.25))
      st.end(); await tick(150)
      expect(t.logs).toContain(`voice: barge-in user=${PAIRED}, playback stopped reason=speech`)
      player.state.status = 'idle'; t.s.onReply(false); await t.s.speak('Új válasz.')
      const next = await pcmSamples(player.resources[1] as AsyncIterable<Buffer>)
      expect(new Set(next)).toEqual(new Set([FULL]))
      t.h.close()
    })
    it(`${NAME}: barge-in: words in the first second stop the reply while the speaker goes on; the whole sentence still goes through`, async () => {
      const t = await session({ wakeWord: NAME, texts: [`${NAME}, szia`, 'várj, állj', 'várj, állj meg, mást kérdezek'] })
      t.speak(PAIRED, 1000); await tick(120)
      t.s.onReply(false); await t.s.speak('Egy hosszú válasz.')
      const player = t.f.players[0]!
      player.state.status = 'playing'
      t.f.speakings[0]!.emit('start', PAIRED)
      const st = t.f.streams.get(PAIRED)!; for (const p of packets(3000)) st.write(p)
      await tick(100)
      expect(player.stopped).toBe(1) // stopped while they still speak
      expect(t.logs).toContain(`voice: barge-in user=${PAIRED}, playback stopped reason=speech-early`)
      st.end(); await tick(150)
      expect(player.stopped).toBe(1)
      expect(t.utts.map(u => u.text)).toEqual([`${NAME}, szia`, 'várj, állj meg, mást kérdezek'])
      t.h.close()
    })
    it(`${NAME}: barge-in: a probe with no words changes nothing; the stretch decides at its end`, async () => {
      const t = await session({ wakeWord: NAME, texts: [`${NAME}, szia`, '', ''] })
      t.speak(PAIRED, 1000); await tick(120)
      t.s.onReply(false); await t.s.speak('Egy hosszú válasz.')
      const player = t.f.players[0]!
      player.state.status = 'playing'
      t.speak(PAIRED, 2000); await tick(200)
      expect(player.stopped).toBe(0)
      expect(t.logs).toContain(`voice: barge-in user=${PAIRED}, playback restored reason=no-text`)
      expect(t.logs.filter(l => l.includes('stt-empty'))).toHaveLength(1) // the probe is not a dropped sentence
      t.h.close()
    })
    it(`${NAME}: barge-in switched off: speech over the reply changes nothing`, async () => {
      const t = await session({ wakeWord: NAME, bargeIn: false, texts: [`${NAME}, szia`, 'várj'] })
      t.speak(PAIRED, 1000); await tick(120)
      t.s.onReply(false); await t.s.speak('Válasz.')
      const player = t.f.players[0]!
      player.state.status = 'playing'
      t.speak(PAIRED, 1000); await tick(150)
      expect(t.logs.filter(l => l.includes('barge-in'))).toEqual([])
      expect(player.stopped).toBe(0)
      t.h.close()
    })
    it(`${NAME}: no barge-in while nothing plays, and none without an open conversation`, async () => {
      const t = await session({ wakeWord: NAME, texts: ['név nélkül', `${NAME}, szia`, 'még'] })
      const player = t.f.players[0]!
      player.state.status = 'playing'
      t.speak(PAIRED, 1000); await tick(120) // no conversation yet
      expect(t.logs.filter(l => l.includes('barge-in'))).toEqual([])
      player.state.status = 'idle'
      t.speak(PAIRED, 1000); await tick(120) // opens it
      t.speak(PAIRED, 1000); await tick(120) // nothing playing
      expect(t.logs.filter(l => l.includes('barge-in'))).toEqual([])
      t.h.close()
    })
  }
  it('the conversation tracker: open, touch, close, idle limit (touch never reopens a closed one)', () => {
    const c = new mv.Conversations(30_000)
    expect(c.isOpen(PAIRED, 0)).toBe(false)
    c.touch(PAIRED, 0); expect(c.isOpen(PAIRED, 0)).toBe(false)
    c.open(PAIRED, 1_000)
    expect(c.isOpen(PAIRED, 31_000)).toBe(true)
    expect(c.isOpen(PAIRED2, 2_000)).toBe(false)
    c.touch(PAIRED, 20_000)
    expect(c.isOpen(PAIRED, 50_000)).toBe(true)
    expect(c.state(PAIRED, 50_001)).toBe('expired')
    expect(c.state(PAIRED, 50_001)).toBe('none')
    c.touch(PAIRED, 50_002); expect(c.isOpen(PAIRED, 50_002)).toBe(false)
    c.open(PAIRED, 60_000); expect(c.close(PAIRED)).toBe(true); expect(c.isOpen(PAIRED, 60_000)).toBe(false)
  })
  it('the sentence-end silence is the configured one (default 800 ms)', async () => {
    const f = fakeVoiceLib()
    const durations: unknown[] = []
    const lib = { ...f.lib, joinVoiceChannel: (o: Record<string, unknown>) => {
      const c = f.lib.joinVoiceChannel(o) as { receiver: { subscribe: (u: string, o2: { end: { duration: number } }) => unknown } }
      const sub = c.receiver.subscribe.bind(c.receiver)
      c.receiver.subscribe = (u, o2) => { durations.push(o2.end.duration); return sub(u, o2) }
      return c
    } }
    const base = { socketPath: '/nonexistent', isAllowed: () => true, onUtterance: () => {}, log: () => {}, wakeWord: 'Nova' }
    new mv.VoiceSession(lib, base, GUILD, VC, {}); f.speakings[0]!.emit('start', PAIRED)
    new mv.VoiceSession(lib, { ...base, silenceMs: 2_000 }, GUILD, VC, {}); f.speakings[1]!.emit('start', PAIRED)
    expect(durations).toEqual([800, 2_000])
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

async function controller(o: { texts?: string[]; channels?: string[]; groups?: string[]; members?: Record<string, Array<{ id: string; bot?: boolean }>>; owner?: string | null; guildOf?: Record<string, string>; ttsByte?: number; cfg?: Record<string, unknown> } = {}) {
  const h = await fakeHelper({ texts: o.texts, ttsByte: o.ttsByte })
  const f = fakeVoiceLib()
  const members = o.members ?? { [VC]: [] }
  const client = fakeClient(members, o.guildOf)
  const delivered: unknown[] = []
  const logs: string[] = []
  const groups = Object.fromEntries((o.groups ?? [VC]).map(id => [id, { allowFrom: [] }]))
  const cfg = { enabled: true, channels: o.channels ?? [VC], wakeWord: 'Etelka', ttsVoice: 'x', voiceDir: '/v', daemonScript: '/d', endSilenceMs: 2000, conversationIdleMs: 120_000, mergeMs: 30, ...o.cfg }
  const ctl = new mv.VoiceController(f.lib, cfg, client, { ready: true, socketPath: h.path }, {
    access: () => ({ allowFrom: [PAIRED, PAIRED2], groups }),
    ownerId: () => (o.owner === undefined ? PAIRED : o.owner),
    deliver: (u: unknown) => delivered.push(u),
    log: (m: string) => logs.push(m),
  })
  return { h, f, client, ctl, delivered, logs, members }
}

describe('VoiceController', () => {
  it('the barge-in settings reach the live session: DISCORD_VOICE_BARGE_IN=0 turns it off, a duck level other than 25 is used', async () => {
    const overReply = async (cfg: Record<string, unknown>) => {
      const t = await controller({ cfg, texts: ['Etelka, szia', ''], ttsByte: 0x10 })
      t.client.move(PAIRED, null, VC); await tick(80)
      const st0 = () => { t.f.speakings[0]!.emit('start', PAIRED); return t.f.streams.get(PAIRED)! }
      let st = st0(); for (const p of packets(1000)) st.write(p); st.end(); await tick(120)
      expect(t.delivered).toHaveLength(1)
      await t.ctl.speak(VC, 'Válasz.')
      const player = t.f.players[0]!
      player.state.status = 'playing'
      st = st0(); for (const p of packets(900)) st.write(p)
      await tick(20)
      return { t, st, player }
    }
    const off = await overReply({ bargeIn: false })
    expect(off.t.logs.filter(l => l.includes('barge-in'))).toEqual([])
    off.st.end(); await tick(150); off.t.h.close()
    const duck = await overReply({ bargeDuckPct: 40 })
    expect(duck.t.logs).toContain(`voice: barge-in user=${PAIRED}, playback ducked`)
    const reply = await pcmSamples(duck.player.resources[1] as AsyncIterable<Buffer>)
    expect(new Set(reply.slice(mv.PCM_FRAME_BYTES / 2))).toEqual(new Set([Math.round(0x1010 * 0.4)]))
    duck.st.end(); await tick(150); duck.t.h.close()
  })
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
  it('the reply path: speak() keeps the conversation, speak(..., true) ends it for the speaker who was answered', async () => {
    const t = await controller({ texts: ['Etelka, szia', 'név nélkül', 'név nélkül', 'köszi', 'név nélkül'], members: { [VC]: [{ id: PAIRED }, { id: PAIRED2 }] } })
    t.ctl.reconcile(); await tick(80)
    const say = async (uid: string) => {
      t.f.speakings[0]!.emit('start', uid)
      const st = t.f.streams.get(uid)!; for (const p of packets(1000)) st.write(p); st.end(); await tick(120)
    }
    await say(PAIRED)
    await t.ctl.speak(VC, 'Mondd.')
    await say(PAIRED2)
    await say(PAIRED)
    await say(PAIRED)
    await t.ctl.speak(VC, 'Szia.', true)
    await say(PAIRED)
    expect(t.delivered.map(u => [(u as { userId: string }).userId, (u as { via: string }).via]))
      .toEqual([[PAIRED, 'name'], [PAIRED, 'conversation'], [PAIRED, 'conversation']])
    expect(t.logs).toContain(`voice: conversation closed reason=end user=${PAIRED}`)
    expect(t.ctl.status()).toContain('sentence end: 2000 ms of silence')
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
      expect(S).toContain("...(VOICE.enabled ? [voiceInstructions(VOICE), ''] : [])")
      expect(S).toContain('...(VOICE.enabled ? { end_voice_conversation: VOICE_REPLY_END_PARAM } : {})')
      expect(S).toContain('voiceCtl?.speak(chat_id, text, args.end_voice_conversation === true)')
      expect(S.match(/GuildVoiceStates/g)).toHaveLength(1)
    })
    it(`${v}: a transcript is delivered marked discord_voice="1", with no message_id`, () => {
      const deliver = S.slice(S.indexOf('function deliverVoice('), S.indexOf('function deliverVoice(') + 900)
      expect(deliver).toContain("discord_voice: '1'")
      expect(deliver).toContain("...(u.via === 'conversation' ? { voice_conversation: '1' } : {})")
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

describe('the voice libraries\' lockfile (scripts/voice/discord-js)', () => {
  const D = join(__dirname, '..', '..', 'scripts', 'voice', 'discord-js')
  const pkg = JSON.parse(readFileSync(join(D, 'package.json'), 'utf-8'))
  const lock = JSON.parse(readFileSync(join(D, 'package-lock.json'), 'utf-8'))
  it('the only opusscript in the lock is the pinned one, so prism-media under @discordjs/voice encodes with it', () => {
    const copies = Object.entries(lock.packages as Record<string, { version: string }>).filter(([k]) => k.endsWith('node_modules/opusscript'))
    expect(copies).toEqual([['node_modules/opusscript', expect.objectContaining({ version: pkg.dependencies.opusscript })]])
    expect(pkg.overrides).toEqual({ opusscript: '$opusscript' })
  })
  it('install-voice.sh checks the copy prism-media loads against the pin', () => {
    const s = readFileSync(join(__dirname, '..', '..', 'scripts', 'install-voice.sh'), 'utf-8')
    expect(s).toContain("require.resolve('opusscript/package.json', { paths: [prism] })")
    expect(s).toContain("want = require('./package.json').dependencies.opusscript")
  })
})
