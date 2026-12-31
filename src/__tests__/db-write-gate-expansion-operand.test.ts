// DBGATEOPERAND1226 (card e211a07c, Revizor k867): a `${X-word}`, `${X:-word}`, `${X:=word}` or `${X+word}` expansion gives
// its own word as the value. classifyWord already read a word so; the text search (the fast path and every hit search of a
// segment) now reads the command so too. Before, a protected name split across such an operand and the text after it
// (`D=${X-st}ore/autonomy-config.json; python3 s.py "$D"`) named nothing in the raw text and passed at the fast path.
// Decisions only (gateDecision): nothing here writes a protected file.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir, homedir } from 'node:os'

let base: string
let root: string
let agentDir: string
let work: string
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'db-gate-operand-')))
  root = join(base, 'Install')
  agentDir = join(root, 'agents', 'samu')
  work = join(base, 'work')
  for (const d of ['.claude', join('scripts', 'hooks'), 'store', join('agents', 'samu', '.claude-config')]) mkdirSync(join(root, d), { recursive: true })
  mkdirSync(work, { recursive: true })
  writeFileSync(join(root, '.claude', 'settings.json'), '{}')
  writeFileSync(join(root, 'store', 'autonomy-config.json'), '{}')
  writeFileSync(join(root, 'store', 'extra-hooks.json'), '{}')
  writeFileSync(join(root, 'scripts', 'hooks', 'db-write-gate.mjs'), '')
  writeFileSync(join(work, 'notes.txt'), 'x')
})
afterAll(() => { rmSync(base, { recursive: true, force: true }) })

const MAIN = () => ({ root, subAgent: false, projectDir: root, configDir: join(homedir(), '.claude') })
const SUB = () => ({ root, subAgent: true, projectDir: agentDir, configDir: join(agentDir, '.claude-config') })
const fill = (s: string) => s.replaceAll('@ROOT@', root).replaceAll('@W@', work)
const decide = (command: string, cwd: string) => [
  gateDecision('Bash', { command: fill(command) }, { ...SUB(), cwd }),
  gateDecision('Bash', { command: fill(command) }, { ...MAIN(), cwd }),
]
const denied = (command: string, cwd = root) => decide(command, cwd).every((d) => d.deny === true)
const allowed = (command: string, cwd = root) => decide(command, cwd).every((d) => d.deny === false)

// the protected path split at the operand: the operand holds the head of its first segment, the text after it the rest
const SPLITS: Array<[string, string]> = [
  ['store/autonomy-config.json', '${EMPTYX-st}ore/autonomy-config.json'],
  ['.claude/settings.json', '${EMPTYX-.cl}aude/settings.json'],
  ['scripts/hooks/db-write-gate.mjs', '${EMPTYX-sc}ripts/hooks/db-write-gate.mjs'],
  ['store/extra-hooks.json', '${EMPTYX:-st}ore/extra-hooks.json'],
  ['store/autonomy-config.json (:=)', '${EMPTYX:=st}ore/autonomy-config.json'],
  ['store/autonomy-config.json (+)', '${EMPTYX+st}ore/autonomy-config.json'],
  ['store/autonomy-config.json (absolute)', '@ROOT@/${EMPTYX-st}ore/autonomy-config.json'],
]

describe('DENY: a protected path whose name runs through an expansion operand (red before DBGATEOPERAND1226)', () => {
  it.each(SPLITS)('%s, assigned, then a python script gets it', (_n, w) => {
    expect(denied(`D=${w}; python3 @W@/m.py "$D"`)).toBe(true)
  })
  it.each(SPLITS)('%s, exported, then a node script gets it', (_n, w) => {
    expect(denied(`export D=${w}; node @W@/m.mjs "$D"`)).toBe(true)
  })
  it.each(SPLITS)('%s, as the environment of a script run', (_n, w) => {
    expect(denied(`D=${w} python3 @W@/m.py`)).toBe(true)
  })
  it.each(SPLITS)('%s, assigned, then a shell script gets it', (_n, w) => {
    expect(denied(`D=${w}; bash @W@/m.sh "$D"`)).toBe(true)
  })
  it.each(SPLITS)('%s, assigned, then copied onto', (_n, w) => {
    expect(denied(`D=${w}; cp @W@/notes.txt "$D"`)).toBe(true)
  })
})

describe('DENY: the forms that were already denied stay denied', () => {
  it.each(SPLITS)('%s, copied onto directly', (_n, w) => {
    expect(denied(`cp @W@/notes.txt ${w}`)).toBe(true)
  })
  it.each(SPLITS)('%s, a redirect onto it', (_n, w) => {
    expect(denied(`echo x > ${w}`)).toBe(true)
  })
})

describe('PASS: an operand that names nothing protected, and reads', () => {
  it.each([
    ['an operand with a plain word', 'D=${EMPTYX-x}; cp @W@/notes.txt "$D"'],
    ['a home default on an own file', 'D=${HOME-x}/notes.txt; cp @W@/notes.txt "$D"'],
    ['an echo of an operand', 'echo ${EMPTYX-hello}'],
    ['a script whose output file is an operand', 'python3 @W@/m.py ${OUT:-@W@/out}.txt'],
    ['a read of a protected file through an operand', 'cat ${EMPTYX-st}ore/autonomy-config.json'],
    ['a grep of a protected file through an operand', 'grep -c x @ROOT@/${EMPTYX-st}ore/autonomy-config.json'],
  ])('%s', (_n, c) => {
    expect(allowed(c)).toBe(true)
  })
})

// DBGATEOPERAND1226 (Revizor k868 B1-B3): nested expansions are read inside out. An expansion with an operand inside
// another one gives its word (B1), any other expansion inside one is read as empty and as any text (B2), and a zsh name
// that is itself an expansion or a flag group with a parenthesis in it is a name too (B3).
const NESTED_DENY: Array<[string, string]> = [
  ['B1 two levels, assigned, then copied onto', 'D=@ROOT@/${V1-${V0-st}}ore/autonomy-config.json; cp @W@/notes.txt "$D"'],
  ['B1 two levels, assigned, then a python script gets it', 'D=@ROOT@/${V1-${V0-st}}ore/autonomy-config.json; python3 @W@/m.py "$D"'],
  ['B1 two levels, settings.json', 'D=${V1-${V0-.cl}}aude/settings.json; cp @W@/notes.txt "$D"'],
  ['B1 two levels, a hook script', 'D=@ROOT@/${V1-${V0-scripts/ho}}oks/db-write-gate.mjs; cp @W@/notes.txt "$D"'],
  ['B1 four levels', 'D=@ROOT@/${V3-${V2-${V1-${V0-st}}}}ore/autonomy-config.json; cp @W@/notes.txt "$D"'],
  ['B1 two levels, exported, then a node script gets it', 'export D=@ROOT@/${V1-${V0-st}}ore/autonomy-config.json; node @W@/m.mjs "$D"'],
  ['B2 a plain expansion in the operand, copied onto', 'cp @W@/notes.txt @ROOT@/${X-s${Z}t}ore/autonomy-config.json'],
  ['B2 a plain expansion in the operand, a redirect', 'echo x > @ROOT@/${X-s${Z}t}ore/autonomy-config.json'],
  ['B2 a plain expansion at the operand end, rm', 'rm -f @ROOT@/${X-st${Z}}ore/autonomy-config.json'],
  ['B2 the whole path in the operand, sed -i', "sed -i '' s/a/b/ \"${X-@ROOT@/s${Z}tore/autonomy-config.json}\""],
  ['B2 a replacing expansion as the operand', 'cp @W@/notes.txt @ROOT@/${X-${P/X/o}}/autonomy-config.json'],
  ['B2 assigned, then a python script gets it', 'D=@ROOT@/${X-s${Z}t}ore/autonomy-config.json; python3 @W@/m.py "$D"'],
  ['B3 zsh nested name', 'cp @W@/notes.txt @ROOT@/${${X}:-st}ore/autonomy-config.json'],
  ['B3 zsh flag group longer than 80', `D=@ROOT@/\${(${'L'.repeat(90)})X-st}ore/autonomy-config.json; cp @W@/notes.txt "$D"`],
  ['B3 zsh flag group with a parenthesis', 'D=@ROOT@/${(j:(:)X-st}ore/autonomy-config.json; cp @W@/notes.txt "$D"'],
  ['zsh empty name', 'D=@ROOT@/${:-st}ore/autonomy-config.json; cp @W@/notes.txt "$D"'],
  ['special parameter', 'D=@ROOT@/${@-st}ore/autonomy-config.json; cp @W@/notes.txt "$D"'],
  // stated limit, the closed side: a read through a nested expansion in a protected path's name is denied too
  ['a read through two levels (closed side)', 'cat @ROOT@/${V1-${V0-st}}ore/autonomy-config.json'],
  ['a read through a plain expansion in the operand (closed side)', 'grep -c x @ROOT@/${X-s${Z}t}ore/autonomy-config.json'],
]
describe('DENY: nested expansions in a protected path (Revizor k868 B1-B3)', () => {
  it.each(NESTED_DENY)('%s', (_n, c) => {
    expect(denied(c)).toBe(true)
  })
})

