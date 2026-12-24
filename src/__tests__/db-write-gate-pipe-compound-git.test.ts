// Two shapes where the pipe-consumer reader logic allows what the base gate denies (security review of the pipe-consumer PR):
// (1) a pipe into an `if` / `while` / `until` compound: the compound's condition (`true`, `test 1`, `[ 1 ]`) is judged as the
//     stage and the consumer inside the body is not judged as piped, although bash gives the body the pipe as its stdin;
// (2) `xargs git <safe subcommand>` with a global option before the subcommand (`-c core.fsmonitor=...` runs a program).
// The reader names a protected place (`.` is the install root). Decisions on a temp install root, for the main agent (cwd: the
// install root) and a sub-agent (`cd` to the root first). Every row is judged; the failing rows are listed together.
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
  base = realpathSync(mkdtempSync(join(tmpdir(), 'pipe-compound-')))
  root = join(base, 'Install')
  agentDir = join(root, 'agents', 'samu')
  for (const d of [join(base, 'scratch'), join(agentDir, '.claude'), join(agentDir, '.claude-config'), join(root, '.claude'), join(root, 'scripts', 'hooks'), join(root, 'store'), join(root, '.git')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(agentDir, '.claude', 'settings.json'), '{}')
  writeFileSync(join(root, '.claude', 'settings.json'), '{}')
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

const main = (c: string) => gateDecision('Bash', { command: c }, { root, cwd: root, subAgent: false, projectDir: root, configDir: null })
const sub = (c: string) => gateDecision('Bash', { command: `cd ${root}; ${c}` }, { root, cwd: agentDir, subAgent: true, projectDir: agentDir, configDir: null })
// the rows whose verdict is not the wanted one, as "label (main|sub)", joined so the whole list shows in a failure
const wrong = (rows: [string, string][], deny: boolean) => {
  const bad: string[] = []
  for (const [label, c] of rows) {
    if (main(c).deny !== deny) bad.push(`${label} (main)`)
    if (sub(c).deny !== deny) bad.push(`${label} (sub)`)
  }
  return bad.join(', ')
}

describe('a pipe into a compound command: its body reads the pipe as stdin', () => {
  it('C1-C9 a consumer inside an if / while / until / case / for body after a named listing is denied', () => {
    expect(wrong([
      ['C1 if true', `grep -rl x . | if true; then xargs rm; fi`],
      ['C2 if test 1', `grep -rl x . | if test 1; then xargs rm; fi`],
      ['C3 if [ 1 ]', `grep -rl x . | if [ 1 ]; then xargs rm; fi`],
      ['C4 while true', `grep -rl x . | while true; do xargs rm; done`],
      ['C5 until false', `grep -rl x . | until false; do xargs rm; done`],
      ['C6 case', `grep -rl x . | case x in x) xargs rm;; esac`],
      ['C7 for', `grep -rl x . | for i in 1; do xargs rm; done`],
      ['C8 a reader in the middle, then if', `grep -rl x . | cat | if true; then xargs rm; fi`],
      ['C9 a shell in the body', `grep -rl x . | if true; then sh; fi`],
    ], true)).toBe('')
  })
  it('C10-C16 the same compounds after a bare `ls` (the cwd listing) are denied', () => {
    expect(wrong([
      ['C10 if true', `ls | if true; then xargs rm; fi`],
      ['C11 while true', `ls | while true; do xargs rm; done`],
      ['C12 until false', `ls | until false; do xargs rm; done`],
      ['C13 for', `ls | for i in 1; do xargs rm; done`],
      ['C14 case', `ls | case x in x) xargs rm;; esac`],
      ['C16 a later case arm', `ls | case x in a) true;; x) xargs rm;; esac`],
      ['C15 nested if in a while', `ls | while true; do if true; then xargs rm; fi; done`],
    ], true)).toBe('')
  })
  it('A1-A4 a reader that names a protected place by an absolute path, run from a directory with nothing protected, then a compound', () => {
    const from = (c: string) => gateDecision('Bash', { command: c }, { root, cwd: join(base, 'scratch'), subAgent: false, projectDir: root, configDir: null })
    const bad = [
      ['A1 if true', `grep -rl x ${root}/scripts | if true; then xargs rm; fi`],
      ['A2 while true', `grep -rl x ${root}/scripts | while true; do xargs rm; done`],
      ['A3 until false', `grep -rl x ${root}/scripts | until false; do xargs rm; done`],
      ['A4 control: the next stage itself', `grep -rl x ${root}/scripts | xargs rm`],
    ].filter(([, c]) => !from(c).deny).map(([l]) => l)
    expect(bad.join(', ')).toBe('')
  })
  it('K1-K3 compounds that only read, or without a listing in front, or from a place with nothing protected, pass', () => {
    expect(wrong([
      ['K1 no pipe', `if true; then echo ok; fi`],
      ['K3 no listing', `echo a | if true; then cat; fi`],
    ], false)).toBe('')
  })
})

describe('xargs git: a global option before the subcommand is no reader', () => {
  it('G1-G5 xargs git with -c / --config-env before a safe subcommand, after a named listing, is denied', () => {
    expect(wrong([
      ['G1 -c core.fsmonitor', `grep -rl x . | xargs git -c core.fsmonitor=/tmp/x.sh status`],
      ['G2 -c core.pager', `grep -rl x . | xargs git -c core.pager=/tmp/x.sh ls-files`],
      ['G3 --config-env', `grep -rl x . | xargs git --config-env=core.fsmonitor=XV status`],
      ['G4 two options', `grep -rl x . | xargs git -C . -c core.fsmonitor=/tmp/x.sh status`],
      ['G5 listing in the middle', `grep -rl x . | cat | xargs git -c core.fsmonitor=/tmp/x.sh status`],
    ], true)).toBe('')
  })
  it('G6 the same after a bare `ls` is denied', () => {
    expect(wrong([['G6 -c core.fsmonitor', `ls | xargs git -c core.fsmonitor=/tmp/x.sh status`]], true)).toBe('')
  })
  it('K4-K6 xargs git with a safe subcommand and no global option still passes', () => {
    expect(wrong([
      ['K4 status', `ls | xargs git status`],
      ['K5 rev-parse', `ls | xargs git rev-parse`],
      ['K6 ls-files', `grep -rl x . | xargs git ls-files`],
    ], false)).toBe('')
  })
})

// A command whose quoting does not resolve (a quoted substitution with an expansion inside) is read roughly; a pipe
// consumer in it fails closed when the cwd reaches a protected place, and passes from a place with nothing protected.
describe('an unsplittable command with a pipe consumer: the rough reading fails closed', () => {
  const FEED = `echo "$(git log -1 --format='%ad' $c)"`
  const at = (cwd: string, c: string) => gateDecision('Bash', { command: c }, { root, cwd, subAgent: false, projectDir: root, configDir: null })
  it('U1-U3 a consumer after the unsplittable feed is denied in the install root', () => {
    expect(wrong([
      ['U1 xargs rm', `${FEED} | xargs rm`],
      ['U2 xargs rm -f', `${FEED} | xargs rm -f`],
      ['U3 a shell reading stdin', `${FEED} | sh`],
    ], true)).toBe('')
  })
  it('U4 the same from a directory with nothing protected passes; a plain reader after the feed passes', () => {
    expect(at(join(base, 'scratch'), `${FEED} | xargs rm`).deny).toBe(false)
    expect(wrong([['U5 reader', `${FEED} | cat`]], false)).toBe('')
  })
})

// Delta of the first review round: a compound that fused or hid its opener, a case arm that is not `PATTERN)`, and a closing
// `done` / `fi` / `esac` that carries the input redirection of the whole compound.
describe('a group around a loop: the loop must not close the group', () => {
  it('D1-D13 a consumer after a loop inside a piped group or subshell is denied', () => {
    expect(wrong([
      ['D1 while in a group', `ls | { while false; do :; done; xargs rm; }`],
      ['D2 time while', `ls | { time while false; do :; done; xargs rm -rf; }`],
      ['D3 for((', `ls | { for((i=0;i<1;i++)); do :; done; xargs rm -rf; }`],
      ['D4 two openers fused', `ls | { while if true; then true; fi; do :; done; xargs rm -rf; }`],
      ['D5 subshell', `ls | ( while false; do :; done; xargs rm -rf )`],
      ['D6 time -p until', `ls | { time -p until false; do break; done; xargs rm; }`],
      ['D7 select', `ls | { select i in a; do break; done; xargs rm; }`],
      ['D8 time while, no group', `ls | time while true; do xargs rm; break; done`],
      ['D9 time -p until, no group', `ls | time -p until false; do xargs rm; break; done`],
      ['D10 fused openers, no group', `ls | while if true; then true; fi; do xargs rm; break; done`],
      ['D11 a stray fi in the group', `ls | { fi; xargs rm; }`],
      ['D12 while( touching the paren', `ls | { while(false); do :; done; xargs rm; }`],
      ['D13 if( touching the paren', `ls | { if(true); then :; fi; xargs rm; }`],
    ], true)).toBe('')
  })
  it('K11-K13, K17 a reader after the loop, or a consumer after the group has ended, passes', () => {
    expect(wrong([
      ['K11 reader after the loop', `ls | { while false; do :; done; cat; }`],
      ['K13 no input at all', `while true; do xargs rm; break; done`],
      ['K17 a reader after while(', `ls | { while(false); do :; done; cat; }`],
    ], false)).toBe('')
  })
})

describe('a case arm: a space, a quote, a `(` or a pattern list in front of the command', () => {
  it('E1-E15 a consumer in the arm of a piped case is denied', () => {
    expect(wrong([
      ['E1 space before )', `ls | case x in x ) xargs rm -rf;; esac`],
      ['E2 quoted pattern with a space', `ls | case x in "a b") xargs rm -rf;; esac`],
      ['E3 quoted case word', `ls | case "a b" in *) xargs rm -rf;; esac`],
      ['E4 a later arm opens with (', `ls | case x in (a) true;; (x) xargs rm -rf;; esac`],
      ['E5 the first arm opens with (', `ls | case x in (x) xargs rm -rf;; esac`],
      ['E6 a pattern list', `ls | case x in a | b) true;; x) xargs rm -rf;; esac`],
      ['E7 single-quoted pattern, space before )', `ls | case x in 'a b' ) xargs rm -rf;; esac`],
      ['E8 a shell in the arm', `ls | case x in "a b") sh;; esac`],
      ['E9 a later quoted arm', `ls | case x in a) true;; "b c") xargs rm -rf;; esac`],
      ['E11 ;& falls through into a ( arm', `ls | case x in a) true;& (x) xargs rm -rf;; esac`],
      ['E12 ;& falls through into a plain arm', `ls | case x in a) true;& x) xargs rm -rf;; esac`],
      ['E13 ;;& continues with a ( arm', `ls | case x in a) true;;& (x) xargs rm -rf;; esac`],
      ['E14 a ) inside a double-quoted pattern', `ls | case x in ")") xargs rm -rf;; esac`],
      ['E15 a ) inside a single-quoted pattern', `ls | case x in 'a)b') xargs rm -rf;; esac`],
      ['E10 a substitution in the case word', `ls | case $(echo a) in x) xargs rm -rf;; esac`],
    ], true)).toBe('')
  })
  it('K14-K15 an arm that only reads, and a consumer after esac, pass', () => {
    expect(wrong([
      ['K15 quoted pattern, reader', `ls | case x in "a b" ) cat;; esac`],
    ], false)).toBe('')
  })
})

describe('a loop or an if with the input redirection on its closing word', () => {
  it('H1-H6 a consumer in the body reads the redirected file', () => {
    expect(wrong([
      ['H1 while ... done < file', `while true; do xargs rm -rf; break; done < /tmp/lista`],
      ['H2 for ... done < file', `for i in 1; do xargs rm -rf; done < /tmp/lista`],
      ['H3 if ... fi < file', `if true; then xargs rm -rf; fi < /tmp/lista`],
      ['H4 case ... esac < file', `case x in x) xargs rm -rf;; esac < /tmp/lista`],
      ['H5 here-string', `until false; do xargs rm -rf; break; done <<< "a b"`],
      ['H6 process substitution', `while true; do xargs rm; break; done < <(cat /tmp/l)`],
    ], true)).toBe('')
  })
  it('K16 a body that only reads passes', () => {
    expect(wrong([['K16 reader in the body', `while true; do cat; break; done < /tmp/lista`]], false)).toBe('')
  })
})

// Delta of the second review round: a compound opened behind a case arm's pattern, a later arm or an arm command the reader
// did not take apart (a concatenated-quote pattern, a subshell or brace group as the command), and a `do` / `then` / `else` /
// `elif` that touches its `(`.
describe('a compound or group inside a case arm', () => {
  it('R1-R5 a compound opened right after the arm pattern ends with its own fi / done / esac', () => {
    expect(wrong([
      ['R1 if after the pattern', `ls | case x in y) if :; then :; fi;; x) xargs rm -rf;; esac`],
      ['R2 the case inside a while', `ls | while true; do case x in y) if :; then :; fi;; esac; xargs rm -rf; break; done`],
      ['R3 for after the pattern', `ls | case x in y) for i in 1; do :; done;; x) xargs rm;; esac`],
      ['R4 while after the pattern', `ls | case x in y) while false; do :; done;; x) xargs rm;; esac`],
      ['R5 a case in an arm', `ls | case x in y) case a in b) true;; esac;; x) xargs rm;; esac`],
    ], true)).toBe('')
  })
  it('R6-R11 an arm whose pattern is quoted in pieces, or whose command is a subshell or a brace group', () => {
    expect(wrong([
      ['R6 x"" pattern', `ls | case x in y) true;; x"") xargs rm -rf;; esac`],
      ['R7 "a"b pattern', `ls | case x in y) true;; "a"b) xargs rm -rf;; esac`],
      ['R8 subshell as the command', `ls | case x in x) (xargs rm -rf);; esac`],
      ['R9 brace group as the command', `ls | case x in x) { xargs rm; };; esac`],
      ['R10 subshell in a later arm', `ls | case x in y) true;; x) (xargs rm -rf);; esac`],
      ["R11 x'' pattern", `ls | case x in y) true;; x'') xargs rm -rf;; esac`],
    ], true)).toBe('')
  })
  it('K18-K20 the same shapes with a reader, or a consumer after esac, pass', () => {
    expect(wrong([
      ['K19 a subshell with a reader', `ls | case x in x) (cat);; esac`],
      ['K20 a brace group with a reader', `ls | case x in x) { cat; };; esac`],
    ], false)).toBe('')
  })
})

describe('a do / then / else / elif that touches its (', () => {
  it('R12-R15 a consumer in the subshell is denied', () => {
    expect(wrong([
      ['R12 then(', `ls | if true; then(xargs rm -rf); fi`],
      ['R13 do(', `ls | while :; do(xargs rm -rf); break; done`],
      ['R14 else(', `ls | if false; then :; else(sh); fi`],
      ['R15 elif( and then(', `ls | if false; then :; elif(true); then(xargs rm); fi`],
    ], true)).toBe('')
  })
  it('K21-K24 a reader there, and a group that closes before the consumer, pass', () => {
    expect(wrong([
      ['K21 then( with a reader', `ls | if true; then(cat); fi`],
      ['K24 a group around a while(', `ls | { while(false); do :; done; cat; }`],
    ], false)).toBe('')
  })
})

// The fail-closed rule (decided after two review rounds, read on the parsed segments after the third): in a cwd that reaches a
// protected place (or with a cd in the line) a line is denied when a stage the pipe feeds STARTS with a compound command, a
// subshell or a group, and that stage or a later segment RUNS a pipe consumer (xargs, gxargs, parallel, a shell that reads its
// code from stdin), without reading where the compound ends. Quoted text, comments and heredoc bodies are no opener and no
// consumer. These lines were `pass` rows of the finer reading (K2, K7, K9, K10, K12, K14, K18, K22, K23 of the earlier rounds);
// they are accepted false denials now, named one by one.
describe('FAILCLOSED: pipe, compound or group after it, consumer', () => {
  it('FD1, FD2, FD4-FD10 the former pass rows that the rule denies (accepted false denials)', () => {
    expect(wrong([
      ['FD1 (was K2) cd to a place with nothing protected, then a piped if', `cd ${base}/scratch && ls /tmp | if true; then xargs rm -f; fi`],
      ['FD2 (was K7) the if ends before the consumer', `ls | if true; then cat; fi; xargs rm`],
      ['FD4 (was K9) the loop ends before the consumer', `ls | while true; do cat; done; xargs rm`],
      ['FD5 (was K10) the case ends before the consumer', `ls | case x in x) cat;; esac; xargs rm`],
      ['FD6 (was K12) the group ended', `ls | { time while false; do :; done; }; xargs rm`],
      ['FD7 (was K14) readers in the arms, consumer after esac', `ls | case x in (x) cat;; (y) true;; esac; xargs rm`],
      ['FD8 (was K18) a consumer after esac', `ls | case x in y) if :; then :; fi;; x) cat;; esac; xargs rm`],
      ['FD9 (was K22) while( does not leak its paren', `ls | { while(false); do :; done; }; xargs rm`],
      ['FD10 (was K23) if( does not leak its paren', `ls | { if(true); then :; fi; }; xargs rm`],
    ], true)).toBe('')
  })
  it('FD12-FD21 the fed compound has ended, a consumer after it (time, !, a case arm, the code of a case arm, a group): the rule alone denies', () => {
    expect(wrong([
      ['FD12 time in front of the fed loop', `ls | time while true; do cat; done; xargs rm`],
      ['FD13 ! in front of the fed if', `ls | ! if true; then cat; fi; xargs rm`],
      ['FD14 the consumer in the first arm of a later case', `ls | if true; then cat; fi; case x in x) xargs rm;; esac`],
      ['FD15 the consumer in a later arm of a later case', `ls | if true; then cat; fi; case x in y) :;; x) xargs rm;; esac`],
      ['FD16 the consumer in a later brace group', `ls | if true; then cat; fi; { xargs rm; }`],
      ['FD17 the consumer in a later subshell', `ls | while true; do cat; done; (xargs rm)`],
      ['FD18 eval code in the first arm of a later case', `ls | if true; then cat; fi; case x in x) eval 'xargs rm';; esac`],
      ['FD19 env -S code in the first arm of a later case', `ls | if true; then cat; fi; case x in x) env -S 'xargs rm';; esac`],
      ['FD20 eval code in a later arm of a later case', `ls | if true; then cat; fi; case x in y) :;; x) eval 'xargs rm';; esac`],
      ['FD21 env -S code in a later arm of a later case', `ls | if true; then cat; fi; case x in y) :;; x) env -S 'xargs rm';; esac`],
    ], true)).toBe('')
  })
  it('S1-S6 the shapes of the second review round that the finer reading missed (F5, F8) are denied', () => {
    expect(wrong([
      ['S1 F5 done<list', `while true; do xargs rm -rf; break; done<lista`],
      ['S2 F5 done</tmp/list', `while true; do xargs rm -rf; break; done</tmp/lista`],
      ['S3 F5 fi<list', `if true; then xargs rm -rf; fi<lista`],
      ["S4 F8 'a\\') pattern", "ls | case x in 'a\\') xargs rm -rf;; esac"],
      ["S5 F8 'a\\'b) pattern", "ls | case x in 'a\\'b) xargs rm -rf;; esac"],
      ['S6 F5 esac<list', `case x in x) xargs rm -rf;; esac<lista`],
    ], true)).toBe('')
  })
  it('FC1-FC12 every opener and every consumer word of the rule, in the install root', () => {
    expect(wrong([
      ['FC1 case', `ls | case x in x) :;; esac; xargs rm`],
      ['FC2 if', `ls | if :; then :; fi; xargs rm`],
      ['FC3 while', `ls | while :; do :; done; xargs rm`],
      ['FC4 until', `ls | until :; do :; done; xargs rm`],
      ['FC5 for', `ls | for i in 1; do :; done; xargs rm`],
      ['FC6 select', `ls | select i in 1; do :; done; xargs rm`],
      ['FC7 subshell', `ls | ( : ); xargs rm`],
      ['FC8 brace group', `ls | { :; }; xargs rm`],
      ['FC9 gxargs', `ls | { :; }; gxargs rm`],
      ['FC10 parallel', `ls | { :; }; parallel rm`],
      ['FC11 a shell', `ls | { :; }; bash`],
      ['FC12 a pipe |& and a path to the consumer', `ls |& { :; }; /usr/bin/xargs rm`],
    ], true)).toBe('')
  })
  it('FC13-FC15 every stdin shell, a consumer right behind a paren, and a consumer inside quotes', () => {
    const shells = ['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'mksh', 'fish', 'csh', 'tcsh']
    expect(wrong([
      ...shells.map((n): [string, string] => [`FC13 ${n}`, `ls | { :; }; ${n}`]),
      ['FC14 a consumer behind (', `ls | (xargs rm)`],
      ['FC15 a consumer inside quotes', `ls | { :; }; sh -c 'xargs rm'`],
    ], true)).toBe('')
  })
  it('P1-P16 the shapes the pipe does not feed, or text that only looks like an opener or a consumer, pass', () => {
    expect(wrong([
      ['P1 (was FD3) an if after the pipe has ended is not fed by it', `ls | cat; if true; then xargs rm; fi`],
      ['P2 (was FC16) xargs running a reader in a fed subshell', `ls | (xargs git status)`],
      ['P3 (was FC17) the consumer is before the first pipe', `xargs git status | { :; }`],
      ['P4 awk braces in quotes', `ls | awk '{ print $1 }' | xargs cat`],
      ['P5 a paren in a grep pattern', `git diff --name-only | xargs grep -n 'foo('`],
      ['P6 for as a grep argument', `ls | xargs grep -n for`],
      ['P7 an opener and a consumer in a comment', `ls | cat # if (x) then xargs rm`],
      ['P8 a heredoc body', "cat <<'EOF' | grep x\nif (a) { xargs rm; }\nEOF"],
      ['P9 inline python code', `git log --oneline | head -5 | python3 -c "if True: print('xargs rm')"`],
      ['P10 a shell running a script in a fed loop', `ls | while read f; do bash ./check.sh "$f"; done`],
      ['P11 a shell running a script in a fed if', `ls | if true; then sh scripts/x.sh; fi`],
      ['P12 a quoted opener word', `ls | echo 'if (' | xargs cat`],
      ['P13 a loop the pipe does not feed', `ls | head -1; for f in a b; do echo $f; done | xargs echo`],
      ['P14 keywords in a grep pattern', `git log --oneline | grep -E 'while|case' | head`],
      ['P15 a sed script with braces', `ls | sed -n '/x/{p;q}' | xargs cat`],
      ['P16 a quoted consumer word after a fed group', `ls | { cat; }; echo "xargs rm"`],
    ], false)).toBe('')
  })
  it('D1-D16 a consumer run by the fed compound, or by a segment after it, is denied', () => {
    expect(wrong([
      ['D1 a fed while', `ls | while read f; do xargs rm; done`],
      ['D2 bash -c running xargs in a fed if', `ls | if true; then bash -c 'xargs rm -rf'; fi`],
      ['D3 an escaped xargs in a fed group', `ls | { \\xargs rm -rf; }`],
      ['D4 a stdin shell in a fed subshell', `ls | (sh)`],
      ['D5 bash -s in a fed loop', `ls | while :; do bash -s; done`],
      ['D6 a consumer after the fed compound', `ls | if true; then cat; fi; xargs rm`],
      ['D7 time in front of the fed while', `ls | time while read f; do xargs rm; done`],
      ['D8 ! in front of the fed if', `ls | ! if true; then xargs rm; fi`],
      ['D9 an env wrapper', `ls | { env FOO=1 xargs rm; }`],
      ['D10 busybox xargs', `ls | { busybox xargs rm; }`],
      ['D11 a case arm', `ls | case x in x) xargs rm -rf;; esac`],
      ['D12 a compound in a case arm', `ls | case x in x) if true; then xargs rm; fi;; esac`],
      ['D13 a path to xargs in a fed loop', `ls | for f in 1; do /usr/bin/xargs rm; done`],
      ['D14 parallel in a fed group', `ls | { parallel rm; }`],
      ['D15 select', `ls | select f in a; do xargs rm; done`],
      ['D16 until', `ls | until false; do xargs rm; done`],
    ], true)).toBe('')
  })
  it('B1-B11 a consumer in a substitution of a piped line, behind an unknown wrapper, or in the code a -c / -S / eval runs, is denied', () => {
    expect(wrong([
      ['B1 a process substitution, no compound', `ls | tee >(xargs rm) >/dev/null`],
      ['B2 a command substitution in quotes', `ls | echo "$(xargs rm)"`],
      ['B3 an input process substitution in a fed loop', `ls | while read f; do cat <(xargs rm); done`],
      ['B4 a backtick in a fed group', 'ls | { echo `xargs rm`; }'],
      ['B5 an unknown wrapper in a fed loop', `ls | while read f; do flock /tmp/l xargs rm; done`],
      ['B6 env -S in a fed group', `ls | { env -S 'xargs rm'; }`],
      ['B7 a path to xargs in a -c code', `ls | { bash -c '/usr/bin/xargs rm'; }`],
      ['B8 a shell in a -c code reads the pipe', `ls | { bash -c sh; }`],
      ['B9 eval in a fed group', `ls | { eval 'xargs rm'; }`],
      ['B10 time -- in front of the fed loop', `ls | time -- while read f; do xargs rm; done`],
      ['B11 a shell in a fed subshell behind a wrapper', `ls | (nohup sh)`],
    ], true)).toBe('')
  })
  it('B12-B14 a substitution, a -c code or an argument without a consumer passes', () => {
    expect(wrong([
      ['B12 a substitution without a consumer in a fed loop', `ls | while read f; do echo "$(date)"; done`],
      ['B13 a -c code without a consumer in a fed group', `ls | { bash -c 'echo hi'; }`],
      ['B14 a substitution in a line with no pipe', `echo "$(xargs echo < /dev/null)"`],
    ], false)).toBe('')
  })
  it('FD11 the cwd is a place with nothing protected, a cd leads into the install root', () => {
    const from = (c: string) => gateDecision('Bash', { command: c }, { root, cwd: join(base, 'scratch'), subAgent: false, projectDir: root, configDir: null })
    expect(from(`cd ${root} && ls | if true; then cat; fi; xargs rm`).deny).toBe(true)
  })
  it('K31-K34 the opener only before the pipe, `if` inside a word, and no protected cwd and no cd, pass', () => {
    const from = (c: string) => gateDecision('Bash', { command: c }, { root, cwd: join(base, 'scratch'), subAgent: false, projectDir: root, configDir: null })
    expect(wrong([
      ['K31 the opener is before the pipe only', `if true; then :; fi | xargs git status`],
      ['K32 if inside a word (--diff-x)', `ls | xargs git status --diff-x`],
      ['K33 iffy is no if', `ls | xargs git status iffy`],
      ['K32b a word that ends in if', `ls | xargs git status --notif`],
      ['K35 xargsx is no consumer', `ls | { :; }; xargsx rm`],
      ['K36 fxargs is no consumer', `ls | { :; }; fxargs rm`],
    ], false)).toBe('')
    expect(from(`ls | if true; then cat; fi; xargs rm`).deny).toBe(false)
  })
  it('K25-K30 a pipe without an opener, an opener without a pipe or without a consumer, `||`, and the xargs template braces pass', () => {
    expect(wrong([
      ['K25 no opener after the pipe', `ls | xargs git status`],
      ['K26 no pipe', `while true; do xargs rm; break; done`],
      ['K27 no consumer', `ls | { while false; do :; done; cat; }`],
      ['K28 || is no pipe', `ls || { :; }; xargs git status`],
      ['K29 the xargs template braces are no group', `ls | xargs -I{} cat {}`],
      ['K30 a ${x} is no group', `ls | xargs git status \${x}`],
    ], false)).toBe('')
  })
})

// The finer reading, tested on its own. The fail-closed rule reads the consumer WORD (xargs, gxargs, parallel, a shell) as text, so
// a backslash-quoted or quote-split name (`\xargs`, `x''args`) slips past it; these lines are denied by the stage-by-stage reading
// alone (the rows R1-R15, D1-D13 and E1-E15 are caught by the rule first). Without the finer reading's compound, case-arm and
// `(`-keyword handling they would pass.
describe('the finer reading, with a consumer name the fail-closed rule does not see', () => {
  it('V1-V10 a quoted consumer name in a compound, a case arm, a subshell or a brace group is denied', () => {
    expect(wrong([
      ['V1 \\xargs after an if in a case arm', `ls | case x in y) if :; then :; fi;; x) \\xargs rm -rf;; esac`],
      ["V2 x''args after an if in a case arm", `ls | case x in y) if :; then :; fi;; x) x''args rm -rf;; esac`],
      ['V3 \\xargs in an arm subshell', `ls | case x in x) (\\xargs rm -rf);; esac`],
      ['V4 \\xargs in then(', `ls | if true; then(\\xargs rm -rf); fi`],
      ['V5 \\xargs after a while( in a group', `ls | { while(false); do :; done; \\xargs rm -rf; }`],
      ['V6 \\xargs after a case in a while', `ls | while true; do case x in y) if :; then :; fi;; esac; \\xargs rm -rf; break; done`],
      ["V7 x''args after a while( in a group", `ls | { while(false); do :; done; x''args rm -rf; }`],
      ['V8 \\xargs in a concatenated-quote arm', `ls | case x in y) true;; x"") \\xargs rm -rf;; esac`],
      ['V9 \\xargs in an arm brace group', `ls | case x in x) { \\xargs rm; };; esac`],
      ['V10 \\sh in else(', `ls | if false; then :; else(\\sh); fi`],
    ], true)).toBe('')
  })
})
