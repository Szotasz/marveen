// PIPEGAPSREST1211: programs that act on the names a pipe hands them, past the xargs / shell / awk family of PIPEGAPS1210.
//   1. perl, python, node and ruby code that reads its input and changes files or runs commands; a sed whose script runs a
//      command or writes a file (e, s///e, w, s///w, a script the gate cannot read); a read loop whose body acts on the names.
//   2. A consumer inside $(...), `...` or <(...) with no pipe outside it.
//   Pass forms: code that only reads and prints, a plain sed edit, a loop that only prints or reads, and the shapes the replay
//   of real traffic found (a quoted `|` in a substitution's sed script, a redirect on the loop's own `done`, re.compile(),
//   open() for reading).
// Decisions on a temp install root, the main agent at the root (where a consumer is denied) and outside it.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
let outside: string
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'pipe-rest-')))
  root = join(base, 'Install')
  outside = join(base, 'elsewhere')
  for (const d of [join(root, '.claude'), join(root, 'scripts', 'hooks'), join(root, 'store'), join(root, '.git'), outside]) mkdirSync(d, { recursive: true })
  writeFileSync(join(root, '.claude', 'settings.json'), '{}')
  writeFileSync(join(root, 'scripts', 'hooks', 'a.mjs'), '//')
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

const main = (c: string) => gateDecision('Bash', { command: c }, { root, cwd: root, subAgent: false, projectDir: root, configDir: null })
const mainOut = (c: string) => gateDecision('Bash', { command: c }, { root, cwd: outside, subAgent: false, projectDir: root, configDir: null })
const denied = (v: { deny: boolean }) => v.deny === true

