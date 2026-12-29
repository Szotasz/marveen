import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// EXTIMPORT1211, the wiring half. pane-external-imports-gate.test.ts pins the
// pure decisions; this file pins the one place where they reach a keyboard:
// answerFirstRunGates reads the agent's approval list and the pane, and either sends the accept keys or sends NOTHING and parks -- and the
// channel monitor then tells the owner which question the session is parked on.
//
// Real code, real files in a temp project root; only the tmux spawn is faked
// (harness as in restart-dev-channels-dialog.test.ts). The pane is a real
// capture (fixtures/external-imports), varied only where a case says so.

const h = vi.hoisted(() => {
  // vi.mock factories run before the imports, so the path is built by hand.
  const base = process.env.TMPDIR || '/tmp'
  return {
    ROOT: `${base.replace(/\/$/, '')}/external-imports-wiring-${process.pid}-${Date.now()}`,
    // What the agent's pane shows; Enter on the dialog brings up the prompt.
    pane: '',
    keys: [] as { target: string; key: string }[],
    alerts: [] as string[],
  }
})

const SEP = '─'.repeat(80)
const PROMPT = ['', SEP, '❯ ', SEP, '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n')

vi.mock('../config.js', async (orig) => ({
  ...(await orig() as object),
  PROJECT_ROOT: h.ROOT,
  STORE_DIR: `${h.ROOT}/store`,
  CHANNEL_PROVIDER: 'telegram',
  RESPAWN_ENABLED: true,
}))
vi.mock('node:child_process', async (orig) => {
  const { execFileFromSync } = await import('./helpers/exec-file-from-sync.js')
  const execFileSync = vi.fn((_file: string, args?: string[]) => {
    if (!Array.isArray(args)) return ''
    if (args.includes('list-sessions')) return 'agent-eddie\n'
    if (args.includes('capture-pane')) return args.some(a => a.includes('agent-eddie')) ? h.pane : PROMPT
    if (args.includes('send-keys')) {
      const key = args[args.length - 1]
      h.keys.push({ target: args[args.indexOf('-t') + 1], key })
      if (key === 'Enter') h.pane = PROMPT
    }
    return ''
  })
  const refuse = () => { throw new Error('this test must not spawn a process') }
  return { ...(await orig() as object), execFileSync, execFile: execFileFromSync(execFileSync), spawn: refuse, spawnSync: refuse, exec: refuse, execSync: refuse }
})
vi.mock('../notify.js', async (orig) => ({
  ...(await orig() as object),
  notifyChannel: vi.fn(async (text: string) => { h.alerts.push(text) }),
  notifyTelegram: vi.fn(async () => {}),
}))
// The monitor tick is driven for its menu pass only. The boot stamp writes to
// files under the real $HOME, so it is a no-op here; and the first await AFTER
// the menu pass never settles, so the tick stops there instead of running the
// recovery / reap / reconcile passes.
vi.mock('../web/agent-process.js', async (orig) => ({
  ...(await orig() as object),
  stampFableOverageConsentSharedRoots: () => {},
  captureParkedInputViewAsync: () => new Promise(() => {}),
}))
// One tick is enough for an alert: the confirm window (45s, two sightings) is
// covered by the decidePaneErrorAlert tests, not here.
vi.mock('../pane-state.js', async (orig) => ({
  ...(await orig() as object),
  decidePaneErrorAlert: (isError: boolean, prev: object) => ({ alert: isError, next: prev }),
}))

import { externalImportRowsInPane } from '../pane-state.js'
import { answerFirstRunGates } from '../web/agent-process.js'
import { readAgentApprovedExternalImports } from '../web/agent-config.js'
import { startChannelPluginMonitor } from '../web/channel-monitor.js'

const SESSION = 'agent-eddie'
const AGENT_DIR = join(h.ROOT, 'agents', 'eddie')
const EXT = '/var/tmp/extimp-3472/ext'
const RULEBOOK = `${EXT}/CLAUDE.md`
const fixture = (name: string) => readFileSync(new URL(`./fixtures/external-imports/${name}-80x24.txt`, import.meta.url), 'utf-8')
// The same capture after a Down: the accepting row is highlighted.
const cursorOnYes = (pane: string) => pane
  .replace('  ❯ No, disable', '    No, disable')
  .replace('    Yes, allow external imports', '  ❯ Yes, allow external imports')

function writeAgent(config: object): void {
  mkdirSync(AGENT_DIR, { recursive: true })
  writeFileSync(join(AGENT_DIR, 'CLAUDE.md'), `# Eddie\n\n@${RULEBOOK}\n`)
  writeFileSync(join(AGENT_DIR, 'agent-config.json'), JSON.stringify(config))
}

async function answer(session = SESSION): Promise<string> {
  const done = answerFirstRunGates(session)
  await vi.advanceTimersByTimeAsync(30_000)
  return done
}

beforeEach(() => {
  vi.useFakeTimers()
  rmSync(join(h.ROOT, 'agents'), { recursive: true, force: true })
  h.pane = fixture('single')
  h.keys.length = 0
  h.alerts.length = 0
})
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() })
afterAll(() => { rmSync(h.ROOT, { recursive: true, force: true }) })

