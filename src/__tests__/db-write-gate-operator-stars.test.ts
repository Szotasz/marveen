// ENVRELAXHEREDOC1221. Stars that no shell reads as a file pattern, so the db-write-gate reads them as none:
// the times sign of an arithmetic $((...)), and the pattern of a case arm.
// Everything beside them, and what an arm runs, is judged as before. The decision function only reads: nothing runs here.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
let agent: string
let savedHome: string | undefined
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'operator-stars-')))
  root = join(base, 'a', 'Install')
  agent = join(root, 'agents', 'samu')
  for (const d of [join(agent, '.claude-config'), join(root, 'store'), join(root, '.claude'), join(root, 'scripts', 'hooks'), join(base, 'home', '.claude')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(root, 'store', 'autonomy-config.json'), '{}')
  writeFileSync(join(root, '.claude', 'settings.json'), '{}')
  savedHome = process.env.HOME
  process.env.HOME = join(base, 'home')
})
afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME
  else process.env.HOME = savedHome
  rmSync(base, { recursive: true, force: true })
})

// a sub-agent in its own directory, where a bare star reaches its own settings
const decide = (c: string) => gateDecision('Bash', { command: c.replaceAll('@ROOT@', root) }, { cwd: agent, root, subAgent: true, projectDir: agent, configDir: join(agent, '.claude-config') })

describe('a times sign and the pattern of a case arm are no file patterns', () => {
  it.each([
    ['a product', 'U=$((5 * 1000)); echo $U'],
    ['a product of a substitution', 'U=$(( $(date +%s) * 1000 )); node x.mjs $U > out.txt'],
    ['a product beside a group', 'N=$(( (a + 2) * b )); echo $N'],
    ['a product before a group', 'N=$(( 2 * (a + 1) )); echo $N'],
    ['a product of an inner command with a path', 'N=$(( $(stat -f %z ./a.log) * 2 )); echo $N'],
    ['a product in an inner arithmetic, and beside it', 'N=$(( $((a * b)) * 2 )); echo $N'],
    ['a product in an arithmetic two levels in', 'N=$(( 1 + $(( $((a * b)) * c )) )); echo $N'],
    ['a product of a named value', 'N=$(( ${x} * 2 )); echo $N'],
    ['two products', 'N=$((a * b * c)); echo $N'],
    ['a power', 'N=$((2 ** 8)); echo $N'],
    ['a product with no spaces', 'N=$((a*b)); echo $N'],
    ['a default arm', 'case "$h" in x) sleep 1;; *) echo "$h";; esac'],
    ['a default arm in a loop', 'for i in 1 2; do h=$(gh pr view 1 2>/dev/null); case "$h" in x) sleep 6;; *) echo "$h"; exit 0;; esac; done'],
    ['a default arm with its opening bracket', 'case "$h" in (x) sleep 1;; (*) echo "$h";; esac'],
    ['a default arm that is the only one', 'case "$h" in *) echo "$h";; esac'],
    ['an arm with a star at its end', 'case "$h" in a*) ls;; esac'],
    ['an arm with quoted text between stars', 'case "$h" in *"a b"*) ls;; esac'],
    ['an arm of alternatives', 'case "$h" in *":A"*|*":B"* | c*) sleep 6;; *) echo "$h"; break;; esac'],
    ['a later arm of alternatives', 'case "$h" in x) ls;; *a*|*b*) ls;; esac'],
    ['a later arm on its own line', 'case "$h" in\n  x) ls\n  ;;\n  *a*|*b*) ls\n  ;;\nesac'],
    ['a later arm with its opening bracket', 'case "$h" in x) ls;; (*a*|*b*) ls;; esac'],
    ['alternatives in a loop, in an if and in a group', 'for i in 1 2; do case "$h" in *a*|*b*) ls;; esac; done; if true; then case "$h" in *a*|*b*) ls;; esac; fi; { case "$h" in *a*|*b*) ls;; esac; }'],
    ['an arm in a loop and in an if', 'for i in 1 2; do if true; then case "$h" in *a*) ls;; esac; fi; done'],
  ])('free: %s', (_n, c) => { expect(decide(c)).toEqual({ deny: false }) })
})

