// A custom provider's base URL is the address alone: the save refuses anything more, and a value saved earlier is never
// handed on as it stands. The address alone goes to the launch and to the lists; a value that is no address stops the
// launch with an error that names the provider. All values are made up.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'

const ROOT = vi.hoisted(() => {
  const fs = require('node:fs') as typeof import('node:fs')
  const os = require('node:os') as typeof import('node:os')
  const path = require('node:path') as typeof import('node:path')
  return fs.mkdtempSync(path.join(os.tmpdir(), 'provider-address-'))
})
vi.mock('../config.js', async (orig) => ({
  ...await orig<typeof import('../config.js')>(),
  PROJECT_ROOT: ROOT,
  STORE_DIR: `${ROOT}/store`,
}))

const P = await import('../web/custom-providers.js')
const { buildCustomProviderLaunchEnv, resolveProviderEnv } = await import('../web/agent-process.js')
const { tryHandleCustomProviders } = await import('../web/routes/custom-providers.js')
const { isLoopbackHost } = await import('../web/loopback-host.js')
const { logger } = await import('../logger.js')

const STORE = join(ROOT, 'store', 'custom-providers.json')
const REPO = process.cwd()
const def = (baseUrl: unknown, id = 'p') => ({ id, label: 'P', baseUrl, authHeader: 'none', vaultKey: null })
const save = (...providers: unknown[]) => writeFileSync(STORE, JSON.stringify({ providers }))
const loaded = (baseUrl: unknown) => { save(def(baseUrl)); const p = P.loadCustomProvider('p')!; return [p.baseUrl, p.addressIssue] }

beforeEach(() => {
  mkdirSync(join(ROOT, 'store'), { recursive: true })
  mkdirSync(join(ROOT, 'agents', 'tester'), { recursive: true })
  writeFileSync(join(ROOT, 'agents', 'tester', 'agent-config.json'), JSON.stringify({ customProvider: 'p', model: 'some-model' }))
})
afterAll(() => { rmSync(ROOT, { recursive: true, force: true }) })

// What was saved, and the address alone.
const EXTRA: Array<[string, string, string]> = [
  ['a user name', 'https://fakeuser@gw.example/v1', 'https://gw.example/v1'],
  ['a password', 'https://:fakepass@gw.example', 'https://gw.example'],
  ['both', 'https://fakeuser:fakepass@gw.example:8443/a/b', 'https://gw.example:8443/a/b'],
  ['a query', 'https://gw.example/v1?key=fakekey', 'https://gw.example/v1'],
  ['an empty query', 'https://gw.example/v1?', 'https://gw.example/v1'],
  ['a fragment', 'https://gw.example/v1#fakefrag', 'https://gw.example/v1'],
  ['an empty fragment', 'https://gw.example#', 'https://gw.example'],
  ['one slash before the user name', 'https:/fakeuser:fakepass@gw.example', 'https://gw.example'],
]
const PLAIN = [
  'https://gw.example', 'https://gw.example/', 'https://gw.example:8443/anthropic', 'https://gw.example/team@home/v1',
  'http://localhost:11434', 'http://127.0.0.1:4010', 'http://127.5.6.7:4010/v1', 'http://[::1]:4010',
]
const UNUSABLE: unknown[] = ['', 'not an address', 'fakeuser:fakepass@gw.example', 'ftp://fakeuser:fakepass@gw.example', 'https://', undefined, 42]
// Each of them parses as a URL; the characters are the ones a save refuses.
const SIGNS = ['"', '$', '`', '\\', ';', '|', '&', '(', ')', '{', '}', '<', '>', "'", ' ']