describe('answerFirstRunGates on the external-imports dialog: approved agent', () => {
  it('gets the accept keys, in its own session, and the dialog clears', async () => {
    writeAgent({ approvedExternalImports: [RULEBOOK] })
    expect(await answer()).toBe('cleared')
    expect(h.keys.map(k => k.key)).toEqual(['Down', 'Enter'])
    expect(h.keys.every(k => k.target.includes(SESSION))).toBe(true)
  })

  it('cursor already on Yes -> a single Enter', async () => {
    writeAgent({ approvedExternalImports: [RULEBOOK] })
    h.pane = cursorOnYes(fixture('single'))
    expect(await answer()).toBe('cleared')
    expect(h.keys.map(k => k.key)).toEqual(['Enter'])
  })
})

describe('answerFirstRunGates on the external-imports dialog: everything else parks with NO send-keys', () => {
  // The cursor is on "Yes" in every case: a wrongly allowed answer would be a
  // plain Enter, so nothing but the approval check stands in the way.
  const parks = async (pane: string, session = SESSION) => {
    h.pane = cursorOnYes(pane)
    expect(h.pane).toContain('❯ Yes, allow')
    expect(await answer(session)).toBe('blocked')
    expect(h.keys).toEqual([])
  }

  it('no approval list (the default)', async () => {
    writeAgent({})
    await parks(fixture('single'))
  })

  it('a session that is not a sub-agent session has no agent name', async () => {
    writeAgent({ approvedExternalImports: [RULEBOOK] })
    // The stub answers with the dialog for any target naming agent-eddie.
    await parks(fixture('single'), 'x-agent-eddie')
  })

  it('a relative, inline or ~/ import rides along with the approved one', async () => {
    writeAgent({ approvedExternalImports: [RULEBOOK] })
    await parks(fixture('relative-inline-home'))
  })

  it('the approved file imports another one', async () => {
    writeAgent({ approvedExternalImports: [`${EXT}/outer.md`] })
    await parks(fixture('nested'))
  })

  it('the dialog has no list', async () => {
    writeAgent({ approvedExternalImports: [RULEBOOK] })
    await parks(fixture('single').replace(/  External imports:\n.*\n\n/, ''))
  })

  it('the list is empty', async () => {
    writeAgent({ approvedExternalImports: [RULEBOOK] })
    await parks(fixture('single').replace(/    \/var.*\n/, ''))
  })

  it('a row is wrapped', async () => {
    writeAgent({ approvedExternalImports: [RULEBOOK] })
    await parks(fixture('single').replace(RULEBOOK, `${RULEBOOK}\n    -other/evil.md`))
  })

  it('a row is shortened', async () => {
    writeAgent({ approvedExternalImports: [`${EXT}/a-rather-long-directory-name-for-a-rulebook/another-quite-long-directory-name/CLAUDE.md`] })
    await parks(fixture('shortened-path'))
  })

  it('a row is shortened, and that very row is the approved value', async () => {
    const row = externalImportRowsInPane(fixture('shortened-path'))![0]
    expect(row).toContain('…')
    writeAgent({ approvedExternalImports: [row] })
    await parks(fixture('shortened-path'))
  })

  it('some files are not shown', async () => {
    writeAgent({ approvedExternalImports: Array.from({ length: 14 }, (_, i) => `${EXT}/m${i + 1}.md`) })
    await parks(fixture('more-than-six'))
  })
})

describe('readAgentApprovedExternalImports', () => {
  it('keeps absolute, whitespace-free paths only', () => {
    writeAgent({ approvedExternalImports: [` ${RULEBOOK} `, 'docs/a.md', '~/b.md', '/with space/c.md', ''] })
    expect(readAgentApprovedExternalImports('eddie')).toEqual([RULEBOOK])
  })

  it('a path copied from the dialog in its shortened form is ignored', () => {
    const row = externalImportRowsInPane(fixture('shortened-path'))![0]
    writeAgent({ approvedExternalImports: [row, RULEBOOK] })
    expect(readAgentApprovedExternalImports('eddie')).toEqual([RULEBOOK])
  })

  it('a non-string entry is ignored, a non-array value is no approval', () => {
    writeAgent({ approvedExternalImports: [42, null, RULEBOOK] })
    expect(readAgentApprovedExternalImports('eddie')).toEqual([RULEBOOK])
    writeAgent({ approvedExternalImports: RULEBOOK })
    expect(readAgentApprovedExternalImports('eddie')).toEqual([])
  })
})

describe('channel monitor: the alert names the question the session is parked on', () => {
  // A worksourceChannel agent without a chat channel: it is only in the menu pass.
  async function tick(): Promise<void> {
    startChannelPluginMonitor()
    await vi.advanceTimersByTimeAsync(31_000)
  }

  it('an unapproved import dialog -> the external-imports alert, no keystroke', async () => {
    writeAgent({ worksourceChannel: true })
    await tick()
    expect(h.alerts).toHaveLength(1)
    expect(h.alerts[0]).toContain('Allow external CLAUDE.md file imports?')
    expect(h.alerts[0]).toContain('approvedExternalImports')
    expect(h.alerts[0]).toContain(`tmux attach -t ${SESSION}`)
    // Not the trust-dialog text, which would send the owner to the wrong row.
    expect(h.alerts[0]).not.toContain('mappa-megbízhatósági')
    expect(h.alerts[0]).not.toContain('Yes, I trust this folder')
    expect(h.keys).toEqual([])
  })

  it('control: an unrecognised trust dialog still gets the trust text', async () => {
    writeAgent({ worksourceChannel: true })
    h.pane = [SEP, ' Do you trust the files in this folder?', '', ' Enter to confirm · Esc to cancel'].join('\n')
    await tick()
    expect(h.alerts).toHaveLength(1)
    expect(h.alerts[0]).toContain('mappa-megbízhatósági')
    expect(h.keys).toEqual([])
  })
})
