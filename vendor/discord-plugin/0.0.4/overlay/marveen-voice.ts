// DISCORDVOICE1204: Discord voice channels for the Marveen plugin. Loaded by server.ts only when
// DISCORD_VOICE is on; with it off, nothing in this file runs and no voice dependency is touched.
//
// Paired speakers in an opted-in voice channel are received per user, closed on silence, and
// transcribed by a local helper (scripts/voice/voice-daemon.py, faster-whisper + Piper, over a
// unix socket). A transcript that names the bot (the wake word) reaches the session like a
// Discord message, marked discord_voice="1"; the session's reply to that channel is written to
// the channel's chat and spoken. Audio is never written to disk.
//
// The voice library (@discordjs/voice, with DAVE end-to-end encryption) is not a dependency of
// the plugin: install-voice.sh puts it under <voice dir>/js, and it is loaded from there at run
// time. Opus is decoded in the helper (native libopus): measured 2026-12-04, the opusscript WASM
// decoder aborted on packets around a DAVE key change and its shared heap stayed broken for
// every speaker.
import net from 'node:net'
import { appendFileSync, chmodSync, renameSync, statSync } from 'node:fs'
import { spawn, type ChildProcess } from 'node:child_process'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { Readable } from 'node:stream'

export type VoiceSettings = { enabled: boolean; channels: string[]; wakeWord: string; ttsVoice: string; voiceDir: string; daemonScript: string
  endSilenceMs?: number; conversationIdleMs?: number; mergeMs?: number; joinNotice?: string; bargeIn?: boolean; bargeDuckPct?: number }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type VoiceLib = any

export interface Utterance {
  guildId: string
  channelId: string
  userId: string
  text: string
  audioMs: number
  sttMs: number
  /** How it got through: the speaker said the name, or went on in a conversation the name opened. */
  via: 'name' | 'conversation'
  /** How many stretches of speech were joined into this one turn. */
  parts: number
}

export const VOICE = {
  frameMs: 20,
  // Two steps (the pattern of Pipecat and LiveKit): a short silence ends a STRETCH, which goes to STT
  // at once; the TURN ends only after silenceMs + mergeMs with no more speech (3 s by default).
  // Measured 2026-12-05: a single 900 ms threshold split thinking pauses into two turns.
  silenceMs: 800,
  mergeMs: 2_200,
  conversationIdleMs: 120_000,
  // A barge-in needs this much speech, so a click or a cough does not duck the reply.
  bargeInMs: 300,
  // Speech over the reply this long is transcribed once while it goes on, so words stop the reply
  // without waiting for the speaker to finish. Measured 2026-12-09: a real interruption stopped the
  // reply 13 s after it began, at the end of the stretch.
  bargeProbeMs: 1_000,
  // Speech that ducked the reply and stayed under this is a backchannel ("aha"): full volume again at once.
  backchannelMs: 600,
  // A ducked reply goes back to full volume if nothing decided within this.
  bargeHoldMs: 15_000,
  // The reply's volume while a barge-in waits for its transcript, in percent.
  bargeDuckPct: 25,
  minSpeechMs: 500,
  // Inside a turn a stretch this short is still a word.
  minStretchInTurnMs: 200,
  // One STT request covers at most this much audio; longer speech is cut into chunks of one turn.
  maxUtteranceMs: 15_000,
  // A turn is delivered once this much audio has been collected, even if the speaker goes on.
  maxTurnMs: 120_000,
  staleMs: 15_000,
  maxQueue: 4,
  leaveGraceMs: 30_000,
  daemonReadyMs: 120_000,
  daemonCallMs: 60_000,
  logMaxBytes: 1_000_000,
} as const

/** The join notice: the configured text with {name} put in, or the built-in default. */
export const JOIN_NOTICE = (wake: string, custom = '') =>
  custom ? custom.replaceAll('{name}', wake) : wake
    ? `Beléptem. A párosított felhasználók beszédét leírom, és ha a nevemet mondják (${wake}), válaszolok. Hangot nem tárolok.`
    : 'Beléptem. A párosított felhasználók beszédét leírom, és válaszolok. Hangot nem tárolok.'

// ---------------------------------------------------------------- pure helpers

const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()

function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)])
  for (let j = 1; j <= b.length; j++) d[0][j] = j
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
  return d[a.length][b.length]
}

/** True if the transcript names the bot. Case and accent folded, suffixed forms match, and the
 *  misspellings whisper produced live ("TeTelka", "Tetelka", "Tálka", "Hetelka" for "Etelka")
 *  are within the allowed distance. An empty wake word means the gate is off: everything passes. */
export function mentionsWakeWord(text: string, wakeWord: string): boolean {
  const w = fold(wakeWord.trim())
  if (!w) return true
  const maxDist = w.length >= 6 ? 2 : w.length >= 4 ? 1 : 0
  for (const tok of fold(text).split(/[^\p{L}]+/u)) {
    if (tok.length < w.length - 1) continue
    if (tok.includes(w)) return true
    // Prefixes, so a suffixed form still matches the bare name.
    for (let len = w.length - 1; len <= w.length + 1 && len <= tok.length; len++)
      if (editDistance(tok.slice(0, len), w) <= maxDist) return true
  }
  return false
}

