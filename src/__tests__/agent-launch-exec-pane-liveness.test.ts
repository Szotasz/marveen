// PANELIVEEXEC1203: `cd ... && claudeBin()` left the wrapper shell as the pane's
// foreground process forever, because the shell waits for the command and never
// replaces itself. This applies to the dashboard launch path only (buildLaunchCmd
// in agent-process.ts); the main session starts through scripts/channels.sh, a
// separate path that never builds this command string. pane-liveness.ts's
// classifyPaneLiveness() reads the shell's own name (SHELL_COMMANDS in
// pane-liveness.ts) off pane_current_command, so it misreported every healthy,
// dashboard-launched agent as dead-shell. `exec` makes the replacement
// unconditional: the shell process becomes claude in place, so the reading is
// correct regardless of which shell tmux invoked the launch string with.
//
// This only pins the generated command string. Whether a given shell would also
// have handed the pane over on its own without `exec` is shell- and
// invocation-dependent and isn't something a unit test can exercise or that this
// PR measured across shells; `exec` removes the dependency entirely rather than
// relying on it.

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