// beside a program that runs text (awk here), where a quoted star is otherwise read as a pattern. Behind a grep it is
// `awk --posix`: a plain awk only reads (AWKREADER), and a hit in the grep would no longer show through the pipe
describe('the quoted pattern of a grep is no file pattern', () => {
  it.each([
    ['at the end of a pipe', "cat a.log | awk '{print}' | grep -oE '[A-Za-z]+ *: .*'"],
    ['in double quotes', 'cat a.log | awk \'{print}\' | grep -vE "a *b" | head -4'],
    ['with a count option', "cat a.log | awk '{print}' | grep -m 5 -E ' * '"],
    ['with a file after it', "grep -nE 'x *' a.log | awk --posix '{print $1}'"],
    ['after numbers', "grep -A 2 -B2 -m 5 'x *' a.log | awk --posix 1"],
    ['after -e', "grep -oe 'x *' a.log | awk --posix 1"],
    ['after the end of the options', "grep -n -- 'x *' a.log | awk --posix 1"],
    ['with a dollar that names nothing', 'grep "a$ *" a.log | awk --posix 1'],
    ['as a condition', "if grep 'x *' a.log | awk --posix 1; then ls; fi; while ! grep 'y *' a.log | awk --posix 1; do ls; done"],
  ])('free: %s', (_n, c) => { expect(decide(c)).toEqual({ deny: false }) })
  it.each([
    ['a file name of the grep', "grep x ' * ' 2>&1 | bash"],
    ['a label of the grep', "cat a | grep -H --label=' * ' x | bash"],
    ['a pattern file of the grep', "grep -f ' * ' a 2>&1 | bash"],
    ['a star outside the quotes', "awk 1 a | grep 'x' * > *"],
    ['a label that stands apart', "grep --label 'x *' -H y | awk --posix 1"],
    ['a file name after a pattern of digits', "grep 5 'x *' | awk --posix 1"],
    ['a file name after a pattern glued to -e', "grep -eo 'x *' | awk --posix 1"],
    ['a file name after a pattern that looks like an option', "grep -e -v 'x *' | awk --posix 1"],
    ['a wrong option value', "grep -d 'x *' a b | awk --posix 1"],
    ['a wrong number', "grep -A 'x *' a b | awk --posix 1"],
    ['a pattern file before awk', "grep -f 'x *' a | awk --posix 1"],
    ['a variable in the pattern', 'grep "$x *" a | awk --posix 1'],
    ['a substitution in the pattern', 'awk 1 a | grep "$(rm *)"'],
    ['a grep that is a function', "grep() { bash -c \"$1\"; }; grep 'rm *' | awk 1"],
    ['a grep that is an alias', "alias grep='bash -c'; grep 'rm *' | awk 1"],
    ['the last argument handed on', "grep 'rm *' | awk 1; bash -c \"$_\""],
    ['another program with the same argument', "bash -c 'rm *' | awk 1"],
    ['a command after the grep', "awk 1 a | grep 'x *' ; rm *"],
  ])('denied: %s', (_n, c) => { expect(decide(c)).toMatchObject({ deny: true }) })
})

describe('a star beside them is a pattern', () => {
  it.each([
    ['after a product', 'U=$((5 * 1000)); rm *'],
    ['in the same command as a product', 'rm $((5 * 1000)) *'],
    ['in a substitution inside the arithmetic', 'N=$(( $(rm a * b) * 2 )); echo $N'],
    ['in a substitution alone in the arithmetic', 'N=$(( $(rm a * b) )); echo $N'],
    ['a star with no operand before it', 'N=$(( * 2 )); rm $N'],
    ['a subshell in a substitution, not an arithmetic', 'N=$((rm a * b) ); echo $N'],
    ['a subshell in a substitution, its end apart', 'N=$( (rm a * b)); echo $N'],
    ['two subshells in a substitution', 'N=$((rm a * b); (ls)); echo $N'],
    ['an inner subshell, its closing brackets apart', 'N=$(( $((rm a * b) ) * 2 )); echo $N'],
    ['an inner subshell alone', 'N=$(( $((rm a * b) ) ))'],
    ['an inner subshell with no spaces around it', 'N=$((1+$((rm a * b) )))'],
    ['an inner subshell two levels in', 'N=$(( 1 + $(( $((rm a * b) ) )) ))'],
    ['an inner subshell in an index', 'N=$(( x[$((rm a * b) )] ))'],
    ['an inner subshell after another substitution', 'N=$(( $(ls) * $((rm a * b) ) ))'],
    ['two inner subshells', 'N=$(( $((rm a * b) (ls) ) ))'],
    ['an inner subshell that a line break closes', 'N=$(( $((rm a * b)\n) * 2 )); echo $N'],
    ['an inner command with a comment', 'N=$(( $(echo 1 #)\nrm a * b))); echo $N'],
    ['an inner command with a case arm', 'N=$(( $(case x in x) rm a * b\nesac))); echo $N'],
    ['an inner command with a short case', 'N=$(( $(case x { x) rm a * b }))); echo $N'],
    ['an inner command with a short case, no spaces around it', 'N=$((1+$(case x { x) rm a * b })))'],
    ['a product beside an inner command that is not a plain one', 'N=$(( $(ls ~) * 2 )); echo $N'],
    ['an inner command in braces', 'N=$(( ${ rm a * b } )); echo $N'],
    ['a backslash before the dollar', 'rm \\$((a * b))'],
    ['what the default arm removes', 'case "$h" in x) ls;; *) rm *;; esac'],
    ['what the default arm writes', 'case "$h" in x) ls;; *) echo x > @ROOT@/.env;; esac'],
    ['what the only arm writes', 'case "$h" in *) echo x > @ROOT@/store/autonomy-config.json;; esac'],
    ['the word of the case', 'case $(rm *) in *) ls;; esac'],
    ['the end of a subshell, no arm', '(rm *)'],
    ['a subshell in an arm', 'case "$h" in x) ls; (.claude/*) > /dev/null ;; esac'],
    ['what an arm of alternatives removes', 'case "$h" in x) ls;; *a|b*) rm *;; esac'],
    ['a substitution in an arm pattern', 'case "$h" in *$(rm *)*) ls;; esac'],
    ['a quoted substitution in an arm pattern', 'case "$h" in *"$(rm *)"*) ls;; esac'],
    ['a pattern that no bracket ends', 'case "$h" in .claude/* | tee a'],
    ['a pipe that is no arm', 'case "$h" in x) ls | rm *;; esac'],
    ['a star after the case', 'case "$h" in *a*) ls;; esac; rm *'],
    ['a list that ends in a star, no arm', '(cd x; rm *)'],
    ['a longer arm pattern that names a protected file', 'case "$h" in x) ls;; *) cp y .claude-config/settings.json;; esac'],
  ])('denied: %s', (_n, c) => { expect(decide(c)).toMatchObject({ deny: true }) })
})