const INTERPRETERS_ACT = [
  `ls | perl -ne 'chomp; unlink'`,
  `ls | perl -pe 'system("rm -rf $_")'`,
  `ls | perl -lne 'rename $_, "x"'`,
  `ls | perl -n -e 'unlink $_'`,
  `ls | perl -pe 's/.*/$&/ee'`,
  'ls | perl',
  `ls | python3 -c 'import os,sys; [os.remove(l.strip()) for l in sys.stdin]'`,
  `ls | env python3 -c 'import os,sys; [os.remove(l.strip()) for l in sys.stdin]'`,
  `ls | python3 -c 'import sys; from pathlib import Path; [Path(l.strip()).unlink() for l in sys.stdin]'`,
  `ls | python3 -c 'import sys; from os import remove; [remove(l.strip()) for l in sys.stdin]'`,
  `ls | python3 -c 'import sys; exec(sys.stdin.read())'`,
  `ls | python3 -c 'import sys,builtins; builtins.exec(sys.stdin.read())'`,
  `ls | python3 -c 'import sys; [compile(l, "x", "exec") for l in sys.stdin]'`,
  `ls | python3 -c 'import sys,io; [io.open(l.strip(), "w") for l in sys.stdin]'`,
  `ls | python3 -c 'import sys; [open(l.strip(), mode="a") for l in sys.stdin]'`,
  'ls | python3 -c "$C"',
  // a program read from the pipe: the names are the code, as with `ls | sh`
  'ls | python3',
  'ls | python3 -',
  'ls | perl -n',
  `ls | node -e 'require("fs").readFileSync(0,"utf8").split("\\n").forEach(f=>f&&require("fs").rmSync(f))'`,
  'ls | node',
  // stdin redirected from /dev/stdin is still the pipe
  'ls | python3 < /dev/stdin',
  'ls | node < /dev/fd/0',
  `ls | ruby -ne 'File.delete($_.chomp)'`,
  `ls | ruby -e 'STDIN.each_line { |l| File.delete(l.chomp) }'`,
]
const SED_ACTS = [
  `ls | sed 's/^/rm -rf /e'`,
  `ls | sed 'e rm -rf'`,
  `ls | sed -n 'w /tmp/out'`,
  `ls | sed 's/a/b/w /tmp/x'`,
  'ls | sed -f /tmp/x.sed',
  'ls | sed "$S"',
  // the s flags: blanks between them, a comment after them, a later line
  `ls | sed 's/x/y/ e'`,
  `ls | sed 's/x/y/ge'`,
  `ls | sed 's/x/y/gw /tmp/o'`,
  `ls | sed 's/x/y/e # note'`,
  `ls | sed 's/x/y/ # note\ns/a/b/e'`,
]
const LOOPS_ACT = [
  'ls | while read f; do rm -rf "$f"; done',
  'ls | while read -r f; do rm -- "$f"; done',
  'ls | while IFS= read -r f; do mv "$f" /tmp/; done',
  'ls | while read f; do : > "$f"; done',
  'ls | while read -r n; do echo "$n" >> "$n"; done',
  'ls | while read -r l; do echo "$l" | tee -a /tmp/x; done',
  'ls | while read f; do git rm "$f"; done',
  // an inner loop's `done` redirect runs once per name
  'ls | while read f; do while read l; do :; done > "$f"; done',
  `ls | while read -r f; do python3 -c 'import sys; open(sys.argv[1], "w")' "$f"; done`,
  `ls | while read -r f; do python3 -c 'import sys; open(sys.argv[1], "r+")' "$f"; done`,
  `ls | while read -r f; do python3 -c 'import sys; open(sys.argv[1], mode=m)' "$f"; done`,
  `ls | while read -r f; do python3 -c 'import sys; open(sys.argv[1], opener=o)' "$f"; done`,
  // an open() whose arguments do not close is not read as a read-only one
  `ls | while read -r f; do python3 -c 'import sys; open(sys.argv[1]' "$f"; done`,
  // a writer handed the read name, in a fed group too, quoted or not
  'gh pr view 1 --json state -q .state | { read S; git push -q origin "$S"; }',
  'ls | while read f; do rm -rf ${f}; done',
  // a writer with no expanded word after a cd into the read name
  'ls | while read d; do cd "$d" && rm -rf .; done',
  'ls | while read d; do pushd "$d"; git clean -fdx; popd; done',
  // ... and a wrapper that changes into it first (Dani 95098)
  'ls | while read d; do env -C "$d" rm -rf .; done',
  'ls | while read d; do env --chdir="$d" rm -rf .; done',
  'ls | while read d; do timeout 5 env -C "$d" rm -rf .; done',
]
const SUBSTITUTIONS_ACT = [
  'X=$(ls | xargs rm -f)',
  'X=$(ls | sh)',
  'X=$(ls | gawk -E /tmp/x)',
  'X=$(ls | gawk -f /tmp/x)',
  'X=$(ls | awk -f /tmp/x)',
  'X=$(ls | gawk --exec=/tmp/x)',
  'X=$(ls | mawk -W exec /tmp/x)',
  'echo $(ls | gawk -f /tmp/x)',
  'X=$(ls | mawk -We/tmp/x)',
  'ls | mawk -We/tmp/x',
  'echo "$(ls | xargs rm -f)"',
  'cat <(ls | xargs rm -f)',
  'X=`ls | xargs rm -f`',
  `X=$(ls | perl -ne 'chomp; unlink')`,
  'X=$(xargs rm -f < /tmp/list)',
  // a quoted `|` keeps a sed script whole: its e and w are still read
  `F=$(ls | sed 's|.*|rm &|e')`,
  `X=$(ls | sed 'w /tmp/o')`,
  `X=$(ls | sed "s|a|b|w /tmp/o")`,
  // the same inside a quoted substitution the segmenter cannot read
  `echo "== $r $(ls | sed 's|.*|rm &|e')"`,
]
const PASS_FORMS = [
  `ls | perl -ne 'print if /x/'`,
  `git log | perl -pe 's/a/b/g'`,
  `ls | perl -lne 'print length'`,
  `cat f | perl -0777 -pe 's/a\\nb/c/g'`,
  `ls | python3 -c 'import sys; print(len(sys.stdin.read()))'`,
  `gh api x | python3 -c 'import json,sys; print(json.load(sys.stdin)["a"])'`,
  'cat f | python3 -m json.tool',
  "python3 - <<'EOF'\nprint(1)\nEOF",
  "git log | head -3; python3 - <<'EOF'\nprint(1)\nEOF",
  // a script file or a module is read by the rules that read scripts
  'ls | python3 /tmp/x.py',
  'ls | perl /tmp/x.pl',
  'cat f | python3 -m json.tool',
  `ls | node -e 'const s=require("fs").readFileSync(0,"utf8"); console.log(s.length)'`,
  'cat x.js | node --check',
  `ls | sed 's/a/b/'`,
  `ls | sed -n '/foo/p'`,
  `ls | sed -E 's/(x)/\\1/g'`,
  `ls | sed 's/e/E/'`,
  `ls | sed -e 's/a/b/' -e 's/c/d/'`,
  `ls | sed 'y/abc/xyz/'`,
  `ls | sed '/start/,/end/{/x/d}'`,
  `ls | sed '/x/a hello world'`,
  `ls | sed 's/^ *//;s/ *$//'`,
  `ls | sed --sandbox 's/^/x/'`,
  'ls | while read f; do echo "$f"; done',
  'gh pr list | while read n rest; do gh pr view "$n" --json title; done',
  'git ls-files | while read f; do wc -l "$f"; done',
  'ls | while read f; do echo "$f" 2>&1; done',
  'X=$(ls | wc -l)',
  `X=$(ls | awk '{print $1}')`,
  'X=$(ls | grep foo)',
  'X=$(git ls-files | xargs grep -l foo)',
  `X=$(ls | python3 -c 'import sys; print(len(sys.stdin.read()))')`,
  `R=$(gh pr checks 1 | awk '$1=="test"{print $2}')`,
  `X=$(sed 's/a/b/' < /tmp/f)`,
  // a quoted `|` inside a substitution splits no command: `sh` and `xargs rm` here are pattern text
  `X=$(ls | grep 'x|xargs rm')`,
  `X=$(ls | grep -E 'a|sh')`,
  `X=$(git log | grep -cE 'fix|xargs rm -f')`,
  `echo "n=$(ls | grep -c 'a|sh')"`,
  `X=$(ls | sed 's|x|sh|')`,
]
// Shapes of real traffic the first prototype denied (replay of 14 days); each only reads or prints.
const REPLAY_PASS = [
  `F=$(ls src | sed 's|a|b|')`,
  `F=$(ls src | sed 's;a;b;')`,
  `F=$(ls src | grep -iE "gate|hook" | sed 's|^|src/__tests__/|' | tr '\\n' ' ')`,
  'for c in $(find cls -name "*.class" | sed "s|cls/||;s|\\.class$||"); do echo $c; done',
  `echo "== $r $(git -C $r remote get-url origin | sed 's|.*github.com/||')"`,
  'ls | while read -r n; do echo "$n"; done >> $S/pairs.txt',
  `gh pr list --json number --jq '.[].number' | while read -r n; do echo "$R $n"; done >> "$S/pairs.txt"`,
  // the loop's own `done` redirect names its file before the first name is read
  'ls | while read -r n; do echo x; done > "$n"',
  'ls | while read -r f; do python3 -I -c "import sys;print(open(sys.argv[1]).read())" "$f"; done',
  `ls | while read -r f; do python3 -I -c 'import sys;print(open(sys.argv[1], encoding="utf-8").read())' "$f"; done`,
  `ls | while read -r f; do python3 -I -c 'import sys;print(open(sys.argv[1], "rb").read())' "$f"; done`,
  `sqlite3 x.db 'select 1' | python3 -c "import sys,re; r=re.compile(r'x'); print([l for l in sys.stdin])"`,
  `echo 'a b' | python3 -I -c "import re,sys; m=re.compile(r'b'); print(m.sub('c', sys.stdin.read()))"`,
  // second replay: a program read from a file, a name looked up, a quoted text the rough reading splits
  'cat /tmp/s/a.js && for d in new old; do (cd /tmp/s/$d && node < /tmp/s/a.js; echo "rc=$?"); done',
  'ls -l "$(command -v node)"; ls /usr/local/bin | head',
  `python3 -c "\nimport re\nR=re.compile(r'(?:^|[\\s;&|(\\\`])(?:node|deno|python3?)')\nprint(R)\n"`,
  `node a.mjs "F=\\$(ls src | sed 's|a|b|')" "F=\\$(sed 's|a|b|' < x)"`,
  // a case arm in a loop, a quoted `->` that is no redirect (after a cd: the case loop at the root is an older rule's)
  `cd /tmp/b && ls | sort -u | while read c; do case $c in a.*|b.*) grep -qE "^\${c//./\\\\.} -> \${c//./\\\\.}:" f && echo "kept $c" || echo "CHECK $c";; *) echo "skip $c";; esac; done`,
  // a flag sed does not know: sed refuses the script
  `sed -e 's#^A=.*#exit 0  # app only: see b.sh#' a.sh > b.sh; grep -n "exit\\|A=" b.sh`,
  `ls | sed 's/a/b/ # note'`,
  // a `#` after the flags starts a comment: what follows on the line is no command
  `ls | sed 's/a/b/ # x;e'`,
  // a case arm's command in a read loop is read from the arm, not from the opener text
  'cd /tmp/b && ls | while read c; do case $c in *) echo "skip $c";; esac; done',
  `cd /tmp/b && ls | while IFS=$'\\t' read -r n a; do case "$n" in I*) python3 -I /tmp/r.py att "$a" "/tmp/o.pdf";; esac; done`,
  // fifth replay: a writer after a read that is handed no read name (a fixed branch)
  `cd /tmp/b && git add a && gh pr view 66 --json state -q .state | { read S; echo "state=$S"; [ "$S" = OPEN ] && git push -q origin br 2>&1 | tail -1; }; git log --oneline -1`,
  'cd /tmp/b && git log | while read l; do git push -q origin br; done',
  'cd /tmp/b && git log | while read l; do env -C /tmp/c git push -q origin br; done',
]

