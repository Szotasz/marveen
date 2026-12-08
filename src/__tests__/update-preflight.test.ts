import { describe, it, expect } from 'vitest'
import {
  checkUpdatePreflight,
  checkNoConcurrentUpdate,
  classifyLockWriteError,
  FUTURE_START_TOLERANCE_MS,
  pidfileStartEpochMs,
  type GitRunner,
  type PidfileRunner,
} from '../update-preflight.js'

// Helper: build a GitRunner from plain strings. Covers the common
// "return this exact branch / status" fixtures without dragging in a
// real git invocation. The methods answer with promises, as the real
// runner does: a synchronous stub would let a lost `await` in
// checkUpdatePreflight pass unseen.
function makeGit(
  branch: string,
  porcelain = '',
  ahead = 0,
  behind = 0,
  onOrigin: 'yes' | 'no' | 'unknown' = 'yes',
): GitRunner {
  return {
    currentBranch: async () => branch,
    porcelainStatus: async () => porcelain,
    aheadCount: async () => ahead,
    behindCount: async () => behind,
    originHasBranch: async () => onOrigin,
  }
}

describe('checkUpdatePreflight --happy path', () => {
  it('returns ok when on main with a clean tree', async () => {
    const result = await checkUpdatePreflight(makeGit('main', ''))
    expect(result.ok).toBe(true)
  })

  it('ignores whitespace-only branch output', async () => {
    const result = await checkUpdatePreflight(makeGit('  main  ', '   '))
    expect(result.ok).toBe(true)
  })
})

describe('checkUpdatePreflight --local commits (diverged history)', () => {
  it('rejects when the checkout is both ahead of and behind the upstream', async () => {
    const result = await checkUpdatePreflight(makeGit('main', '', 2, 5))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe('local-commits')
    if (result.reason !== 'local-commits') return
    expect(result.ahead).toBe(2)
    expect(result.message).toMatch(/fast-forward/)
  })

  it('passes a clean tree with zero ahead', async () => {
    expect((await checkUpdatePreflight(makeGit('main', '', 0))).ok).toBe(true)
  })

  // The rule update.sh actually applies since 2026-08-30: ahead with nothing
  // behind is an install that also develops locally, the pull is a no-op, and
  // the update proceeds. Blocking it here locked the button on a tree that
  // was in fact current.
  it('passes when ahead but not behind, matching update.sh', async () => {
    expect((await checkUpdatePreflight(makeGit('main', '', 53, 0))).ok).toBe(true)
  })

  it('dirty-tree takes precedence over divergence (stash is offered first)', async () => {
    const result = await checkUpdatePreflight(makeGit('main', ' M src/x.ts', 3, 3))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe('dirty-tree')
  })
})

// STASHREBASE1201: a dirty AND diverged install never reached the rebase-approval dialog. The apply route
// skipped the 'dirty-tree' refusal for the agreed stash without ever looking at the divergence, update.sh
// stashed, and died at exit 5 on the diverged history (measured 2026-12-01: 23 dirty paths, 35 ahead, 63 behind).
describe('checkUpdatePreflight --autoStash looks past the dirty tree', () => {
  it('dirty and diverged with autoStash: the answer is local-commits, with the ahead count', async () => {
    const result = await checkUpdatePreflight(makeGit('main', ' M src/x.ts', 35, 63), { autoStash: true })
    expect(result).toMatchObject({ ok: false, reason: 'local-commits', ahead: 35 })
  })

  it('dirty only with autoStash: ok, update.sh stashes and pops', async () => {
    expect(await checkUpdatePreflight(makeGit('main', ' M src/x.ts\nM  src/y.ts\n'), { autoStash: true })).toEqual({ ok: true })
  })

  it('dirty and ahead only with autoStash: ok (ahead alone is no divergence)', async () => {
    expect(await checkUpdatePreflight(makeGit('main', ' M src/x.ts', 53, 0), { autoStash: true })).toEqual({ ok: true })
  })

  it('without autoStash nothing changes: dirty-tree first, also for autoStash: false', async () => {
    expect(await checkUpdatePreflight(makeGit('main', ' M src/x.ts', 35, 63))).toMatchObject({ ok: false, reason: 'dirty-tree' })
    expect(await checkUpdatePreflight(makeGit('main', ' M src/x.ts', 35, 63), { autoStash: false })).toMatchObject({ ok: false, reason: 'dirty-tree' })
  })

  it('autoStash rescues neither a detached HEAD nor a branch missing on origin', async () => {
    expect(await checkUpdatePreflight(makeGit('HEAD', ' M src/x.ts'), { autoStash: true })).toMatchObject({ ok: false, reason: 'detached-head' })
    expect(await checkUpdatePreflight(makeGit('fix/local-only', ' M src/x.ts', 0, 0, 'no'), { autoStash: true }))
      .toMatchObject({ ok: false, reason: 'branch-not-on-origin' })
  })
})

