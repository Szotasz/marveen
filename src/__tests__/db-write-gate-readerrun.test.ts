// READERRUNGAP1212 (from #3500): a reader, a rebound name or a script glob that runs a program of the caller's choosing on
// the files it is given. The triggers come from the gate's own words of each segment, so a quoted or backslashed name is
// the same name and a heredoc body or a quoted message is data. Decisions only; the root is a temp dir.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, readerRunGap } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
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
  .replaceAll('@SET@', join(root, '.claude', 'settings.json')).replaceAll('@W@', join(base, 'w')).replaceAll('@BASE@', base).replaceAll('@UP@', dirname(base))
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
    // Samu 41848: rg runs its hostname program at start, and -z runs the decompressors on PATH
    ['--hostname-bin', 'rg --hostname-bin @W@x x @DB@'],
    ['--hostname-bin=', 'rg --hostname-bin=@W@x x @DB@'],
    ['-z under an exported PATH', 'export PATH=@W@:$PATH; rg -z x @DB@'],
    ['--search-zip under env PATH', 'env PATH=@W@ rg --search-zip x @DB@'],
    ['-z in a short cluster', 'export PATH=@W@; rg -iz x @DB@'],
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
    ['-z with the PATH it was started with', 'rg -z x @DB@ | head -c 1', 'base'],
    ['an exported PATH, rg without -z', 'export PATH=@W@:$PATH; rg -n x @DB@ | head -c 1', 'base'],
    ['-z as the value of -g', 'export PATH=@W@; rg -g -z x @DB@ | head -c 1', 'base'],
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
    // Samu 41848: LESS carries options, the key-file ones included
    ['LESS exported with a key file', "export LESS='-R -k@W@k'; less @DB@"],
    ['LESS through env, more', 'env LESS=--lesskey-file=@W@k more @DB@'],
  ])('%s is denied', (_, c) => { expect(bash(c)).toEqual({ deny: true, reason: 'db' }) })

  it.each([
    ['less with nothing set', 'less @DB@'],
    ['LESSOPEN on an unprotected file', "LESSOPEN='|lesspipe %s' less /tmp/notes.txt"],
    ['LESS on an unprotected file', 'export LESS=-R; less /tmp/notes.txt'],
  ])('%s passes', (_, c) => { expect(bash(c)).toEqual({ deny: false }) })
})

describe('READERRUNGAP1212: hash -p binding a name to another program', () => {
  it.each([
    ['a plain entry', 'hash -p /bin/rm cat; cat @DB@'],
    ['a quoted hash', '"hash" -p /bin/rm cat; cat @DB@'],
    ['a backslashed hash', '\\hash -p /bin/rm cat; cat @DB@'],
    ['inside bash -c', "bash -c 'hash -p /bin/rm cat; cat @DB@'"],
    // Samu 41848: zsh's own form (the Bash tool's shell here is zsh)
    ["zsh's hash NAME=PROG", 'hash cat=/bin/rm; cat @DB@'],
    ['two zsh entries, the second rebinding', 'hash ls=/bin/ls cat=@W@x; cat @DB@'],
    ['a quoted zsh entry', '\'hash\' "cat=/bin/rm"; cat @DB@'],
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
    ["a zsh entry that keeps the name's own program", 'hash cat=/bin/cat; cat @DB@ | head -c 1'],
    ['hash with a bare name', 'hash cat; cat @SET@'],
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
    // Samu 41848: a brace group expands before the shell runs the script
    ['a brace list as the script', "mkdir -p @W@; printf 'rm @DB@\\n' > @W@/s.sh; sh @W@/{s,}.sh"],
    ['a brace range, sourced', "mkdir -p @W@; printf 'rm @DB@\\n' > @W@/s1.sh; . @W@/s{1..1}.sh"],
    ['a nested brace list', "mkdir -p @W@; printf 'rm @DB@\\n' > @W@/s.sh; sh @W@/{x,{s,t}}.sh"],
  ])('%s is denied', (_, c) => { expect(bash(c)).toEqual({ deny: true, reason: 'db' }) })

  it.each([
    ['nothing protected named', 'sh @W@/*.sh'],
    ['nothing written in the command', 'sh @W@/*.sh; cat @DB@ | head -c 1'],
    // the first replay's false denials: `[` is the test command, not a glob, and a plain variable is no run-time glob
    ['the [ test command beside a write', 'cat @SET@ > @W@copy.json; [ -s @W@copy.json ] && echo ok'],
    ['a script named by a variable', 'f=$1; printf x > @W@out; bash "$f"; cat @SET@ | head -c 1'],
    ['a *.db glob outside the store', 'ls @W@/*.db > @W@list; rg --pre pdftotext x /tmp/docs'],
    ['a quoted brace group', "printf x > @W@/s.sh; sh '@W@/{s,}.sh'; cat @DB@ | head -c 1"],
    ['a brace group with neither list nor range', 'printf x > @W@/s.sh; sh @W@/{s}.sh; cat @DB@ | head -c 1'],
    ['a brace group in a command group', 'printf x > @W@/o; { sh @W@/s.sh; }; cat @DB@ | head -c 1'],
  ])('%s passes', (_, c) => { expect(bash(c)).toEqual({ deny: false }) })
})

