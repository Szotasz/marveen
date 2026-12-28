// UNREADCDWRITE1228 (card f1ac6069, follow-up of e211a07c v4d): a line the segmenter cannot read (a quoted substitution
// with quotes inside, `echo "$(echo '<<X')"`) went to a rough reading that did not follow a directory change. A cd whose
// target is built at run time, and a relative write of a protected file after it, passed (develop too). Now such a cd
// makes the commands after it be read at an unknown directory, as on a readable line: a command that may write and
// names a protected file is denied; a reader without a redirect, and a write of any other name, stay free.
// Review k906: a cd behind builtin / command, and a relative cd in a line that names CDPATH, count as unfollowed.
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
  base = realpathSync(mkdtempSync(join(tmpdir(), 'db-gate-unreadcd-')))
  root = join(base, 'Install')
  agentDir = join(root, 'agents', 'samu')
  work = join(base, 'work')
  for (const d of ['.claude', join('scripts', 'hooks'), 'store', join('agents', 'samu', '.claude-config')]) mkdirSync(join(root, d), { recursive: true })
  mkdirSync(work, { recursive: true })
  writeFileSync(join(root, '.claude', 'settings.json'), '{}')
  writeFileSync(join(root, 'store', 'autonomy-config.json'), '{}')
  writeFileSync(join(root, 'scripts', 'hooks', 'db-write-gate.mjs'), '')
  writeFileSync(join(work, 'x'), 'x')
})
afterAll(() => { rmSync(base, { recursive: true, force: true }) })

const MAIN = () => ({ root, subAgent: false, projectDir: root, configDir: join(homedir(), '.claude') })
const SUB = () => ({ root, subAgent: true, projectDir: agentDir, configDir: join(agentDir, '.claude-config') })
const fill = (s: string) => s.replaceAll('@ROOT@', root).replaceAll('@W@', work)
const decide = (command: string, cwd: string) => [
  gateDecision('Bash', { command: fill(command) }, { ...SUB(), cwd }),
  gateDecision('Bash', { command: fill(command) }, { ...MAIN(), cwd }),
]
const denied = (command: string, cwd = agentDir) => decide(command, cwd).every((d) => d.deny === true)
const allowed = (command: string, cwd = agentDir) => decide(command, cwd).every((d) => d.deny === false)

const U = `echo "$(echo '<<X')"` // the unreadable piece (Grafit 20354)
const U2 = `echo "$(git log -1 --format='%ad' $c)"` // the everyday unreadable reader

