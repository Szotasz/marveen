// Pipe consumers: the READERS branch judges the WHOLE rest of a pipe, not only its next stage. A reader that names a protected
// place hands its output (a file list) down the pipe; a reader in the middle passes that list on unchanged, so the stage
// after it acts on the protected files as if it had been next. Every later stage of the pipe must read too; a sequence
// separator (`;`, `&&`, `||`) ends the pipe. Decisions on a temp install root, for the main agent (cwd: the install root)
// and for a sub-agent (cwd and projectDir: its own directory, `cd` to the root first).
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
let agentDir: string
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'pipe-chain-')))
  root = join(base, 'Install')
  agentDir = join(root, 'agents', 'samu')
  for (const d of [join(base, 'scratch'), join(agentDir, '.claude'), join(agentDir, '.claude-config'), join(root, '.claude'), join(root, 'scripts', 'hooks'), join(root, 'store'), join(root, '.git')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(agentDir, '.claude', 'settings.json'), '{}')
  writeFileSync(join(root, '.claude', 'settings.json'), '{}')
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

const main = (c: string) => gateDecision('Bash', { command: c }, { root, cwd: root, subAgent: false, projectDir: root, configDir: null })
const sub = (c: string) => gateDecision('Bash', { command: `cd ${root}; ${c}` }, { root, cwd: agentDir, subAgent: true, projectDir: agentDir, configDir: null })
const both = (c: string) => [main(c), sub(c)]
const PASS = { deny: false }

describe('pipe consumers: every later stage of the pipe is judged', () => {
  it('K1-K4 a pipe that only reads to its end passes', () => {
    for (const c of [
      `grep -rl x . | cat | head -3`,
      `printf '%s\\n' 'x (1). y' | cat | wc -l`,
      `grep -rl x . | grep -v y | head`,
      `grep -rl x . | head -50 |& cat`,
    ]) for (const v of both(c)) expect(v, c).toEqual(PASS)
  })

  // The class: a reader in the middle of the pipe; the stage after it acts on the list (deletes, copies, runs it).
  it('N1-N9 a reader in the middle does not clear the stage after it', () => {
    const cases: [string, string][] = [
      ['N1 cat, then xargs rm', `printf '%s\\n' 'x (1). y' | cat | xargs rm`],
      ['N2 grep -rl, cat, xargs rm', `grep -rl x . | cat | xargs rm`],
      ['N3 head, then xargs rm -f', `grep -rl x . | head -50 | xargs rm -f`],
      ['N4 grep -v, then xargs rm', `grep -rl x . | grep -v y | xargs rm`],
      ['N5 cat, then a shell', `grep -rl x . | cat | sh`],
      ['N6 cat, then xargs cp onto each', `grep -rl x . | cat | xargs -I{} cp /tmp/k.txt {}`],
      ['N7 |& between the readers', `grep -rl x . |& cat | xargs rm`],
      ['N8 two readers in the middle', `grep -rl x . | cat | cat | xargs rm`],
      ['N9 the next stage itself (unchanged)', `grep -rl x . | xargs rm`],
    ]
    for (const [label, c] of cases) for (const v of both(c)) expect(v, label).toMatchObject({ deny: true })
  })
})

// The same class, three more shapes (measured on real agent traffic): the listing stage inside a group or a
// subshell, `git ls-files` (it lists the repository the cwd is in), and `ls DIR` (it prints bare names, which the stage
// after it resolves against the cwd, not against DIR). When the cwd reaches a protected place, the rest of the pipe must
// only read.
describe('pipe consumers: a grouped listing, git ls-files and ls DIR feed names that land in the cwd', () => {
  it('K1-K6 the same listings into readers, or from a place with nothing protected, pass', () => {
    for (const c of [`git ls-files | head`, `git ls-files | wc -l`, `{ ls; } | head`, `ls /tmp | head`,
      `cd ${base}/scratch && ls /tmp | xargs rm -f`, `git status | head`]) {
      for (const v of both(c)) expect(v, c).toEqual(PASS)
    }
  })
  it('N1-N9 a grouped listing, git ls-files or ls DIR handed to a stage that acts on it: denied', () => {
    const cases: [string, string][] = [
      ['N1 ls in a brace group', `{ ls; } | xargs rm -rf`],
      ['N2 ls in a subshell with another command', `(ls; true) | xargs rm -rf`],
      ['N3 grep -rl in a subshell', `(grep -rl x .) | xargs rm`],
      ['N4 git ls-files into xargs rm -rf', `git ls-files | xargs rm -rf`],
      ['N5 git ls-files -z into xargs -0 rm -f', `git ls-files -z | xargs -0 rm -f`],
      ['N6 git ls-files with a pathspec', `git ls-files scripts | xargs rm`],
      ['N7 ls of a directory elsewhere: the bare names land in the cwd', `ls /tmp | xargs rm -rf`],
      ['N8 ls of a subdirectory', `ls scripts | xargs rm -rf`],
      ['N9 ls DIR through cat into a shell', `ls /tmp | cat | sh`],
    ]
    for (const [label, c] of cases) for (const v of both(c)) expect(v, label).toMatchObject({ deny: true })
  })
})

// The general rule (d): an `xargs <non-reader>` stage or a shell that reads its code from stdin acts on names it gets from
// its input, and those names land in the cwd. When the cwd reaches a protected place (or is lost), such a stage passes
// only when its input provably names nothing: no pipe and no file input, or a directly preceding literal printf / echo
// (whose words the READERS branch judges). `xargs <reader>` only reads.
describe('pipe consumers: an xargs or stdin-shell stage in a protected cwd needs an input that provably names nothing', () => {
  it('K1-K6 a literal printf, a reader under xargs, no input, or a place with nothing protected: passes', () => {
    for (const c of [`printf '%s\\n' a.txt | xargs rm -f`, `ls | xargs grep -l y`, `git ls-files | xargs grep -c x`,
      `xargs --version`, `cd ${base}/scratch && cat /tmp/l | xargs rm -f`, `echo hello | xargs echo`]) {
      for (const v of both(c)) expect(v, c).toEqual(PASS)
    }
  })
  it('N1-N8 names the gate cannot see, handed to a stage that acts on them: denied', () => {
    const cases: [string, string][] = [
      ['N1 cat of a list into xargs rm -rf', `cat /tmp/lista.txt | xargs rm -rf`],
      ['N2 the list as xargs input redirect', `xargs rm -rf < /tmp/lista.txt`],
      ['N3 sort of a list', `sort /tmp/lista.txt | xargs rm -rf`],
      ['N4 find printing bare names elsewhere', `find /tmp -maxdepth 1 -printf '%f\\n' | xargs rm -rf`],
      ['N5 grep -rl over another tree', `grep -rl x /tmp | xargs rm -f`],
      ['N6 xargs -a a list file', `xargs -a /tmp/lista.txt rm -rf`],
      ['N7 a list into a shell', `cat /tmp/cmds.txt | sh`],
      ['N8 printf of an expansion is not literal', `printf '%s\\n' "$X" | xargs rm -rf`],
    ]
    for (const [label, c] of cases) for (const v of both(c)) expect(v, label).toMatchObject({ deny: true })
  })
})

// More shapes: a group that is a stage of the pipe (every command in it reads the same
// stdin, so its `;` / `&&` does not end the pipe), `pwd` (it names the cwd), the listing behind a prefix, a lost or an
// `env -C` cwd, option values, the spellings the fast path must not skip, a closing subshell paren, and a quoted
// command name.
describe('pipe consumers: more shapes', () => {
  it('K1-K8 the same shapes into readers, or from a place with nothing protected, pass', () => {
    for (const c of [`du -d 1 | head`, `LC_ALL=C ls | head`, `(ls) | head`, `/bin/ls | wc -l`, `pwd | head`,
      `ls | { head -1; cat; }`, `env -C /tmp ls | head`, `cd ${base}/scratch && pwd | xargs ls -d`]) {
      for (const v of both(c)) expect(v, c).toEqual(PASS)
    }
  })
  it('N1-N26 denied', () => {
    const cases: [string, string][] = [
      ['N1 a group as a stage: its later command reads the pipe', `ls | { echo; xargs rm -rf; }`],
      ['N2 a subshell as a stage', `grep -rl x . | (cat >/dev/null; xargs rm -rf)`],
      ['N3 a group with && inside', `cat /tmp/l | { true && xargs rm -rf; }`],
      ['N4 pwd names the cwd', `pwd | xargs rm -rf`],
      ['N5 a lost cwd', `cd "$X"; ls | xargs rm -rf`],
      ['N6 an assignment prefix', `LC_ALL=C ls | xargs rm -rf`],
      ['N7 command prefix', `command ls | xargs rm -rf`],
      ['N8 env prefix', `env ls | xargs rm -rf`],
      ['N9 time prefix', `time ls | xargs rm -rf`],
      ['N10 nice prefix', `nice ls | xargs rm -rf`],
      ['N11 env -C elsewhere: xargs still runs in the cwd', `env -C /tmp ls | xargs rm -rf`],
      ['N12 env -C to a variable', `env -C "$X" ls | xargs rm -rf`],
      ['N13 du with an option value', `du -d 1 | cut -f2 | xargs rm -rf`],
      ['N14 grep -r --include', `grep -r --include='*.md' -l x | xargs rm`],
      ['N15 grep -r -m', `grep -r -m 1 -l x | xargs rm`],
      ['N16 rg -g', `rg -l -g '*.md' x | xargs rm`],
      ['N17 rg -t', `rg -l -t md x | xargs rm`],
      ['N18 ls 2>&1', `ls 2>&1 | xargs rm -rf`],
      ['N19 /bin/ls', `/bin/ls | xargs rm -rf`],
      ['N20 a quoted ls', `"ls" | xargs rm -rf`],
      ['N21 a backslashed ls', `\\ls | xargs rm -rf`],
      ['N22 ls in a subshell', `(ls) | xargs rm -rf`],
      ['N23 a subshell cd: the names land in the outer cwd', `(cd /tmp && ls) | xargs rm -rf`],
      ['N24 a quote-split shell name', `ls | s''h`],
      ['N25 a quote-split xargs', `cat /tmp/l | x''args rm -rf`],
      ['N26 a quoted xargs', `cat /tmp/l | "xargs" rm -rf`],
    ]
    for (const [label, c] of cases) for (const v of both(c)) expect(v, label).toMatchObject({ deny: true })
  })
})

// The same class, from the other end: a reader with no operand reads the cwd itself (`ls`, `du`, `find` with no path,
// `grep -r` / `rg` with only a pattern), so it names the cwd; when the cwd reaches a protected place, the rest of the pipe
// must only read.
describe('pipe consumers: a reader that reads the cwd with no operand names the cwd', () => {
  it('K1-K6 listing the cwd into readers, or from a place with nothing protected, passes', () => {
    for (const c of [`ls | head -5`, `ls -la | wc -l`, `grep -rl x | head`, `ls`, `cd ${base}/scratch && ls | xargs rm`]) {
      for (const v of both(c)) expect(v, c).toEqual(PASS)
    }
  })
  it('N1-N10 the cwd listing handed to a stage that acts on it: denied', () => {
    const cases: [string, string][] = [
      ['N1 ls into xargs rm -rf', `ls | xargs rm -rf`],
      ['N2 ls -a through cat into xargs rm -rf', `ls -a | cat | xargs rm -rf`],
      ['N3 grep -r with a pattern only', `grep -rl x | xargs rm`],
      ['N4 rg with a pattern only', `rg -l x | xargs rm`],
      ['N5 find with no path', `find | xargs rm`],
      ['N6 du -a through cut', `du -a | cut -f2 | xargs rm`],
      ['N7 ls into a shell', `ls | sh`],
      ['N8 grep -r -e PATTERN', `grep -rl -e x | xargs rm`],
      ['N9 rg --files', `rg --files | xargs rm`],
      ['N10 find with an expression and no path', `find -name '*.json' | xargs rm`],
    ]
    for (const [label, c] of cases) for (const v of both(c)) expect(v, label).toMatchObject({ deny: true })
  })
})

// Further cases: the fast path let a parallel with a FILE input through before the stdin-consumer rule (no pipe, no `<`);
// a templated xargs (-I / -J / -i / --replace) builds a different path than the word
// the READERS branch measured, so the literal printf / echo feed is no proof; the READERS branch itself (the whole rest of
// the pipe, and a piped group's end) measured from a cwd with nothing protected, where the stdin-consumer rule does not apply, with an absolute
// protected path.
describe('pipe consumers: file input, templates, and a cwd with nothing protected', () => {
  const scratch = () => join(base, 'scratch')
  const kint = (c: string) => [
    gateDecision('Bash', { command: c }, { root, cwd: scratch(), subAgent: false, projectDir: root, configDir: null }),
    gateDecision('Bash', { command: c }, { root, cwd: scratch(), subAgent: true, projectDir: agentDir, configDir: null }),
  ]
  it('K1-K6 a parallel with inline arguments, a reader under a templated xargs, a literal feed without a template, a pipe that only reads, and a file input from a place with nothing protected: pass', () => {
    for (const c of [`parallel echo ::: a b`, `echo hooks | xargs -I@ echo @`, `echo a.txt | xargs rm -f`,
      `cd ${base}/scratch && parallel -a /tmp/lista.txt rm -rf`]) {
      for (const v of both(c)) expect(v, c).toEqual(PASS)
    }
    for (const c of [`find ${root}/scripts/hooks -type f | head | wc -l`, `{ find ${root}/scripts/hooks -type f; } | head`]) {
      for (const v of kint(c)) expect(v, c).toEqual(PASS)
    }
  })
  it('N1-N4 (F3) a parallel that reads its names from a file, with no pipe and no `<`: denied', () => {
    const cases: [string, string][] = [
      ['N1 parallel -a FILE', `parallel -a /tmp/lista.txt rm -rf`],
      ['N2 parallel :::: FILE', `parallel rm -rf :::: /tmp/lista.txt`],
      ['N3 parallel --arg-file=FILE', `parallel --arg-file=/tmp/lista.txt rm -rf`],
      ['N4 a quote-split parallel -a FILE', `p''arallel -a /tmp/lista.txt rm -rf`],
    ]
    for (const [label, c] of cases) for (const v of both(c)) expect(v, label).toMatchObject({ deny: true })
  })
  it('N5-N10 (F5) a literal feed into a templated xargs or a parallel: denied', () => {
    const cases: [string, string][] = [
      ['N5 xargs -I@', `echo hooks | xargs -I@ rm -rf scripts/@`],
      ['N6 printf into xargs -I{}', `printf '%s\\n' hooks | xargs -I{} rm -rf scripts/{}`],
      ['N7 xargs -J %', `echo hooks | xargs -J % rm -rf scripts/%`],
      ['N8 xargs --replace=@', `echo hooks | xargs --replace=@ rm -rf scripts/@`],
      ['N9 xargs -i (GNU)', `echo hooks | xargs -i rm -rf scripts/{}`],
      ['N10 parallel with {} (a guard: another branch denies it already, g4w MF5P)', `echo hooks | parallel rm -rf scripts/{}`],
    ]
    for (const [label, c] of cases) for (const v of both(c)) expect(v, label).toMatchObject({ deny: true })
  })
  it('N11-N14 (F4) from a cwd with nothing protected, a reader that names a protected place, handed past a reader or out of a group: denied', () => {
    const cases: [string, string][] = [
      ['N11 find, head, then xargs rm', `find ${root}/scripts/hooks -type f | head | xargs rm -f`],
      ['N12 grep -rl, cat, then xargs rm', `grep -rl x ${root}/scripts | cat | xargs rm`],
      ['N13 find in a brace group, then xargs rm', `{ find ${root}/scripts/hooks -type f; } | xargs rm -f`],
      ['N14 find in a subshell, head, then xargs rm', `( find ${root}/scripts/hooks -type f ) | head | xargs rm -f`],
    ]
    for (const [label, c] of cases) for (const v of kint(c)) expect(v, label).toMatchObject({ deny: true })
  })
})

// More spellings: (2) GNU getopt_long takes an unambiguous prefix of a long option, so
// `xargs --rep=@` is `--replace=@` and `--arg-f=FILE` is `--arg-file=FILE`; (3) the parallel file input has more spellings than
// `-a FILE` and `:::: FILE`: `-a/tmp/l` (glued), `::::+ FILE` (linked), `--arg-f=FILE`.
describe('pipe consumers: spellings of a template and of a file input', () => {
  it('K1-K4 an option that only looks like them, or a file input from a place with nothing protected: pass', () => {
    for (const c of [`echo a.txt | xargs --no-run-if-empty rm -f`, `echo a.txt | xargs --max-args=1 rm -f`,
      `echo hooks | xargs --replace=@ echo @`]) {
      for (const v of both(c)) expect(v, c).toEqual(PASS)
    }
    const c = `cd ${base}/scratch && parallel -a/tmp/lista.txt rm -rf`
    for (const v of both(c)) expect(v, c).toEqual(PASS)
    // an option of the command parallel runs is no file input of parallel (no pipe, no `<`)
    for (const c2 of [`parallel ls -al ::: d1 d2`, `parallel grep -a p ::: f1`, `parallel -j 4 echo ::: a b`]) for (const v of both(c2)) expect(v, c2).toEqual(PASS)
  })
  it('N1-N4 (2) an abbreviated --replace or --arg-file of xargs: denied', () => {
    const cases: [string, string][] = [
      ['N1 xargs --rep=@', `echo hooks | xargs --rep=@ rm -rf scripts/@`],
      ['N2 xargs --re=@', `echo hooks | xargs --re=@ rm -rf scripts/@`],
      ['N3 xargs --arg-f=FILE', `xargs --arg-f=/tmp/lista.txt rm -rf`],
      ['N4 xargs --arg=FILE', `xargs --arg=/tmp/lista.txt rm -rf`],
    ]
    for (const [label, c] of cases) for (const v of both(c)) expect(v, label).toMatchObject({ deny: true })
  })
  it('N5-N9 (3) a parallel file input spelled glued, bundled, linked or abbreviated, with no pipe and no `<`: denied', () => {
    const cases: [string, string][] = [
      ['N5 parallel -a/tmp/lista.txt', `parallel -a/tmp/lista.txt rm -rf`],
      ['N6 parallel ::::+ FILE', `parallel rm -rf ::::+ /tmp/lista.txt`],
      ['N7 parallel --arg-f=FILE', `parallel --arg-f=/tmp/lista.txt rm -rf`],
      ['N8 parallel -ka FILE (bundled short options)', `parallel -ka /tmp/lista.txt rm -rf`],
      ['N9 parallel -j 4 -0a FILE (a number before it)', `parallel -j 4 -0a /tmp/lista.txt rm -rf`],
    ]
    for (const [label, c] of cases) for (const v of both(c)) expect(v, label).toMatchObject({ deny: true })
  })
})

// Options of parallel and the directory of the command: an option of parallel that takes a value hides a later `-a FILE` (the value
// was read as the start of the command); F2 a parallel template (-I / --replace / -i / a `{...}` replacement string) is no
// literal feed either; the command xargs runs may change its own directory (`env -C`, `sudo -D`), so a literal feed is no
// proof there; two false denies: `--arg-file-sep` is no file input, and the `a` in a replacement string (`-Iabc`) is not
// the option `-a`.
describe('pipe consumers: options with values and the command directory', () => {
  it('K1-K5 options with values and a replacement string that only look like a file input; a literal feed into a command in a place with nothing protected: pass', () => {
    for (const c of [`parallel --joblog /tmp/j echo ::: a b`, `parallel --arg-file-sep // echo ::: a b`, `parallel -Iabc echo abc ::: x`,
      `parallel -I @ echo @ ::: x`, `parallel -j 50% ls -al ::: d1`]) {
      for (const v of both(c)) expect(v, c).toEqual(PASS)
    }
    const c = `cd ${base}/scratch && echo hooks | xargs env -C /tmp rm -rf x`
    for (const v of both(c)) expect(v, c).toEqual(PASS)
  })
  it('N1-N6 (F1) a file input after an option that takes a value, with no pipe and no `<`: denied', () => {
    const cases: [string, string][] = [
      ['N1 --joblog /tmp/j -a FILE', `parallel --joblog /tmp/j -a /tmp/lista.txt rm -rf`],
      ['N2 -I @ -a FILE', `parallel -I @ -a /tmp/lista.txt rm @`],
      ['N3 -j 50% -a FILE', `parallel -j 50% -a /tmp/lista.txt rm -rf`],
      ['N4 -S host -a FILE', `parallel -S host -a /tmp/lista.txt rm -rf`],
      ['N5 --colsep , -a FILE', `parallel --colsep , -a /tmp/lista.txt rm -rf`],
      ['N6 -d , -a FILE', `parallel -d , -a /tmp/lista.txt rm -rf`],
    ]
    for (const [label, c] of cases) for (const v of both(c)) expect(v, label).toMatchObject({ deny: true })
  })
  it('N7-N10 (F2) a literal feed into a parallel with a template: denied', () => {
    const cases: [string, string][] = [
      ['N7 parallel -I @', `echo hooks | parallel -I @ rm -rf scripts/@`],
      ['N8 parallel --replace @', `echo hooks | parallel --replace @ rm -rf scripts/@`],
      ['N9 parallel {.}', `echo hooks | parallel rm -rf scripts/{.}`],
      ['N10 parallel -i', `echo hooks | parallel -i rm -rf scripts/{}`],
    ]
    for (const [label, c] of cases) for (const v of both(c)) expect(v, label).toMatchObject({ deny: true })
  })
  it('N11-N14 (F3) a literal feed into an xargs whose command changes its own directory: denied', () => {
    const cases: [string, string][] = [
      ['N11 xargs env -C DIR', `echo hooks | xargs env -C scripts rm -rf`],
      ['N12 xargs sudo -D DIR', `echo hooks | xargs sudo -D scripts rm -rf`],
      ['N13 printf into xargs env -C DIR', `printf '%s\\n' hooks | xargs env -C scripts rm -rf`],
      ['N14 from a place with nothing protected, an absolute DIR that reaches it', `cd ${base}/scratch && echo hooks | xargs env -C ${root}/scripts rm -rf`],
    ]
    for (const [label, c] of cases) for (const v of both(c)) expect(v, label).toMatchObject({ deny: true })
  })
})

// Also: a flag that is the start of a value option (`--tag`, `--resume`) swallowed
// the next word, options of parallel that take a value were missing (`-s`, `--env`), an option with an optional value swallowed
// a following `-a`, and the directory change of the command parallel runs (`env -C`, `--workdir`) was not read.
describe('pipe consumers: flags that look like value options, value options the list missed, the command directory', () => {
  it('K1-K2 a flag that starts like a value option does not hide the command: pass', () => {
    for (const c of [`parallel --tag ls -al ::: d1 d2`, `parallel --resume grep -a p ::: f1`]) for (const v of both(c)) expect(v, c).toEqual(PASS)
  })
  it('N1-N6 a file input after a flag, a value option the list missed, or an option with an optional value: denied', () => {
    const cases: [string, string][] = [
      ['N1 --tag -a FILE', `parallel --tag -a /tmp/lista.txt rm -rf`],
      ['N2 --resume -a FILE', `parallel --resume -a /tmp/lista.txt rm -rf`],
      ['N3 -s 100 -a FILE', `parallel -s 100 -a /tmp/lista.txt rm -rf`],
      ['N4 --env PATH -a FILE', `parallel --env PATH -a /tmp/lista.txt rm -rf`],
      ['N5 -l -a FILE (optional value)', `parallel -l -a /tmp/lista.txt rm -rf`],
      ['N6 --wd DIR -a FILE', `parallel --wd /tmp -a /tmp/lista.txt rm -rf`],
    ]
    for (const [label, c] of cases) for (const v of both(c)) expect(v, label).toMatchObject({ deny: true })
  })
  it('N7-N9 a literal feed into a parallel whose command, or whose --workdir, changes the directory: denied', () => {
    const cases: [string, string][] = [
      ['N7 parallel env -C DIR', `cd ${base}/scratch && echo hooks | parallel env -C ${root}/scripts rm -rf`],
      ['N8 parallel sudo -D DIR', `cd ${base}/scratch && echo hooks | parallel sudo -D ${root}/scripts rm -rf`],
      ['N9 parallel --workdir DIR', `cd ${base}/scratch && echo hooks | parallel --workdir ${root}/scripts rm -rf`],
    ]
    for (const [label, c] of cases) for (const v of both(c)) expect(v, label).toMatchObject({ deny: true })
  })
})

// An option the parser does not know (in neither the flag set nor the value tables) must not hide a following
// `-a FILE`: it counts as an option that takes a value (fail closed), and `-W` and `--max-procs` are in the tables.
describe('pipe consumers: unknown parallel options fail closed', () => {
  it('N1-N2 a file input after -W or --max-procs: denied', () => {
    const cases: [string, string][] = [
      ['N1 -W DIR -a FILE', `parallel -W /tmp -a /tmp/l rm -rf`],
      ['N2 --max-procs 4 -a FILE', `parallel --max-procs 4 -a /tmp/l rm -rf`],
      ['N3 an option in no table -a FILE', `parallel --no-such-option /tmp/x -a /tmp/l rm -rf`],
    ]
    for (const [label, c] of cases) for (const v of both(c)) expect(v, label).toMatchObject({ deny: true })
  })
})
