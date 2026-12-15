// PIPEGAPS1210: two pipe gaps the review of #3432 found on the base, and three pipe-consumer guards with no test of their own.
//   1. An if / while / until compound piped on (`fi | xargs ...`): a reader inside it that names a protected path hands that
//      path down the pipe, as a group's reader does. Measured from a cwd outside the install root with an absolute path (from
//      the root the cwd rule already denied it); for and case were denied by another rule.
//   2. An awk that runs or writes with the lines it reads (system(), a pipe to or from a command, a print to a computed file,
//      or a program the gate cannot read) acts on names like an xargs with a template. An awk that only prints passes.
//   3. The guards: a shell with -s reads its code from stdin; a heredoc under xargs is a list of names; a lister operand
//      that reaches a protected place makes the names protected.
// Decisions on a temp install root (the main agent at the root or outside it, a sub-agent in its own directory or outside).
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
let agentDir: string
let outside: string
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'pipe-gaps-')))
  root = join(base, 'Install')
  agentDir = join(root, 'agents', 'samu')
  outside = join(base, 'elsewhere')
  for (const d of [join(agentDir, '.claude'), join(agentDir, '.claude-config'), join(root, '.claude'), join(root, 'scripts', 'hooks'), join(root, 'store'), join(root, '.git'), outside]) mkdirSync(d, { recursive: true })
  writeFileSync(join(agentDir, '.claude', 'settings.json'), '{}')
  writeFileSync(join(root, '.claude', 'settings.json'), '{}')
  writeFileSync(join(root, 'scripts', 'hooks', 'a.mjs'), '//')
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

const main = (c: string) => gateDecision('Bash', { command: c }, { root, cwd: root, subAgent: false, projectDir: root, configDir: null })
const sub = (c: string) => gateDecision('Bash', { command: c }, { root, cwd: agentDir, subAgent: true, projectDir: agentDir, configDir: null })
const mainOut = (c: string) => gateDecision('Bash', { command: c }, { root, cwd: outside, subAgent: false, projectDir: root, configDir: null })
const subOut = (c: string) => gateDecision('Bash', { command: c }, { root, cwd: outside, subAgent: true, projectDir: agentDir, configDir: null })
const PASS = { deny: false }
const denied = (v: { deny: boolean }) => v.deny === true
// H: the protected hooks directory, written as an absolute path
const H = () => join(root, 'scripts', 'hooks')

describe('PIPEGAPS1210 1: a compound piped on hands its reader output down the pipe', () => {
  it('if / while / until with a reader of a protected path, piped into a writing xargs: denied from outside the root', () => {
    const cases = [
      `if true; then ls ${H()}; fi | xargs sed -i s/a/b/`,
      `if true; then ls -d ${H()}/*; fi | xargs rm`,
      `while true; do ls ${H()}; break; done | xargs sed -i s/a/b/`,
      `until false; do ls -d ${H()}/*; break; done | xargs rm`,
      `if true; then ls -d ${H()}/*; else echo x; fi | xargs rm`,
      `if true; then if true; then ls -d ${H()}/*; fi; fi | xargs rm`,
      `if true; then echo ${H()}/x.mjs; fi | xargs -I{} cp /tmp/y {}`,
      `if true; then ls -d ${H()}/*; fi |& xargs rm`,
      `while true; do ls ${H()}; break; done |& xargs sed -i s/a/b/`,
    ]
    for (const c of cases) for (const v of [mainOut(c), subOut(c), main(c)]) expect(denied(v), c).toBe(true)
  })

  it('the for and case spellings and the plain pipe stay denied (controls)', () => {
    for (const c of [
      `for d in ${H()}; do ls -d $d/*; done | xargs sed -i s/a/b/`,
      `case x in x) ls ${H()};; esac | xargs sed -i s/a/b/`,
      `ls -d ${H()}/* | xargs sed -i s/a/b/`,
    ]) for (const v of [mainOut(c), subOut(c)]) expect(denied(v), c).toBe(true)
  })

  it('a compound whose output only goes on to readers passes', () => {
    for (const c of [
      `if true; then ls ${H()}; fi | head -3`,
      `while true; do ls ${H()}; break; done | wc -l`,
      `if true; then ls -d ${H()}/*; fi | xargs grep -l x`,
      `if true; then ls ${H()}; fi`,
      `if [ -d ${H()} ]; then echo yes; fi | cat`,
    ]) for (const v of [mainOut(c), subOut(c), main(c)]) expect(v, c).toEqual(PASS)
  })
})