/** Opus packets -> one buffer, each packet prefixed with its 2-byte big-endian length. */
export function frameOpusPackets(packets: readonly Buffer[]): Buffer {
  const parts: Buffer[] = []
  for (const p of packets) parts.push(Buffer.from([p.length >> 8, p.length & 255]), p)
  return Buffer.concat(parts)
}

/** mono s16le at `rate` -> 48 kHz stereo s16le (linear interpolation), what the player takes raw. */
export function upmixTo48kStereo(pcm: Buffer, rate: number): Buffer {
  const n = Math.floor(pcm.length / 2)
  if (n === 0 || !(rate > 0)) return Buffer.alloc(0)
  const outFrames = Math.floor(n * 48000 / rate)
  const out = Buffer.alloc(outFrames * 4)
  for (let j = 0; j < outFrames; j++) {
    const x = j * rate / 48000
    const i = Math.floor(x)
    const a = pcm.readInt16LE(Math.min(i, n - 1) * 2)
    const b = pcm.readInt16LE(Math.min(i + 1, n - 1) * 2)
    const v = Math.round(a + (b - a) * (x - i))
    out.writeInt16LE(v, j * 4); out.writeInt16LE(v, j * 4 + 2)
  }
  return out
}

/** One 20 ms frame of 48 kHz stereo s16le. */
export const PCM_FRAME_BYTES = 3840

/** A copy of 48 kHz stereo s16le with the gain going linearly from `from` to `to` over it: a step in
 *  volume spread over a frame is not heard as a click. */
export function applyGain(pcm: Buffer, from: number, to: number): Buffer {
  const out = Buffer.alloc(pcm.length - (pcm.length % 4))
  const frames = out.length / 4
  for (let j = 0; j < frames; j++) {
    const g = from + (to - from) * ((j + 1) / frames)
    for (let c = 0; c < 4; c += 2) {
      const v = Math.round(pcm.readInt16LE(j * 4 + c) * g)
      out.writeInt16LE(Math.max(-32768, Math.min(32767, v)), j * 4 + c)
    }
  }
  return out
}

/** Which configured voice channel the bot should be in: the first one (in config order) that is
 *  opted in and has a paired member present. One per guild is all Discord allows, so a guild that
 *  is already served is skipped. null: none. */
export function autoJoinTarget(
  configured: readonly string[],
  optedIn: ReadonlySet<string>,
  pairedPresent: (channelId: string) => boolean,
  guildOf: (channelId: string) => string | null,
  busyGuilds: ReadonlySet<string>,
): string | null {
  for (const id of configured) {
    if (!optedIn.has(id) || !pairedPresent(id)) continue
    const g = guildOf(id)
    if (g === null || busyGuilds.has(g)) continue
    return id
  }
  return null
}

/** A log sink that also appends to a 0600 file, rotated to <path>.1 at maxBytes. Callers never pass
 *  a transcript: what was said is not logged, only who, how long and why it was dropped. A failing
 *  write never throws into the voice path. */
export function voiceFileLog(path: string, echo: (m: string) => void, maxBytes: number = VOICE.logMaxBytes): (m: string) => void {
  let modeChecked = false
  return (m: string) => {
    echo(m)
    const line = `${new Date().toISOString()} ${m.replace(/[\r\n]+/g, ' ')}\n`
    try {
      let size = 0
      try { size = statSync(path).size } catch {}
      if (size > 0 && size + Buffer.byteLength(line) > maxBytes) { renameSync(path, `${path}.1`); modeChecked = false }
      appendFileSync(path, line, { mode: 0o600 })
      if (!modeChecked) { chmodSync(path, 0o600); modeChecked = true }
    } catch {}
  }
}

/** Open conversations, per speaker. Saying the name opens one; it stays open while either side
 *  speaks, closes when the session ends it (the reply's end_voice_conversation) or after idleMs with
 *  nothing said. Which words end a conversation is the session's call, in any language: no word
 *  list here. */
export class Conversations {
  private readonly last = new Map<string, number>()
  constructor(private readonly idleMs: number = VOICE.conversationIdleMs) {}
  open(userId: string, now: number): void { this.last.set(userId, now) }
  /** Activity in an open conversation; a closed one stays closed. */
  touch(userId: string, now: number): void { if (this.state(userId, now) === 'open') this.last.set(userId, Math.max(now, this.last.get(userId)!)) }
  close(userId: string): boolean { return this.last.delete(userId) }
  isOpen(userId: string, at: number): boolean { return this.state(userId, at) === 'open' }
  /** 'expired' once, when the idle limit is found passed; the conversation is closed from then on. */
  state(userId: string, at: number): 'open' | 'expired' | 'none' {
    const t = this.last.get(userId)
    if (t === undefined) return 'none'
    if (at - t > this.idleMs) { this.last.delete(userId); return 'expired' }
    return 'open'
  }
}

// ---------------------------------------------------------------- helper (daemon) client

interface DaemonReply { ok: boolean; error?: string; [k: string]: unknown }

