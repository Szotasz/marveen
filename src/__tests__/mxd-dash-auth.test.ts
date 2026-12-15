// MXDHARDEN1213 (4): dash.sock's own token, the transitional client side (Samu 97313 2, 97341).
// Every socket here is a FAKE (helpers/fake-mxd-dash.ts) that answers `auth` as marveen-mxd does
// (src/main.rs dash_first_line): the right token -> {"ok":true}; a wrong one -> bad_token and close; an
// mxd before the verb -> unknown_verb and close.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { chmodSync, readFileSync } from 'node:fs'

const logs = vi.hoisted(() => ({ warn: [] as unknown[][], info: [] as unknown[][] }))
vi.mock('../logger.js', () => ({
  logger: {
    warn: (...a: unknown[]) => { logs.warn.push(a) },
    info: (...a: unknown[]) => { logs.info.push(a) },
    error: () => {},
    debug: () => {},
  },
}))

import {
  mxdDashCall, MxdDashError, mxdDashTokenPath, readMxdDashToken, MXD_DASH_TOKEN_FILE,
  mxdDashAuthStateForTest, resetMxdDashAuthStateForTest,
} from '../web/mxd-dash.js'
import { startFakeMxdDash, type FakeMxdDash } from './helpers/fake-mxd-dash.js'

const TOKEN_A = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const TOKEN_B = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'

let fake: FakeMxdDash
beforeEach(async () => {
  fake = await startFakeMxdDash()
  fake.closeOnError = true
  fake.script.set('status', { ok: true, running: true })
  resetMxdDashAuthStateForTest()
  logs.warn.length = 0
  logs.info.length = 0
})
afterEach(async () => { await fake.close() })

const call = () => mxdDashCall({ verb: 'status' }, { socketPath: fake.path, timeoutMs: 1000 })

async function failureOf(p: Promise<unknown>): Promise<string> {
  try { await p } catch (e) { return e instanceof MxdDashError ? e.code : `not-an-MxdDashError:${String(e)}` }
  return 'resolved'
}

/** Everything the client logged, as one string, to look for the token in. */
const logText = () => JSON.stringify([...logs.warn, ...logs.info])

describe('the token file', () => {
  it('lives in the tokens dir beside the socket, under mxd\'s name', () => {
    expect(MXD_DASH_TOKEN_FILE).toBe('.dash.token')
    expect(mxdDashTokenPath('/run/marveen-mxd/dash.sock')).toBe('/run/marveen-mxd/tokens/.dash.token')
  })

  it('a missing file, an empty one and a non-token are no token; a newline is trimmed', () => {
    expect(readMxdDashToken(mxdDashTokenPath(fake.path))).toBeNull()
    fake.writeTokenFile('')
    expect(readMxdDashToken(mxdDashTokenPath(fake.path))).toBeNull()
    fake.writeTokenFile('not a token at all')
    expect(readMxdDashToken(mxdDashTokenPath(fake.path))).toBeNull()
    fake.writeTokenFile(TOKEN_A + '\n')
    expect(readMxdDashToken(mxdDashTokenPath(fake.path))).toBe(TOKEN_A)
  })
})

