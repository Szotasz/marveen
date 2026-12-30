// A background wait loop on a finished task must not keep an
// agent deaf. The measured case: one agent, 35 minutes, an
// `until grep -q status .../tasks/<id>.output; do sleep 3; done` waiting on a
// helper that had already finished; two messages held, a hand `kill <pid>`.

import { describe, it, expect, afterEach } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ORPHAN_LOOP_MIN_AGE_MS,
  ORPHAN_OUTPUT_QUIET_MS,
  claudePidOfPane,
  defaultOrphanLoopSeams,
  evaledCommand,
  formatOrphanLoopNotice,
  pollLoopOutputs,
  reapOrphanPollLoops,
  selectOrphanPollLoops,
  type ChildProc,
  type OrphanLoopSeams,
} from '../web/orphan-poll-loop.js'
import { mayReapOrphanLoops } from '../web/message-router.js'

const MIN = 60 * 1000
const OUT = '/tmp/claude-1000/-home-x-agents-worker/0b1c/tasks/a0621e50138028271.output'
const WORKER_LOOP = `until grep -q status ${OUT} 2>/dev/null; do sleep 3; done`
// The killed loop as its ps line showed it (etime 37:34): quoted patterns.
const WORKER_QUOTED_LOOP = `until grep -q '"status"' ${OUT} 2>/dev/null && grep -q 'end_turn' ${OUT}; do sleep 3; done`