export function daemonCall(socketPath: string, header: Record<string, unknown>, payload?: Buffer,
  timeoutMs: number = VOICE.daemonCallMs): Promise<{ reply: DaemonReply; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath)
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    const timer = setTimeout(() => done(new Error('voice helper timeout')), timeoutMs)
    function done(err: Error | null, v?: { reply: DaemonReply; body: Buffer }) {
      if (settled) return
      settled = true
      clearTimeout(timer); sock.destroy()
      if (err) reject(err); else resolve(v!)
    }
    sock.on('error', (e) => done(e))
    sock.on('close', () => done(new Error('voice helper closed the connection')))
    sock.on('data', (c: Buffer) => {
      chunks.push(c); size += c.length
      const all = Buffer.concat(chunks, size)
      const nl = all.indexOf(10)
      if (nl < 0) return
      let reply: DaemonReply
      try { reply = JSON.parse(all.subarray(0, nl).toString('utf8')) } catch (e) { return done(e as Error) }
      const len = typeof reply.len === 'number' ? reply.len : 0
      if (all.length - nl - 1 < len) return
      done(null, { reply, body: all.subarray(nl + 1, nl + 1 + len) })
    })
    sock.on('connect', () => {
      const h = payload ? { ...header, len: payload.length } : header
      sock.write(Buffer.concat([Buffer.from(JSON.stringify(h) + '\n'), payload ?? Buffer.alloc(0)]))
    })
  })
}

// ---------------------------------------------------------------- one voice connection

export interface SessionOptions {
  socketPath: string
  isAllowed(userId: string): boolean
  onUtterance(u: Utterance): void
  log(msg: string): void
  wakeWord: string
  silenceMs?: number
  conversationIdleMs?: number
  minSpeechMs?: number
  maxUtteranceMs?: number
  staleMs?: number
  mergeMs?: number
  /** false: speech over the reply changes nothing. */
  bargeIn?: boolean
  bargeDuckPct?: number
}

// ---------------------------------------------------------------- where a turn ends

/** What a speaker said in one go, ready for the wake word gate. */
export interface FinishedTurn { userId: string; parts: string[]; audioMs: number; sttMs: number; firstEnd: number }

/** A stretch handed to STT; its transcript goes back to the detector with it. */
export interface TurnPart { readonly userId: string }

/** Decides where a speaker's turn ends. The session reports speech events and transcripts; the
 *  detector calls onTurn once per turn. This is the seam for a different end-of-turn detector (a
 *  semantic or model-based one): swap the class, keep these calls. */
export interface TurnDetector {
  speechStarted(userId: string, now: number): void
  /** A stretch to transcribe ended; goingOn: cut at the chunk cap while the speaker goes on. */
  stretchEnded(userId: string, audioMs: number, now: number, goingOn: boolean): TurnPart
  /** Speech ended with nothing to transcribe (under the minimum length). */
  speechStopped(userId: string, now: number): void
  /** The speaker has a turn that may still take speech. */
  hasOpenTurn(userId: string): boolean
  /** The transcript of a stretch: '' when it was empty or dropped. */
  transcribed(part: TurnPart, text: string, sttMs: number): void
  clear(): void
}

interface Turn extends TurnPart {
  parts: string[]
  audioMs: number
  sttMs: number
  firstEnd: number
  lastEnd: number
  pending: number // stretches not yet transcribed (or dropped)
  open: boolean // may still take a stretch
  timer: ReturnType<typeof setTimeout> | null
}

/** The pause rule: stretches with pauses under mergeMs between them are one turn. Each stretch is
 *  transcribed as it ends; the turn is finished when no speech came within mergeMs of the last one
 *  (by the clock, not only by the timer) and every stretch is transcribed, or at maxTurnMs of audio. */
export class PauseMergeTurns implements TurnDetector {
  private readonly turns = new Map<string, Turn>() // userId -> the turn still taking stretches
  constructor(private readonly mergeMs: number, private readonly isSpeaking: (userId: string) => boolean,
    private readonly onTurn: (t: FinishedTurn) => void, private readonly maxTurnMs: number = VOICE.maxTurnMs) {}

  speechStarted(userId: string, now: number): void {
    const t = this.turns.get(userId)
    if (!t) return
    if (t.timer) { clearTimeout(t.timer); t.timer = null }
    if (now - t.lastEnd > this.mergeMs) this.close(t)
  }

  stretchEnded(userId: string, audioMs: number, now: number, goingOn: boolean): TurnPart {
    let t = this.turns.get(userId)
    if (!t) {
      t = { userId, parts: [], audioMs: 0, sttMs: 0, firstEnd: now, lastEnd: now, pending: 0, open: true, timer: null }
      this.turns.set(userId, t)
    }
    t.audioMs += audioMs
    t.lastEnd = now
    t.pending++
    if (t.audioMs >= this.maxTurnMs) this.close(t)
    else if (!goingOn) this.arm(t, now)
    return t
  }

  speechStopped(userId: string, now: number): void {
    const t = this.turns.get(userId)
    if (t) this.arm(t, now)
  }

  hasOpenTurn(userId: string): boolean { return this.turns.get(userId)?.open === true }

  transcribed(part: TurnPart, text: string, sttMs: number): void {
    const t = part as Turn
    t.pending--
    if (text) t.parts.push(text)
    t.sttMs += sttMs
    this.finish(t)
  }

  clear(): void {
    for (const t of this.turns.values()) if (t.timer) clearTimeout(t.timer)
    this.turns.clear()
  }

  private arm(t: Turn, now: number): void {
    if (!t.open || this.isSpeaking(t.userId)) return
    if (t.timer) clearTimeout(t.timer)
    t.timer = setTimeout(() => { t.timer = null; this.close(t) }, Math.max(0, t.lastEnd + this.mergeMs - now))
  }

