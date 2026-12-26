// STASHREBASE1201: a dirty AND diverged install could not be updated from the dashboard. The apply route skipped
// the 'dirty-tree' refusal for an agreed stash without looking at the divergence, so update.sh stashed and died on
// the diverged history (exit 5); the rebase-approval dialog was never reached. Measured 2026-12-01 on a fleet host:
// 23 dirty paths, 35 commits ahead, 63 behind, three runs, store/update.last-result phase=pull code=5.
//
// Measured, not mocked: the real route on a throwaway install with a real bare origin and real git. Only update.sh
// is a stub (it records the environment the route spawned it with and releases the lock).
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { Readable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'

// Under a git hook GIT_DIR / GIT_INDEX_FILE / GIT_WORK_TREE would point this
// test's git commands (and the route's) at the developer's real repository.
const savedGitEnv: Record<string, string> = {}
for (const k of Object.keys(process.env)) {
  if (k.startsWith('GIT_')) {
    savedGitEnv[k] = process.env[k]!
    delete process.env[k]
  }
}
afterAll(() => { Object.assign(process.env, savedGitEnv) })

const H = vi.hoisted(() => ({ root: '' }))
vi.mock('../config.js', async (orig) => {
  const a = await orig<typeof import('../config.js')>()
  return { ...a, PROJECT_ROOT: H.root, STORE_DIR: `${H.root}/store` }
})

const base = mkdtempSync(join(tmpdir(), 'upd-stash-rebase-'))
const inst = join(base, 'inst')
H.root = inst
afterAll(() => { rmSync(base, { recursive: true, force: true }) })
const { tryHandleUpdates } = await import('../web/routes/updates.js')
const { initDatabase, getApproval } = await import('../db.js')
const config = await import('../config.js')
if (config.PROJECT_ROOT !== inst) throw new Error('refusing to run: PROJECT_ROOT is not the temporary root')

const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test',
}
const g = (cwd: string, ...args: string[]) =>
  execFileSync('/usr/bin/git', args, { cwd, env, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const commit = (cwd: string, file: string, text: string, msg: string) => {
  writeFileSync(join(cwd, file), text)
  g(cwd, 'add', file); g(cwd, 'commit', '-q', '-m', msg)
}

const OWNER = { kind: 'session', user: 'owner' }
const SPAWNED = join(inst, 'store', 'spawned.txt')
const PIDFILE = join(inst, 'store', 'update.pid')

async function call(method: string, path: string, body: unknown, auth?: unknown): Promise<{ status: number; json: any }> {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
    headers: { 'content-type': 'application/json' }, method, url: path,
  })
  let status = 0
  let out = ''
  const res = { setHeader() {}, writeHead(s: number) { status = s }, end(b?: string) { out = b ?? '' } }
  await tryHandleUpdates({ req, res, path, method, url: new URL(`http://localhost${path}`), auth } as any)
  return { status, json: out ? JSON.parse(out) : null }
}
const apply = (body: unknown, auth?: unknown) => call('POST', '/api/updates/apply', body, auth)

/** What the stub update.sh saw, or null when the route started nothing (waits long enough for a spawn to land). */
async function spawned(waitMs: number): Promise<string | null> {
  const end = Date.now() + waitMs
  while (Date.now() < end) {
    if (existsSync(SPAWNED)) return readFileSync(SPAWNED, 'utf-8').trim()
    await sleep(50)
  }
  return null
}

beforeAll(() => {
  g(base, 'init', '-q', '--bare', '-b', 'main', 'origin.git')
  g(base, 'clone', '-q', join(base, 'origin.git'), 'seed')
  const seed = join(base, 'seed')
  g(seed, 'checkout', '-q', '-B', 'main')
  commit(seed, 'tracked.txt', 'one\n', 'c1')
  g(seed, 'push', '-q', 'origin', 'main')
  g(base, 'clone', '-q', '-b', 'main', join(base, 'origin.git'), 'inst')
  // Diverged: one local commit, one newer upstream commit on another file (known to the install: fetched).
  commit(inst, 'local.txt', 'local\n', 'local-fix')
  commit(seed, 'upstream.txt', 'upstream\n', 'c2')
  g(seed, 'push', '-q', 'origin', 'main')
  g(inst, 'fetch', '-q', 'origin')
  mkdirSync(join(inst, 'store'), { recursive: true })
  // The stub: records what the route handed over, then releases the lock as the real script's EXIT trap does.
  // It writes a temporary file and renames it (STASHSPAWNRACE1220): a plain "> store/spawned.txt" creates the file
  // before printf writes into it, and spawned() polls for the file, so a loaded CI host read it empty ('').
  writeFileSync(join(inst, 'update.sh'),
    '#!/bin/bash\nprintf "AUTO_STASH=%s APPROVAL=%s\\n" "${AUTO_STASH:-}" "${UPDATE_REBASE_APPROVAL:-}" > store/spawned.tmp\nmv store/spawned.tmp store/spawned.txt\nrm -f store/update.pid\n')
  writeFileSync(join(inst, '.git', 'info', 'exclude'), 'store/\nupdate.sh\n')
})