describe('checkUpdatePreflight --branch missing on origin', () => {
  // update.sh exits 2 on a local-only branch. Without this gate the dashboard
  // answered {ok:true}, spawned a run that could never start, and showed the
  // reload countdown anyway.
  it('rejects a branch origin does not have', async () => {
    const result = await checkUpdatePreflight(makeGit('fix/local-only', '', 0, 0, 'no'))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe('branch-not-on-origin')
    if (result.reason !== 'branch-not-on-origin') return
    expect(result.branch).toBe('fix/local-only')
    expect(result.message).toMatch(/origin/)
  })

  it('does NOT block when the probe could not answer (offline, auth failure)', async () => {
    expect((await checkUpdatePreflight(makeGit('main', '', 0, 0, 'unknown'))).ok).toBe(true)
  })

  // update.sh checks the branch BEFORE the dirty tree, so both entry points
  // must name the same first reason; stashing would not have helped here.
  it('reports the missing branch before the dirty tree, as update.sh does', async () => {
    const result = await checkUpdatePreflight(makeGit('fix/local-only', ' M src/x.ts', 0, 0, 'no'))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe('branch-not-on-origin')
  })

  it('still reports detached HEAD first', async () => {
    const result = await checkUpdatePreflight(makeGit('HEAD', '', 0, 0, 'no'))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe('detached-head')
  })
})

describe('checkUpdatePreflight --detached HEAD', () => {
  it('rejects an empty branch name', async () => {
    const result = await checkUpdatePreflight(makeGit(''))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe('detached-head')
    expect(result.message).toMatch(/detached-HEAD/)
  })

  it('rejects the literal "HEAD" that git prints for detached checkouts', async () => {
    const result = await checkUpdatePreflight(makeGit('HEAD'))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe('detached-head')
  })

  it('prioritises detached-HEAD over dirty-tree when both apply', async () => {
    // If we are detached we do not want a "commit your changes" message,
    // because the right next step is checkout main first.
    const result = await checkUpdatePreflight(makeGit('HEAD', ' M src/web.ts\n'))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe('detached-head')
  })
})

describe('checkUpdatePreflight --branch agnostic', () => {
  it('accepts a non-main release branch on a clean tree', async () => {
    // The update is branch-agnostic: update.sh pulls origin/<this-branch>.
    // An install that tracks "develop" must be allowed to self-update.
    const result = await checkUpdatePreflight(makeGit('develop', ''))
    expect(result.ok).toBe(true)
  })

  it('accepts an arbitrary feature branch on a clean tree', async () => {
    const result = await checkUpdatePreflight(makeGit('v3-05-ui-trustfrom-picker', ''))
    expect(result.ok).toBe(true)
  })

  it('accepts "master" on a clean tree', async () => {
    const result = await checkUpdatePreflight(makeGit('master', ''))
    expect(result.ok).toBe(true)
  })

  it('still blocks a dirty tree regardless of branch name', async () => {
    // The branch is fine, but uncommitted changes would break the
    // fast-forward pull, so dirty-tree is the reported reason.
    const result = await checkUpdatePreflight(makeGit('develop', ' M src/web.ts\n'))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe('dirty-tree')
  })
})