  private close(t: Turn): void {
    if (!t.open) return
    t.open = false
    if (t.timer) { clearTimeout(t.timer); t.timer = null }
    if (this.turns.get(t.userId) === t) this.turns.delete(t.userId)
    this.finish(t)
  }

  private finish(t: Turn): void {
    if (t.open || t.pending > 0) return
    t.pending = -1 // finished: never again
    if (t.parts.length) this.onTurn({ userId: t.userId, parts: t.parts, audioMs: t.audioMs, sttMs: t.sttMs, firstEnd: t.firstEnd })
  }
}

// probe: a copy of the speech so far, transcribed only to decide a barge-in; it has no part in a turn.
interface SttJob { userId: string; framed: Buffer; audioMs: number; tClosed: number; part?: TurnPart; barge?: boolean; probe?: boolean }

export class VoiceSession {
  readonly connection: any // eslint-disable-line @typescript-eslint/no-explicit-any
  private readonly player: any // eslint-disable-line @typescript-eslint/no-explicit-any
  private readonly listening = new Set<string>()
  private readonly playQueue: Buffer[] = []
  private readonly sttQueue: SttJob[] = []
  private readonly turns: TurnDetector
  private sttBusy = false
  private destroyed = false
  private lastAddressed: string | null = null
  private readonly conversations: Conversations
  private replyPlaying: string | null = null // the speaker the reply now playing answers
  private barge: { userId: string; awaiting: boolean; timer: ReturnType<typeof setTimeout> } | null = null
  // The reply's volume: frames are scaled as the player pulls them, so a change is heard within the
  // player's read-ahead, and a step is spread over one frame.
  private gain = 1
  private gainTarget = 1

  constructor(private voice: VoiceLib, private opts: SessionOptions, readonly guildId: string,
    readonly channelId: string, adapterCreator: unknown) {
    const v = voice
    this.conversations = new Conversations(opts.conversationIdleMs ?? VOICE.conversationIdleMs)
    this.turns = new PauseMergeTurns(opts.mergeMs ?? VOICE.mergeMs, (u) => this.listening.has(u), (t) => this.gateTurn(t))
    this.connection =v.joinVoiceChannel({ guildId, channelId, adapterCreator, selfDeaf: false, selfMute: false, debug: true })
    // Debug output carries raw voice-gateway payloads (the session secret_key, the token): only the
    // DAVE status lines may pass, and never one that mentions a key.
    this.connection.on('debug', (m: string) => {
      if (/^\[NW\] \[DAVE\]/.test(m) && !/key|token|secret/i.test(m) && !/Failed to decrypt/.test(m)) opts.log(`voice: ${m.slice(0, 160)}`)
    })
    this.connection.on('error', (e: Error) => opts.log(`voice: connection error ${e.message}`))
    this.connection.on('stateChange', (a: { status: string }, b: { status: string }) => {
      if (a.status !== b.status) opts.log(`voice: connection ${a.status} -> ${b.status}`)
      if (b.status === v.VoiceConnectionStatus.Destroyed) this.destroyed = true
    })
    this.player = v.createAudioPlayer({ behaviors: { noSubscriber: v.NoSubscriberBehavior.Play } })
    this.player.on('error', (e: Error) => opts.log(`voice: player error ${e.message}`))
    this.player.on('stateChange', (_a: unknown, b: { status: string }) => {
      if (b.status !== v.AudioPlayerStatus.Idle) return
      // The reply finished playing: the idle limit of the conversation counts from here.
      if (this.replyPlaying && this.playQueue.length === 0) { this.conversations.touch(this.replyPlaying, Date.now()); this.replyPlaying = null }
      this.playNext()
    })
    this.connection.subscribe(this.player)
    this.connection.receiver.speaking.on('start', (userId: string) => this.onSpeakingStart(userId))
  }

  get alive(): boolean { return !this.destroyed }

  async ready(timeoutMs = 20_000): Promise<void> {
    await this.voice.entersState(this.connection, this.voice.VoiceConnectionStatus.Ready, timeoutMs)
  }

  daveProtocol(): number | null {
    return this.connection.state?.networking?.state?.dave?.protocolVersion ?? null
  }

  private onSpeakingStart(userId: string): void {
    // Unpaired speakers are never subscribed: their audio is not received, decoded or transcribed.
    if (this.destroyed || this.listening.has(userId) || !this.opts.isAllowed(userId)) return
    this.listening.add(userId)
    this.turns.speechStarted(userId, Date.now())
    const v = this.voice
    const stream = this.connection.receiver.subscribe(userId, {
      end: { behavior: v.EndBehaviorType.AfterSilence, duration: this.opts.silenceMs ?? VOICE.silenceMs },
    })
    let packets: Buffer[] = []
    const maxPackets = (this.opts.maxUtteranceMs ?? VOICE.maxUtteranceMs) / VOICE.frameMs
    const bargeInPackets = VOICE.bargeInMs / VOICE.frameMs
    const bargeProbePackets = VOICE.bargeProbeMs / VOICE.frameMs
    stream.on('data', (packet: Buffer) => {
      if (packet.length > 0 && packet.length < 65536) packets.push(Buffer.from(packet))
      if (packets.length === bargeInPackets) this.bargeIn(userId)
      if (packets.length === bargeProbePackets && this.barge?.userId === userId && !this.barge.awaiting) {
        this.sttQueue.push({ userId, framed: frameOpusPackets(packets), audioMs: VOICE.bargeProbeMs, tClosed: Date.now(), probe: true })
        void this.pumpStt()
      }
      // Long speech: the chunk goes to STT now, and the speech goes on in the same turn.
      if (packets.length >= maxPackets) { this.endStretch(userId, packets, true); packets = [] }
    })
    let finished = false
    const finish = () => {
      if (finished) return
      finished = true
      this.listening.delete(userId)
      this.endStretch(userId, packets, false)
    }
    stream.once('end', finish)
    stream.once('error', (e: Error) => { this.opts.log(`voice: receive error ${e.message}`); finish() })
  }

