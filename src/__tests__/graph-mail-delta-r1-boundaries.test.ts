// R1 boundary regressions: the real CLI, state and client on real temporary 0700 directories with synthetic identity and
// page JSON. Only node:fs lstatSync is wrapped, as a pass-through that reports a flagged owner for one flagged path; it is
// disabled until a test sets it, so a foreign directory owner is simulated without chown, sudo or a fake filesystem.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import type { PathLike, Stats } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runGraphMailDeltaCli, type GraphMailDeltaServices } from '../graph-mail-delta-cli.js'

const fault = vi.hoisted(() => ({ path: '', uid: 0 }))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const { lstatSync } = actual
  const wrapped = (path: PathLike, options?: { throwIfNoEntry?: false }): Stats => {
    const stat = lstatSync(path, options)
    return fault.path !== '' && String(path) === fault.path
      ? new Proxy(stat, { get: (target, key) => (key === 'uid' ? fault.uid : Reflect.get(target, key)) })
      : stat
  }
  return { ...actual, lstatSync: wrapped }
})

const UNAVAILABLE = 'MAIL_DELTA_UNAVAILABLE'
const IDENTITY = { tenantId: 'synthetic-tenant', clientId: 'synthetic-client', mailbox: 'synthetic-mailbox' }
const FOREIGN = process.getuid?.() === 4242 ? 4243 : 4242 // Never root and never this account, whoever runs the suite.
const PENDING = /^MAIL_DELTA_PENDING batch=[0-9a-f-]{36} kind=bootstrap count=1\nACTION: /
const REJECTED = { code: 1, stdout: '', stderr: UNAVAILABLE }
const USAGE = { code: 2, stdout: '', stderr: UNAVAILABLE }
const ACCEPTED = { code: 0, stdout: expect.stringMatching(PENDING), stderr: '' }
const created: string[] = []
const temp = (mode: number): string => { const path = mkdtempSync(join(realpathSync(tmpdir()), 'mail-delta-r1-')); created.push(path); chmodSync(path, mode); return path }
afterEach(() => {
  fault.path = ''
  fault.uid = 0
  for (const path of created.splice(0)) rmSync(path, { recursive: true, force: true })
})

// Fake Graph wrapper: no URL, bearer or network. The COMPLETE page is enqueued and the stream closed inside start(), so
// every reader.read() is already fulfilled when the race is built; a real Response wraps that very stream.
const prebuffered = (folder: string, requestSignal: AbortSignal) => {
  const resource = `https://graph.microsoft.com/v1.0/users/${IDENTITY.mailbox}/mailFolders/${encodeURIComponent(folder)}/messages/delta`
  const bytes = new TextEncoder().encode(JSON.stringify({
    value: [{ id: 'synthetic-1', receivedDateTime: '2026-01-01T00:00:00Z' }], '@odata.deltaLink': `${resource}?$deltatoken=opaque`,
  }))
  const stream = new ReadableStream<Uint8Array>({ start: (controller) => { controller.enqueue(bytes); controller.close() } })
  const response = new Response(stream)
  const body = response.body!
  const cancelled = vi.spyOn(body, 'cancel') // The cleanup path must still discard a body it declines to read.
  const graphFetch: GraphMailDeltaServices['graphFetch'] = async (_path, init) => init.consumeResponse(response, requestSignal)
  return { graphFetch, cancelled, body }
}
const services = (graphFetch: GraphMailDeltaServices['graphFetch']): GraphMailDeltaServices => ({ loadCredentials: vi.fn().mockReturnValue(IDENTITY), graphFetch: vi.fn(graphFetch) })
const run = (args: string[], deps: GraphMailDeltaServices) => runGraphMailDeltaCli(args, deps)
const noRequest = (deps: GraphMailDeltaServices) => expect(deps.graphFetch).not.toHaveBeenCalled()
const serving = (requestSignal: AbortSignal) => prebuffered('inbox', requestSignal).graphFetch