describe('checkUpdatePreflight --dirty working tree', () => {
  it('rejects unstaged modifications', async () => {
    const result = await checkUpdatePreflight(makeGit('main', ' M src/web.ts\n'))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe('dirty-tree')
    expect(result.message).toMatch(/git stash/)
  })

  it('rejects staged modifications', async () => {
    const result = await checkUpdatePreflight(makeGit('main', 'M  src/web.ts\n'))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe('dirty-tree')
  })

  it('rejects a mix of staged and unstaged', async () => {
    const result = await checkUpdatePreflight(
      makeGit('main', 'M  src/web.ts\n M src/db.ts\n'),
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe('dirty-tree')
  })

  it('accepts on-main with only trailing whitespace in porcelain output', async () => {
    // `git status --porcelain` returns a trailing newline even when
    // clean on some platforms. Trim-then-compare keeps that from being
    // read as dirty.
    const result = await checkUpdatePreflight(makeGit('main', '\n'))
    expect(result.ok).toBe(true)
  })
})

describe('checkUpdatePreflight -- result shape', () => {
  it('never emits a branch field on any path', async () => {
    // No result carries a branch field anymore; the update is
    // branch-agnostic, so the branch name is never part of a rejection.
    const ok = await checkUpdatePreflight(makeGit('main'))
    expect(Object.hasOwn(ok, 'branch')).toBe(false)

    const detached = await checkUpdatePreflight(makeGit(''))
    expect(Object.hasOwn(detached, 'branch')).toBe(false)

    const dirty = await checkUpdatePreflight(makeGit('main', ' M x'))
    expect(Object.hasOwn(dirty, 'branch')).toBe(false)

    const feature = await checkUpdatePreflight(makeGit('feature-x'))
    expect(Object.hasOwn(feature, 'branch')).toBe(false)
  })
})

function makePidfile(
  raw: string | null,
  alivePids: number[] = [],
  nowMs = 1_000_000_000_000,
): PidfileRunner {
  return {
    readPidfile: () => raw,
    isProcessAlive: (pid) => alivePids.includes(pid),
    now: () => nowMs,
  }
}

describe('checkNoConcurrentUpdate -- no pidfile', () => {
  it('allows when no pidfile exists', () => {
    const result = checkNoConcurrentUpdate(makePidfile(null))
    expect(result.ok).toBe(true)
  })

  it('allows when pidfile is empty', () => {
    const result = checkNoConcurrentUpdate(makePidfile(''))
    expect(result.ok).toBe(true)
  })

  it('allows when pidfile is whitespace-only', () => {
    const result = checkNoConcurrentUpdate(makePidfile('   \n\n'))
    expect(result.ok).toBe(true)
  })
})

describe('checkNoConcurrentUpdate -- stale or corrupt pidfile', () => {
  it('treats a non-numeric pidfile as stale', () => {
    const result = checkNoConcurrentUpdate(makePidfile('not-a-number'))
    expect(result.ok).toBe(true)
  })

  it('treats a negative-sign pidfile as stale (regex rejects leading minus)', () => {
    const result = checkNoConcurrentUpdate(makePidfile('-1'))
    expect(result.ok).toBe(true)
  })

  it('treats pid 0 as stale (reserved)', () => {
    const result = checkNoConcurrentUpdate(makePidfile('0', [0]))
    expect(result.ok).toBe(true)
  })

  it('treats pid 1 as stale even if it would probe alive (init)', () => {
    // init is always alive on Unix; if we ever trusted a stale
    // pidfile that happened to contain "1", the Update button would
    // be locked forever.
    const result = checkNoConcurrentUpdate(makePidfile('1', [1]))
    expect(result.ok).toBe(true)
  })

  it('treats a dead pid as stale', () => {
    const result = checkNoConcurrentUpdate(makePidfile('12345', []))
    expect(result.ok).toBe(true)
  })
})

describe('checkNoConcurrentUpdate -- live pidfile', () => {
  it('refuses when a live pid is in the file', () => {
    const result = checkNoConcurrentUpdate(makePidfile('7777', [7777]))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe('already-running')
    expect(result.pid).toBe(7777)
    expect(result.message).toContain('7777')
  })

  it('parses a leading-integer pid even with trailing noise', () => {
    // A pidfile written by `echo $$` on some shells may include extra
    // trailing bytes. Accept the leading integer and ignore the rest.
    const result = checkNoConcurrentUpdate(makePidfile('7777 started at 12:00\n', [7777]))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.pid).toBe(7777)
  })

  it('trims leading whitespace before parsing', () => {
    const result = checkNoConcurrentUpdate(makePidfile('\n  7777\n', [7777]))
    expect(result.ok).toBe(false)
  })
})

describe('checkNoConcurrentUpdate -- age-based staleness', () => {
  const HOUR_MS = 60 * 60 * 1000

  it('accepts a fresh dashboard-written pidfile (pid + recent epoch)', () => {
    const now = 2_000_000_000_000
    const start = now - 1000 // 1 second old
    const result = checkNoConcurrentUpdate(
      makePidfile(`7777\n${start}\n`, [7777], now),
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.pid).toBe(7777)
  })

  it('treats a >1-hour-old pidfile as stale even if the pid is alive', () => {
    // Defends against SIGKILL + PID recycling: if we ever believed a
    // live-looking pid in a pidfile that was written an hour ago, the
    // button would stay locked by an unrelated process that happens to
    // have the same PID now.
    const now = 2_000_000_000_000
    const start = now - (HOUR_MS + 1) // 1 ms past the cutoff
    const result = checkNoConcurrentUpdate(
      makePidfile(`7777\n${start}\n`, [7777], now),
    )
    expect(result.ok).toBe(true)
  })

  it('accepts the boundary: exactly 1 hour old is still alive', () => {
    const now = 2_000_000_000_000
    const start = now - HOUR_MS // exactly the cutoff
    const result = checkNoConcurrentUpdate(
      makePidfile(`7777\n${start}\n`, [7777], now),
    )
    expect(result.ok).toBe(false)
  })

  it('falls back to alive-only check when epoch line is missing (legacy format)', () => {
    const result = checkNoConcurrentUpdate(
      makePidfile('7777', [7777], 2_000_000_000_000),
    )
    expect(result.ok).toBe(false)
  })

  it('ignores a non-numeric epoch line and falls back to alive-only', () => {
    const result = checkNoConcurrentUpdate(
      makePidfile('7777\nnot-an-epoch', [7777], 2_000_000_000_000),
    )
    expect(result.ok).toBe(false)
  })

  it('ignores a zero or negative epoch and falls back to alive-only', () => {
    // Parsed but rejected by the `> 0` guard, so the caller does not
    // time-travel the pidfile with a zero-epoch placeholder.
    const result = checkNoConcurrentUpdate(
      makePidfile('7777\n0\n', [7777], 2_000_000_000_000),
    )
    expect(result.ok).toBe(false)
  })
})

