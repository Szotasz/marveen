// Promise log v1: the three promise verbs of scripts/marveen-api.sh (promise-add, promise-close, promise-list),
// which scripts/lib/marveen_api.py builds. The real scripts are copied into a scratch install -- they locate
// .env and the default token file relative to their own directory, so the scratch install owns every fixture --
// and run against a local fake server, so what is checked is what reaches the wire: method, path, JSON body,
// X-Agent-Id and the token header. Then the refusals, because an agent decides from the exit code: a bad call,
// or a text the server would refuse, stops with exit 2 before anything is sent, and a recipe payload file is
// consumed only by a successful send.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { createServer, type Server, type IncomingMessage } from 'node:http'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'
import type { AddressInfo } from 'node:net'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const T = 60_000

// ---- the scratch install -----------------------------------------------------
// scripts/lib/marveen_api.py resolves BASE (its .env, store/.dashboard-token) from its own path, so the two
// scripts are copied here and every fixture lives under this root.
const root = mkdtempSync(join(tmpdir(), 'marveen-api-promise-'))
mkdirSync(join(root, 'scripts', 'lib'), { recursive: true })
copyFileSync(join(REPO, 'scripts', 'marveen-api.sh'), join(root, 'scripts', 'marveen-api.sh'))
copyFileSync(join(REPO, 'scripts', 'lib', 'marveen_api.py'), join(root, 'scripts', 'lib', 'marveen_api.py'))
const HELPER = join(root, 'scripts', 'marveen-api.sh')
const API_PY = join(root, 'scripts', 'lib', 'marveen_api.py')
// The agent's own per-agent credential, generated here: a nonmain agent has no shared-token fallback.
const TOKEN = `test-${randomBytes(16).toString('hex')}`
const tokenFile = join(root, 'agents', 'scout', '.dashboard-token')
mkdirSync(dirname(tokenFile), { recursive: true })
writeFileSync(tokenFile, `${TOKEN}\n`)
// python3 first on PATH records the argv the entry point hands on, then runs the real interpreter: that is how
// "the credential / the reason is never on the command line" is checked on a running helper.
const argvLog = join(root, 'argv.log')
const binDir = join(root, 'bin')
mkdirSync(binDir)
const python = execFileSync('python3', ['-c', 'import sys; print(sys.executable)']).toString().trim()
writeFileSync(join(binDir, 'python3'), `#!/bin/sh\nprintf '%s\\n' "$@" >> "$MARVEEN_ARGV_LOG"\nexec '${python}' "$@"\n`, { mode: 0o755 })
const readArgv = (): string[] => readFileSync(argvLog, 'utf-8').split('\n').filter(Boolean)

afterAll(() => rmSync(root, { recursive: true, force: true }))

interface Seen { method: string; url: string; headers: IncomingMessage['headers']; body: string }
let seen: Seen[] = []
let reply: { status: number; body: string; headers?: Record<string, string> } = { status: 201, body: '{"promise":{"id":"0a1b2c3d4"}}' }
let api: Server
let other: Server
let otherHits = 0
const port = (s: Server) => (s.address() as AddressInfo).port

function listen(handler: (req: IncomingMessage, body: string, res: import('node:http').ServerResponse) => void): Promise<Server> {
  return new Promise((resolve, reject) => {
    const srv = createServer((req, res) => {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => handler(req, body, res))
    })
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => resolve(srv))
  })
}

beforeAll(async () => {
  api = await listen((req, body, res) => {
    seen.push({ method: req.method!, url: req.url!, headers: req.headers, body })
    res.writeHead(reply.status, { 'Content-Type': 'application/json', ...(reply.headers ?? {}) })
    res.end(reply.body)
  })
  other = await listen((_req, _body, res) => { otherHits++; res.writeHead(200); res.end('{}') })
})
afterAll(async () => {
  await new Promise(resolve => api.close(resolve))
  await new Promise(resolve => other.close(resolve))
})
beforeEach(() => {
  seen = []
  otherHits = 0
  reply = { status: 201, body: '{"promise":{"id":"0a1b2c3d4"}}' }
})

interface Run { code: number; stdout: string; stderr: string }

function run(args: string[], opts: { env?: Record<string, string>; stdin?: string | Buffer } = {}): Promise<Run> {
  return new Promise((resolve) => {
    const child = execFile('bash', [HELPER, ...args], {
      env: {
        PATH: `${binDir}:${process.env.PATH}`,
        MARVEEN_API_BASE: `http://127.0.0.1:${port(api)}`,
        MARVEEN_TOKEN_FILE: tokenFile,
        MARVEEN_ARGV_LOG: argvLog,
        ...opts.env,
      },
      timeout: 20_000,
      encoding: 'utf8',
    }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout, stderr })
    })
    // stdin is always closed: a verb that reads '-' must see its end, never wait for it.
    child.stdin!.end(Buffer.isBuffer(opts.stdin) ? opts.stdin : Buffer.from(opts.stdin ?? '', 'utf8'))
  })
}

/** A port nothing listens on: a connection to it is refused, i.e. an unreachable dashboard. */
async function closedPort(): Promise<number> {
  const srv = createServer()
  await new Promise<void>((resolve) => { srv.listen(0, '127.0.0.1', resolve) })
  const p = port(srv)
  await new Promise(resolve => srv.close(resolve))
  return p
}

function file(name: string, text: string): string {
  const p = join(root, name)
  writeFileSync(p, text, 'utf-8')
  return p
}
function binFile(name: string, bytes: Buffer): string {
  const p = join(root, name)
  writeFileSync(p, bytes)
  return p
}
const content = (p: string) => readFileSync(p, 'utf-8')

async function pool<T>(items: T[], limit: number, fn: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++
      if (i >= items.length) return
      await fn(items[i], i)
    }
  }))
}

const NBSP = '\u00a0', BOM = '\ufeff', IDEOGRAPHIC_SPACE = '\u3000', EM_SPACE = '\u2003', NEL = '\u0085', ZWSP = '\u200b'
const okFile = () => file('what-ok.txt', 'x')
const ADD = ['promise-add', 'scout', 'ops-lead', '1893456000']

