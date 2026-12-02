import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { linkSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

// The canonical PDF download: `downloadPdf` on the existing graph-files
// credentials/token/item addressing, plus the atomic local write. Everything
// is mocked HTTP + synthetic PDFs; no tenant authorization or rendering
// fidelity is claimed. The leading-dash and CLI parsing cases live in the
// parseGetArgs describe at the bottom (src/graph-files-cli-args.ts, the same
// helper scripts/graph-files.ts imports).

const dir = mkdtempSync(join(tmpdir(), 'graph-pdf-'))
const credsFile = join(dir, 'creds')
process.env.MARVEEN_MAIL_CREDS = credsFile

const PDF = Buffer.from('%PDF-1.7\nsynthetic document bytes\n%%EOF\n')
const BEARER = 'synthetic-bearer'
const SECRET = 'synthetic-secret'
const SIGNED = 'https://download.example.test/f?sig=synthetic-signed-value'

writeFileSync(
  credsFile,
  ['TENANT_ID=t', 'CLIENT_ID=c', `CLIENT_SECRET=${SECRET}`, 'MAILBOX=ugynok@example.test'].join('\n'),
)

type Mod = typeof import('../graph-files.js')
type Client = typeof import('../graph-client.js')
type CliArgs = typeof import('../graph-files-cli-args.js')
let m: Mod
let client: Client
let cliArgs: CliArgs
const calls: Array<{ url: string; init: RequestInit }> = []
let tokenCalls = 0
let baseFetch: (url: string | URL, init?: RequestInit) => Promise<Response>

const isTokenUrl = (url: string | URL) => String(url).includes('login.microsoftonline.com')

const tokenResponse = () => new Response(JSON.stringify({ access_token: BEARER, expires_in: 3600 }), { status: 200 })
const bodyRes = (b: Buffer) => new Response(b as Uint8Array<ArrayBuffer>)
const redirect = (location = SIGNED, status = 302) => new Response(null, { status, headers: { Location: location } })
const queue = (...steps: Array<Promise<Response> | Response>) => {
  const list = [...steps]
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL, init: RequestInit = {}) => {
      calls.push({ url: String(url), init })
      if (isTokenUrl(url)) tokenCalls++
      const next = list.shift()
      if (!next) throw new Error(`unexpected request: ${url}`)
      return next instanceof Promise ? await next : next
    }),
  )
}

beforeAll(async () => {
  client = await import('../graph-client.js')
  m = await import('../graph-files.js')
  cliArgs = await import('../graph-files-cli-args.js')
  baseFetch = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    if (isTokenUrl(url)) {
      tokenCalls++
      return tokenResponse()
    }
    throw new Error(`unexpected request: ${url}`)
  }
  vi.stubGlobal('fetch', baseFetch)
})

afterEach(() => {
  calls.length = 0
  tokenCalls = 0
  vi.stubGlobal('fetch', baseFetch)
  vi.restoreAllMocks()
  vi.useRealTimers()
})

// Fresh token state per test: every downloadPdf case below must decide for
// itself whether a token request happens, and assert on exactly that.
beforeEach(() => {
  client?.resetGraphCaches()
})

afterAll(() => {
  vi.unstubAllGlobals()
  rmSync(dir, { recursive: true, force: true })
})

const graphUrl = () => calls.map((c) => c.url).find((u) => u.includes(client.GRAPH_BASE))

