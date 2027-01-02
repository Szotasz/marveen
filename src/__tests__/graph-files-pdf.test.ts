import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  linkSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { logger } from '../logger.js'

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

  // The status is known from the headers alone: an error response's body is
  // untrusted and may never arrive. A throwing body stands in for a stalled one
  // deterministically, and must not be touched at all.
  const unreadable403 = () => {
    const res = new Response('synthetic error body', { status: 403 })
    const bodySpy = vi.fn(() => Promise.reject(new Error('synthetic-error-body-must-not-be-read')))
    res.arrayBuffer = bodySpy as typeof res.arrayBuffer
    return { res, bodySpy }
  }

  it('reports a Graph 403 without reading the error body', async () => {
    const { res, bodySpy } = unreadable403()
    queue(tokenResponse(), res)
    await expect(m.downloadPdf('riport.docx')).rejects.toThrowError(/HTTP 403/)
    expect(bodySpy).toHaveBeenCalledTimes(0)
    expect(calls).toHaveLength(2)
  })

  it('reports a storage 403 without reading the error body', async () => {
    const { res, bodySpy } = unreadable403()
    queue(tokenResponse(), redirect(), res)
    await expect(m.downloadPdf('riport.docx')).rejects.toThrowError(/HTTP 403/)
    expect(bodySpy).toHaveBeenCalledTimes(0)
    expect(calls).toHaveLength(3)
  })

  it('rejects a response whose first 1024 bytes have no %PDF- header', async () => {
    queue(tokenResponse(), new Response('<html>not a pdf</html>'))
    await expect(m.downloadPdf('riport.docx')).rejects.toThrowError(/not PDF/)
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
    const graphUrls: string[] = []
    const hangRequest = (url: string | URL, init: RequestInit) => {
      if (isTokenUrl(url)) {
        tokenCalls++
        return Promise.resolve(tokenResponse())
      }
      graphUrls.push(String(url))
      expect(String(url).includes(client.GRAPH_BASE)).toBe(true)
      seen.push(init.signal)
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
      })
    }
    vi.stubGlobal('fetch', vi.fn(hangRequest))
    const hungAssert = expect(m.downloadPdf('riport.docx')).rejects.toThrowError(/timeout/)
    await vi.advanceTimersByTimeAsync(client.UPLOAD_TIMEOUT + 1000)
    // The hung hop must be the Graph request, not the token mint.
    expect(tokenCalls).toBe(1)
    expect(graphUrls).toEqual([expect.stringContaining(client.GRAPH_BASE)])
    expect(seen.length).toBe(1)
    expect(seen[0]).toBeInstanceOf(AbortSignal)
    expect(seen[0]?.aborted).toBe(true)
    await hungAssert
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
    // Positive control: the authorized hop is the Graph request and it did
    // carry the bearer (calls[0] is the token mint, not a Graph call).
    const graphCalls = calls.filter((c) => c.url.includes(client.GRAPH_BASE))
    expect(graphCalls).toHaveLength(1)
    expect(graphCalls[0].init.credentials).not.toBe('omit')
    expect(new Headers(graphCalls[0].init.headers).get('authorization')).toBe(`Bearer ${BEARER}`)
    // The storage request is found BY ITS SIGNED URL, never by position.
    const storageCalls = calls.filter((c) => c.url === SIGNED)
    expect(storageCalls).toHaveLength(1)
    expect(storageCalls[0].init.redirect).toBe('manual')
    expect(storageCalls[0].init.credentials).toBe('omit')
    expect(new Headers(storageCalls[0].init.headers).has('authorization')).toBe(false)
    expect(new Headers(storageCalls[0].init.headers).has('cookie')).toBe(false)
    expect(storageCalls[0].init.signal).toBe(storageSignal)
    expect(tokenCalls).toBe(1)
  })

  it('a pre-aborted external signal reaches the Graph hop already aborted, and no body is read', async () => {
    const ac = new AbortController()
    ac.abort()
    let bodyReads = 0
    // fetch is invoked with the already-aborted signal and honours it the way
    // undici does: immediate AbortError, no response, no network.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL, init: RequestInit = {}) => {
        calls.push({ url: String(url), init })
        if (isTokenUrl(url)) {
          tokenCalls++
          return tokenResponse()
        }
        if (init.signal?.aborted) throw new DOMException('This operation was aborted', 'AbortError')
        const res = bodyRes(PDF)
        res.arrayBuffer = () => {
          bodyReads++
          return Promise.resolve(PDF.buffer.slice(0) as ArrayBuffer)
        }
        return res
      }),
    )
    await expect(m.downloadPdf('riport.docx', 'onedrive', ac.signal)).rejects.toThrowError(/timeout/)
    // Exactly one token mint and exactly one Graph request, found by URL.
    expect(tokenCalls).toBe(1)
    const graphCalls = calls.filter((c) => c.url.includes(client.GRAPH_BASE))
    expect(graphCalls).toHaveLength(1)
    // The Graph request was handed a signal that was ALREADY aborted, so it
    // could not proceed to a body; nothing was read on any path.
    const graphSignal = graphCalls[0].init.signal
    expect(graphSignal).toBeInstanceOf(AbortSignal)
    expect(graphSignal?.aborted).toBe(true)
    expect(bodyReads).toBe(0)
    expect(calls.filter((c) => c.url === SIGNED)).toHaveLength(0)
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

