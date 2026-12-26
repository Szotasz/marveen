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
