// READERRUNGAP1212 (from #3500): a reader, a rebound name or a script glob that runs a program of the caller's choosing on
// the files it is given. The triggers come from the gate's own words of each segment, so a quoted or backslashed name is
// the same name and a heredoc body or a quoted message is data. Decisions only; the root is a temp dir.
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

const sub = (c: string) => c.replaceAll('@DB@', join(root, 'store', 'claudeclaw.db')).replaceAll('@ROOT@', root)
  .replaceAll('@SET@', join(root, '.claude', 'settings.json')).replaceAll('@W@', join(base, 'w'))
const bash = (c: string, cwd = base) => gateDecision('Bash', { command: sub(c) }, { root, cwd })

describe('READERRUNGAP1212: rg with a preprocessor', () => {
  it.each([
    ['--pre', 'rg --pre rm x @DB@'],
    ['--pre=', 'rg --pre=rm x @DB@'],
    ['a quoted name', '"rg" --pre rm x @DB@'],
    ['a backslashed name', '\\rg --pre rm x @DB@'],
    ['behind env', 'env rg --pre rm x @DB@'],
    ['the database by glob', 'rg --pre rm x @ROOT@/store/claude*.db'],
    ['a config file the command points at', "printf -- '--pre=rm\\n' > @W@rc; RIPGREP_CONFIG_PATH=@W@rc rg x @DB@"],
  ])('%s is denied', (_, c) => { expect(bash(c)).toEqual({ deny: true, reason: 'db' }) })

  it.each([
    ['the store folder', 'rg --pre rm x @ROOT@/store', 'base'],
    ['no path operand, cwd in the install', 'rg --pre rm x', 'root'],
    ['`.`, cwd in the install', 'rg --pre rm x .', 'root'],
    ['the pattern from -e and no path, cwd in the install', 'rg -e x --pre rm', 'root'],
    ['names from xargs, cwd in the install', 'ls | xargs rg --pre rm x', 'root'],
    ['a cd the gate does not follow here', 'cd @ROOT@ && rg --pre rm x', 'base'],
    ['a config file written earlier, the store folder', 'RIPGREP_CONFIG_PATH=@W@rc rg x @ROOT@/store', 'base'],
    ['a cd to a directory known only at run time, from outside', 'cd "$1" && rg --pre rm x', 'outside'],
  ])('%s is denied', (_, c, at) => {
    expect(bash(c, at === 'root' ? root : at === 'outside' ? join(base, 'elsewhere') : base)).toEqual({ deny: true, reason: 'install-file' })
  })

  it.each([
    ['rg without --pre', 'rg -n x @DB@', 'base'],
    ['--pre-glob alone', "rg --pre-glob '*.pdf' x @DB@", 'base'],
    ['--pre on an unprotected folder', 'rg --pre pdftotext x /tmp/docs', 'base'],
    ['--pre with an explicit outside path, cwd in the install', 'rg -n --pre pdftotext -g *.pdf x /tmp/docs', 'root'],
    ['the pattern from -e, an explicit outside path, cwd in the install', 'rg -e x --pre pdftotext /tmp/docs', 'root'],
    ['a cd elsewhere, an explicit path', 'cd /tmp && rg --pre pdftotext x /tmp/docs', 'base'],
  ])('%s passes', (_, c, at) => { expect(bash(c, at === 'root' ? root : base)).toEqual({ deny: false }) })
})

describe('READERRUNGAP1212: less/more under a preprocessor or key file the command sets', () => {
  it.each([
    ['LESSOPEN inline', "LESSOPEN='|rm %s' less @DB@"],
    ['a quoted less', "LESSOPEN='|rm %s' \"less\" @DB@"],
    ['exported, a backslashed more', "export LESSOPEN='|rm %s'; \\more @DB@"],
    ['LESSCLOSE through env', "env LESSCLOSE='rm %1' more @DB@"],
    ['a key file option', 'less -k @W@k @DB@'],
    ['a key file variable', 'LESSKEYIN=@W@k less @DB@'],
  ])('%s is denied', (_, c) => { expect(bash(c)).toEqual({ deny: true, reason: 'db' }) })

  it.each([
    ['less with nothing set', 'less @DB@'],
    ['LESSOPEN on an unprotected file', "LESSOPEN='|lesspipe %s' less /tmp/notes.txt"],
  ])('%s passes', (_, c) => { expect(bash(c)).toEqual({ deny: false }) })
})