  /** A stretch of speech ended (silence, or the chunk cap with goingOn): the turn detector learns of
   *  it, and it goes to STT. */
  private endStretch(userId: string, packets: Buffer[], goingOn: boolean): void {
    const audioMs = packets.length * VOICE.frameMs
    const now = Date.now()
    // The speech that ducked the reply: under backchannelMs it was an "aha", full volume again;
    // longer, its transcript decides (no text: full volume again; text: a real interruption).
    let barge = false
    if (this.barge?.userId === userId && !this.barge.awaiting) {
      if (!goingOn && audioMs < VOICE.backchannelMs) this.endBarge('resume', 'short')
      else { this.barge.awaiting = true; barge = true }
    }
    // Inside a turn a short stretch is a word, not noise: it is kept.
    const min = this.turns.hasOpenTurn(userId) ? VOICE.minStretchInTurnMs : (this.opts.minSpeechMs ?? VOICE.minSpeechMs)
    if (audioMs < min) {
      this.drop('too-short', userId, audioMs)
      this.turns.speechStopped(userId, now)
      if (barge) this.endBarge('resume', 'short')
      return
    }
    const part = this.turns.stretchEnded(userId, audioMs, now, goingOn)
    this.sttQueue.push({ userId, framed: frameOpusPackets(packets), audioMs, tClosed: now, part, barge })
    if (this.sttQueue.length > VOICE.maxQueue) {
      const dropped = this.sttQueue.shift()!
      this.drop('queue-full', dropped.userId, dropped.audioMs)
      if (dropped.part) this.turns.transcribed(dropped.part, '', 0)
    }
    void this.pumpStt()
  }

  /** A finished turn: through the wake word gate, then one delivery. */
  private gateTurn(t: FinishedTurn): void {
    if (this.destroyed) return
    const text = t.parts.join(' ')
    // Not addressed to the bot: dropped here; the text is neither logged nor passed on.
    const named = mentionsWakeWord(text, this.opts.wakeWord)
    const conv = named ? 'none' : this.conversations.state(t.userId, t.firstEnd)
    if (conv === 'expired') this.opts.log(`voice: conversation closed reason=idle user=${t.userId}`)
    if (!named && conv !== 'open') return this.drop('not-addressed', t.userId, t.audioMs, `len=${text.length} parts=${t.parts.length}`)
    const now = Date.now()
    if (named) {
      if (this.opts.wakeWord && !this.conversations.isOpen(t.userId, now)) this.opts.log(`voice: conversation opened user=${t.userId}`)
      this.conversations.open(t.userId, now)
    } else this.conversations.touch(t.userId, now)
    this.lastAddressed = t.userId
    const via = named ? 'name' : 'conversation'
    this.opts.log(`voice: delivered user=${t.userId} audio_ms=${t.audioMs} len=${text.length} stt_ms=${t.sttMs} parts=${t.parts.length} via=${via}`)
    this.opts.onUtterance({ guildId: this.guildId, channelId: this.channelId, userId: t.userId, text,
      audioMs: t.audioMs, sttMs: t.sttMs, via, parts: t.parts.length })
  }

  // One STT request in flight per connection; an utterance that waited longer than staleMs is
  // dropped rather than answered late. Measured 2026-12-04: without this, two noise utterances
  // queued every later one behind them and the replies came 30 s late.
  private async pumpStt(): Promise<void> {
    if (this.sttBusy) return
    this.sttBusy = true
    try {
      const staleMs = this.opts.staleMs ?? VOICE.staleMs
      while (this.sttQueue.length && !this.destroyed) {
        const job = this.sttQueue.shift()!
        const age = Date.now() - job.tClosed
        if (age > staleMs) { this.drop('stale', job.userId, job.audioMs, `age_ms=${age}`); if (job.part) this.turns.transcribed(job.part, '', 0); continue }
        await this.transcribe(job, Date.now() + staleMs - age)
      }
    } finally { this.sttBusy = false }
  }

