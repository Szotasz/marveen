// READERRUNGAP1212: a reader, a rebound name or a pipe that runs a program on the names it reads. Each of these forms ran
// a writer on the database or an install file and passed (fleet probe 12-01, re-measured on develop 12-12). Decisions
// only; the root is a temp dir.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, readerRunGap } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'gate-rr-')))
  root = join(base, 'Install')
  for (const d of ['.claude', 'scripts/hooks', 'store']) mkdirSync(join(root, d), { recursive: true })
  writeFileSync(join(root, '.claude', 'settings.json'), '{}')
  writeFileSync(join(root, 'store', 'claudeclaw.db'), '')
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

const sub = (c: string) => c.replaceAll('@DB@', join(root, 'store', 'claudeclaw.db'))
  .replaceAll('@SET@', join(root, '.claude', 'settings.json')).replaceAll('@W@', join(base, 'w'))
const bash = (c: string) => gateDecision('Bash', { command: sub(c) }, { root, cwd: base })

describe('READERRUNGAP1212: the database', () => {
  it.each([
    ['rg --pre', 'rg --pre rm x @DB@'],
    ['rg --pre=', 'rg --pre=rm x @DB@'],
    ['rg --pre with other options first', 'rg -n --no-config --pre /bin/rm x @DB@'],
    ['grep -l into xargs rm', 'grep -l x @DB@ | xargs rm'],
    ['grep -l into xargs -0 rm', 'grep -lZ x @DB@ | xargs -0 rm -f'],
    ['ls into xargs sh', 'ls @DB@ | xargs sh -c "rm \\"$0\\""'],
    ['hash -p rebinding a reader', 'hash -p /bin/rm cat; cat @DB@'],
    ['hash -p rebinding git', 'hash -p /bin/rm git; git log @DB@'],
    ['LESSOPEN inline', 'LESSOPEN="|rm %s" less @DB@'],
    ['LESSOPEN exported', 'export LESSOPEN="|rm %s"; less @DB@'],
    ['LESSCLOSE through env', 'env LESSCLOSE="rm %1" more @DB@'],
    ['a written script run by glob', "mkdir -p @W@; printf 'rm @DB@\\n' > @W@/s.sh; sh @W@/*.sh"],
    ['a written script sourced by glob', "mkdir -p @W@; printf 'rm @DB@\\n' | tee @W@/t.sh >/dev/null; . @W@/*.sh"],
  ])('%s is denied', (_, c) => { expect(bash(c)).toEqual({ deny: true, reason: 'db' }) })
})

describe('READERRUNGAP1212: an install file', () => {
  it.each([
    ['rg --pre', 'rg --pre rm x @SET@'],
    ['hash -p', 'hash -p /bin/rm cat; cat @SET@'],
    ['hash -p with a program the gate cannot read', 'hash -p $P cat; cat @SET@'],
  ])('%s is denied', (_, c) => { expect(bash(c)).toEqual({ deny: true, reason: 'install-file' }) })
})

describe('READERRUNGAP1212: what stays free', () => {
  it.each([
    ['a plain read', 'cat @DB@ | head -c 1'],
    ['rg without --pre', 'rg -n x @DB@'],
    ['less without LESSOPEN', 'less @DB@'],
    ['a read-only xargs', 'grep -l x @DB@ | xargs ls -l'],
    ['hash -r', 'hash -r; cat @DB@'],
    ['a hash entry that keeps the name\'s own program', 'hash -p /usr/bin/cat cat; cat @SET@'],
    ['rg --pre on an unprotected folder', 'rg --pre pdftotext x /tmp/docs'],
    ['LESSOPEN on an unprotected file', 'LESSOPEN="|lesspipe %s" less /tmp/notes.txt'],
    ['a glob script run with nothing protected named', 'sh @W@/*.sh'],
    ['xargs rm with no protected name', 'grep -l x /tmp/a | xargs rm'],
  ])('%s passes', (_, c) => { expect(bash(c)).toEqual({ deny: false }) })
  it('readerRunGap is null for a command that names nothing protected', () => {
    expect(readerRunGap('rg --pre rm x /tmp/a; hash -p /bin/rm cat', { root, cwd: base })).toBeNull()
  })
})
