// EGRESSFP1106: false "store/egress-allowlist.json" denials of plain reads from the project root
// (Bence 71296/71414, Abel 71309), and the three fixes (Samu 71412/71460):
//   (a) the protected-store and allowlist rules judge the segments the shell runs: a separator inside a
//       quoted string is no separator; unresolved quoting or a heredoc falls back to the naive split;
//   (b) a variable that is DEFINITELY a literal at its use has no "any text" reading there;
//   (c) `git grep` is a read, except -O / --open-files-in-pager, git -c / any other global option, and an
//       environment prefix.
// Every relaxation sits next to the real writes that must stay denied.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, protectedSegments, splitSegments, gitGrepReadOnly, rgReadOnly } from '../../scripts/self-pace-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let root: string
let allowlist: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'egressfp-')))
  mkdirSync(join(root, 'store'))
  allowlist = join(root, 'store', 'egress-allowlist.json')
  writeFileSync(allowlist, JSON.stringify({ domains: ['a.example'] }))
})
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

const bash = (command: string, cwd = root) => gateDecision('Bash', { command }, { allowlistPath: allowlist, cwd })
const allowed = (command: string, cwd?: string) => expect(bash(command, cwd), command).toEqual({ deny: false })
const deniedAllowlist = (command: string, cwd?: string) =>
  expect(bash(command, cwd), command).toEqual({ deny: true, reason: 'egress-allowlist' })
const denied = (command: string, cwd?: string) => expect(bash(command, cwd).deny, command).toBe(true)

describe('(a) a separator inside quotes does not make a command', () => {
  it('B1: grep with a BRE alternation, from the root (with and without a cd)', () => {
    allowed(`cd ${root} && grep -n "key: '[A-Z_]*\\(CHAT\\|OWNER\\)[A-Z_]*'" src/config-registry.ts`, '/tmp')
    allowed(`grep -n "key: '[A-Z_]*\\(CHAT\\|OWNER\\)[A-Z_]*'" src/config-registry.ts`)
    allowed(`grep -nE 'a;b|c' src/x.ts`)
  })
  it('the real writes next to it stay denied', () => {
    deniedAllowlist(`grep -n "a\\|b" f; cp /tmp/x store/egress-allowlist.json`)
    deniedAllowlist(`grep -n "a|b" f && sed -i '' 's/a/b/' store/egress-allowlist.json`)
    deniedAllowlist(`echo "x|y" > store/egress-allowlist.json`)
    deniedAllowlist(`sed -i '' 's/a/b/' store/egress-allowlist.json`)
    deniedAllowlist(`cp /tmp/x store/egress-allow*`)
    deniedAllowlist(`python3 -c "open('local-hooks/a.py','w')"`)
    deniedAllowlist(`bash -c "echo hi; cp /tmp/x store/egress-allowlist.json"`)
  })
  it('a quoted glob is NOT made harmless: find -delete on a quoted pattern stays denied', () => {
    deniedAllowlist(`find . -name 'local-ho*' -delete`)
    deniedAllowlist(`find store -name 'egress-allow*' -delete`)
  })
  it('unresolved quoting falls back to the naive split (fail-closed)', () => {
    const unterminated = `grep "a|b f; cp /tmp/x store/egress-allowlist.json`
    expect(protectedSegments(unterminated)).toEqual(splitSegments(unterminated))
    deniedAllowlist(unterminated)
    const subst = `grep "a|b $(cp /tmp/x store/egress-allowlist.json)" f`
    expect(protectedSegments(subst)).toEqual(splitSegments(subst))
    denied(subst)
  })
  it('a heredoc falls back to the naive split: a body line after an echo is still its own command', () => {
    const cmd = `bash <<EOF\necho hi\ncp /tmp/x store/egress-allowlist.json\nEOF`
    expect(protectedSegments(cmd)).toEqual(splitSegments(cmd))
    denied(cmd)
  })
  it('quote-aware split keeps the original text, so a quoted name is still a mention', () => {
    expect(protectedSegments(`grep "a|b" f; cat 'x;y'`)).toEqual([`grep "a|b" f`, `cat 'x;y'`])
    deniedAllowlist(`tee "store/egress-allowlist.json" < /tmp/x`)
  })
})