describe('ensureDirectory ancestor ownership', () => {
  // Array rows arrive as positional arguments: the label first, the numeric setting second.
  it.each([['0755', 0o755], ['1777', 0o1777]])('a foreign nonroot %s parent is rejected before leaf creation, lock or request', async (_label, mode) => {
    const parent = join(temp(0o700), 'parent')
    mkdirSync(parent, mode)
    chmodSync(parent, mode) // mkdir is masked by the umask; the mode under test must be exact.
    fault.path = parent
    fault.uid = FOREIGN
    const deps = services(serving(new AbortController().signal))
    expect(await run(['check', '--state-dir', join(parent, 'leaf')], deps)).toEqual(REJECTED)
    expect(deps.loadCredentials).toHaveBeenCalledTimes(1)
    noRequest(deps)
    expect(readdirSync(parent)).toEqual([])
  })

  it.each([['its real owner', undefined], ['root', 0]])('a parent owned by %s is accepted and the leaf is created', async (_label, uid) => {
    const parent = join(temp(0o700), 'parent')
    mkdirSync(parent, 0o755)
    if (uid !== undefined) { fault.path = parent; fault.uid = uid }
    const deps = services(serving(new AbortController().signal))
    expect(await run(['check', '--state-dir', join(parent, 'leaf')], deps)).toEqual(ACCEPTED)
    expect(deps.graphFetch).toHaveBeenCalledTimes(1)
    expect(readdirSync(join(parent, 'leaf'))).toEqual(['state.json'])
  })
})

describe('readBoundedPage against a fully prebuffered body', () => {
  it('an intact request signal yields the page: bootstrap, code 0 and a state write', async () => {
    const stateDir = temp(0o700)
    const { graphFetch, cancelled, body } = prebuffered('inbox', new AbortController().signal)
    const deps = services(graphFetch)
    expect(await run(['check', '--state-dir', stateDir], deps)).toEqual(ACCEPTED)
    expect(deps.graphFetch).toHaveBeenCalledTimes(1)
    expect(cancelled).not.toHaveBeenCalled()
    expect(body.locked).toBe(false)
    expect(readdirSync(stateDir)).toEqual(['state.json'])
  })

  it('an independently pre-aborted request signal yields code 1, the fixed error, a cancelled body and no state write', async () => {
    const stateDir = temp(0o700)
    const { graphFetch, cancelled, body } = prebuffered('inbox', AbortSignal.abort())
    const deps = services(graphFetch)
    expect(await run(['check', '--state-dir', stateDir], deps)).toEqual(REJECTED)
    expect(deps.graphFetch).toHaveBeenCalledTimes(1)
    expect(cancelled).toHaveBeenCalledTimes(1)
    expect(body.locked).toBe(false)
    expect(readdirSync(stateDir)).toEqual([])
  })
})

describe('argument boundaries', () => {
  it.each([
    ['folder "."', ['check', '--state-dir', 'STATE', '--folder', '.']],
    ['folder ".."', ['pending', '--state-dir', 'STATE', '--folder', '..']],
    ['a lone high surrogate in folder', ['check', '--state-dir=STATE', '--folder=a\uD800']],
    ['a lone low surrogate in folder', ['ack', '--state-dir', 'STATE', '--folder', '\uDC00b', '--batch', '11111111-2222-4334-8444-555555555555']],
    ['a lone high surrogate in state-dir', ['check', '--state-dir', 'STATE\uD800']],
    ['a lone low surrogate in state-dir', ['pending', '--state-dir=STATE\uDC00']],
  ])('%s is code 2 before credentials, state or network', async (_name, template) => {
    const root = temp(0o700)
    const deps = services(serving(new AbortController().signal))
    expect(await run(template.map((token) => token.replace('STATE', root)), deps)).toEqual(USAGE)
    expect(deps.loadCredentials).not.toHaveBeenCalled()
    noRequest(deps)
    expect(readdirSync(root)).toEqual([])
  })

  it('paired Unicode in folder and state-dir keeps the "--x=y" spelling working end to end', async () => {
    const folder = 'café-👄'
    const stateDir = join(temp(0o700), folder)
    const deps = services(prebuffered(folder, new AbortController().signal).graphFetch)
    expect(await run(['check', `--state-dir=${stateDir}`, `--folder=${folder}`], deps)).toEqual(ACCEPTED)
    expect(deps.loadCredentials).toHaveBeenCalledTimes(1)
    expect(deps.graphFetch).toHaveBeenCalledTimes(1)
    expect(readdirSync(stateDir)).toEqual(['state.json'])
  })
})