describe('downloadPdf: addressing and the shared credential path', () => {
  it('mints via the shared getToken, encodes Unicode/spaces segment by segment, sends format=pdf', async () => {
    queue(tokenResponse(), redirect(), bodyRes(PDF))
    const bytes = await m.downloadPdf('Jelentesek/Ár riport.docx')
    expect(Buffer.from(bytes)).toEqual(PDF)
    expect(tokenCalls).toBe(1)
    expect(calls).toHaveLength(3)
    expect(graphUrl()).toBe(
      `${client.GRAPH_BASE}/users/ugynok%40example.test/drive/root:/Jelentesek/${encodeURIComponent('Ár riport.docx')}:/content?format=pdf`,
    )
    const graphReq = calls[1]
    expect(graphReq.init.redirect).toBe('manual')
    expect(new Headers(graphReq.init.headers).get('authorization')).toBe(`Bearer ${BEARER}`)
    expect(new Headers(graphReq.init.headers).get('accept')).toBe('application/pdf')
    // The signed URL gets a fresh unauthenticated GET: no bearer, no cookies.
    const signedReq = calls[2]
    expect(signedReq.url).toBe(SIGNED)
    expect(signedReq.init.redirect).toBe('manual')
    expect(signedReq.init.credentials).toBe('omit')
    expect(new Headers(signedReq.init.headers).has('authorization')).toBe(false)
    expect(new Headers(signedReq.init.headers).has('cookie')).toBe(false)
    expect(signedReq.init.body).toBeUndefined()
    expect(new Headers(graphReq.init.headers).has('cookie')).toBe(false)
  })

  it('follows every redirect status (301/302/303/307/308) without forwarding credentials', async () => {
    queue(
      tokenResponse(),
      redirect('https://a.example.test/f', 301),
      redirect('https://b.example.test/f', 303),
      redirect('https://c.example.test/f', 307),
      redirect('https://d.example.test/f', 308),
      redirect('https://e.example.test/f', 302),
      bodyRes(PDF),
    )
    const bytes = await m.downloadPdf('riport.docx')
    expect(Buffer.from(bytes)).toEqual(PDF)
    expect(calls).toHaveLength(7)
    for (const hop of calls.slice(2)) {
      expect(new Headers(hop.init.headers).has('authorization')).toBe(false)
      expect(hop.init.credentials).toBe('omit')
      expect(hop.init.redirect).toBe('manual')
    }
    // Only the first request carries the bearer.
    expect(new Headers(calls[0].init.headers).has('authorization')).toBe(false)
    expect(new Headers(calls[1].init.headers).get('authorization')).toBe(`Bearer ${BEARER}`)
  })

  it('refuses a sixth redirect hop', async () => {
    queue(tokenResponse(), ...Array.from({ length: 6 }, () => redirect()))
    await expect(m.downloadPdf('riport.docx')).rejects.toThrowError(/redirect limit/)
    expect(calls).toHaveLength(7) // token + graph + 5 followed hops; the 6th is refused
  })

  it.each([
    '',
    '   ',
    '/relative/path',
    'http://download.example.test/f',
    'https://user:pass@download.example.test/f',
    'https://download.example.test/f#fragment',
    'garbage-not-a-url',
  ])('refuses unsafe redirect target %j without fetching it', async (location) => {
    queue(tokenResponse(), redirect(location))
    await expect(m.downloadPdf('riport.docx')).rejects.toThrowError(/invalid download redirect/)
    expect(calls).toHaveLength(2)
  })

  it.each([
    [403, 'HTTP 403'],
    [404, 'HTTP 404'],
    [406, 'HTTP 406'],
    [415, 'HTTP 415'],
    [400, 'HTTP 400'],
    [500, 'HTTP 500'],
  ])('reports HTTP %s status-only, never reflecting the response body', async (status, needle) => {
    queue(tokenResponse(), new Response(`${SECRET} ${BEARER} ${SIGNED}`, { status: status as number }))
    const caught: unknown = await m.downloadPdf('riport.docx').catch((e: unknown) => e)
    expect(caught instanceof Error).toBe(true)
    const err = caught as Error
    expect(err.message).toContain(needle)
    expect(err.message).not.toContain(SECRET)
    expect(err.message).not.toContain(BEARER)
    expect(err.message).not.toContain(SIGNED)
    expect(calls).toHaveLength(2)
  })

  it('rejects a response whose first 1024 bytes have no %PDF- header', async () => {
    queue(tokenResponse(), new Response('<html>not a pdf</html>'))
    await expect(m.downloadPdf('riport.docx')).rejects.toThrowError(/nem PDF/)
    expect(calls).toHaveLength(2)
  })

  it('accepts a PDF whose header starts after byte 0 but within the first 1024', async () => {
    const padded = Buffer.concat([Buffer.alloc(1000, 0x20), PDF])
    queue(tokenResponse(), bodyRes(padded))
    expect(Buffer.from(await m.downloadPdf('riport.docx'))).toEqual(padded)
  })

  it('keeps the received bytes exactly', async () => {
    const odd = Buffer.concat([Buffer.from('%PDF-'), Buffer.from([0x00, 0x01, 0xff]), Buffer.from('\n%%EOF')])
    queue(tokenResponse(), bodyRes(odd))
    expect(Buffer.from(await m.downloadPdf('riport.docx'))).toEqual(odd)
  })

  it('aborts a hung first Graph request deterministically under fake timers', async () => {
    vi.useFakeTimers()
    const seen: Array<AbortSignal | null | undefined> = []
    const hangRequest = (url: string | URL, init: RequestInit) => {
      seen.push(init.signal)
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
      })
    }
    vi.stubGlobal('fetch', vi.fn(hangRequest))
    const hungAssert = expect(m.downloadPdf('riport.docx')).rejects.toThrowError(/timeout/)
    await vi.advanceTimersByTimeAsync(client.UPLOAD_TIMEOUT + 1000)
    await hungAssert
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((s) => s instanceof AbortSignal)).toBe(true)
    expect(seen.every((s) => s?.aborted)).toBe(true)
  })

  it('aborts a stalled first Graph body after the headers resolved', async () => {
    vi.useFakeTimers()
    const seen: Array<AbortSignal | null | undefined> = []
    const stallBody = async (url: string | URL, init: RequestInit) => {
      calls.push({ url: String(url), init })
      if (isTokenUrl(url)) {
        tokenCalls++
        return tokenResponse()
      }
      seen.push(init.signal)
      const res = bodyRes(PDF)
      const sig = init.signal
      res.arrayBuffer = () =>
        new Promise<ArrayBuffer>((_, reject) => {
          sig?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
        })
      return res
    }
    vi.stubGlobal('fetch', vi.fn(stallBody))
    const stalledAssert = expect(m.downloadPdf('riport.docx')).rejects.toThrowError(/timeout/)
    await vi.advanceTimersByTimeAsync(client.UPLOAD_TIMEOUT + 1000)
    await stalledAssert
    // Exactly one Graph hop; the body read ran on a live abortable signal that
    // the timeout actually aborted.
    expect(seen.length).toBe(1)
    expect(seen[0]).toBeInstanceOf(AbortSignal)
    expect(seen[0]?.aborted).toBe(true)
  })

  it('aborts a stalled unauthenticated storage body too', async () => {
    vi.useFakeTimers()
    let storageSignal: AbortSignal | null | undefined
    const stallStorage = async (url: string | URL, init: RequestInit) => {
      calls.push({ url: String(url), init })
      if (isTokenUrl(url)) {
        tokenCalls++
        return tokenResponse()
      }
      if (String(url).includes(client.GRAPH_BASE)) return redirect()
      if (String(url) !== SIGNED) throw new Error(`unexpected request: ${url}`)
      storageSignal = init.signal
      const res = bodyRes(PDF)
      const sig = init.signal
      res.arrayBuffer = () =>
        new Promise<ArrayBuffer>((_, reject) => {
          sig?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
        })
      return res
    }
    vi.stubGlobal('fetch', vi.fn(stallStorage))
    const stalledAssert = expect(m.downloadPdf('riport.docx')).rejects.toThrowError(/timeout/)
    await vi.advanceTimersByTimeAsync(client.UPLOAD_TIMEOUT + 1000)
    await stalledAssert
    expect(storageSignal).toBeInstanceOf(AbortSignal)
    expect(storageSignal?.aborted).toBe(true)
    // Storage hop: unauthenticated request shape.
    expect(new Headers(calls[1].init.headers).has('authorization')).toBe(false)
    expect(calls[1].init.credentials).toBe('omit')
  })

  it('a pre-aborted external signal aborts the hop before any body is read', async () => {
    const ac = new AbortController()
    ac.abort()
    // fetch honours an already-aborted signal the way undici does: immediate
    // AbortError, no response.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL, init: RequestInit = {}) => {
        calls.push({ url: String(url), init })
        if (isTokenUrl(url)) {
          tokenCalls++
          return tokenResponse()
        }
        if (init.signal?.aborted) throw new DOMException('This operation was aborted', 'AbortError')
        throw new Error(`unexpected request: ${url}`)
      }),
    )
    await expect(m.downloadPdf('riport.docx', 'onedrive', ac.signal)).rejects.toThrowError(/timeout/)
    // Only the token mint happened: no Graph content fetch, no body read.
    expect(calls).toHaveLength(1)
    expect(tokenCalls).toBe(1)
  })
})