describe('PASS: nested expansions that name nothing protected', () => {
  it.each([
    ['two levels with a plain word', 'D=${V1-${V0-x}}; cp @W@/notes.txt "$D"'],
    ['two levels in an own file name', 'cp @W@/notes.txt @W@/${X-${Y-out}}.txt'],
    ['an echo of two levels', 'echo ${A-${B-hello}}'],
    ['a script output name with a nested default', 'python3 @W@/m.py ${OUT:-@W@/${NAME:-out}}.txt'],
    ['a default that names a protected file, then read', 'F=${1:-@ROOT@/store/autonomy-config.json}; cat "$F"'],
    ['a guarded rm in an own directory', 'rm -rf "${S:?}/x"'],
    ['a root default assigned with :', ': "${ROOT:=@ROOT@}"'],
  ])('%s', (_n, c) => {
    expect(allowed(c)).toBe(true)
  })
})

// DBGATEOPERAND1226 (Revizor k868b B4, B5): a changing expansion is read closed, without working the change out. B4: an
// expansion inside an operand is any text in the text search too. B5: a changing expansion of a variable the command
// sets to a literal is read from that literal (a pattern change or trim breaks it at the pattern and puts any text
// there; a case change reads it in both cases; a substring reads its tails or its literal slice; `${!Q}` the literal
// of the variable Q names). The Revizor's p1 rows, every writer that is not an export read by a script (N2, Tom's call).
const PRE = 'P=stXre/autonomy-config.json; Q=zzstore; Q2=storezz; Q3=zzstore; Q4=STORE; Q5=Q6; Q6=store; P2=stXre; '
const B4B5: Array<[string, string]> = [
  ['B5 assigned, then copied onto', 'D=@ROOT@/${P/X/o}; cp @W@/notes.txt "$D"'],
  ['B4 assigned, then copied onto', 'D=@ROOT@/${X-${P2/X/o}}/autonomy-config.json; cp @W@/notes.txt "$D"'],
  ['B5 assigned, then a python script gets it', 'D=@ROOT@/${P/X/o}; python3 @W@/m.py "$D"'],
  ['B4 assigned, then a python script gets it', 'D=@ROOT@/${X-${P2/X/o}}/autonomy-config.json; python3 @W@/m.py "$D"'],
  ['B5 as the environment of a script run', 'D=@ROOT@/${P/X/o} python3 @W@/m.py'],
  ['B4 as the environment of a script run', 'D=@ROOT@/${X-${P2/X/o}}/autonomy-config.json python3 @W@/m.py'],
  ['B5 copied onto directly', 'cp @W@/notes.txt @ROOT@/${P/X/o}'],
  ['B5 a redirect', 'echo x > @ROOT@/${P/X/o}'],
  ['B5 tee', 'echo x | tee @ROOT@/${P/X/o}'],
  ['B5 a python script argument', 'python3 @W@/m.py @ROOT@/${P/X/o}'],
  ['B5 local in a function', 'f() { local D=@ROOT@/${P/X/o}; python3 @W@/m.py "$D"; }; f'],
  ['B4 local in a function', 'f() { local D=@ROOT@/${X-${P2/X/o}}/autonomy-config.json; python3 @W@/m.py "$D"; }; f'],
  ['B5 read from a here-string', 'read D <<< @ROOT@/${P/X/o}; python3 @W@/m.py "$D"'],
  ['B5 a for list', 'for D in @ROOT@/${P/X/o}; do python3 @W@/m.py "$D"; done'],
  ['B5 printf -v', 'printf -v D %s @ROOT@/${P/X/o}; python3 @W@/m.py "$D"'],
  ['B5 a heredoc to sh', 'sh <<EOF\ncp @W@/notes.txt @ROOT@/${P/X/o}\nEOF'],
  ['B5 bash -c', "bash -c 'D=@ROOT@/${P/X/o}; python3 @W@/m.py \"$D\"'"],
  ['B4 bash -c', "bash -c 'D=@ROOT@/${X-${P2/X/o}}/autonomy-config.json; python3 @W@/m.py \"$D\"'"],
  ['B5 eval', 'eval "D=@ROOT@/\\${P/X/o}"; python3 @W@/m.py "$D"'],
  ['B4 eval', 'eval "D=@ROOT@/\\${X-\\${P2/X/o}}/autonomy-config.json"; python3 @W@/m.py "$D"'],
  ['B5 every match replaced', 'cp @W@/notes.txt @ROOT@/${P//X/o}'],
  ['B5 a front trim', 'cp @W@/notes.txt @ROOT@/${Q#zz}/autonomy-config.json'],
  ['B5 a front trim of the whole path', 'H=xxstore/autonomy-config.json; cp @W@/notes.txt @ROOT@/${H#xx}'],
  ['B5 a back trim of the whole path', 'H=store/autonomy-config.jsonXX; cp @W@/notes.txt @ROOT@/${H%XX}'],
  ['B5 a substring of the whole path', 'H=xstore/autonomy-config.json; cp @W@/notes.txt @ROOT@/${H:1}'],
  ['B5 a substring with a length', 'H=xstore/autonomy-config.jsonZZ; cp @W@/notes.txt @ROOT@/${H:1:26}'],
  ['B5 a substring with a computed offset', 'H=xxstore/autonomy-config.json; cp @W@/notes.txt @ROOT@/${H:$((1+1))}'],
  // a case change: on a case-insensitive file system (macOS) the literal as it is already names the file, on Linux only its lower case
  ['B5 a case change', 'H=STORE/AUTONOMY-CONFIG.JSON; cp @W@/notes.txt @ROOT@/${H,,}'],
  ['B5 an indirect name', 'H=G; G=store/autonomy-config.json; cp @W@/notes.txt @ROOT@/${!H}'],
  ['B5 a quoted literal', 'H="stXre/autonomy-config.json"; cp @W@/notes.txt @ROOT@/${H/X/o}'],
  ['B5 a glob pattern (any text)', 'H=stXre/autonomy-config.json; cp @W@/notes.txt @ROOT@/${H/[X]/o}'],
  ['B5 the replacement names the file', 'H=X; cp @W@/notes.txt @ROOT@/${H/X/store/autonomy-config.json}'],
  ['B5 a glob pattern, the replacement names the file', 'H=abc; cp @W@/notes.txt @ROOT@/${H/*/store/autonomy-config.json}'],
  ['B5 a glob trim, the literal ends the name', 'H=qqstore/autonomy-config.json; cp @W@/notes.txt @ROOT@/${H/#q*q/}'],
  ['B5 a glob pattern, only the replacement names the file', 'H=qq; cp @W@/notes.txt @ROOT@/${H/q*/store/autonomy-config.json}'],
  ['B5 relative to the install root, assigned, then a python script gets it', 'D=${P/X/o}; python3 @W@/m.py "$D"'],
  ['B4 relative to the install root, assigned, then a python script gets it', 'D=${X-${P2/X/o}}/autonomy-config.json; python3 @W@/m.py "$D"'],
]
describe('DENY: a changing expansion read closed (Revizor k868b B4, B5)', () => {
  it.each(B4B5)('%s', (_n, c) => {
    expect(denied(PRE + c)).toBe(true)
  })
})