describe('saving: validateCustomProvider', () => {
  it.each(EXTRA)('%s is refused, and the error does not repeat the address', (_name, baseUrl) => {
    const error = P.validateCustomProvider(def(baseUrl))
    expect(error).toMatch(/address alone/)
    expect(error).not.toMatch(/fake|gw\.example/)
  })

  it.each(PLAIN)('%s is accepted', (baseUrl) => {
    expect(P.validateCustomProvider(def(baseUrl))).toBeNull()
  })

  it.each(['http://127.gw.example', 'http://127.0.0.1.gw.example', 'http://localhost.gw.example', 'http://gw.example', 'http://192.168.1.20'])(
    'plain http to %s is refused: a name is not this machine', (baseUrl) => {
      expect(P.validateCustomProvider(def(baseUrl))).toMatch(/only allowed for localhost/)
    })

  it('the loopback rule is the shared one', () => {
    expect([isLoopbackHost('127.0.0.1'), isLoopbackHost('::1'), isLoopbackHost('127.gw.example')]).toEqual([true, true, false])
  })
})

describe('reading what was saved earlier', () => {
  it.each(EXTRA)('%s: the address alone, marked', (_name, baseUrl, address) => {
    expect(loaded(baseUrl)).toEqual([address, 'extra'])
  })

  it.each(PLAIN)('%s: as saved, unmarked', (baseUrl) => {
    expect(loaded(baseUrl)).toEqual([baseUrl, undefined])
  })

  it.each(UNUSABLE)('%s is no address: empty, marked', (baseUrl) => {
    expect(loaded(baseUrl)).toEqual(['', 'unusable'])
  })

  it.each(SIGNS)('an address with %s in it is refused by the save and is empty on a read, marked', (sign) => {
    expect(P.validateCustomProvider(def(`https://gw.example/a${sign}b`))).toMatch(/disallowed characters/)
    expect(loaded(`https://gw.example/a${sign}b`)).toEqual(['', 'unusable'])
  })

  it('such a character counts in the address that is left, not in the part left out', () => {
    expect(loaded('https://gw.example/v1?a=1&key=fakekey')).toEqual(['https://gw.example/v1', 'extra'])
    expect(loaded('https://fakeuser@gw.example/a;b')).toEqual(['', 'unusable'])
  })

  it('a mark written into the file by hand does not count', () => {
    save({ ...def('https://gw.example'), addressIssue: 'extra' })
    expect(P.loadCustomProvider('p')).toEqual(def('https://gw.example'))
  })

  it('a read does not rewrite the file, and saving another provider leaves this one as it was', () => {
    save(def(EXTRA[2][1]))
    const before = readFileSync(STORE, 'utf-8')
    P.listCustomProviders()
    P.loadCustomProvider('p')
    expect(readFileSync(STORE, 'utf-8')).toBe(before)
    P.saveCustomProvider(def('https://other.example', 'other') as never)
    expect(JSON.parse(readFileSync(STORE, 'utf-8')).providers[0]).toEqual(def(EXTRA[2][1]))
  })

  it('both answers of the API carry the address alone and the mark', async () => {
    const get = async (path: string) => {
      const req = Readable.from([]) as unknown as http.IncomingMessage
      req.headers = {}
      let text = ''
      const res: any = { writeHead() { return res }, setHeader() {}, end(c?: string) { text = c ?? '' } }
      await tryHandleCustomProviders({ req, res, path, method: 'GET', url: new URL(`http://127.0.0.1${path}`), auth: { kind: 'token' } } as any)
      return text
    }
    save(def(EXTRA[2][1]), def('fakeuser:fakepass@gw.example', 'broken'))
    for (const text of [await get('/api/custom-providers'), await get('/api/custom-providers/p')]) {
      expect(text).toContain('"baseUrl":"https://gw.example:8443/a/b"')
      expect(text).toContain('"addressIssue":"extra"')
      expect(text).not.toContain('fake')
    }
    expect(await get('/api/custom-providers/broken')).toMatch(/"baseUrl":"".*"addressIssue":"unusable"/)
  })
})

