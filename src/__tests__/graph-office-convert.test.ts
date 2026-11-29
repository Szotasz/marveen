import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmSync, mkdirSync, writeFileSync, symlinkSync, statSync } from 'node:fs'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'

const script = fileURLToPath(new URL('../../scripts/graph-office-convert.mjs', import.meta.url))
const pdf = Buffer.from('%PDF-1.7\nsynthetic document bytes\n%%EOF\n')
const secret = 'synthetic-secret'
const bearer = 'synthetic-bearer'
const signedUrl = 'https://download.example.test/document?signature=synthetic-signed-value'
let main: (argv: string[], options: { env: Record<string, string>; stdout: { write: (s: string) => void }; stderr: { write: (s: string) => void } }) => Promise<number>
let dir: string, output: string, env: Record<string, string>, out: string, err: string
let seen: { url: string; init: RequestInit }[]

beforeAll(async () => {
  const fetch = vi.fn(() => { throw new Error('unexpected import network') })
  vi.stubGlobal('fetch', fetch)
  const priorExit = process.exitCode
  const url = pathToFileURL(script).href
  const module = await import(/* @vite-ignore */ url)
  main = module.main
  expect(fetch).not.toHaveBeenCalled()
  expect(process.exitCode).toBe(priorExit)
})

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'graph-office-test-'))
  output = join(dir, 'result.pdf')
  const secretFile = join(dir, 'app-secret')
  writeFileSync(secretFile, `  ${secret}\n`, { mode: 0o600 })
  env = { GRAPH_TENANT_ID: 'tenant-example', GRAPH_CLIENT_ID: 'client-example', GRAPH_CLIENT_SECRET_FILE: secretFile }
  out = ''; err = ''; seen = []
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('unexpected request') }))
})

afterEach(() => {
  vi.restoreAllMocks()
  syncBuiltinESMExports()
  vi.unstubAllGlobals()
  rmSync(dir, { recursive: true, force: true })
})

const args = () => ['--drive-id', 'drive-example', '--item-id', 'item-example', '--out', output]
const tokenResponse = () => Response.json({ access_token: bearer })
const redirect = (location = signedUrl, status = 302) => new Response(null, { status, headers: { Location: location } })
const pdfResponse = (bytes: Buffer = pdf) => new Response(bytes as Uint8Array<ArrayBuffer>)
function queue(...responses: (Response | Error)[]) {
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init: RequestInit) => {
    seen.push({ url: String(url), init })
    const next = responses.shift()
    if (!next) throw new Error('unexpected request')
    if (next instanceof Error) throw next
    return next
  }))
}
async function run(argv = args(), config = env) {
  return main(argv, { env: config, stdout: { write: s => { out += s } }, stderr: { write: s => { err += s } } })
}
function unchanged() {
  expect(readFileSync(output, 'utf8')).toBe('old output')
  expect(readdirSync(dir).filter(n => n.startsWith('.graph-office-convert-'))).toEqual([])
  expect(out).toBe('')
}