beforeEach(() => {
  initDatabase(':memory:')
  rmSync(SPAWNED, { force: true })
  rmSync(PIDFILE, { force: true })
  // Dirty: an uncommitted change to a tracked file.
  writeFileSync(join(inst, 'tracked.txt'), 'one\nlocal edit, not committed\n')
})

async function ownerApproval(): Promise<string> {
  const plan = await call('GET', '/api/updates/rebase-plan', undefined, OWNER)
  expect(plan.status, JSON.stringify(plan.json)).toBe(200)
  expect(plan.json).toMatchObject({ diverged: true, ahead: 1, behind: 1, willFail: null })
  const a = await call('POST', '/api/updates/rebase-approve', { hash: plan.json.hash }, OWNER)
  expect(a.status, JSON.stringify(a.json)).toBe(201)
  return a.json.id as string
}

describe('POST /api/updates/apply on a dirty AND diverged install (STASHREBASE1201)', () => {
  it('runs against the temporary install, which is dirty and diverged', () => {
    expect(config.PROJECT_ROOT).toBe(inst)
    expect(g(inst, 'status', '--porcelain', '--untracked-files=no')).toBe('M tracked.txt')
    expect(g(inst, 'rev-list', '--count', 'origin/main..HEAD')).toBe('1')
    expect(g(inst, 'rev-list', '--count', 'HEAD..origin/main')).toBe('1')
  })

  it('without autoStash the first answer is still dirty-tree (the stash is offered first)', async () => {
    const r = await apply({})
    expect(r.status).toBe(409)
    expect(r.json.reason).toBe('dirty-tree')
    expect(await spawned(300)).toBeNull()
  })

  it('with autoStash the divergence is seen: 409 local-commits with the plan link, and NO run is started', async () => {
    const r = await apply({ autoStash: true }, OWNER)
    expect(r.status, JSON.stringify(r.json)).toBe(409)
    expect(r.json).toMatchObject({ reason: 'local-commits', rebasePlan: '/api/updates/rebase-plan' })
    // Before the fix the route answered 200 here and update.sh stashed, then died at exit 5.
    expect(await spawned(800)).toBeNull()
    expect(existsSync(PIDFILE)).toBe(false)
  })

  it('autoStash plus the owner approval starts the run with BOTH: AUTO_STASH=1 and the approval id', async () => {
    const id = await ownerApproval()
    const r = await apply({ autoStash: true, rebaseApproval: id }, OWNER)
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect(r.json).toEqual({ ok: true })
    expect(await spawned(5000)).toBe(`AUTO_STASH=1 APPROVAL=${id}`)
    // The route only checks the approval; the consume is update.sh's, right before the rebase.
    expect(getApproval(id)!.consumed_at).toBeNull()
  })

  it('the approval WITHOUT autoStash is refused as dirty-tree and stays usable for the retry with the stash', async () => {
    const id = await ownerApproval()
    const first = await apply({ rebaseApproval: id }, OWNER)
    expect(first.status).toBe(409)
    expect(first.json.reason).toBe('dirty-tree')
    expect(await spawned(300)).toBeNull()
    expect(getApproval(id)).toMatchObject({ status: 'approved', consumed_at: null })
    const retry = await apply({ autoStash: true, rebaseApproval: id }, OWNER)
    expect(retry.status, JSON.stringify(retry.json)).toBe(200)
    expect(await spawned(5000)).toBe(`AUTO_STASH=1 APPROVAL=${id}`)
  })

  it('autoStash stays an owner action: the shared token alone is refused before anything is looked at', async () => {
    const r = await apply({ autoStash: true }, { kind: 'token', agent: 'geri' })
    expect(r.status).toBeGreaterThanOrEqual(400)
    expect(r.json.reason).not.toBe('local-commits')
    expect(await spawned(300)).toBeNull()
  })
})

describe('POST /api/updates/apply on a dirty install that is NOT diverged', () => {
  beforeAll(() => {
    // Ahead only: the local commit replayed onto the upstream by hand, nothing left to pull.
    g(inst, 'stash', '-q')
    g(inst, 'rebase', '-q', 'origin/main')
    g(inst, 'stash', 'pop', '-q')
  })

  it('autoStash alone is enough, as before: the run starts with AUTO_STASH=1 and no approval', async () => {
    expect(g(inst, 'rev-list', '--count', 'HEAD..origin/main')).toBe('0')
    const r = await apply({ autoStash: true }, OWNER)
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect(await spawned(5000)).toBe('AUTO_STASH=1 APPROVAL=')
  })
})
