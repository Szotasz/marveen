// DRIVEALTALANOS1229, step 2: GET /api/drive-subfolder, the Drive gate's question: is this folder inside one the owner
// allowed, with exactly the same sharing? Google is a real HTTP server on this machine: fetch is the real one, only the
// two Google hosts are turned to it, so the redirect and the time limit are the real ones too. HOME and the store are
// tmp folders, and every request and log line is recorded.
import { describe, it, expect, vi, beforeEach, afterEach, afterAll, beforeAll } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const SANDBOX = mkdtempSync(join(tmpdir(), 'drive-subfolder-'))
const STORE = join(SANDBOX, 'store')
const HOME = join(SANDBOX, 'home')
const logged: unknown[] = []
vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), PROJECT_ROOT: SANDBOX, STORE_DIR: STORE }))
vi.mock('../logger.js', () => {
  const rec = (...a: unknown[]) => { logged.push(a) }
  return { logger: { info: rec, warn: rec, error: rec, debug: rec } }
})
mkdirSync(STORE, { recursive: true })
vi.stubEnv('HOME', HOME)

const store = await import('../settings-store.js')
const mod = await import('../web/drive-subfolder.js')
const { tryHandleDriveSubfolder } = await import('../web/routes/drive-subfolder.js')

const FOLDER = 'application/vnd.google-apps.folder'
const TOP = '1ToPfOlDeR_-00001'
const ALLOWED = '1AlLoWeD_-00002'
const MID = '1MiDfOlDeR_-00003'
const SUB = '1SuBfOlDeR_-00004'
const WORK = '1WoRkFoLdEr_-00005'
const ADDRESS = 'valaki@pelda.hu'
const SECRETS = ['titkos-kliens', 'frissito-', 'belepo-', 'uj-belepo', ADDRESS, 'Családi mappa', 'Google szövege']

type Grant = Record<string, unknown>
const OWNER: Grant = { id: '100', type: 'user', role: 'owner', emailAddress: ADDRESS }
const READER: Grant = { id: '200', type: 'user', role: 'reader' }
type Reply = { status?: number; body?: unknown; headers?: Record<string, string>; hang?: 'start' | 'middle' }

let files: Record<string, Record<string, unknown>> = {}
let grants: Record<string, Grant[]> = {}
let pages: Record<string, unknown[]> = {} // whole answers of the sharing list, one per page
let special: (method: string, path: string) => Reply | undefined = () => undefined
let seen: Array<{ method: string; path: string; query: URLSearchParams; auth: string; body: string }> = []
let round = 0
let server: http.Server
const realFetch = globalThis.fetch

const folder = (id: string, parents?: string[], more: Record<string, unknown> = {}) => {
  files[id] = { id, mimeType: FOLDER, trashed: false, name: 'Családi mappa', ...(parents ? { parents } : {}), ...more }
}
const put = (path: string, data: unknown) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data)) }
const KEYS = join(HOME, 'kulcs', 'kliens.json')
const TOKENS = join(HOME, '.config', 'google-drive-mcp', 'tokens.json')
const entry = (env: Record<string, unknown>) => put(join(HOME, '.claude.json'), { mcpServers: { mas: { command: 'node', args: ['x.js'] }, 'google-drive': { command: 'npx', args: ['-y', '@piotr-agier/google-drive-mcp@2.16.0'], env } } })
const tokens = (more: Record<string, unknown> = {}) => put(TOKENS, { version: 2, defaultAccount: 'default', accounts: {
  masik: { accessToken: 'belepo-masik', refreshToken: 'frissito-masik', expiryDate: Date.now() + 3600_000 },
  default: { accessToken: `belepo-${round}`, refreshToken: `frissito-${round}`, expiryDate: Date.now() + 3600_000, ...more },
} })
const settings = (v: Record<string, unknown>) => { put(join(STORE, 'config-overrides.json'), v); store.reloadOverridesForTest() }
const list = (...ids: string[]) => put(join(STORE, 'drive-allowed-folders.json'), { folders: ids.map((id) => ({ id })) })
const ask = (id = SUB) => mod.driveSubfolderAnswer(id)
const no = (reason: string) => ({ inside: false, reason })
const yes = (allowed = ALLOWED) => ({ inside: true, allowed, reason: 'inside' })

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => { body += d })
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x')
      seen.push({ method: req.method ?? '', path: url.pathname, query: url.searchParams, auth: req.headers.authorization ?? '', body })
      const send = (r: Reply) => {
        if (r.hang === 'start') return
        res.writeHead(r.status ?? 200, { 'Content-Type': 'application/json', ...r.headers })
        if (r.hang === 'middle') { res.write('{'); return }
        res.end(typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {}))
      }
      const own = special(req.method ?? '', url.pathname)
      if (own) return send(own)
      if (url.pathname === '/token') return send({ body: { access_token: 'uj-belepo', expires_in: 3600 } })
      const m = /^\/drive\/v3\/files\/([^/]+)(\/permissions)?$/.exec(url.pathname)
      if (!m || !files[m[1]]) return send({ status: 404, body: { error: { message: `Google szövege ${ADDRESS}` } } })
      if (!m[2]) return send({ body: files[m[1]] })
      if (pages[m[1]]) return send({ body: pages[m[1]][Number(url.searchParams.get('pageToken') ?? '0')] })
      send({ body: { permissions: grants[m[1]] } })
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const here = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    const u = new URL(url)
    if (!['https://oauth2.googleapis.com', 'https://www.googleapis.com'].includes(u.origin)) throw new Error(`unexpected address ${u.origin}`)
    return realFetch(here + u.pathname + u.search, init)
  })
})
afterAll(() => { server.closeAllConnections(); server.close(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); rmSync(SANDBOX, { recursive: true, force: true }) })

