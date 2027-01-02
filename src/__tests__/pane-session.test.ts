// The id of the session that runs in a pane, read from the pane's own process (ISSUE3930RESUMEBUSY), and the turn age read
// from that session's transcript only.

import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { paneSessionId, sessionIdOfProcess } from '../web/pane-session.js'
import { projectsDirFor, readLastTurnActivityMs } from '../web/active-model.js'

const ROOT = mkdtempSync(join(tmpdir(), 'pane-session-test-'))
const DIR = join(ROOT, 'sessions')
const ID = '11111111-2222-4333-8444-555555555555'
const OTHER = '99999999-2222-4333-8444-555555555555'
const PID = process.pid

const entry = (pid: number, sessionId: unknown, file = `${pid}.json`) => writeFileSync(join(DIR, file), JSON.stringify({ pid, sessionId }))
/** Stands in for tmux: prints these pane pids. */
const panes = (...pids: number[]) => () => ({ file: '/bin/echo', args: [pids.join('\n')] })

beforeEach(() => {
  rmSync(ROOT, { recursive: true, force: true })
  mkdirSync(DIR, { recursive: true })
})
afterAll(() => { rmSync(ROOT, { recursive: true, force: true }) })

describe('paneSessionId', () => {
  it('the process of the pane names its session, whatever other processes of the same config say', () => {
    entry(PID, ID)
    entry(PID + 1, OTHER)
    expect(paneSessionId('agent-x', panes(PID), ROOT, false)).toBe(ID)
  })

  it('null when there is no pane, no such process, or no file of it', () => {
    expect(paneSessionId('agent-x', panes(PID), ROOT, false)).toBeNull()
    entry(PID, ID)
    expect(paneSessionId('agent-x', () => ({ file: '/usr/bin/false', args: [] }), ROOT, false)).toBeNull()
    expect(paneSessionId('agent-x', panes(2 ** 30), ROOT, false)).toBeNull()
  })
})

describe('sessionIdOfProcess', () => {
  it('only an id passes: it becomes a file name', () => {
    for (const bad of ['../../x', `${ID}/..`, `${ID}\n`, '', 7, null, undefined]) {
      entry(PID, bad)
      expect(sessionIdOfProcess(PID, ROOT, false), String(bad)).toBeNull()
    }
    writeFileSync(join(DIR, `${PID}.json`), 'null')
    expect(sessionIdOfProcess(PID, ROOT, false)).toBeNull()
  })

  it('a file of another process under this name does not count', () => {
    entry(PID + 1, ID, `${PID}.json`)
    expect(sessionIdOfProcess(PID, ROOT, false)).toBeNull()
  })

  it('a per-user agent\'s file counts only as its own regular file', () => {
    entry(PID, ID, 'elsewhere')
    symlinkSync(join(DIR, 'elsewhere'), join(DIR, `${PID}.json`))
    expect(sessionIdOfProcess(PID, ROOT, true)).toBeNull()
    rmSync(join(DIR, `${PID}.json`))
    linkSync(join(DIR, 'elsewhere'), join(DIR, `${PID}.json`))
    expect(sessionIdOfProcess(PID, ROOT, true)).toBeNull()
    rmSync(join(DIR, 'elsewhere'))
    expect(sessionIdOfProcess(PID, ROOT, true)).toBe(ID)
  })
})

describe('readLastTurnActivityMs with a session', () => {
  it('reads that session\'s file, not the newest one of the folder', () => {
    const dir = projectsDirFor('/work/x', ROOT)
    mkdirSync(dir, { recursive: true })
    const line = (at: number) => JSON.stringify({ type: 'assistant', timestamp: new Date(at).toISOString(), message: { content: [] } }) + '\n'
    writeFileSync(join(dir, `${ID}.jsonl`), line(1_000_000))
    writeFileSync(join(dir, `${OTHER}.jsonl`), line(9_000_000))
    utimesSync(join(dir, `${ID}.jsonl`), 1000, 1000)
    expect(readLastTurnActivityMs('/work/x', ROOT)).toBe(9_000_000)
    expect(readLastTurnActivityMs('/work/x', ROOT, ID)).toBe(1_000_000)
    expect(readLastTurnActivityMs('/work/x', ROOT, '00000000-2222-4333-8444-555555555555')).toBeNull()
  })
})