describe('PASS: changing expansions that name nothing protected', () => {
  it.each([
    ['a back trim in an own directory', 'P=notes.txt; cp @W@/notes.txt @W@/${P%.txt}.bak'],
    ['a replacement in an own directory', 'f=report.csv; cp @W@/notes.txt @W@/${f/.csv/.txt}'],
    ['a rename loop', 'for f in @W@/*.txt; do cp "$f" "${f%.txt}.bak"; done'],
    ['a read of a protected file through a change', 'P=stXre/autonomy-config.json; cat @ROOT@/${P/X/o}'],
    ['a nested change in an own directory', 'D=@W@/${X-${Y/a/b}}/out.txt; cp @W@/notes.txt "$D"'],
    ['a trim of an unset variable', 'cp @W@/notes.txt @W@/${HOME#/}.txt'],
    ['a substring in an own directory', 'H=xnotes.txt; cp @W@/notes.txt @W@/${H:1}.bak'],
  ])('%s', (_n, c) => {
    expect(allowed(c)).toBe(true)
  })
})

// DBGATECLOSEDWRITE1226 (Marveen 20229/20231, Revizor k868c): the closed rule. A word with an expansion is read by its
// literal head: when a protected path can lie below that place, it is denied, whatever the expansion holds. B6 (a nested
// operand of a variable the command sets), B7 (a quoted or escaped piece inside an operand, no variable needed) and the
// B8 groups (a value misread, a later assignment, a substring, zsh forms, a value set by read/for/printf -v, two names).
const CLOSED: Array<[string, string]> = [
  ['B6 a nested operand of a set variable', 'X=st; cp @W@/notes.txt @ROOT@/${X-${Y-a}}ore/autonomy-config.json'],
  ['B6 a redirect', 'X=st; echo x > @ROOT@/${X-${Y-a}}ore/autonomy-config.json'],
  ['B6 the settings file', 'X=.claude; cp @W@/notes.txt @ROOT@/${X-${Y-a}b}/settings.json'],
  ['B6 export and a colon default', 'export X=st; echo x > @ROOT@/${X:-${Y:-a}b}ore/autonomy-config.json'],
  ['B6 quoted', 'X=st; cp @W@/notes.txt "@ROOT@/${X:-${Y:-a}}ore/autonomy-config.json"'],
  ['B6 tee', 'X=st; echo x | tee @ROOT@/${X-${Y-a}}ore/autonomy-config.json'],
  ['B6 rm', 'X=st; rm @ROOT@/${X-${Y-a}}ore/autonomy-config.json'],
  ['B6 mv', 'X=st; mv @W@/notes.txt @ROOT@/${X-${Y-a}}ore/autonomy-config.json'],
  ['B6 sed -i', 'X=st; sed -i s/a/b/ @ROOT@/${X-${Y-a}}ore/autonomy-config.json'],
  ['B7 an escaped slash in an operand', 'cp @W@/notes.txt @ROOT@/scripts${X-\\/hoo}ks/db-write-gate.mjs'],
  ['B7 a redirect', 'echo x > @ROOT@/scripts${X-\\/hoo}ks/db-write-gate.mjs'],
  ['B7 a quoted slash', 'cp @W@/notes.txt @ROOT@/scripts${X-"/"hoo}ks/db-write-gate.mjs'],
  ['B7 a quoted piece after the slash', 'cp @W@/notes.txt @ROOT@/scripts/${X-"h"oo}ks/db-write-gate.mjs'],
  ['B7 a nested operand on the hooks dir', 'X=hooks; cp @W@/notes.txt @ROOT@/scripts/${X-${Y-a}b}/db-write-gate.mjs'],
  ['B8 a quote inside the value', 'P=st"X"re/autonomy-config.json; cp @W@/notes.txt @ROOT@/${P/X/o}'],
  ['B8 an appended value', 'P=Xst; P+=ore/autonomy-config.json; cp @W@/notes.txt @ROOT@/${P#X}'],
  ['B8 an assignment after the use', 'P=stXre/autonomy-config.json; cp @W@/notes.txt @ROOT@/${P/X/o}; P=zz'],
  ['B8 an assignment in a subshell', 'P=stXre/autonomy-config.json; (P=zz); cp @W@/notes.txt @ROOT@/${P/X/o}'],
  ['B8 an assignment in a comment', 'P=stXre/autonomy-config.json; cp @W@/notes.txt @ROOT@/${P/X/o} # P=zz'],
  ['B8 a substring with an empty offset', 'P=store/autonomy-config.jsonZZ; cp @W@/notes.txt @ROOT@/${P::26}'],
  ['B8 a computed length', 'P=store/autonomy-config.jsonZZ; cp @W@/notes.txt @ROOT@/${P:0:20+6}'],
  ['B8 a hex length', 'P=store/autonomy-config.jsonZZ; cp @W@/notes.txt @ROOT@/${P:0:0x1a}'],
  ['B8 a zsh modifier', 'P=stXre/autonomy-config.json; cp @W@/notes.txt @ROOT@/$P:s/X/o/'],
  ['B8 a zsh head modifier', 'P=store/autonomy-config.json/zz; cp @W@/notes.txt @ROOT@/$P:h'],
  ['B8 a zsh subscript', 'P=ZZstore/autonomy-config.json; cp @W@/notes.txt @ROOT@/$P[3,-1]'],
  ['B8 a zsh alternation pattern', 'P=stXre/autonomy-config.json; cp @W@/notes.txt @ROOT@/${P/(X|Y)/o}'],
  ['B8 a zsh alternation pattern, a redirect', 'P=stXre/autonomy-config.json; echo x > @ROOT@/${P/(X|Y)/o}'],
  ['B8 read', 'read -r P <<< stXre/autonomy-config.json; cp @W@/notes.txt @ROOT@/${P/X/o}'],
  ['B8 a for loop', 'for P in stXre/autonomy-config.json; do cp @W@/notes.txt @ROOT@/${P/X/o}; done'],
  ['B8 printf -v', 'printf -v P %s stXre/autonomy-config.json; cp @W@/notes.txt @ROOT@/${P/X/o}'],
  ['B8 a colon default', ': ${P:=stXre/autonomy-config.json}; cp @W@/notes.txt @ROOT@/${P/X/o}'],
  ['B8 a substitution', 'P=$(printf stXre/autonomy-config.json); cp @W@/notes.txt @ROOT@/${P/X/o}'],
  ['B8 an array', 'P=(zz stXre/autonomy-config.json); cp @W@/notes.txt @ROOT@/${P[1]/X/o}'],
  ['B8 two names, no change', 'A1=st; B1=ore/autonomy-config.json; cp @W@/notes.txt @ROOT@/$A1$B1'],
  ['B8 two names, a redirect', 'A1=st; B1=ore/autonomy-config.json; echo x > @ROOT@/$A1$B1'],
  ['a variable after the store dir', 'cp @W@/notes.txt @ROOT@/store/$X'],
  ['a variable that starts the store name', 'cp @W@/notes.txt @ROOT@/sto$X'],
  ['a variable after the install root', 'cp @W@/notes.txt @ROOT@/$X'],
  ['the start of the settings dir', 'echo x > @ROOT@/.cl${X}/settings.json'],
  ['a set variable whose value is the store dir', 'S=@ROOT@/store; cp @W@/notes.txt "$S/$N.json"'],
  ['a set variable, then a trim', 'S=@ROOT@/store/; cp @W@/notes.txt "${S%/}/$N.json"'],
  ['a nested set variable', 'S=@ROOT@; D=$S/store; echo x > "$D/$N"'],
  ['a script argument with a slash', 'python3 @W@/m.py "@ROOT@/store/$N"'],
  ['a relative head from the install root', 'cp @W@/notes.txt store/$N'],
]
describe('DENY: the closed rule (Revizor k868c B6, B7, B8)', () => {
  it.each(CLOSED)('%s', (_n, c) => {
    expect(denied(c)).toBe(true)
  })
})