beforeEach(() => {
  round++
  files = {}; grants = {}; pages = {}; seen = []; logged.length = 0
  special = () => undefined
  folder(TOP); folder(ALLOWED, [TOP]); folder(MID, [ALLOWED]); folder(SUB, [MID])
  for (const id of [ALLOWED, MID, SUB]) grants[id] = [OWNER, READER]
  grants[TOP] = [OWNER]
  put(KEYS, { installed: { client_id: 'kliens', client_secret: 'titkos-kliens' } })
  entry({ GOOGLE_DRIVE_OAUTH_CREDENTIALS: KEYS })
  tokens()
  settings({ DRIVE_WORK_WITHOUT_ASKING: 'subfolders' })
  list(ALLOWED)
})
// Whatever a test did: reads only, apart from the token request, and nothing secret in a log line.
afterEach(() => {
  vi.restoreAllMocks()
  for (const s of seen) expect(s.path === '/token' ? 'POST' : 'GET', s.path).toBe(s.method)
  const log = JSON.stringify(logged)
  for (const s of SECRETS) expect(log, s).not.toContain(s)
})

describe('inside an allowed folder', () => {
  it('two levels down, the same sharing: yes, with the allowed folder; the log has the folder and the code alone', async () => {
    expect(await ask()).toEqual(yes())
    expect(logged).toEqual([[{ folderId: SUB, reason: 'inside' }, 'drive subfolder question answered']])
    expect(seen.every((s) => s.auth === `Bearer belepo-${round}`)).toBe(true)
    // the address of a grantee and the name of a folder are not even asked for
    for (const s of seen) expect(s.query.get('fields')).not.toMatch(/email|name|displayName|\*/)
  })

  it('the work folder counts as allowed, and the closest allowed folder is the one compared with', async () => {
    settings({ DRIVE_WORK_WITHOUT_ASKING: ' Subfolders ', OWNER_DRIVE_FOLDER: MID })
    expect(await ask()).toEqual(yes(MID))
    // the same as the far one but not as the closest one: the closest decides
    grants[MID] = [OWNER]
    expect(await ask()).toEqual(no('shared_differently'))
    settings({ DRIVE_WORK_WITHOUT_ASKING: 'subfolders' })
    expect(await ask()).toEqual(yes())
  })

  it('a listed folder itself is no subfolder of its own', async () => {
    expect(await ask(ALLOWED)).toEqual(no('not_inside'))
  })

  it.each([
    ['somebody more', [OWNER, READER, { id: '300', type: 'user', role: 'reader' }]],
    ['anyone with the link', [OWNER, READER, { id: 'anyoneWithLink', type: 'anyone', role: 'reader' }]],
    ['a higher role', [OWNER, { ...READER, role: 'writer' }]],
    ['a lower role', [OWNER, { ...READER, role: 'commenter' }]],
    ['another person in the same role', [OWNER, { ...READER, id: '201' }]],
    ['another kind with the same ID', [OWNER, { ...READER, type: 'group' }]],
    ['an end date', [OWNER, { ...READER, expirationTime: '2027-02-01T00:00:00Z' }]],
    ['another view', [OWNER, { ...READER, view: 'published' }]],
    ['to be found by search', [OWNER, { ...READER, allowFileDiscovery: true }]],
    ['somebody less', [OWNER]],
  ])('%s on the subfolder: no', async (_what, here) => {
    grants[SUB] = here
    expect(await ask()).toEqual(no('shared_differently'))
  })

  it('the sharing of a folder between the two does not matter, only the folder the file goes into', async () => {
    grants[MID] = [OWNER]
    expect(await ask()).toEqual(yes())
  })
})

