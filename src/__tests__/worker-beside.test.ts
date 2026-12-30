// A new agent's CLAUDE.md and SOUL.md are asked for together, but the worker ran them one after the other in one
// session, while the other session stood idle. The SOUL.md now goes to that one. This file pins when it may (the same
// model and account are configured for both), that a second session that is down costs time and not the file, and that
// nothing else moved. How long it may hold the queue there: worker-beside-queue.test.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const calls: Array<{ via: string; message: string; timeoutMs: number }> = []
vi.mock('../web/fleet-freeze.js', () => ({ isFleetFrozen: () => false }))
vi.mock('../web/agent-worker.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-worker.js')>()),
  runViaWorker: async (message: string, timeoutMs: number) => { calls.push({ via: 'worker', message, timeoutMs }); return { text: '# ok' } },
  runBesideWorker: async (message: string, timeoutMs: number) => { calls.push({ via: 'beside', message, timeoutMs }); return { text: '# ok' } },
}))
const real = await vi.importActual<typeof import('../web/agent-worker.js')>('../web/agent-worker.js')
const { BESIDE_LIMIT_MS, makeWorkerCtx, runBesideWorker, sessionsWriteAlike } = real

const slow = makeWorkerCtx('w', '/tmp/w')
const fast = makeWorkerCtx('w-fast', '/tmp/wf')
type Answer = Awaited<ReturnType<typeof real.runViaWorker>>

/** Runs the real function with a stand-in for the two sessions; `fastMs` is how long the fast one takes on the clock. */
async function beside(answers: { fast: Answer; slow?: Answer }, opts: { fastMs?: number; fastCtx?: typeof fast } = {}) {
  const asked: Array<[string | undefined, number, number?]> = []
  const run = async (_m: string, timeoutMs: number, priority?: 'fast' | 'slow', holdMs?: number) => {
    asked.push(holdMs === undefined ? [priority, timeoutMs] : [priority, timeoutMs, holdMs])
    if (priority === 'fast') vi.setSystemTime(Date.now() + (opts.fastMs ?? 0))
    return priority === 'fast' ? answers.fast : answers.slow ?? { text: 'from slow' }
  }
  vi.useFakeTimers({ now: 1_000_000, toFake: ['Date'] })
  try {
    return { result: await runBesideWorker('prompt', 60_000, run, [slow, opts.fastCtx ?? fast]), asked }
  } finally { vi.useRealTimers() }
}

beforeEach(() => { calls.length = 0; delete process.env.MARVEEN_AGENT_BACKEND })

describe('which session may take the second request', () => {
  it('the fast one, when it runs what the slow one runs', () => expect(sessionsWriteAlike(slow, fast)).toBe(true))
  it('not when it has a model of its own: a smaller one would write the personality', () => {
    expect(sessionsWriteAlike(slow, makeWorkerCtx('w-fast', '/tmp/wf', 'claude-small'))).toBe(false)
  })
  it('not when another account is configured for it, in either direction', () => {
    expect(sessionsWriteAlike(slow, makeWorkerCtx('w-fast', '/tmp/wf', null, '/t/fast'))).toBe(false)
    expect(sessionsWriteAlike(makeWorkerCtx('w', '/tmp/w', null, '/t/slow'), fast)).toBe(false)
  })
  it('an empty token setting is the same as none, and one shared file is the same setting', () => {
    expect(sessionsWriteAlike(makeWorkerCtx('w', '/tmp/w', null, ''), fast)).toBe(true)
    expect(sessionsWriteAlike(makeWorkerCtx('w', '/tmp/w', null, '/t/a'), makeWorkerCtx('w-fast', '/tmp/wf', null, '/t/a'))).toBe(true)
  })
})

describe('running beside the first request', () => {
  it('goes to the fast session, with the short limit there, and that is all', async () => {
    const { result, asked } = await beside({ fast: { text: 'from fast' } })
    expect(result).toEqual({ text: 'from fast' })
    expect(asked).toEqual([['fast', 60_000, BESIDE_LIMIT_MS]])
  })
  it('sessions that differ: the slow one, as before', async () => {
    const { result, asked } = await beside({ fast: { text: 'from fast' } }, { fastCtx: makeWorkerCtx('w-fast', '/tmp/wf', 'claude-small') })
    expect(result.text).toBe('from slow')
    expect(asked).toEqual([['slow', 60_000]])
  })
  it.each([
    ['is not ready', { text: null, error: 'worker session not ready' }],
    ['died', { text: null, error: 'worker session died mid-request' }],
    ['lost its login (the slow one is tried before the API is billed)', { text: null, error: 'worker auth failed', authFailed: true }],
  ])('a fast session that %s: the slow one does it, in the time that is left', async (_what, answer) => {
    const { result, asked } = await beside({ fast: answer }, { fastMs: 20_000 })
    expect(result).toEqual({ text: 'from slow' })
    expect(asked).toEqual([['fast', 60_000, BESIDE_LIMIT_MS], ['slow', 40_000]])
  })
  it('a fast session that used up the time: its error comes back, nobody waits twice', async () => {
    const answer = { text: null, error: 'worker timeout after 60s' }
    const { result, asked } = await beside({ fast: answer }, { fastMs: 60_000 })
    expect(result).toEqual(answer)
    expect(asked).toEqual([['fast', 60_000, BESIDE_LIMIT_MS]])
  })
})

describe('who asks for it', () => {
  it('runAgent only when told, otherwise as before', async () => {
    const { runAgent } = await import('../agent.js')
    await runAgent('a', undefined, undefined, false, undefined, undefined, { beside: true, timeoutMs: 5 })
    await runAgent('b', undefined, undefined, false, undefined, undefined, { timeoutMs: 5 })
    await runAgent('c')
    expect(calls.map((c) => [c.via, c.message])).toEqual([['beside', 'a'], ['worker', 'b'], ['worker', 'c']])
    expect(calls[0].timeoutMs).toBe(5)
  })
  it('of a new agent\'s two files only the SOUL.md', async () => {
    const { generateClaudeMd, generateSoulMd } = await import('../web/agent-scaffold.js')
    await Promise.all([generateClaudeMd('anna', 'Books invoices.', 'm'), generateSoulMd('anna', 'Books invoices.')])
    const via = (part: string) => calls.filter((c) => c.message.includes(part)).map((c) => c.via)
    expect(via('creating the SOUL.md')).toEqual(['beside'])
    expect(via('creating the CLAUDE.md')).toEqual(['worker'])
  })
})