describe('marveen-api.sh: the promise log verbs', () => {
  it('promise_add_reads_file_and_builds_bound_request', async () => {
    // Quotes, newlines, backticks and shell substitution text: the file is the promised work, read as it is.
    const what = 'Szia "idézet", `backtick` és $(echo NEM-FUT) ${NEM_VALTOZO} | ; & <tag>\nmásodik sor éáű\n'
    const r = await run([...ADD, file('what.txt', what)])
    expect([r.code, r.stderr]).toEqual([0, ''])
    expect(seen).toHaveLength(1)
    const [s] = seen
    expect([s.method, s.url]).toEqual(['POST', '/api/promises'])
    expect(s.headers.authorization).toBe(`Bearer ${TOKEN}`)
    expect(s.headers['x-agent-id']).toBe('scout')
    expect(s.headers['content-type']).toBe('application/json')
    expect(JSON.parse(s.body)).toEqual({ to_whom: 'ops-lead', what, due_at: 1893456000 })
    // the deadline is a JSON number, and the body names nobody: the promiser is the credential
    expect(s.body).toContain('"due_at": 1893456000')
    for (const key of ['agent', 'agent_id', 'from', 'promiser']) expect(s.body).not.toContain(`"${key}"`)
    expect(r.stdout).toBe(reply.body + '\n') // the server's answer, as it came

    // '-' reads the promised work from stdin.
    const fromStdin = 'stdin: "q" `b` $(echo NEM-FUT)\n'
    const st = await run(['promise-add', 'scout', 'ops-lead', '0', '-'], { stdin: fromStdin })
    expect([st.code, st.stderr]).toEqual([0, ''])
    expect(JSON.parse(seen[1].body)).toEqual({ to_whom: 'ops-lead', what: fromStdin, due_at: 0 })

    // The byte limit is measured AFTER JavaScript's trim, and the ORIGINAL text still goes out (the server
    // trims): 8192 bytes of text inside whitespace is at the limit although the file is longer.
    const padded = ` \t${NBSP}${IDEOGRAPHIC_SPACE}${BOM}` + 'x'.repeat(8192) + `${EM_SPACE}\n`
    expect((await run(['promise-add', 'scout', 'ops-lead', '5', file('what-padded.txt', padded)])).code).toBe(0)
    expect(JSON.parse(seen[2].body).what).toBe(padded)
    // A code point JavaScript's trim does not remove is text, also when it is the whole file.
    const lone = [NEL, ZWSP]
    for (const [i, text] of lone.entries()) {
      expect((await run(['promise-add', 'scout', 'ops-lead', '5', file(`what-lone-${i}.txt`, text)])).code, text).toBe(0)
      expect(JSON.parse(seen[3 + i].body).what).toBe(text)
    }
    // Multibyte at the limit: 4096 two-byte characters are 8192 bytes.
    const mb = 'é'.repeat(4096)
    expect((await run(['promise-add', 'scout', 'ops-lead', '5', file('what-mb.txt', mb)])).code).toBe(0)
    expect(JSON.parse(seen[5].body).what).toBe(mb)
    // <to-whom> is measured the same way and sent untrimmed too (ASCII spaces: the helper's narrow set has no NBSP).
    const label = '  Ops Lead.team_1@site-B  '
    expect((await run(['promise-add', 'scout', label, '5', okFile()])).code).toBe(0)
    expect(JSON.parse(seen[6].body).to_whom).toBe(label)
    expect((await run(['promise-add', 'scout', 'é'.repeat(128), '5', okFile()])).code).toBe(0)
    expect(JSON.parse(seen[7].body).to_whom).toBe('é'.repeat(128)) // 256 bytes
    expect((await run(['promise-add', 'scout', ` ${'x'.repeat(256)} `, '5', okFile()])).code).toBe(0)
    expect(JSON.parse(seen[8].body).to_whom).toBe(` ${'x'.repeat(256)} `)
    expect(seen).toHaveLength(9)
    for (const s of seen) {
      expect([s.method, s.url, s.headers['x-agent-id'], s.headers.authorization]).toEqual(['POST', '/api/promises', 'scout', `Bearer ${TOKEN}`])
    }
  }, T)

  it('promise_add_optional_card_and_epoch_bounds', async () => {
    const what = file('what-card.txt', 'x')
    const cases: Array<[string[], Record<string, unknown>]> = [
      // the deadline is decimal epoch seconds only: 0, the last second of year 9999, and leading zeroes
      [['promise-add', 'scout', 'ops-lead', '0', what], { to_whom: 'ops-lead', what: 'x', due_at: 0 }],
      [['promise-add', 'scout', 'ops-lead', '253402300799', what], { to_whom: 'ops-lead', what: 'x', due_at: 253402300799 }],
      [['promise-add', 'scout', 'ops-lead', '000000000000', what], { to_whom: 'ops-lead', what: 'x', due_at: 0 }],
      [['promise-add', 'scout', 'ops-lead', '001893456000', what], { to_whom: 'ops-lead', what: 'x', due_at: 1893456000 }],
      // a past deadline is a deadline
      [['promise-add', 'scout', 'ops-lead', '1', what], { to_whom: 'ops-lead', what: 'x', due_at: 1 }],
      // --card: absent (no card_id key at all), present, and allowed to stand anywhere among the arguments
      [['promise-add', 'scout', 'ops-lead', '5', what, '--card', 'a1B2_c-d'], { to_whom: 'ops-lead', what: 'x', due_at: 5, card_id: 'a1B2_c-d' }],
      [['promise-add', '--card', 'CARD-9', 'scout', 'ops-lead', '5', what], { to_whom: 'ops-lead', what: 'x', due_at: 5, card_id: 'CARD-9' }],
      [['promise-add', 'scout', '--card', 'x'.repeat(64), 'ops-lead', '5', what], { to_whom: 'ops-lead', what: 'x', due_at: 5, card_id: 'x'.repeat(64) }],
    ]
    for (const [args, body] of cases) {
      const r = await run(args)
      expect([r.code, r.stderr], args.join(' ')).toEqual([0, ''])
      const s = seen.at(-1)!
      expect([s.method, s.url, JSON.parse(s.body)], args.join(' ')).toEqual(['POST', '/api/promises', body])
      expect(s.headers['x-agent-id'], args.join(' ')).toBe('scout')
      // an integer in the JSON, never a quoted string
      expect(s.body, args.join(' ')).toMatch(/"due_at": \d+[,}]/)
    }
    expect(seen).toHaveLength(cases.length)
    for (const i of [0, 1, 2, 3, 4]) expect('card_id' in JSON.parse(seen[i].body)).toBe(false)

    // the usage names all three verbs, in the helper and in its usage text
    const help = await run(['--help'])
    expect(help.code).toBe(0)
    for (const line of [
      'promise-add <agent> <to-whom> <due> <what-file> [--card <id>]',
      'promise-close <id> <agent> done|withdrawn <reason-file>',
      'promise-list <agent> [--status open|done|withdrawn]',
    ]) expect(help.stdout).toContain(`\n  ${line}\n`)
    const order = ['promise-add', 'promise-close', 'promise-list'].map(v => help.stdout.indexOf(`\n  ${v} `))
    expect(order.every(i => i >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
    const sh = readFileSync(join(REPO, 'scripts', 'marveen-api.sh'), 'utf-8')
    for (const line of [
      'promise-add <agent> <to-whom> <due> <what-file> [--card <id>]',
      'promise-close <id> <agent> done|withdrawn <reason-file>',
      'promise-list <agent> [--status open|done|withdrawn]',
    ]) expect(sh).toContain(`#   ${line}\n`)
    // and it is still the one entry point: no new shell branch, and no token handling of its own
    expect(sh.match(/^if \[ "\$\{1:-\}" = "([^"]+)" \]; then$/m)?.[1]).toBe('message')
    expect(sh).not.toMatch(/dashboard-token|TOKEN=/)
    expect(sh.trimEnd().endsWith('exec python3 "$DIR/lib/marveen_api.py" "$@"')).toBe(true)

    // ... and verbs like every other, for the guard each one passes before anything is sent: built with sample
    // arguments, none of the three is a write under the schedule route, which the helper only ever reads.
    const pin = file('pin-driver.py', [
      'import importlib.util, json, re, sys',
      'sys.dont_write_bytecode = True',
      'spec = importlib.util.spec_from_file_location("marveen_api", sys.argv[1])',
      'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
      'samples = {"promise-add": ["scout", "ops-lead", "1893456000", sys.argv[2]], "promise-close": ["0a1b2c3d", "scout", "done", sys.argv[2]], "promise-list": ["scout"]}',
      'listed = set(re.findall(r"^ {2}([a-z-]+)(?= |$)", m.USAGE, re.M))',
      'built = {v: m.build_request(v, a)[:2] for v, a in samples.items()}',
      'print(json.dumps({"listed": sorted(listed & set(samples)), "refused": {v: m.schedule_write_refused(*built[v]) for v in built}}))',
      '',
    ].join('\n'))
    const pinned = spawnSync('python3', ['-I', pin, API_PY, what], { env: { PATH: process.env.PATH, MARVEEN_API_BASE: `http://127.0.0.1:${port(api)}` }, encoding: 'utf8', timeout: 20_000 })
    expect([pinned.status, pinned.stderr]).toEqual([0, ''])
    expect(JSON.parse(pinned.stdout)).toEqual({
      listed: ['promise-add', 'promise-close', 'promise-list'],
      refused: { 'promise-add': null, 'promise-close': null, 'promise-list': null },
    })
    expect(seen).toHaveLength(cases.length)
  }, T)

  it('promise_close_reads_reason_file', async () => {
    const argvBefore = readArgv().length
    const reason = '  Kész: "péntekig" elküldve `idézet` $(echo NEM-FUT)\n'
    reply = { status: 200, body: '{"promise":{"id":"0a1b2c3d4","status":"done","close_reason":"Kész: \\"péntekig\\" elküldve `idézet` $(echo NEM-FUT)"}}' }
    for (const [status, id] of [['done', '0a1b2c3d'], ['withdrawn', 'ffffffff']] as const) {
      const r = await run(['promise-close', id, 'scout', status, file('reason.txt', reason)])
      expect([r.code, r.stderr]).toEqual([0, ''])
      const s = seen.at(-1)!
      expect([s.method, s.url]).toEqual(['PUT', `/api/promises/${id}`])
      // exactly the two fields, the reason as the file holds it (untrimmed: the server trims)
      expect(JSON.parse(s.body)).toEqual({ status, close_reason: reason })
      expect(s.headers['x-agent-id']).toBe('scout')
      expect(s.headers.authorization).toBe(`Bearer ${TOKEN}`)
      expect(r.stdout).toBe(reply.body + '\n')
    }
    // the reason may come from stdin as well
    const st = await run(['promise-close', '0a1b2c3d', 'scout', 'done', '-'], { stdin: 'from stdin\n' })
    expect([st.code, st.stderr]).toEqual([0, ''])
    expect(JSON.parse(seen[2].body)).toEqual({ status: 'done', close_reason: 'from stdin\n' })
    // a reason of only a code point JavaScript's trim keeps is a reason
    const lone = `${ZWSP}`
    expect((await run(['promise-close', '0a1b2c3d', 'scout', 'withdrawn', file('reason-lone.txt', lone)])).code).toBe(0)
    expect(JSON.parse(seen[3].body).close_reason).toBe(lone)
    // the reason travels in the file (or stdin), never on the command line, and neither does the credential
    const argv = readArgv().slice(argvBefore)
    expect(argv.filter(a => a.startsWith('promise-'))).toEqual(['promise-close', 'promise-close', 'promise-close', 'promise-close'])
    expect(argv.some(a => a.includes('péntekig') || a.includes('NEM-FUT') || a === 'from stdin' || a === lone)).toBe(false)
    expect(argv).not.toContain(TOKEN)
    expect(seen).toHaveLength(4)
  }, T)

  it('promise_list_defaults_and_filters', async () => {
    // a bare array, the server's own answer: printed as it came, with no table of its own
    const rows = JSON.stringify([
      { id: '0a1b2c3d', agent: 'scout', to_whom: 'ops-lead', what: 'send the report', due_at: 1893456000, card_id: null,
        status: 'open', close_reason: null, nudged_at: null, escalated_at: null, created_at: 1893000000, updated_at: 1893000000 },
      { id: 'ffffffff', agent: 'scout', to_whom: 'release-captain', what: 'review the draft', due_at: 1893500000, card_id: 'CARD-1',
        status: 'open', close_reason: null, nudged_at: null, escalated_at: null, created_at: 1893100000, updated_at: 1893100000 },
    ])
    reply = { status: 200, body: rows }
    const cases: Array<[string[], string]> = [
      // no --status: the open promises
      [['promise-list', 'scout'], '/api/promises?agent=scout&status=open'],
      [['promise-list', 'scout', '--status', 'open'], '/api/promises?agent=scout&status=open'],
      [['promise-list', 'scout', '--status', 'done'], '/api/promises?agent=scout&status=done'],
      [['promise-list', 'scout', '--status', 'withdrawn'], '/api/promises?agent=scout&status=withdrawn'],
      [['promise-list', '--status', 'withdrawn', 'scout'], '/api/promises?agent=scout&status=withdrawn'],
    ]
    for (const [args, url] of cases) {
      const r = await run(args)
      expect([r.code, r.stderr], args.join(' ')).toEqual([0, ''])
      const s = seen.at(-1)!
      // a GET with no body at all
      expect([s.method, s.url, s.body], args.join(' ')).toEqual(['GET', url, ''])
      expect(s.headers['x-agent-id'], args.join(' ')).toBe('scout')
      expect(s.headers.authorization, args.join(' ')).toBe(`Bearer ${TOKEN}`)
      expect(s.headers['content-type'], args.join(' ')).toBeUndefined()
      expect(r.stdout, args.join(' ')).toBe(rows + '\n')
    }
    // both filters always, agent first, the agent encoded by urlencode
    expect((await run(['promise-list', 'report-writer'])).code).toBe(0)
    expect(seen.at(-1)!.url).toBe('/api/promises?agent=report-writer&status=open')
    expect([...new URL(seen[0].url, 'http://x').searchParams.keys()]).toEqual(['agent', 'status'])
    // nothing else is ever sent, and an empty list stays an empty list
    reply = { status: 200, body: '[]' }
    const empty = await run(['promise-list', 'scout'])
    expect([empty.code, empty.stdout]).toEqual([0, '[]\n'])
    expect(seen).toHaveLength(cases.length + 2)
    expect(seen.every(s => s.method === 'GET' && s.body === '')).toBe(true)
  }, T)

  it('promise_cli_rejects_bad_inputs_before_send', async () => {
    const ok = okFile()
    const bom = file('bom.txt', BOM)
    const nul = binFile('nul.txt', Buffer.from('a\0b', 'utf8'))
    const badUtf8 = binFile('bad-utf8.txt', Buffer.from([0x66, 0x6f, 0xff, 0xfe, 0x0a]))
    const bigWhat = file('big-what.txt', 'x'.repeat(8193))
    const mbWhat = file('mb-what.txt', 'é'.repeat(4097)) // 8194 bytes
    const mbWhatEdge = file('mb-what-edge.txt', `${'á'.repeat(4096)}b`) // 8193 bytes
    const bigReason = file('big-reason.txt', 'x'.repeat(2001))
    const mbReason = file('mb-reason.txt', 'ő'.repeat(1001)) // 2002 bytes
    const bomRecipe = file('api-promise.txt', BOM)
    const bomReasonRecipe = file('api-reason.txt', `${BOM}${IDEOGRAPHIC_SPACE}`)
    const dir = join(root, 'a-directory')
    mkdirSync(dir)
    const missing = join(root, 'no-such-file.txt')
    const x = 'x'

    const bad: Array<[string[], { stdin?: string | Buffer }?]> = [
      // argument counts: missing and extra positionals
      [['promise-add'], {}], [['promise-add', 'scout'], {}], [['promise-add', 'scout', 'ops-lead'], {}],
      [['promise-add', 'scout', 'ops-lead', '5'], {}], [['promise-add', 'scout', 'ops-lead', '5', ok, 'extra'], {}],
      [['promise-close'], {}], [['promise-close', '0a1b2c3d'], {}], [['promise-close', '0a1b2c3d', 'scout'], {}],
      [['promise-close', '0a1b2c3d', 'scout', 'done'], {}], [['promise-close', '0a1b2c3d', 'scout', 'done', ok, 'extra'], {}],
      [['promise-list'], {}], [['promise-list', 'scout', 'extra'], {}],
      // options: given twice, without a value, or not part of the verb. No --agent, no body or JSON flag.
      [['promise-add', 'scout', 'ops-lead', '5', ok, '--card', 'a', '--card', 'b'], {}],
      [['promise-add', 'scout', 'ops-lead', '5', '--card', 'a', ok, '--card', 'b'], {}],
      [['promise-add', 'scout', 'ops-lead', '5', ok, '--card'], {}],
      [['promise-add', 'scout', 'ops-lead', '5', ok, '--card', '--status'], {}],
      [['promise-add', 'scout', 'ops-lead', '5', ok, '--card=x'], {}],
      [['promise-add', 'scout', 'ops-lead', '5', ok, '--status', 'open'], {}],
      [['promise-add', 'scout', 'ops-lead', '5', ok, '--agent', 'scout'], {}],
      [['promise-add', 'scout', 'ops-lead', '5', ok, '--body', '{}'], {}], [['promise-add', 'scout', 'ops-lead', '5', ok, '--json'], {}],
      [['promise-close', '0a1b2c3d', 'scout', 'done', ok, '--card', 'a'], {}],
      [['promise-close', '0a1b2c3d', 'scout', 'done', ok, '--status', 'done'], {}],
      [['promise-close', '0a1b2c3d', 'scout', 'done', ok, '--reason', 'x'], {}],
      [['promise-list', 'scout', '--status'], {}], [['promise-list', 'scout', '--status', ''], {}],
      [['promise-list', 'scout', '--status', 'open', '--status', 'done'], {}], [['promise-list', 'scout', '--status=done'], {}],
      [['promise-list', 'scout', '--agent', 'scout'], {}], [['promise-list', 'scout', '--card', 'a'], {}],
      [['promise-list', 'scout', '--json'], {}],
      // the agent: a plain lowercase name
      [['promise-add', 'Scout', 'ops-lead', '5', ok], {}], [['promise-add', 'scout/x', 'ops-lead', '5', ok], {}],
      [['promise-add', '-scout', 'ops-lead', '5', ok], {}], [['promise-add', 'scout\n', 'ops-lead', '5', ok], {}],
      [['promise-add', '', 'ops-lead', '5', ok], {}], [['promise-add', 'a'.repeat(65), 'ops-lead', '5', ok], {}],
      [['promise-add', 'scout ', 'ops-lead', '5', ok], {}],
      [['promise-close', '0a1b2c3d', 'Scout', 'done', ok], {}], [['promise-close', '0a1b2c3d', '', 'done', ok], {}],
      [['promise-list', 'Scout'], {}], [['promise-list', '-scout'], {}], [['promise-list', ''], {}],
      // the promise id: eight lowercase hex characters, exactly
      [['promise-close', 'A1B2C3D4', 'scout', 'done', ok], {}], [['promise-close', 'a1b2c3d', 'scout', 'done', ok], {}],
      [['promise-close', 'a1b2c3d4e', 'scout', 'done', ok], {}], [['promise-close', 'a1b2c3g4', 'scout', 'done', ok], {}],
      [['promise-close', '0a1b2c3d/..', 'scout', 'done', ok], {}], [['promise-close', '../0a1b2c3d', 'scout', 'done', ok], {}],
      [['promise-close', '%61bcd1234', 'scout', 'done', ok], {}], [['promise-close', '0a1b2c3d\n', 'scout', 'done', ok], {}],
      [['promise-close', ' 0a1b2c3d', 'scout', 'done', ok], {}], [['promise-close', '0a1b2c3d/', 'scout', 'done', ok], {}],
      // the card: one path segment
      [['promise-add', 'scout', 'ops-lead', '5', ok, '--card', 'a/b'], {}], [['promise-add', 'scout', 'ops-lead', '5', ok, '--card', ''], {}],
      [['promise-add', 'scout', 'ops-lead', '5', ok, '--card', 'a b'], {}], [['promise-add', 'scout', 'ops-lead', '5', ok, '--card', 'á'], {}],
      [['promise-add', 'scout', 'ops-lead', '5', ok, '--card', 'a.b'], {}], [['promise-add', 'scout', 'ops-lead', '5', ok, '--card', x.repeat(65)], {}],
      // the status: done or withdrawn to close, open, done or withdrawn to list
      [['promise-close', '0a1b2c3d', 'scout', 'open', ok], {}], [['promise-close', '0a1b2c3d', 'scout', 'DONE', ok], {}],
      [['promise-close', '0a1b2c3d', 'scout', 'done ', ok], {}], [['promise-close', '0a1b2c3d', 'scout', 'closed', ok], {}],
      [['promise-close', '0a1b2c3d', 'scout', '', ok], {}],
      [['promise-list', 'scout', '--status', 'Open'], {}], [['promise-list', 'scout', '--status', 'closed'], {}],
      [['promise-list', 'scout', '--status', 'done '], {}], [['promise-list', 'scout', '--status', 'DONE'], {}],
      // the deadline: decimal epoch seconds, 1-12 digits, up to 253402300799. No sign, decimal point, exponent,
      // whitespace, other digits or date text, and no unit or date is ever guessed (a millisecond value is refused).
      ...[
        '', '-1', '+1', '1.0', '1e9', ' 5', '5 ', '5\n', '0x10', '5/6', '2026-12-01', '2026-12-01T10:00:00Z', 'tomorrow', '1d',
        '１２３', '١٢٣', '1234567890123', '253402300800', '999999999999', '1735689600000',
      ].map((due): [string[], { stdin?: string | Buffer }] => [['promise-add', 'scout', 'ops-lead', due, ok], {}]),
      // <to-whom>: a short label, not empty once trimmed, at most 256 bytes once trimmed
      [['promise-add', 'scout', '', '5', ok], {}], [['promise-add', 'scout', '   ', '5', ok], {}],
      [['promise-add', 'scout', '\t\n', '5', ok], {}], [['promise-add', 'scout', NBSP, '5', ok], {}],
      [['promise-add', 'scout', BOM, '5', ok], {}], [['promise-add', 'scout', IDEOGRAPHIC_SPACE, '5', ok], {}],
      [['promise-add', 'scout', `${EM_SPACE}\u2002\u2009`, '5', ok], {}], [['promise-add', 'scout', '--ops-lead', '5', ok], {}],
      [['promise-add', 'scout', x.repeat(257), '5', ok], {}], [['promise-add', 'scout', 'é'.repeat(129), '5', ok], {}],
      [['promise-add', 'scout', `${x.repeat(200)}${'é'.repeat(29)}`, '5', ok], {}], // 258 bytes
      [['promise-add', 'scout', ` ${x.repeat(257)} `, '5', ok], {}],
      // <to-whom> is an argv value, so the helper takes only letters, digits, spaces and . - _ @, on one line
      ...['ops"lead', "ops'lead", 'ops$lead', 'ops`lead', 'ops;lead', 'ops\nlead', 'ops-lead\n', 'ops\tlead',
        `${NBSP}ops-lead${NBSP}`, 'ops/lead', 'ops<lead>', 'ops(lead)', '$(id)', 'ops\\lead',
      ].map((toWhom): [string[], { stdin?: string | Buffer }] => [['promise-add', 'scout', toWhom, '5', ok], {}]),
      // the promised work: a readable file (or stdin) of valid UTF-8, not empty once trimmed, no NUL, at most 8192 bytes
      [['promise-add', 'scout', 'ops-lead', '5', missing], {}], [['promise-add', 'scout', 'ops-lead', '5', dir], {}],
      [['promise-add', 'scout', 'ops-lead', '5', file('empty.txt', '')], {}],
      [['promise-add', 'scout', 'ops-lead', '5', file('blank.txt', ' \t\n\r\x0b\x0c')], {}],
      [['promise-add', 'scout', 'ops-lead', '5', bom], {}], [['promise-add', 'scout', 'ops-lead', '5', bomRecipe], {}],
      [['promise-add', 'scout', 'ops-lead', '5', file('nbsp.txt', `${NBSP}${NBSP}`)], {}],
      [['promise-add', 'scout', 'ops-lead', '5', nul], {}], [['promise-add', 'scout', 'ops-lead', '5', badUtf8], {}],
      [['promise-add', 'scout', 'ops-lead', '5', bigWhat], {}], [['promise-add', 'scout', 'ops-lead', '5', mbWhat], {}],
      [['promise-add', 'scout', 'ops-lead', '5', mbWhatEdge], {}],
      [['promise-add', 'scout', 'ops-lead', '5', '-'], { stdin: ' \n' }], [['promise-add', 'scout', 'ops-lead', '5', '-'], { stdin: '' }],
      [['promise-add', 'scout', 'ops-lead', '5', '-'], { stdin: Buffer.from([0xff, 0xfe, 0x0a]) }],
      // the close reason: the same rules, at most 2000 bytes
      [['promise-close', '0a1b2c3d', 'scout', 'done', missing], {}], [['promise-close', '0a1b2c3d', 'scout', 'done', dir], {}],
      [['promise-close', '0a1b2c3d', 'scout', 'done', file('reason-blank.txt', `${EM_SPACE} `)], {}],
      [['promise-close', '0a1b2c3d', 'scout', 'withdrawn', bom], {}],
      [['promise-close', '0a1b2c3d', 'scout', 'done', bomReasonRecipe], {}],
      [['promise-close', '0a1b2c3d', 'scout', 'done', nul], {}], [['promise-close', '0a1b2c3d', 'scout', 'done', badUtf8], {}],
      [['promise-close', '0a1b2c3d', 'scout', 'done', bigReason], {}], [['promise-close', '0a1b2c3d', 'scout', 'done', mbReason], {}],
      [['promise-close', '0a1b2c3d', 'scout', 'done', '-'], { stdin: BOM }],
      // a bad value is refused before the file is read: an unreadable file does not hide a bad id
      [['promise-close', 'nope', 'scout', 'done', missing], {}],
    ]
    await pool(bad, 8, async ([args, opts]) => {
      const r = await run(args, opts)
      expect(r.code, args.join(' ')).toBe(2)
      expect(r.stderr, args.join(' ')).toMatch(/^FAIL: /)
      expect(r.stdout, args.join(' ')).toBe('')
    })
    expect(seen).toEqual([]) // exit 2 and not one request

    // The trim the helper measures with is JavaScript's, code point for code point. Node's own trim says which
    // code points that removes ...
    const jsTrim: number[] = []
    for (let cp = 0; cp <= 0x10FFFF; cp++) {
      if (cp >= 0xD800 && cp <= 0xDFFF) continue
      if (String.fromCodePoint(cp).trim() === '') jsTrim.push(cp)
    }
    expect(jsTrim).toEqual([
      0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680,
      ...Array.from({ length: 11 }, (_, i) => 0x2000 + i), 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
    ])
    // ... and PROMISE_TRIM_CHARS must remove exactly those over every code point there is (Python's own
    // str.strip() keeps U+FEFF and strips U+0085, so it could not stand in). The module is loaded from the
    // scratch copy; the same driver checks the pieces the entry point cannot be handed from here.
    const driver = file('driver.py', [
      'import importlib.util, json, sys',
      'sys.dont_write_bytecode = True',
      'spec = importlib.util.spec_from_file_location("marveen_api", sys.argv[1])',
      'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
      'js = set(json.load(sys.stdin))',
      'out = {}',
      '# strip() removes the set from both ENDS only, like trim: so that is where each code point is measured,',
      '# and a code point in the middle of a text must always stay -- trim characters included.',
      'cps = [cp for cp in range(0x110000) if not 0xD800 <= cp <= 0xDFFF]',
      'chars = m.PROMISE_TRIM_CHARS',
      'stripped = lambda cp: ("y" + chr(cp)).strip(chars) == "y" and (chr(cp) + "y").strip(chars) == "y"',
      'kept = lambda cp: ("l" + chr(cp) + "r").strip(chars) == "l" + chr(cp) + "r"',
      'out["mismatch"] = [hex(cp) for cp in cps if stripped(cp) != (cp in js)][:40]',
      'out["interior_stripped"] = [hex(cp) for cp in cps if not kept(cp)][:40]',
      'out["checked"] = len(cps)',
      'out["trim_chars"] = sorted(ord(c) for c in m.PROMISE_TRIM_CHARS)',
      'def refused(fn):',
      '    try:',
      '        fn(); return "ACCEPTED"',
      '    except m.UsageError:',
      '        return "UsageError"',
      '# an argument that is not UTF-8 arrives as a lone surrogate: a usage error, never a traceback',
      'out["lone_surrogate_label"] = refused(lambda: m.build_request("promise-add", ["scout", "bad\\udcff", "5", sys.argv[2]]))',
      'out["constants"] = [m.PROMISE_STATUSES, m.PROMISE_ID_RE.pattern, m.NAME_RE.pattern, m.CARD_ID_RE.pattern]',
      'out["original"] = [m.check_promise_text("  text " + c, 256, "to whom") for c in (m.PROMISE_TRIM_CHARS, "\\u0085")]',
      'out["exact"] = [m.check_promise_text(" " + "x" * n + " ", n, "f") == " " + "x" * n + " " for n in (256, 8192, 2000)]',
      'out["over"] = [refused(lambda n=n: m.check_promise_text(" " + "x" * (n + 1) + " ", n, "f")) for n in (256, 8192, 2000)]',
      'out["nul"] = refused(lambda: m.check_promise_text("a\\x00b", 256, "f"))',
      'out["empty"] = [refused(lambda v=v: m.check_promise_text(v, 256, "f")) for v in ("", "  ", "\\ufeff", "\\u00a0")]',
      'print(json.dumps(out))',
      '',
    ].join('\n'))
    const py = spawnSync('python3', ['-I', driver, API_PY, ok], { env: { PATH: process.env.PATH }, input: JSON.stringify(jsTrim), encoding: 'utf8', timeout: 20_000 })
    expect([py.status, py.stderr]).toEqual([0, ''])
    expect(JSON.parse(py.stdout)).toEqual({
      mismatch: [],
      interior_stripped: [],
      checked: 0x110000 - 0x800,
      trim_chars: jsTrim,
      lone_surrogate_label: 'UsageError',
      constants: [['open', 'done', 'withdrawn'], '^[0-9a-f]{8}$', '^[a-z0-9][a-z0-9-]{0,63}$', '^[A-Za-z0-9_-]{1,64}$'],
      original: [`  text ${[...jsTrim.map(cp => String.fromCodePoint(cp))].join('')}`, `  text ${NEL}`],
      exact: [true, true, true],
      over: ['UsageError', 'UsageError', 'UsageError'],
      nul: 'UsageError',
      empty: ['UsageError', 'UsageError', 'UsageError', 'UsageError'],
    })
    // through the entry point too: a file, a reason or a label of only such a code point is empty
    const files = jsTrim.map((cp) => file(`lone-${cp.toString(16)}.txt`, String.fromCodePoint(cp)))
    await pool(files, 8, async (p, i) => {
      expect((await run(['promise-add', 'scout', 'ops-lead', '5', p])).code, `add ${jsTrim[i]}`).toBe(2)
      expect((await run(['promise-close', '0a1b2c3d', 'scout', 'done', p])).code, `close ${jsTrim[i]}`).toBe(2)
      expect((await run(['promise-add', 'scout', String.fromCodePoint(jsTrim[i]), '5', ok])).code, `label ${jsTrim[i]}`).toBe(2)
    })
    expect(seen).toEqual([])

    // an option given twice says so, and an option whose value is missing (the next word is an option too)
    // says that: without the latter, '--card --status' would send card_id '--status', which CARD_ID_RE allows
    const twice = await run(['promise-add', 'scout', 'ops-lead', '5', ok, '--card', 'a', '--card', 'b'])
    expect([twice.code, twice.stderr]).toEqual([2, expect.stringContaining('FAIL: promise-add: --card is given twice')])
    const noValue = await run(['promise-add', 'scout', 'ops-lead', '5', ok, '--card', '--status'])
    expect([noValue.code, noValue.stderr]).toEqual([2, expect.stringContaining('FAIL: --card needs a value')])
    expect((await run(['promise-list', 'scout', '--status', 'open', '--status', 'done'])).stderr).toContain('--status is given twice')
    expect(seen).toEqual([])
    // a failed call prints its own verb's usage lines, so the caller sees the syntax it got wrong
    const usage = await run(['promise-close', 'nope', 'scout', 'done', missing])
    expect(usage.stderr).toContain('  promise-close <id> <agent> done|withdrawn <reason-file>')
    expect(usage.stderr).not.toContain('promise-add <')
    // and a refused call leaves every payload file exactly as it was
    expect(content(bom)).toBe(BOM)
    expect(content(bomRecipe)).toBe(BOM)
    expect(content(bomReasonRecipe)).toBe(`${BOM}${IDEOGRAPHIC_SPACE}`)
    expect(content(bigWhat)).toBe(x.repeat(8193))
    expect(content(nul)).toBe('a\0b')
    expect(readFileSync(badUtf8)).toEqual(Buffer.from([0x66, 0x6f, 0xff, 0xfe, 0x0a]))
    expect(seen).toEqual([])
  }, T)
})

// A recipe payload file (api-<kind>.txt, one fixed name per kind) is emptied after a successful send and an empty
// one stops the call, so an old text is never sent twice; the existing reader owns that. The promise verbs use it
// for the promised work and for the close reason.
describe('marveen-api.sh: a promise recipe file is sent once', () => {
  it('promise_cli_consumes_only_successful_recipe_files', async () => {
    const what = file('api-promise.txt', 'egyszer menjen ki')
    const reason = file('api-reason.txt', 'megvan')
    // a 2xx consumes the file of THAT call only
    expect((await run([...ADD, what])).code).toBe(0)
    expect(seen).toHaveLength(1)
    expect(JSON.parse(seen[0].body).what).toBe('egyszer menjen ki')
    expect(content(what)).toBe('')
    expect(content(reason)).toBe('megvan') // untouched by the add
    // the emptied file stops the next call: nothing stale is sent a second time
    const again = await run([...ADD, what])
    expect(again.code).toBe(2)
    expect(again.stderr).toMatch(/api-promise\.txt is empty: a recipe payload file is emptied after each send/)
    expect(seen).toHaveLength(1)
    expect((await run(['promise-close', '0a1b2c3d', 'scout', 'done', reason])).code).toBe(0)
    expect(JSON.parse(seen[1].body).close_reason).toBe('megvan')
    expect(content(reason)).toBe('')
    expect((await run(['promise-close', '0a1b2c3d', 'scout', 'done', reason])).code).toBe(2)
    expect(seen).toHaveLength(2)

    // an HTTP failure keeps the text for the retry ...
    writeFileSync(what, 'marad a hibánál')
    reply = { status: 500, body: '{"error":"x"}' }
    expect((await run([...ADD, what])).code).toBe(1)
    expect(content(what)).toBe('marad a hibánál')
    expect(JSON.parse(seen[2].body).what).toBe('marad a hibánál')
    // ... which then goes out and consumes it
    reply = { status: 201, body: '{"promise":{"id":"0a1b2c3d4"}}' }
    expect((await run([...ADD, what])).code).toBe(0)
    expect(JSON.parse(seen[3].body).what).toBe('marad a hibánál')
    expect(content(what)).toBe('')

    // ... and so does a transport failure: the request may have been processed, only the answer is missing
    const dead = await closedPort()
    writeFileSync(reason, 'talán elment')
    const unreachable = await run(['promise-close', '0a1b2c3d', 'scout', 'done', reason], { env: { MARVEEN_API_BASE: `http://127.0.0.1:${dead}` } })
    expect(unreachable.code).toBe(3)
    expect(content(reason)).toBe('talán elment')

    // a refusal sends nothing and empties nothing: a bad argument ...
    const before = seen.length
    expect((await run(['promise-close', 'nope', 'scout', 'done', reason])).code).toBe(2)
    expect(content(reason)).toBe('talán elment')
    // ... a recipe file the server would refuse (here: longer than the limit) ...
    writeFileSync(what, 'x'.repeat(8193))
    expect((await run([...ADD, what])).code).toBe(2)
    expect(content(what)).toBe('x'.repeat(8193))
    // ... one that is empty by the server's own trim, although the reader's coarser check let it through ...
    writeFileSync(what, BOM)
    expect((await run([...ADD, what])).code).toBe(2)
    expect(content(what)).toBe(BOM)
    // ... one that is not valid UTF-8 ...
    writeFileSync(what, Buffer.from([0xff, 0xfe]))
    expect((await run([...ADD, what])).code).toBe(2)
    expect(readFileSync(what)).toEqual(Buffer.from([0xff, 0xfe]))
    // ... and an empty recipe file, which the reader itself stops
    writeFileSync(what, '')
    expect((await run([...ADD, what])).code).toBe(2)
    expect(seen).toHaveLength(before)

    // a file with any other name is left as it is
    const plain = file('promise-draft.txt', 'marad')
    expect((await run([...ADD, plain])).code).toBe(0)
    expect(content(plain)).toBe('marad')
    const plainReason = file('close-draft.txt', 'marad ez is')
    expect((await run(['promise-close', '0a1b2c3d', 'scout', 'withdrawn', plainReason])).code).toBe(0)
    expect(content(plainReason)).toBe('marad ez is')
    expect(seen).toHaveLength(before + 2)
  }, T)
})

describe('marveen-api.sh: promise verbs fail loudly and send the credential nowhere else', () => {
  it('promise_cli_preserves_http_and_transport_failures', async () => {
    const argvBefore = readArgv().length
    const outputs: string[] = []
    // exit 1 for every one of them, the server's answer on stderr, and the credential in none of it
    const failed = (r: Run, what: string, status: number) => {
      outputs.push(r.stdout, r.stderr)
      expect(r.stdout + r.stderr, what).not.toContain(TOKEN)
      expect(r.stdout, what).toBe('') // the server's answer goes to stderr
      expect([r.code, r.stderr], what).toEqual([1, expect.stringContaining(`FAIL: HTTP ${status}:`)])
    }
    const what = okFile()
    // another agent's promise: the server answers 403
    reply = { status: 403, body: '{"error":"Only the agent that made the promise closes it","rule":"agent-identity-binding"}' }
    failed(await run(['promise-close', '0a1b2c3d', 'scout', 'done', what]), 'foreign', 403)
    // an unknown id
    reply = { status: 404, body: '{"error":"Promise not found"}' }
    failed(await run(['promise-close', 'ffffffff', 'scout', 'withdrawn', what]), 'missing', 404)
    // already closed another way
    reply = { status: 409, body: '{"error":"Promise already closed"}' }
    failed(await run(['promise-close', '0a1b2c3d', 'scout', 'done', what]), 'conflict', 409)
    // a refused text, and a list this credential may not read
    reply = { status: 400, body: '{"error":"Invalid promise request","field":"due_at"}' }
    failed(await run([...ADD, what]), 'invalid', 400)
    reply = { status: 403, body: '{"error":"nope"}' }
    failed(await run(['promise-list', 'scout']), 'denied', 403)
    expect(seen.map(s => `${s.method} ${s.url}`)).toEqual([
      'PUT /api/promises/0a1b2c3d', 'PUT /api/promises/ffffffff', 'PUT /api/promises/0a1b2c3d', 'POST /api/promises',
      'GET /api/promises?agent=scout&status=open',
    ])
    expect(seen.every(s => s.headers.authorization === `Bearer ${TOKEN}`)).toBe(true)

    // exit 3: the dashboard cannot be reached
    const dead = await closedPort()
    const calls = seen.length
    const unreachable = await run([...ADD, what], { env: { MARVEEN_API_BASE: `http://127.0.0.1:${dead}` } })
    outputs.push(unreachable.stdout, unreachable.stderr)
    expect([unreachable.code, unreachable.stdout, unreachable.stderr]).toEqual([3, '', expect.stringContaining('could not be reached')])
    expect(seen).toHaveLength(calls)

    // POST has no request deduplication key, so a failed add is NOT retried: one attempt per call
    reply = { status: 500, body: '{"error":"boom"}' }
    expect((await run([...ADD, what])).code).toBe(1)
    expect(seen).toHaveLength(calls + 1)
    reply = { status: 503, body: '{"error":"later"}' }
    expect((await run([...ADD, what])).code).toBe(1)
    expect(seen).toHaveLength(calls + 2)

    // a redirect is not followed, so the credential never reaches another host ...
    reply = { status: 302, body: '', headers: { Location: `http://127.0.0.1:${port(other)}/steal` } }
    const redirected = await run(['promise-list', 'scout'])
    outputs.push(redirected.stdout, redirected.stderr)
    expect(redirected.code).toBe(1)
    expect(otherHits).toBe(0)
    expect(seen).toHaveLength(calls + 3) // the refused call itself reached the dashboard; the target got nothing
    // ... and the origin and token-file restrictions of the entry point hold for these verbs too
    const offLoopback = await run(['promise-list', 'scout'], { env: { MARVEEN_API_BASE: 'http://example.invalid:3420' } })
    expect([offLoopback.code, offLoopback.stderr]).toEqual([2, expect.stringContaining('neither loopback')])
    const wrongTokenFile = await run([...ADD, what], { env: { MARVEEN_TOKEN_FILE: what } })
    expect([wrongTokenFile.code, wrongTokenFile.stderr]).toEqual([2, expect.stringContaining('must name a .dashboard-token file')])
    const noToken = await run(['promise-list', 'scout'], { env: { MARVEEN_TOKEN_FILE: join(root, 'agents', 'nobody', '.dashboard-token') } })
    expect([noToken.code, noToken.stderr]).toEqual([2, expect.stringMatching(/no readable token file/)])
    expect(seen).toHaveLength(calls + 3)

    // nowhere but the Authorization header: not in any output, and not on any command line the entry point
    // handed to its interpreter
    expect(outputs.join('\n')).not.toContain(TOKEN)
    expect(readArgv().slice(argvBefore)).not.toContain(TOKEN)
  }, T)
})
