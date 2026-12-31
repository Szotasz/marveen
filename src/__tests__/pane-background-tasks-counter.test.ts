// BGTASKSCOUNT1229 (kanban 644649c0): background work the context guard did not
// see, so an idle flush or a restart could kill it.
//
// The four fixtures are real `tmux capture-pane -p` captures at 80 columns with
// the reply text, the agent name, the cost and the workflow names replaced; the
// box, the footer and the rows under it are the captured bytes:
//   - one shell + one sub-agent: `· 2 background tasks`, `● main`, a `◯` row;
//   - the sub-agent alone: no counter on the footer, the same block;
//   - a dynamic workflow among other work: `· 3 background tasks`, a `◯` row
//     with a progress bar and NO `main` header;
//   - the workflow alone: the bare footer, the same headerless row.
// The last two read { shells: 0, monitors: 0, agents: 0 } before the change.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { detectBackgroundAgents, detectBackgroundWork, detectPaneState, hasBackgroundWork } from '../pane-state.js'

const load = (n: string) => readFileSync(join(__dirname, `fixtures/pane/background-${n}.txt`), 'utf8')
const MIXED_WITH_AGENT = load('mixed-counter-agent-row-2.1.358')
const AGENT_ALONE = load('agent-row-no-counter-2.1.358')
const MIXED_WITH_WORKFLOW = load('mixed-counter-workflow-row-20261201')
const WORKFLOW_ALONE = load('workflow-row-bare-footer-20261204')

const NO_WORK = { shells: 0, monitors: 0, agents: 0 }
const AGENT_ROW = '  ◯ general-purpose  Running sleep 100 command            31s · ↓ 66.4k tokens'
const WORKFLOW_ROW = '  ◯ second-read-and-measure  ▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▱▱▱▱  33m16s · ↓ 1.2m tokens'
const PLAIN_FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
const MIXED_FOOTER = '  ⏵⏵ bypass permissions on · 2 background tasks · ↓ to manage'
const RULE = '─'.repeat(80)

/** A pane: text above the box, what is typed in it, and what stands under it. */
const pane = (above: string[], draft: string[], under: string[]) =>
  [...above, '', RULE, `❯ ${draft[0] ?? ''}`, ...draft.slice(1), RULE, ...under].join('\n')

describe('background work on real captures (BGTASKSCOUNT1229)', () => {
  it('all four panes are idle, which is why the guard needs the second signal', () => {
    for (const p of [MIXED_WITH_AGENT, AGENT_ALONE, MIXED_WITH_WORKFLOW, WORKFLOW_ALONE]) {
      expect(detectPaneState(p)).toBe('idle')
    }
  })

  it('a dynamic workflow counts, with the shared counter and with the bare footer', () => {
    expect(detectBackgroundWork(MIXED_WITH_WORKFLOW)).toEqual({ shells: 0, monitors: 0, agents: 1, tasks: 3 })
    expect(detectBackgroundWork(WORKFLOW_ALONE)).toEqual({ shells: 0, monitors: 0, agents: 1 })
    expect(hasBackgroundWork(MIXED_WITH_WORKFLOW)).toBe(true)
    expect(hasBackgroundWork(WORKFLOW_ALONE)).toBe(true)
  })

  it('a shell and a sub-agent share one counter; the sub-agent alone draws none', () => {
    expect(detectBackgroundWork(MIXED_WITH_AGENT)).toEqual({ shells: 0, monitors: 0, agents: 1, tasks: 2 })
    expect(detectBackgroundWork(AGENT_ALONE)).toEqual({ shells: 0, monitors: 0, agents: 1 })
    expect(hasBackgroundWork(MIXED_WITH_AGENT)).toBe(true)
    expect(hasBackgroundWork(AGENT_ALONE)).toBe(true)
  })
})

describe('the shared counter', () => {
  it('is work on its own, without any row under the footer', () => {
    const p = pane([], [], [MIXED_FOOTER])
    expect(detectBackgroundWork(p)).toEqual({ ...NO_WORK, tasks: 2 })
    expect(hasBackgroundWork(p)).toBe(true)
    expect(detectBackgroundWork(p.replace('2 background tasks', '12 background tasks'))?.tasks).toBe(12)
    expect(detectBackgroundWork(p.replace('2 background tasks', '1 background task'))?.tasks).toBe(1)
  })

  it('is absent, not 0, when the footer draws none', () => {
    expect(Object.keys(detectBackgroundWork(pane([], [], [PLAIN_FOOTER]))!)).toEqual(['shells', 'monitors', 'agents'])
  })

  it('is read on the clipped footer too', () => {
    const clipped = MIXED_FOOTER.replace('manage', 'm…')
    expect(detectBackgroundWork(pane([], [], [clipped]))?.tasks).toBe(2)
    expect(detectBackgroundWork(pane([], [], [clipped, '', '  ● main', AGENT_ROW]))).toEqual({ ...NO_WORK, agents: 1, tasks: 2 })
  })
})

describe('the rows under the footer', () => {
  it('only a row with a live clock counts, header or not', () => {
    const waiting = '  ◯ general-purpose  Reviewing the first result fi… waiting'
    for (const header of [[], ['  ● main'], ['  ⏺ main']]) {
      expect(detectBackgroundWork(pane([], [], [PLAIN_FOOTER, '', ...header, waiting])), header.join()).toEqual(NO_WORK)
      expect(detectBackgroundWork(pane([], [], [PLAIN_FOOTER, '', ...header, waiting, AGENT_ROW, WORKFLOW_ROW])), header.join())
        .toEqual({ ...NO_WORK, agents: 2 })
    }
  })

  it('a row of an unknown shape is not counted, and does not hide a running one', () => {
    const unknown = '  ✔ general-purpose  Done task 3m 2s · ↓ 1.0k tokens'
    expect(detectBackgroundWork(pane([], [], [PLAIN_FOOTER, '', '  ● main', unknown]))).toEqual(NO_WORK)
    const both = pane([], [], [PLAIN_FOOTER, '', '  ● main', AGENT_ROW, unknown])
    expect(detectBackgroundWork(both)).toEqual({ ...NO_WORK, agents: 1 })
    expect(detectBackgroundAgents(both)).toBeNull() // the dashboard's count stays strict
  })
})

