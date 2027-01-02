// SIGTERM and SIGINT against the real state module, in a real isolated child process that holds its lock and blocks
// inside a synthetic transport. The child is this Node binary with the tsx loader the documented command line uses
// and imports the unchanged state module; its identity, pages and directories are synthetic. Nothing here touches
// credentials, the network, schedules, or the signals of the Vitest worker itself.
import { spawn } from 'node:child_process'
import { lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import { ackMailDelta, checkMailDelta, pendingMailDelta } from '../graph-mail-delta-state.js'
import type { MailDeltaCheckOptions } from '../graph-mail-delta-state.js'
import type { MailDeltaTransport } from '../graph-mail-delta-client.js'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const MODULE = pathToFileURL(join(ROOT, 'src', 'graph-mail-delta-state.ts')).href
const UNAVAILABLE = 'MAIL_DELTA_UNAVAILABLE'
const SECRET = 'SYNTHETIC-SECRET'
const IDENTITY = { tenantId: 'tenant', clientId: 'client', mailbox: 'user', folder: 'inbox' }
const BASE = 'https://graph.microsoft.com/v1.0/users/user/mailFolders/inbox/messages/delta'
const LIMIT = 15000 // Nothing below is unbounded: every wait for a child ends by then.
const TIMEOUT = 60000
type Signal = 'SIGTERM' | 'SIGINT'
const link = (token: string): string => `${BASE}?$deltatoken=${token}`
const page = (body: unknown): { status: 200; body: unknown; bytes: number } => ({ status: 200, body, bytes: Buffer.byteLength(JSON.stringify(body)) })
const last = (token: string) => page({ value: [], '@odata.deltaLink': link(token) })
const stateFile = (directory: string): string => join(directory, 'state.json')
const lockFile = (directory: string): string => join(directory, 'state.lock')
const entries = (directory: string): string[] => readdirSync(directory).sort()
const mode = (path: string): number => lstatSync(path).mode & 0o7777
const failure = async (run: () => Promise<unknown>, code: string): Promise<void> => {
  const error: unknown = await run().then(() => undefined, (reason: unknown) => reason)
  expect([error instanceof Error, String(error)]).toEqual([true, `Error: ${code}`])
}

// The whole child program. It imports the real state module from the file URL given as its first argument and works
// on the directories that follow the mode. `hold` runs one check per directory and reports each index once its lock is
// taken and the transport entered; `after` completes one check per directory and then idles. Every round is bounded.
const CHILD = `
const [stateModule, mode, ...directories] = process.argv.slice(1)
const { checkMailDelta } = await import(stateModule)
const identity = { tenantId: 'tenant', clientId: 'client', mailbox: 'user', folder: 'inbox' }
const page = { status: 200, body: { value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/users/user/mailFolders/inbox/messages/delta?$deltatoken=next' } }
page.bytes = Buffer.byteLength(JSON.stringify(page.body))
// Never answers by itself: only the round's own budget can end it.
const stalled = (_path, options) => new Promise((_resolve, reject) => {
  options.signal.addEventListener('abort', () => reject(new Error('synthetic transport aborted')), { once: true })
})
const check = (stateDir, transport) => checkMailDelta({ stateDir, identity, transport, limits: { timeoutMs: 10000 } })
if (mode === 'hold') {
  const results = await Promise.allSettled(directories.map((stateDir, index) => check(stateDir, (path, options) => {
    console.log('HELD ' + index)
    return stalled(path, options)
  })))
  console.log('SETTLED ' + results.map((result) => result.status).join(','))
} else {
  for (const [index, stateDir] of directories.entries()) {
    console.log('AFTER ' + index + ' ' + await check(stateDir, async () => page).then((value) => JSON.stringify(value), (error) => error.message))
  }
  setInterval(() => {}, 1000) // Idle until it is signalled: no lock is held, so nothing should be listening.
}
`

// Every test works inside a fresh private 0700 directory, by its canonical path as on macOS, that is removed afterwards.
const directories: string[] = []
const sandbox = (): string => { const directory = mkdtempSync(join(realpathSync(tmpdir()), 'mail-delta-signals-')); directories.push(directory); return directory }
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

// A committed record to interrupt: an acknowledged empty bootstrap leaves one cursor and nothing pending, so the
// next check has to fetch, which is where the child blocks.
const committed = async (directory: string): Promise<MailDeltaCheckOptions> => {
  const options = { stateDir: directory, identity: IDENTITY, transport: vi.fn<MailDeltaTransport>().mockResolvedValue(last('end')) }
  const first = await checkMailDelta(options)
  if (first.action !== 'wake') throw new Error('expected a pending batch')
  await ackMailDelta(options, first.batchId)
  return options
}

interface Exited { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }
interface Child {
  reported: (...lines: string[]) => Promise<void>
  exited: () => Promise<Exited>
  send: (signal: Signal) => void
  stop: () => Promise<Exited>
}
const within = <T>(promise: Promise<T>, label: string): Promise<T> => new Promise<T>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`gave up waiting for ${label} after ${LIMIT} ms`)), LIMIT)
  promise.then((value) => { clearTimeout(timer); resolve(value) }, (error: unknown) => { clearTimeout(timer); reject(error) })
})
// Starts the child for `mode` over `state directories` with nothing inherited from this environment except the
// checkout it resolves `tsx` from. Every wait for it is bounded and `stop` never leaves it running.
// Node 26 deprecates module.register(), which tsx (4.21) still calls: the DEP0205 warning went to the child's stderr,
// which every exit below expects to be empty, and failed them on a Node 26 host. Only that one warning is silenced
// for the child; anything else it writes to stderr still fails the comparison.
const CHILD_ENV = { NODE_OPTIONS: '--disable-warning=DEP0205' }
const launch = (mode: 'hold' | 'after', state: string[]): Child => {
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', CHILD, MODULE, mode, ...state], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: CHILD_ENV })
  const output = { stdout: '', stderr: '' }
  let exit: Exited | undefined
  const waiters = new Set<() => void>()
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => { output.stdout += chunk; for (const wake of waiters) wake() })
  child.stderr.on('data', (chunk: string) => { output.stderr += chunk })
  const exited = new Promise<Exited>((resolve) => {
    child.on('error', () => undefined) // A child that could not start ends the same way, with its output collected.
    child.on('close', (code, signal) => { const completed: Exited = { code, signal, ...output }; exit = completed; for (const wake of waiters) wake(); resolve(completed) })
  })
  return {
    send: (signal) => { child.kill(signal) },
    exited: () => within(exited, 'the child to exit'),
    stop: async () => { if (exit === undefined) child.kill('SIGKILL'); return within(exited, 'the stopped child to exit') },
    reported: (...lines) => new Promise<void>((resolve, reject) => {
      const done = (settle: () => void): void => { clearTimeout(timer); waiters.delete(wake); settle() }
      const wake = (): void => {
        if (lines.every((line) => output.stdout.split('\n').includes(line))) return void done(resolve)
        if (exit !== undefined) done(() => reject(new Error(`the child ended as ${JSON.stringify(exit)} before reporting ${lines.join(' ')}`)))
      }
      const timer = setTimeout(() => done(() => reject(new Error(`the child did not report ${lines.join(' ')} within ${LIMIT} ms; ${JSON.stringify(output)}`))), LIMIT)
      waiters.add(wake); wake()
    })
  }
}
// One child holding a lock in every directory is signalled while it blocks. Each lock is verified to be a file first,
// `interfere` may change what its path names meanwhile, and the exit must be the conventional code of a caught signal,
// by no signal itself, with nothing but the hold reports ever written: the interrupted checks never continued.
const interrupted = async (state: string[], signal: Signal, code: number, interfere?: (locks: string[], acquired: number[]) => void): Promise<void> => {
  const reports = state.map((_directory, index) => `HELD ${index}`)
  const child = launch('hold', state)
  try {
    await child.reported(...reports)
    const locks = state.map(lockFile)
    const acquired = locks.map((lock) => lstatSync(lock).ino)
    expect(locks.map((lock) => lstatSync(lock).isFile())).toEqual(state.map(() => true))
    interfere?.(locks, acquired)
    child.send(signal)
    expect(await child.exited()).toEqual({ code, signal: null, stdout: reports.map((report) => `${report}\n`).join(''), stderr: '' })
  } finally { await child.stop() }
}