describe('downloadPdf: transport errors become FIXED messages (no message, code or name passthrough)', () => {
  // An Error's message and code are writable by anyone, and a low-level error
  // can carry the signed URL: neither may survive, not even when the message
  // is dressed up as one of this module's own diagnostics.
  const TOKEN_SECRET_SENTINEL = 'synthetic_token_secret_9f3a'
  const LEAKS = [SIGNED, SECRET, BEARER, 'synthetic-signed-value', TOKEN_SECRET_SENTINEL]
  const withCode = (e: Error, code: string) => {
    Object.assign(e, { code })
    return e
  }
  const injected: Array<[string, () => unknown]> = [
    ['message disguised as an own graph-files diagnostic', () => new Error(`graph-files: ${SIGNED} ${SECRET} ${BEARER}`)],
    ['errno code carrying the sentinels', () => withCode(new Error('fetch failed'), `${SIGNED} ${SECRET} ${BEARER}`)],
    ['message and errno code both carrying the sentinels', () => withCode(new Error(`graph-files: ${SIGNED}`), SECRET)],
    ['abort name on an error whose message carries the sentinels', () => {
      const e = new Error(`This operation was aborted ${SIGNED} ${SECRET}`)
      e.name = 'AbortError'
      return withCode(e, BEARER)
    }],
    ['Error name dressed up as a graph-files diagnostic', () => {
      const e = new Error(`${SIGNED} ${SECRET}`)
      e.name = `graph-files: ${BEARER}`
      return e
    }],
    ['a non-Error throw carrying the sentinels', () => ({ message: `graph-files: ${SIGNED}`, code: SECRET })],
  ]

  const rejectingFetch = (target: 'graph' | 'storage', make: () => unknown) =>
    async (url: string | URL, init: RequestInit): Promise<Response> => {
      calls.push({ url: String(url), init })
      if (isTokenUrl(url)) {
        tokenCalls++
        return tokenResponse()
      }
      const isGraph = String(url).includes(client.GRAPH_BASE)
      if (target === 'graph') {
        if (!isGraph) throw new Error(`unexpected request: ${url}`)
      } else {
        if (isGraph) return redirect()
        if (String(url) !== SIGNED) throw new Error(`unexpected request: ${url}`)
      }
      throw make()
    }

  const bodyRejectingWith = (target: 'graph' | 'storage', make: () => unknown) =>
    async (url: string | URL, init: RequestInit): Promise<Response> => {
      calls.push({ url: String(url), init })
      if (isTokenUrl(url)) {
        tokenCalls++
        return tokenResponse()
      }
      const isGraph = String(url).includes(client.GRAPH_BASE)
      const res = bodyRes(PDF)
      res.arrayBuffer = () => Promise.reject(make())
      if (target === 'graph') {
        if (!isGraph) throw new Error(`unexpected request: ${url}`)
        return res
      }
      if (isGraph) return redirect()
      if (String(url) !== SIGNED) throw new Error(`unexpected request: ${url}`)
      return res
    }

  const LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const

  const catchFixed = async (
    p: Promise<Buffer>,
    expected: 'timeout' | 'generic',
  ): Promise<void> => {
    const logSpies = LOG_LEVELS.map((level) => vi.spyOn(logger, level))
    let caught: unknown
    try {
      caught = await p.catch((e: unknown) => e)
    } finally {
      const logged = logSpies.flatMap((spy) => spy.mock.calls.flat())
      logSpies.forEach((spy) => spy.mockRestore())
      // The original exception is never logged either (not nested in a log
      // record, not as an Error argument).
      const text = JSON.stringify(logged, (_key, value: unknown) =>
        value instanceof Error ? { name: value.name, message: value.message, code: (value as { code?: unknown }).code } : value,
      )
      expect(logged.some((entry) => entry instanceof Error)).toBe(false)
      for (const leak of LEAKS) expect(text).not.toContain(leak)
    }
    expect(caught).toBeInstanceOf(Error)
    const err = caught as Error & { code?: unknown }
    const message = err.message
    for (const leak of LEAKS) expect(message).not.toContain(leak)
    expect(err.code).toBeUndefined()
    expect(message).toBe(expected === 'timeout' ? m.PDF_TIMEOUT_MESSAGE : m.PDF_TRANSPORT_MESSAGE)
  }

  for (const [label, make] of injected) {
    const expected = label.startsWith('abort name') ? 'timeout' : 'generic'
    it(`Graph fetch: ${label}`, async () => {
      vi.stubGlobal('fetch', vi.fn(rejectingFetch('graph', make)))
      await catchFixed(m.downloadPdf('riport.docx'), expected)
      expect(calls).toHaveLength(2)
    })
    it(`storage fetch: ${label}`, async () => {
      vi.stubGlobal('fetch', vi.fn(rejectingFetch('storage', make)))
      await catchFixed(m.downloadPdf('riport.docx'), expected)
      expect(calls).toHaveLength(3)
    })
    it(`Graph body: ${label}`, async () => {
      vi.stubGlobal('fetch', vi.fn(bodyRejectingWith('graph', make)))
      await catchFixed(m.downloadPdf('riport.docx'), expected)
      expect(calls).toHaveLength(2)
    })
    it(`storage body: ${label}`, async () => {
      vi.stubGlobal('fetch', vi.fn(bodyRejectingWith('storage', make)))
      await catchFixed(m.downloadPdf('riport.docx'), expected)
      expect(calls).toHaveLength(3)
    })
  }

  // No separate token flow: graphFetch's own getToken mints inside pdfHop, so
  // even the plain invalid_client status is reduced (never passed through).

  // The token mint shares the boundary: NOTHING a token-endpoint fetch, body
  // or status can carry passes through; all of it is reduced the same way,
  // whatever the error-body string looks like.
  const tokenSteps: Array<[string, () => Promise<Response>, 'generic' | 'timeout']> = [
    ['plain invalid_client status', async () => new Response(JSON.stringify({ error: 'invalid_client' }), { status: 401 }), 'generic'],
    ['fetch error dressed as an own diagnostic', async () => { throw new Error(`graph-files: ${SIGNED} ${SECRET}`) }, 'generic'],
    ['fetch error whose errno code carries the sentinels', async () => { throw withCode(new Error('fetch failed'), `${SIGNED} ${BEARER}`) }, 'generic'],
    ['token-endpoint timeout', async () => { throw new DOMException(`aborted ${SIGNED}`, 'AbortError') }, 'timeout'],
    ['unparsable token body', async () => new Response(`${SIGNED} not json`, { status: 200 }), 'generic'],
    ['error body whose code field echoes a signed URL', async () => new Response(JSON.stringify({ error: `invalid_client ${SIGNED}` }), { status: 401 }), 'generic'],
    ['error body whose code field is a plain secret sentinel', async () => new Response(JSON.stringify({ error: TOKEN_SECRET_SENTINEL }), { status: 401 }), 'generic'],
    ['status-only own diagnostic dressed as a token failure', async () => { throw new Error('graph-files: token request failed (401 invalid_client)') }, 'generic'],
  ]
  it.each(tokenSteps)('token mint: %s becomes a fixed message', async (_label, step, expected) => {
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init: RequestInit = {}) => {
      calls.push({ url: String(url), init })
      if (!isTokenUrl(url)) throw new Error(`unexpected request: ${url}`)
      return step()
    }))
    // Control: this step really does put the plain secret sentinel on the
    // wire in the token endpoint's JSON error, where a pass-through regex
    // would have accepted it as a "short error code" and leaked it.
    const wire = await step().catch(() => null)
    if (_label === 'error body whose code field is a plain secret sentinel') {
      expect(wire).not.toBeNull()
      expect(await wire!.text()).toContain(TOKEN_SECRET_SENTINEL)
    }
    await catchFixed(m.downloadPdf('riport.docx'), expected)
    expect(calls).toHaveLength(1)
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

describe('downloadPdf: SharePoint resolution failures', () => {
  it('does not expose metadata error bodies before the conversion hop', async () => {
    const original = readFileSync(credsFile)
    try {
      writeFileSync(credsFile, original + '\nSHAREPOINT_SITE=example.sharepoint.com:/sites/Synthetic\n')
      client.resetGraphCaches()
      queue(tokenResponse(), new Response(SECRET + SIGNED, { status: 403 }))
      await expect(m.downloadPdf('report.docx', 'sharepoint')).rejects.toThrow(m.PDF_TRANSPORT_MESSAGE)
      expect(calls).toHaveLength(2)
    } finally { writeFileSync(credsFile, original); client.resetGraphCaches() }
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
    // savePdfDownload writes under the realpath of the download dir; on macOS tmpdir() is /var, a link to /private/var.
    expect(out).toBe(join(realpathSync(outDir), 'riport.pdf'))
    expect(readFileSync(out)).toEqual(PDF)
    expect((await fs.stat(out)).mode & 0o777).toBe(0o600)
    expect(readdirSync(outDir).filter((n) => n.includes('.tmp'))).toEqual([])
  })

  it('refuses a directory destination', async () => {
    mkdirSync(join(outDir, 'riport.pdf'))
    await expect(m.savePdfDownload(outDir, 'riport.docx', PDF)).rejects.toThrowError(/regular file/)
  })

  it('refuses a symlink destination', async () => {
    // The symlink target is an ordinary, NON-credential file: the inode guard
    // must not fire here, so the refusal is the not-a-regular-file one.
    const otherDir = mkdtempSync(join(tmpdir(), 'graph-pdf-sentinel-'))
    try {
      const sentinel = join(otherDir, 'sentinel.txt')
      writeFileSync(sentinel, 'plain sentinel, not a credential')
      symlinkSync(sentinel, join(outDir, 'riport.pdf'))
      await expect(m.savePdfDownload(outDir, 'riport.docx', PDF)).rejects.toThrowError(/regular file/)
      expect(readFileSync(sentinel, 'utf-8')).toBe('plain sentinel, not a credential')
      expect(lstatSync(join(outDir, 'riport.pdf')).isSymbolicLink()).toBe(true)
      expect(readdirSync(otherDir)).toEqual(['sentinel.txt'])
      expect(readdirSync(outDir).filter((n) => n.includes('.tmp'))).toEqual([])
    } finally {
      rmSync(otherDir, { recursive: true, force: true })
    }
  })

  it('refuses a hard link to the shared credential file (same inode)', async () => {
    linkSync(credsFile, join(outDir, 'riport.pdf'))
    await expect(m.savePdfDownload(outDir, 'riport.docx', PDF)).rejects.toThrowError(/credential/)
    expect(readFileSync(credsFile, 'utf-8')).toContain(SECRET)
    expect(readdirSync(outDir).filter((n) => n.includes('.tmp'))).toEqual([])
  })

  // The module under test reads MARVEEN_MAIL_CREDS once, at import. Pointing
  // it at a synthetic `creds.pdf` needs fresh modules; env and modules are
  // restored in finally so no later test sees the substitute.
  const CREDS_PDF_BYTES = Buffer.from(
    ['TENANT_ID=t2', 'CLIENT_ID=c2', `CLIENT_SECRET=${SECRET}`, 'MAILBOX=ugynok@example.test'].join('\n'),
  )

  const withCredsPdfModule = async (run: (fresh: Mod, freshClient: Client, credsPdf: string) => Promise<void>) => {
    const envName = 'MARVEEN_MAIL_CREDS'
    const hadEnv = Object.prototype.hasOwnProperty.call(process.env, envName)
    const prevEnv = process.env[envName]
    const credsDir = mkdtempSync(join(tmpdir(), 'graph-pdf-creds-'))
    const credsPdf = join(credsDir, 'creds.pdf')
    writeFileSync(credsPdf, CREDS_PDF_BYTES, { mode: 0o600 })
    try {
      process.env[envName] = credsPdf
      vi.resetModules()
      const freshClient = await import('../graph-client.js')
      const fresh = await import('../graph-files.js')
      await run(fresh, freshClient, credsPdf)
    } finally {
      // Back to the shared fixture: env, then fresh modules built from it.
      if (hadEnv) process.env[envName] = prevEnv
      else delete process.env[envName]
      vi.resetModules()
      client = await import('../graph-client.js')
      m = await import('../graph-files.js')
      cliArgs = await import('../graph-files-cli-args.js')
      client.resetGraphCaches()
      rmSync(credsDir, { recursive: true, force: true })
    }
  }

  it('refuses the credential file itself as the destination (same path)', async () => {
    // A source named like the credentials file (`creds.pdf`) yields exactly
    // the credentials path as the output name (pdfFilename keeps it).
    await withCredsPdfModule(async (fresh, freshClient, credsPdf) => {
      // The destination the write WOULD have used is exactly the credentials
      // path the module resolved at import.
      expect(freshClient.CREDS_PATH).toBe(credsPdf)
      expect(basename(freshClient.CREDS_PATH)).toBe('creds.pdf')
      // The credential file as the destination itself: refused by the guard,
      // before anything is written, with the bytes untouched.
      await expect(fresh.savePdfDownload(dirname(credsPdf), 'creds.pdf', PDF)).rejects.toThrowError(/credential/)
      expect(readFileSync(credsPdf)).toEqual(CREDS_PDF_BYTES)
      expect(readdirSync(dirname(credsPdf)).filter((n) => n.includes('.tmp'))).toEqual([])
      // A different source name in the same directory writes normally and lands
      // beside it: only the credentials inode is refused.
      const beside = await fresh.savePdfDownload(dirname(credsPdf), 'riport.docx', PDF)
      expect(beside).toBe(resolve(dirname(realpathSync(beside)), 'riport.pdf'))
      expect(readFileSync(beside)).toEqual(PDF)
      // No write, no temp file, original bytes preserved.
      expect(readFileSync(credsPdf)).toEqual(CREDS_PDF_BYTES)
      expect(statSync(credsPdf).mode & 0o777).toBe(0o600)
      expect(readdirSync(dirname(credsPdf)).sort()).toEqual(['creds.pdf', 'riport.pdf'])
    })
    // After the module restore the shared fixture is back in charge.
    expect(process.env.MARVEEN_MAIL_CREDS).toBe(credsFile)
    expect(client.CREDS_PATH).toBe(credsFile)
    expect(readFileSync(credsFile, 'utf-8')).toContain(SECRET)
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

  it('rejects when the temp handle close fails and keeps the old output (close before rename)', async () => {
    const existing = join(outDir, 'riport.pdf')
    writeFileSync(existing, 'sentinel old output')
    const closeFailure = new Error('synthetic close failure')
    // Captured BEFORE spying, so the fake open reaches the real one instead of
    // calling itself. The real close runs (no fd leak), THEN rejects.
    const realOpen = fs.open.bind(fs)
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (path, flags, mode) => {
      const handle = await realOpen(path, flags, mode)
      const realClose = handle.close.bind(handle)
      handle.close = async () => {
        await realClose()
        throw closeFailure
      }
      return handle
    })
    syncBuiltinESMExports()
    try {
      const caught: unknown = await m.savePdfDownload(outDir, 'riport.docx', PDF).catch((e: unknown) => e)
      expect(caught).toBe(closeFailure)
    } finally {
      openSpy.mockRestore()
      syncBuiltinESMExports()
    }
    expect(readFileSync(existing, 'utf-8')).toBe('sentinel old output')
    expect(readdirSync(outDir).filter((n) => n.includes('.tmp'))).toEqual([])
  })

  it('keeps output inside the download directory after a symlinked dir resolves', async () => {
    const real = mkdtempSync(join(tmpdir(), 'graph-pdf-real-'))
    const link = join(outDir, 'link')
    symlinkSync(real, link)
    const out = await m.savePdfDownload(link, 'riport.docx', PDF)
    expect(out).toBe(join(realpathSync(real), 'riport.pdf'))
    expect(readFileSync(out)).toEqual(PDF)
    rmSync(real, { recursive: true, force: true })
  })
})

describe('downloadPdf: an unfollowed redirect body is released', () => {
  // A redirect whose status is known from the headers alone leaves an unread
  // body behind. The synthetic stream stays open (pull never enqueues or closes)
  // so the only way it can ever end is an explicit cancel(): no timers, no I/O.
  const openRedirect = (location = SIGNED) => {
    let cancels = 0
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c
      },
      cancel() {
        cancels++
      },
    })
    const res = new Response(stream, { status: 302, headers: { Location: location } })
    return {
      res,
      cancels: () => cancels,
      // Test-side release only; closing never runs the cancel algorithm, so it
      // cannot influence the count under assertion.
      release: async () => {
        if (!stream.locked) await stream.cancel().catch(() => undefined)
        else controller?.close()
      },
    }
  }

  const run = async (steps: Array<Promise<Response> | Response>, redirects: ReturnType<typeof openRedirect>[]) => {
    try {
      queue(tokenResponse(), ...steps, bodyRes(PDF))
      const bytes = await m.downloadPdf('riport.docx')
      // Positive control first: the redirect really was followed to a valid
      // final PDF, so a wrong cancel count cannot hide behind a failed download.
      expect(Buffer.from(bytes)).toEqual(PDF)
      expect(calls).toHaveLength(steps.length + 2)
      expect(redirects.map((r) => r.cancels())).toEqual(redirects.map(() => 1))
    } finally {
      for (const r of redirects) await r.release()
    }
  }

  it('cancels the unused body of the first authorized Graph redirect exactly once', async () => {
    const graph = openRedirect()
    await run([graph.res], [graph])
    // The redirect was the authorized Graph hop, found by URL.
    expect(calls[1].url).toContain(client.GRAPH_BASE)
    expect(new Headers(calls[1].init.headers).get('authorization')).toBe(`Bearer ${BEARER}`)
  })

  it('cancels the unused body of a subsequent unauthenticated storage redirect exactly once', async () => {
    const storage = openRedirect('https://download.example.test/f2?sig=synthetic-second-hop')
    await run([redirect(), storage.res], [storage])
    // The followed redirect was an unauthenticated storage hop: no bearer.
    expect(calls[2].url).toBe(SIGNED)
    expect(new Headers(calls[2].init.headers).has('authorization')).toBe(false)
    expect(calls[2].init.credentials).toBe('omit')
    expect(calls[3].url).toBe('https://download.example.test/f2?sig=synthetic-second-hop')
  })
})

