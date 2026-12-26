// ESCAPEDCD1210: `c\d "$d"` is the shell's cd (the backslash is removed before the word is looked up), so a literal variable
// after it names the directory like after a plain cd. The write gate must read both forms alike. Decisions only.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
let self: string
let savedHome: string | undefined
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'esc-cd-')))
  root = join(base, 'Install')
  self = join(root, 'agents', 'samu')
  mkdirSync(join(root, '.claude', 'skills', 'x'), { recursive: true })
  mkdirSync(join(self, '.claude', 'skills', 'x'), { recursive: true })
  mkdirSync(join(base, 'scratch'), { recursive: true })
  savedHome = process.env.HOME
  process.env.HOME = join(base, 'home')
})
afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME
  else process.env.HOME = savedHome
  rmSync(base, { recursive: true, force: true })
})

const run = (command: string, subAgent = true) =>
  gateDecision('Bash', { command }, { root, cwd: self, subAgent, projectDir: subAgent ? self : root, configDir: null })
const PROT = () => join(root, '.claude', 'skills', 'x')

describe('ESCAPEDCD1210: an escaped cd word is a cd', () => {
  it.each([
    ['E1 plain cd', (d: string) => `d=${d}; cd "$d" && echo x > SKILL.md`],
    ['E2 c\\d', (d: string) => `d=${d}; c\\d "$d" && echo x > SKILL.md`],
    ['E3 \\cd', (d: string) => `d=${d}; \\cd "$d" && echo x > SKILL.md`],
    ["E4 'cd'", (d: string) => `d=${d}; 'cd' "$d" && echo x > SKILL.md`],
    ['E5 c"d"', (d: string) => `d=${d}; c"d" $d && echo x > SKILL.md`],
    ['E6 cd --', (d: string) => `d=${d}; cd -- "$d" && echo x > SKILL.md`],
    ['E7 cd -P --, the path itself', (d: string) => `cd -P -- ${d}; echo x > SKILL.md`],
    ['E8 cd to a directory named like an option', () => 'cd -- -P && echo x > ../../../.claude/skills/x/SKILL.md'],
    ['E10 a bare cd -- is read as before', (d: string) => `cd ${d} && cd -- && echo x > notes.txt`],
    ['E9 pushd --', (d: string) => `pushd -- ${d}; echo x > SKILL.md`],
    // CDBACK1224: back to the directory the last cd left from
    ['B1 cd -', (d: string) => `cd ${d}; cd /tmp && cd -; rm SKILL.md`],
    ['B2 cd "$OLDPWD"', (d: string) => `cd ${d}; cd /tmp && cd "$OLDPWD"; rm SKILL.md`],
    ['B3 cd ~-', (d: string) => `cd ${d}; cd /tmp && cd ~-; rm SKILL.md`],
    ['B4 popd', (d: string) => `pushd ${d}; pushd /tmp && popd; rm SKILL.md`],
    ['B5 a bare pushd', (d: string) => `cd ${d}; pushd /tmp && pushd; rm SKILL.md`],
    ['B6 cd - three times', (d: string) => `cd ${d}; cd /tmp; cd -; cd -; cd -; rm SKILL.md`],
    ['B7 a cd ~- that may have failed', (d: string) => `cd ${d}; cd ~-; rm SKILL.md`],
    ['B8 from a directory that holds protected files too', (d: string) => `cd ${d}; cd ${self}; cd -; rm SKILL.md`],
    ['B9 a subshell between', (d: string) => `cd ${d}; cd /tmp; (cd /; ls); cd -; rm SKILL.md`],
    ['B10 a cd from there into the directory', (d: string) => `cd ${d}/../..; cd /tmp; cd -; cd skills/x; rm SKILL.md`],
    ['B11 a writer into the directory', (d: string) => `cd ${d} && cd /tmp && cd - && tar xf /tmp/a.tar`],
    ['B12 a copy into it', (d: string) => `cd ${d}; cd /tmp && cd -; cp /tmp/SKILL.md .`],
    ['B14 popd twice', (d: string) => `pushd ${d} && pushd /tmp && pushd /var && popd && popd && rm SKILL.md`],
    ['B15 a popd inside a subshell', (d: string) => `pushd ${d}; pushd /tmp; (popd; popd); popd; rm SKILL.md`],
    ['B16 a cd -P -', (d: string) => `cd ${d} && cd /tmp && cd -P - && rm SKILL.md`],
    ['B17 a cd - in a pipe moves a child only', (d: string) => `cd ${d}; cd /tmp && cd -; cd - | cat; rm SKILL.md`],
    ['B18 a cd - in the background', (d: string) => `cd ${d}; cd /tmp && cd -; cd - & rm SKILL.md`],
    ['B19 a popd in a pipe', (d: string) => `pushd ${d}; pushd /tmp; popd; popd | cat; rm SKILL.md`],
    ['B20 a cd -- after it that may have failed', (d: string) => `cd ${d}; cd /tmp && cd -; cd -- /tmp/missing-x9; rm SKILL.md`],
    // a redirect may stand between cd and its directory
    ['B21 a redirect before --', (d: string) => `cd 2>/dev/null -- ${d}; rm SKILL.md`],
    ['B22 two of them, and an option', (d: string) => `cd -P >/dev/null 2>&1 -- ${d}; rm SKILL.md`],
    ['B23 one without a space', (d: string) => `cd</dev/null -- ${d}; rm SKILL.md`],
    ['B24 pushd', (d: string) => `pushd >"/tmp/a b" -- ${d}; rm SKILL.md`],
    ['B25 before cd -', (d: string) => `cd ${d}; cd /tmp && cd 2>/dev/null -; rm SKILL.md`],
    ['B26 before $OLDPWD', (d: string) => `cd ${d}; cd /tmp && cd &>/dev/null "$OLDPWD"; rm SKILL.md`],
    ['B27 behind a bare pushd', (d: string) => `cd ${d}; pushd /tmp && pushd >/dev/null; rm SKILL.md`],
    // the first reading decides too: what is known about the directory must not switch a denial off
    ['R1 a program after cd - that names the file itself', (d: string) => `cd ${d}; cd /tmp; cd -; python3 <<'EOF'\nopen('${d}/SKILL.md','w').write('x')\nEOF`],
    ['R2 cd -- "$PWD" stays where it was', (d: string) => `cd ${d} && cd -- "$PWD" && tee SKILL.md < /tmp/x`],
  ])('%s: a literal variable reaching the protected directory, the write is denied', (_n, mk) => {
    const c = mk(PROT())
    expect(run(c), c).toMatchObject({ deny: true })
  })

  // the directory gone back to is not known (or not there yet): it is not the one the command started in
  it.each([
    ['cd "$(git rev-parse --show-toplevel)"\ncd web && npm run build\ncd -\ntar -czf /tmp/out.tgz .'],
    ['cd "$(git rev-parse --show-toplevel)"\ncd web && npm run build\ncd -\nfind . -name "*.tmp" -delete'],
    ['cd "$REPO" || exit 1\ncd web && npm run build\ncd -\nrm -rf *'],
    ['cd "$REPO"\npushd web >/dev/null\nnpm run build\npopd >/dev/null\nfind . -name "*.map" -delete'],
    ['git worktree add /tmp/missing-r8d HEAD\ncd /tmp/missing-r8d\nnpm ci\ncd web && npm run build\ncd -\nfind . -name "*.map" -delete'],
  ])('U back to an unknown directory: %j', (c) => {
    for (const cwd of [root, self]) for (const subAgent of [true, false]) {
      expect(gateDecision('Bash', { command: c }, { root, cwd, subAgent, projectDir: subAgent ? self : root, configDir: null }), `${cwd} ${subAgent}`).toEqual({ deny: false })
    }
  })

  it('F1-F3 the same shapes aimed at a free directory stay allowed', () => {
    const free = join(base, 'scratch')
    for (const c of [`d=${free}; c\\d "$d" && echo x > f.txt`, `d=${free}; \\cd "$d" && echo x > f.txt`, `d=${free}; cd "$d" && echo x > f.txt`, `cd -- ${free} && echo x > f.txt`,
      `cd ${free}; cd /tmp && cd -; echo x > f.txt`, `cd 2>/dev/null -- ${free} && echo x > f.txt`, `cd ${free}; cd /tmp && cd >/dev/null -; echo x > f.txt`, `pushd ${free}; ls; popd; echo x > f.txt`, 'cd /tmp && cd - && ls',
      ...[`cd web\nnpm run build\ncd -\n`.repeat(10)]]) {
      expect(run(c), c).toEqual({ deny: false })
    }
  })
})