describe('downloadPdf: transport/body errors never echo URLs or secrets', () => {
  const poisonous = new Error(`boom ${SIGNED} ${SECRET} ${BEARER}`)

  const assertSanitized = async (p: Promise<Buffer>): Promise<void> => {
    const caught: unknown = await p.catch((e: unknown) => e)
    expect(caught instanceof Error).toBe(true)
    const err = caught as Error
    expect(err.message).not.toContain(SIGNED)
    expect(err.message).not.toContain(SECRET)
    expect(err.message).not.toContain(BEARER)
    expect(err.message).toContain('graph-files')
  }

  const bodyRejecting = (target: 'graph' | 'storage') =>
    async (url: string | URL, init: RequestInit): Promise<Response> => {
      calls.push({ url: String(url), init })
      if (isTokenUrl(url)) {
        tokenCalls++
        return tokenResponse()
      }
      if (target === 'graph') {
        if (!String(url).includes(client.GRAPH_BASE)) throw new Error(`unexpected request: ${url}`)
        const res = bodyRes(PDF)
        res.arrayBuffer = () => Promise.reject(poisonous)
        return res
      }
      if (String(url).includes(client.GRAPH_BASE)) return redirect()
      if (String(url) !== SIGNED) throw new Error(`unexpected request: ${url}`)
      const res = bodyRes(PDF)
      res.arrayBuffer = () => Promise.reject(poisonous)
      return res
    }

  it('wraps a first Graph fetch failure', async () => {
    queue(tokenResponse(), Promise.reject(poisonous))
    await assertSanitized(m.downloadPdf('riport.docx'))
    expect(calls).toHaveLength(2)
  })

  it('wraps a storage fetch failure', async () => {
    queue(tokenResponse(), redirect(), Promise.reject(poisonous))
    await assertSanitized(m.downloadPdf('riport.docx'))
    expect(calls).toHaveLength(3)
  })

  it('wraps a rejected first Graph body', async () => {
    vi.stubGlobal('fetch', vi.fn(bodyRejecting('graph')))
    await assertSanitized(m.downloadPdf('riport.docx'))
  })

  it('wraps a rejected storage body', async () => {
    vi.stubGlobal('fetch', vi.fn(bodyRejecting('storage')))
    await assertSanitized(m.downloadPdf('riport.docx'))
  })
})