// The wrapper Claude Code runs a Bash tool call in, as measured on this host
// (2026-10-16, /proc/<pid>/cmdline argv[2] of `/bin/bash -c ...`). A single
// quote in the command is written as '"'"' (measured on a live background call).
function wrap(cmd: string): string {
  const q = cmd.replace(/'/g, `'"'"'`)
  return `source /home/x/.claude-config/shell-snapshots/snapshot-bash-1-abc.sh 2>/dev/null || true && shopt -u extglob 2>/dev/null || true && { \\builtin unalias -- 'unsetenv'; \\builtin unset -f -- 'unsetenv'; } >/dev/null 2>&1 || true && eval '${q}' < /dev/null && pwd -P >| /tmp/claude-6369-cwd`
}

describe('evaledCommand: the command inside the Bash tool wrapper', () => {
  it('reads the measured wrapper shape', () => {
    expect(evaledCommand(wrap(WORKER_LOOP))).toBe(WORKER_LOOP)
  })
  it('restores single quotes the wrapper escaped', () => {
    const cmd = `until grep -q 'status' ${OUT}; do sleep 3; done`
    expect(evaledCommand(wrap(cmd))).toBe(cmd)
  })
  it('reads the measured loop with its quoted patterns, and finds its output', () => {
    expect(evaledCommand(wrap(WORKER_QUOTED_LOOP))).toBe(WORKER_QUOTED_LOOP)
    expect(pollLoopOutputs(evaledCommand(wrap(WORKER_QUOTED_LOOP))!)).toEqual([OUT])
  })
  it("the measured escape, verbatim from /proc/<pid>/cmdline", () => {
    const raw = `source /s.sh 2>/dev/null || true && eval 'until grep -q '"'"'"status"'"'"' /n/tasks/zzz.output 2>/dev/null && grep -q '"'"'end_turn'"'"' /n/x; do sleep 3; done' < /dev/null && pwd -P >| /tmp/claude-8fba-cwd`
    expect(evaledCommand(raw)).toBe(`until grep -q '"status"' /n/tasks/zzz.output 2>/dev/null && grep -q 'end_turn' /n/x; do sleep 3; done`)
  })
  it("the POSIX '\\'' escape is accepted too", () => {
    const cmd = `until grep -q 'status' ${OUT}; do sleep 3; done`
    const posix = `true && eval '${cmd.replace(/'/g, "'\\''")}' < /dev/null`
    expect(evaledCommand(posix)).toBe(cmd)
  })
  it('is null for anything that is not the wrapper', () => {
    expect(evaledCommand('sleep 3')).toBeNull()
    expect(evaledCommand(`bash -c "${WORKER_LOOP}"`)).toBeNull()
  })
})

describe('pollLoopOutputs: only a loop on a literal task output counts', () => {
  it('the measured loop names its output file', () => {
    expect(pollLoopOutputs(WORKER_LOOP)).toEqual([OUT])
  })
  it('a while-loop with two outputs names both, once each', () => {
    const o2 = OUT.replace('a0621e50138028271', 'b77')
    expect(pollLoopOutputs(`while ! grep -q done ${OUT} || ! grep -q done ${o2}; do sleep 5; grep -c x ${OUT}; done`)).toEqual([OUT, o2])
  })
  it('a $VAR path is never resolved, so the loop is not a candidate', () => {
    expect(pollLoopOutputs('until grep -q status "$F"; do sleep 3; done')).toBeNull()
    expect(pollLoopOutputs('until grep -q status $D/tasks/x.output; do sleep 3; done')).toBeNull()
  })
  it('a loop that does not wait on a task output is not a candidate', () => {
    expect(pollLoopOutputs('for i in $(seq 90); do grep -qE "^ *Test Files " /home/x/suite.txt && break; sleep 20; done')).toBeNull()
    expect(pollLoopOutputs('while true; do curl -s localhost:3420/health; sleep 30; done')).toBeNull()
  })
  it('a command that only mentions an output, without being a loop, is not a candidate', () => {
    expect(pollLoopOutputs(`grep -q status ${OUT}`)).toBeNull()
    expect(pollLoopOutputs(`cat ${OUT}; sleep 3`)).toBeNull()
    // the loop must be the command itself, not something after a cd/&&
    expect(pollLoopOutputs(`cd /tmp && until grep -q s ${OUT}; do sleep 3; done`)).toBeNull()
    // a loop without sleep is not a wait
    expect(pollLoopOutputs(`until grep -q s ${OUT}; do :; done`)).toBeNull()
  })
})

describe('selectOrphanPollLoops: age and a quiet output decide', () => {
  const now = 1_800_000_000_000
  const child = (pid: number, ageMin: number, cmd = WORKER_LOOP): ChildProc => ({ pid, elapsedSec: ageMin * 60, script: wrap(cmd) })

  it('the measured case: 35 min old, output quiet 34 min -> selected', () => {
    const got = selectOrphanPollLoops([child(4242, 35)], () => now - 34 * MIN, now)
    expect(got).toEqual([{ pid: 4242, elapsedSec: 35 * 60, outputs: [OUT], quietSec: 34 * 60 }])
  })
  it('a loop younger than the minimum age is left alone, however quiet', () => {
    const ageMin = ORPHAN_LOOP_MIN_AGE_MS / MIN
    expect(selectOrphanPollLoops([child(1, ageMin)], () => now - 60 * MIN, now)).toEqual([])
    expect(selectOrphanPollLoops([child(1, ageMin + 1)], () => now - 60 * MIN, now)).toHaveLength(1)
  })
  it('a task that still writes is still running: its waiter is left alone', () => {
    expect(selectOrphanPollLoops([child(1, 40)], () => now - 2 * MIN, now)).toEqual([])
    expect(selectOrphanPollLoops([child(1, 40)], () => now - ORPHAN_OUTPUT_QUIET_MS, now)).toEqual([])
  })
  it('a missing output file counts as finished', () => {
    expect(selectOrphanPollLoops([child(1, 40)], () => null, now)).toEqual([{ pid: 1, elapsedSec: 2400, outputs: [OUT], quietSec: null }])
  })
  it('with two outputs, one fresh one keeps the loop alive', () => {
    const o2 = OUT.replace('a0621e50138028271', 'b77')
    const cmd = `until grep -q done ${OUT} && grep -q done ${o2}; do sleep 3; done`
    expect(selectOrphanPollLoops([child(1, 40, cmd)], p => (p === o2 ? now - MIN : now - 30 * MIN), now)).toEqual([])
  })
  it('the other children of claude (MCP servers, the channel plugin, other Bash calls) are never selected', () => {
    const kids: ChildProc[] = [
      { pid: 10, elapsedSec: 9000, script: 'npm exec @upstash/context7-mcp@4.1.1' },
      { pid: 11, elapsedSec: 9000, script: 'bun run --cwd /x/discord/0.0.4 --shell=bun --silent start' },
      child(12, 40, 'npx vitest run > /home/x/suite.txt 2>&1'),
      child(13, 40),
    ]
    expect(selectOrphanPollLoops(kids, () => now - 30 * MIN, now).map(l => l.pid)).toEqual([13])
  })
})

describe('reapOrphanPollLoops: one SIGTERM per selected pid, re-checked first', () => {
  const now = 1_800_000_000_000
  function seams(over: Partial<OrphanLoopSeams> = {}): OrphanLoopSeams & { killed: number[] } {
    const killed: number[] = []
    return {
      claudePid: () => 100,
      children: (pid) => (pid === 100 ? [
        { pid: 200, elapsedSec: 35 * 60, script: wrap(WORKER_LOOP) },
        { pid: 201, elapsedSec: 35 * 60, script: wrap('sleep 3000') },
      ] : []),
      mtimeMs: () => now - 34 * MIN,
      stillSame: () => true,
      kill: (pid) => { killed.push(pid) },
      now: () => now,
      killed,
      ...over,
    }
  }
  it('signals the loop and only the loop', () => {
    const s = seams()
    const r = reapOrphanPollLoops('agent-worker', s)
    expect(s.killed).toEqual([200])
    expect(r.map(x => [x.pid, x.signalled])).toEqual([[200, true]])
  })
  it('a pid that changed before the signal is not signalled', () => {
    const s = seams({ stillSame: () => false })
    const r = reapOrphanPollLoops('agent-worker', s)
    expect(s.killed).toEqual([])
    expect(r[0].signalled).toBe(false)
    expect(r[0].error).toMatch(/changed before the signal/)
  })
  it('a failed signal is reported, not thrown', () => {
    const s = seams({ kill: () => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }) } })
    expect(reapOrphanPollLoops('agent-worker', s)[0]).toMatchObject({ pid: 200, signalled: false, error: 'ESRCH' })
  })
  it('no claude process, nothing to do', () => {
    expect(reapOrphanPollLoops('agent-gone', seams({ claudePid: () => null }))).toEqual([])
  })
})