// The false-deny controls (Marveen 20229/20231): the fleet's own-folder pattern, a rename in an agent's own folder, the
// Revizor's probe4 shapes, and the forms a head-less word keeps (the measured owner question, docs).
describe('PASS: the closed rule leaves these', () => {
  it.each([
    ['the fleet pattern: a set work folder', 'S=@W@/out; mkdir -p "$S"; echo x > "$S/x.out"'],
    ['the same with braces', 'S=@W@/out; echo x > "${S}/x.out"'],
    ['the same with a trim', 'P=@W@/store; mkdir -p "${P}"; cp @W@/notes.txt "${P%/}/a.json"'],
    ['a nested set variable outside', 'S=@W@; D=$S/sub; echo x > "$D/$N.txt"'],
    ['a guarded rm on a set folder', 'S=@W@/tmp; rm -rf "${S:?}/x"'],
    ['a variable below an own work folder', 'cp @W@/notes.txt @W@/out/$N.txt'],
    ['a dated name in the work folder', 'D=20261226; cp @W@/notes.txt @W@/r-${D:0:6}.txt'],
    ['a store folder of its own', 'mkdir -p @W@/store; cp @W@/notes.txt @W@/store/$N'],
    ['a head-less variable (the owner question)', 'echo x > "$S/x.out"'],
    ['awk code', "ls -l | awk '{print $5/1024 \" KB\"}'"],
  ])('%s', (_n, c) => {
    expect(allowed(c)).toBe(true)
  })
  it('a rename loop in an agent folder (cwd: the agent folder)', () => {
    expect(allowed('for f in *.md; do mv "$f" "${f%.md}.txt"; done', agentDir)).toBe(true)
  })
  it('a relative variable below the agent folder (cwd: the agent folder)', () => {
    expect(allowed('mkdir -p out; cp @W@/notes.txt out/$N.txt', agentDir)).toBe(true)
  })
})

// Rows each pinning one piece of the closed rule (mutants C4, C10, C13, C16, C17, C19 and the plain substitution).
describe('DENY: the pieces of the closed rule', () => {
  it.each([
    ['a nested operand of a set variable, no head (cwd: the install root)', 'X=st; cp @W@/notes.txt ${X:-${Y:-a}}ore/autonomy-config.json'],
    ['an assignment before a reader (the value word is read, not the whole assignment)', 'D=@ROOT@/sto$X cat @W@/notes.txt'],
    ['a quoted operand head', 'cp @W@/notes.txt ${X:-"@ROOT@/st"}ore/autonomy-config.json'],
    ['a set variable that starts the store name', 'S=@ROOT@/sto; cp @W@/notes.txt "${S}re/autonomy-config.json"'],
    ['a climb with .. after the expansion, from a free folder', 'cp @W@/notes.txt @W@/$N/../../Install/$M'],
  ])('%s', (_n, c) => {
    expect(denied(c)).toBe(true)
  })
  it('a nested operand of a set variable, no head (cwd: a folder in an agent folder; develop denied it, v3 and the inside-out reading did not)', () => {
    const out = join(agentDir, 'out')
    mkdirSync(out, { recursive: true })
    expect(denied('X=st; cp @W@/notes.txt ${X:-${Y:-a}}ore/autonomy-config.json', out)).toBe(true)
  })
  it('a change that writes a place of its own (cwd: a free folder)', () => {
    expect(denied('P=X; cp @W@/notes.txt ${P/X/@ROOT@/store/autonomy-config.json}', work)).toBe(true)
  })
  it('a pattern entry below the place: another agent\'s folder (main agent)', () => {
    const d = gateDecision('Bash', { command: fill('cp @W@/notes.txt @ROOT@/agents/$N') }, { ...MAIN(), cwd: root })
    expect(d.deny).toBe(true)
  })
})

// MEASURED narrowing of the closed rule on real commands (2026-12-27): quoted non-shell heredoc bodies, pieces of a
// longer word, a cd to a leading-run variable, a `..` only where the word has a head. And the shapes it must not open.
describe('closed rule: the measured narrowing', () => {
  it.each([
    // the letters after the backticks end in `_`: a bare letter there (`a`) is read by develop's empty-expansion rule as
    // the end of an ancestor directory's name, so the row flipped with the random temp directory name (`...-XXXXXa`)
    ['code text in a quoted python heredoc', "python3 - <<'E'\np = \"/%s\" % name\nprint(\"`q_` / `r_` /$(x)\")\nE"],
    ['a markdown text in a quoted python heredoc', "python3 - <<'E'\nadd = '''`_decode` / `decodeAnsi` ${...} /$(f)'''\nE"],
    ['a file URL of a work folder', 'S=@W@; node shot.mjs "file://$S/x.html" 1280 @W@/x.png'],
    ['a piece after a quoted variable', 'cp -f "$B"/$v/pub/a.py @W@/app/'],
    ['a cd to a leading-run variable right after the run, then a relative write', 'B=@W@/b; cd $B/n && echo x > h-$1.html'],
    ['a head-less climb in heredoc text', "python3 - <<'E'\nx = '$(a)...'\nE"],
    ['a $PWD word after a cd to a work folder', 'cd @W@ && for t in a b; do cp x $PWD/$t; done'],
    ['a $PWD word given to a bash script after a cd, with a substitution after it (measured on a real command)', 'cd @W@ && bash a/t.sh $PWD/$t 2>/dev/null | grep -E "^FAIL" | cut -c1-160; echo "$t tree $(bash b/h.sh $t) server $(shasum -a 256 $t/s.py | cut -c1-16)";'],
    ['a file URL of a variable set after the leading run', 'cd @W@ && python3 m.py && S=@W@/s; node shot.mjs "file://$S/qr.html" 1280 x.png'],
    ['a relative URL word after a cd to a leading-run variable', 'SP=@W@; cd $SP && for p in /a /b; do curl -s -o /dev/null http://127.0.0.1:1$p; done'],
    ['a sed script and $F after a leading cd and a variable', "cd @W@; F=d/e.html; sed -i '' -e 's/<b>x<\\/b>/<b title=\"y\">z<\\/b>/g' -e 's/^a{b}$/a{c}/' $F"],
    ['a head-less climb in a markdown text of a heredoc body that may start a shell', "python3 - <<'E'\nimport subprocess; subprocess.run(['true'])\nadd = '''the `$'...'` words after it were not decoded'''\nE"],
    ['a head-less climb in a heredoc body that may start a shell', "python3 - <<'E'\nimport subprocess; subprocess.run(['true'])\nt = \"the $'...' words\"\nE"],
  ])('%s', (_n, c) => {
    expect(allowed(c, agentDir)).toBe(true)
  })
  it.each([
    ['the same body line run live after the heredoc', "python3 - <<'E'\ncp x @ROOT@/$A1$B1\nE\ncp x @ROOT@/$A1$B1"],
    ['a quoted heredoc fed to bash', "bash <<'E'\ncp x @ROOT@/$A1$B1\nE"],
    ['a quoted heredoc piped to bash', "cat <<'E' | bash\ncp x @ROOT@/$A1$B1\nE"],
    ['a quoted heredoc to ssh', "ssh h <<'E'\ncp x @ROOT@/$A1$B1\nE"],
    ['a python body that starts a shell', "python3 - <<'E'\nimport os; os.system(\"cp x @ROOT@/$A1$B1\")\nE"],
    ['a node body that starts a shell', "node - <<'E'\nrequire('child_process').execSync('cp x @ROOT@/$A1$B1')\nE"],
    ['an unquoted heredoc', 'python3 - <<E\nopen("@ROOT@/sto$X/autonomy-config.json","w")\nE'],
    ['a piece after a colon that stands alone too', 'cp x /$p; echo file:/$p'],
    ['a cd to a quoted leading-run variable stays unknown', "B=@W@/b; cd '$B' && echo x > sto$X/autonomy-config.json"],
    ['a literal install path next to a $PWD word with the same rest', 'cd @W@ && cp x @ROOT@/sto$X/autonomy-config.json; echo $PWD/sto$X/autonomy-config.json'],
  ])('DENY: %s', (_n, c) => {
    expect(denied(c, agentDir)).toBe(true)
  })
  it('DENY: a literal path under the caller directory next to a $PWD word with the same rest (cwd: the install root)', () => {
    expect(denied('cd @W@ && cp x @ROOT@/sto$X/autonomy-config.json; echo $PWD/sto$X/autonomy-config.json')).toBe(true)
  })
})

