import { describe, it, expect } from 'vitest'
import {
  detectsFirstRunGate,
  detectsBlockingMenu,
  externalImportsAcceptKeys,
  externalImportPathsInPane,
  externalImportsApproved,
} from '../pane-state.js'
import { declaredExternalImports, paneRefusesIdentityCommand } from '../web/agent-process.js'

// EXTIMPORT1211. Claude Code asks "Allow external CLAUDE.md file imports?" on
// start when an agent's CLAUDE.md imports a file outside its working dir.
// The strings below are the ones in the shipped 2.1.339 binary (title, body,
// both options); the LAYOUT around them is reconstructed from the other
// first-run panels (cursor glyph on the option row, confirm/cancel footer),
// not captured from a live pane -- so the tests pin behaviour that must hold
// for either option order and either cursor position.

const RULEBOOK = '/srv/share/containers/home-assistant/CLAUDE.md'
const SEP = '─'.repeat(80)

function dialog(opts: { yesFirst: boolean; cursorOnYes: boolean; paths?: string[] }): string {
  const yes = 'Yes, allow external imports'
  const no = 'No, disable external imports'
  const rows = opts.yesFirst ? [yes, no] : [no, yes]
  const cursorRow = opts.cursorOnYes ? yes : no
  return [
    SEP,
    ' Allow external CLAUDE.md file imports?',
    '',
    " This project's CLAUDE.md or .claude/rules imports files outside the current working directory. Never",
    ' allow this for third-party repositories.',
    '',
    ...(opts.paths && opts.paths.length > 0 ? [' External imports:', ...opts.paths.map(p => `   ${p}`), ''] : []),
    ...rows.map((r, i) => (r === cursorRow ? ` ❯ ${i + 1}. ${r}` : `   ${i + 1}. ${r}`)),
    '',
    ' Enter to confirm · Esc to cancel',
  ].join('\n')
}

describe('external CLAUDE.md import dialog: recognised as a first-run gate', () => {
  it('is classified as external-imports', () => {
    expect(detectsFirstRunGate(dialog({ yesFirst: true, cursorOnYes: true }))).toBe('external-imports')
    expect(detectsFirstRunGate(dialog({ yesFirst: false, cursorOnYes: false, paths: [RULEBOOK] }))).toBe('external-imports')
  })

  it('a pane that only quotes the question is not the dialog', () => {
    // No idle footer: with one, detectsFirstRunGate returns null before any
    // gate regex runs, and this would test the footer instead.
    const quoted = ['● Eddie: the dialog said "Allow external CLAUDE.md file imports?" this morning', '', ' and nobody answered it.'].join('\n')
    expect(detectsFirstRunGate(quoted)).toBeNull()
    // Control: the missing accept option is the only thing that kept it out.
    expect(detectsFirstRunGate(`${quoted}\n   Yes, allow external imports`)).toBe('external-imports')
  })

  it('a live prompt under the quoted question is not the dialog either', () => {
    const quoted = ['● Eddie: the dialog said "Allow external CLAUDE.md file imports?" this morning', '', SEP, '❯ ', SEP,
      '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n')
    expect(detectsFirstRunGate(quoted)).toBeNull()
  })

  it('the identity /rename refuses to type into it (its Enter would confirm the highlighted option)', () => {
    // This is the measured failure: the /rename typed into this dialog and
    // its Enter confirmed "No, disable external imports".
    expect(paneRefusesIdentityCommand(dialog({ yesFirst: true, cursorOnYes: false }))).toBe(true)
    expect(paneRefusesIdentityCommand(dialog({ yesFirst: false, cursorOnYes: false }))).toBe(true)
  })

  it('stays a gate even though its footer also looks like a blocking menu (the monitor must not Escape it)', () => {
    const pane = dialog({ yesFirst: true, cursorOnYes: true })
    // The monitor checks detectsFirstRunGate BEFORE the generic menu Escape;
    // the gate classification is what keeps the Escape ("No") away.
    expect(detectsBlockingMenu(pane)).toBe(true)
    expect(detectsFirstRunGate(pane)).toBe('external-imports')
  })
})

describe('externalImportsAcceptKeys: cursor-relative, never the refusal', () => {
  it('cursor already on Yes -> Enter', () => {
    expect(externalImportsAcceptKeys(dialog({ yesFirst: true, cursorOnYes: true }))).toEqual(['Enter'])
  })
  it('cursor on No, Yes below -> Down, Enter', () => {
    expect(externalImportsAcceptKeys(dialog({ yesFirst: false, cursorOnYes: false }))).toEqual(['Down', 'Enter'])
  })
  it('cursor on No, Yes above -> Up, Enter', () => {
    expect(externalImportsAcceptKeys(dialog({ yesFirst: true, cursorOnYes: false }))).toEqual(['Up', 'Enter'])
  })
  it('no cursor -> null (park)', () => {
    expect(externalImportsAcceptKeys(dialog({ yesFirst: true, cursorOnYes: true }).replace('❯', ' '))).toBeNull()
  })
  it('two accept-looking rows -> null (park)', () => {
    const pane = dialog({ yesFirst: true, cursorOnYes: true }).replace('   2. No, disable external imports', '   2. Yes, allow external imports')
    expect(externalImportsAcceptKeys(pane)).toBeNull()
  })
  it('not this dialog -> null', () => {
    expect(externalImportsAcceptKeys(' ❯ 1. Yes, allow external imports')).toBeNull()
  })
})

describe('externalImportsApproved: accept only what the owner approved', () => {
  it('declared import on the approved list -> true', () => {
    expect(externalImportsApproved([RULEBOOK], [RULEBOOK], [])).toBe(true)
    expect(externalImportsApproved([RULEBOOK], [RULEBOOK], [RULEBOOK])).toBe(true)
  })
  it('no approval list (the default) -> false', () => {
    expect(externalImportsApproved([RULEBOOK], [], [])).toBe(false)
  })
  it('nothing declared (the dialog is about a file we cannot see) -> false', () => {
    expect(externalImportsApproved([], [RULEBOOK], [])).toBe(false)
  })
  it('an import added after the approval -> false', () => {
    expect(externalImportsApproved([RULEBOOK, '/etc/other/CLAUDE.md'], [RULEBOOK], [])).toBe(false)
  })
  it('the dialog names an unapproved .md file -> false', () => {
    expect(externalImportsApproved([RULEBOOK], [RULEBOOK], ['/home/x/evil.md'])).toBe(false)
  })
})

describe('helpers', () => {
  it('externalImportPathsInPane picks the listed .md paths only', () => {
    expect(externalImportPathsInPane(dialog({ yesFirst: true, cursorOnYes: true, paths: [RULEBOOK] }))).toEqual([RULEBOOK])
    expect(externalImportPathsInPane(dialog({ yesFirst: true, cursorOnYes: true }))).toEqual([])
  })
  it('declaredExternalImports reads whole-line @/absolute imports', () => {
    const md = ['# Eddie', '', 'The rulebook is', `@${RULEBOOK}`, '', 'mail me @someone', '  @/a/b.md  ', '@relative/c.md'].join('\n')
    expect(declaredExternalImports(md)).toEqual([RULEBOOK, '/a/b.md'])
  })
})