describe('downloadPdf: folder mode', () => {
  const FOLDER_CREDS = `${readFileSync(credsFile, 'utf-8')}\nSHAREPOINT_DRIVE_ID=b!drive\nSHAREPOINT_FOLDERS=Beszerzes:01AAA\n`

  beforeEach(() => {
    writeFileSync(credsFile, FOLDER_CREDS)
    client.resetGraphCaches()
  })

  afterAll(() => {
    writeFileSync(
      credsFile,
      ['TENANT_ID=t', 'CLIENT_ID=c', `CLIENT_SECRET=${SECRET}`, 'MAILBOX=ugynok@example.test'].join('\n'),
    )
    client.resetGraphCaches()
  })

  it('addresses a matching path through the folder item id and the configured drive id', async () => {
    queue(tokenResponse(), bodyRes(PDF))
    await m.downloadPdf('Beszerzes/Ár riport.docx', 'sharepoint')
    expect(graphUrl()).toBe(
      `${client.GRAPH_BASE}/drives/b!drive/items/01AAA:/${encodeURIComponent('Ár riport.docx')}:/content?format=pdf`,
    )
  })

  it('refuses an outside path locally: no token acquisition, no Graph call', async () => {
    await expect(m.downloadPdf('Penzugy/x.pdf', 'sharepoint')).rejects.toThrowError(/Beszerzes/)
    expect(calls).toHaveLength(0)
    expect(tokenCalls).toBe(0)
  })

  it('refuses a dot-segment path locally before any request', async () => {
    await expect(m.downloadPdf('Beszerzes/../01CCC', 'sharepoint')).rejects.toThrowError(/"\.\."/)
    expect(calls).toHaveLength(0)
  })
})

