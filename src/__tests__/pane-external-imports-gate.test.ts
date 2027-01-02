import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'
import {
  detectsFirstRunGate,
  detectsBlockingMenu,
  externalImportsAcceptKeys,
  externalImportRowsInPane,
  externalImportsApproved,
} from '../pane-state.js'
import { paneRefusesIdentityCommand } from '../web/agent-process.js'

// EXTIMPORT1211. Claude Code asks "Allow external CLAUDE.md file imports?" on
// start when an agent's CLAUDE.md imports a file outside its working dir.
// The fixtures are real captures (see fixtures/external-imports/README.md).
// dialog() varies what one capture cannot: the option order and the cursor.

const RULEBOOK = '/srv/share/containers/home-assistant/CLAUDE.md'
const SEP = '─'.repeat(80)
const EXT = '/var/tmp/extimp-3472/ext'
const fixture = (name: string) => readFileSync(new URL(`./fixtures/external-imports/${name}-80x24.txt`, import.meta.url), 'utf-8')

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

describe('real captures of the dialog (2.1.354)', () => {
  it.each(['single', 'relative-inline-home', 'nested', 'shortened-path', 'more-than-six'])('%s: a gate, with the refusal highlighted', name => {
    const pane = fixture(name)
    expect(detectsFirstRunGate(pane)).toBe('external-imports')
    expect(paneRefusesIdentityCommand(pane)).toBe(true)
    expect(externalImportsAcceptKeys(pane)).toEqual(['Down', 'Enter'])
  })

  it('the list is read row by row, whatever form the import was written in', () => {
    expect(externalImportRowsInPane(fixture('single'))).toEqual([`${EXT}/CLAUDE.md`])
    expect(externalImportRowsInPane(fixture('relative-inline-home'))).toEqual([
      `${EXT}/CLAUDE.md`, `${EXT}/m1.md`, `${EXT}/m2.md`, '/var/tmp/extimp-3472/home-forms/r.md'])
    expect(externalImportRowsInPane(fixture('nested'))).toEqual([`${EXT}/outer.md`, `${EXT}/n/nested.txt`])
  })
})

describe('the decision comes from the list in the dialog', () => {
  const decide = (pane: string, approved: string[]) => externalImportsApproved(externalImportRowsInPane(pane), approved)

  it('every row is exactly an approved path -> true', () => {
    expect(decide(fixture('single'), [`${EXT}/CLAUDE.md`])).toBe(true)
    expect(decide(fixture('nested'), [`${EXT}/outer.md`, `${EXT}/n/nested.txt`])).toBe(true)
  })

  it('no approval list (the default) -> false', () => {
    expect(decide(fixture('single'), [])).toBe(false)
  })

  it('a relative, inline or ~/ import next to the approved one -> false', () => {
    expect(decide(fixture('relative-inline-home'), [`${EXT}/CLAUDE.md`])).toBe(false)
  })

  it('an import inside the approved file -> false, also when it is not a .md file', () => {
    expect(decide(fixture('nested'), [`${EXT}/outer.md`])).toBe(false)
  })

  it('no list -> false', () => {
    const pane = fixture('single').replace(/  External imports:\n.*\n\n/, '')
    expect(pane).not.toContain('External imports:')
    expect(detectsFirstRunGate(pane)).toBe('external-imports')
    expect(externalImportRowsInPane(pane)).toBeNull()
    expect(decide(pane, [`${EXT}/CLAUDE.md`])).toBe(false)
  })

  it('an empty list -> false', () => {
    const pane = fixture('single').replace(/    \/var.*\n/, '')
    expect(pane).toContain('External imports:')
    expect(externalImportRowsInPane(pane)).toBeNull()
    expect(decide(pane, [`${EXT}/CLAUDE.md`])).toBe(false)
    expect(externalImportsApproved([], [`${EXT}/CLAUDE.md`])).toBe(false)
  })

  it('a wrapped row -> false, even when its first part is an approved path', () => {
    const pane = fixture('single').replace(`${EXT}/CLAUDE.md`, `${EXT}/CLAUDE.md\n    -other/evil.md`)
    expect(externalImportRowsInPane(pane)).toEqual([`${EXT}/CLAUDE.md`, '-other/evil.md'])
    expect(decide(pane, [`${EXT}/CLAUDE.md`, `${EXT}/CLAUDE.md-other/evil.md`])).toBe(false)
  })

  it('a row the dialog shortened to fit the pane -> false, though the full path is approved', () => {
    const full = `${EXT}/a-rather-long-directory-name-for-a-rulebook/another-quite-long-directory-name/CLAUDE.md`
    expect(externalImportRowsInPane(fixture('shortened-path'))?.[0]).toContain('…')
    expect(decide(fixture('shortened-path'), [full])).toBe(false)
  })

  it('a shortened row -> false, also when that very row is on the approved list', () => {
    const rows = externalImportRowsInPane(fixture('shortened-path'))
    expect(rows).toHaveLength(1)
    expect(externalImportsApproved(rows, rows!)).toBe(false)
  })

  it('files the dialog does not show ("+8 imports not shown") -> false, though all fourteen are approved', () => {
    const all = Array.from({ length: 14 }, (_, i) => `${EXT}/m${i + 1}.md`)
    expect(externalImportRowsInPane(fixture('more-than-six'))?.slice(0, 6)).toEqual(all.slice(0, 6))
    expect(decide(fixture('more-than-six'), all)).toBe(false)
  })

  it('a list with no blank line under it, or two lists -> false', () => {
    const open = fixture('single').replace(`${EXT}/CLAUDE.md\n\n`, `${EXT}/CLAUDE.md\n`)
    // The next paragraph then counts as rows, which are not approved paths.
    expect(decide(open, [`${EXT}/CLAUDE.md`])).toBe(false)
    const two = fixture('single').replace('  Important:', `  External imports:\n    ${EXT}/m1.md\n\n  Important:`)
    expect(externalImportRowsInPane(two)).toBeNull()
  })

  it('an older dialog in the scrollback does not lend its list to the live one', () => {
    const live = fixture('nested')
    expect(externalImportRowsInPane(`${fixture('single')}\n${live}`)).toEqual(externalImportRowsInPane(live))
  })

  it('nor its cursor: the keys come from the same dialog as the list', () => {
    // Quoted above with "Yes" highlighted, live below with "No" highlighted. Taking
    // the first cursor would send a bare Enter, which confirms the live "No".
    const quoted = fixture('single')
      .replace('  ❯ No, disable', '    No, disable')
      .replace('    Yes, allow external imports', '  ❯ Yes, allow external imports')
    expect(externalImportsAcceptKeys(quoted)).toEqual(['Enter'])
    expect(externalImportsAcceptKeys(`${quoted}\n${fixture('nested')}`)).toEqual(['Down', 'Enter'])
  })
})