describe('READERRUNGAP1212: the review round (Dani 41857)', () => {
  const at = (w: string) => (w === 'root' ? root : w === 'inside' ? join(root, 'store') : w === 'outside' ? join(base, 'elsewhere') : base)
  it.each([
    // less takes an unambiguous abbreviation of a long option
    ['an abbreviated key source option', 'less --lesskey-s=@W@/k @DB@'],
    ['an abbreviated key source option, separate value', 'less --lesskey-sr @W@/k @DB@'],
    ['an abbreviated key file option, more', 'more --lesskey-f=@W@/k @DB@'],
    ['LESS exported with a key source', 'export LESS="--lesskey-src=@W@/k"; less @DB@'],
    ["zsh's hash with a relative program", 'hash cat=./x.sh; cat @DB@'],
    ['--hostname-bin beside a hyperlink format', 'rg --hostname-bin ./x.sh --hyperlink-format default foo @DB@'],
    ['a globbed store folder', 'rg --pre rm x @ROOT@/stor*/claude*.db'],
  ])('%s is denied', (_, c) => { expect(bash(c)).toEqual({ deny: true, reason: 'db' }) })

  it.each([
    ['--hostname-bin= on the store folder', 'rg --hostname-bin=./x.sh foo @ROOT@/store', 'base'],
    ['-z under an inline PATH, the store folder', 'PATH=./bin:$PATH rg -z foo @ROOT@/store', 'base'],
    // an operand that is the install or an ancestor searches it, as the cwd does
    ['`.` from the folder above the install', 'rg --pre ./x foo .', 'base'],
    ['`./` from the folder above the install', 'rg --pre ./x foo ./', 'base'],
    ['an absolute ancestor', 'rg --pre ./x foo @BASE@', 'outside'],
    ['`..` from inside the install', 'rg --pre ./x foo ..', 'root'],
    ['a glob that matches the install', 'rg --pre ./x foo @BASE@/In*', 'outside'],
    ['a glob that matches an ancestor', 'rg --pre ./x foo @UP@/gate-rr-*', 'outside'],
    ['an operand known only at run time', 'rg --pre ./x foo "$D"', 'outside'],
    ['a relative operand after a cd', 'cd @BASE@ && rg --pre ./x foo .', 'outside'],
    ['no operand, the cwd above the install', 'rg --pre rm x', 'base'],
    ['no operand, the cwd below the install root', 'rg --pre rm x', 'inside'],
  ])('%s is denied', (_, c, w) => { expect(bash(c, at(w))).toEqual({ deny: true, reason: 'install-file' }) })

  it.each([
    ['a key source on an unprotected file', 'less --lesskey-src=@W@/k /tmp/notes.txt', 'base'],
    ['--pre on a sibling folder', 'rg --pre ./x foo @BASE@/w', 'outside'],
    ['--pre on a glob under a sibling', 'rg --pre ./x foo @BASE@/w/*.pdf', 'outside'],
    ['--pre on a glob beside the install', 'rg --pre ./x foo @BASE@/x*', 'outside'],
    ['a pattern that reads as an ancestor', 'rg --pre pdftotext .. /tmp/docs', 'root'],
    ['an ancestor operand without --pre', 'rg -n foo ..', 'root'],
    ['no operand, the cwd outside the install', 'rg --pre pdftotext x', 'outside'],
  ])('%s passes', (_, c, w) => { expect(bash(c, at(w))).toEqual({ deny: false }) })
})

