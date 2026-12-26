import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// EXTIMPORT1211, the wiring half. pane-external-imports-gate.test.ts pins the
// pure decisions; this file pins the one place where they reach a keyboard:
// answerFirstRunGates reads the agent's CLAUDE.md, its approval list and the
// pane, and either sends the accept keys or sends NOTHING and parks -- and the
// channel monitor then tells the owner which question the session is parked on.
//
// Real code, real files in a temp project root; only the tmux spawn is faked
// (harness as in restart-dev-channels-dialog.test.ts). The dialog LAYOUT is a
// reconstruction, not a live capture -- see the header of the sibling file.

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

import { answerFirstRunGates } from '../web/agent-process.js'
import { readAgentApprovedExternalImports } from '../web/agent-config.js'
import { startChannelPluginMonitor } from '../web/channel-monitor.js'

const SESSION = 'agent-eddie'
const AGENT_DIR = join(h.ROOT, 'agents', 'eddie')
const RULEBOOK = '/srv/share/containers/home-assistant/CLAUDE.md'
const OTHER = '/etc/other/CLAUDE.md'

function dialog(opts: { cursorOnYes?: boolean; paths?: string[] } = {}): string {
  const paths = opts.paths ?? []
  return [
    SEP,
    ' Allow external CLAUDE.md file imports?',
    '',
    ...(paths.length > 0 ? [' External imports:', ...paths.map(p => `   ${p}`), ''] : []),
    `${opts.cursorOnYes ? '  ' : ' ❯'} 1. No, disable external imports`,
    `${opts.cursorOnYes ? ' ❯' : '  '} 2. Yes, allow external imports`,
    '',
    ' Enter to confirm · Esc to cancel',
  ].join('\n')
}

function writeAgent(opts: { imports: string[]; config: object }): void {
  mkdirSync(AGENT_DIR, { recursive: true })
  writeFileSync(join(AGENT_DIR, 'CLAUDE.md'), ['# Eddie', '', ...opts.imports.map(p => `@${p}`), ''].join('\n'))
  writeFileSync(join(AGENT_DIR, 'agent-config.json'), JSON.stringify(opts.config))
}

async function answer(session = SESSION): Promise<string> {
  const done = answerFirstRunGates(session)
  await vi.advanceTimersByTimeAsync(30_000)
  return done
}

beforeEach(() => {
  vi.useFakeTimers()
  rmSync(join(h.ROOT, 'agents'), { recursive: true, force: true })
  h.pane = dialog()
  h.keys.length = 0
  h.alerts.length = 0
})
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() })
afterAll(() => { rmSync(h.ROOT, { recursive: true, force: true }) })

describe('answerFirstRunGates on the external-imports dialog: approved agent', () => {
  it('gets the accept keys, in its own session, and the dialog clears', async () => {
    writeAgent({ imports: [RULEBOOK], config: { approvedExternalImports: [RULEBOOK] } })
    expect(await answer()).toBe('cleared')
    expect(h.keys.map(k => k.key)).toEqual(['Down', 'Enter'])
    expect(h.keys.every(k => k.target.includes(SESSION))).toBe(true)
  })

  it('cursor already on Yes and the dialog lists the approved file -> a single Enter', async () => {
    writeAgent({ imports: [RULEBOOK], config: { approvedExternalImports: [RULEBOOK] } })
    h.pane = dialog({ cursorOnYes: true, paths: [RULEBOOK] })
    expect(await answer()).toBe('cleared')
    expect(h.keys.map(k => k.key)).toEqual(['Enter'])
  })
})

describe('answerFirstRunGates on the external-imports dialog: everything else parks with NO send-keys', () => {
  // The cursor is on "Yes" in every case: a wrongly allowed answer would be a
  // plain Enter, so nothing but the approval check stands in the way.
  const parks = async (session = SESSION, paths: string[] = []) => {
    h.pane = dialog({ cursorOnYes: true, paths })
    expect(await answer(session)).toBe('blocked')
    expect(h.keys).toEqual([])
  }

  it('no approval list (the default)', async () => {
    writeAgent({ imports: [RULEBOOK], config: {} })
    await parks()
  })

  it('a session that is not a sub-agent session has no agent name', async () => {
    writeAgent({ imports: [RULEBOOK], config: { approvedExternalImports: [RULEBOOK] } })
    // The stub answers with the dialog for any target naming agent-eddie.
    await parks('x-agent-eddie')
  })

  it('CLAUDE.md declares an extra import the owner did not approve', async () => {
    writeAgent({ imports: [RULEBOOK, OTHER], config: { approvedExternalImports: [RULEBOOK] } })
    await parks()
  })

  it('CLAUDE.md declares no external import (the dialog is about a file we cannot see)', async () => {
    writeAgent({ imports: [], config: { approvedExternalImports: [RULEBOOK] } })
    await parks()
  })

  it('the dialog itself lists a path that is not on the approved list', async () => {
    writeAgent({ imports: [RULEBOOK], config: { approvedExternalImports: [RULEBOOK] } })
    await parks(SESSION, [RULEBOOK, OTHER])
  })
})

describe('readAgentApprovedExternalImports', () => {
  it('keeps absolute, whitespace-free paths only', () => {
    writeAgent({ imports: [], config: { approvedExternalImports: [` ${RULEBOOK} `, 'docs/a.md', '~/b.md', '/with space/c.md', ''] } })
    expect(readAgentApprovedExternalImports('eddie')).toEqual([RULEBOOK])
  })

  it('a non-string entry is ignored, a non-array value is no approval', () => {
    writeAgent({ imports: [], config: { approvedExternalImports: [42, null, RULEBOOK] } })
    expect(readAgentApprovedExternalImports('eddie')).toEqual([RULEBOOK])
    writeAgent({ imports: [], config: { approvedExternalImports: RULEBOOK } })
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
    writeAgent({ imports: [RULEBOOK], config: { worksourceChannel: true } })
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
    writeAgent({ imports: [], config: { worksourceChannel: true } })
    h.pane = [SEP, ' Do you trust the files in this folder?', '', ' Enter to confirm · Esc to cancel'].join('\n')
    await tick()
    expect(h.alerts).toHaveLength(1)
    expect(h.alerts[0]).toContain('mappa-megbízhatósági')
    expect(h.keys).toEqual([])
  })
})