describe('the way up', () => {
  it('nowhere under an allowed one, or a parent this login does not see: no', async () => {
    list(WORK)
    expect(await ask()).toEqual(no('not_inside'))
  })

  it.each<[string, () => void, string]>([
    ['a shortcut', () => folder(SUB, [MID], { mimeType: 'application/vnd.google-apps.shortcut' }), 'not_a_folder'],
    ['a file on the way', () => folder(MID, [ALLOWED], { mimeType: 'text/plain' }), 'not_a_folder'],
    ['two parents, one of them allowed', () => folder(SUB, [ALLOWED, TOP]), 'many_parents'],
    ['a folder in the trash', () => folder(SUB, [MID], { trashed: true }), 'trashed'],
    ['an allowed folder in the trash', () => folder(ALLOWED, [TOP], { trashed: true }), 'trashed'],
    ['a shared drive', () => folder(SUB, [MID], { driveId: '0AsharedDrive' }), 'shared_drive'],
    ['a loop', () => { folder(MID, [SUB]) }, 'loop'],
    ['an answer about another folder', () => folder(SUB, [MID], { id: TOP }), 'google_answer'],
    ['no word on the trash', () => folder(SUB, [MID], { trashed: undefined }), 'google_answer'],
    ['no kind', () => folder(SUB, [MID], { mimeType: undefined }), 'not_a_folder'],
    ['a parent that is no ID', () => folder(SUB, ['../x?y']), 'google_answer'],
    ['parents that are no list', () => folder(SUB, undefined, { parents: ALLOWED }), 'google_answer'],
  ])('%s: no', async (_what, change, reason) => {
    change()
    expect(await ask()).toEqual(no(reason))
  })

  it('ten levels up is seen, eleven is not', async () => {
    const chain = (n: number) => {
      const id = (i: number) => (i === n ? ALLOWED : `1LeVeL_-0000${String(i).padStart(3, '0')}`)
      for (let i = 0; i < n; i++) { folder(id(i), [id(i + 1)]); grants[id(i)] = [OWNER, READER] }
      return id(0)
    }
    expect(await ask(chain(mod.DRIVE_SUBFOLDER_MAX_LEVELS))).toEqual(yes())
    expect(await ask(chain(mod.DRIVE_SUBFOLDER_MAX_LEVELS + 1))).toEqual(no('too_deep'))
  })
})

describe('the list of grants', () => {
  it('is read to its last page: the one more on page two is seen', async () => {
    pages[SUB] = [{ permissions: [OWNER], nextPageToken: '1' }, { permissions: [READER] }]
    expect(await ask()).toEqual(yes())
    pages[SUB] = [{ permissions: [OWNER, READER], nextPageToken: '1' }, { permissions: [{ id: 'anyoneWithLink', type: 'anyone', role: 'reader' }] }]
    expect(await ask()).toEqual(no('shared_differently'))
  })

  it.each<[string, unknown[], string]>([
    ['no list', [{}], 'grants_unreadable'],
    ['an empty list', [{ permissions: [] }], 'grants_unreadable'],
    ['a grant with no role', [{ permissions: [OWNER, { id: '200', type: 'user' }] }], 'grants_unreadable'],
    ['a grant with no ID', [{ permissions: [OWNER, { type: 'user', role: 'reader' }] }], 'grants_unreadable'],
    ['a grant that is no object', [{ permissions: [OWNER, 'x'] }], 'grants_unreadable'],
    ['a page mark that is no text', [{ permissions: [OWNER, READER], nextPageToken: 1 }], 'grants_unreadable'],
    ['a list that never ends', [{ permissions: [OWNER, READER], nextPageToken: '0' }], 'too_many_grants'],
  ])('%s: no', async (_what, answer, reason) => {
    pages[SUB] = answer
    // the same on both, so only the reading can say no
    pages[ALLOWED] = answer
    expect(await ask()).toEqual(no(reason))
  })
})