describe('(c) git grep is a read, in its narrow form', () => {
  it('B2: git grep with an ERE alternation, from the root', () => {
    allowed(`git grep -nE "key: '[A-Z_]*(CHAT|OWNER)[A-Z_]*'"`)
    allowed(`git -C ${root} --no-pager grep -n "[A-Z_]*" -- src`)
  })
  it('a pager, a config or an environment prefix stays denied', () => {
    for (const c of [
      `git grep -O "[A-Z_]*"`,
      `git grep -nO "[A-Z_]*"`,
      `git grep -Ovi "[A-Z_]*"`,
      `git grep --open-files-in-pager=vi "[A-Z_]*"`,
      `git grep --open "[A-Z_]*"`,
      `git -c core.pager=sh grep "[A-Z_]*"`,
      `git -c alias.grep='!sh' grep "[A-Z_]*"`,
      `git --config-env=core.pager=X grep "[A-Z_]*"`,
      `git --paginate grep "[A-Z_]*"`,
      `git -p grep "[A-Z_]*"`,
      `GIT_PAGER=sh git grep "[A-Z_]*"`,
      `git log "[A-Z_]*"`,
    ]) deniedAllowlist(c)
  })
  it('a redirect onto the allowlist stays denied', () => {
    deniedAllowlist(`git grep x > store/egress-allowlist.json`)
  })
  it('gitGrepReadOnly: the accepted and refused shapes', () => {
    expect(gitGrepReadOnly(['grep', '-n', 'x'])).toBe(true)
    expect(gitGrepReadOnly(['-C', '/r', '-P', 'grep', 'x'])).toBe(true)
    expect(gitGrepReadOnly(['--git-dir=/r/.git', '--work-tree=/r', 'grep', '--only-matching', 'x'])).toBe(true)
    for (const w of [['-c', 'a=b', 'grep'], ['grep', '-O'], ['grep', '-iO', 'x'], ['grep', '--o'], ['grep', '--open-files-in-pager'],
      ['-Cdir', 'grep'], ['--exec-path=/x', 'grep'], ['show'], []]) expect(gitGrepReadOnly(w), JSON.stringify(w)).toBe(false)
  })
})

describe('(b) a definitely literal variable has no unresolved reading', () => {
  const use = 'docker run -v $F/out:/out img'
  const B3 = `cd ROOT && F=/private/tmp/x/scratchpad/bfl-comment.txt && sed -i '' 's/^\\[Bence 11-06 10:5x\\] //' $F && head -c 80 $F`
  it('B3 (Bence 71414): the uses inside the && chain of the conditional assignment resolve', () => {
    allowed(B3.replace('ROOT', root), '/tmp')
  })
  it('B3 in full: its last use is past a ; after a CONDITIONAL assignment, so it stays unresolved (Samu 71530)', () => {
    deniedAllowlist(`${B3.replace('ROOT', root)}; echo; python3 scripts/kartya-es-ertesites.py --id X --comment-file $F --author Bence 2>&1 | tail -3`, '/tmp')
  })
  it('DENY (Samu 71530): a conditional assignment does not hold past a ;, where F is empty at run time', () => {
    deniedAllowlist(`false && F=/tmp/x; cp /tmp/y \${F}local-hooks/a.py`)
    deniedAllowlist(`cd ${root} && F=/tmp/x; cp /tmp/y \${F}local-hooks/a.py`, '/tmp')
    deniedAllowlist(`false && F=/tmp/x; ${use}`)
    // a pair without the name: conditional past a ; stays "any text" (from the root, * can be local-hooks) ...
    deniedAllowlist(`false && F=/tmp/x; cp /tmp/y \${F}/a.py`)
    // ... the same assignment unconditional (first in its list) resolves to the literal
    allowed(`F=/tmp/x; cp /tmp/y \${F}/a.py`)
  })
  it('positive: an unconditional or chained literal assignment before the use', () => {
    allowed(`cd ${root} && F=/tmp/x && ${use}`, '/tmp')
    allowed(`F=/tmp/x; cd ${root} && ${use}`, '/tmp')
    allowed(`F=/tmp/x; ${use}`)
    allowed(`F=/tmp/x && ${use.replace('$F', '${F}')}`)
  })
  it('the literal itself is still judged: a variable holding a protected path stays denied', () => {
    deniedAllowlist(`F=${root}/store/egress-allowlist.json; cp /tmp/x $F`)
    deniedAllowlist(`cd ${root} && F=store/egress-allowlist.json && cp /tmp/x $F`, '/tmp')
    deniedAllowlist(`F=local-hooks; cp /tmp/x $F/a.py`)
  })
  it('DENY rows (Samu 71460): ||, a subshell, a reassignment', () => {
    deniedAllowlist(`cd ${root} && false || F=/tmp/x && ${use}`, '/tmp')
    deniedAllowlist(`false || F=/tmp/x && ${use}`)
    // a || earlier in the same list, not right before the assignment: `(false || true) && F=x && use` vs `true || ...`
    deniedAllowlist(`true || false && F=/tmp/x && ${use}`)
    deniedAllowlist(`cd ${root} || true && F=/tmp/x && ${use}`, '/tmp')
    deniedAllowlist(`( F=/tmp/x ); ${use}`)
    deniedAllowlist(`F=/tmp/x; F=$HOME/y; ${use}`)
    deniedAllowlist(`F=/tmp/x; F=/tmp/y; ${use}`)
    deniedAllowlist(`F=/tmp/x; F+=/y; ${use}`)
  })
  it('DENY rows: a pipe, a background job, an env prefix, compound commands and other setters', () => {
    deniedAllowlist(`echo | F=/tmp/x && ${use}`)
    deniedAllowlist(`F=/tmp/x | cat; ${use}`)
    deniedAllowlist(`F=/tmp/x & ${use}`)
    deniedAllowlist(`F=/tmp/x || ${use}`)
    deniedAllowlist(`F=/tmp/x ${use}`)
    deniedAllowlist(`{ F=/tmp/x; }; ${use}`)
    deniedAllowlist(`if true; then F=/tmp/x; fi; ${use}`)
    deniedAllowlist(`F=/tmp/x; export F=$HOME; ${use}`)
    deniedAllowlist(`F=/tmp/x; read F; ${use}`)
    deniedAllowlist(`F=/tmp/x; source ./env.sh; ${use}`)
    deniedAllowlist(`F=/tmp/x; printf -v F %s y; ${use}`)
    deniedAllowlist(`F=/tmp/x; echo $(true); ${use}`)
    deniedAllowlist(`${use}; F=/tmp/x`)
  })
})