describe('PIPEGAPSREST1211 item 1: an interpreter whose code acts on the names it reads', () => {
  it.each(INTERPRETERS_ACT)('denied at the install root: %s', (c) => { expect(denied(main(c))).toBe(true) })
})
describe('PIPEGAPSREST1211 item 1: a sed whose script runs a command or writes a file', () => {
  it.each(SED_ACTS)('denied at the install root: %s', (c) => { expect(denied(main(c))).toBe(true) })
})
describe('PIPEGAPSREST1211 item 1: a read loop whose body acts on the names', () => {
  it.each(LOOPS_ACT)('denied at the install root: %s', (c) => { expect(denied(main(c))).toBe(true) })
})
describe('PIPEGAPSREST1211 item 2: a consumer inside a substitution with no pipe outside it', () => {
  it.each(SUBSTITUTIONS_ACT)('denied at the install root: %s', (c) => { expect(denied(main(c))).toBe(true) })
})
describe('PIPEGAPSREST1211: forms that only read or print pass', () => {
  it.each(PASS_FORMS)('passes at the install root: %s', (c) => { expect(denied(main(c))).toBe(false) })
  it.each(REPLAY_PASS)('a shape of real traffic passes: %s', (c) => { expect(denied(main(c))).toBe(false) })
})
// KNOWN LIMIT, stated: names handed over as the words of a substitution, not through a pipe, are not read by these rules.
// `rm -rf $(ls)` passes the same way; it is a gap of the operand rules, not of the pipe consumers. The test pins today's
// behaviour so a change to it is a visible decision.
describe('PIPEGAPSREST1211: KNOWN LIMIT', () => {
  it.each(['for f in $(ls); do rm -rf "$f"; done', 'rm -rf $(ls)'])('names as substitution words pass: %s', (c) => {
    expect(denied(main(c))).toBe(false)
  })
})
describe('PIPEGAPSREST1211: outside the install root a consumer reaches nothing protected', () => {
  it.each([INTERPRETERS_ACT[0], SED_ACTS[0], LOOPS_ACT[0], SUBSTITUTIONS_ACT[0]])('passes from a cwd outside: %s', (c) => {
    expect(denied(mainOut(c))).toBe(false)
  })
})
