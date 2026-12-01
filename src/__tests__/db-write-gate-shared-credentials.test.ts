// SHAREDCREDWRITE1201 (Dani, #3248 review): the shared Claude login ~/.claude/.credentials.json is on the SUB-AGENT list.
// A sub-agent or a worker (both judged as sub-agents) that wrote it could log the main agent out, or put a pair of its own
// choosing in its place. A config dir may link its .credentials.json here; the real path is compared, so that route lands
// on the entry too. The main agent stays free (Claude Code's own refresh and the dashboard's worker promote are no tool
// calls). The decision function only reads paths: nothing is written, and the real login is never opened.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, SUBAGENT_PROTECTED_INSTALL_PATHS } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir, homedir } from 'node:os'

const SUB = { deny: true, reason: 'subagent-file' }
const cred = () => join(homedir(), '.claude', '.credentials.json')

let base: string
let root: string
let agent: string
let worker: string
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'shared-cred-')))
  root = join(base, 'Install')
  agent = join(root, 'agents', 'samu')
  worker = join(base, 'home', '.marveen-worker')
  for (const d of [join(root, 'store'), join(agent, '.claude-config'), join(worker, '.claude-config')]) mkdirSync(d, { recursive: true })
  // a config dir whose .credentials.json links to the shared login (a worker without a fleet token)
  symlinkSync(cred(), join(worker, '.claude-config', '.credentials.json'))
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

const asSub = (tool: string, input: Record<string, unknown>, cwd = agent, configDir: string | null = null) =>
  gateDecision(tool, input, { cwd, root, subAgent: true, projectDir: cwd, configDir })
const asMain = (tool: string, input: Record<string, unknown>) =>
  gateDecision(tool, input, { cwd: root, root, subAgent: false, projectDir: root, configDir: null })

describe('the shared Claude login (SHAREDCREDWRITE1201, sub-agent list)', () => {
  it('is on the sub-agent list', () => {
    expect(SUBAGENT_PROTECTED_INSTALL_PATHS.some((t: { home?: string }) => t.home === '.claude/.credentials.json')).toBe(true)
  })

  it('a sub-agent: the file tools, a redirect, a copy, a move, a link, a removal and an inline interpreter are denied', () => {
    expect(asSub('Write', { file_path: cred(), content: '{}' })).toEqual(SUB)
    expect(asSub('Edit', { file_path: cred(), old_string: 'a', new_string: 'b' })).toEqual(SUB)
    for (const command of [
      `echo '{}' > ~/.claude/.credentials.json`,
      `echo '{}' >> $HOME/.claude/.credentials.json`,
      `cp /tmp/x.json ~/.claude/.credentials.json`,
      `mv /tmp/x.json ~/.claude/.credentials.json`,
      `ln -sf /tmp/x.json ~/.claude/.credentials.json`,
      `rm -f ~/.claude/.credentials.json`,
      `: > ~/.claude/.credentials.json`,
      `python3 -c "open('${cred()}','w').write('{}')"`,
    ]) expect(asSub('Bash', { command }), command).toEqual(SUB)
  })

  it('a worker: straight, and through its config dir\'s link to the shared login', () => {
    const cfg = join(worker, '.claude-config')
    expect(asSub('Write', { file_path: cred(), content: '{}' }, worker, cfg)).toEqual(SUB)
    expect(asSub('Write', { file_path: join(cfg, '.credentials.json'), content: '{}' }, worker, cfg)).toEqual(SUB)
    expect(asSub('Bash', { command: `echo '{}' > .claude-config/.credentials.json` }, worker, cfg)).toEqual(SUB)
  })

  it('reads are free', () => {
    expect(asSub('Bash', { command: 'test -s ~/.claude/.credentials.json && echo present' }).deny).toBe(false)
    expect(asSub('Bash', { command: 'ls -la ~/.claude/.credentials.json' }).deny).toBe(false)
  })

  it('control: the main agent is not on this list', () => {
    expect(asMain('Write', { file_path: cred(), content: '{}' })).toEqual({ deny: false })
    expect(asMain('Bash', { command: `echo '{}' > ~/.claude/.credentials.json` })).toEqual({ deny: false })
  })
})