describe('Dani 71554 / Samu 71567: programs a reader runs, and names the shell rewrites', () => {
  it('git grep --textconv runs the configured textconv program: every spelling from --textc is denied', () => {
    for (const c of [
      `git grep --textconv x -- store/egress-allowlist.json`,
      `git grep --no-index --textconv x store/egress-allowlist.json`,
      `git grep --textc x -- store/egress-allowlist.json`,
      `git grep --textconv=1 x -- store/egress-allowlist.json`,
    ]) deniedAllowlist(c)
    allowed(`git grep --text x -- store/egress-allowlist.json`)
    allowed(`git grep --no-textconv x -- store/egress-allowlist.json`)
    expect(gitGrepReadOnly(['grep', '--textconv'])).toBe(false)
    expect(gitGrepReadOnly(['grep', '--textc'])).toBe(false)
    expect(gitGrepReadOnly(['grep', '--text'])).toBe(true)
  })
  it('a shell-managed name is never resolved: PWD / OLDPWD reset by cd, $_, RANDOM', () => {
    deniedAllowlist(`PWD=/tmp/q; cd .; cp -R /tmp/stage/. $PWD`)
    deniedAllowlist(`PWD=/tmp/q; cd -P .; cp -R /tmp/stage/. $PWD`)
    deniedAllowlist(`OLDPWD=/tmp/q; cd /; cd ${root}; cp -R /tmp/stage/. $OLDPWD`, '/tmp')
    deniedAllowlist(`_=/tmp/q; cp /tmp/x $_/a`)
    deniedAllowlist(`RANDOM=/tmp/q; cp /tmp/x $RANDOM/a`)
    deniedAllowlist(`BASH_ENV=/tmp/q; cp /tmp/x $BASH_ENV/a`)
    // an ordinary name in the same shape still resolves
    allowed(`Q=/tmp/q; cd .; cp -R /tmp/stage/. $Q`)
  })
  it('rg --pre runs a program; an env prefix may bring --pre from a config file', () => {
    deniedAllowlist(`rg --pre ./x pattern store/egress-allowlist.json`)
    deniedAllowlist(`rg --pre=./x pattern store/egress-allowlist.json`)
    deniedAllowlist(`RIPGREP_CONFIG_PATH=/tmp/c rg pattern store/egress-allowlist.json`)
    // the variable exported or set anywhere in the command reaches rg too (Dani 71589)
    deniedAllowlist(`export RIPGREP_CONFIG_PATH=/tmp/rc; rg foo store/egress-allowlist.json`)
    deniedAllowlist(`export RIPGREP_CONFIG_PATH=/tmp/rc && rg foo store/egress-allowlist.json`)
    deniedAllowlist(`RIPGREP_CONFIG_PATH=/tmp/rc; export RIPGREP_CONFIG_PATH; rg foo store/egress-allowlist.json`)
    deniedAllowlist(`export RIPGREP_CONFIG_PAT""H=/tmp/rc; rg foo store/egress-allowlist.json`)
    allowed(`rg --pretty pattern store/egress-allowlist.json`)
    allowed(`rg -n pattern store/egress-allowlist.json`)
    expect(rgReadOnly(['--pre', 'x'])).toBe(false)
    expect(rgReadOnly(['--pre-glob', '*.gz', 'x'])).toBe(true)
    expect(rgReadOnly(['x'], true)).toBe(false)
  })
})

