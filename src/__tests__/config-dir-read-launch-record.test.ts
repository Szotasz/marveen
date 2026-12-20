import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveAgentConfigDirForRead } from '../web/claude-plans.js'

// ISSUE3679CGUARD1220 (marveen#3679): a sub-agent that once ran isolated (agents/<name>/.claude-config/projects
// exists) and is now launched on the shared root (a non-Claude model without a channel) was still read from the
// isolated dir: the context guard measured the old, full transcript and restarted an idle agent again and again.
// The launcher records the projects root of the last launch (agent-config.json projectsRootLaunched); a reader that
// finds the isolated dir by probing must not pick it when that record names another root.
describe('resolveAgentConfigDirForRead: the launch record beats the probe', () => {
  let root: string
  const AGENT = 'fixture-agent'
  let agentPath: string
  let isolated: string
  let shared: string

  const config = (extra: Record<string, unknown>): void => {
    writeFileSync(join(agentPath, 'agent-config.json'), JSON.stringify({ displayName: 'Fixture', model: 'deepseek-v4-flash', ...extra }))
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'config-dir-launch-record-')))
    agentPath = join(root, 'agents', AGENT)
    isolated = join(agentPath, '.claude-config')
    shared = join(root, 'shared-home', '.claude', 'projects')
    mkdirSync(join(isolated, 'projects'), { recursive: true })
    mkdirSync(shared, { recursive: true })
  })

  afterEach(() => { rmSync(root, { recursive: true, force: true }) })

  it('no record yet: the probed isolated dir, as before', () => {
    config({})
    expect(resolveAgentConfigDirForRead(AGENT, root)).toBe(isolated)
  })

  it('the record names the isolated projects root: the isolated dir', () => {
    config({ projectsRootLaunched: join(isolated, 'projects') })
    expect(resolveAgentConfigDirForRead(AGENT, root)).toBe(isolated)
  })

  it('the record names another root (the shared one): not the stale isolated dir', () => {
    config({ projectsRootLaunched: shared })
    expect(resolveAgentConfigDirForRead(AGENT, root)).toBeNull()
  })

  it('a history reader (the token monitor) still gets the stale isolated dir: its usage lives only there', () => {
    config({ projectsRootLaunched: shared })
    expect(resolveAgentConfigDirForRead(AGENT, root, { history: true })).toBe(isolated)
    // Geri on #3706: token-usage.ts skips an agent on null, so it must ask for the history.
    const usage = readFileSync(new URL('../web/token-usage.ts', import.meta.url), 'utf-8')
    expect(usage).toContain('resolveAgentConfigDirForRead(name, projectRootOverride, { history: true })')
  })

  it('an isolated projects that is a symlink to the recorded root is still the isolated dir', () => {
    // A never-migrated agent: .claude-config/projects links to the shared projects, and the launcher records the
    // resolved path. The config dir in use is still the isolated one (its settings, its state).
    rmSync(join(isolated, 'projects'), { recursive: true, force: true })
    symlinkSync(shared, join(isolated, 'projects'))
    config({ projectsRootLaunched: shared })
    expect(resolveAgentConfigDirForRead(AGENT, root)).toBe(isolated)
  })

  it('an unreadable or empty record changes nothing', () => {
    config({ projectsRootLaunched: '' })
    expect(resolveAgentConfigDirForRead(AGENT, root)).toBe(isolated)
    config({ projectsRootLaunched: 42 })
    expect(resolveAgentConfigDirForRead(AGENT, root)).toBe(isolated)
    writeFileSync(join(agentPath, 'agent-config.json'), '{ not json')
    expect(resolveAgentConfigDirForRead(AGENT, root)).toBe(isolated)
  })

  it('no isolated dir: null, whatever the record says', () => {
    rmSync(isolated, { recursive: true, force: true })
    config({ projectsRootLaunched: shared })
    expect(resolveAgentConfigDirForRead(AGENT, root)).toBeNull()
  })
})