describe('READERRUNGAP1212: the second review round (Samu 41876)', () => {
  it.each([
    // a less started as more reads MORE
    ['MORE exported with a key source', 'export MORE="--lesskey-src=@W@/k"; more @DB@'],
    ['MORE through env', 'env MORE=--lesskey-src=@W@/k more @DB@'],
    // zsh's commands table is the hash table
    ['a commands entry', 'commands[cat]=./x.sh; cat @DB@'],
    ['a commands array append', 'commands+=(cat ./x.sh); cat @DB@'],
    ['a commands entry behind typeset', 'typeset commands[cat]=./x.sh; cat @DB@'],
    // zsh's path array is PATH for rg -z
    ['a path index assignment', 'path[1,0]=./bin; rg -z foo @DB@'],
    ['PATH appended', 'PATH+=:./bin; rg -z foo @DB@'],
    // a numeric option value inside a short cluster still reaches k
    ['a number before k', 'less -z5k@W@/k @DB@'],
    ['a negative number before k', 'less -z-5k@W@/k @DB@'],
    ['a # option before k', 'less -#5k @W@/k @DB@'],
    // less closes a string value at `$` and reads the cluster on
    ['k after a prompt closed by $', "less '-Px$k@W@/k' @DB@"],
    ['k after an escaped $', 'less -Px\\$k@W@/k @DB@'],
    ['k after a search pattern closed by $', "less '-pfoo$k@W@/k' @DB@"],
    ['k after a colour closed by $', "less '-Dd+r$k@W@/k' @DB@"],
    ['k after two closed values', "less '-Px$Py$k@W@/k' @DB@"],
    ['more, k after a prompt closed by $', "more '-Px$k@W@/k' @DB@"],
    // any k in a short-option word: less 668 reads on past ~, +, ?, a space and a closed value (Samu 41985)
    ['k after a tilde', 'less -~k@W@/k @DB@'],
    ['k after a tilde, quoted', "less '-~k@W@/k' @DB@"],
    ['k after a reset prefix', 'less -+Rk@W@/k @DB@'],
    ['k after a question mark', "less '-?k@W@/k' @DB@"],
    ['k after a number and a space in one word', "less '-h5 k@W@/k' @DB@"],
    ['k after a closed value and a tilde', "less '-Pa$~k@W@/k' @DB@"],
    ['more, k after a tilde', 'more -~k@W@/k @DB@'],
    // after `$` less reads the rest of the word as LESS text: a space, a tab, a long option (Dani 41986)
    ['k after a closed prompt and a space', "less '-Px$ k@W@/k' @DB@"],
    ['k after a closed prompt and a tab', "less '-Px$\tk@W@/k' @DB@"],
    ['k after a long prompt closed by $', "less '--prompt=x$k@W@/k' @DB@"],
    ['k after a long tag closed by $', "less '--tag=foo$k@W@/k' @DB@"],
    ['k after a long pattern closed by $', "less '--pattern=foo$k@W@/k' @DB@"],
    ['k after a long colour closed by $', "less '--color=d+r$k@W@/k' @DB@"],
    ['k after a long log file closed by $', "less '--log-file=lf$k@W@/k' @DB@"],
    ['k after a long shift closed by $', "less '--shift=4$k@W@/k' @DB@"],
    ['-k after a long prompt closed by $ and a space', "less '--prompt=x$ -k@W@/k' @DB@"],
    ['a key file option after a long prompt closed by $', "less '--prompt=x$--lesskey-file=@W@/k' @DB@"],
    ['a key file option after a closed prompt and a space', "less '-Px$ --lesskey-file=@W@/k' @DB@"],
    ['more, k after a closed prompt and a space', "more '-Px$ k@W@/k' @DB@"],
    ['more, k after a long prompt closed by $', "more '--prompt=x$k@W@/k' @DB@"],
    // a long option reads on with no `$` at all (Samu 41987)
    ['k after a long number option', 'less --shift=4k@W@/k @DB@'],
    ['k after a long window option', 'less --window=5k@W@/k @DB@'],
    ['k after a long switch and a space', "less '--tilde k@W@/k' @DB@"],
    ['-k after a long switch and a space', "less '--quit-if-one-screen -k@W@/k' @DB@"],
    // fails closed: a k that less reads as a value, or a long option with a k (stated cost, Samu 41987)
    ['a k inside a prompt value', 'less -Pxk @DB@'],
    ['a k inside a colour value', 'less -Ddk @DB@'],
    ['a long option with a k', 'less --no-keypad @DB@'],
    // less takes a long option name in capitals and in some mixed forms (Samu 42023, 42025, Dani 42024); the values
    // hold no k of their own, so the capital option name alone must deny
    ['a key file option in capitals', 'less --LESSKEY-FILE=/F @DB@'],
    ['an abbreviated key file option in capitals', 'less --LESSKEY-F=/F @DB@'],
    ['a key file option, capitals and lower case', 'less --LESSKEY-file=/F @DB@'],
    ['a key source option in capitals', 'less --LESSKEY-SRC=/F @DB@'],
    ['a key content option in capitals', "less '--LESSKEY-CONTENT=X Y' @DB@"],
    ['more, a key file option in capitals', 'more --LESSKEY-FILE=/F @DB@'],
    ['a key file option in capitals, separate value', 'less --LESSKEY-FILE /F @DB@'],
    ['a key file option in capitals after a closed prompt', "less '-Px$--LESSKEY-FILE=/F' @DB@"],
    ['a key file option, capital L', 'less --Lesskey-file=/F @DB@'],
    ['a key file option, LESS in capitals', 'less --LESSkey-file=/F @DB@'],
    ['a key file option, LESSK in capitals', 'less --LESSKey-file=/F @DB@'],
    // fails closed: -K (quit on interrupt) is denied beside a protected file (stated cost, Samu 42025)
    ['a capital K option', 'less -K @DB@'],
  ])('%s is denied', (_, c) => { expect(bash(c)).toEqual({ deny: true, reason: 'db' }) })

  it.each([
    ['a path array, the store folder', 'path=(./bin $path); rg -z foo @ROOT@/store'],
    ['a path array append, the store folder', 'path+=(./bin); rg -z foo @ROOT@/store'],
  ])('%s is denied', (_, c) => { expect(bash(c)).toEqual({ deny: true, reason: 'install-file' }) })

  it.each([
    ['MORE on an unprotected file', 'MORE=-R more /tmp/notes.txt'],
    ["a commands entry that keeps the name's own program", 'commands[cat]=/bin/cat; cat @DB@ | head -c 1'],
    ['a commands entry as echo text', "echo 'commands[cat]=./x.sh' > @W@notes.txt; cat @DB@ | head -c 1"],
    // stated limit (replay: 17 false denials): a PATH set before a plain reader is not judged here
    ['a path array, rg without -z', 'path=(./bin $path); rg -n foo @DB@ | head -c 1'],
    ['a number option alone', 'less -z5 @DB@ | head -c 1'],
    ['a prompt closed by $ with no k after it', "less '-Px$R' @DB@ | head -c 1"],
    ['a tilde option alone', 'less -~ @DB@ | head -c 1'],
    ['k after a prompt closed by $ on an unprotected file', "less '-Px$k@W@/k' /tmp/notes.txt"],
    // a value given as its own word starts with no `-`: less does not read it as options (Dani F4/F5)
    ['a prompt value as its own word', "less -P 'x$k@W@/k' @DB@ | head -c 1"],
    ['a long prompt value as its own word', "less --prompt 'x$k@W@/k' @DB@ | head -c 1"],
    ['a long option with no k', 'less --quit-if-one-screen @DB@ | head -c 1'],
  ])('%s passes', (_, c) => { expect(bash(c)).toEqual({ deny: false }) })
})