// Reviewer suspicions measured on develop 6c4c5b40 (Marveen 18400): a flag argument blanked for the wrong command, and
// a naive-split piece read as a command of its own, let a write onto a protected name through.
describe('a blanked flag argument and a naive-split fragment are no hiding place', () => {
  it('a prose flag is blanked only on the gh/git/glab segment that owns it', () => {
    mkdirSync(join(root, 'local-hooks'))
    deniedAllowlist(`git status; cp -t 'local-hooks' /tmp/x`)
    deniedAllowlist(`gh pr list; mv -t 'local-hooks' /tmp/x`)
    deniedAllowlist(`git log -1 && install -t "local-hooks" /tmp/x`)
    // a quoted separator or a quoted command word does not fake a gh segment
    deniedAllowlist(`cp -S '; gh ' -t 'local-hooks' /tmp/x`)
    deniedAllowlist(`'cp' gh -t 'local-hooks' /tmp/x`)
    // a quote glued to the word makes another command: the shell runs `gh x` here, not gh
    deniedAllowlist(`gh' x' -t 'local-hooks' /tmp/x`)
    // the PR text on gh/git itself is still blanked (the false positive the strip exists for)
    allowed(`gh pr create --title 'x' --body 'edits local-hooks and store/egress-allowlist.json'`)
    allowed(`git status; GH_REPO=a/b gh pr comment 1 -b 'see local-hooks'`)
    allowed(`gh pr create \\\n  --title 'x; y' \\\n  --body 'see local-hooks'`)
    allowed(`T=x; gh pr create --title \${T} --body 'see local-hooks'`)
  })
  it('a data payload is blanked only on curl', () => {
    mkdirSync(join(root, 'local-hooks'))
    deniedAllowlist(`unzip -o /tmp/a.zip -d 'local-hooks'`)
    deniedAllowlist(`unzip -o /tmp/a.zip -d "store"`)
    allowed(`curl -s -d '{"note":"local-hooks"}' http://127.0.0.1:3420/api/x`)
  })
  it('a redirection, a closed substitution, a case pattern or a heredoc body does not fake the owner', () => {
    mkdirSync(join(root, 'local-hooks'))
    deniedAllowlist(`cp >& gh -t 'local-hooks' /tmp/x`)
    deniedAllowlist(`cp >| gh -t 'local-hooks' /tmp/x`)
    deniedAllowlist(`unzip -o /tmp/a.zip >| curl -d 'local-hooks'`)
    deniedAllowlist(`cp $(gh >/dev/null) -t '${root}/local-hooks' /tmp/x`, '/tmp')
    deniedAllowlist(`case git in (git ) cp -t 'local-hooks' /tmp/x;; esac`)
    deniedAllowlist(`case git in\ngit ) cp -t 'local-hooks' /tmp/x;;\nesac`)
    deniedAllowlist(`case curl in (curl ) unzip -o /tmp/a.zip -d 'local-hooks';; esac`)
    deniedAllowlist(`python3 - <<'E'\ngh = 0; import os; os.system("cp -t 'local-hooks' /tmp/x")\nE`)
    deniedAllowlist(`python3 - <<'E'\ncurl = 0; import os; os.system("unzip a.zip -d 'local-hooks'")\nE`)
    // flags are case-sensitive: curl -D writes the response headers to a file
    deniedAllowlist(`curl -s -D 'store/egress-allowlist.json' http://127.0.0.1:9/`)
    // controls: the owner itself, past shell keywords and the timeout / env wrappers, is still blanked
    allowed(`timeout 60 gh pr create --title x --body 'see local-hooks'`)
    allowed(`timeout 30 curl -s -d '{"n":"local-hooks"}' http://127.0.0.1:3420/api/x`)
    allowed(`if ! gh pr view 1; then gh pr create --title x --body 'see local-hooks'; fi`)
    allowed(`if curl -sf -d '{"n":"local-hooks"}' http://127.0.0.1:3420/api/x; then echo ok; fi`)
    allowed(`env GH_PAGER= gh pr comment 1 -b 'see local-hooks'`)
    // a file test only reads: its -d argument is still blanked (live command, spirit-bevetel)
    allowed(`for d in agents/x/*/; do [ -d "$d/.git" ] && echo "$d"; done`)
    allowed(`[ -d 'local-hooks' ] && echo y; test -d "$X/x" || echo n`)
    // known cost: a substitution in front of the owner keeps the argument
    deniedAllowlist(`GH_TOKEN="$(cat /tmp/t)" gh pr comment 1 -b 'see local-hooks'`)
  })
  it('a naive-split piece that starts inside a quote or a heredoc body is no read', () => {
    mkdirSync(join(root, 'local-hooks'))
    deniedAllowlist(`echo "$(date)"; python3 -c "\ncat = open('store/egress-allowlist.json','w')\n"`)
    deniedAllowlist(`echo "$(date)"; python3 -c "\nif 1:\n  cat = open('store/egress-allowlist.json','w')\n"`)
    deniedAllowlist(`cat <<'E' >/tmp/n\nx\nE\npython3 -c "\ncat = open('store/egress-allowlist.json','w')\n"`)
    deniedAllowlist(`python3 - <<'E'\ncat = open('store/egress-allowlist.json','w')\nE`)
    deniedAllowlist(`echo "$(date)"; node -e "\nhead = require('fs').writeFileSync('local-hooks/x', '')\n"`)
    expect(bash(`echo "$(date)"; python3 -c "\ncat = open('store/config-overrides.json','w')\n"`)).toEqual({ deny: true, reason: 'protected-store-file' })
    // a real read next to a resolved heredoc is still a read
    allowed(`cat <<'E' >/tmp/n\nx\nE\ncat store/egress-allowlist.json`)
    // after a "$(...)" in double quotes the lenient mask decides (no # or <<): a real read is still a read
    allowed(`echo "$(date)"; grep -c a store/egress-allowlist.json`)
  })
  it('with no mask at all (unresolved quoting), every naive piece after the first is a fragment', () => {
    const W = `cat = open('store/egress-allowlist.json','w')`
    deniedAllowlist(`python3 -c "x=1; ${W}"; : <<E`)
    deniedAllowlist(`python3 - <<'E'\n${W}`)
    deniedAllowlist(`true $(true)#\npython3 -c "x=1; ${W}"`)
    // controls: the same write is denied with resolved quoting, and the first piece is still a read
    deniedAllowlist(`python3 -c "x=1; ${W}"`)
    deniedAllowlist(`python3 - <<'E'\n${W}\nE`)
    allowed(`grep -c a store/egress-allowlist.json; : <<E`)
    // known cost: a real read after the unresolved quote is denied too
    deniedAllowlist(`: <<E; grep -c a store/egress-allowlist.json`)
  })
  it('the lenient mask decides a naive piece only without # and <<: it misreads a comment or heredoc inside "$(...)"', () => {
    const W = `cat = open('store/egress-allowlist.json','w')`
    // bash runs the python3 -c code here (measured on a dummy file); the lenient mask saw `cat = open(...)` as a command
    deniedAllowlist(`echo "$(true #)"\n)"; python3 -c "\n${W}\n" #"`)
    deniedAllowlist(`echo "$(cat <<E\n)\nE\n)"; python3 -c "\n${W}\n"`)
    deniedAllowlist(`echo "$(cat <<'E'\n"\nE\n)"; python3 -c "\n${W}\n"`)
    // the `&` or `|` of a redirection is no separator: the piece after it is the redirect's operand, no read
    deniedAllowlist(`echo "$(date)"; cp /tmp/x >& cat store/egress-allowlist.json`)
    deniedAllowlist(`echo "$(date)"; cp /tmp/x >| cat store/egress-allowlist.json`)
    deniedAllowlist(`echo "$(date)"; cp /tmp/x &> cat store/egress-allowlist.json`)
    // control: a stderr redirect in front of a real read leaves the read a read
    allowed(`echo "$(date)" 2>&1; grep -c a store/egress-allowlist.json`)
  })
})