it.each([['SIGTERM', 143], ['SIGINT', 130]] as const)('%s while a check blocks inside its transport releases exactly the lock it owns, leaves the record byte for byte and blocks nothing afterwards', async (signal, code) => {
  const directory = join(sandbox(), 'state')
  const options = await committed(directory)
  const saved = readFileSync(stateFile(directory))
  await interrupted([directory], signal, code)
  expect([entries(directory), readFileSync(stateFile(directory)).equals(saved)]).toEqual([['state.json'], true])
  // No lock is left to refuse the next operation: pending is answered and the next check resumes from the same cursor.
  expect(await pendingMailDelta(options)).toBeNull()
  expect(await checkMailDelta({ ...options, transport: vi.fn<MailDeltaTransport>().mockResolvedValue(last('next')) })).toEqual({ action: 'skip' })
  expect(JSON.parse(readFileSync(stateFile(directory), 'utf8'))).toMatchObject({ committed: { cursor: link('next'), knownIds: [] }, pending: null })
}, TIMEOUT)

it('never removes a file that took the place and name of the lock it acquired: the replacement survives the signal and goes on refusing every operation', async () => {
  const directory = join(sandbox(), 'state')
  const options = await committed(directory)
  const saved = readFileSync(stateFile(directory))
  const displaced = join(directory, 'displaced.lock')
  let replacement = 0
  let acquired = 0
  await interrupted([directory], 'SIGTERM', 143, ([lock], [held]) => {
    renameSync(lock, displaced) // The acquired file itself lives on under another name.
    writeFileSync(lock, `${SECRET} replacement lock`, { mode: 0o600 })
    ;[acquired, replacement] = [held, lstatSync(lock).ino]
    expect([replacement !== acquired, lstatSync(displaced).ino]).toEqual([true, acquired])
  })
  // Only a path still naming the acquired inode is removed: neither the replacement nor the displaced file was touched.
  expect([readFileSync(lockFile(directory), 'utf8'), mode(lockFile(directory)), lstatSync(lockFile(directory)).ino, lstatSync(displaced).ino, entries(directory)]).toEqual([`${SECRET} replacement lock`, 0o600, replacement, acquired, ['displaced.lock', 'state.json', 'state.lock']])
  expect(readFileSync(stateFile(directory)).equals(saved)).toBe(true)
  // The replacement is somebody else's as far as this process knows: it is never stolen, not even now.
  const transport = vi.fn<MailDeltaTransport>().mockResolvedValue(last('next'))
  await failure(() => checkMailDelta({ ...options, transport }), UNAVAILABLE)
  await failure(() => pendingMailDelta(options), UNAVAILABLE)
  expect(transport).not.toHaveBeenCalled()
  expect([readFileSync(lockFile(directory), 'utf8'), readFileSync(stateFile(directory)).equals(saved)]).toEqual([`${SECRET} replacement lock`, true])
  rmSync(lockFile(directory)) // The operator's verified recovery is what makes room again.
  expect(await pendingMailDelta(options)).toBeNull()
}, TIMEOUT)

