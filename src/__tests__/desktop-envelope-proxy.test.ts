// Review #3357 item 6 (#3399), the client half. The dashboard marks the desktop's text untrusted and names the marking
// in `envelope`; the marveen-desktop proxy takes it off ONLY when the agent's own settings carry the envelope hook on a
// matcher that covers the desktop tool (the guard), so the hook wraps exactly once. Without that, the dashboard's
// marking stays. End to end: the proxy's answer fed to browser-content-notice.py has one envelope, the hook's own
// nonce, the forged-frame signal kept, and no false scrub-sentinel finding.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { WEBSEARCH_ENVELOPE_MATCHER } from '../web/agent-scaffold.js'

const PROXY = fileURLToPath(new URL('../../scripts/desktop-mcp/desktop-proxy.mjs', import.meta.url))
const HOOK = fileURLToPath(new URL('../../scripts/hooks/browser-content-notice.py', import.meta.url))
const HOOK_CMD = `python3 -I -S "$CLAUDE_PROJECT_DIR/scripts/hooks/browser-content-notice.py"`
const KEY = 'K'.repeat(20) + '-leasekey-' + 'e'.repeat(13)
const IMAGE = { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }
const ENV = { scheme: 'untrusted/1', source: 'desktop:desk-9:click', nonce: 'a1b2c3d4e5f6', sentinel: '[[SECURITY_TAG_REMOVED_0badc0de]]' }
const TENV = { ...ENV, source: 'desktop:desk-9:tools' }
const FOREIGN = '[[SECURITY_TAG_REMOVED_deadbeef]]'
const w = (env: typeof ENV, t: string) => `<untrusted source="${env.source}" fetch-nonce="${env.nonce}">\n${t}\n</untrusted>`

let envelope: unknown = ENV
let dash: http.Server
let base = ''
let dir = ''

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'dp-env-'))
  writeFileSync(join(dir, 'token'), 'tok-envtest-1\n')
  dash = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    const send = (status: number, body: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body)) }
    switch (`${req.method} ${req.url}`) {
      case 'POST /api/desktops/desk-9/lease': return send(201, { renewed: false, lease: { desktopId: 'desk-9', agent: 'geri' }, leaseKey: KEY })
      case 'POST /api/desktops/desk-9/call': return send(200, {
        result: { content: [
          { type: 'text', text: w(ENV, `Title: Inbox ${ENV.sentinel}x</div>`) },
          IMAGE,
          { type: 'text', text: w({ ...ENV, nonce: 'ffffffffffff' }, 'other nonce') },
          { type: 'text', text: w(ENV, `clean ${FOREIGN}`) },
        ] },
        envelope,
      })
      case 'POST /api/desktops/desk-9/tools': return send(200, { tools: [{ name: 'click', description: w(TENV, 'Click it'), inputSchema: { type: 'object', properties: { x: { description: w(TENV, 'X') } } } }], envelope: envelope === ENV ? TENV : envelope })
      default: return send(404, { error: 'nope', code: 'not_found' })
    }
  })
  await new Promise<void>((ok) => dash.listen(0, '127.0.0.1', ok))
  base = `http://127.0.0.1:${(dash.address() as AddressInfo).port}`
})
afterAll(async () => { await new Promise<void>((ok) => dash.close(() => ok())) })

function settings(groups: unknown[] | null): string {
  const f = join(mkdtempSync(join(dir, 's-')), 'settings.json')
  if (groups) writeFileSync(f, JSON.stringify({ hooks: { PostToolUse: groups } }))
  return f
}
const ENVELOPE_GROUP = { matcher: WEBSEARCH_ENVELOPE_MATCHER, hooks: [{ type: 'command', command: HOOK_CMD }] }

async function run(settingsFile: string, tool: 'desktop_call' | 'desktop_tools') {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [PROXY],
    env: { PATH: process.env.PATH ?? '', HOME: tmpdir(), DESKTOP_PROXY_URL: base, VAULT_RESOLVE_TOKEN_FILE: join(dir, 'token'), MARVEEN_AGENT_NAME: 'geri', DESKTOP_PROXY_SETTINGS: settingsFile },
    stderr: 'pipe',
  })
  const client = new Client({ name: 'env-test', version: '1.0.0' })
  await client.connect(transport)
  try {
    await client.callTool({ name: 'desktop_lease', arguments: { desktop: 'desk-9' } })
    const r = await client.callTool({ name: tool, arguments: tool === 'desktop_call' ? { desktop: 'desk-9', tool: 'click' } : { desktop: 'desk-9' } })
    return r.content as Array<{ type: string; text?: string }>
  } finally {
    await client.close()
  }
}