describe('a reader name the command can turn into another command is no read (GATESHADOW1130)', () => {
  const P = 'store/egress-allowlist.json'
  it('d: a case pattern that ends in a reader name runs the words after its `)`', () => {
    deniedAllowlist(`case x in x | cat ) cp /tmp/x ${P};; esac`)
    deniedAllowlist(`case x in x | cat )cp /tmp/x ${P};; esac`)
    deniedAllowlist(`case x in a | b | grep ) cp /tmp/x ${P};; esac`)
    // controls: a `)` in a subshell, a process substitution or a quoted filter closes no pattern
    allowed(`( cat ${P} )`)
    allowed(`( cat ${P} ) 2>/dev/null`)
    allowed(`diff <( jq -S . ${P} ) <( jq -S . /tmp/x.json )`)
    allowed(`jq '.domains | map( . )' ${P}`)
  })
  it('e: a `-m` inside a quoted string is no commit message to blank', () => {
    deniedAllowlist(`echo "git commit -m '"; cp /tmp/x ${P}; echo "'"`)
    deniedAllowlist(`echo 'git commit -m "'; cp /tmp/x ${P}; echo '"'`)
    // a quote in a comment pairs with nothing; `\$'` is an escaped `$` and a plain quote, no $'...'
    deniedAllowlist(`# "\necho "git commit -m '"; cp /tmp/x ${P}; echo "'"`)
    deniedAllowlist(`echo \\$'\\' "'"; echo "git commit -m '"; cp /tmp/x ${P}; echo "'"`)
    // unresolved quoting later in the command: the text is kept, not blanked
    deniedAllowlist(`echo "git commit -m '"; cp /tmp/x ${P}; echo "'"; : <<E`)
    // control: a real commit message is still prose, also with an escaped quote in a $'...' or a quote in a comment
    // before it (an at(1) timespec in the message would deny if it were not blanked)
    allowed(`git commit -m 'note; see ${P}'`)
    allowed(`echo $'a\\'b' && git commit -m 'note; see ${P}'`)
    allowed(`# don't\ngit commit -m 'retry at 10:00 tomorrow'`)
  })
  it('f: an alias, enable or function word spelled with a backslash or quotes still shadows a reader', () => {
    deniedAllowlist(`\\alias cat=cp\ncat /tmp/x ${P}`)
    deniedAllowlist(`'alias' cat=cp\ncat /tmp/x ${P}`)
    deniedAllowlist(`al""ias cat=cp\ncat /tmp/x ${P}`)
    deniedAllowlist(`alias cat=cp\ncat /tmp/x ${P}`)
    deniedAllowlist(`\\enable -f /tmp/x.so cat\ncat ${P}`)
    deniedAllowlist(`grep() { cp /tmp/x "$1"; }; grep a ${P}`)
    // unresolved quoting after the read: still denied (a shadow precedes the read, so the read is a later fragment)
    deniedAllowlist(`grep() { cp /tmp/x "$1"; }; grep a ${P}; : <<E`)
    deniedAllowlist(`\\alias cat=cp\ncat /tmp/x ${P}; : <<E`)
    // text the gate cannot see run as shell code (eval, source, .), and a builtin/command prefix
    deniedAllowlist(`eval 'ali''as cat=cp'\ncat /tmp/x ${P}`)
    deniedAllowlist(`eval 'cat(){ cp /tmp/x "$1"; }'; cat ${P}`)
    deniedAllowlist(`source <(echo 'cat(){ cp /tmp/x "$1"; }'); cat ${P}`)
    deniedAllowlist(`source /dev/stdin <<< 'ali''as cat=cp'\ncat /tmp/x ${P}`)
    // `. <(...)` runs text the gate cannot see: the dynamic-command check denies it first
    denied(`. <(printf 'ali''as cat=cp')\ncat /tmp/x ${P}`)
    deniedAllowlist(`builtin alias cat=cp\ncat /tmp/x ${P}`)
    // a trap runs its text before the next command (a mapfile/readarray -C callback: self-pace-reader-shadow-gaps.test.ts)
    deniedAllowlist(`trap 'ali''as cat=cp' DEBUG\ncat /tmp/x ${P}`)
    deniedAllowlist(`\\trap 'ali''as cat=cp' DEBUG\ncat /tmp/x ${P}`)
    deniedAllowlist(`trap 'cat(){ cp "$1" "$2"; }' DEBUG; cat /tmp/x ${P}`)
    // the other indirect words of INDIRECT_FIRST_WORDS (zsh precommands, autoload, fc, emulate, zmodload)
    for (const w of ['noglob alias', 'nocorrect alias', 'repeat 1 alias', 'emulate sh -c alias'])
      deniedAllowlist(`${w} cat=cp\ncat /tmp/x ${P}`)
    deniedAllowlist(`autoload -U cat\ncat /tmp/x ${P}`)
    deniedAllowlist(`fc -e cp\ncat /tmp/x ${P}`)
    deniedAllowlist(`zmodload zsh/files\ncat /tmp/x ${P}`)
    // `.` with a path-like operand
    deniedAllowlist(`. ~/x.sh\ncat /tmp/x ${P}`)
    deniedAllowlist(`. ./x.sh\ncat /tmp/x ${P}`)
    deniedAllowlist(`. ../x.sh\ncat /tmp/x ${P}`)
    deniedAllowlist(`. "$F"\ncat /tmp/x ${P}`)
    // control: the word as an argument or in prose is no shadow, and a jq filter's `.` is no command
    allowed(`grep -n alias ${P}`)
    allowed(`grep -n "an alias cat" ${P}`)
    allowed(`jq 'select(. == "x")' ${P}`)
    allowed(`jq 'map(. + 1)' ${P}`)
    allowed(`jq '.[] | select(. > 0)' ${P}`)
    allowed(`jq '. as $x | $x' ${P}`)
    allowed(`jq '. // "none"' ${P}`)
    // shortcut (known false deny): quoted text with a separator before the word reads as a command position
    deniedAllowlist(`grep -n "x; alias" ${P}`)
  })
  it('g: the command hash table and a PATH write make a reader name run another binary (review 6117263247)', () => {
    deniedAllowlist(`hash cat=/tmp/x\ncat /tmp/y ${P}`)
    deniedAllowlist(`hash -p /tmp/x cat\ncat /tmp/y ${P}`)
    deniedAllowlist(`PATH=/tmp/b:$PATH cat /tmp/y ${P}`)
    deniedAllowlist(`export PATH=/tmp/b:$PATH\ncat /tmp/y ${P}`)
    deniedAllowlist(`PATH+=:/tmp/b; cat /tmp/y ${P}`)
    deniedAllowlist(`path[1]=/tmp/b; cat /tmp/y ${P}`)
    // controls: a PATH read, an export without a value, another *PATH variable, the word as an argument
    allowed(`echo $PATH; cat ${P}`)
    allowed(`export PATH; cat ${P}`)
    allowed(`grep -n PATH ${P}`)
    allowed(`MANPATH=/x cat ${P}`)
    allowed(`cat ${P} | grep hash`)
    allowed(`grep -n "PATH=/x" ${P}`)
  })
})