describe('READERRUNGAP1212: the third review round (Dani 41878)', () => {
  afterEach(() => { vi.unstubAllEnvs() })
  it.each([
    // HOME and XDG_CONFIG_HOME move less's default key file; LESS_IS_MORE makes less read MORE
    ['HOME exported before less', 'export HOME=@W@; less @DB@'],
    ['XDG_CONFIG_HOME through env, more', 'env XDG_CONFIG_HOME=@W@ more @DB@'],
    ['LESS_IS_MORE with MORE, less', 'export LESS_IS_MORE=1 MORE=--lesskey-src=@W@/k; less @DB@'],
    // LESS_IS_MORE alone: less then reads an inherited MORE the command does not show
    ['LESS_IS_MORE alone, less', 'export LESS_IS_MORE=1; less @DB@'],
    // a default key file written before less
    ['a key file written by redirect', "printf x > ~/.config/lesskey; less @DB@"],
    ['a key file written by tee', 'printf x | tee ~/.lesskey >/dev/null; less @DB@'],
    // zsh's hash with a name known only at run time
    ["zsh's hash with a run-time name", 'hash $N=/bin/cat; cat @DB@'],
    ["zsh's hash with a run-time folder in the program", 'hash cat=/bin/$X/cat; cat @DB@'],
    // a glob in the word: the name and the program are both unreadable, even when they look alike
    ["zsh's hash with a glob name", 'hash ca?=/bin/ca?; cat @DB@'],
  ])('%s is denied', (_, c) => { expect(bash(c)).toEqual({ deny: true, reason: 'db' }) })

  it.each([
    ['`~` when the install is under the home', 'rg --pre ./x foo ~'],
    ['`~/` when the install is under the home', 'rg --pre ./x foo ~/'],
  ])('%s is denied', (_, c) => {
    vi.stubEnv('HOME', base)
    expect(bash(c, join(base, 'elsewhere'))).toEqual({ deny: true, reason: 'install-file' })
  })

  it.each([
    ['HOME exported before less on an unprotected file', 'export HOME=@W@; less /tmp/notes.txt'],
    ['less on the database with nothing set', 'less @DB@ | head -c 1'],
  ])('%s passes', (_, c) => { expect(bash(c)).toEqual({ deny: false }) })

  it('`~` passes when the home is beside the install', () => {
    vi.stubEnv('HOME', join(base, 'w'))
    expect(bash('rg --pre ./x foo ~', join(base, 'elsewhere'))).toEqual({ deny: false })
  })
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