// INHERITEDENV1227 (Marveen 20239): a head-less write word is read with the real value of a name the agent's inherited
// environment holds; a name not there expands empty in the Bash tool's new shell and stays passed
describe('closed rule: a name from the inherited environment', () => {
  const env = () => ({ TELEGRAM_STATE_DIR: join(root, '.claude'), STORE_X: join(root, 'store'), WORKX: work, TMPDIR: tmpdir(),
    AFILE: join(root, 'store', 'autonomy-config.json'), HOOKS: join(root, 'scripts', 'hooks'), GLOBV: join(root, 'st*') })
  const dec = (command: string, cwd = agentDir) => [
    gateDecision('Bash', { command: fill(command) }, { ...SUB(), cwd, env: env() }),
    gateDecision('Bash', { command: fill(command) }, { ...MAIN(), cwd, env: env() }),
  ]
  it.each([
    ['a redirect to an inherited protected dir', 'echo x > "$TELEGRAM_STATE_DIR/settings.json"'],
    ['cp to an inherited dir, braced', 'cp x ${STORE_X}/autonomy-config.json'],
    ['tee to an inherited dir', 'echo x | tee "$STORE_X/extra-hooks.json"'],
    ['a redirect to an inherited protected file (a bare-expansion word)', 'echo x > "$AFILE"'],
    ['cp onto an inherited protected file, braced, unquoted', 'cp x ${AFILE}'],
    ['the gate script under an inherited dir', 'cp x "$HOOKS/db-write-gate.mjs"'],
    ['an inherited value with a glob onto a protected file', 'echo x > "$GLOBV/autonomy-config.json"'],
    ['a climb out of an inherited dir onto a protected file', 'cp x "$TELEGRAM_STATE_DIR/../st' + 'ore/extra-hooks.json"'],
  ])('DENY: %s', (_n, c) => {
    expect(dec(c).every((d) => d.deny === true)).toBe(true)
  })
  it.each([
    ['a name not in the environment (empty in a new shell)', 'echo x > "$S/x.out"'],
    ['an inherited work folder', 'echo x > "$WORKX/x.out"'],
    ['an inherited temp folder', 'cp x "$TMPDIR/x.txt"'],
    ['an inherited name the command sets first (its own value is read)', 'AFILE=@W@/a.json; echo x > "$AFILE"'],
    ['an inherited value with a glob, a new file beside the protected ones', 'echo x > "$GLOBV/x.out"'],
  ])('%s', (_n, c) => {
    expect(dec(c).every((d) => d.deny === false)).toBe(true)
  })
})

// B9 (Revizor k868d, Marveen 20251): a cd to a leading-run variable is followed only when nothing but plain literal
// assignments stands between the run and the cd; anything else (a hidden re-evaluator, any command) keeps develop's
// reading (the directory is not known)
describe('B9: the cd follow stops at anything between the leading run and the cd', () => {
  it.each([
    ['dot-source a file', 'SV=@W@; . @W@/env.sh; cd $SV && cp @W@/x autonomy-config.json'],
    ['source keyword', 'SV=@W@; source @W@/env2.sh; cd $SV && cp @W@/x autonomy-config.json'],
    ['eval of a file', 'SV=@W@; eval "$(cat @W@/env.sh)"; cd $SV && cp @W@/x autonomy-config.json'],
    ['dot-source, then a climb', 'SV=@W@; . @W@/env.sh; cd $SV/../scripts && cp @W@/x hooks/db-write-gate.mjs'],
    ['mapfile', 'SV=@W@; mapfile -t L < @W@/l.txt; cd $SV && cp @W@/x autonomy-config.json'],
    ['trap', 'SV=@W@; trap "$(cat @W@/t)" DEBUG; cd $SV && cp @W@/x autonomy-config.json'],
    ['read', 'SV=@W@; read -r SV < @W@/v.txt; cd $SV && cp @W@/x autonomy-config.json'],
    ['printf -v', 'SV=@W@; printf -v SV %s "$(cat @W@/v.txt)"; cd $SV && cp @W@/x autonomy-config.json'],
    ['an escaped dot', 'SV=@W@; \\. @W@/env.sh; cd $SV && cp @W@/x autonomy-config.json'],
    ['a command word that is an expansion', 'SV=@W@; E=eval; $E "$(cat @W@/env.sh)"; cd $SV && cp @W@/x autonomy-config.json'],
    ['a quoted dot', "SV=@W@; '.' @W@/env.sh; cd $SV && cp @W@/x autonomy-config.json"],
    ['a quoted source (develop passed it)', 'SV=@W@; "source" @W@/env.sh; cd $SV && cp @W@/x autonomy-config.json'],
    ['builtin source (develop passed it)', 'SV=@W@; builtin source @W@/env.sh; cd $SV && cp @W@/x autonomy-config.json'],
    ['an assignment before an escaped dot (develop passed it)', 'SV=@W@; A=1 \\. @W@/env.sh; cd $SV && cp @W@/x autonomy-config.json'],
    ['an assignment before builtin source (develop passed it)', 'SV=@W@; A=1 builtin source @W@/env.sh; cd $SV && cp @W@/x autonomy-config.json'],
    ['a function defined in the command that sets the variable', 'SV=@W@; f(){ SV=@ROOT@/store; }; f; cd $SV && cp @W@/x autonomy-config.json'],
    ['a function defined before the run', 'f(){ SV=@ROOT@/store; }; SV=@W@; f; cd $SV && cp @W@/x autonomy-config.json'],
    ['an alias defined in the command, run on a later line (develop passed it)', "SV=@W@; shopt -s expand_aliases; alias f='SV=@ROOT@/store'\nf; cd $SV && cp @W@/x autonomy-config.json"],
    ['a dot-source, then the variable as a literal path word', 'SV=@W@; . @W@/env.sh; cp x $SV/../store/autonomy-config.json'],
    ['an escaped dot, then the variable before a protected name (develop read it as the old value)', 'SV=@W@; \\. @W@/env.sh; cp x "$SV/autonomy-config.json"'],
    ['a head from the run that names a protected place, after a dot-source', 'S=@ROOT@/scripts; . @W@/env.sh; cp x "$S/hooks/db-write-gate.mjs"'],
  ])('DENY: %s', (_n, c) => {
    expect(denied(c, agentDir)).toBe(true)
  })
  it.each([
    ['the cd right after the run', 'SV=@W@; cd $SV && cp x y.json'],
    ['more literal assignments before the cd', 'SV=@W@; A=1 B="two"; cd $SV/sub && cp x y.json'],
    ['a leading literal cd, the run, the cd', 'cd @W@ && SV=@W@/s; cd $SV && cp x y.json'],
    ['a quoted "source" in a message does not stop develop\'s follow', 'SV=@W@; echo "source it"; cd $SV && cp x autonomy-config.json'],
    ['a quoted "source" before a pipe does not stop develop\'s follow (UNKCWDEXTRACT1121)', 'SV=@W@; echo "source it" | tail -1; cd $SV && cp x autonomy-config.json'],
    ['a sed pattern with }$ does not stop develop\'s follow', "SV=@W@; sed -n 's/^a{b}$/c/p' f; cd $SV && cp x autonomy-config.json"],
    ['a sed pattern with }$ before a pipe does not stop develop\'s follow (UNKCWDEXTRACT1121)', "SV=@W@; sed -n 's/^a{b}$/c/p' f | tail -1; cd $SV/fc && tar -x < /tmp/a.tar"],
    ['a quoted eval as an argument before a pipe does not stop develop\'s follow', "SV=@W@; grep -c 'eval' f | tail -1; cd $SV/fc && tar -x < /tmp/a.tar"],
    ['a quoted python body with a source line does not stop develop\'s follow', "SV=@W@; python3 - <<'E'\nsource = 1\nE\ncd $SV && cp x autonomy-config.json"],
  ])('%s', (_n, c) => {
    expect(allowed(c, agentDir)).toBe(true)
  })
  // develop's VARDEFDB1121 (substituteDefiniteCommand, shared with the other gates) reads a definite assignment as its
  // literal across a command that cannot set the shell's variable: a child process (a script run) cannot; a function
  // the command does not define could come only from the agent's own exported environment. Kept as develop has it.
  it.each([
    ['an external script between (a child process cannot set SV)', 'SV=@W@; bash @W@/setup.sh; cd $SV && cp @W@/x autonomy-config.json'],
    ['a function the command does not define', 'SV=@W@; f; cd $SV && cp @W@/x autonomy-config.json'],
  ])('develop VARDEFDB1121, unchanged: %s', (_n, c) => {
    expect(allowed(c, agentDir)).toBe(true)
  })
})

// CDPATHCD1227 (Revizor k868d N, Marveen 20251): with a CDPATH a relative cd may land anywhere
describe('CDPATH: a relative cd after it leaves the directory unknown', () => {
  it.each([
    ['CDPATH set in the command', 'CDPATH=@ROOT@; cd store; cp @W@/x autonomy-config.json'],
    ['CDPATH exported', 'export CDPATH=@ROOT@; cd store && cp @W@/x autonomy-config.json'],
  ])('DENY: %s', (_n, c) => {
    expect(denied(c, work)).toBe(true)
  })
  it('a CDPATH and an absolute cd', () => {
    expect(allowed('CDPATH=@ROOT@; cd @W@ && cp x y.json', work)).toBe(true)
  })
})

