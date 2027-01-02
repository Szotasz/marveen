import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { MAIN_AGENT_ID, PROJECT_ROOT, STORE_DIR } from '../config.js'
import { AGENTS_BASE_DIR } from './agent-config.js'
import { channelStateDir, type ChannelProviderType } from '../channel-provider.js'
import { dashboardTokenPathFor, mainTokenPath } from './agent-tokens.js'
import { shellWord } from './sanitize.js'

const KNOWN_PROVIDERS = new Set<string>(['telegram', 'slack', 'discord', 'googlechat', 'teams'])

// Resolve the directory where an agent's channel plugin stores its bot .env.
// Search order:
//   1. <AGENTS_BASE_DIR>/<agentId>/.claude/channels/<provider>   (sub-agent own channel)
//   2. ~/.claude/channels/<provider>-<agentId>                   (alternative naming)
//   3. channelStateDir(provider)                                 (main agent -- env override,
//      then legacy shared path while unmigrated, then install-scoped; #915)
export function resolveAgentChannelStateDir(agentId: string, provider: string): string {
  const mainDir = KNOWN_PROVIDERS.has(provider)
    ? channelStateDir(provider as ChannelProviderType)
    : join(homedir(), '.claude', 'channels', provider)
  const candidates = [
    join(AGENTS_BASE_DIR, agentId, '.claude', 'channels', provider),
    join(homedir(), '.claude', 'channels', `${provider}-${agentId}`),
    mainDir,
  ]
  return candidates.find((d) => existsSync(join(d, '.env'))) ?? candidates[candidates.length - 1]
}

// Which inbound attachment kinds are actually audio.
//
// The channel tag carries attachment_kind, and the Telegram plugin uses it for
// EVERY attachment type -- "document", "photo" and so on, not just audio. The
// directive endpoint used to decide "was this a voice message?" from the mere
// PRESENCE of an attachment_file_id, so sending a PDF to an agent in `auto`
// voice mode made it answer a document with a synthesized voice message (and
// pushed the PDF through speech-to-text). Observed 2026-07-29 with an 826 kB
// PDF attachment.
const AUDIO_KINDS = new Set(['voice', 'audio', 'video_note'])

// True only when the inbound attachment is known to be audio. An absent or
// unrecognised kind counts as NOT audio: the conservative direction is to stay
// in text, because a wrong "speak" is a wrong-format answer to the owner, while
// a wrong "stay quiet" only loses the audio nicety.
export function inboundIsAudio(kind: string | null | undefined, fileId: string | null | undefined): boolean {
  if (!fileId) return false
  return AUDIO_KINDS.has(String(kind ?? '').trim().toLowerCase())
}

// COMTEXHELPER1205: the reply text goes in this file, in the agent's own folder (the install root for the main
// agent), the same place as its api-uzenet.txt. The helper empties it after a delivered send, like its other payloads.
export const TTS_PAYLOAD_FILE = 'api-hang.txt'

export function ttsTextFile(agentId: string): string {
  return agentId === MAIN_AGENT_ID ? join(PROJECT_ROOT, TTS_PAYLOAD_FILE) : join(AGENTS_BASE_DIR, agentId, TTS_PAYLOAD_FILE)
}

export interface TtsRequest {
  text: string
  voiceModel: string
  chatId: string
  stateDir: string
  /** #3118: the agent whose channel sends the voice; the route resolves the state dir from it. '' when not given. */
  agentId: string
}