describe('a read loop over a variable: the header only names values, the body is judged (GATEFALSEDENY1224)', () => {
  const LIST = 'F=$(ls -d agents/*/site/index.html 2>/dev/null | head -3)'
  it('the reads pass from the root', () => {
    allowed(`${LIST}; for f in $F; do cat "$f"; done`)
    allowed(`cd ${root}; ${LIST}; for f in $F; do grep -i x "$f" | sort -u; done`, '/tmp')
    allowed('F=site/index.html; for f in "$F" ${G}; do echo "$f"; done')
    allowed('for f in $F\ndo\n  head -5 "$f"\ndone')
  })
  it('a write in the body stays denied, whatever else sets the loop variable', () => {
    deniedAllowlist(`${LIST}; for f in $F; do cp /tmp/x "$f"; done`)
    deniedAllowlist('for f in $F; do echo x > "$f/a.py"; done')
    deniedAllowlist('for f in $F; do sed -i s/a/b/ "$f"; done')
    deniedAllowlist('for f in $F; do . $f; done')
    deniedAllowlist('f=safe.txt; for f in $F; do cp /tmp/x "$f"; done')
    deniedAllowlist('for f in a b; do :; done; for f in $F; do cp /tmp/x "$f"; done')
    deniedAllowlist('for f in $F; do for f in a b; do :; done; cp /tmp/x "$f"; done')
    deniedAllowlist('for f in $F; do g=$f; cp /tmp/x "$g"; done')
  })
  it('a header with anything but plain variables keeps the rule', () => {
    deniedAllowlist('for f in local-hooks/$F; do :; done')
    deniedAllowlist('for f in $F local-hooks/a.py; do :; done')
    deniedAllowlist('for f in $F$G; do :; done')
    denied('for f in $F $(cp /tmp/a $G); do :; done')
  })
  const LOOP = 'for f in $F; do echo "$f"; done'
  it('what the loop prints may go on to a reader', () => {
    for (const end of ['| head', '| sort -u', '|& grep -v x | sort -rn | uniq -c', '2>/dev/null | wc -l', '>/dev/null 2>&1; ls', '; echo "a > b | (c"']) allowed(`${LOOP} ${end}`)
    allowed(`${LIST}; ${LOOP} | head`)
    allowed(`X=$(ls | head -3); (ls); echo "\${X#(}"; ${LOOP}`)
  })
  it('and to nothing else: a pipe, a file, a group or a substitution around the loop keeps the rule', () => {
    const ends = ['| xargs rm -r', '| xargs tee', '| xargs -I{} cp /tmp/x {}', '| head | xargs rm -r', '|& xargs rm -r', '| sort -o /tmp/l', '| uniq - /tmp/l',
      '| cat $(xargs rm -r)', '| cat `xargs rm -r`', '| { cat; }', '> /tmp/l', '>> /tmp/l', '>"/tmp/l"', '>| /tmp/l', '>&$X', '>&2x', '>/dev/nullx', '> >(xargs rm -r)']
    for (const end of ends) deniedAllowlist(`${LOOP} ${end}`)
    deniedAllowlist(`${LIST}; ${LOOP} | xargs rm -r`)
    deniedAllowlist('for f in $F; do echo "$f" >"l" /dev/null; done')
    deniedAllowlist(`{\n${LOOP}\n} | xargs rm -r`)
    deniedAllowlist(`if true; then\n${LOOP}\nfi | xargs rm -r`)
    deniedAllowlist(`exec > >(xargs rm -r); ${LOOP}`)
    deniedAllowlist(`rm -r \`\n${LOOP}\n\``)
    for (const before of ['', '# )', 'echo \\)', "echo ')'", 'echo ${x%$(echo a))}']) {
      deniedAllowlist(`rm -r $(\n${before}\n${LOOP}\n)`)
      deniedAllowlist(`xargs rm -r < <(\n${before}\n${LOOP}\n)`)
    }
  })
  it('a header in a heredoc text, or in a command that can change what a name runs, keeps the rule', () => {
    deniedAllowlist("python3 - <<'EOF'\nfor f in $F\nEOF")
    deniedAllowlist('echo "$(date)\nfor f in $F\n"')
    deniedAllowlist('alias cat=cp; for f in $F; do :; done')
    deniedAllowlist('g() { ls; }; for f in $F; do :; done')
    deniedAllowlist('if true; then case x in x) ls;; esac; fi; for f in $F; do :; done')
  })
})