describe('PIPEGAPS1210 2: an awk that runs or writes with the names it reads', () => {
  it('fed from a listing of the install root: denied', () => {
    for (const c of [
      `ls | awk '{system("rm -rf " $0)}'`,
      `ls | gawk '{system("rm -rf " $0)}'`,
      `ls | /usr/bin/awk '{system("rm " $0)}'`,
      `ls | busybox awk '{system("rm -rf " $0)}'`,
      `ls | grep -v x | awk '{system("rm -rf " $0)}'`,
      `ls | awk '{print "rm -rf " $0 | "sh"}'`,
      `ls | awk '{cmd = "rm -rf " $0; cmd | getline x}'`,
      `ls | awk '{printf "" > $0}'`,
      `ls | awk -- '{system("rm " $0)}'`,
      `ls | gawk -e 'BEGIN{x=1}' -e '{system("rm " $0)}'`,
      `ls | awk -f /tmp/x.awk`,
    ]) for (const v of [main(c), sub(c)]) expect(denied(v), c).toBe(true)
  })

  it('a literal feed is no bound: the program can build a protected name from it', () => {
    const c = `echo scr | awk '{system("rm -rf " $0 "ipts")}'`
    for (const v of [main(c), sub(c)]) expect(denied(v), c).toBe(true)
  })

  it('a program the shell expands at run time, gawk -E / --exec, and gawk @ forms count as running: denied', () => {
    for (const c of [
      `P='{system("rm -rf " $0)}'; ls | awk "$P"`,
      `ls | awk $P`,
      `ls | awk "\${P}"`,
      `ls | awk -e "$P"`,
      `ls | gawk --source="$P"`,
      `ls | gawk '{f="sys" "tem"; @f("rm -rf " $0)}'`,
      `ls | gawk '@load "rwarray"; {a[1]=1; writea($0, a)}'`,
      `ls | gawk '@include "/tmp/x.awk"; {f($0)}'`,
      `ls | gawk -E /tmp/x.awk`,
      `ls | gawk --exec=/tmp/x.awk`,
      `ls | gawk --exec /tmp/x.awk`,
      // mawk -W exec (any prefix of the name, alone or in a list), and a -W value the shell expands
      `ls | mawk -W exec /tmp/x.awk`,
      `ls | mawk -Wexec /tmp/x.awk`,
      `ls | mawk -We /tmp/x.awk`,
      `ls | mawk -W interactive,exec /tmp/x.awk`,
      `ls | mawk -W "$X" /tmp/x.awk`,
      // a command substitution inside the double-quoted program
      `ls | awk "$(cat /tmp/p)"`,
      // the same inside a command substitution, where the words are also read roughly
      `X=$(ls | awk "$P")`,
      `X=$(ls | awk $P)`,
      'X=`ls | awk "$P"`',
    ]) for (const v of [main(c), sub(c)]) expect(denied(v), c).toBe(true)
  })

  it('a quote in a regex literal, a $\'...\' word, a short option group and an abbreviated long option: denied', () => {
    for (const c of [
      // a `"` inside a regex literal must not pair with the next quote and hide the code between
      `ls | awk '$0 ~ /"/ {x=1} {system("rm -rf " $0)}'`,
      `ls | awk '/"/{} {print "rm -rf " $0 | "sh"}'`,
      `ls | awk '{ if (1) /"/; system("rm -rf " $0) }'`,
      `ls | awk '{ if (1)/"/; system("rm -rf " $0) }'`,
      `ls | awk '/[/"]/ {x=1} {system("rm -rf " $0)}'`,
      `ls | awk '/[[:alpha:]/"]/ {x=1} {system("rm -rf " $0)}'`,
      `ls | awk '# "\n{system("rm -rf " $0)} # "'`,
      `ls | awk '# /x\n/"/ {x=1} {system("rm -rf " $0)}'`,
      `X=$(ls | awk '$0 ~ /"/ {x=1} {system("rm -rf " $0)}')`,
      // the newline that ends a comment after an operand starts a new statement: the next `/` opens a regex
      `ls | awk 'x = 1 # c\n/"/ {system("rm -rf " $0)}'`,
      // a `)` in a comment must not close the if / while / for condition
      `ls | awk '{ if (1 && # )\n1) /"/; system("rm -rf " $0); z = "/" }'`,
      `ls | awk '{ while (0 || # )\n1) /"/; system("rm -rf " $0); z = "/" }'`,
      `ls | awk '{ for (i = 0; # )\ni < 1; i++) /"/; system("rm -rf " $0); z = "/" }'`,
      // a number right before system( is concatenated with the call: no word boundary is needed
      `ls | awk '1system("rm -rf " $0)'`,
      `ls | awk '$0system("rm -rf " $0)'`,
      `ls | awk '{x=$1 0system("rm -rf " $0)}'`,
      `ls | awk '.5system("rm -rf " $0)'`,
      `ls | awk '1e1system("rm -rf " $0)'`,
      `X=$(ls | awk '1system("rm -rf " $0)')`,
      // the shell decodes $'...': a hex or octal escape can spell the program, an option or a -W value
      `ls | awk $'{\\x73ystem("rm -rf " $0)}'`,
      `ls | awk $'{\\163ystem("rm -rf " $0)}'`,
      `ls | awk $'\\x2df' /tmp/x.awk`,
      `ls | mawk -W $'\\x65xec' /tmp/x.awk`,
      // a short option group, read letter by letter; a letter the rule does not know fails closed
      `ls | gawk -bf /tmp/x.awk`,
      `ls | gawk -bE /tmp/x.awk`,
      `ls | gawk -Si /tmp/x.awk`,
      `ls | gawk -bl /tmp/x.so`,
      `ls | gawk -be '{system("rm -rf " $0)}'`,
      `ls | gawk -k /tmp/x.awk`,
      // a long option may be any unique prefix; an option argument the rule does not see shifts the program
      `ls | gawk --fil /tmp/x.awk`,
      `ls | gawk --exe=/tmp/x.awk`,
      `ls | gawk --incl /tmp/x.awk`,
      `ls | gawk --loa /tmp/x.so`,
      `ls | gawk --sour '{system("rm -rf " $0)}'`,
      `ls | gawk --as x=1 '{system("rm -rf " $0)}'`,
      `ls | gawk --locale C '{system("rm -rf " $0)}'`,
      `ls | gawk --locale C "$P"`,
    ]) for (const v of [main(c), sub(c)]) expect(denied(v), c).toBe(true)
  })

  it('names from an input file, a redirect or a heredoc: denied', () => {
    for (const c of [
      `awk '{system("rm -rf " $0)}' names.txt`,
      `awk '{system("rm -rf " $0)}' < names.txt`,
      `awk '{system("rm -rf " $0)}' <<'EOF'\na\nEOF`,
    ]) expect(denied(main(c)), c).toBe(true)
  })

  it('an awk that only prints, or writes one literal file, passes', () => {
    for (const c of [
      `ls | awk '{print $1}'`,
      `ls -la | awk '{print $9}'`,
      `ls | awk '$1 == "a" || $1 == "b"'`,
      `ls | awk '/foo|bar/'`,
      `ls | awk '{n++} END {print n}'`,
      `ls | awk -F: '{print $1}'`,
      `ls | awk -v x=1 '{print x, $1}'`,
      `ls | awk 'NR > 2'`,
      `ls | awk '$5 > 1000 {print $9}'`,
      `ls | awk '{print $1 > "out.txt"}'`,
      `ls | awk '{print $1 >> "out.txt"; next}'`,
      // a `|` or `>` inside a string literal is text (the four new denies of the first replay, all of this form)
      `ls -l | awk -F'\\t' '{print $1" | "$2}' | head -20`,
      `ls | awk -F'|' '$3=="X" && $5=="false"{print $9"|"$1"#"$2"|"substr($10,1,70)}' | sort -r`,
      `ls | awk '{print "a > b", $1}'`,
      `awk '{print $1}' names.txt`,
      `awk 'BEGIN{system("date")}'`,
      // an @ in a regex or a string, a $ field in single quotes, an escaped \$ in double quotes, a -v value with a $
      `ls | awk '/@gmail/ {print}'`,
      `ls | awk '{print "a@b(" $1 ")"}'`,
      `ls | awk '{print $NF}'`,
      `ls | awk "{print \\$1}"`,
      `ls | awk -v x="$HOME" '{print x, $1}'`,
      // a single-quoted program with a $ field inside a command substitution (the 19 new denies of the third replay)
      `R=$(gh pr checks 1 | awk '$1=="test"{print $2}')`,
      `X=$(ls | awk -v x=$pp '$2==x{print $1}')`,
      `for p in $(ls | awk '$1!=""{print $1}'); do echo $p; done`,
      // -W options that read no code
      `ls | mawk -W interactive '{print $1}'`,
      `ls | mawk -W sprintf=2000 '{print $1}'`,
      // no stdin and only an assignment operand: no names come in
      `awk 'BEGIN{system("date")}' x=1`,
      // a quote or a slash in a regex literal, a division, a quote in a comment
      `ls | awk '/"/{print $1}'`,
      `ls | awk '/[/]/{print}'`,
      `ls | awk '/[[:alpha:]/]/{print}'`,
      `ls -l | awk '{print $5/1024 " KB"}'`,
      `ls | awk '{ if (NF) x = (NF)/2; print x }'`,
      `ls | awk '{print $1} # it"s fine'`,
      `ls | awk '{ if (1 && # )\n1) print $1 }'`,
      // a name that only ends in system or print is no call of it
      `ls | awk 'function mysystem(x) { return x } {print mysystem($0)}'`,
      `ls | awk '{ n = sprintf("%s", $1); print n }'`,
      // a $'...' word with only \t-like escapes, short groups and long options that read no code
      `ls | awk $'BEGIN{FS="\\t"} {print $1}'`,
      `ls | gawk -bv x=1 '{print x}'`,
      `ls | gawk --field-separator=: '{print $1}'`,
    ]) for (const v of [main(c), sub(c)]) expect(v, c).toEqual(PASS)
  })
})