  /** One stretch through STT; its text (or nothing) goes to its turn. */
  private async transcribe(job: SttJob, deadline: number): Promise<void> {
    const channelAtStart = this.channelId
    let text = ''
    let sttMs = 0
    try {
      const { reply } = await daemonCall(this.opts.socketPath, { op: 'stt_opus', deadline }, job.framed)
      if (!reply.ok) this.opts.log(`voice: helper error ${String(reply.error).slice(0, 120)}`)
      else if (reply.expired) this.drop('stale', job.userId, job.audioMs, 'in=helper')
      // The connection went away while STT ran: the transcript belongs to no live session.
      else if (this.destroyed || this.channelId !== channelAtStart) this.drop('left', job.userId, job.audioMs)
      else {
        sttMs = Number(reply.ms) || 0
        text = String(reply.text ?? '').trim()
        if (!text && !job.probe) this.drop('stt-empty', job.userId, job.audioMs, `stt_ms=${sttMs}`)
      }
    } catch (e) { this.opts.log(`voice: stt failed user=${job.userId} audio_ms=${job.audioMs}: ${(e as Error).message}`) }
    // A probe only stops; with no text the whole stretch decides when it ends.
    if (job.probe) { if (text && this.barge?.userId === job.userId) this.endBarge('stop', 'speech-early'); return }
    if (job.barge) this.endBarge(text ? 'stop' : 'resume', text ? 'speech' : 'no-text')
    if (job.part) this.turns.transcribed(job.part, text, sttMs)
  }

  private drop(reason: string, userId: string, audioMs: number, extra = ''): void {
    this.opts.log(`voice: dropped reason=${reason} user=${userId} audio_ms=${audioMs}${extra ? ` ${extra}` : ''}`)
  }

  private get playing(): boolean {
    return this.playQueue.length > 0 || this.player.state?.status !== this.voice.AudioPlayerStatus.Idle
  }

  /** A speaker in an open conversation talks over the reply: the reply goes on quieter until the
   *  transcript decides. Only words stop it; then what they say goes through like any sentence of
   *  the conversation. Nobody else can cut the bot off. Measured 2026-12-09: pausing on sound alone
   *  paused a 20 s reply eight times on traffic noise through an open window, every one without text. */
  private bargeIn(userId: string): void {
    if (this.opts.bargeIn === false) return
    if (this.destroyed || this.barge || !this.playing || !this.conversations.isOpen(userId, Date.now())) return
    this.conversations.touch(userId, Date.now())
    this.gainTarget = (this.opts.bargeDuckPct ?? VOICE.bargeDuckPct) / 100
    this.barge = { userId, awaiting: false, timer: setTimeout(() => this.endBarge('resume', 'hold-limit'), VOICE.bargeHoldMs) }
    this.opts.log(`voice: barge-in user=${userId}, playback ducked`)
  }

  /** The barge-in decided: 'resume' brings the reply back to full volume, 'stop' drops it. */
  private endBarge(how: 'resume' | 'stop', reason: string): void {
    const b = this.barge
    if (!b) return
    clearTimeout(b.timer)
    this.barge = null
    this.gainTarget = 1
    if (how === 'stop') {
      this.playQueue.length = 0
      this.replyPlaying = null
      this.gain = 1
      try { this.player.stop(true) } catch {}
    }
    this.opts.log(`voice: barge-in user=${b.userId}, playback ${how === 'stop' ? 'stopped' : 'restored'} reason=${reason}`)
  }

  /** The reply in 20 ms frames, each scaled to the volume at the moment the player pulls it. */
  private async *gained(src: Iterable<Buffer> | AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
    const scaled = (frame: Buffer) => {
      const from = this.gain
      const to = this.gainTarget
      this.gain = to
      return from === 1 && to === 1 ? frame : applyGain(frame, from, to)
    }
    let rest = Buffer.alloc(0)
    try {
      for await (const chunk of src) {
        rest = rest.length ? Buffer.concat([rest, chunk]) : chunk
        let o = 0
        for (; rest.length - o >= PCM_FRAME_BYTES; o += PCM_FRAME_BYTES) yield scaled(rest.subarray(o, o + PCM_FRAME_BYTES))
        rest = rest.subarray(o)
      }
    } catch { return } // a reply stream cut off by a stop ends the resource, it is not an error
    if (rest.length) yield scaled(rest)
  }

  /** The session replied to this channel. It answers the last speaker who got through: their
   *  conversation goes on, or, with end, it is closed and the name is needed again. */
  onReply(end: boolean, now = Date.now()): void {
    const u = this.lastAddressed
    if (!u) return
    if (end) {
      if (this.conversations.close(u)) this.opts.log(`voice: conversation closed reason=end user=${u}`)
      this.replyPlaying = null
      return
    }
    this.conversations.touch(u, now)
    this.replyPlaying = u
  }

  async speak(text: string): Promise<void> {
    const { reply, body } = await daemonCall(this.opts.socketPath, { op: 'tts', text })
    if (!reply.ok) throw new Error(`tts failed: ${reply.error}`)
    this.playQueue.push(upmixTo48kStereo(body, Number(reply.rate)))
    if (this.player.state.status === this.voice.AudioPlayerStatus.Idle) this.playNext()
  }

  private playNext(): void {
    if (this.destroyed) return
    const pcm = this.playQueue.shift()
    if (!pcm) return
    this.player.play(this.voice.createAudioResource(Readable.from(this.gained([pcm]), { objectMode: false }), { inputType: this.voice.StreamType.Raw }))
  }

  leave(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.sttQueue.length = 0
    this.turns.clear()
    if (this.barge) { clearTimeout(this.barge.timer); this.barge = null }
    this.playQueue.length = 0
    try { this.player.stop(true) } catch {}
    try { this.connection.destroy() } catch {}
  }
}

// ---------------------------------------------------------------- the helper process

export class VoiceHelper {
  private child: ChildProcess | null = null
  private restarts = 0
  private stopped = false
  ready = false

  constructor(private cfg: VoiceSettings, readonly socketPath: string, private log: (m: string) => void,
    private onDown: () => void, private onUp: () => void = () => {}) {}

