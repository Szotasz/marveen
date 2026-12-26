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