it('treats a lock that vanished while it was held as already cleaned: nothing is recreated and the record stays as it was', async () => {
  const directory = join(sandbox(), 'state')
  const options = await committed(directory)
  const saved = readFileSync(stateFile(directory))
  await interrupted([directory], 'SIGTERM', 143, ([lock]) => { rmSync(lock) })
  expect([entries(directory), readFileSync(stateFile(directory)).equals(saved)]).toEqual([['state.json'], true])
  expect(await pendingMailDelta(options)).toBeNull()
  expect(await checkMailDelta({ ...options, transport: vi.fn<MailDeltaTransport>().mockResolvedValue(last('next')) })).toEqual({ action: 'skip' })
}, TIMEOUT)

it('releases every lock one process owns, including the one taken for a first run that had no record yet', async () => {
  const seasoned = join(sandbox(), 'seasoned')
  const options = await committed(seasoned)
  const saved = readFileSync(stateFile(seasoned))
  const fresh = join(sandbox(), 'fresh') // Never used: the child creates it and is interrupted during its bootstrap round.
  await interrupted([seasoned, fresh], 'SIGINT', 130)
  expect([entries(seasoned), readFileSync(stateFile(seasoned)).equals(saved), entries(fresh)]).toEqual([['state.json'], true, []])
  expect(await pendingMailDelta(options)).toBeNull()
  expect(await checkMailDelta({ stateDir: fresh, identity: IDENTITY, transport: vi.fn<MailDeltaTransport>().mockResolvedValue(last('end')) })).toMatchObject({ action: 'wake', kind: 'bootstrap', count: 0 })
}, TIMEOUT)

it.each([
  ['a completed check', 'AFTER 0 {"action":"skip"}', ['state.json'], false],
  ['a refused foreign lock', `AFTER 0 ${UNAVAILABLE}`, ['state.json', 'state.lock'], true],
] as const)('keeps no listener once %s has ended: a later signal ends the child the default way, without a caught-signal code, and releases nothing', async (_case, report, left, foreign) => {
  const directory = join(sandbox(), 'state')
  await committed(directory)
  if (foreign) writeFileSync(lockFile(directory), `${SECRET} foreign lock`, { mode: 0o600 })
  const before = entries(directory).map((entry) => readFileSync(join(directory, entry)))
  const child = launch('after', [directory])
  try {
    await child.reported(report)
    child.send('SIGTERM')
    // Not caught, so no 143: the signal itself is what the child died of.
    expect(await child.exited()).toEqual({ code: null, signal: 'SIGTERM', stdout: `${report}\n`, stderr: '' })
  } finally { await child.stop() }
  // A completed check committed its cursor; the refused one changed nothing and its foreign lock is still exactly as written.
  const after = entries(directory).map((entry) => readFileSync(join(directory, entry)))
  expect(entries(directory)).toEqual([...left])
  if (foreign) expect(after).toEqual(before)
  else expect(JSON.parse(after[0].toString('utf8'))).toMatchObject({ committed: { cursor: link('next') }, pending: null })
}, TIMEOUT)