  start(): Promise<void> {
    const py = join(this.cfg.voiceDir, 'venv', 'bin', 'python')
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '',
      MARVEEN_VOICE_DIR: this.cfg.voiceDir, DISCORD_VOICE_TTS_VOICE: this.cfg.ttsVoice }
    // Only what the helper needs: never the bot token or anything else from this process's environment.
    const child = spawn(py, [this.cfg.daemonScript, this.socketPath], { stdio: ['ignore', 'pipe', 'pipe'], env })
    this.child = child
    child.stderr?.on('data', (c: Buffer) => this.log(`voice helper: ${c.toString('utf8').trim().slice(-300)}`))
    child.on('exit', (code, sig) => {
      this.ready = false
      this.child = null
      if (this.stopped) return
      this.log(`voice helper exited (${code ?? sig})`)
      this.onDown()
      if (this.restarts++ < 3) setTimeout(() => { if (!this.stopped) this.start().catch((e) => this.log(`voice helper restart failed: ${e.message}`)) }, 5_000)
    })
    return new Promise((resolve, reject) => {
      let buf = ''
      const timer = setTimeout(() => reject(new Error('voice helper did not become ready')), VOICE.daemonReadyMs)
      child.stdout?.on('data', (c: Buffer) => {
        buf += c.toString('utf8')
        if (!this.ready && /"ready":\s*true/.test(buf)) { clearTimeout(timer); this.ready = true; resolve(); this.onUp() }
      })
      child.once('error', (e) => { clearTimeout(timer); reject(e) })
      child.once('exit', () => { clearTimeout(timer); reject(new Error('voice helper exited before ready')) })
    })
  }

  stop(): void {
    this.stopped = true
    this.child?.kill('SIGTERM')
  }
}

/** @discordjs/voice from <voice dir>/js (install-voice.sh), or the reason it cannot be loaded. */
export function loadVoiceLib(voiceDir: string): { lib: VoiceLib } | { error: string } {
  try {
    const req = createRequire(join(voiceDir, 'js', 'package.json'))
    return { lib: req('@discordjs/voice') }
  } catch (e) {
    return { error: `@discordjs/voice not loadable from ${join(voiceDir, 'js')} (run scripts/install-voice.sh with DISCORD_VOICE_DEPS=1): ${(e as Error).message.split('\n')[0]}` }
  }
}

// ---------------------------------------------------------------- the controller server.ts drives

export interface VoiceAccess { allowFrom: readonly string[]; groups: Record<string, { allowFrom?: readonly string[] } | undefined> }

/** A speaker is transcribed only if paired (allowFrom) and, when the channel's group names its own
 *  allowFrom, listed there too. */
export function speakerAllowed(access: VoiceAccess, channelId: string, userId: string): boolean {
  if (!access.allowFrom.includes(userId)) return false
  const own = access.groups[channelId]?.allowFrom ?? []
  return own.length === 0 || own.includes(userId)
}

// The slice of a discord.js voice channel and client the controller uses (faked in the tests).
export interface VoiceChannelLike {
  id: string
  guildId: string
  isVoiceBased(): boolean
  members: { some(fn: (m: { id: string; user: { bot: boolean } }) => boolean): boolean; has(id: string): boolean }
  guild: { voiceAdapterCreator: unknown }
  send(text: string): Promise<unknown>
}
export interface ClientLike {
  on(event: 'voiceStateUpdate', fn: (a: { channelId: string | null; member?: { user: { bot: boolean } } | null }, b: { channelId: string | null }) => void): unknown
  channels: { cache: { get(id: string): unknown } }
}

export interface ControllerHooks {
  access(): VoiceAccess
  ownerId(): string | null
  deliver(u: Utterance): void
  log(msg: string): void
}

export class VoiceController {
  private readonly sessions = new Map<string, VoiceSession>() // channelId -> session
  private readonly leaveTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly joining = new Set<string>()

  constructor(private voice: VoiceLib, private cfg: VoiceSettings, private client: ClientLike,
    private helper: { ready: boolean; socketPath: string }, private hooks: ControllerHooks) {
    client.on('voiceStateUpdate', (a, b) => {
      if (a.member?.user.bot) return
      if ((a.channelId && this.watched(a.channelId)) || (b.channelId && this.watched(b.channelId))) this.reconcile()
    })
  }

  private watched(id: string): boolean { return this.cfg.channels.includes(id) || this.sessions.has(id) }

  private channel(id: string): VoiceChannelLike | null {
    const ch = this.client.channels.cache.get(id) as VoiceChannelLike | undefined
    return ch && typeof ch.isVoiceBased === 'function' && ch.isVoiceBased() ? ch : null
  }

  private pairedPresent(id: string): boolean {
    const ch = this.channel(id)
    const access = this.hooks.access()
    return !!ch && ch.members.some((m) => !m.user.bot && speakerAllowed(access, id, m.id))
  }