describe('the login', () => {
  it('a token past its time: a new one, asked for once, kept in memory; the file stays byte for byte', async () => {
    tokens({ expiryDate: Date.now() - 1000 })
    const before = readFileSync(TOKENS)
    expect(await ask()).toEqual(yes())
    expect(await ask()).toEqual(yes())
    const refresh = seen.filter((s) => s.path === '/token')
    expect(refresh).toHaveLength(1)
    expect(Object.fromEntries(new URLSearchParams(refresh[0].body))).toEqual({ grant_type: 'refresh_token', client_id: 'kliens', client_secret: 'titkos-kliens', refresh_token: `frissito-${round}` })
    expect(seen.filter((s) => s.path !== '/token').every((s) => s.auth === 'Bearer uj-belepo')).toBe(true)
    expect(readFileSync(TOKENS).equals(before)).toBe(true)
    // another login in the file: the token of the old one is not used for it
    put(TOKENS, { version: 2, defaultAccount: 'default', accounts: { default: { accessToken: '', refreshToken: 'frissito-uj', expiryDate: 0 } } })
    await ask()
    expect(seen.filter((s) => s.path === '/token')).toHaveLength(2)
  })

  it.each<[string, () => void, string]>([
    ['no Claude config', () => rmSync(join(HOME, '.claude.json')), 'no_login'],
    ['no Drive server in it', () => put(join(HOME, '.claude.json'), { mcpServers: {} }), 'no_login'],
    ['a service account', () => entry({ GOOGLE_DRIVE_OAUTH_CREDENTIALS: KEYS, GOOGLE_APPLICATION_CREDENTIALS: '/x.json' }), 'other_login'],
    ['a token in its environment', () => entry({ GOOGLE_DRIVE_OAUTH_CREDENTIALS: KEYS, GOOGLE_DRIVE_MCP_ACCESS_TOKEN: 'belepo-x' }), 'other_login'],
    ['no client file', () => rmSync(KEYS), 'no_login'],
    ['a broken token file', () => put(TOKENS, '{'), 'no_login'],
    ['a token file of another shape', () => put(TOKENS, { access_token: 'belepo-x' }), 'no_login'],
  ])('%s: no, and nothing is sent', async (_what, change, reason) => {
    change()
    expect(await ask()).toEqual(no(reason))
    expect(seen).toEqual([])
  })

  it('a token file at the place its environment names', async () => {
    const other = join(HOME, 'mashol.json')
    put(other, readFileSync(TOKENS, 'utf8'))
    rmSync(TOKENS)
    entry({ GOOGLE_DRIVE_OAUTH_CREDENTIALS: KEYS, GOOGLE_DRIVE_MCP_TOKEN_PATH: other })
    expect(await ask()).toEqual(yes())
  })

  it.each<[string, Reply, string]>([
    ['refused', { status: 400, body: { error: 'invalid_grant', error_description: `Google szövege ${ADDRESS}` } }, 'login_400'],
    ['an answer with no token', { body: {} }, 'login_answer'],
    ['a redirect', { status: 302, headers: { Location: '/drive/v3/files/x' } }, 'failed'],
  ])('the new token: %s: no', async (_what, reply, reason) => {
    tokens({ expiryDate: 0 })
    special = (_m, path) => (path === '/token' ? reply : undefined)
    expect(await ask()).toEqual(no(reason))
    expect(seen).toHaveLength(1)
  })
})

describe('what cannot be seen is a no', () => {
  it.each([401, 403, 404, 429, 500])('Google answers %s: no, with the number alone', async (status) => {
    special = (_m, path) => (path.endsWith('/permissions') ? { status, body: { error: { message: `Google szövege ${ADDRESS}` } } } : undefined)
    expect(await ask()).toEqual(no(`google_${status}`))
  })

  it('a redirect is not followed, and an answer that is no JSON is a no', async () => {
    special = (_m, path) => (path.endsWith(SUB) ? { status: 302, headers: { Location: `/drive/v3/files/${MID}` } } : undefined)
    expect(await ask()).toEqual(no('failed'))
    expect(seen).toHaveLength(1)
    special = () => ({ body: 'Google szövege' })
    expect(await ask()).toEqual(no('failed'))
  })

  it.each(['start', 'middle'] as const)('the time limit is over the whole question, token and reads together (silence at the %s)', async (hang) => {
    const limit = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      expect(ms).toBe(mod.DRIVE_SUBFOLDER_BUDGET_MS)
      const c = new AbortController()
      setTimeout(() => c.abort(new DOMException('over', 'TimeoutError')), 150)
      return c.signal
    })
    tokens({ expiryDate: 0 })
    special = (_m, path) => (path.endsWith('/permissions') ? { hang } : undefined)
    expect(await ask()).toEqual(no('timeout'))
    expect(limit).toHaveBeenCalledTimes(1)
  })
})

