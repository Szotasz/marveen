import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CLI_VERSION_OVERRIDE_ENV, cachedClaudeCliVersion, measureClaudeCliVersion, resetClaudeCliVersionCache } from '../web/claude-cli-version.js'

// MODELUPGRADEHINT1216: the agent list reads the CLI version once per pinned agent on every refresh. While one
// `claude --version` runs, further reads must wait for that one instead of each starting a child of their own.
// Runs the real probe against a fake `claude` on PATH that logs each start.

let DIR = ''
let LOG = ''
let pathBefore: string | undefined
let overrideBefore: string | undefined

function fakeClaude(version: string, seconds: number) {
  writeFileSync(join(DIR, 'claude'), `#!/bin/sh\necho start >> "${LOG}"\nsleep ${seconds}\necho "${version} (Claude Code)"\necho "end ${version}" >> "${LOG}"\n`, { mode: 0o755 })
}
const log = () => (existsSync(LOG) ? readFileSync(LOG, 'utf-8').trim().split('\n') : [])
const starts = () => log().filter(l => l === 'start').length

beforeEach(() => {
  DIR = mkdtempSync(join(tmpdir(), 'cli-inflight-'))
  LOG = join(DIR, 'runs.log')
  pathBefore = process.env.PATH
  overrideBefore = process.env[CLI_VERSION_OVERRIDE_ENV]
  delete process.env[CLI_VERSION_OVERRIDE_ENV]
  process.env.PATH = `${DIR}:${pathBefore}`
  resetClaudeCliVersionCache()
})
afterEach(() => {
  vi.restoreAllMocks()
  process.env.PATH = pathBefore
  if (overrideBefore === undefined) delete process.env[CLI_VERSION_OVERRIDE_ENV]
  else process.env[CLI_VERSION_OVERRIDE_ENV] = overrideBefore
  resetClaudeCliVersionCache()
  rmSync(DIR, { recursive: true, force: true })
})

describe('one CLI probe at a time', () => {
  it('reads and measurements during a running probe share it', async () => {
    fakeClaude('2.1.110', 0.5)
    for (let i = 0; i < 5; i++) expect(cachedClaudeCliVersion()).toBeNull()
    const both = await Promise.all([measureClaudeCliVersion(), measureClaudeCliVersion()])
    expect(both.map(r => r.version)).toEqual(['2.1.110', '2.1.110'])
    expect(cachedClaudeCliVersion()).toBe('2.1.110')
    expect(starts()).toBe(1)
  })

  it('an expired measurement is measured again, once, and the old value is served meanwhile', async () => {
    fakeClaude('2.1.110', 0)
    await measureClaudeCliVersion()
    fakeClaude('2.1.120', 0.3)
    const later = Date.now() + 11 * 60 * 1000
    vi.spyOn(Date, 'now').mockImplementation(() => later)
    for (let i = 0; i < 5; i++) expect(cachedClaudeCliVersion()).toBe('2.1.110')
    expect((await measureClaudeCliVersion()).version).toBe('2.1.120')
    expect(starts()).toBe(2)
  })

  it('`fresh` (after a CLI update) never takes a probe started before it, and that one does not overwrite it', async () => {
    fakeClaude('2.1.110', 0.6)
    const old = measureClaudeCliVersion()
    await vi.waitFor(() => expect(starts()).toBe(1))
    // A new file, so the running script keeps its own.
    rmSync(join(DIR, 'claude'))
    fakeClaude('2.1.120', 0)
    expect((await measureClaudeCliVersion({ fresh: true })).version).toBe('2.1.120')
    expect(cachedClaudeCliVersion()).toBe('2.1.120')
    expect((await old).version).toBe('2.1.110')
    expect(cachedClaudeCliVersion()).toBe('2.1.120')
  })

  it('an overtaken probe that ends first leaves the `fresh` one shared: a read in between starts no child', async () => {
    fakeClaude('2.1.110', 0.3)
    const old = measureClaudeCliVersion()
    await vi.waitFor(() => expect(starts()).toBe(1))
    rmSync(join(DIR, 'claude'))
    fakeClaude('2.1.120', 1.5)
    const fresh = measureClaudeCliVersion({ fresh: true })
    let freshEnded = false
    void fresh.then(() => { freshEnded = true })
    expect((await old).version).toBe('2.1.110')
    // The old probe's clean-up runs right after its result; let it finish before reading.
    await new Promise(resolve => setImmediate(resolve))
    expect(freshEnded).toBe(false)
    expect(cachedClaudeCliVersion()).toBeNull()
    expect((await measureClaudeCliVersion()).version).toBe('2.1.120')
    expect((await fresh).version).toBe('2.1.120')
    expect(starts()).toBe(2)
  })
})