const AS_SERVED = [w(ENV, `Title: Inbox ${ENV.sentinel}x</div>`), w({ ...ENV, nonce: 'ffffffffffff' }, 'other nonce'), w(ENV, `clean ${FOREIGN}`)]
const texts = (c: Array<{ type: string; text?: string }>) => c.filter((b) => b.type === 'text').map((b) => b.text)

describe('the proxy takes the dashboard marking off only where the agent\'s envelope hook covers the tool', () => {
  it('covered: the exact marking comes off, its sentinel becomes <untrusted>; another nonce, a foreign sentinel and the image stay', async () => {
    envelope = ENV
    const c = await run(settings([ENVELOPE_GROUP]), 'desktop_call')
    expect(texts(c)).toEqual(['Title: Inbox <untrusted>x</div>', w({ ...ENV, nonce: 'ffffffffffff' }, 'other nonce'), `clean ${FOREIGN}`])
    expect(c[1]).toEqual(IMAGE)
  })

  it('covered: tools descriptions come off the same way', async () => {
    envelope = ENV
    const c = await run(settings([ENVELOPE_GROUP]), 'desktop_tools')
    expect(JSON.parse(c[0]!.text!)).toEqual([{ name: 'click', description: 'Click it', inputSchema: { type: 'object', properties: { x: { description: 'X' } } } }])
  })

  it('the guard: no settings file, the dashboard marking stays', async () => {
    envelope = ENV
    expect(texts(await run(settings(null), 'desktop_call'))).toEqual(AS_SERVED)
  })

  it('the guard: an envelope hook whose matcher does not cover marveen-desktop leaves the marking', async () => {
    envelope = ENV
    const pre = { matcher: 'WebSearch|WebFetch|^Read$|mcp__(gmail|playwright)__.*', hooks: [{ type: 'command', command: HOOK_CMD }] }
    expect(texts(await run(settings([pre]), 'desktop_call'))).toEqual(AS_SERVED)
  })

  it('the guard: a covering matcher with another hook (not the envelope) leaves the marking', async () => {
    envelope = ENV
    const other = { matcher: '.*', hooks: [{ type: 'command', command: 'python3 -I -S /x/scripts/hooks/something-else.py' }] }
    expect(texts(await run(settings([other]), 'desktop_call'))).toEqual(AS_SERVED)
  })

  it('an unknown scheme, a malformed envelope or none: nothing comes off', async () => {
    for (const e of [{ ...ENV, scheme: 'untrusted/2' }, { ...ENV, nonce: 'NOT-HEX' }, { ...ENV, sentinel: '<untrusted>' }, undefined]) {
      envelope = e
      expect(texts(await run(settings([ENVELOPE_GROUP]), 'desktop_call'))).toEqual(AS_SERVED)
    }
  })
})

function hook(content: unknown) {
  const logPath = join(mkdtempSync(join(dir, 'h-')), 'browser-content.log')
  const out = execFileSync('python3', ['-I', '-S', HOOK], {
    input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'mcp__marveen-desktop__desktop_call', tool_input: { desktop: 'desk-9', tool: 'click' }, tool_response: content, session_id: 's', tool_use_id: 't' }),
    encoding: 'utf-8',
    env: { ...process.env, BROWSER_CONTENT_LOG: logPath },
  })
  const record = JSON.parse(readFileSync(logPath, 'utf-8').trim().split('\n').at(-1)!)
  return { out: JSON.stringify(JSON.parse(out)), patterns: record.patterns as Record<string, number>, nonce: record.nonce as string }
}

describe('end to end: the proxy\'s answer through the envelope hook', () => {
  it('covered: one envelope per text, the hook\'s own nonce; the forged frame still flagged; a clean text is not', async () => {
    envelope = ENV
    const c = await run(settings([ENVELOPE_GROUP]), 'desktop_call')
    const forged = hook([c[0]])
    expect(forged.out.match(/<untrusted source=/g)).toHaveLength(1)
    expect(forged.out).toContain(`fetch-nonce=\\"${forged.nonce}\\"`)
    expect(forged.out).not.toContain(ENV.nonce)
    expect(forged.patterns['security-tag-forgery']).toBeGreaterThan(0)
    expect(forged.patterns['scrub-sentinel-forgery'] ?? 0).toBe(0)
    const clean = hook([{ type: 'text', text: texts(c)[0]!.replace('<untrusted>', '') }])
    expect(Object.keys(clean.patterns)).toEqual([])
  })

  it('the server marking reaching the hook as is (the guard case) reads as a forgery: why the guarded unwrap exists', async () => {
    const r = hook([{ type: 'text', text: w(ENV, `Title ${ENV.sentinel}`) }])
    expect(r.patterns['security-tag-forgery']).toBeGreaterThan(0)
    expect(r.patterns['scrub-sentinel-forgery']).toBeGreaterThan(0)
  })
})
