// #2600: the TTS directive's command must work on a host without jq (install-linux.sh does
// not install it, a stock Ubuntu has none), and the reply text must reach the route exactly,
// with no shell expansion.
// COMTEXHELPER1205: the command is now the helper's tts verb, and the text goes in a file the agent writes with its
// file tool. It is run here as the agent would run it: the text written to the file the directive names, the bash
// block run by bash, against a local server that parses with the route's own parseTtsRequest.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

const state = vi.hoisted(() => ({ storeDir: '', agentsDir: '' }))

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  get STORE_DIR() { return state.storeDir },
}))
vi.mock('../web/agent-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/agent-config.js')>()),
  get AGENTS_BASE_DIR() { return state.agentsDir },
}))

const { buildTtsDirective, parseTtsRequest, ttsTextFile, TTS_PAYLOAD_FILE } = await import('../web/voice-directive.js')
const { MAIN_AGENT_ID, PROJECT_ROOT } = await import('../config.js')

const PROBE_TOKEN = 'probe-token-ISSUE2600-0123456789abcdef'
const AGENT = 'kodi-1'

interface Seen { contentType: string | undefined; auth: string | undefined; agentHeader: string | undefined; parsed: ReturnType<typeof parseTtsRequest> }

let root: string
let server: http.Server
let port = 0
let seen: Seen[] = []
let answer = '{"ok":true,"message_id":1}'

function bashBlock(directive: string): string {
  const m = directive.match(/```bash\n([\s\S]*?)```/)
  if (!m) throw new Error('no bash block in the directive')
  return m[1]
}

// Does what the directive tells the agent: the text into the named file, then the command.
function runDirective(directive: string, replyText: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  writeFileSync(ttsTextFile(AGENT), replyText)
  return new Promise((resolve) => {
    const p = spawn('/bin/bash', ['-c', bashBlock(directive)], {
      cwd: root,
      env: { PATH: process.env.PATH!, HOME: root, MARVEEN_API_BASE: `http://127.0.0.1:${port}`, MARVEEN_TOKEN_FILE: join(state.storeDir, '.dashboard-token') },
    })
    let stdout = ''
    let stderr = ''
    p.stdout.on('data', (c) => { stdout += c })
    p.stderr.on('data', (c) => { stderr += c })
    p.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'voice-nojq-'))
  state.storeDir = join(root, 'store')
  mkdirSync(state.storeDir)
  writeFileSync(join(state.storeDir, '.dashboard-token'), `${PROBE_TOKEN}\n`)
  // A space and a single quote in the agents dir: the file path in the command must survive shell quoting.
  state.agentsDir = join(root, "ag ents'dir")
  mkdirSync(join(state.agentsDir, AGENT), { recursive: true })
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      seen.push({
        contentType: req.headers['content-type'],
        auth: req.headers.authorization,
        agentHeader: req.headers['x-agent-id'] as string | undefined,
        parsed: parseTtsRequest(req.headers['content-type'], Buffer.concat(chunks), url.searchParams, 'default-model'),
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(answer)
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  port = (server.address() as AddressInfo).port
})

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()))
  rmSync(root, { recursive: true, force: true })
})

beforeEach(() => { seen = []; answer = '{"ok":true,"message_id":1}' })

