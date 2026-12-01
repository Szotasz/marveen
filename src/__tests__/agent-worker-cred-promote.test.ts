// WORKERCREDPROMOTE: a worker's own OAuth refresh replaces its .credentials.json symlink with a private file (Claude Code
// writes with a rename). The relink in ensureWorkerCwd used to delete that file, and with it the only live pair (the
// refresh token is single-use). promoteWorkerCredentials moves a newer worker pair into the shared login first.
import { describe, it, expect } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, statSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { promoteWorkerCredentials } from '../web/agent-worker.js'

const pair = (refresh: string, expiresAt: number) => ({ accessToken: `acc-${refresh}`, refreshToken: refresh, expiresAt, scopes: ['user:inference'] })

function setup(worker: unknown, shared: unknown | undefined) {
  const d = mkdtempSync(join(tmpdir(), 'wcp-'))
  const w = join(d, 'worker.json')
  const s = join(d, 'shared.json')
  writeFileSync(w, typeof worker === 'string' ? worker : JSON.stringify(worker), { mode: 0o600 })
  if (shared !== undefined) writeFileSync(s, typeof shared === 'string' ? shared : JSON.stringify(shared), { mode: 0o600 })
  return { d, w, s }
}
const read = (p: string) => JSON.parse(readFileSync(p, 'utf-8'))

describe('promoteWorkerCredentials (WORKERCREDPROMOTE)', () => {
  it('promotes a newer worker pair over an emptied shared login', () => {
    const { w, s } = setup({ claudeAiOauth: pair('r2', 2000) }, { claudeAiOauth: { accessToken: '', refreshToken: '', expiresAt: 0 } })
    expect(promoteWorkerCredentials(w, s)).toBe('promoted')
    expect(read(s).claudeAiOauth.refreshToken).toBe('r2')
    expect(statSync(s).mode & 0o777).toBe(0o600)
  })

  it('promotes a newer worker pair over a spent but non-empty shared pair, keeping the other keys of the shared file', () => {
    const { w, s } = setup({ claudeAiOauth: pair('r2', 2000), mcpOAuth: { stale: true } },
      { claudeAiOauth: pair('r1', 1000), mcpOAuth: { live: true } })
    expect(promoteWorkerCredentials(w, s)).toBe('promoted')
    const out = read(s)
    expect(out.claudeAiOauth.refreshToken).toBe('r2')
    expect(out.mcpOAuth).toEqual({ live: true })
  })

  it('keeps the shared login when it is newer or the same pair', () => {
    const a = setup({ claudeAiOauth: pair('r1', 1000) }, { claudeAiOauth: pair('r2', 2000) })
    expect(promoteWorkerCredentials(a.w, a.s)).toBe('shared-kept')
    expect(read(a.s).claudeAiOauth.refreshToken).toBe('r2')
    const b = setup({ claudeAiOauth: pair('r1', 3000) }, { claudeAiOauth: pair('r1', 1000) })
    expect(promoteWorkerCredentials(b.w, b.s)).toBe('shared-kept')
    expect(read(b.s).claudeAiOauth.expiresAt).toBe(1000)
  })

  it('creates the shared login when it is missing', () => {
    const { w, s } = setup({ claudeAiOauth: pair('r2', 2000) }, undefined)
    expect(promoteWorkerCredentials(w, s)).toBe('promoted')
    expect(read(s).claudeAiOauth.refreshToken).toBe('r2')
  })

  it('skips an emptied or unreadable worker file and leaves the shared login untouched', () => {
    const shared = { claudeAiOauth: pair('r1', 1000) }
    const a = setup({ claudeAiOauth: { accessToken: '', refreshToken: '', expiresAt: 0 } }, shared)
    expect(promoteWorkerCredentials(a.w, a.s)).toBe('skipped')
    expect(read(a.s)).toEqual(shared)
    const b = setup('{not json', shared)
    expect(promoteWorkerCredentials(b.w, b.s)).toBe('skipped')
    expect(read(b.s)).toEqual(shared)
  })

  it('leaves no staging file behind', () => {
    const { d, w, s } = setup({ claudeAiOauth: pair('r2', 2000) }, { claudeAiOauth: pair('r1', 1000) })
    promoteWorkerCredentials(w, s)
    expect(readdirSync(d).sort()).toEqual(['shared.json', 'worker.json'])
    expect(existsSync(w)).toBe(true)
  })
})
