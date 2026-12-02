// #2989: the stuck-tool-call watcher respawned an idle main session minutes after a scheduled turn. A capture
// of one case (the reporter's, every 20 s) showed Claude Code's "We recommend compacting earlier" modal over the
// pane from 30 s after the turn until the respawn 4 minutes later. Its footer has no "to"
// ("↑/↓ choose · … · esc not now"), so detectsBlockingMenu did not see a menu and the channel monitor's menu
// pass never sent the Escape that declines it. The fixture is the reporter's capture of that modal, verbatim.
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { detectsBlockingMenu, detectPaneState, stuckToolCallSignature } from '../pane-state.js'

const MODAL = readFileSync(join(__dirname, 'fixtures/pane/compact-advice-modal.txt'), 'utf8')
const RESIDUAL = readFileSync(join(__dirname, 'fixtures/pane/idle-past-tense-residual-2.1.328.txt'), 'utf8')

describe('the "We recommend compacting earlier" modal (#2989)', () => {
  it('the captured modal is a blocking menu, neither idle nor busy', () => {
    expect(detectsBlockingMenu(MODAL)).toBe(true)
    expect(detectPaneState(MODAL)).not.toBe('idle')
    expect(detectPaneState(MODAL)).not.toBe('busy')
  })

  it('with the finished turn\'s residual above it (what the watcher keys on), it is still the menu', () => {
    const pane = '✻ Worked for 31s · done 9:47 PM\n\n' + MODAL
    expect(stuckToolCallSignature(pane)).toEqual({ tag: 'worked', seconds: 31 })
    expect(detectsBlockingMenu(pane)).toBe(true)
  })

  it('each footer half is enough on its own', () => {
    const footer = /^.*esc not now.*$/m
    expect(detectsBlockingMenu(MODAL.replace(footer, '  ↑/↓ choose · enter confirm'))).toBe(true)
    expect(detectsBlockingMenu(MODAL.replace(footer, '  enter confirm · esc not now'))).toBe(true)
    expect(detectsBlockingMenu(MODAL.replace(footer, '  enter confirm'))).toBe(false)
  })

  it('a reply that quotes the footer above a live idle prompt is not a menu', () => {
    const quoted = RESIDUAL.replace(/^✻ Baked for 10s · done 11:59 AM$/m,
      '  The dialog said: ↑/↓ choose · enter confirm · esc not now\n✻ Baked for 10s · done 11:59 AM')
    expect(detectPaneState(quoted)).toBe('idle')
    expect(detectsBlockingMenu(quoted)).toBe(false)
  })

  it('the busy footer stays out: "esc to interrupt" is not a dismiss hint', () => {
    expect(detectsBlockingMenu('  some output\n\n  ✻ Pondering… (12s · ↓ 990 tokens)\n  esc to interrupt')).toBe(false)
  })

  it('every other pane fixture under src reads as it did before the footer change', () => {
    // The verdict each committed .txt pane fixture gave with the old footer regexes, recorded once (measured on
    // develop 7eb4e93b before the change). Only the new modal fixture flips.
    const OLD_TRUE = new Set(EXPECTED_MENUS)
    const root = join(__dirname, '..')
    const files: string[] = []
    const walk = (d: string) => {
      for (const n of readdirSync(d)) {
        const p = join(d, n)
        if (statSync(p).isDirectory()) walk(p)
        else if (n.endsWith('.txt')) files.push(p)
      }
    }
    walk(root)
    expect(files.length).toBeGreaterThan(30)
    const nowTrue = files.filter((f) => detectsBlockingMenu(readFileSync(f, 'utf8'))).map((f) => relative(root, f)).sort()
    expect(nowTrue).toEqual([...OLD_TRUE, '__tests__/fixtures/pane/compact-advice-modal.txt'].sort())
  })
})

const EXPECTED_MENUS: string[] = [
  '__tests__/fixtures/mcp-reconnect-cli-2.1.291/dialog-plugin-failed.txt',
  '__tests__/fixtures/mcp-reconnect-cli-2.1.291/dialog-unknown-arg.txt',
  '__tests__/fixtures/pane/permission-prompt-bash-grep.txt',
  '__tests__/fixtures/pane/permission-prompt-bash-main-2.1.303.txt',
  '__tests__/fixtures/pane/permission-prompt-compound-cd.txt',
  '__tests__/fixtures/pane/permission-prompt-edit-own-config-scrollback.txt',
  '__tests__/fixtures/pane/permission-prompt-edit-own-config.txt',
  '__tests__/fixtures/pane/permission-prompt-upper-half.txt',
]