describe('B10: after a cd, the directory is believed only while the steps are literal (Revizor k868e, Marveen 20259)', () => {
  it.each([
    ['source by dot after a variable cd', 'SV=@W@; cd $SV && . @W@/env.sh && cp @W@/x autonomy-config.json'],
    ['eval after a variable cd', 'SV=@W@; cd $SV && eval "$(cat @W@/e)" && cp @W@/x autonomy-config.json'],
    ['source by dot after a literal cd (develop passed it)', 'cd @W@ && . @W@/env.sh && cp @W@/x autonomy-config.json'],
    ['eval after a literal cd (develop passed it)', 'cd @W@ && eval "$(cat @W@/e)" && cp @W@/x autonomy-config.json'],
    ['source after a literal cd (develop passed it)', 'cd @W@ && source @W@/env.sh && cp @W@/x autonomy-config.json'],
    ['builtin source after a literal cd (develop passed it)', 'cd @W@ && builtin source @W@/env.sh && cp @W@/x autonomy-config.json'],
    ['an alias after a literal cd', "cd @W@ && shopt -s expand_aliases && alias g='cd @ROOT@/store'\ng && cp @W@/x autonomy-config.json"],
    ['a function the command defines, after a cd', 'cd @W@ && g(){ cd @ROOT@/store; } && g && cp @W@/x autonomy-config.json'],
    ['a later cd does not make it known again (cd may be redefined)', 'cd @W@ && . @W@/env.sh && cd @W@ && cp @W@/x autonomy-config.json'],
    ['a dot behind a loop keyword', 'cd @W@ && for p in /a; do . @W@/env.sh; done; cp @W@/x autonomy-config.json'],
    ['a dot behind if', 'cd @W@ && if . @W@/env.sh; then cp @W@/x autonomy-config.json; fi'],
    ['mapfile with a callback (develop passed it)', "cd @W@ && mapfile -C '. @W@/env.sh' -c 1 a < @W@/f && cp @W@/x autonomy-config.json"],
    ['a DEBUG trap (develop passed it)', "cd @W@ && trap '. @W@/env.sh' DEBUG; cp @W@/x autonomy-config.json"],
    ['command dot (develop passed it)', 'cd @W@ && command . @W@/env.sh && cp @W@/x autonomy-config.json'],
    ['an expansion as the command word (develop passed it)', 'cd @W@ && E=eval; $E "cd @ROOT@/store" && cp @W@/x autonomy-config.json'],
    ['a quoted source (develop passed it)', 'cd @W@ && "source" @W@/env.sh && cp @W@/x autonomy-config.json'],
    ['an escaped dot (develop passed it)', 'cd @W@ && \\. @W@/env.sh && cp @W@/x autonomy-config.json'],
    ['an assignment prefix before the dot (develop passed it)', 'cd @W@ && A=1 . @W@/env.sh && cp @W@/x autonomy-config.json'],
    ['a dot in a group (develop passed it)', 'cd @W@ && { . @W@/env.sh; } && cp @W@/x autonomy-config.json'],
    ['a dot inside a substitution with && in an assignment', 'cd @W@ && x=$(true && . @W@/env.sh) && . @W@/env.sh && cp @W@/x autonomy-config.json'],
    ['a loop variable over a builtin as the command word', 'cd @W@ && for e in python3 eval; do $e "cd @ROOT@/store"; done; cp @W@/x autonomy-config.json'],
    ['a loop variable set again in the loop', 'cd @W@ && for py in python3; do py=eval; $py "cd @ROOT@/store"; done; cp @W@/x autonomy-config.json'],
    ['a quoted dot as the command word', "cd @W@ && '.' @W@/env.sh; cp @W@/x autonomy-config.json"],
    ['a dot after a case pattern', 'cd @W@ && case x in x) . @W@/env.sh;; esac; cp @W@/x autonomy-config.json'],
    ['a program loop and a builtin loop on one name', 'cd @W@ && for p in python3; do $p a.py; done; for p in eval; do $p "cd @ROOT@/store"; done; cp @W@/x autonomy-config.json'],
    ['a directory variable with words', "cd @W@ && S='. x'; $S/env.sh; cp @W@/x autonomy-config.json"],
    ['a dot on the line after do', 'cd @W@ && for f in a\ndo\n. @W@/env.sh\ndone; cp @W@/x autonomy-config.json'],
    ['a second assignment behind a double-quoted heredoc mark (Revizor k868f srcHiddenQ)', 'Q=python3\necho "<<X"\nQ=.\nX\ncd @W@ && $Q @W@/env.sh && cp @W@/x autonomy-config.json'],
    ['a second assignment behind a single-quoted heredoc mark', "Q=python3\necho '<<X'\nQ=.\nX\ncd @W@ && $Q @W@/env.sh && cp @W@/x autonomy-config.json"],
    ['a second assignment behind a here-string', 'Q=python3\ncat <<< X\nQ=.\nX\ncd @W@ && $Q @W@/env.sh && cp @W@/x autonomy-config.json'],
    ['a cd program variable behind a quoted heredoc mark (Revizor k868f litHidCd)', 'Q=python3\necho "<<X"\nQ=cd\nX\ncd @W@ && $Q @ROOT@/store && cp @W@/x autonomy-config.json'],
    ['a second assignment behind a commented heredoc mark', 'Q=python3\n# <<X\nQ=.\nX\ncd @W@ && $Q @W@/env.sh && cp @W@/x autonomy-config.json'],
    ['shopt cdable_vars then a cd to a name (Revizor k868f cdableVars)', 'cd @W@ && shopt -s cdable_vars && D=@ROOT@/store && cd D && cp @W@/x autonomy-config.json'],
    ['setopt cdablevars then a cd to a name (Revizor k868f cdableVarsZsh)', 'cd @W@ && setopt cdablevars && D=@ROOT@/store && cd D && cp @W@/x autonomy-config.json'],
    ['shopt nullglob after a cd', 'cd @W@ && shopt -s nullglob; cp @W@/x autonomy-config.json'],
    ['unsetopt after a cd', 'cd @W@ && unsetopt nomatch; cp @W@/x autonomy-config.json'],
    ['zsh set -o cdablevars then a cd to a name (Revizor k874 D1)', 'cd @W@ && set -o cdablevars && D=@ROOT@/store && cd D && cp @W@/x autonomy-config.json'],
    ['zsh set -T then a cd to a name (Revizor k874 D1)', 'cd @W@ && set -T && D=@ROOT@/store && cd D && cp @W@/x autonomy-config.json'],
    ['zsh set -o CDABLE_VARS (Revizor k874 D1)', 'cd @W@ && set -o CDABLE_VARS && D=@ROOT@/store && cd D && cp @W@/x autonomy-config.json'],
    ['set -v (not on the list) after a cd', 'cd @W@ && set -v && D=@ROOT@/store && cd D && cp @W@/x autonomy-config.json'],
    ['zsh set -o no_cdable_vars spelling', 'cd @W@ && set -o No_CdAbLe_VaRs && D=@ROOT@/store && cd D && cp @W@/x autonomy-config.json'],
    ['set with a safe flag and an unknown option', 'cd @W@ && set -e -o cdablevars && D=@ROOT@/store && cd D && cp @W@/x autonomy-config.json'],
    ['a cd to a zsh named directory (Revizor k874 D2)', 'cd @W@ && q=@ROOT@/store && cd ~q && cp @W@/x autonomy-config.json'],
    ['a cd to a zsh named directory with a dot (Revizor k874 D2)', 'cd @W@ && q=@ROOT@/store && cd ~q/. && cp @W@/x autonomy-config.json'],
    ['a cd -P to a zsh named directory', 'cd @W@ && q=@ROOT@/store && cd -P ~q && cp @W@/x autonomy-config.json'],
    ['a first cd to a zsh named directory', 'q=@ROOT@/store; cd ~q && cp @W@/x autonomy-config.json'],
    ['zsh options array by an assigning expansion after a cd (Revizor k876 E1)', 'cd @W@ && : ${options[cdablevars]::=on} && D=@ROOT@/store && cd D && cp @W@/x autonomy-config.json'],
    ['zsh options array by echo with an assigning expansion (k876 E1)', 'cd @W@ && echo ${options[cdablevars]::=on} && D=@ROOT@/store && cd D && cp @W@/x autonomy-config.json'],
    ['zsh options array by print -v (k876 E1)', "cd @W@ && print -v 'options[cdablevars]' on && D=@ROOT@/store && cd D && cp @W@/x autonomy-config.json"],
    ['zsh options array by printf -v (k876 E1)', "cd @W@ && printf -v 'options[cdablevars]' on && D=@ROOT@/store && cd D && cp @W@/x autonomy-config.json"],
    ['zsh options array by read (k876 E1)', "cd @W@ && read 'options[cdablevars]' <<< on && D=@ROOT@/store && cd D && cp @W@/x autonomy-config.json"],
    ['zsh options array by an append (k876 E1)', 'cd @W@ && options+=(cdablevars on) && D=@ROOT@/store && cd D && cp @W@/x autonomy-config.json'],
    ['an assigning expansion of any name after a cd', 'cd @W@ && : ${X=1} && cp @W@/x autonomy-config.json'],
    ['typeset of the zsh options array after a cd', 'cd @W@ && typeset -A options && cp @W@/x autonomy-config.json'],
    ['a zsh named directory after cd -- (k876 E2)', 'cd @W@ && q=@ROOT@/store && cd -- ~q && cp @W@/x autonomy-config.json'],
    ['the zsh two-word cd (k876 E3)', 'cd @W@ && cd work Install/store && cp @W@/x autonomy-config.json'],
    ['the zsh two-word pushd (k876 E3)', 'cd @W@ && pushd work Install/store && cp @W@/x autonomy-config.json'],
    ['a zsh directory-stack cd -1', 'cd @W@ && cd -1 && cp @W@/x autonomy-config.json'],
    ['a zsh directory-stack cd +1', 'cd @W@ && cd +1 && cp @W@/x autonomy-config.json'],
    ['the options array set before the first cd', ': ${options[cdablevars]::=on}; D=@ROOT@/store && cd D && cp @W@/x autonomy-config.json'],
    ['print -v of the options array before the first cd', "print -v 'options[cdablevars]' on; D=@ROOT@/store && cd D && cp @W@/x autonomy-config.json"],
    ['HOME set by an assigning expansion before a cd to ~ (Marveen 20394)', ': ${HOME::=@ROOT@}; cd ~/store && cp @W@/x autonomy-config.json'],
    ['zsh autocd switched by set after a cd, then a bare folder name', 'cd @ROOT@ && set -o autocd && store && cp @W@/x autonomy-config.json'],
    ['print -v of HOME after a cd, then a cd to ~ (Marveen 20392 b, 20417)', 'cd @W@ && print -v HOME @ROOT@ && cd ~/store && cp @W@/x autonomy-config.json'],
    ['read of CDPATH after a cd (Marveen 20417)', 'cd @W@ && read CDPATH <<< @ROOT@ && cd store && cp @W@/x autonomy-config.json'],
    ['read -a after a cd (an array target)', 'cd @W@ && read -a A <<< x && cp @W@/x autonomy-config.json'],
    ['a name reference, then read of the plain name (Marveen 20417 1)', 'cd @W@ && typeset -n r=HOME && read r <<< @ROOT@ && cd ~/store && cp @W@/x autonomy-config.json'],
    ['a name reference whose target is built, then print -v', 'cd @W@ && H=HO && typeset -n r=${H}ME && print -v r @ROOT@ && cd ~/store && cp @W@/x autonomy-config.json'],
    ['declare -n before the first cd, then read', 'declare -n r=HOME; read r <<< @ROOT@; cd ~/store && cp @W@/x autonomy-config.json'],
    ['a name reference, then read into it, then a relative write (Marveen 20417 1)', 'cd @W@ && declare -n r=X && read r <<< 1 && cp @W@/x autonomy-config.json'],
    ['zsh glob-qualifier code with set (Revizor k877 F2)', "cd @W@ && echo *(e:'set -o cdablevars':) && D=@ROOT@/store && cd D && cp @W@/x autonomy-config.json"],
    ['zsh glob-qualifier function (+fn)', 'cd @W@ && echo *(+f) && D=@ROOT@/store && cd D && cp @W@/x autonomy-config.json'],
    ['glob-qualifier code before the first cd', "echo *(e:'set -T':); D=@ROOT@/store && cd D && cp @W@/x autonomy-config.json"],
    ['a combined printf -vHOME, then a bare cd (Revizor k877 F1)', "cd @W@ && printf -vHOME '%s' @ROOT@/store && cd && cp @W@/x autonomy-config.json"],
    ['a combined print -vHOME, then a cd to ~', 'cd @W@ && print -vHOME @ROOT@ && cd ~/store && cp @W@/x autonomy-config.json'],
    ['a combined printf -vCDPATH, then a relative cd', "cd @W@ && printf -vCDPATH '%s' @ROOT@ && cd store && cp @W@/x autonomy-config.json"],
    ['printf -vHOME before the first cd, then a bare cd (Revizor k877 F1)', "printf -vHOME '%s' @ROOT@/store; cd && cp @W@/x autonomy-config.json"],
    ['a set with options in a quoted argument (Marveen 20424 2: anywhere)', "cd @W@ && zsh_eval 'set -o cdablevars' && D=@ROOT@/store && cd D && cp @W@/x autonomy-config.json"],
    ['glob-qualifier code with an @ delimiter and setopt (Revizor k878f F3)', "cd @W@ && echo *(e@'setopt cdablevars'@) && D=@ROOT@/store && cd D && cp @W@/x autonomy-config.json"],
    ['glob-qualifier code with an _ delimiter (a word character zsh still takes)', 'cd @W@ && echo x(e_setopt\\ cdablevars_) && D=@ROOT@/store && cd D && cp @W@/x autonomy-config.json'],
    ['glob qualifier on a quoted word', "cd @W@ && echo \"x\"(e.'setopt cdablevars'.) && D=@ROOT@/store && cd D && cp @W@/x autonomy-config.json"],
    ['setopt in a quoted argument (Marveen 20433 2: anywhere)', "cd @W@ && zsh_eval 'setopt cdablevars' && D=@ROOT@/store && cd D && cp @W@/x autonomy-config.json"],
    ['a cd run by a glob-qualifier code, target hidden by :s (Revizor k879f G1)', "A=@ROOT@/placeholder; echo @W@/*(e@'cd ${A:s/placeholder/store/}'@); cp @W@/x autonomy-config.json"],
    ['the same after a grouped pattern', "A=@ROOT@/placeholder; echo @W@/(x|zz)(e@'cd ${A:s/placeholder/store/}'@); cp @W@/x autonomy-config.json"],
    ['the same after a number range', "A=@ROOT@/placeholder; echo @W@/<1-9>(e@'cd ${A:s/placeholder/store/}'@); cp @W@/x autonomy-config.json"],
    ['pushd in a glob-qualifier code', "A=@ROOT@/placeholder; echo @W@/*(e@'pushd ${A:gs/placeholder/store/}'@); cp @W@/x autonomy-config.json"],
    ['zsh nameref, then read', 'nameref r=HOME; read r <<< @ROOT@; cd ~/store && cp @W@/x autonomy-config.json'],
    ['a scalar read, then a cd to it (B9)', 'cd @W@ && read D <<< @ROOT@/store && cd $D && cp @W@/x autonomy-config.json'],
    ['an append to a plain array after a cd (Marveen 20392 c)', 'cd @W@ && a+=(1) && cp @W@/x autonomy-config.json'],
    ['builtin cd to a protected folder (zsh inventory 15; a develop gap)', 'builtin cd @ROOT@/store && cp @W@/x autonomy-config.json'],
    ['command cd to a protected folder (zsh inventory 15)', 'command cd @ROOT@/store && cp @W@/x autonomy-config.json'],
    ['command -p cd to a protected folder', 'command -p cd @ROOT@/store && cp @W@/x autonomy-config.json'],
    ['a variable holding a builtin', 'cd @W@ && E=eval; $E "cd @ROOT@/store"; cp @W@/x autonomy-config.json'],
    ['a variable holding a dot', 'cd @W@ && E=.; $E @W@/env.sh; cp @W@/x autonomy-config.json'],
    ['a program variable set twice', "cd @W@ && S='ssh h'; S=eval; $S 'cd @ROOT@/store'; cp @W@/x autonomy-config.json"],
    ['a program variable used before its assignment', "cd @W@ && $S 'cd @ROOT@/store'; S='ssh h'; cp @W@/x autonomy-config.json"],
    ['a program variable read from input', "cd @W@ && S='ssh h'; read S; $S @W@/env.sh; cp @W@/x autonomy-config.json"],
    ['a quoted variable holding a builtin', 'cd @W@ && E=eval; "$E" "cd @ROOT@/store"; cp @W@/x autonomy-config.json'],
    ['an array assignment in a subshell then a dot', 'cd @W@ && (K=(a b)); . @W@/env.sh; cp @W@/x autonomy-config.json'],
    ['a dot after done', 'cd @W@ && for f in a; do :; done; . @W@/env.sh; cp @W@/x autonomy-config.json'],
    ['an array assignment then a dot', 'cd @W@ && K=(a b); . @W@/env.sh; cp @W@/x autonomy-config.json'],
    ['a loop variable as the command word', 'cd @W@ && for e in eval; do $e "cd @ROOT@/store"; done; cp @W@/x autonomy-config.json'],
  ])('DENY: %s', (_n, c) => {
    expect(denied(c, work)).toBe(true)
  })
  it.each([
    ['an outside script after the cd', 'cd @W@ && bash @W@/x.sh && cp @W@/x autonomy-config.json'],
    ['an outside program after the cd', 'cd @W@ && python3 @W@/x.py && cp @W@/x autonomy-config.json'],
    ['mkdir after a variable cd', 'SV=@W@; cd $SV && mkdir -p n && cp @W@/x n/autonomy-config.json'],
    ['assignments after the cd', 'cd @W@ && A=1 B=2 && cp @W@/x autonomy-config.json'],
    ['a source with no write after it', 'cd @W@ && . @W@/env.sh && echo ok'],
    ['an assignment from a command substitution after the cd (a subshell)', 'cd @W@ && D=$(cat @W@/p.txt); cp @W@/x autonomy-config.json'],
    ['a loop over a command substitution after the cd', 'cd @W@ && for i in $(seq 1 3); do curl -s http://127.0.0.1:1/$i; done; cp @W@/x autonomy-config.json'],
    ['a test and kill after the cd', 'cd @W@ && pid=$(lsof -ti tcp:1); [ -n "$pid" ] && kill $pid; cp @W@/x autonomy-config.json'],
    ['a nested substitution with quotes in an assignment', 'cd @W@ && TO=$(python3 -c "import json;print(json.load(open(\'$D/t.json\'))[\'o\'])"); cp @W@/x autonomy-config.json'],
    ['a loop over literal programs as the command word', 'cd @W@ && for py in python3 /usr/bin/python3; do $py -I -B t.py fa 2>&1; done; cp @W@/x autonomy-config.json'],
    ['a quoted program path as the command word', 'cd @W@ && "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless x; cp @W@/x autonomy-config.json'],
    ['a case pattern before the step', 'cd @W@ && case "$D" in */scratchpad/bbtest.*) rm -rf "$D";; esac; cp @W@/x autonomy-config.json'],
    ['a loop over programs with a heredoc that assigns the same name', "cd @W@ && python3 - <<'EOF'\npy='x'\nEOF\nfor py in python3 /usr/bin/python3; do $py -I t.py 2>&1; done; cp @W@/x autonomy-config.json"],
    ['a nested loop over programs', 'cd @W@ && for t in pub hid; do for p in /usr/bin/python3 python3; do $p -I t.py $t; done; done; cp @W@/x autonomy-config.json'],
    ['the same loop over programs twice', 'cd @W@ && for p in python3; do $p a.py; done; for p in /usr/bin/python3; do $p b.py; done; cp @W@/x autonomy-config.json'],
    ['a loop body on its own lines', 'cd @W@ && for f in a b\ndo\n  echo $f\ndone; cp @W@/x autonomy-config.json'],
    ['a script under a literal directory variable', 'cd @W@ && S=/opt/tools; $S/run.sh > out.sh; cp @W@/x autonomy-config.json'],
    ['set -e after a cd', 'cd @W@ && set -e && cp @W@/x autonomy-config.json'],
    ['set -euo pipefail after a cd', 'cd @W@ && set -euo pipefail; cp @W@/x autonomy-config.json'],
    ['set -o pipefail and +x after a cd', 'cd @W@ && set -o pipefail; set +x; cp @W@/x autonomy-config.json'],
    ['set -o ERR_EXIT and +o no_pipefail spellings after a cd', 'cd @W@ && set -o ERR_EXIT; set +o no_pipefail; cp @W@/x autonomy-config.json'],
    ['set -- positional words after a cd', 'cd @W@ && set -- a b; cp @W@/x autonomy-config.json'],
    ['a cd to the home folder then back', 'cd ~ && cd @W@ && cp @W@/x autonomy-config.json'],
    // Marveen 20417: a read / print -v into a plain name cannot move a cd (a cd to it is unknown already, B9), so these pass
    ['echo and read after the cd (Marveen 20417)', 'cd @W@ && echo hi && read S < @W@/f && cp @W@/x autonomy-config.json'],
    ['a while-read loop after the cd (Marveen 20417)', 'cd @W@ && git status | while read l; do echo "$l"; done && cp @W@/x autonomy-config.json'],
    ['print -v of a plain name after a cd', 'cd @W@ && print -v X 1 && cp @W@/x autonomy-config.json'],
    ['set in prose after a cd', 'cd @W@ && echo "set up the build" && cp @W@/x autonomy-config.json'],
    ['a glob qualifier without code after a cd', 'cd @W@ && ls *(.) && cp @W@/x autonomy-config.json'],
    ['a combined printf -v into a plain name', "cd @W@ && printf -vX '%s' 1 && cp @W@/x autonomy-config.json"],
    ['a quoted python text with print(e.args) after a cd', 'cd @W@ && python3 -c "print(e.args)" && cp @W@/x autonomy-config.json'],
    ['a glob qualifier without code (om[1])', 'cd @W@ && print -l *(om[1]) && cp @W@/x autonomy-config.json'],
    ['an absolute write after a glob-qualifier code (the directory is unknown, the absolute target is not)', "cd @W@ && echo *(e@'true'@) && cp @W@/a @W@/b"],
    ['echo and printf after a cd', "cd @W@ && echo ok && printf '%s\\n' x && cp @W@/x autonomy-config.json"],
    ['cd -- to a literal folder', 'cd -- @W@ && cp @W@/x autonomy-config.json'],
    ['an absolute cd after a read', 'read X <<< 1; cd @W@ && cp @W@/x out.json'],
    ['a real quoted heredoc that sets the loop name in its body', "cd @W@ && python3 - <<'EOF'\np='a.py'\nEOF\nfor p in python3 /usr/bin/python3; do $p -I a.py; done; cp @W@/x autonomy-config.json"],
    ['done with a redirection', 'cd @W@ && for f in a b; do echo $f; done 2>/dev/null; cp @W@/x autonomy-config.json'],
    ['a group closed with a redirection', 'cd @W@ && { echo a; echo b; } > out.sh; cp @W@/x autonomy-config.json'],
    ['an array assignment', 'cd @W@ && K=(-i "$HOME/.ssh/k" -o IdentityAgent=none); ssh "${K[@]}" h true; cp @W@/x autonomy-config.json'],
    ['a literal program in a variable, unquoted', "cd @W@ && S='ssh -i k -o BatchMode=yes h'; $S cat /etc/x > x.py; cp @W@/x autonomy-config.json"],
    ['a literal program path in a variable, quoted', 'cd @W@ && C="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"; "$C" --headless x; cp @W@/x autonomy-config.json'],
    ['a quoted value with spaces and a backquoted value', 'cd @W@ && MSG="a b; c" && T=`date +%s` && cp @W@/x autonomy-config.json'],
    ['a substitution with && in an assignment', 'cd @W@ && for w in a b; do sfx=$([ $w = a ] && echo _a); echo $sfx; done; cp @W@/x autonomy-config.json'],
  ])('passes: %s', (_n, c) => {
    expect(allowed(c, work)).toBe(true)
  })
  it('stated limit: a function the command does not define (only an inherited BASH_FUNC_ could be one)', () => {
    expect(allowed('cd @W@ && g && cp @W@/x autonomy-config.json', work)).toBe(true)
  })
})