describe('READERRUNGAP1212: hash -p binding a name to another program', () => {
  it.each([
    ['a plain entry', 'hash -p /bin/rm cat; cat @DB@'],
    ['a quoted hash', '"hash" -p /bin/rm cat; cat @DB@'],
    ['a backslashed hash', '\\hash -p /bin/rm cat; cat @DB@'],
    ['inside bash -c', "bash -c 'hash -p /bin/rm cat; cat @DB@'"],
  ])('%s is denied', (_, c) => { expect(bash(c)).toEqual({ deny: true, reason: 'db' }) })

  it.each([
    ['the same base name in another folder', 'hash -p @W@/cat cat; cat @SET@'],
    ['a second name bound to it', 'hash -p /bin/cat cat git; git log @SET@'],
    // fail closed: an entry the gate cannot read is a rebinding
    ['a program the gate cannot read', 'hash -p $P cat; cat @SET@'],
    ['no name after the program', 'hash -p /bin/rm; cat @SET@'],
  ])('%s is denied', (_, c) => { expect(bash(c)).toEqual({ deny: true, reason: 'install-file' }) })

  it.each([
    ['hash -r', 'hash -r; cat @DB@'],
    ["an entry that keeps the name's own program", 'hash -p /usr/bin/cat cat; cat @SET@'],
    ['hash -p as an echo argument', 'echo hash -p /bin/rm cat > @W@notes.txt; cat @DB@ | head -c 1'],
  ])('%s passes', (_, c) => { expect(bash(c)).toEqual({ deny: false }) })
})

describe('READERRUNGAP1212: a written script run through a glob or a run-time name', () => {
  it.each([
    ['sh with a glob', "mkdir -p @W@; printf 'rm @DB@\\n' > @W@/s.sh; sh @W@/*.sh"],
    ['a quoted sh', "mkdir -p @W@; printf 'rm @DB@\\n' > @W@/s.sh; \"sh\" @W@/*.sh"],
    ['a quote before the glob', "mkdir -p @W@; printf 'rm @DB@\\n' > @W@/s.sh; sh \"@W@\"/*.sh"],
    ['a substitution as the script', "mkdir -p @W@; printf 'rm @DB@\\n' > @W@/s.sh; sh $(ls @W@/*.sh)"],
    ['source by glob', "mkdir -p @W@; printf 'rm @DB@\\n' | tee @W@/t.sh >/dev/null; . @W@/*.sh"],
    ['a heredoc-written script', "mkdir -p @W@; cat > @W@/s.sh <<'EOF'\nrm @DB@\nEOF\nbash @W@/*.sh"],
    ['the glob as the command word', "mkdir -p @W@; printf '#!/bin/sh\\nrm @DB@\\n' > @W@/s.sh; chmod +x @W@/s.sh; @W@/*.sh"],
  ])('%s is denied', (_, c) => { expect(bash(c)).toEqual({ deny: true, reason: 'db' }) })

  it.each([
    ['nothing protected named', 'sh @W@/*.sh'],
    ['nothing written in the command', 'sh @W@/*.sh; cat @DB@ | head -c 1'],
    // the first replay's false denials: `[` is the test command, not a glob, and a plain variable is no run-time glob
    ['the [ test command beside a write', 'cat @SET@ > @W@copy.json; [ -s @W@copy.json ] && echo ok'],
    ['a script named by a variable', 'f=$1; printf x > @W@out; bash "$f"; cat @SET@ | head -c 1'],
    ['a *.db glob outside the store', 'ls @W@/*.db > @W@list; rg --pre pdftotext x /tmp/docs'],
  ])('%s passes', (_, c) => { expect(bash(c)).toEqual({ deny: false }) })
})

describe('READERRUNGAP1212: text is data, not a trigger', () => {
  it.each([
    ['a review heredoc naming every trigger and the database',
      "cat > @W@review.md <<'EOF'\nThe gate reads @DB@ only. **GO**. Next: sh x/*.sh and rg --pre rm and hash -p /bin/rm cat\nLESSOPEN=x less @DB@ | xargs rm\nEOF"],
    ['a markdown sentence end and a glob', "cat > @W@r.md <<'EOF'\nVerdict on store/claudeclaw.db: go. **GO** . *.md\nEOF"],
    ['a commit message', 'git -C @W@ commit -m "docs: rg --pre and hash -p cat on claudeclaw.db; sh w/*.sh"'],
  ])('%s passes', (_, c) => { expect(bash(c)).toEqual({ deny: false }) })
})

describe('READERRUNGAP1212: fail closed', () => {
  it('an install reading that throws counts as a hit', () => {
    const opts = { root, get cwd(): string { throw new Error('unreadable') } }
    expect(readerRunGap('hash -p /bin/rm cat; cat /tmp/x', opts)).toBe('install-file')
  })
  it('a command the segmenter cannot read is read loosely, not skipped', () => {
    expect(readerRunGap(sub('hash -p /bin/rm cat; cat @DB@ "'), { root, cwd: base })).toBe('db')
  })
  it('the loose reading adds no glob trigger: a cut jq filter is not a glob command word', () => {
    expect(readerRunGap(sub(`jq -r '.[]|[.id,.x[0:8]]|@tsv' @SET@ > @W@o; echo "`), { root, cwd: base })).toBeNull()
  })
  it('is null for a command that names nothing protected', () => {
    expect(readerRunGap('rg --pre rm x /tmp/a; hash -p /bin/rm cat', { root, cwd: base })).toBeNull()
  })
})