describe('launching', () => {
  const launches: Array<[string, () => string]> = [
    ["the worker's prefix", () => buildCustomProviderLaunchEnv('tester')!.envPrefix],
    ['a sub-agent', () => resolveProviderEnv('some-model', () => null, P.loadCustomProvider('p')).exportsStr],
  ]

  it.each(launches)('%s gets the address alone, and the log names the provider only', (_name, launch) => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never)
    try {
      save(def(EXTRA[2][1]))
      const command = launch()
      expect(command).toContain('export ANTHROPIC_BASE_URL="https://gw.example:8443/a/b" && ')
      expect(command).not.toContain('fake')
      expect(warn.mock.calls.filter(([fields]) => (fields as any)?.customProviderId === 'p')).toHaveLength(1)
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/fake|gw\.example/)
      warn.mockClear()
      save(def('https://gw.example'))
      expect(launch()).toContain('export ANTHROPIC_BASE_URL="https://gw.example" && ')
      expect(warn.mock.calls.filter(([fields]) => (fields as any)?.customProviderId === 'p')).toHaveLength(0)
    } finally { warn.mockRestore() }
  })

  it.each(launches)('%s stops when there is no usable address, without repeating the saved text', (_name, launch) => {
    save(def('fakeuser:fakepass@gw.example'))
    let message = ''
    try { launch() } catch (err) { message = (err as Error).message }
    expect(message).toBe('Custom provider "p" has no usable base URL. Edit it in Settings > Providers.')
  })
})

// The saved text must not reach a launch by a new way in: one module reads the file, and every command that sets the
// endpoint takes it from a known expression.
describe('no other way to the saved text', () => {
  const files = ['src', 'scripts'].flatMap((top) => (readdirSync(join(REPO, top), { recursive: true }) as string[]).map((f) => join(top, f)))
    .filter((f) => /\.(ts|mjs|js|sh|py)$/.test(f) && !f.includes('__tests__'))
  const text = new Map(files.map((f) => [f, readFileSync(join(REPO, f), 'utf-8')]))

  it('only custom-providers.ts builds the path of the file (the write gate names it to protect it)', () => {
    const naming = [...text].filter(([, s]) => /['"`/]custom-providers\.json['"`]/.test(s)).map(([f]) => f).sort()
    expect(naming).toEqual(['scripts/hooks/db-write-gate.mjs', 'src/web/custom-providers.ts'])
  })

  it('every command that sets ANTHROPIC_BASE_URL from a value takes it from one of these', () => {
    const sources = [...text].flatMap(([f, s]) => [...s.matchAll(/ANTHROPIC_BASE_URL=["']?\$\{([^}]*)\}/g)].map((m) => `${f}: ${m[1]}`)).sort()
    expect(sources).toEqual([
      'scripts/main-agent-custom-provider.mjs: sq(baseUrl)',
      'src/web/agent-process.ts: AGENT_LOCAL_BASE_URL',
      'src/web/agent-process.ts: launchBaseUrl(customProviderDef)',
      'src/web/agent-process.ts: launchBaseUrl(customProviderDef)',
    ])
  })
})

describe('the provider form', () => {
  const app = readFileSync(join(REPO, 'web', 'app.js'), 'utf-8')
  const start = app.indexOf('function providerUrlHoldsMore(')
  const source = app.slice(start, app.indexOf('\n}\n', start) + 2)
  const holdsMore = vm.runInNewContext(`${source}; providerUrlHoldsMore`, { URL }) as (v: string) => boolean

  it('stops the same addresses as the server, before the request', () => {
    for (const [name, baseUrl] of EXTRA) expect(holdsMore(baseUrl), name).toBe(true)
    for (const baseUrl of [...PLAIN, 'not an address']) expect(holdsMore(baseUrl), baseUrl).toBe(false)
    const check = app.indexOf("providerUrlHoldsMore(baseUrl) ? ['#cpBaseUrl', 'providers.form.base_url_address_only']")
    expect(check).toBeGreaterThan(0)
    expect(check).toBeLessThan(app.indexOf("body: JSON.stringify({ id, label, baseUrl, authHeader, vaultKey })"))
  })

  it('has its texts in both languages', () => {
    for (const lang of ['hu', 'en']) {
      const texts = readFileSync(join(REPO, 'web', 'lang', `${lang}.js`), 'utf-8')
      for (const key of ['providers.form.base_url_address_only', 'providers.address.extra', 'providers.address.unusable']) {
        expect(texts.split(`'${key}':`), `${lang} ${key}`).toHaveLength(2)
        expect(app).toContain(`'${key}'`)
      }
    }
  })
})