describe('a block so long that the input box is off the screen (no rule visible)', () => {
  const ROWS = Array.from({ length: 30 }, () => AGENT_ROW)
  const BUSY_FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt'

  it.each([['plain', PLAIN_FOOTER, {}], ['shared counter', MIXED_FOOTER, { tasks: 2 }]])('still counts under the %s footer', (_n, footer, extra) => {
    for (const header of ['  ● main', '  ⏺ main']) {
      const p = [footer, '', header, ...ROWS, ''].join('\n')
      expect(detectBackgroundWork(p)).toEqual({ ...NO_WORK, agents: 30, ...extra })
      expect(hasBackgroundWork(p)).toBe(true)
      expect(detectBackgroundAgents(p)).toEqual({ total: 30, running: 30, queued: 0 })
      expect(detectPaneState(p)).toBe('idle')
    }
  })

  it('a running main turn above it still reads busy', () => {
    expect(detectPaneState([BUSY_FOOTER, '', '  ● main', ...ROWS].join('\n'))).toBe('busy')
  })

  it('any other line under the header, and it is not taken for the live block', () => {
    for (const tail of [['  Do you want to proceed?', '  ❯ 1. Yes', '    2. No', '', '  Esc to cancel'], ['  a sentence after the quote']]) {
      const p = [PLAIN_FOOTER, '', '  ● main', ...ROWS, '', ...tail].join('\n')
      expect(detectBackgroundWork(p)).toBeNull()
      expect(detectBackgroundAgents(p)).toBeNull()
      expect(detectPaneState(p)).not.toBe('idle')
    }
  })

  it('workflow rows without a header: nothing is counted, and the pane does not read idle', () => {
    const p = [PLAIN_FOOTER, ...Array.from({ length: 30 }, () => WORKFLOW_ROW)].join('\n')
    expect(detectBackgroundWork(p)).toBeNull()
    expect(detectPaneState(p)).not.toBe('idle')
  })
})

describe('the same words in the conversation are not background work', () => {
  // The quoted lines are byte for byte the live ones, footer included.
  const QUOTED = ['● The other pane read:', MIXED_FOOTER, '', '  ● main', AGENT_ROW, WORKFLOW_ROW, '  · 3 background tasks']

  it('quoted in the reply text above the box', () => {
    const p = pane(QUOTED, [], [PLAIN_FOOTER])
    expect(detectPaneState(p)).toBe('idle')
    expect(detectBackgroundWork(p)).toEqual(NO_WORK)
    expect(hasBackgroundWork(p)).toBe(false)
  })

  it('typed or pasted into the input box', () => {
    const p = pane([], ['why does it say · 2 background tasks here?', ...QUOTED.slice(1)], [PLAIN_FOOTER])
    expect(detectBackgroundWork(p)).toEqual(NO_WORK)
    expect(hasBackgroundWork(p)).toBe(false)
  })

  it('on a custom status line between the box and the footer', () => {
    const p = pane([], [], ['  AgentOne │ last run · 3 background tasks · ↓ to manage', AGENT_ROW, PLAIN_FOOTER])
    expect(detectBackgroundWork(p)).toEqual(NO_WORK)
    expect(hasBackgroundWork(p)).toBe(false)
  })

  it('and quoting them does not hide the real ones', () => {
    expect(detectBackgroundWork(QUOTED.join('\n') + '\n' + WORKFLOW_ALONE)).toEqual({ ...NO_WORK, agents: 1 })
    expect(detectBackgroundWork(QUOTED.join('\n') + '\n' + MIXED_WITH_AGENT)).toEqual({ ...NO_WORK, agents: 1, tasks: 2 })
  })

  // A quoted block used to be cut as the live one, and the pane was then read
  // from the text above the quote, whose last line is the quoted idle footer.
  it('a quoted block does not decide the pane state either', () => {
    const busy = [...QUOTED, '', '✽ Mulling… (1m 52s · ↓ 7.9k tokens)', '', RULE, '❯ ', RULE, '  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt']
    expect(detectPaneState(busy.join('\n'))).toBe('busy')
    expect(detectPaneState(pane(QUOTED, ['a parked message'], [PLAIN_FOOTER]))).toBe('typing')
    expect(detectBackgroundAgents(pane(QUOTED.slice(0, 5), [], [PLAIN_FOOTER]))).toBeNull()
  })

  it('above an open dialog, with or without a rule on screen', () => {
    const dialogs = ['permission-prompt-bash-main-2.1.303', 'permission-prompt-edit-own-config', 'compact-advice-modal']
    for (const name of dialogs) {
      const dialog = readFileSync(join(__dirname, `fixtures/pane/${name}.txt`), 'utf8')
      const quotedAbove = QUOTED.join('\n') + '\n\n' + dialog
      expect(detectPaneState(quotedAbove), name).toBe(detectPaneState(dialog))
      expect(detectPaneState(quotedAbove), name).not.toBe('idle')
      expect(detectBackgroundWork(quotedAbove), name).toBeNull()
    }
  })
})