  /** Auto mode: join a configured, opted-in channel with a paired member in it; leave one that has
   *  had no paired member for leaveGraceMs. */
  reconcile(): void {
    for (const [id] of this.sessions) {
      if (this.pairedPresent(id)) {
        const t = this.leaveTimers.get(id)
        if (t) { clearTimeout(t); this.leaveTimers.delete(id) }
      } else if (!this.leaveTimers.has(id)) {
        this.leaveTimers.set(id, setTimeout(() => {
          this.leaveTimers.delete(id)
          if (!this.pairedPresent(id)) { this.hooks.log(`voice: no paired member left in ${id}, leaving`); this.leave(id) }
        }, VOICE.leaveGraceMs))
      }
    }
    if (!this.helper.ready) return
    const optedIn = new Set(Object.keys(this.hooks.access().groups))
    const busy = new Set([...this.sessions.values()].map((s) => s.guildId))
    for (const id of this.joining) { const g = this.channel(id)?.guildId; if (g) busy.add(g) }
    const target = autoJoinTarget(this.cfg.channels, optedIn, (id) => this.pairedPresent(id),
      (id) => this.channel(id)?.guildId ?? null, busy)
    if (target) void this.join(target).catch((e) => this.hooks.log(`voice: auto-join ${target} failed: ${e.message}`))
  }

  /** The manual path (voice_join): an opted-in voice channel, and the owner must be in it. */
  async joinManual(channelId: string): Promise<string> {
    const ch = this.channel(channelId)
    if (!ch) throw new Error(`${channelId} is not a voice channel the bot can see`)
    if (!(channelId in this.hooks.access().groups)) throw new Error(`voice channel ${channelId} is not allowlisted -- add via /discord:access`)
    const owner = this.hooks.ownerId()
    if (!owner || !ch.members.has(owner)) throw new Error('the owner must be in that voice channel')
    await this.join(channelId)
    return `joined ${channelId}`
  }

  private async join(channelId: string): Promise<void> {
    if (this.sessions.has(channelId) || this.joining.has(channelId)) return
    if (!this.helper.ready) throw new Error('the voice helper is not running')
    const ch = this.channel(channelId)
    if (!ch) throw new Error(`${channelId} is not a voice channel the bot can see`)
    for (const s of this.sessions.values()) if (s.guildId === ch.guildId) this.leave(s.channelId)
    this.joining.add(channelId)
    try {
      const s = new VoiceSession(this.voice, {
        socketPath: this.helper.socketPath,
        isAllowed: (userId) => speakerAllowed(this.hooks.access(), channelId, userId),
        onUtterance: (u) => this.hooks.deliver(u),
        log: this.hooks.log,
        wakeWord: this.cfg.wakeWord,
        silenceMs: this.cfg.endSilenceMs,
        conversationIdleMs: this.cfg.conversationIdleMs,
        mergeMs: this.cfg.mergeMs,
        bargeIn: this.cfg.bargeIn,
        bargeDuckPct: this.cfg.bargeDuckPct,
      }, ch.guildId, channelId, ch.guild.voiceAdapterCreator)
      this.sessions.set(channelId, s)
      try { await s.ready() } catch (e) { this.leave(channelId); throw e }
      this.hooks.log(`voice: joined ${channelId} (DAVE protocol ${s.daveProtocol() ?? 'none'})`)
      const notice = JOIN_NOTICE(this.cfg.wakeWord, this.cfg.joinNotice)
      await ch.send(notice).catch((e: Error) => this.hooks.log(`voice: join notice not sent: ${e.message}`))
      await s.speak(notice).catch((e: Error) => this.hooks.log(`voice: join notice not spoken: ${e.message}`))
    } finally { this.joining.delete(channelId) }
  }

  leave(channelId: string): boolean {
    const s = this.sessions.get(channelId)
    const t = this.leaveTimers.get(channelId)
    if (t) { clearTimeout(t); this.leaveTimers.delete(channelId) }
    if (!s) return false
    s.leave()
    this.sessions.delete(channelId)
    return true
  }

  isActive(channelId: string): boolean { return this.sessions.get(channelId)?.alive === true }

  /** The reply path: speaks text; endConversation closes the conversation with the speaker it answers. */
  async speak(channelId: string, text: string, endConversation = false): Promise<void> {
    const s = this.sessions.get(channelId)
    if (!s?.alive) throw new Error(`not in voice channel ${channelId}`)
    s.onReply(endConversation)
    await s.speak(text)
  }

  helperDown(): void { for (const id of [...this.sessions.keys()]) this.leave(id) }

  status(): string {
    const lines = [`helper: ${this.helper.ready ? 'running' : 'not running'}`,
      `wake word: ${this.cfg.wakeWord || '(off)'}`,
      `sentence end: ${this.cfg.endSilenceMs ?? VOICE.silenceMs} ms of silence, joined if speech resumes within ${this.cfg.mergeMs ?? VOICE.mergeMs} ms`,
      `talking over a reply: ${this.cfg.bargeIn === false ? 'off' : `ducks it to ${this.cfg.bargeDuckPct ?? VOICE.bargeDuckPct}%, words stop it`}`,
      `conversation idle limit: ${Math.round((this.cfg.conversationIdleMs ?? VOICE.conversationIdleMs) / 1000)} s`,
      `auto-join channels: ${this.cfg.channels.length ? this.cfg.channels.join(', ') : '(none)'}`]
    for (const [id, s] of this.sessions) lines.push(`in ${id} (guild ${s.guildId}, DAVE ${s.daveProtocol() ?? 'none'})`)
    if (this.sessions.size === 0) lines.push('not in any voice channel')
    return lines.join('\n')
  }

  shutdown(): void { for (const id of [...this.sessions.keys()]) this.leave(id) }
}