describe('parseGetArgs (src/graph-files-cli-args.ts, used by scripts/graph-files.ts)', () => {
  it('parses the plain path', () => {
    expect(cliArgs.parseGetArgs(['mappa/riport.docx'])).toEqual({ path: 'mappa/riport.docx', pdf: false, sharepoint: false })
  })

  it('treats --pdf and --sharepoint as booleans that never eat a filename', () => {
    expect(cliArgs.parseGetArgs(['--pdf', 'riport.docx', '--sharepoint'])).toEqual({
      path: 'riport.docx',
      pdf: true,
      sharepoint: true,
    })
    expect(cliArgs.parseGetArgs(['riport.docx', '--pdf'])).toEqual({ path: 'riport.docx', pdf: true, sharepoint: false })
  })

  it('supports -- for a filename starting with a dash', () => {
    expect(cliArgs.parseGetArgs(['--pdf', '--', '-weird.docx'])).toEqual({ path: '-weird.docx', pdf: true, sharepoint: false })
    expect(cliArgs.parseGetArgs(['--', '--double-dash'])).toEqual({ path: '--double-dash', pdf: false, sharepoint: false })
    // After --, every argument is literal: a second one is still too many paths.
    expect(() => cliArgs.parseGetArgs(['--pdf', '--', '-x', '--pdf'])).toThrowError(/egy tavoli/)
  })

  it('a literal --sharepoint filename after -- is a path, never the target switch', () => {
    expect(cliArgs.parseGetArgs(['--pdf', '--', '--sharepoint'])).toEqual({
      path: '--sharepoint',
      pdf: true,
      sharepoint: false,
    })
    // The flag before -- still counts; the identically spelled path after -- does not.
    expect(cliArgs.parseGetArgs(['--sharepoint', '--pdf', '--', '--sharepoint'])).toEqual({
      path: '--sharepoint',
      pdf: true,
      sharepoint: true,
    })
    // Without -- the spelling is the flag, and then the path is missing.
    expect(() => cliArgs.parseGetArgs(['--sharepoint'])).toThrowError(/remote path/)
  })

  it('refuses unknown options, duplicate paths and a missing path', () => {
    expect(() => cliArgs.parseGetArgs(['--wat', 'x'])).toThrowError(/ismeretlen/)
    expect(() => cliArgs.parseGetArgs(['a.docx', 'b.docx'])).toThrowError(/egy tavoli/)
    expect(() => cliArgs.parseGetArgs(['--pdf'])).toThrowError(/remote path/)
    expect(() => cliArgs.parseGetArgs(['   '])).toThrowError(/remote path/)
  })

})