it('shares exactly one listener per signal between all held locks and afterwards removes only its own, whether the operations succeed, fail or are refused', async () => {
  const application = (): void => undefined // The application's own listener, registered before anything was held.
  process.on('SIGTERM', application); process.on('SIGINT', application)
  const registered = vi.spyOn(process, 'on')
  try {
    const before = { SIGTERM: process.listeners('SIGTERM'), SIGINT: process.listeners('SIGINT') }
    const held = (): { SIGTERM: unknown[]; SIGINT: unknown[] } => ({ SIGTERM: process.listeners('SIGTERM'), SIGINT: process.listeners('SIGINT') })
    const oneMore = (extra: unknown[] = []): { SIGTERM: unknown[]; SIGINT: unknown[] } => ({ SIGTERM: [...before.SIGTERM, ...extra, expect.any(Function)], SIGINT: [...before.SIGINT, ...extra, expect.any(Function)] })
    const signal = (): number => registered.mock.calls.filter(([name]) => name === 'SIGTERM' || name === 'SIGINT').length
    const one = await committed(join(sandbox(), 'one'))
    const two = await committed(join(sandbox(), 'two'))
    expect(held()).toEqual(before) // Two ordinary operations came and went without a trace.
    // Two checks hold their two locks at once, and see the application's listener kept alongside exactly one module listener.
    let release!: () => void
    let seen: ReturnType<typeof held> | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const transport = vi.fn<MailDeltaTransport>(async () => { seen = held(); await gate; return last('next') })
    const first = checkMailDelta({ ...one, transport })
    const second = checkMailDelta({ ...two, transport })
    void first.catch(() => {}); void second.catch(() => {})
    try {
      await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2), { timeout: LIMIT })
      expect(held()).toEqual(oneMore())
    } finally { release(); await Promise.allSettled([first, second]) }
    expect([await first, await second, transport.mock.calls.length]).toEqual([{ action: 'skip' }, { action: 'skip' }, 2])
    expect([seen, held()]).toEqual([oneMore(), before])
    // A check that fails releases its lock and its listener the same way.
    const broken = vi.fn<MailDeltaTransport>(async () => { seen = held(); throw new Error(`${SECRET} offline`) })
    await failure(() => checkMailDelta({ ...one, transport: broken }), UNAVAILABLE)
    expect([seen, held()]).toEqual([oneMore(), before])
    // A listener the application adds while a lock is held is kept, and outlives the module's own.
    const late = (): void => undefined
    let free!: () => void
    const opened = new Promise<void>((resolve) => { free = resolve })
    seen = undefined
    const waiting = vi.fn<MailDeltaTransport>(async () => { process.on('SIGINT', late); seen = held(); await opened; return last('later') })
    const third = checkMailDelta({ ...one, transport: waiting })
    void third.catch(() => {})
    try {
      await vi.waitFor(() => expect(waiting).toHaveBeenCalledTimes(1), { timeout: LIMIT })
      expect(held()).toEqual({ SIGTERM: oneMore().SIGTERM, SIGINT: [...oneMore().SIGINT, late] })
    } finally { free(); await Promise.allSettled([third]) }
    expect(await third).toEqual({ action: 'skip' })
    expect([seen, held()]).toEqual([{ SIGTERM: oneMore().SIGTERM, SIGINT: [...oneMore().SIGINT, late] }, { SIGTERM: before.SIGTERM, SIGINT: [...before.SIGINT, late] }])
    process.off('SIGINT', late)
    // A lock somebody else already holds is refused before anything is held: no listener is registered for it.
    const lock = lockFile(two.stateDir)
    writeFileSync(lock, `${SECRET} foreign lock`, { mode: 0o600 })
    const count = signal()
    await failure(() => checkMailDelta(two), UNAVAILABLE)
    await failure(() => pendingMailDelta(two), UNAVAILABLE)
    expect([signal(), held(), readFileSync(lock, 'utf8'), mode(lock)]).toEqual([count, before, `${SECRET} foreign lock`, 0o600])
  } finally { registered.mockRestore(); process.off('SIGTERM', application); process.off('SIGINT', application) }
}, TIMEOUT)