describe('claudePidOfPane: both measured pane shapes', () => {
  const comm = (m: Record<number, string>) => (p: number) => m[p] ?? null
  it('direct shape: the pane leader is claude', () => {
    expect(claudePidOfPane(5, comm({ 5: 'claude' }), () => [])).toBe(5)
  })
  it('wrapper shape: claude is a child of the pane shell', () => {
    expect(claudePidOfPane(5, comm({ 5: 'bash', 6: 'node', 7: 'claude' }), () => [6, 7])).toBe(7)
  })
  it('no claude anywhere: null', () => {
    expect(claudePidOfPane(5, comm({ 5: 'bash' }), () => [])).toBeNull()
  })
})

describe('the notice and the gate', () => {
  it('the notice says who, how long, which pid, and that only the loop was stopped', () => {
    const t = formatOrphanLoopNotice('worker', 'agent-worker', 11 * MIN, 2, [
      { pid: 200, elapsedSec: 35 * 60, outputs: [OUT], quietSec: 34 * 60, signalled: true },
      { pid: 201, elapsedSec: 25 * 60, outputs: [OUT], quietSec: null, signalled: false, error: 'ESRCH' },
    ])
    expect(t).toMatch(/^\[orphan-wait-loop\] Agent 'worker' \(tmux agent-worker\)/)
    expect(t).toContain('11 min with 2 pending message(s)')
    expect(t).toContain('pid 200 (35 min, waits on a0621e50138028271.output, the output file quiet for 34 min): SIGTERM sent')
    expect(t).toContain('pid 201 (25 min, waits on a0621e50138028271.output, the output file is gone): NOT stopped (ESRCH)')
    expect(t).toContain('Only the loop was stopped, not the task')
  })
  it('only a local, not-busy pane that asks nothing is looked at', () => {
    expect(mayReapOrphanLoops(null, 'unknown', false, null)).toBe(true)
    expect(mayReapOrphanLoops(null, 'idle', false, null)).toBe(true)
    expect(mayReapOrphanLoops(null, null, false, null)).toBe(true)
    expect(mayReapOrphanLoops(null, 'busy', false, null)).toBe(false)
    expect(mayReapOrphanLoops(null, 'unknown', true, null)).toBe(false)
    expect(mayReapOrphanLoops(null, 'unknown', false, { banner: 'x', resetsAt: null } as never)).toBe(false)
    expect(mayReapOrphanLoops('laptop', 'unknown', false, null)).toBe(false)
  })
})