describe('the setting', () => {
  it.each(['on', 'off', '', 'igen'])('%j: no, before the login or the list is read', async (value) => {
    settings({ DRIVE_WORK_WITHOUT_ASKING: value, INTERNAL_APPROVALS: 'log' })
    rmSync(join(HOME, '.claude.json')) // read, it would be no_login
    expect(await ask()).toEqual(no('off'))
    expect(seen).toEqual([])
  })

  it('no allowed folder, or a list that cannot be read: no, nothing is sent', async () => {
    for (const text of ['{"folders": []}', '{nem json', JSON.stringify({ folders: [{ id: ALLOWED }, { id: 'x' }] })]) {
      put(join(STORE, 'drive-allowed-folders.json'), text)
      expect(await ask(), text).toEqual(no('nothing_allowed'))
    }
    expect(seen).toEqual([])
  })
})

describe('GET /api/drive-subfolder', () => {
  const call = async (query: string, auth: unknown, method = 'GET', path = '/api/drive-subfolder') => {
    const out = { status: 0, body: '' }
    const res = { writeHead: (s: number) => { out.status = s }, end: (b: string) => { out.body = b } }
    const handled = await tryHandleDriveSubfolder({ req: {}, res, path, method, url: new URL(`http://x${path}${query}`), auth } as never)
    return { handled, status: out.status, body: out.body ? JSON.parse(out.body) as unknown : null }
  }
  const MAIN = { kind: 'token' }

  it('the install\'s own token: the answer, and nothing else in it', async () => {
    expect(await call(`?id=${SUB}`, MAIN)).toEqual({ handled: true, status: 200, body: yes() })
    grants[SUB] = [OWNER]
    expect(await call(`?id=${SUB}`, MAIN)).toEqual({ handled: true, status: 200, body: no('shared_differently') })
  })

  it('anybody else: 403, nothing is read', async () => {
    for (const auth of [undefined, { kind: 'session', user: 'x' }, { kind: 'device', device: 'x', scope: 'full' }, { kind: 'federation', peer: 'x' }, { kind: 'token', agent: 'lili', tokenAgent: 'lili' }]) {
      expect((await call(`?id=${SUB}`, auth)).status, JSON.stringify(auth)).toBe(403)
    }
    expect(seen).toEqual([])
  })

  it('what is no folder ID: 400, nothing is read; another method or path is not this route\'s', async () => {
    for (const q of ['', '?id=', '?id=rovid', '?id=../../token', `?id=${SUB}%2Fx`, `?id=${'a'.repeat(101)}`]) expect((await call(q, MAIN)).status, q).toBe(400)
    expect(seen).toEqual([])
    expect((await call(`?id=${SUB}`, MAIN, 'POST')).handled).toBe(false)
    expect((await call(`?id=${SUB}`, MAIN, 'GET', '/api/drive-subfolders')).handled).toBe(false)
  })

  it('the server asks this route', () => {
    expect(readFileSync(join(__dirname, '../web.ts'), 'utf8')).toContain('if (await tryHandleDriveSubfolder(routeCtx)) return')
  })
})

it('the three limits follow each other: the server, then the gate, then the hook', () => {
  const gate = readFileSync(join(__dirname, '../../scripts/hooks/calendar-invite-gate.py'), 'utf8')
  const wait = Number(/^SUBFOLDER_WAIT_S = (\d+)$/m.exec(gate)?.[1]) * 1000
  const scaffold = readFileSync(join(__dirname, '../web/agent-scaffold.ts'), 'utf8')
  expect(scaffold).toContain('{ matcher: CALENDAR_INVITE_GATE_MATCHER, hooks: [gateHookHandler(command)] }')
  const hook = Number(/export function gateHookHandler\(command: string, timeout = (\d+)\)/.exec(scaffold)?.[1]) * 1000
  expect(hook).toBe(10_000)
  expect(mod.DRIVE_SUBFOLDER_BUDGET_MS).toBeLessThan(wait)
  expect(wait).toBeLessThanOrEqual(hook - 2000)
})