describe('mxdDashCall with dash.sock\'s token', () => {
  it('sends the auth as the first line, then the request on the same connection', async () => {
    fake.dashToken = TOKEN_A
    fake.writeTokenFile(TOKEN_A)
    expect(await call()).toEqual({ ok: true, running: true })
    expect(fake.seen).toEqual(['auth', 'status'])
    expect(fake.authTokens).toEqual([TOKEN_A])
    expect(fake.connections).toBe(1)
    expect(mxdDashAuthStateForTest()).toBe('auth')
    expect(logs.warn).toEqual([])
  })

  it('no token file: the call goes without auth, logged once per process, with the path and no token', async () => {
    expect(await call()).toEqual({ ok: true, running: true })
    expect(await call()).toEqual({ ok: true, running: true })
    expect(fake.seen).toEqual(['status', 'status'])
    expect(logs.warn).toHaveLength(1)
    expect(logText()).toContain(mxdDashTokenPath(fake.path))
    expect(mxdDashAuthStateForTest()).toBe('no_token')
  })

  // Root ignores file modes: there the premise does not hold, so the test is skipped (the codex-project-config pattern).
  it.skipIf(process.geteuid?.() === 0)('an unreadable token file (EACCES) is the "no file" branch: the call goes without auth, logged once (Samu 97365 3)', async () => {
    fake.dashToken = TOKEN_A
    fake.writeTokenFile(TOKEN_A)
    const p = mxdDashTokenPath(fake.path)
    chmodSync(p, 0o000)
    try {
      // Measure the premise: this process really cannot read it (root could, and the test would mean nothing).
      expect(() => readFileSync(p)).toThrow(/EACCES/)
      expect(await call()).toEqual({ ok: true, running: true })
      expect(fake.seen).toEqual(['status'])
      expect(fake.authTokens).toEqual([])
      expect(logs.warn).toHaveLength(1)
      expect(mxdDashAuthStateForTest()).toBe('no_token')
    } finally {
      chmodSync(p, 0o600)
    }
  })

  it('an mxd before the auth verb (exactly unknown_verb, then a close): ONE new connection without auth, logged once', async () => {
    fake.writeTokenFile(TOKEN_A)
    expect(await call()).toEqual({ ok: true, running: true })
    expect(fake.seen).toEqual(['auth', 'status'])
    expect(fake.connections).toBe(2)
    expect(await call()).toEqual({ ok: true, running: true })
    expect(fake.connections).toBe(4)
    expect(logs.warn).toHaveLength(1)
    expect(mxdDashAuthStateForTest()).toBe('old_mxd')
    expect(logText()).not.toContain(TOKEN_A)
  })

  for (const code of ['forbidden', 'bad_request', 'auth_not_first', 'unavailable']) {
    it(`any other answer to the auth (${code}) is the call's answer: no call without auth, no retry`, async () => {
      fake.writeTokenFile(TOKEN_A)
      fake.script.set('auth', { ok: false, error: code })
      expect(await call()).toEqual({ ok: false, error: code })
      expect(fake.seen).toEqual(['auth'])
      expect(fake.connections).toBe(1)
    })
  }

  it('a connection closed with no answer to the auth is "closed", never a call without auth', async () => {
    fake.writeTokenFile(TOKEN_A)
    fake.script.set('auth', 'hang')
    const p = call()
    await vi.waitFor(() => expect(fake.seen).toEqual(['auth']))
    await fake.close()
    expect(await failureOf(p)).toBe('closed')
    expect(fake.connections).toBe(1)
  })

  it('an mxd restart during the call (bad_token, a new file): the file is read again and the call tried once more', async () => {
    fake.writeTokenFile(TOKEN_A)
    // The restarted mxd knows only TOKEN_B, and has written it by the time it refuses TOKEN_A.
    fake.script.set('auth', (req) => {
      if (req.token === TOKEN_B) return { ok: true }
      fake.writeTokenFile(TOKEN_B)
      return { ok: false, error: 'bad_token' }
    })
    expect(await call()).toEqual({ ok: true, running: true })
    expect(fake.authTokens).toEqual([TOKEN_A, TOKEN_B])
    expect(fake.seen).toEqual(['auth', 'auth', 'status'])
    expect(fake.connections).toBe(2)
    expect(mxdDashAuthStateForTest()).toBe('auth')
  })

  it('bad_token twice: fails with bad_token, and the request never went out', async () => {
    fake.dashToken = TOKEN_B
    fake.writeTokenFile(TOKEN_A)
    expect(await failureOf(call())).toBe('bad_token')
    expect(fake.seen).toEqual(['auth', 'auth'])
    expect(fake.authTokens).toEqual([TOKEN_A, TOKEN_A])
    expect(fake.connections).toBe(2)
  })

  it('the token is read fresh on every call, never kept: a new token in the file is the next call\'s', async () => {
    fake.dashToken = TOKEN_A
    fake.writeTokenFile(TOKEN_A)
    await call()
    fake.dashToken = TOKEN_B
    fake.writeTokenFile(TOKEN_B)
    expect(await call()).toEqual({ ok: true, running: true })
    expect(fake.authTokens).toEqual([TOKEN_A, TOKEN_B])
    expect(fake.seen).toEqual(['auth', 'status', 'auth', 'status'])
  })

  it('an mxd restart between calls (a new socket, a new token): the next call authenticates with the new one', async () => {
    fake.dashToken = TOKEN_A
    fake.writeTokenFile(TOKEN_A)
    await call()
    await fake.close()
    fake = await startFakeMxdDash()
    fake.closeOnError = true
    fake.script.set('status', { ok: true, running: true })
    fake.dashToken = TOKEN_B
    fake.writeTokenFile(TOKEN_B)
    expect(await call()).toEqual({ ok: true, running: true })
    expect(fake.authTokens).toEqual([TOKEN_B])
  })

  it('back to the token after a fallback: one info line; the token is in no log line and no error', async () => {
    await call() // no file: the no_token warning
    fake.dashToken = TOKEN_A
    fake.writeTokenFile(TOKEN_A)
    await call()
    await call()
    expect(logs.warn).toHaveLength(1)
    expect(logs.info).toHaveLength(1)
    fake.dashToken = TOKEN_B
    let msg = ''
    try { await call() } catch (e) { msg = String((e as Error).message) + JSON.stringify(e) }
    expect(msg).toContain('bad_token')
    expect(msg).not.toContain(TOKEN_A)
    expect(logText()).not.toContain(TOKEN_A)
    expect(logText()).not.toContain(TOKEN_B)
  })
})