describe('checkNoConcurrentUpdate -- start epoch units and a future start (card 48612d05)', () => {
  // A `date +%s%3N` that ignores the width (uutils coreutils 0.8.0, measured
  // on a fleet host: 1791339884828136399) writes nanoseconds; the start then
  // looked far in the future, the age stayed negative, and a stale pidfile
  // behind a recycled pid never aged out.
  const HOUR_MS = 60 * 60 * 1000
  const NOW = 1_791_400_000_000
  const ns = (ms: number) => `${ms}000000`
  const us = (ms: number) => `${ms}000`

  it('a 19-digit (nanosecond) start two hours old with a live foreign pid is stale', () => {
    const result = checkNoConcurrentUpdate(makePidfile(`7777\n${ns(NOW - 2 * HOUR_MS)}\n`, [7777], NOW))
    expect(result.ok).toBe(true)
  })

  it('a 19-digit start one second old keeps the lock (an update running under an older update.sh)', () => {
    const result = checkNoConcurrentUpdate(makePidfile(`7777\n${ns(NOW - 1000)}\n`, [7777], NOW))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.pid).toBe(7777)
  })

  it('a 16-digit (microsecond) start: two hours old is stale, one second old keeps the lock', () => {
    expect(checkNoConcurrentUpdate(makePidfile(`7777\n${us(NOW - 2 * HOUR_MS)}\n`, [7777], NOW)).ok).toBe(true)
    expect(checkNoConcurrentUpdate(makePidfile(`7777\n${us(NOW - 1000)}\n`, [7777], NOW)).ok).toBe(false)
  })

  it('a ms start two hours in the future is corrupt and counts as stale', () => {
    const result = checkNoConcurrentUpdate(makePidfile(`7777\n${NOW + 2 * HOUR_MS}\n`, [7777], NOW))
    expect(result.ok).toBe(true)
  })

  it('a start exactly at the clock tolerance keeps the lock; 1 ms beyond it is stale', () => {
    expect(
      checkNoConcurrentUpdate(makePidfile(`7777\n${NOW + FUTURE_START_TOLERANCE_MS}\n`, [7777], NOW)).ok,
    ).toBe(false)
    expect(
      checkNoConcurrentUpdate(makePidfile(`7777\n${NOW + FUTURE_START_TOLERANCE_MS + 1}\n`, [7777], NOW)).ok,
    ).toBe(true)
  })

  it('pidfileStartEpochMs reads 13, 16 and 19 digits as the same ms, exactly past 2^53', () => {
    expect(pidfileStartEpochMs('1791339884828136399')).toBe(1791339884828)
    expect(pidfileStartEpochMs('1791339884828136')).toBe(1791339884828)
    expect(pidfileStartEpochMs('1791339884828')).toBe(1791339884828)
    expect(pidfileStartEpochMs('0001791339884828')).toBe(1791339884828)
  })
})

describe('classifyLockWriteError', () => {
  it('classifies EEXIST as a concurrency race', () => {
    expect(classifyLockWriteError('EEXIST')).toBe('race')
  })

  it('classifies EACCES as a non-race write failure', () => {
    expect(classifyLockWriteError('EACCES')).toBe('other')
  })

  it('classifies EROFS as a non-race write failure', () => {
    expect(classifyLockWriteError('EROFS')).toBe('other')
  })

  it('classifies ENOSPC as a non-race write failure', () => {
    expect(classifyLockWriteError('ENOSPC')).toBe('other')
  })

  it('classifies undefined code as non-race (plain Error / string throw)', () => {
    // retryErr may not be an ErrnoException -- a plain Error, a string,
    // or null reaches the site. The helper should fall through to the
    // 500 branch instead of misreading no-code as EEXIST.
    expect(classifyLockWriteError(undefined)).toBe('other')
  })

  it('classifies empty string code as non-race', () => {
    expect(classifyLockWriteError('')).toBe('other')
  })
})