describe('the router calls it in the stuck escalation, before the [session-stuck] alert', () => {
  const src = readFileSync(join(__dirname, '..', 'web', 'message-router.ts'), 'utf-8')
  const branch = src.slice(src.indexOf('if (shouldEscalateStuckSession(paneState, stuckMs, lastProgressAt, now)) {'))
  it('the reap sits in the escalation branch, ahead of the wall step and the alert', () => {
    const reap = branch.search(/\bif \(mayReapOrphanLoops\(host, paneState, awaitingPermission, quotaWall\)\) \{/)
    const call = branch.search(/\bconst reaped = reapOrphanPollLoops\(session\)/)
    const wall = branch.search(/\bconst wallStep = quotaWallEscalation\(/)
    const alert = branch.search(/\bnotifyOrchestratorOfStuckSession\(/)
    expect(reap).toBeGreaterThan(0)
    expect(call).toBeGreaterThan(reap)
    expect(wall).toBeGreaterThan(call)
    expect(alert).toBeGreaterThan(wall)
  })
  it('it skips the alert and clears the stuck clock only when a loop was really signalled', () => {
    const block = branch.slice(branch.search(/\bconst reaped = reapOrphanPollLoops\(session\)/), branch.search(/\bconst wallStep = quotaWallEscalation\(/))
    expect(block).toMatch(/if \(reaped\.some\(r => r\.signalled\)\) \{\s*agentStuckSince\.delete\(msg\.to_agent\)\s*routerLoggedMisses\.delete\(msg\.id\)\s*continue\s*\}/)
    expect(block).toMatch(/\bnotifyOrchestratorOfOrphanLoop\(msg\.to_agent, session, stuckMs, pendingMsgCount, reaped\)/)
  })
})

// The real thing on this host: a real wrapper-shaped bash child running the
// loop, a real innocent sibling, the real /proc reader, the real re-check and
// the real signal. Only the claude pid (this test process) and the age (no
// test waits 20 minutes) are supplied.
describe.runIf(process.platform === 'linux')('on the real process table', () => {
  let dir = ''
  const procs: ChildProcess[] = []
  afterEach(() => {
    for (const p of procs) { try { p.kill('SIGKILL') } catch { /* gone */ } }
    procs.length = 0
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  function waitExit(p: ChildProcess, ms: number): Promise<number | string | null> {
    return new Promise((res) => {
      if (p.exitCode != null || p.signalCode != null) return res(p.signalCode ?? p.exitCode)
      const t = setTimeout(() => res('still running'), ms)
      p.once('exit', (code, sig) => { clearTimeout(t); res(sig ?? code) })
    })
  }

  it('stops the wait loop by pid and leaves the sibling running', async () => {
    dir = mkdtempSync(join(tmpdir(), 'orphan-loop-'))
    const out = join(dir, 'tasks', 'a1b2c3.output')
    writeFileSync(join(dir, 'snap.sh'), '')
    mkdirSync(join(dir, 'tasks'))
    writeFileSync(out, 'helper finished, no such word here\n')
    const old = (Date.now() - 30 * MIN) / 1000
    utimesSync(out, old, old)
    const loop = `until grep -q '"status"' ${out} 2>/dev/null && grep -q 'end_turn' ${out}; do sleep 1; done`
    const script = (cmd: string) => `source ${join(dir, 'snap.sh')} 2>/dev/null || true && eval '${cmd.replace(/'/g, `'"'"'`)}' < /dev/null && pwd -P >| ${join(dir, 'cwd')}`
    const looper = spawn('/bin/bash', ['-c', script(loop)], { stdio: 'ignore' })
    const sibling = spawn('/bin/bash', ['-c', script('sleep 60')], { stdio: 'ignore' })
    procs.push(looper, sibling)
    await new Promise(r => setTimeout(r, 300))

    const s: OrphanLoopSeams = {
      ...defaultOrphanLoopSeams,
      claudePid: () => process.pid,
      children: (pid) => defaultOrphanLoopSeams.children(pid).map(c => ({ ...c, elapsedSec: c.elapsedSec + 21 * 60 })),
    }
    const r = reapOrphanPollLoops('agent-test', s)
    expect(r.map(x => [x.pid, x.signalled, x.outputs])).toEqual([[looper.pid, true, [out]]])
    expect(await waitExit(looper, 3000)).toBe('SIGTERM')
    expect(await waitExit(sibling, 300)).toBe('still running')
  })

  it('a loop whose output is still being written is not touched', async () => {
    dir = mkdtempSync(join(tmpdir(), 'orphan-loop-'))
    mkdirSync(join(dir, 'tasks'))
    const out = join(dir, 'tasks', 'live.output')
    writeFileSync(out, 'still running\n')
    const loop = `until grep -q status ${out} 2>/dev/null; do sleep 1; done`
    const looper = spawn('/bin/bash', ['-c', `true && eval '${loop}' < /dev/null`], { stdio: 'ignore' })
    procs.push(looper)
    await new Promise(r => setTimeout(r, 300))
    const s: OrphanLoopSeams = {
      ...defaultOrphanLoopSeams,
      claudePid: () => process.pid,
      children: (pid) => defaultOrphanLoopSeams.children(pid).map(c => ({ ...c, elapsedSec: c.elapsedSec + 21 * 60 })),
    }
    expect(reapOrphanPollLoops('agent-test', s)).toEqual([])
    expect(await waitExit(looper, 300)).toBe('still running')
  })
})
