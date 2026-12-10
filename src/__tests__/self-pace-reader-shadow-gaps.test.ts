// GATESHADOW1130 follow-up (cards 13ae0dc9, ff5667a3): more ways a command can turn a reader name (`cat`, `grep`) into another
// command before the "read" of a protected file runs. Each row is `<shadow>\ncat /tmp/x <protected file>`: a copy, not a read.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/self-pace-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let root: string
let allowlist: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'shadowgap-')))
  mkdirSync(join(root, 'store'))
  allowlist = join(root, 'store', 'egress-allowlist.json')
  writeFileSync(allowlist, JSON.stringify({ domains: ['a.example'] }))
})
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

const bash = (command: string) => gateDecision('Bash', { command }, { allowlistPath: allowlist, cwd: root })
const P = 'store/egress-allowlist.json'
const TAIL = `\ncat /tmp/x ${P}`

describe('a reader name the command can turn into another command is no read (shadow gaps)', () => {
  it.each([
    ['hash -p', `hash -p /bin/cp cat${TAIL}`],
    ['empty expansion braces', `\${X}alias cat=cp${TAIL}`],
    ['empty expansion bare', `$X alias cat=cp${TAIL}`],
    ['empty expansion quoted', `"$X"alias cat=cp${TAIL}`],
    ['empty command substitution', `$(true)alias cat=cp${TAIL}`],
    ['brace word', `{alias,} cat=cp${TAIL}`],
    ['brace word inside', `a{l,}ias cat=cp${TAIL}`],
    ['time -p', `time -p alias cat=cp${TAIL}`],
    ['time -p hash', `time -p hash -p /bin/cp cat${TAIL}`],
    ['zsh dash precommand', `- alias cat=cp${TAIL}`],
    ['mapfile -C', `mapfile -C 'ali''as cat=cp' -c 1 a <<< x${TAIL}`],
    ['readarray -C', `readarray -C 'ali''as cat=cp' -c 1 a <<< x${TAIL}`],
    ['dot with a plain name', `. x.sh${TAIL}`],
    ['dot with a relative dir path', `. d/x.sh${TAIL}`],
    ['dot after --', `. -- ./x.sh${TAIL}`],
    ['source plain name', `source x.sh${TAIL}`],
  ])('%s is denied', (_n, c) => {
    expect(bash(c), c).toEqual({ deny: true, reason: 'egress-allowlist' })
  })

  it('controls: plain reads stay allowed', () => {
    for (const c of [`cat ${P}`, `time cat ${P}`, `{ cat ${P}; }`, `jq '{a,b}' ${P}`, `grep -n "$X" ${P}`, `cat "\${F}" ${P}`, `grep -n alias ${P}`, `grep -n hash ${P}`, `jq 'select(. == "x")' ${P}`,
      `echo $X; cat ${P}`, `cat /tmp/x ${P}`]) {
      expect(bash(c), c).toEqual({ deny: false })
    }
  })
})