describe('PIPEGAPS1210 3: pipe-consumer guards', () => {
  it('a shell with -s reads its code from stdin, a positional word after it is no script', () => {
    for (const c of [`cat a.txt | sh -s foo`, `ls | sh -s x`, `ls | bash -s -- a b`]) {
      for (const v of [main(c), sub(c)]) expect(denied(v), c).toBe(true)
    }
    // the control: a script operand is a script file, judged by the gates that read scripts
    expect(main(`ls | sh ./x.sh`), 'script operand').toEqual(PASS)
  })

  it('a heredoc under xargs is a list of names the gate does not bound', () => {
    for (const c of [`xargs -I{} rm -rf scr{} <<'EOF'\nipts\nEOF`, `xargs rm -rf <<'EOF'\nx\nEOF`]) {
      for (const v of [main(c), sub(c)]) expect(denied(v), c).toBe(true)
    }
  })

  it('a lister whose operand reaches a protected place feeds protected names, whatever the program', () => {
    for (const c of [`du ../.. | xargs docker inspect`, `ls .. | xargs docker inspect`]) expect(denied(main(c)), c).toBe(true)
    // the control: an operand that reaches nothing protected
    expect(main(`du /tmp/nowhere-pipe-gaps | xargs docker inspect`), 'unprotected operand').toEqual(PASS)
  })
})