// The fields of POST /api/voice/tts, from either request shape:
//   - text/plain (the directive's, #2600): the body is the reply text as is, the other
//     fields come from the query string;
//   - JSON (the older directive and any other caller): { text, voice_model, chat_id, state_dir }.
// Returns null when a JSON body does not parse. Validation (empty text, chat id, state dir)
// stays with the route.
export function parseTtsRequest(
  contentType: string | undefined,
  body: Buffer,
  query: URLSearchParams,
  defaultVoiceModel: string,
): TtsRequest | null {
  if (String(contentType ?? '').trim().toLowerCase().startsWith('text/plain')) {
    return {
      text: body.toString('utf-8').trim(),
      voiceModel: query.get('voice_model')?.trim() || defaultVoiceModel,
      chatId: (query.get('chat_id') ?? '').trim(),
      stateDir: (query.get('state_dir') ?? '').trim(),
      agentId: (query.get('agent') ?? '').trim(),
    }
  }
  let data: { text?: string; voice_model?: string; chat_id?: string | number; state_dir?: string; agent?: string }
  try { data = JSON.parse(body.toString()) as typeof data } catch { return null }
  return {
    text: data.text?.trim() ?? '',
    voiceModel: data.voice_model?.trim() ?? defaultVoiceModel,
    chatId: String(data.chat_id ?? '').trim(),
    stateDir: data.state_dir?.trim() ?? '',
    agentId: typeof data.agent === 'string' ? data.agent.trim() : '',
  }
}

// Build a ready-to-run TTS directive block injected after the STT transcript.
// Returns null if the dashboard token file is missing, unreadable or empty.
//
// COMTEXHELPER1205: the directive gives the helper's tts verb, not a curl. The curl named the token file in its
// command line, and a sub-agent's gate (db-write-gate.mjs, ENVRELAXGATE1104) refuses every command that names
// store/.dashboard-token, so a sub-agent was told to run a command it could never run and could not answer in voice.
// The helper reads the token itself (the agent's own token through MARVEEN_TOKEN_FILE when it has one, so the
// TTSBIND1125 binding of the agent to its caller holds), the text comes from a file the agent writes with its file
// tool (no shell quoting, no heredoc), and the agent's name is an argument the helper also sends as X-Agent-Id.
//
// VOICETOKENLEAK1101: the directive is prompt text, so it lands in the agent's pane and in its transcript. It names
// no token and no token file.
export function buildTtsDirective(opts: {
  chatId: string
  agentId: string
  voiceModel: string
}): string | null {
  try {
    const own = dashboardTokenPathFor(opts.agentId)
    const tokenPath = own !== mainTokenPath() ? own : join(STORE_DIR, '.dashboard-token')
    if (!existsSync(tokenPath)) return null
    // Checked, not embedded: an empty or unreadable token file still means "no directive".
    if (!readFileSync(tokenPath, 'utf-8').trim()) return null
    const { chatId, agentId, voiceModel } = opts
    const textFile = ttsTextFile(agentId)
    const helper = `bash ${shellWord(join(PROJECT_ROOT, 'scripts', 'marveen-api.sh'))}`
    const command = `${helper} tts ${shellWord(agentId)} ${shellWord(chatId)} ${shellWord(textFile)} --voice-model ${shellWord(voiceModel)}`
    return (
      `\n\n[Hang válasz direktíva]: A fenti hangüzenetre HANGBAN válaszolj. ` +
      `Amikor megvan a válaszod szövege, írd a Write eszközzel ebbe a fájlba, szó szerint, escape nélkül (több sor is lehet; ha a fájl már létezik, előbb olvasd be a Read eszközzel): ` +
      `${textFile}\nUtána futtasd le ezt a parancsot:\n` +
      `\`\`\`bash\n${command}\n\`\`\`\n` +
      `Szöveges választ NE küldj -- CSAK a fenti parancsot futtasd le a hangküldéshez.\n` +
      // The helper's timeout (exit 3, "did not answer"): the request may already have been processed, so a rerun could
      // send the voice twice. "could not be reached" is also exit 3: usually nothing went out, but a connection that
  // drops after the request was sent (the dashboard restarting) lands there too.
      `Ha a parancs 3-as kóddal és "did not answer" üzenettel lép ki, NE futtasd újra: a hang ettől még elmehetett, az újrafuttatás kétszer küldené el.`
    )
  } catch {
    return null
  }
}