describe('the TTS directive gives the helper tts verb (COMTEXHELPER1205)', () => {
  it('the command is the helper, with no curl, no jq and no token file in it', () => {
    const d = buildTtsDirective({ chatId: '1', agentId: AGENT, voiceModel: 'v' }) as string
    const cmd = bashBlock(d)
    expect(cmd).toMatch(/^bash \S*scripts\/marveen-api\.sh tts /)
    expect(cmd).toContain(join(PROJECT_ROOT, 'scripts', 'marveen-api.sh'))
    expect(cmd).not.toMatch(/\bcurl\b|\bjq\b/)
    expect(d).not.toContain('.dashboard-token')
    expect(d).not.toContain(PROBE_TOKEN)
  })

  it('the text file is the agent\'s own api-hang.txt; the main agent\'s sits in the install root', () => {
    expect(TTS_PAYLOAD_FILE).toBe('api-hang.txt')
    expect(ttsTextFile(AGENT)).toBe(join(state.agentsDir, AGENT, 'api-hang.txt'))
    expect(ttsTextFile(MAIN_AGENT_ID)).toBe(join(PROJECT_ROOT, 'api-hang.txt'))
    const d = buildTtsDirective({ chatId: '1', agentId: AGENT, voiceModel: 'v' }) as string
    expect(d).toContain(`ebbe a fájlba, szó szerint, escape nélkül`)
    expect(d).toContain(ttsTextFile(AGENT))
    expect(d).toContain('Write eszközzel')
  })

  it('without jq on the host the reply text, the chat id, the agent and the voice model all arrive', async () => {
    const d = buildTtsDirective({ chatId: '12345', agentId: AGENT, voiceModel: 'hu_HU-imre-medium' }) as string
    const text = 'Szia, ez a válaszom: "idézet", egy \' jel, egy \\ jel.\nMásodik sor, árvíztűrő tükörfúrógép.'
    const r = await runDirective(d, text)
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    expect(seen).toHaveLength(1)
    expect(seen[0].contentType).toBe('application/json')
    expect(seen[0].auth).toBe(`Bearer ${PROBE_TOKEN}`)
    expect(seen[0].agentHeader).toBe(AGENT)
    expect(seen[0].parsed).toEqual({ text, voiceModel: 'hu_HU-imre-medium', chatId: '12345', stateDir: '', agentId: AGENT })
    // A delivered send empties the file, so an old reply is never spoken twice.
    expect(readFileSync(ttsTextFile(AGENT), 'utf-8')).toBe('')
  })

  it('the shell does not expand $(...), backticks or $VARS in the reply text, and a heredoc-like line is just text', async () => {
    const marker = join(root, 'INJECTED')
    const d = buildTtsDirective({ chatId: '1', agentId: AGENT, voiceModel: 'v' }) as string
    const text = [`a $(touch ${marker}) b \`touch ${marker}\` c $HOME d`, 'MARVEEN_TTS_END', 'EOF', 'Utolsó sor'].join('\n')
    const r = await runDirective(d, text)
    expect(r.code).toBe(0)
    expect(existsSync(marker)).toBe(false)
    expect(seen[0].parsed?.text).toBe(text)
  })

  it('a send the server does not confirm (ok: false) exits 1 and keeps the file for a retry', async () => {
    answer = '{"ok":false,"message_id":null}'
    const d = buildTtsDirective({ chatId: '1', agentId: AGENT, voiceModel: 'v' }) as string
    const r = await runDirective(d, 'megtartandó')
    expect(r.code).toBe(1)
    expect(r.stderr).toMatch(/did not confirm the send/)
    expect(readFileSync(ttsTextFile(AGENT), 'utf-8')).toBe('megtartandó')
  })
})

describe('parseTtsRequest', () => {
  const q = new URLSearchParams()

  it('reads the JSON body, as the route did before', () => {
    const body = Buffer.from(JSON.stringify({ text: ' hi ', voice_model: 'm', chat_id: 42, state_dir: '/s ' }))
    expect(parseTtsRequest('application/json', body, q, 'def')).toEqual({ text: 'hi', voiceModel: 'm', chatId: '42', stateDir: '/s', agentId: '' })
  })

  it('a JSON body without voice_model gets the default', () => {
    expect(parseTtsRequest(undefined, Buffer.from('{"text":"x"}'), q, 'def')?.voiceModel).toBe('def')
  })

  it('a body that is not JSON (the old pipe without jq sent an empty one) is null', () => {
    expect(parseTtsRequest('application/json', Buffer.from(''), q, 'def')).toBeNull()
  })

  it('a text/plain body with an empty voice_model gets the default', () => {
    const query = new URLSearchParams({ chat_id: '1', state_dir: '/s', voice_model: '' })
    expect(parseTtsRequest('TEXT/PLAIN', Buffer.from('szöveg\n'), query, 'def')).toEqual({ text: 'szöveg', voiceModel: 'def', chatId: '1', stateDir: '/s', agentId: '' })
  })

  // #3118: the directive's new shape names the agent; JSON callers may too.
  it('reads the agent from the query string and from a JSON body', () => {
    const query = new URLSearchParams({ chat_id: '1', agent: 'kodi', voice_model: 'm' })
    expect(parseTtsRequest('text/plain', Buffer.from('x'), query, 'def')).toEqual({ text: 'x', voiceModel: 'm', chatId: '1', stateDir: '', agentId: 'kodi' })
    const json = (o: Record<string, unknown>) => Buffer.from(JSON.stringify(o))
    expect(parseTtsRequest('application/json', json({ text: 'x', agent: ' kodi ' }), q, 'def')?.agentId).toBe('kodi')
    expect(parseTtsRequest('application/json', json({ text: 'x', agent: 5 }), q, 'def')?.agentId).toBe('')
  })
})
