// PANELIVEEXEC1203: `cd ... && claudeBin()` left the wrapper shell as the pane's
// foreground process forever, because the shell waits for the command and never
// replaces itself. tmux runs the launch string through whatever shell it picked
// (the user's $SHELL, or sh as a fallback); zsh and dash happen to hand the pane
// over to a trailing exec'd child on their own in some configurations, but bash
// and the sh that ships with macOS do not -- so pane-liveness.ts's
// classifyPaneLiveness() kept reading the shell's own name (SHELL_COMMANDS in
// pane-liveness.ts) and misreported every healthy, answering agent as dead-shell.
// `exec` makes the replacement unconditional: the shell process becomes claude in
// place, so the reading is correct regardless of which shell tmux invoked.
//
// This only pins the generated command string. The shell-dependent part of the
// bug (which default shells exec on their own) is not something a unit test can
// exercise; see the PR description for the per-shell measurement.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..', '..')
const source = readFileSync(join(root, 'src/web/agent-process.ts'), 'utf-8')
const line = source.split('\n').find(l => l.trim().startsWith('const buildLaunchCmd ='))!

describe('agent launch command execs into claude', () => {
  it('replaces the wrapper shell instead of running claude as its child', () => {
    expect(line).toContain('cd "${launchCwd}" && exec ${claudeBin()}')
  })

  it('execs right after the cd, before any flag that could still fail the exec', () => {
    const cdIdx = line.indexOf('cd "${launchCwd}"')
    const execIdx = line.indexOf('exec ${claudeBin()}')
    expect(cdIdx).toBeGreaterThan(-1)
    expect(execIdx).toBeGreaterThan(cdIdx)
    // Nothing but the literal ' && ' separator sits between the cd and the exec.
    expect(line.slice(cdIdx, execIdx)).toBe('cd "${launchCwd}" && ')
  })
})