describe('Graph Office PDF CLI', () => {
  it('prints help without configuration or networking, including the real child entrypoint', async () => {
    expect(await run(['--help'], {})).toBe(0)
    for (const word of ['--drive-id', '--item-id', '--path', '--out', ...Object.keys(env), '0', '2', '3', '4']) expect(out).toContain(word)
    expect(globalThis.fetch).not.toHaveBeenCalled()
    const child = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8', env: {} })
    expect(child.status).toBe(0)
    expect(child.stdout).toContain('Usage:')
    expect(child.stderr).toBe('')
  })

  it.each([
    [], ['--wat', 'value'], ['--drive-id=x'], ['--help', 'extra'],
    ['--drive-id', 'd', '--item-id', 'i'], ['--out', 'x', '--item-id', 'i'],
    ['--drive-id', 'd', '--path', 'a.docx', '--item-id', 'i', '--out', 'x'],
    ['--drive-id', 'd', '--drive-id', 'e', '--item-id', 'i', '--out', 'x'],
    ['--drive-id', 'd', '--item-id', 'i', '--out'],
    ['--drive-id', 'd', '--item-id', ' ', '--out', 'x'],
    ['--drive-id', '..', '--item-id', 'i', '--out', 'x'],
  ].map(argv => ({ argv })))('refuses invalid arguments before networking: $argv', async ({ argv }) => {
    expect(await run(argv)).toBe(2)
    expect(globalThis.fetch).not.toHaveBeenCalled()
    expect(out).toBe('')
  })

  it.each(['a//b.docx', '../a.docx', 'a/ .. /b.docx', 'a/./b.docx', 'a\\b.docx', 'a/\nb.docx', '/a.docx/', '//a.docx', 'note.txt', 'docx'])('refuses invalid or unsupported paths: %j', async path => {
    expect(await run(['--drive-id', 'd', '--path', path, '--out', output])).toBe(2)
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  it.each(['GRAPH_TENANT_ID', 'GRAPH_CLIENT_ID', 'GRAPH_CLIENT_SECRET_FILE'])('names missing configuration %s without making requests', async key => {
    env[key] = '  '
    expect(await run()).toBe(2)
    expect(err).toBe(`graph-office-convert: missing ${key}\n`)
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  it.each(['missing', 'empty', 'directory'])('handles a %s secret file without exposing its path', async kind => {
    if (kind === 'missing') env.GRAPH_CLIENT_SECRET_FILE = join(dir, 'not-present')
    if (kind === 'empty') writeFileSync(env.GRAPH_CLIENT_SECRET_FILE, ' \n')
    if (kind === 'directory') env.GRAPH_CLIENT_SECRET_FILE = dir
    expect(await run()).toBe(2)
    expect(err).toBe('graph-office-convert: invalid GRAPH_CLIENT_SECRET_FILE\n')
    expect(err).not.toContain(dir)
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  it.each(['missing parent', 'directory', 'symlink', 'secret', 'secret directory alias'])('refuses invalid output: %s', async kind => {
    let destination = output
    if (kind === 'missing parent') destination = join(dir, 'missing', 'out.pdf')
    if (kind === 'directory') mkdirSync(output)
    if (kind === 'symlink') symlinkSync(env.GRAPH_CLIENT_SECRET_FILE, output)
    if (kind === 'secret') destination = env.GRAPH_CLIENT_SECRET_FILE
    if (kind === 'secret directory alias') {
      symlinkSync(dir, join(dir, 'alias'))
      destination = join(dir, 'alias', 'app-secret')
    }
    expect(await run(['--drive-id', 'd', '--item-id', 'i', '--out', destination])).toBe(2)
    expect(globalThis.fetch).not.toHaveBeenCalled()
    expect(readFileSync(env.GRAPH_CLIENT_SECRET_FILE, 'utf8').trim()).toBe(secret)
  })

  it('uses the exact app-only and item requests, follows the redirect without credentials, and atomically writes exact bytes', async () => {
    writeFileSync(output, 'old output')
    queue(tokenResponse(), redirect(), pdfResponse())
    expect(await run()).toBe(0)
    expect(seen).toHaveLength(3)
    expect(seen[0].url).toBe('https://login.microsoftonline.com/tenant-example/oauth2/v2.0/token')
    expect(seen[0].init.method).toBe('POST')
    expect(new Headers(seen[0].init.headers).get('content-type')).toBe('application/x-www-form-urlencoded')
    expect(Object.fromEntries(new URLSearchParams(seen[0].init.body as URLSearchParams))).toEqual({
      client_id: 'client-example', client_secret: secret, grant_type: 'client_credentials', scope: 'https://graph.microsoft.com/.default',
    })
    expect(seen[1].url).toBe('https://graph.microsoft.com/v1.0/drives/drive-example/items/item-example/content?format=pdf')
    expect(new Headers(seen[1].init.headers).get('authorization')).toBe(`Bearer ${bearer}`)
    expect(seen[2].url).toBe(signedUrl)
    for (const request of seen.slice(1)) expect(request.init.method).toBe('GET')
    for (const request of seen) {
      expect(request.init.redirect).toBe('manual')
      expect(request.init.signal).toBeInstanceOf(AbortSignal)
    }
    const headers = new Headers(seen[2].init.headers)
    expect(headers.has('authorization')).toBe(false)
    expect(headers.has('cookie')).toBe(false)
    expect(seen[2].init.credentials).toBe('omit')
    expect(seen[2].init.body).toBeUndefined()
    expect(readFileSync(output)).toEqual(pdf)
    expect(statSync(output).mode & 0o777).toBe(0o600)
    expect(readdirSync(dir).some(n => n.startsWith('.graph-office-convert-'))).toBe(false)
    expect(out).toBe('graph-office-convert: PDF written\n')
    expect(err).toBe('')
  })

  it('encodes literal Unicode, space, hash, percent and ID segments, with uppercase extension', async () => {
    queue(tokenResponse(), redirect(), pdfResponse())
    expect(await run(['--out', output, '--path', '/Folder space/Ár #%2e%2e.DOCX', '--drive-id', 'd/id'])).toBe(0)
    expect(seen[1].url).toBe('https://graph.microsoft.com/v1.0/drives/d%2Fid/root:/Folder%20space/%C3%81r%20%23%252e%252e.DOCX:/content?format=pdf')
  })

  it('accepts a direct PDF and a PDF larger than the documented 2 MB without a local cutoff', async () => {
    const large = Buffer.concat([pdf, Buffer.alloc(3_040_000)])
    queue(tokenResponse(), pdfResponse(large))
    expect(await run()).toBe(0)
    expect(seen).toHaveLength(2)
    expect(readFileSync(output)).toEqual(large)
  })

  it('follows additional HTTPS download redirects without forwarding authentication', async () => {
    queue(tokenResponse(), redirect(), redirect('https://cdn.example.test/file', 307), pdfResponse())
    expect(await run()).toBe(0)
    expect(seen).toHaveLength(4)
    for (const r of seen.slice(2)) {
      expect(new Headers(r.init.headers).has('authorization')).toBe(false)
      expect(r.init.credentials).toBe('omit')
    }
  })

  it.each(['', '/relative', 'http://download.example.test/f', 'https://user:pass@download.example.test/f', 'https://download.example.test/f#fragment', 'garbage'])('rejects unsafe or missing redirect %j and preserves the output', async location => {
    writeFileSync(output, 'old output')
    queue(tokenResponse(), redirect(location))
    expect(await run()).toBe(4)
    expect(seen).toHaveLength(2)
    expect(err).toBe('graph-office-convert: invalid download redirect\n')
    unchanged()
  })

  it('bounds redirect loops and leaves the old output intact', async () => {
    writeFileSync(output, 'old output')
    queue(tokenResponse(), ...Array.from({ length: 6 }, () => redirect()))
    expect(await run()).toBe(4)
    expect(seen).toHaveLength(7)
    expect(err).toContain('redirect limit exceeded')
    unchanged()
  })

  it.each([
    [403, 'access denied (HTTP 403); check application permissions and site grant'],
    [404, 'item not found (HTTP 404)'],
    [406, 'requested conversion format is unsupported (HTTP 406)'],
    [415, 'requested conversion format is unsupported (HTTP 415)'],
    [400, 'conversion request rejected (HTTP 400); source format may be unsupported'],
    [500, 'convert failed HTTP 500'],
  ])('reports conversion HTTP %s safely', async (status, message) => {
    writeFileSync(output, 'old output')
    queue(tokenResponse(), new Response(`${secret} ${bearer} ${signedUrl}`, { status: status as number }))
    expect(await run()).toBe(4)
    expect(err).toBe(`graph-office-convert: ${message}\n`)
    expect(seen).toHaveLength(2)
    unchanged()
  })

  it.each(['http', 'transport', 'malformed json', 'missing token'])('reports token %s failure without reflected values', async kind => {
    if (kind === 'http') queue(new Response(`${secret} ${signedUrl}`, { status: 401 }))
    if (kind === 'transport') queue(new Error(`${secret} ${signedUrl}`))
    if (kind === 'malformed json') queue(new Response('invalid json'))
    if (kind === 'missing token') queue(Response.json({ error_description: secret }))
    expect(await run()).toBe(3)
    expect(seen).toHaveLength(1)
    for (const sentinel of [secret, bearer, signedUrl]) expect(out + err).not.toContain(sentinel)
    expect(err).toMatch(/^graph-office-convert: token failed HTTP (401|200|unavailable)\n$/)
    expect(readdirSync(dir)).toEqual(['app-secret'])
  })

  it.each(['convert transport', 'download transport', 'download HTTP', 'body failure', 'HTML', 'empty'])('preserves the old output on %s failure', async kind => {
    writeFileSync(output, 'old output')
    const reflection = new Error(`${secret} ${bearer} ${signedUrl}`)
    if (kind === 'convert transport') queue(tokenResponse(), reflection)
    if (kind === 'download transport') queue(tokenResponse(), redirect(), reflection)
    if (kind === 'download HTTP') queue(tokenResponse(), redirect(), new Response(secret, { status: 500 }))
    if (kind === 'body failure') {
      const response = pdfResponse()
      vi.spyOn(response, 'arrayBuffer').mockRejectedValue(reflection)
      queue(tokenResponse(), redirect(), response)
    }
    if (kind === 'HTML') queue(tokenResponse(), new Response('<html>not a PDF</html>'))
    if (kind === 'empty') queue(tokenResponse(), new Response(''))
    expect(await run()).toBe(4)
    for (const sentinel of [secret, bearer, signedUrl]) expect(out + err).not.toContain(sentinel)
    unchanged()
  })

  it('refuses a differently cased secret-file alias in a case-insensitive filesystem stand-in', async () => {
    const secretPath = env.GRAPH_CLIENT_SECRET_FILE
    const alias = join(dir, 'APP-SECRET')
    const originalBytes = readFileSync(secretPath)
    const realLstat = fs.lstat
    const realRename = fs.rename
    // The stand-in maps lookups/rename targets exactly as a case-insensitive filesystem would.
    vi.spyOn(fs, 'lstat').mockImplementation(path => realLstat(path === alias ? secretPath : path))
    vi.spyOn(fs, 'rename').mockImplementation((source, destination) => realRename(source, destination === alias ? secretPath : destination))
    syncBuiltinESMExports()
    queue(tokenResponse(), pdfResponse())
    expect(await run(['--drive-id', 'd', '--item-id', 'i', '--out', alias])).toBe(2)
    expect(seen).toHaveLength(0)
    expect(readFileSync(secretPath)).toEqual(originalBytes)
  })

  it('cleans its temporary file after atomic rename failure, preserving the old PDF', async () => {
    writeFileSync(output, 'old output')
    queue(tokenResponse(), redirect(), pdfResponse())
    vi.spyOn(fs, 'rename').mockRejectedValue(new Error(secret))
    syncBuiltinESMExports()
    expect(await run()).toBe(4)
    expect(err).toBe('graph-office-convert: output failed\n')
    unchanged()
  })
})