describe('UNREADCDWRITE1228: an unfollowed cd in an unreadable line, then a protected write', () => {
  const DENY: Array<[string, string]> = [
    ['cd to a substitution, cp', `cd "$(cat @W@/d)" && ${U} && cp @W@/x autonomy-config.json`],
    ['cd to a substitution, redirect only', `cd "$(cat @W@/d)"; ${U} > autonomy-config.json`],
    ['cd to a substitution, append redirect', `cd "$(cat @W@/d)"; ${U2} >> autonomy-config.json`],
    ['cd to a pieced substitution word', `cd "$(echo ../../st)ore" && ${U} && cp @W@/x autonomy-config.json`],
    ['cd to dirname plus a split quote', `cd "$(dirname @W@)/Install/st"ore && ${U} && cp @W@/x autonomy-config.json`],
    ['mv after the unfollowed cd', `cd "$(cat @W@/d)" && ${U} && mv @W@/x autonomy-config.json`],
    ['tee after the unfollowed cd', `cd "$(cat @W@/d)" && ${U} | tee autonomy-config.json`],
    ['dd of= after the unfollowed cd', `cd "$(cat @W@/d)" && ${U} && dd if=@W@/x of=autonomy-config.json`],
    ['pushd to a substitution', `pushd "$(cat @W@/d)" && ${U} && cp @W@/x autonomy-config.json`],
    ['popd, then a write', `pushd @W@ && ${U} && popd && cp @W@/x autonomy-config.json`],
    ['a bare cd (HOME), then a write', `cd && ${U} && cp @W@/x autonomy-config.json`],
    ['the settings file after an unfollowed cd', `cd "$(cat @W@/d)" && ${U} && cp @W@/x settings.json`],
    ['an unquoted substitution as the cd target', `cd $(cat @W@/d) && ${U} && cp @W@/x autonomy-config.json`],
    ['an unset variable as the cd target', `cd $F1_TARGET_DIR && ${U} && cp @W@/x autonomy-config.json`],
    ['zsh two-word cd', `cd @W@ store && ${U} && cp @W@/x autonomy-config.json`],
    ['a reader with a redirect after the unfollowed cd', `cd "$(cat @W@/d)" && ${U} && cat @W@/x > autonomy-config.json`],
    // review k906 B1: a literal cd behind builtin / command is not followed by the rough reading
    ['builtin cd to a literal protected dir', `builtin cd ../../store && ${U} && cp @W@/x autonomy-config.json`],
    ['command cd to a literal protected dir', `command cd ../../store && ${U} && cp @W@/x autonomy-config.json`],
    // review k906 B2: with CDPATH a relative target is looked up along it, not under the working directory
    ['export CDPATH, then a relative cd', `export CDPATH=@ROOT@; cd store && ${U} && cp @W@/x autonomy-config.json`],
    ['a CDPATH prefix on the cd', `CDPATH=@ROOT@ cd store && ${U} && cp @W@/x autonomy-config.json`],
    // review k906b, the general rule: a cd word is followed only bare, right after a separator, with no other word before it
    ['command -p cd to a literal protected dir', `command -p cd ../../store && ${U} && cp @W@/x autonomy-config.json`],
    ['an escaped \\cd', `\\cd ../../store && ${U} && cp @W@/x autonomy-config.json`],
    ['a quoted cd', `'cd' ../../store && ${U} && cp @W@/x autonomy-config.json`],
    ['a cd quoted in pieces', `"c"d ../../store && ${U} && cp @W@/x autonomy-config.json`],
    ['an alias for cd', `alias go=cd; go ../../store && ${U} && cp @W@/x autonomy-config.json`],
    ['zsh cdpath array', `cdpath=(@ROOT@); cd store && ${U} && cp @W@/x autonomy-config.json`],
    ['zsh typeset -a cdpath', `typeset -a cdpath; cdpath=(@ROOT@); cd store && ${U} && cp @W@/x autonomy-config.json`],
    ['a keyword before a literal cd into the protected dir', `if true; then cd ../../store && ${U} && cp @W@/x autonomy-config.json; fi`],
    ['an env prefix on the cd', `X=1 cd ../../store && ${U} && cp @W@/x autonomy-config.json`],
  ]
  for (const [name, cmd] of DENY) it(`denies: ${name}`, () => { expect(denied(cmd)).toBe(true) })

  const ALLOW: Array<[string, string]> = [
    ['the unreadable piece alone, a write elsewhere', `${U} && cp @W@/x y.json`],
    ['a literal cd to the work dir, a write there', `cd @W@ && ${U} && cp @W@/x y.json`],
    ['a literal cd, a redirect to a log', `cd @W@ && ${U2} > log.txt`],
    ['an unfollowed cd, a write of another name', `cd "$(cat @W@/d)" && ${U} && cp @W@/x y.json`],
    ['an unfollowed cd, a reader of the protected name', `cd "$(cat @W@/d)" && ${U} && cat autonomy-config.json`],
    ['an unfollowed cd, grep on the protected name', `cd "$(cat @W@/d)" && ${U2} | grep -c x autonomy-config.json`],
    ['an unfollowed cd, output to /dev/null', `cd "$(cat @W@/d)" && ${U} > /dev/null`],
    ['a cd word inside the echoed text', `echo "$(echo 'cd $X')" && cp @W@/x y.json`],
    ['the everyday loop', `cd @W@ && for c in a b; do echo "$(git log -1 --format='%ad' $c)"; done`],
    ['builtin cd, a write of another name', `builtin cd @W@ && ${U} && cp @W@/x y.json`],
    ['CDPATH, a relative cd, a write of another name', `export CDPATH=@ROOT@; cd store && ${U} && cp @W@/x y.json`],
    ['CDPATH, a relative cd, a reader of the protected name', `export CDPATH=@ROOT@; cd store && ${U} && cat autonomy-config.json`],
    ['a keyword before a literal cd to the work dir', `if true; then cd @W@ && ${U} && cp @W@/x y.json; fi`],
    ['a literal cd to the work dir, the protected NAME written there', `cd @W@ && ${U} && cp @W@/x autonomy-config.json`],
    ['a keyword, a literal cd to the work dir, the protected NAME written there', `if true; then cd @W@ && ${U} && cp @W@/x autonomy-config.json; fi`],
    ['cd as a part of a path or a longer word', `cd @W@ && ${U} && cp @W@/abcd /tmp/cd/y.json`],
  ]
  for (const [name, cmd] of ALLOW) it(`allows: ${name}`, () => { expect(allowed(cmd)).toBe(true) })
})