describe('savePdfDownload (atomic local output)', () => {
  let outDir: string
  beforeEach(() => {
    outDir = mkdtempSync(join(tmpdir(), 'graph-pdf-out-'))
  })
  afterEach(() => {
    rmSync(outDir, { recursive: true, force: true })
  })

  it('writes exact bytes atomically with mode 0600 and leaves no temp file', async () => {
    const out = await m.savePdfDownload(outDir, 'riport.docx', PDF)
    expect(out).toBe(join(outDir, 'riport.pdf'))
    expect(readFileSync(out)).toEqual(PDF)
    expect((await fs.stat(out)).mode & 0o777).toBe(0o600)
    expect(readdirSync(outDir).filter((n) => n.includes('.tmp'))).toEqual([])
  })

  it('refuses a directory destination', async () => {
    mkdirSync(join(outDir, 'riport.pdf'))
    await expect(m.savePdfDownload(outDir, 'riport.docx', PDF)).rejects.toThrowError(/sima fajl/)
  })

  it('refuses a symlink destination', async () => {
    symlinkSync(credsFile, join(outDir, 'riport.pdf'))
    await expect(m.savePdfDownload(outDir, 'riport.docx', PDF)).rejects.toThrowError(/sima fajl/)
    expect(readFileSync(credsFile, 'utf-8')).toContain(SECRET)
  })

  it('refuses a hard link to the shared credential file (same inode)', async () => {
    linkSync(credsFile, join(outDir, 'riport.pdf'))
    await expect(m.savePdfDownload(outDir, 'riport.docx', PDF)).rejects.toThrowError(/hitelesitesti/)
    expect(readFileSync(credsFile, 'utf-8')).toContain(SECRET)
    expect(readdirSync(outDir).filter((n) => n.includes('.tmp'))).toEqual([])
  })

  it('refuses the credential file itself as the destination (same path)', async () => {
    // A source named like the creds file yields exactly the creds path as the
    // output name (pdfFilename keeps 'creds.pdf' as 'creds.pdf').
    await expect(m.savePdfDownload(dirname(credsFile), 'creds.pdf', PDF)).rejects.toThrowError(/hitelesitesti/)
    expect(readFileSync(credsFile, 'utf-8')).toContain(SECRET)
    expect(readdirSync(dirname(credsFile)).filter((n) => n.includes('.tmp'))).toEqual([])
  })

  it('cleans its temp file and preserves the old output when the rename fails', async () => {
    const existing = join(outDir, 'riport.pdf')
    writeFileSync(existing, 'old output')
    vi.spyOn(fs, 'rename').mockRejectedValue(new Error(SECRET))
    syncBuiltinESMExports()
    try {
      await expect(m.savePdfDownload(outDir, 'riport.docx', PDF)).rejects.toThrow()
    } finally {
      vi.spyOn(fs, 'rename').mockRestore()
      syncBuiltinESMExports()
    }
    expect(readFileSync(existing, 'utf-8')).toBe('old output')
    expect(readdirSync(outDir).filter((n) => n.includes('.tmp'))).toEqual([])
  })

  it('keeps output inside the download directory after a symlinked dir resolves', async () => {
    const real = mkdtempSync(join(tmpdir(), 'graph-pdf-real-'))
    const link = join(outDir, 'link')
    symlinkSync(real, link)
    const out = await m.savePdfDownload(link, 'riport.docx', PDF)
    expect(out.startsWith(real)).toBe(true)
    expect(readFileSync(out)).toEqual(PDF)
    rmSync(real, { recursive: true, force: true })
  })
})

describe('parseGetArgs (src/graph-files-cli-args.ts, used by scripts/graph-files.ts)', () => {
  it('parses the plain path', () => {
    expect(cliArgs.parseGetArgs(['mappa/riport.docx'])).toEqual({ path: 'mappa/riport.docx', pdf: false })
  })

  it('treats --pdf and --sharepoint as booleans that never eat a filename', () => {
    expect(cliArgs.parseGetArgs(['--pdf', 'riport.docx', '--sharepoint'])).toEqual({
      path: 'riport.docx',
      pdf: true,
    })
    expect(cliArgs.parseGetArgs(['riport.docx', '--pdf'])).toEqual({ path: 'riport.docx', pdf: true })
  })

  it('supports -- for a filename starting with a dash', () => {
    expect(cliArgs.parseGetArgs(['--pdf', '--', '-weird.docx'])).toEqual({ path: '-weird.docx', pdf: true })
    expect(cliArgs.parseGetArgs(['--', '--double-dash'])).toEqual({ path: '--double-dash', pdf: false })
    // After --, every argument is literal: a second one is still too many paths.
    expect(() => cliArgs.parseGetArgs(['--pdf', '--', '-x', '--pdf'])).toThrowError(/egy tavoli/)
  })

  it('refuses unknown options, duplicate paths and a missing path', () => {
    expect(() => cliArgs.parseGetArgs(['--wat', 'x'])).toThrowError(/ismeretlen/)
    expect(() => cliArgs.parseGetArgs(['a.docx', 'b.docx'])).toThrowError(/egy tavoli/)
    expect(() => cliArgs.parseGetArgs(['--pdf'])).toThrowError(/remote path/)
    expect(() => cliArgs.parseGetArgs(['   '])).toThrowError(/remote path/)
  })
})