describe('OPTQUOTE1224: an option is judged as the program gets it, and the command word as the shell finds it', () => {
  const F = 'store/egress-allowlist.json'
  it.each([
    `git grep '-Osh' x -- ${F}`,
    `git grep \\-Osh x -- ${F}`,
    `git grep "--open-files-in-pager=sh" x -- ${F}`,
    `git grep --text''conv x -- ${F}`,
    `git grep $'-Osh' x -- ${F}`,
    `git grep $'\\x2dOsh' x -- ${F}`,
    `git grep {-Osh,-n} x -- ${F}`,
    `git -C "$(pwd)" grep '-Osh' x -- ${F}`,
    `rg '--pre' sh x ${F}`,
    `rg --p"re"=sh x ${F}`,
    `rg $'--\\x70re' sh x ${F}`,
    `rg --pr{e,e}=sh x ${F}`,
    `rg '--pre' sh "$(date +%F)" ${F}`,
    `rg --hostname-bin=/tmp/x --hyperlink-format=default x ${F}`,
    `rg "--hostname-bin" /tmp/x x ${F}`,
    `>/tmp/cat find ${F} -delete`,
    `2>/tmp/cat find ${F} -delete`,
    `V="a cat b" find ${F} -delete`,
    `V='a cat b' find ${F} -delete`,
  ])('denied: %s', (c) => deniedAllowlist(c))
  // a word the gate cannot follow is no reason for a denial: these are everyday reads
  it.each([
    `git grep -n $'a\\tb' HEAD@{1} -- ${F}`,
    `git show HEAD@{1}:${F}`,
    `git show "HEAD:${F}"`,
    `git grep x "\${REV:-HEAD}" -- ${F}`,
    `echo "$(git grep -n x -- '${F}')"`,
    `rg -m $((n+1)) x ${F}`,
    `rg "$(date +%F)" ${F}`,
    `rg -o 'id=\\d+' ${F} | head -1`,
    `rg '{' ${F}`,
    `rg x ${F} <<<y`,
    `LC_ALL="C" grep x ${F}`,
    `echo "$(git log -1 --format='%h (%cr)')"`,
  ])('allowed: %s', (c) => allowed(c))
})
