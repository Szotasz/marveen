#!/usr/bin/env node
// PreToolUse hook (matcher: Bash): nothing fetched from a foreign source is run (GHCOMMENTMALWARE1220).
//
// WHY. Fake "fix" comments under GitHub issues and PRs end with one line that fetches a stealer and runs it
// (owner request 2026-12-20). The Bash egress parser already denies the best-known shapes (a download piped straight
// into a shell, a decoded command run). Measured the same day with its classify(), these passed: a gist saved with
// `gh gist view --raw > f` and then run, `gh api .../contents/... > f`, `gh release download` from a foreign repo,
// `git clone` of a foreign repo and a build or script run in it, `npx -y <pkg>`, `npm install -g <pkg>`,
// `pip3 install <pkg>` and `git apply <received file>`. The owner decided (2026-12-20): a gate for every agent, the
// main agent included.
//
// WHAT IS JUDGED, per Bash command (every text it carries: $(...) and backtick bodies, function bodies, heredocs fed
// to a shell, the quoted text of `bash -c` / `eval` and the like):
// (a) A FOREIGN DOWNLOAD: `gh gist view|clone`, `gh api` of repo contents / raw / tarball / zipball / blobs / release
//     assets / gists / build artifacts, any repo path with a raw, diff or patch media type (a commit's patch, a PR's
//     diff), a GraphQL file `object(...)`, `gh release download` and `gh run download` with -R/--repo or GH_REPO,
//     `gh repo clone`, `gh extension install`, `git clone` of a URL, and `curl` / `wget` from a GitHub code host
//     (GITHUB_CODE_HOSTS: github.com, its api, gist and codeload hosts, raw.github.com, the raw, gist, objects,
//     release-assets, media and patch-diff .githubusercontent.com hosts, and <owner>.github.io). Foreign = a gist (its
//     owner is not visible), a non-GitHub URL, a GitHub path with `.`/`..` segments, or `%` or `\` in its owner part,
//     a GitHub owner not on the own-owner list, and a clone whose URL a `-c`/`--config`/GIT_CONFIG_* setting can
//     rewrite. Variables set earlier in the command are put into gh's words before the owner is read.
//     A foreign download next to any segment that is not a known READER (cat, grep, head, `sed -n`, jq, shasum, a
//     list or test of an archive and the like) or plain structure: DENIED. A known WRITER (cp, tee, sort -o, tar c -f,
//     base64 -o...) passes, and every file the command writes (its redirections and the writers' destinations) goes
//     into the ledger. Third round (Samu 47960): awk, sed and jq read only with a literal program (no `$`, backtick or
//     substitution in it); a reader or writer given an environment assignment or export off a short list (LC_*, LANG,
//     TZ, NO_COLOR, COLUMNS, TERM...), or `set -a`, is none; so is one whose option names a program (tar -I,
//     --use-compress-program, --to-command; rg --pre; sort --compress-program; git grep -O; --upload-pack); less, more,
//     ag, ack and bat are no readers; `x --version` / `x --help` is structure only with nothing on stdin, and a short
//     -v, -V or -h never is. So a shell off the usual list (tcsh, csh, ash, tclsh, xonsh...), a scheduler (crontab, at,
//     batch, launchctl), ssh or `sqlite3 .shell` next to a download is denied too. RUNS (for the rules below) = a
//     shell, an interpreter, a builder or package tool, a scheduler, eval, expect, `awk -f`, a command word made by a
//     substitution or a variable, a path word, or an env assignment that steers what runs (PATH=, PYTHONPATH=,
//     BASH_ENV= and the like); also the command xargs, `find -exec` and corepack run.
//     A substitution body that downloads, or reads a ledger path, next to anything that runs: DENIED (eval "$(...)",
//     `bash <(...)`, a here-string, `x=$(...); bash -c "$x"`). Alone, a download passes, and the file or directory it
//     writes goes into the download ledger. A destination the gate cannot read (a variable, `gh release download`
//     without -D/-O, `tar x` without -C): DENIED, write it literally. `git config url.*.insteadOf` and a
//     `<helper>::` remote (ext::...) are DENIED outright.
// (b) A ledger path in a later command: a segment whose cwd, or any of whose words (globs and braces expanded
//     against the disk, `if=`/`--x=` values, glued `-X<p>` values, `file://` URLs, env assignment values, and a
//     ledger path written inside a longer word) lies under a ledger path, or that is piped from one, must be a
//     known reader or a recorded writer; anything else: DENIED. A command that reads a ledger path anywhere (also in a
//     substitution or into a variable) has only known readers, writers and structure in every segment, as (a). A subshell `(cd x; make)` counts as a cd. git in a
//     ledger repo whose own .git/config runs a program or which brings its own hooks: DENIED. A copy out of a ledger path (cp, mv, rsync, ditto, ln,
//     install, an output redirection of a segment that names a ledger path, `tar x -C`, `unzip -d`, `dd of=`,
//     `pax -r`, `cpio`, `7z -o`, a decompressor's output) puts the copy into the ledger too. A file written with the Write tool is
//     never in the ledger, so our own scripts are not touched. Paths that no longer exist drop out of the ledger.
// (c) = (a) + (b) for `git clone`: clone and build in one command is denied; the clone dir is in the ledger after.
// (d) A package that is not the project's locked dependency: `npx` / `npm exec` / `bunx` / `pnpm dlx` / `yarn dlx`
//     of a package with no local bin, `npm|pnpm|yarn|bun add|install <spec>` (also -g), `pip|pip3|python -m pip|uv pip
//     install <spec>`, `pipx install|run`, `uvx`, `uv tool install|run`: DENIED unless the package is on the owner's
//     allowed list. Also `npm init|create <x>`, `yarn|pnpm|bun create`, `bun x`, `npm it|link <x>`, `npm exec -c`,
//     `python -mpip`, `python -m pipx`, `pip -r|-c <URL>`, `pip -e <VCS or URL>`, `uv add`, `uv run --with`. A listed
//     name passes only as itself (a bare name, a version, a range or a tag): an alias, a URL or git spec, a registry
//     or index option, or a registry/index env var (npm_config_registry, PIP_INDEX_URL, UV_INDEX_URL...) is DENIED.
//     `npm ci`, a bare `npm install`, `pip install -r <project file>`, `pip install -e .` pass. The subcommand is the
//     first word that is not an option (`pnpm -C . dlx`, `yarn --silent global add`), also behind xargs, `find -exec`
//     and corepack (`corepack yarn@4 add x`; from a URL, or steered by a COREPACK_ variable, corepack itself is DENIED), one
//     behind the other too; `deno` with a remote or npm:/jsr: specifier or a remote --config is the same. A computed one
//     (`pip {install,x}`, `npm $X x`, `echo install x | xargs npm`) is DENIED. So is what a workspace word hands
//     on (`yarn workspace a add x`) and, for npx and the like, the word after an option they do not know. The list holds
//     only for the default source: a registry, index or proxy option or env var, a config written in the same
//     command, or a registry in ~/.npmrc, a project .npmrc or pip.conf DENIES a listed name too.
//     ONE EXCEPTION without the list, pip only (card 588d9847, 2026-12-22): an upgrade of a package ALREADY installed in
//     a venv, when all of it holds (the exact form: docs/download-exec-gate.md): the venv's pip written as a path, its
//     site-packages holding each package with no direct_url.json, its own pip 26.2 or newer, `name==X.Y.Z`,
//     `--only-binary=:all:`, `--no-deps`, `--uploaded-prior-to=P7D` or longer, the source rules above, no pip config
//     file at all (the venv's own pip.conf too), no other argument, and the whole call has the shape of UPGRADE_CALL:
//     the install opens it or follows one `cd <dir> &&`.
// (e) `git apply`, `git am`, `patch` from a ledger path, from ~/Downloads, or from /tmp (outside a session
//     scratchpad, /tmp/claude-*): DENIED. A patch made with `git diff` in our own worktree passes.
// (f) No recorded file may land where it is loaded or run without being named: shell startup files (~/.zshrc and
//     the like), .git/hooks and .git/config, .claude, .husky, node_modules, site-packages, a launch agent, a PATH
//     dir, or the cwd or home itself as a download dir: DENIED.
//
// FILES (both under the install's store/, on the db-write-gate protected list):
// - download-ledger.jsonl: one JSON line per recorded path, written by this gate only.
// - download-allowed.json: the owner's list, {"owners": ["MyOrg"], "npm": ["pkg"], "pip": ["pkg"]}. Missing = none.
//   The product's own GitHub owner (Szotasz) is always own. Built in by the owner's Gromzo decision
//   (agent-marveen-ea01e6b349e8fb59, 2026-12-20, "Mindhárom mehet"): npm netlify-cli and @openai/codex, pip mcp, with
//   the same rules as a listed name (default registry only, a plain spec, no steering).
//
// LIMITS (stated, not hidden): a text-based brake, not isolation. It does not see code a script file or an
// interpreter one-liner builds at run time from a path it computes (a ledger path written out in the one-liner is
// caught by (b); `awk '{system($0)}'` and `sed e` on our own files pass), a curl / wget download from a host other
// than GitHub's (the egress gates judge those), a folder given to PATH in another way than an assignment or one that a
// program computes (`$(pwd)` is read), issue or PR comment
// or search text (`gh api .../comments`, `gh issue view --comments`, `gh search`) fed to a program: it is no foreign
// download here, and the egress parser stops only `| sh` and the shapes it knows, so `| tcsh`, `| vim -v`, `| m4`,
// `| crontab -` or `awk "$(gh api .../comments)"` pass BOTH gates (Samu H6, card GHCOMMENTMALWAREFU1220), an
// operation on the PARENT of a ledger path (`mv dl dl2`, `cp -R dl dl3`, `rsync -a dl/ dl4/`, `tar czf b.tgz dl` and
// unpacking it): the copy or new name is not recorded and the old path drops out, so a later run from it passes
// (Samu H4), a project file a later runner loads without naming it (a Makefile then `make`, package.json then
// `npm test`, a test file then vitest, conftest.py then pytest, .vscode/tasks.json) and home places off the (f) list
// (~/.aws, ~/.config, ~/.docker, ~/.kube, ~/.vim, ~/.zshrc.local, ~/.hammerspoon) (Samu H5), a raw file of an own-owner repo (by design: the owner list decides), a fork PR's code
// fetched with `git fetch`, `gh pr checkout` or `gh pr diff` (owner decision 2026-12-20: the rule covers that), the
// Read and Write tools copying a downloaded text into an own file, a variable whose end the gate cannot tell or that is
// changed in another way than a trim (card GHCOMMENTMALWAREFU1220), a glob
// whose walk reads more than GLOB_WALK entries and reaches a recorded path through a symlink outside the recorded content
// that the walk had not met yet (walkedOut matches the paths, Samu 106851), a recorded path written out inside
// a longer word in another case when the path has no ASCII letter to test the disk's folding with (Samu F7: the walk
// itself compares in disk form), `pnpm exec`, `node --import <URL>`, or other
// package managers (cargo install, go install, brew), a command word taken from a variable in other ways than the one
// closed shape (card GHCOMMENTMALWAREFU1220): a whole-word `$T` or `${T}` whose value one plain or export assignment
// in the same command gives is judged as that command too (`T=npx; $T -y <pkg>`, Samu F1; `E=env; $E -S '...'`, Samu
// 48136), and a `$` among a closed env's words denies. The gate follows no order or scope (a subshell, an assignment
// after the use, unset, declare, read, printf -v), so the value only ADDS a denial: the command is also judged as
// written (Samu R1 on #3710). Such a word that names a shell or eval has its text read as that shell's
// (`S=bash; $S -c '...'`), also when that text sets the next such word (Samu R1 on #3711). A `\$` escaped inside a
// double-quoted text is read as the live `$` the shell hands on (`sh -c "T=npx; \$T -y <pkg>"`, QUOTEDSUBST1226; it
// was read as a blank, Samu N5 on #3711). Not read: a variable behind xargs (`echo <pkg> | xargs $T -y`), a value
// with blanks that bash splits into words (`T="npx -y"; $T <pkg>`, Samu R2), and a text handed on through a variable
// (`T='<text>'; sh -c "$T"`, `eval "$T"`: measured 2026-12-26, the value of a variable is read only as a command word).
// The other ways to name a command pass (Samu 48247): a loop variable, a
// variable assigned twice, a default (`${E:-env}`), a part of a word (`${E}v`, `e$X`), an array, declare, typeset, read,
// a substitution, an alias, a glob in the command word (`/usr/bin/en?`) and zsh's `=env`. A `$'...'` word is read as the
// word the shell makes of it, escapes decoded (QUOTEDSUBST1226: `bash -c $'npm install x'`, `$'\x6epx' -y <pkg>`).
// A local requirements or constraints file (`pip install -r f`,
// `-c f`) passes, also one the same command wrote (Samu 48010, card GHCOMMENTMALWAREFU1220); a URL one is denied.
// Unparseable input passes when it names nothing this gate judges (gh, git, curl, wget, npm, pip...), else it is
// DENIED; a budget overrun denies, and so does a decision that is not made within DECISION_DEADLINE_MS.
// The upgrade exception of (d) believes the files on disk (a dist-info made by hand in an earlier call passes) and does
// not ask that the new version be higher.

import { appendFileSync, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import { commandIndex, functionDefs, insideQuote, liftSubstitutions, shellWords } from './bash-egress-parser.mjs'
import { ansiCReadings } from './db-write-gate.mjs'
import { bothCaseReadings, caseBranches, closedFdReading, commandPosition, coprocReading, everyReading, GROUP_BAR, heredocReadings, oddBlankReading, shellSegments, splitSegments, substitutionReading } from '../self-pace-gate.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
// The env names exist for the tests: gate-run.sh starts the gate from env -i, and a tool call cannot set its own
// hook's environment.
export const LEDGER_FILE = process.env.DOWNLOAD_EXEC_LEDGER_FILE || join(ROOT, 'store', 'download-ledger.jsonl')
export const ALLOWED_FILE = process.env.DOWNLOAD_EXEC_ALLOWED_FILE || join(ROOT, 'store', 'download-allowed.json')
export const OWN_OWNERS = Object.freeze(['szotasz'])
// The owner's Gromzo decision (agent-marveen-ea01e6b349e8fb59, 2026-12-20): three recurring uses the 14-day measurement
// found, always on the list (no agent writes download-allowed.json, and the owner approves in Gromzo only).
export const OWNER_NPM = Object.freeze(['netlify-cli', '@openai/codex'])
export const OWNER_PIP = Object.freeze(['mcp'])
const TAG = 'download-exec-gate (GHCOMMENTMALWARE1220)'

// SEARCHARGDATA1226: the one call whose quoted words are data. A quoted word of `bash <script> "<words>"` is read as
// shell text, since a script may run it. Our own helper's memory-search does not: marveen-api.sh hands every argument
// to scripts/lib/marveen_api.py as argv, and that sends the query URL-encoded in one GET. Measured 2026-12-26: a
// search for a memory about an install (`memory-search elliott "npm install claude"`) was denied as that install.
// The exception is the whole command, not a segment of it: `bash`, the helper that ships beside this gate, the verb,
// an agent name, then words that are bare or quoted with nothing the shell reads inside the quotes (no `$`, backtick,
// backslash, `!` or control character; no `'` in single quotes, no `"` in double ones). Nothing else fits in it: no
// second command, assignment, redirection, substitution, wrapper, option of bash or line break. The helper is written
// as a plain path and is the file itself in the real scripts directory: through a link to it, its `$DIR/lib` would be
// the link's directory. Then ONE reading is left out, and only for these words: they are not queued as shell text
// (textsOf). Every other rule still sees the call and its words.
const OWN_API = join(ROOT, 'scripts', 'marveen-api.sh')
const DATA_BARE = '[\\p{L}\\p{N}_.:,@%+-]+'
const DATA_SINGLE = "'[^'$`\\\\\\p{Cc}]*'"
const DATA_DOUBLE = '"[^"$`\\\\!\\p{Cc}]*"'
const SEARCH_CALL = new RegExp(`^ *bash +([\\p{L}\\p{N}_./@+-]+) +memory-search +[a-z0-9][a-z0-9-]{0,63}((?: +(?:${DATA_BARE}|${DATA_SINGLE}|${DATA_DOUBLE}))+) *$`, 'u')
/** -> the quoted words of an own memory-search call (a Set, as the shell hands them on), or null when it is none. */
export function ownSearchWords(command, cwd) {
  const m = typeof command === 'string' ? SEARCH_CALL.exec(command) : null
  if (!m || m[1].split('/').includes('..')) return null
  const script = resolve(typeof cwd === 'string' && cwd.startsWith('/') ? cwd : process.cwd(), m[1])
  try {
    if (basename(script) !== basename(OWN_API) || !lstatSync(script).isFile()) return null
    if (realpathSync(dirname(script)) !== realpathSync(dirname(OWN_API))) return null
  } catch { return null }
  return new Set([...m[2].matchAll(/'([^']*)'|"([^"]*)"/g)].map((q) => q[1] ?? q[2]))
}
const MAX_TEXTS = 200
const MAX_DEPTH = 8

// Samu N1 (#3694, 2nd round): every shell found on a Mac or a common Linux, not only the usual ones
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'mksh', 'fish', 'busybox', 'tcsh', 'csh', 'ash', 'tclsh',
  'wish', 'elvish', 'nu', 'xonsh', 'rc', 'es', 'yash', 'posh', 'oksh', 'pdksh', 'osh', 'ysh', 'ion', 'sash', 'zsh5'])
// Commands that run a text later: a cron table, an at job, a launchd job (others that run what they read, ssh or
// sqlite3 `.shell`, are no known reader, so the reader rule below stops them next to foreign content)
const SCHEDULERS = new Set(['crontab', 'at', 'batch', 'launchctl'])
// Commands whose quoted arguments are shell text of their own.
const SHELL_TEXT_CMDS = new Set([...SHELLS, 'eval', 'su', 'xargs', 'watch', 'parallel', 'trap', 'script', 'tmux',
  'screen', 'sudo', 'env', 'nohup', 'setsid', 'timeout', 'exec', 'command', 'builtin', 'stdbuf', 'nice', 'time',
  'emulate'])
const INTERPRETERS = /^(?:python[0-9.]*|pypy[0-9.]*|node|nodejs|deno|bun|ruby|perl|php|pwsh|powershell|osascript|tsx|ts-node|lua|rscript|java|swift|dotnet)$/
const BUILDERS = new Set(['make', 'gmake', 'cmake', 'just', 'rake', 'bundle', 'cargo', 'go', 'gradle', 'gradlew', 'mvn',
  'xcodebuild', 'docker', 'podman', 'open', 'source', '.', 'npx', 'bunx', 'pnpx', 'uvx', 'pipx', 'uv', 'pip', 'pip3',
  'npm', 'pnpm', 'yarn', 'git-apply', 'patch'])
const COPIERS = new Set(['cp', 'mv', 'rsync', 'ditto', 'ln', 'install', 'tee'])
const REDIR_OUT = /^(\d*|&)(>>|>\||>)(.*)$/
const REDIR_IN = /^(\d*)<(?![<(])(.*)$/

class BudgetExceeded extends Error {}
// Samu 49796 a: the most values a word or a name is read with once they multiply (`$x$y`, `{a,b}{c,d}`, a repeated
// `+=`); one list written out is not cut. A value left out is a path nobody checked, so past it a word stands for
// everything below its fixed start when the question is the ledger (anyBelow), and elsewhere the command is denied.
const MAX_VALUES = 1024
class TooManyValues extends Error {}
// start: the text before the part that has too many values, read up to a group it opens; rest: that part. A value may be
// absolute, or climb (a path part that is only dots).
function anyBelow(start, rest) {
  const fixed = start.replace(/[{(].*/s, '')
  if (fixed === '' || /(?:^|[/{,\s])\.\.?(?=[/{},\s]|$)/.test(rest)) return ['/***/*']
  return [fixed, fixed + '*', fixed + '*/***/*']
}

const lc = (s) => String(s ?? '').toLowerCase()
// The program a command word names. corepack installs yarn under a second name too, yarnpkg (its package.json, `bin`);
// Homebrew's findutils installs the GNU xargs as gxargs.
const programName = (word) => lc(basename(word)).replace(/^yarnpkg$/, 'yarn').replace(/^gxargs$/, 'xargs')
const isPip = (c) => /^pip[0-9.]*$/.test(c)

// ---------------------------------------------------------------------------------------------------------------
// Files

/** The ledger's paths that still exist, each with its real path. */
export function readLedger(file = LEDGER_FILE) {
  let text
  try { text = readFileSync(file, 'utf8') } catch { return [] }
  const out = []
  const seen = new Set()
  for (const line of text.split('\n')) {
    let p
    try { p = JSON.parse(line)?.path } catch { continue }
    if (typeof p !== 'string' || !p.startsWith('/') || seen.has(p)) continue
    seen.add(p)
    if (!existsSync(p)) continue
    out.push({ path: p, real: diskForm(p) })
  }
  return out
}

export function readAllowed(file = ALLOWED_FILE) {
  let j = {}
  try { j = JSON.parse(readFileSync(file, 'utf8')) } catch { /* missing or broken: nothing extra */ }
  const list = (k) => (Array.isArray(j?.[k]) ? j[k].filter((x) => typeof x === 'string').map(lc) : [])
  return { owners: new Set([...OWN_OWNERS, ...list('owners')]), npm: new Set([...OWNER_NPM, ...list('npm')]), pip: new Set([...OWNER_PIP, ...list('pip')]) }
}

// ---------------------------------------------------------------------------------------------------------------
// Sources

// The GitHub owner a source names, or '' for a foreign source whose owner is not ours to judge (a non-GitHub URL),
// or null when it is no remote source at all (a local path).
export function sourceOwner(src) {
  const s = String(src ?? '')
  // Samu B3 (#3694): a dot segment, an encoded character or a backslash in a GitHub path can make git resolve it to
  // another owner (`github.com/Szotasz/../evil/x` redirects to evil/x, measured with git ls-remote): such a path is
  // never own.
  const remote = /^(?:[a-z][a-z0-9+.-]*:\/\/|[^/@\s]+@[^/:\s]+:)/i.test(s)
  if (remote && /(?:^|[/:])\.{1,2}(?:\/|$)|%|\\/.test(s.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, ''))) return ''
  let m = /^(?:https?|git|ssh):\/\/(?:[^@/]+@)?(?:www\.)?github\.com(?::\d+)?\/([^/]+)\//i.exec(s)
  if (m) return m[1]
  m = /^(?:[^@/]+@)?github\.com:([^/]+)\//i.exec(s)
  if (m) return m[1]
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) || /^[^/@\s]+@[^/:\s]+:/.test(s)) return ''
  return null
}
// `owner/repo` -> owner (the repo part may be a variable: the owner is what decides). A dot segment, `%` or `\`
// makes it foreign, as in sourceOwner (Samu 47828: gh rejects the form today; the gate does not count on that).
const dotty = (s) => String(s ?? '').split('/').some((x) => x === '.' || x === '..') || /%|\\/.test(String(s ?? ''))
const repoOwner = (ownerRepo) => (dotty(ownerRepo) ? '' : /^([A-Za-z0-9_.-]+)\/\S+$/.exec(String(ownerRepo ?? ''))?.[1] ?? '')

function optValue(args, names) {
  for (let k = 0; k < args.length; k++) {
    const a = args[k]
    for (const n of names) {
      if (a === n) return args[k + 1] ?? ''
      if (n.startsWith('--') && a.startsWith(n + '=')) return a.slice(n.length + 1)
      if (!n.startsWith('--') && a.startsWith(n) && a.length > n.length) return a.slice(n.length)
    }
  }
  return null
}
function positionals(args, valueOpts) {
  const out = []
  for (let k = 0; k < args.length; k++) {
    const a = args[k]
    if (a === '--') { out.push(...args.slice(k + 1)); break }
    if (a.startsWith('-') && a.length > 1) { if (valueOpts.has(a)) k++; continue }
    out.push(a)
  }
  return out
}

const GIT_GLOBAL_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path'])
const GIT_CLONE_VALUE = new Set(['-b', '--branch', '--depth', '-o', '--origin', '-c', '--config', '--reference',
  '--reference-if-able', '--separate-git-dir', '-u', '--upload-pack', '--template', '--filter', '-j', '--jobs',
  '--shallow-since', '--shallow-exclude', '--server-option', '--bundle-uri'])
const GH_VALUE = new Set(['-R', '--repo', '-D', '--dir', '-O', '--output', '-p', '--pattern', '-A', '--archive',
  '-H', '--header', '-X', '--method', '-f', '-F', '--field', '--raw-field', '-q', '--jq', '-t', '--template',
  '-n', '--name', '-u', '--upstream-remote-name', '--input', '--hostname', '--cache', '--skip-existing'])

// The git subcommand and its args, git's own global options skipped.
function gitSub(args) {
  let k = 0
  while (k < args.length && args[k].startsWith('-')) k += GIT_GLOBAL_VALUE.has(args[k]) ? 2 : 1
  return { sub: args[k] ?? '', rest: args.slice(k + 1), chdir: optValue(args.slice(0, k), ['-C']) }
}

// A foreign download this segment makes: { what, dests: [word|null], stdout } or null.
// `dests` are the paths it writes (null = cannot be read); `stdout` = it prints the content.
export function foreignDownload(cmd, args, allowed, env = [], gitSteered = false) {
  const own = (o) => o !== '' && allowed.owners.has(lc(o))
  if (cmd === 'curl' || cmd === 'wget') return fetchDownload(cmd, args, own)
  if (cmd === 'git') {
    const { sub, rest } = gitSub(args)
    if (sub !== 'clone') return null
    const [src, dir] = positionals(rest, GIT_CLONE_VALUE)
    let owner = sourceOwner(src)
    // Samu N5 (#3694, 2nd round): a config given to this git (`-c url.<foreign>.insteadOf=<ours>`, `--config-env`,
    // the clone's own -c/--config, or GIT_CONFIG_* in the command) can turn our URL into another one: the source
    // cannot be judged by its text, so it counts as foreign
    const globals = args.slice(0, args.length - rest.length - 1)
    const configured = gitSteered || globals.some((a) => a === '-c' || a.startsWith('--config-env'))
      || rest.some((a) => a === '-c' || a === '--config' || a.startsWith('--config=') || /^-c./.test(a))
    if (owner !== null && configured) owner = ''
    if (owner === null || own(owner)) return null
    return { what: `git clone ${src}`, dests: [dir ?? basename(String(src).replace(/\/+$/, '')).replace(/\.git$/, '')], stdout: false }
  }
  if (cmd !== 'gh') return null
  const [group, verb, ...more] = positionals(args, GH_VALUE)
  // Samu N1 (#3694): gh also reads the repository from GH_REPO
  const envRepo = env.map((w) => /^GH_REPO=(.*)$/.exec(w)?.[1]).find((v) => v !== undefined)
  const repo = optValue(args, ['-R', '--repo']) ?? envRepo ?? null
  if (group === 'gist' && (verb === 'view' || verb === 'clone')) {
    if (verb === 'clone') return { what: 'gh gist clone', dests: [more[1] ?? (more[0] ? basename(more[0]) : null)], stdout: false }
    return { what: 'gh gist view', dests: [], stdout: true }
  }
  if (group === 'repo' && verb === 'clone') {
    const src = more[0] ?? ''
    const owner = sourceOwner(src) ?? repoOwner(src)
    if (own(owner)) return null
    return { what: `gh repo clone ${src}`, dests: [more[1] ?? (src ? basename(src).replace(/\.git$/, '') : null)], stdout: false }
  }
  if ((group === 'release' || group === 'run') && verb === 'download') {
    if (repo === null || own(repoOwner(repo))) return null
    const out = optValue(args, ['-O', '--output'])
    if (out === '-') return { what: `gh ${group} download -R ${repo}`, dests: [], stdout: true }
    const dir = optValue(args, ['-D', '--dir'])
    return { what: `gh ${group} download -R ${repo}`, dests: [out ?? dir ?? null], stdout: false }
  }
  if (group === 'api') {
    const path = String(verb ?? '').replace(/^https?:\/\/api\.github\.com/i, '').replace(/^\/+/, '')
    // a raw, diff or patch media type makes any repo path code (a commit's patch, a PR's diff: Samu 47828)
    const raw = args.some((a) => RAW_ACCEPT.test(a))
    if (/^gists\b/.test(path)) return { what: `gh api ${path}`, dests: [], stdout: true }
    // GraphQL reads a file's text with `object(expression: "<ref>:<path>")`; its owner is inside the query
    if (path === 'graphql' && args.some((a) => /\bobject\s*\(/.test(a))) return { what: 'gh api graphql (a file object)', dests: [], stdout: true }
    const m = API_CODE.exec(path)
    const owner = apiPathForeign(path) ? '' : m ? m[1] : path.split('/')[1]
    if ((m || ((raw || owner === '') && /^repos\//.test(path))) && !own(owner)) return { what: `gh api ${path}`, dests: [], stdout: true }
  }
  return null
}
const apiPathForeign = (path) => { const segs = path.split('?')[0].split('/'); return segs.some((x) => x === '.' || x === '..') || /%|\\/.test(segs.slice(0, 3).join('/')) }
const RAW_ACCEPT = /application\/vnd\.github[^,\s]*(?:raw|diff|patch)/i
// Repo API paths that return code: contents, archives, blobs, release assets, and build artifacts (Samu 47828)
const API_CODE = /^repos\/([^/]+)\/[^/]+\/(contents|tarball|zipball|git\/blobs|releases\/assets|readme|actions\/artifacts)\b/

// Samu K1 (#3694): curl / wget from a GitHub code host. The Bash egress gates judge every other host; these hosts
// were granted on the vendor list before (a temporary github.com grant, 2026-12-10), and while one is listed, a
// `curl -o f` of a foreign file and a later run would pass both gates. Measured 2026-12-20: today the list holds no
// GitHub host, so the egress gates deny these curls first.
const GITHUB_CODE_HOSTS = new Set(['github.com', 'www.github.com', 'raw.githubusercontent.com', 'codeload.github.com',
  'api.github.com', 'gist.github.com', 'gist.githubusercontent.com', 'objects.githubusercontent.com',
  'release-assets.githubusercontent.com', 'raw.github.com', 'media.githubusercontent.com',
  'patch-diff.githubusercontent.com'])
// `<owner>.github.io` pages are GitHub-hosted code too (Samu 47828)
const githubHost = (h) => GITHUB_CODE_HOSTS.has(h) || /^[a-z0-9-]+\.github\.io$/.test(h)
function fetchDownload(cmd, args, own) {
  for (const a of args) {
    const m = /^https?:\/\/(?:[^@/]+@)?([^/:?#]+)(?::\d+)?(\/[^?#]*)?/i.exec(a)
    if (!m || !githubHost(lc(m[1]))) continue
    const host = lc(m[1])
    const segs = String(m[2] ?? '/').split('/').filter(Boolean)
    const suspicious = segs.some((x) => x === '.' || x === '..') || /%|\\/.test(m[2] ?? '')
    // api.github.com as `gh api` reads it: only code (repo contents, raw, archives, blobs, release assets, gists) is a
    // download; /rate_limit, issues, pulls and the like are data (corpus 12-20: a rate_limit check was denied)
    const apiPath = segs.join('/')
    const raw = args.some((x) => RAW_ACCEPT.test(x))
    if (host === 'api.github.com' && !suspicious && !/^gists\b/.test(apiPath) && !(raw && /^repos\//.test(apiPath))
      && !API_CODE.test(apiPath)) continue
    const owner = suspicious ? '' : host === 'api.github.com' ? (segs[0] === 'repos' ? segs[1] ?? '' : '')
      : ['github.com', 'www.github.com', 'raw.githubusercontent.com', 'codeload.github.com', 'raw.github.com'].includes(host) ? segs[0] ?? ''
        : host === 'media.githubusercontent.com' && segs[0] === 'media' ? segs[1] ?? ''
          : host.endsWith('.github.io') ? host.slice(0, -'.github.io'.length) : ''
    if (own(owner)) continue
    const name = basename(String(m[2] ?? '')) || null
    // a short-option bundle ending in the output letter takes the next word (`-sLo f`, `-qO-`, `-qO f`); a bundle
    // with the letter elsewhere cannot be read (null: the gate denies it as an unreadable destination)
    const bundled = (letter) => {
      for (let k = 0; k < args.length; k++) {
        const x = args[k]
        if (!/^-[a-zA-Z]{2,}/.test(x) || !x.slice(1).includes(letter)) continue
        const at = x.indexOf(letter)
        return at === x.length - 1 ? args[k + 1] ?? null : at === x.length - 2 && x.endsWith('-') && letter === 'O' ? '-' : null
      }
      return undefined
    }
    if (cmd === 'curl') {
      const b = bundled('o')
      if (b === null) return { what: `${cmd} ${a}`, dests: [null], stdout: false }
      const out = optValue(args, ['-o', '--output']) ?? b ?? null
      const dir = optValue(args, ['--output-dir'])
      const remote = args.some((x) => x === '-O' || x === '--remote-name' || /^-[a-zA-Z]*O[a-zA-Z]*$/.test(x))
      if (out === '-' || (out === null && !remote)) return { what: `${cmd} ${a}`, dests: [], stdout: true }
      const file = out ?? (args.some((x) => x === '-J' || x === '--remote-header-name') ? null : name)
      return { what: `${cmd} ${a}`, dests: [file === null ? null : dir !== null && !file.startsWith('/') ? join(dir, file) : file], stdout: false }
    }
    const b = bundled('O')
    if (b === null) return { what: `${cmd} ${a}`, dests: [null], stdout: false }
    const out = optValue(args, ['-O', '--output-document']) ?? b ?? null
    if (out === '-') return { what: `${cmd} ${a}`, dests: [], stdout: true }
    const dir = optValue(args, ['-P', '--directory-prefix'])
    const file = out ?? name ?? 'index.html'
    return { what: `${cmd} ${a}`, dests: [dir !== null && !file.startsWith('/') ? join(dir, file) : file], stdout: false }
  }
  return null
}

// ---------------------------------------------------------------------------------------------------------------
// What runs

// `ext::<command>` and the other `<helper>::` remotes, where git talks to a remote (not a `git grep "a::b"` pattern)
const GIT_REMOTE_SUBS = new Set(['clone', 'fetch', 'pull', 'push', 'ls-remote', 'remote', 'submodule', 'archive'])
const helperRemote = (sub, rest) => GIT_REMOTE_SUBS.has(sub) && rest.some((a) => /^[a-z][a-z0-9+.-]*::\S/i.test(a))

// Does this segment run code (a shell, an interpreter, a build, a package script, a file by path, a patch)?
export function runs(cmd, args) {
  if (!cmd) return false
  // Samu B1 (#3694): `eval` runs its text, and a command word the gate cannot read (`$(...)`, `$X`) runs whatever it
  // expands to; `expect` and `awk -f` run a script file
  if (cmd === 'eval' || /[$`]/.test(cmd) || cmd === 'expect') return true
  if ((cmd === 'awk' || cmd === 'gawk' || cmd === 'nawk' || cmd === 'mawk') && args.some((a) => a === '-f' || a.startsWith('--file'))) return true
  if (SHELLS.has(cmd) || INTERPRETERS.test(cmd) || BUILDERS.has(cmd) || isPip(cmd)) {
    if (cmd === 'git-apply') return true
    if (cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn') return !['view', 'info', 'show', 'ls', 'list', 'outdated', 'audit', 'help', 'config', 'whoami', 'search', 'pack', '--version', '-v'].includes(args.find((a) => !a.startsWith('-')) ?? args[0] ?? '')
    return true
  }
  if (SCHEDULERS.has(cmd)) return true
  // `ext::<command>` and the other `<helper>::` transports run a program as the remote (Samu 47828, O10/O11)
  if (cmd === 'git') { const { sub, rest } = gitSub(args); return sub === 'apply' || sub === 'am' || helperRemote(sub, rest) }
  if (cmd === 'chmod') return args.some((a) => /^(?:[ugoa]*\+[rwX]*x|[0-7]*[1357][0-7]{0,2})$/.test(a) && !a.startsWith('-'))
  if (cmd === 'xargs' || cmd === 'parallel' || cmd === 'watch') return true
  if (cmd === 'find') return args.some((a) => ['-exec', '-execdir', '-ok', '-okdir'].includes(a))
  return false
}

// ---------------------------------------------------------------------------------------------------------------
// Packages (d)

// `npm it` (install-test) and `npm link <pkg>` install too (Samu B6). npm takes a command by any beginning only it has, and in
// camel case (its own table, cmd-list.js, 10.9.8)
const NPM_INSTALL = { npm: new Set(['install', 'i', 'in', 'ins', 'inst', 'insta', 'instal', 'isnt', 'isnta', 'isntal', 'isntall', 'add',
  'it', 'install-test', 'install-t', 'install-te', 'install-tes', 'installT', 'installTe', 'installTes', 'installTest', 'link', 'lin', 'ln']),
  pnpm: new Set(['add', 'install', 'i']), yarn: new Set(['add']), bun: new Set(['add', 'a', 'install', 'i']) }
// The options whose next word is their value, per tool: an entry the tool reads as a plain flag hides a package
// (`pnpm add -w x`, `npm install -p x`). npm 11 and pip 26.3 from their own parsers, uv and bun from their help (`-p` is uv pip's --python).
const words = (s) => new Set(s.split(/\s+/))
const NPM_VALUE = words(`-C --prefix -w --workspace -c --call -L --location -m --message --access --also --audit-level
  --auth-type --before --ca --cache --cache-max --cache-min --cafile --cert --cidr --cpu --depth --diff
  --diff-dst-prefix --diff-src-prefix --diff-unified --editor --expect-result-count --fetch-retries --fetch-retry-factor
  --fetch-retry-maxtimeout --fetch-retry-mintimeout --fetch-timeout --git --globalconfig --heading --https-proxy --include
  --init-author-email --init-author-name --init-author-url --init-license --init-module --init-version --install-strategy
  --key --libc --local-address --lockfile-version --loglevel --logs-dir --logs-max --maxsockets --node-options --noproxy
  --omit --only --os --otp --pack-destination --package --preid --provenance-file --proxy --registry
  --replace-registry-host --save-prefix --sbom-format --sbom-type --scope --script-shell --searchexclude --searchlimit
  --searchopts --searchstaleness --shell --tag --tag-version-prefix --umask --user-agent --userconfig --viewer --which`)
const PNPM_VALUE = words('-C --dir -F --filter --loglevel --registry --package')
const BUN_VALUE = words('--cwd --registry --omit -F --filter --cache-dir --backend --package')
const PIP_VALUE = words(`-d --dest --destination-dir --destination-directory -w --wheel-dir -o --output -r --requirement -c --constraint -e --editable -i --index-url --extra-index-url -f --find-links -t
  --target --prefix --root --python -p -C --config-settings --abi --all-releases --build-constraint --cache-dir --cert
  --client-cert --default-timeout --exclude-newer --exclude-newer-package --exists-action --group --implementation --keyring-provider --local-log --log --log-file
  --no-binary --only-binary --only-final --platform --progress-bar --proxy --pypi-url --python-version --refresh-package
  --report --requirements-from-script --resume-retries --retries --root-user-action --source --source-dir
  --source-directory --src --timeout --trusted-host --upgrade-strategy --uploaded-prior-to --use-deprecated --use-feature`)
const TOOL_VALUE = words(`--with -w --from --spec --with-editable --with-requirements --python -p --index --index-url
  --extra-index-url -i --default-index --find-links -f --directory --project --cache-dir --color --config-file
  --allow-insecure-host --extra --no-extra --group --no-group --only-group --optional --no-editable-package --env-file
  --package --python-platform --torch-backend --index-strategy --keyring-provider -P --upgrade-package --upgrade-group
  --resolution --prerelease --prerelease-package --fork-strategy --exclude-newer --exclude-newer-package
  --no-sources-package --reinstall-package --link-mode -C --config-setting --config-settings-package
  --no-build-isolation-package --no-build-package --no-binary-package --refresh-package -r --requirements -c --constraints
  -b --build-constraints --overrides -m --marker --bounds --rev --tag --branch --script --no-install-package`)
const pkgName = (spec) => lc(spec).replace(/^(@[^/@]+\/[^@]+|[^@]+)@.*$/, '$1').replace(/[<>=!~;[ ].*$/, '')
const isLocalSpec = (s) => /^(?:\.{1,2}(?:\/|$)|\/|~\/|file:)/.test(s)

function localBin(name, cwds) {
  for (const c of cwds) {
    for (let d = c; ; d = dirname(d)) {
      if (existsSync(join(d, 'node_modules', '.bin', name))) return true
      if (dirname(d) === d) break
    }
  }
  return false
}

// Samu B7 (#3694): the owner's list allows a NAME from the default registry, never another source under that name:
// only the bare name, a version, a range or a tag (`netlify-cli`, `netlify-cli@17`, `@openai/codex@^0.9`), and for
// pip a name with extras and version clauses. `netlify-cli@npm:<other>`, `@github:`, a URL or tarball, and pip's
// `name @ <url>` direct reference are another source.
const plainNpmSpec = (s) => /^(?:@[a-z0-9._~-]+\/)?[a-z0-9._~-]+(?:@[a-z0-9.^~<>=*| -]+)?$/i.test(s)
const plainPipSpec = (s) => /^[A-Za-z0-9._-]+(?:\[[A-Za-z0-9._, -]*\])?(?:\s*(?:[<>=!~]=?|===)\s*[A-Za-z0-9.*+!_-]+\s*,?)*(?:\s*;[^@]*)?$/.test(s)
// A registry or index the command or its environment points at instead of the default one (Samu B7).
// npm and pip take an option by any beginning only it has (`--reg=`, `--extra=`), so a beginning counts as the option.
const beginsOne = (a, names) => /^--\w/.test(a) && names.some((o) => o.startsWith(a.split('=')[0]))
const NPM_REGISTRY = (a) => /^--?reg[a-z]*(?:=|$)|^--@[^:]+:registry(?:=|$)/.test(a)
const PIP_INDEX = new Set(['-i', '--index-url', '--extra-index-url', '-f', '--find-links', '--trusted-host', '--index', '--pip-args'])
const pipIndexArg = (a) => PIP_INDEX.has(a) || [...PIP_INDEX].some((o) => o.startsWith('--') && a.startsWith(o + '=')) || /^-[if]\S/.test(a)
const REGISTRY_ENV = /^(?:npm_config_(?:@[^=]*:)?registry|NPM_CONFIG_REGISTRY|YARN_REGISTRY|YARN_NPM_REGISTRY_SERVER|BUN_CONFIG_REGISTRY|PIP_(?:EXTRA_)?INDEX_URL|PIP_FIND_LINKS|UV_(?:EXTRA_)?INDEX_URL|UV_INDEX|UV_DEFAULT_INDEX|UV_FIND_LINKS)=/i
// `npm init x` / `npm create x` / `yarn create x` run the package create-x (an `@scope` alone is @scope/create).
const createPkg = (s) => (s.startsWith('@') ? (s.includes('/') ? s.replace(/\/(?=[^/]*$)/, '/create-') : `${s}/create`) : `create-${s}`)

// The list precondition (Samu 47828): a listed name is the listed package only from the default source. A config
// file, a proxy, a CA or a registry the command, its environment, a config write in the same command, or a config
// file on disk names can serve another package under that name.
const PROXY_ENV = /^(?:https?|all|no)_proxy=|^(?:NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED|SSL_CERT_FILE|SSL_CERT_DIR|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE)=/i
const NPM_STEER = ['--userconfig', '--globalconfig', '--proxy', '--https-proxy', '--noproxy', '--cafile', '--ca', '--strict-ssl']
const npmSteerArg = (a) => NPM_REGISTRY(a) || (!['--global', '--no'].includes(a) && beginsOne(a, NPM_STEER))
const NPM_STEER_ENV = /^(?:npm_config_|yarn_|pnpm_|bun_config_|bunfig)/i
const PIP_STEER_ARG = /^--(?:proxy|cert|client-cert|trusted-host|index-url|extra-index-url|find-links|index|default-index|config-file|config-setting)(?:=|$)/
const PIP_STEER_ENV = /^(?:PIP_|UV_|PYTHONHTTPSVERIFY)/i
const NPM_CONFIG_FILES = ['.npmrc', '.yarnrc', '.yarnrc.yml', 'bunfig.toml', '.bunfig.toml']
// A key in every form the tools read (measured with npm 10, pip 24, uv 0.13): quoted, `:` for `=`, `_` for `-`, a `--`
// (yarn 1's `--install.registry` too) or a TOML table before it, yarn 1's `registry "<url>"`. An escape or `${...}` inside a
// key can spell any name: it steers.
const configLine = (names, tables) => new RegExp(
  `^\\s*["']?(?:--(?:[\\w-]+\\.)*|(?:pip|install)["']?\\s*\\.\\s*["']?)?(?:${names})["']?(?:\\s*\\[\\])?(?:\\s*[=:]|[ \\t]+\\S)`
  + `|^\\s*\\[+\\s*["']?(?:${tables})["']?\\s*\\]|^\\s*"[^"\\r\\n]*\\\\[^\\r\\n]*=|^[^=\\r\\n]*\\$\\{[^=\\r\\n]*=`, 'mi')
// userconfig and globalconfig name another config file; node-options, script-shell, git and yarn-path name code to run
const NPM_CONFIG_LINE = configLine('(?:@[^:\\s"\']+:)?registry|(?:https?-)?proxy|cafile|ca|strict-ssl|npmRegistryServer|httpsProxy|httpProxy'
  + '|npmScopes|npmRegistries|networkSettings|httpsCaFilePath|unsafeHttpWhitelist|userconfig|globalconfig|node-options|script-shell|git|yarn-?path'
  // bunfig.toml: `install.scopes.x = `, `scopes = {`, `install = {` (measured with bun)
  + '|install|scopes(?:\\s*\\.[^=\\r\\n]*)?', 'install(?:\\.scopes[^\\]\\r\\n]*)?')
const PIP_CONFIG_LINE = configLine('(?:extra[-_])?index(?:[-_]url)?|default[-_]index|find[-_]links|proxy|trusted[-_]host|allow-insecure-host'
  + '|cert|client[-_]cert|(?:python|pypy)-install-mirror', '(?:tool\\.uv\\.)?index')
const CONFIG_WRITE_NAME = /^(?:\.npmrc|npmrc|\.yarnrc(?:\.yml)?|\.?bunfig\.toml|pip\.conf|pip\.ini|uv\.toml|pyproject\.toml)$/
function configFileSteers(files, rx) {
  for (const f of files) {
    try { if (rx.test(readFileSync(f, 'utf8'))) return f } catch { /* missing: nothing */ }
  }
  return null
}
function ancestors(cwds) {
  const out = []
  for (const c of cwds) for (let d = c; ; d = dirname(d)) { out.push(d); if (dirname(d) === d) break }
  return [...new Set(out)]
}
export function npmConfigFiles(cwds, home) {
  return [...ancestors(cwds).flatMap((d) => NPM_CONFIG_FILES.map((n) => join(d, n))), ...NPM_CONFIG_FILES.map((n) => join(home, n)),
    '/opt/homebrew/etc/npmrc', '/usr/local/etc/npmrc', '/etc/npmrc']
}
export function pipConfigFiles(cwds, home) {
  return [join(home, '.config', 'pip', 'pip.conf'), join(home, '.pip', 'pip.conf'), join(home, 'Library', 'Application Support', 'pip', 'pip.conf'),
    '/etc/pip.conf', '/etc/xdg/pip/pip.conf', '/Library/Application Support/pip/pip.conf', join(home, '.config', 'uv', 'uv.toml'), '/etc/uv/uv.toml',
    ...ancestors(cwds).flatMap((d) => [join(d, 'uv.toml'), join(d, 'pip.conf')])]
}

const DENO_VALUE = new Set(['-c', '--config', '--import-map', '--lock', '--cert', '--location', '--seed', '-L', '--log-level',
  '--ext', '-n', '--name', '--root', '-o', '--output', '--target', '--include', '--exclude', '--env-file'])
const DENO_REMOTE = /^(?:https?:|npm:|jsr:|data:)/i
const VALUES = { npm: NPM_VALUE, npx: NPM_VALUE, pnpm: PNPM_VALUE, pnpx: PNPM_VALUE, yarn: words('--cwd --registry --package'),
  bun: BUN_VALUE, bunx: BUN_VALUE, uv: TOOL_VALUE, uvx: TOOL_VALUE, pipx: TOOL_VALUE, deno: DENO_VALUE }
const valuesOf = (cmd) => (isPip(cmd) ? PIP_VALUE : VALUES[cmd])
const NPM_EXEC = ['exec', 'exe', 'x']
const NPM_INIT = ['init', 'ini', 'innit', 'inni', 'inn', 'create', 'creat', 'crea', 'cre', 'cr']
const NPM_VERBS = [...NPM_EXEC, 'dlx', ...NPM_INIT, 'global']
const VERBS = { npm: new Set([...NPM_INSTALL.npm, ...NPM_VERBS]), pnpm: new Set([...NPM_INSTALL.pnpm, ...NPM_VERBS]),
  yarn: new Set([...NPM_INSTALL.yarn, ...NPM_VERBS, 'set', 'policies', 'plugin']), bun: new Set([...NPM_INSTALL.bun, ...NPM_VERBS]),
  uv: words('pip tool add run'), pipx: words('install run inject upgrade'), deno: words('run compile x serve bench test install i add cache') }
// download, wheel and lock run a source package's build too
const verbsOf = (cmd) => (isPip(cmd) ? words('install download wheel lock') : VERBS[cmd])

// Any option may take the next word as its value, and one without an entry above is not guessed to be a plain flag:
// `pip --timeout 60 install x` was read as the subcommand `60`, which installs nothing.
const PLAIN_FLAG = /^-[gqsvy]+$|^--(?:no-.*|global|quiet|silent|verbose|yes)$/
// npm's options that take a word as their value behind `--no-` too (its argument parser, 10.9.8)
const NPM_NO_VALUE = words(`--no-_auth --no-browser --no-ca --no-cert --no-cidr --no-cpu --no-diff --no-key --no-libc
  --no-node-options --no-noproxy --no-os --no-otp --no-replace-registry-host --no-script-shell --no-workspace`)
const mayTakeValue = (o) => !!o?.startsWith('-') && o !== '--' && !o.includes('=') && (!PLAIN_FLAG.test(o) || NPM_NO_VALUE.has(o))
// The options npm's own table reads as plain switches (npm 10.9), so no value follows; and the runners' own.
const NPM_SWITCH = words(`--all --allow-same-version --audit --bin-links --color --commit-hooks --description --dev --dry-run
  --engine-strict --expect-results --force --foreground-scripts --format-package-lock --fund --git-tag-version --global-style
  --if-present --ignore-scripts --include-staged --include-workspace-root --install-links --json --legacy-bundling
  --legacy-peer-deps --link --long --offline --omit-lockfile-registry-resolved --optional --package-lock --package-lock-only
  --parseable --prefer-dedupe --prefer-offline --prefer-online --production --progress --provenance --read-only
  --rebuild-bundle --save --save-bundle --save-dev --save-exact --save-optional --save-peer --save-prod --shrinkwrap
  --strict-peer-deps --strict-ssl --timing --unicode --update-notifier --usage --version --versions --workspaces
  --workspaces-update --help --local --porcelain --readonly --iwr -a -d -dd -ddd -f -l -h -S -B -D -E -O -P -ws`)
// npm reads `--all=<word>`, a value on a switch, as the switch and then the word; so it does behind `--no-` and on a beginning
// of an option (its argument parser, 10.9.8; an option it does not know keeps the value). -> the args with those two apart
const NPM_OPTIONS = [...NPM_SWITCH, ...NPM_VALUE, ...words(`--diff-ignore-all-space --diff-name-only --diff-no-prefix --diff-text
  --global --no --quiet --silent --sign-git-commit --sign-git-tag --verbose --yes`)]
const npmShort = (name) => NPM_SWITCH.has(`-${name}`)
  || (/^[a-zA-Z?]+$/.test(name) && [...name].every((c) => /[gqsvyH?]/.test(c) || NPM_SWITCH.has(`-${c}`)))
function npmArgs(args) {
  return args.flatMap((a) => {
    const [, name, word] = /^--?([^=]+)=(.+)$/.exec(a) ?? []
    if (!word || /^(?:true|false|null)$/.test(word)) return [a]
    const split = name.startsWith('no-') ? !NPM_NO_VALUE.has(`--${name}`)
      : npmShort(name) || NPM_OPTIONS.some((o) => o.startsWith(`--${name}`))
    return split ? [a.slice(0, a.indexOf('=')), word] : [a]
  })
}
const RUNNER_SWITCH = { bun: words('--bun -b'), bunx: words('--bun -b'), pnpm: words('--shell-mode -c'), pnpx: words('--shell-mode -c') }
// -> the args once per word that may be the subcommand and is one of `verbs`, that word first; none: the args as they are.
function readings(args, values, verbs) {
  const out = []
  for (let k = 0; k < args.length; k++) {
    if (args[k].startsWith('-')) { if (values.has(args[k])) k++; continue }
    if (verbs.has(args[k])) out.push([args[k], ...args.slice(0, k).filter((w, i, h) => w.startsWith('-') || values.has(h[i - 1])), ...args.slice(k + 1)])
    // npm reads `false` as the value of a plain flag too
    if (!mayTakeValue(args[k - 1]) && !/^(?:true|false|null)$/.test(args[k])) break
  }
  return out.length ? out : [args]
}
// What python runs: `-m pip`, `-Im pip`, `-W ignore -mpip`, `.venv/bin/pip` -> { word, module, rest }, or null (`-c`, stdin).
function pythonRuns(args) {
  for (let k = 0; k < args.length; k++) {
    if (!args[k].startsWith('-')) return { word: args[k], module: false, rest: args.slice(k + 1) }
    const [, opt, val] = /^-[bBdEhiIOPqRsStuvVx?]*([cmWX])(.*)$/.exec(args[k]) ?? []
    if (opt === 'c' || args[k] === '-') return null
    if (opt === 'm') return { word: val || (args[k + 1] ?? ''), module: true, rest: args.slice(val ? k + 1 : k + 2) }
    if ((opt && !val) || args[k] === '--check-hash-based-pycs') k++
  }
  return null
}
// -> [tool, its args], a package tool python runs in place of python
function packageTool(cmd, args) {
  const py = /^python[0-9.]*$/.test(cmd) ? pythonRuns(args) : null
  const name = py && basename(py.word).replace(/\.__main__$/, '')
  return name && /^(?:pip[0-9.]*|pipx|uvx?)$/.test(name) ? [name, py.rest] : [cmd, args]
}
// A workspace word hands the rest of the line to the tool itself: `yarn workspace <name> <cmd>`, `yarn workspaces foreach
// <cmd>`, `pnpm recursive <cmd>`. -> the args as they are, and once per such word without what stands up to <cmd>.
// One inside another more than `deep` times is denied.
const HANDS_ON = { yarn: words('workspace workspaces'), pnpm: words('recursive multi m') }
function toolLines(cmd, args, deep = 2) {
  const out = [args]
  if (!HANDS_ON[cmd]) return out
  for (const [word, ...rest] of readings(args, VALUES[cmd], HANDS_ON[cmd])) {
    if (!HANDS_ON[cmd].has(word)) continue
    if (!deep) throw new BudgetExceeded()
    const at = cmd === 'yarn' ? rest.findIndex((a, k) => !a.startsWith('-') && !VALUES.yarn.has(rest[k - 1])) : -1
    out.push(...toolLines(cmd, at === -1 ? rest : rest.toSpliced(at, 1), deep - 1))
  }
  return out
}
// `deno run|compile|x <script>` runs the first positional; `deno install|i|add|cache <specs>` fetches every one;
// `deno <script>` is `deno run <script>`. An `npm:` name passes only as a listed package; a URL, `jsr:` or `data:`
// is another source. A remote config or import map steers every import.
function denoRemote(args, npmOk) {
  const pos = positionals(args, DENO_VALUE)
  const steer = optValue(args, ['--config', '-c', '--import-map'])
  if (steer && DENO_REMOTE.test(steer)) return steer
  const sub = pos[0] ?? ''
  const one = ['run', 'compile', 'x', 'serve', 'bench', 'test'].includes(sub) ? pos.slice(1, 2) : ['install', 'i', 'add', 'cache'].includes(sub) ? pos.slice(1) : DENO_REMOTE.test(sub) ? [sub] : []
  for (const s of one) {
    if (!DENO_REMOTE.test(s)) continue
    if (/^npm:/i.test(s) && npmOk(s.slice(4))) continue
    return s
  }
  return null
}

// A package tool's subcommand decides whether it installs, so a computed one (a brace list, a variable, a substitution, a
// glob, what xargs reads or find puts in) is not guessed: `pip {install,x}`, `npm $X x`, `echo install x | xargs npm`.
// -> the computed word, or null. npx, uvx, bunx and pnpx have none: their first word is the package, judged below.
// shortcut: the value of an option may be computed (`npm --prefix $D test`), and unquoted it could hold a subcommand too.
const LIST_WORD = /\{[^{}]*,/
const COMPUTED = /[$*?[{]|^<xargs input>$/
function computedSubcommand(word, cmd, args) {
  // the first member of a list is the command: `{pip,install,x}`
  if (LIST_WORD.test(word)) return JUDGED_TOOL.test(word) ? word : null
  if (/^python[0-9.]*$/.test(cmd)) {
    const py = pythonRuns(args)
    if (py && (py.module ? COMPUTED.test(py.word) : LIST_WORD.test(py.word) && JUDGED_TOOL.test(py.word))) return py.word
    ;[cmd, args] = packageTool(cmd, args)
  }
  if (cmd === 'corepack') return COMPUTED.test(args[0] ?? '') ? args[0] : null
  if (!valuesOf(cmd) || ['npx', 'uvx', 'bunx', 'pnpx'].includes(cmd)) return null
  return toolLines(cmd, args).map((line) => computedIn(cmd, line)).find((w) => w !== null) ?? null
}
function computedIn(cmd, args) {
  const values = valuesOf(cmd)
  // the word after these is a subcommand too
  const nested = { uv: ['pip', 'tool'], yarn: ['global', 'set', 'policies', 'plugin'] }[cmd] ?? []
  for (const [k, a] of args.entries()) {
    if (values.has(args[k - 1])) continue
    if (COMPUTED.test(a.startsWith('-') ? a.split('=')[0] : a)) return a
    if (a.startsWith('-') || mayTakeValue(args[k - 1])) continue
    if (!nested.includes(a)) return null
  }
  return null
}

// The upgrade exception of (d): a name already installed in that venv, and not from a URL or a file, moves to one exact
// version without the owner's list. Read from the command text and the files; whatever they do not settle stays denied.
// Only the arguments pipUpgrade knows pass, so any other option (a target, a later override of the age or wheel option)
// ends the exception.
const PIP_EXACT = /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)==\d+\.\d+\.\d+$/
// a word the shell takes as written (no variable, substitution, glob, brace or `~`), and that does not climb
const literal = (w) => typeof w === 'string' && !/[$`*?[\]{}~]/.test(w) && !w.split('/').includes('..')
// The whole call has the shape the doc shows: one `cd`, the install, `2>&1`, a pipe into tail or head, `pip check` after it.
// A list of harmless characters is not enough: `>&-word`, `>a> --no-deps` and `| cp -r x/. .venv` hold only plain ones.
// No export or config write fits in it, and an assignment would have to stand before the command, where the install must
// be the first word (p.ci === 0), so the steering checks have nothing to add. m[1]: the cd target.
const W1 = '[A-Za-z0-9._/:=@+-]+'
const UPGRADE_CALL = new RegExp(`^(?:cd (?!-)(${W1}) && )?${W1}(?: +${W1})*(?: 2>&1)?(?: \\| (?:tail|head)(?: +${W1})*)?(?: && (?:[A-Za-z0-9._/:=@+-]*/)?pip[0-9.]* check)?$`)
const distName = (n) => lc(n).replace(/[-_.]+/g, '-')

// -> the venv this pip installs into and what its site-packages holds, or null when the files do not settle it: no
// pyvenv.cfg, the pip script of another venv (copied or linked), two pythons.
function venvOf(word, dir) {
  if (!literal(word) || !word.includes('/')) return null
  const file = resolve(dir, word)
  const root = dirname(dirname(file))
  try {
    const real = realpathSync(root)
    if (!existsSync(join(root, 'pyvenv.cfg'))) return null
    // its first line names the interpreter; pip writes a path too long for one, or one with a blank, behind `/bin/sh` and `exec`
    const head = readFileSync(file, 'utf8')
    if (![root, real].some((r) => ['#!', "#!/bin/sh\n'''exec' ", "#!/bin/sh\n'''exec' \""].some((start) => head.startsWith(`${start}${r}/bin/python`)))) return null
    const sites = readdirSync(join(root, 'lib')).map((n) => join(root, 'lib', n, 'site-packages')).filter((d) => existsSync(d))
    if (sites.length !== 1) return null
    const dists = readdirSync(sites[0]).filter((n) => n.endsWith('.dist-info')).map((n) => {
      const base = n.slice(0, -'.dist-info'.length)
      const at = base.lastIndexOf('-')
      return { name: distName(base.slice(0, at)), version: base.slice(at + 1), dir: join(sites[0], n) }
    })
    return { root, dists }
  } catch { return null }
}

function pipUpgrade(pipArgs, venv, ctx) {
  if (pipArgs[0] !== 'install') return false
  let wheels = false; let noDeps = false; let aged = false
  const names = []
  for (const a of pipArgs.slice(1)) {
    if (a === '--only-binary=:all:') wheels = true
    else if (a === '--no-deps') noDeps = true
    else if (Number(/^--uploaded-prior-to=P(\d+)D$/.exec(a)?.[1]) >= 7) aged = true
    else {
      const name = PIP_EXACT.exec(a)?.[1]
      if (!name) return false
      names.push(distName(name))
    }
  }
  if (!wheels || !noDeps || !aged || !names.length) return false
  const pip = venv.dists.filter((d) => d.name === 'pip')
  if (pip.length !== 1) return false
  const [major, minor] = pip[0].version.split('.').map(Number)
  if (!(major > 26 || (major === 26 && minor >= 2))) {
    ctx.why = `the venv's pip is ${pip[0].version}, and pip older than 26.2 does not know --uploaded-prior-to`
    return false
  }
  // a direct_url.json marks an install from a URL, a VCS or a local file: the index's name may be another project
  return names.every((n) => {
    const found = venv.dists.filter((d) => d.name === n)
    return found.length > 0 && found.every((d) => !existsSync(join(d.dir, 'direct_url.json')))
  })
}

// -> the package spec (d) denies, or null. ctx: { configWrite: the command writes a package-manager config,
// home, exists: existsSync for the config files (tests replace the machine's own), segment: { word, dir } of a command
// the upgrade exception may apply to, or null }; it sets ctx.why when the exception fails for a reason the denial has to
// name. The steering checks run only when a name would pass.
export function unlockedPackage(cmd, args, cwds, allowed, env = [], ctx = {}) {
  const [first] = args
  ;[cmd, args] = packageTool(cmd, args)
  // the args as they are too: the second reading only adds
  const all = cmd === 'npm' || cmd === 'npx' ? [args, npmArgs(args)].filter((l, k) => !k || l.some((a, i) => a !== args[i])) : [args]
  for (const r of verbsOf(cmd) ? all.flatMap((l) => toolLines(cmd, l)).flatMap((line) => readings(line, valuesOf(cmd), verbsOf(cmd))) : all) {
    // the upgrade exception takes the call as written. Not `python -m pip`: it imports from the working directory first, so
    // a file there may run in place of pip or of any module pip loads
    const pkg = packageIn(cmd, r, cwds, allowed, env, r[0] === first ? ctx : { ...ctx, segment: null })
    if (pkg !== null) return pkg
  }
  return null
}
const COREPACK_FETCH = new Set(['use', 'up', 'prepare', 'pack', 'install'])
// where corepack takes a package manager from, and whether it checks its signature. yarn and pnpm are corepack itself after
// `corepack enable`. The variables may stand in the .corepack.env of the project too, or be written there by the command.
const COREPACK_STEER_ENV = /^COREPACK_(?:NPM_REGISTRY|INTEGRITY_KEYS|ENV_FILE|HOME|ENABLE_UNSAFE_CUSTOM_URLS)=/
const COREPACK_ENV_LINE = /^\s*(?:export\s+)?COREPACK_(?:NPM_REGISTRY|INTEGRITY_KEYS|ENABLE_UNSAFE_CUSTOM_URLS)\s*=/m
const setsCorepackEnv = (p) => [...(p.bare ? p.env : []), ...(['export', 'declare', 'typeset', 'readonly', 'local'].includes(p.cmd) ? p.args : [])]
  .find((w) => COREPACK_STEER_ENV.test(w)) ?? [...p.outs, ...(writerDests(p) ?? [])].find((w) => w !== null && basename(String(w)) === '.corepack.env')
function corepackSteered(cmd, args, cwds, env, ctx) {
  if (!['corepack', 'yarn', 'pnpm', 'pnpx'].includes(cmd)) return null
  if (cmd === 'corepack' && (!args[0] || args[0].startsWith('-') || ['enable', 'disable', 'cache'].includes(args[0]))) return null
  return env.find((w) => COREPACK_STEER_ENV.test(w)) ?? ctx.corepackEnv ?? configFileSteers(ancestors(cwds).map((d) => join(d, '.corepack.env')), COREPACK_ENV_LINE)
}
function packageIn(cmd, args, cwds, allowed, env, ctx) {
  const home = ctx.home ?? homedir()
  const npmSteered = () => args.some(npmSteerArg) || env.some((w) => NPM_STEER_ENV.test(w) || PROXY_ENV.test(w))
    || ctx.configWrite || ctx.envSteered || configFileSteers(npmConfigFiles(cwds, home), NPM_CONFIG_LINE) !== null
  const pipSteered = () => args.some((a) => PIP_STEER_ARG.test(a) || (!ctx.uv && beginsOne(a, ['--proxy', '--cert', '--client-cert']))) || env.some((w) => PIP_STEER_ENV.test(w) || PROXY_ENV.test(w))
    || ctx.configWrite || ctx.envSteered || configFileSteers(pipConfigFiles(cwds, home), PIP_CONFIG_LINE) !== null
  const npmOk = (s) => isLocalSpec(s) || (allowed.npm.has(pkgName(s)) && plainNpmSpec(s) && !npmSteered())
  const pipOk = (s) => isLocalSpec(s) || (allowed.pip.has(pkgName(s)) && plainPipSpec(s) && !pipSteered())
  const isNpmish = ['npx', 'bunx', 'pnpx', 'npm', 'pnpm', 'yarn', 'bun'].includes(cmd)
  const values = valuesOf(cmd)
  // the word after these is a subcommand too, with options of its own before it
  if (cmd === 'yarn' && args[0] === 'global') return unlockedPackage('yarn', args.slice(1), cwds, allowed, env, ctx)
  if (cmd === 'uv' && args[0] === 'pip') return unlockedPackage('pip', args.slice(1), cwds, allowed, env, { ...ctx, segment: null, uv: true })
  if (cmd === 'uv' && args[0] === 'tool') return unlockedPackage('pipx', args.slice(1), cwds, allowed, env, { ...ctx, uv: true })
  // Samu N4 (#3694, 2nd round): deno fetches and runs a URL, an `npm:` or a `jsr:` specifier in one call
  if (cmd === 'deno') return denoRemote(args, npmOk)
  const steered = corepackSteered(cmd, args, cwds, env, ctx)
  if (steered) return steered
  // corepack fetches a program from a URL and runs it (`corepack x@https://...`), or keeps it for later (`corepack use`);
  // the address may come from a variable or from the input of xargs
  if (cmd === 'corepack') return (COREPACK_FETCH.has(args[0]) ? args : args.slice(0, 1)).find((a) => /^[^@]*@.*:/s.test(a) || COMPUTED.test(a)) ?? null
  // npx / bunx / pnpx / bun x / npm exec|x / pnpm dlx / yarn dlx. Samu N4: the subcommand is the first positional,
  // after any option of the tool itself (`pnpm -C . dlx x`, `yarn --silent global add x`, `bun --bun x x`)
  let execArgs = null
  const subAt = args.findIndex((a, k) => !a.startsWith('-') && !values?.has(args[k - 1]))
  const npmSub = args[subAt]
  if (cmd === 'npx' || cmd === 'bunx' || cmd === 'pnpx') execArgs = args
  else if (cmd === 'npm' && NPM_EXEC.includes(npmSub)) execArgs = args.slice(subAt + 1)
  else if ((cmd === 'pnpm' || cmd === 'yarn') && npmSub === 'dlx') execArgs = args.slice(subAt + 1)
  else if (cmd === 'bun' && npmSub === 'x') execArgs = args.slice(subAt + 1)
  // a registry or index other than the default one, in the command or its environment: the spec is from elsewhere
  const exec = execArgs !== null
  const installing = exec || NPM_INSTALL[cmd]?.has(npmSub)
  if (isNpmish && installing && (args.some(NPM_REGISTRY) || env.some((w) => REGISTRY_ENV.test(w)))) return args.find(NPM_REGISTRY) ?? env.find((w) => REGISTRY_ENV.test(w))
  if (cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn' || cmd === 'bun') {
    const pos = positionals(args, values)
    // yarn downloads itself or a plugin from a URL, or builds it from a repository or a pull request (`from sources`), and
    // runs that from then on. A computed word there may be such an address, or the word `sources`
    if (cmd === 'yarn' && /^(?:set version|policies set-version|plugin import)$/.test(pos.slice(0, 2).join(' '))) {
      return args.find((a) => /:\/\/|^(?:--repository=)?git@/.test(a)) ?? (pos.includes('sources') ? 'from sources' : pos.slice(2).find((a) => COMPUTED.test(a)) ?? null)
    }
    if (NPM_INIT.includes(pos[0]) && pos[1] !== undefined) {
      const p = createPkg(pos[1])
      return npmOk(p) ? null : p
    }
  }
  if (execArgs) {
    // the word after an option without an entry may be its value (`npx --browser left x`) or the package (`npx --newflag x`:
    // npm 10.9.8 runs the word after an option it does not know): read once with that word as the package and once without it
    for (let rest = execArgs; ;) {
      // npx's own options stand before the command; everything after it belongs to the command (`npx tsc -p x.json`)
      const at = rest.findIndex((a, k) => !a.startsWith('-') && !values.has(rest[k - 1]) && rest[k - 1] !== '-p')
      const own = at === -1 ? rest : rest.slice(0, at)
      // `--no` runs only what is installed, unless a later option or its own `false` takes it back
      if (own.some((a) => a === '--no-install' || a === '--no') && !own.some((a) => /^-[a-z]*[yn]|^--(?:no-)*(?:y[a-z]*|no)(?:=|$)/.test(a) && a !== '--no')
        && !(rest[at - 1] === '--no' && /^(?:false|null)$/.test(rest[at]))) return null
      const pkgs = []
      for (let k = 0; k < own.length; k++) {
        if (['-p', '--package'].includes(own[k])) pkgs.push(own[++k] ?? '')
        else if (own[k].startsWith('--package=')) pkgs.push(own[k].slice(10))
      }
      // `npm exec -c "<cmd> ..."` runs <cmd>: a package unless it is a local bin (Samu B6)
      const call = optValue(own, ['-c', '--call'])
      const first = at === -1 ? (call ? call.trim().split(/\s+/)[0] : undefined) : rest[at]
      if (!pkgs.length && first !== undefined
        && !(cmd !== 'pnpm' && cmd !== 'yarn' && !first.includes('@', 1) && localBin(basename(first), cwds))) pkgs.push(first)
      const bad = pkgs.find((p) => !npmOk(p))
      if (bad !== undefined) return bad
      const before = rest[at - 1]
      if (!mayTakeValue(before) || NPM_SWITCH.has(before) || RUNNER_SWITCH[cmd]?.has(before)) return null
      rest = rest.toSpliced(at, 1)
    }
  }
  if (NPM_INSTALL[cmd]) {
    const pos = positionals(args, values)
    if (!NPM_INSTALL[cmd].has(pos[0])) return null
    return pos.slice(1).find((p) => !npmOk(p)) ?? null
  }
  if (isPip(cmd)) {
    const pos = positionals(args, values)
    if (!verbsOf(cmd).has(pos[0])) return null
    // Samu B6/B7: a requirements or constraints file from a URL, an editable install from a VCS or URL, and any
    // index or find-links other than the default one (in the command or its environment) install from elsewhere
    for (let k = 0; k < args.length; k++) {
      const a = args[k]
      const m = /^(-r|--requirement|-c|--constraint|-e|--editable)(?:=(.*))?$/.exec(a) ?? /^(-[rce])(.+)$/.exec(a)
      if (m) {
        const v = String(m[2] ?? args[k + 1] ?? '')
        if (m[2] === undefined) k++
        const editable = m[1] === '-e' || m[1] === '--editable'
        if (/:\/\/|^git\+|^[a-z]+\+/i.test(v) || (editable && !isLocalSpec(v) && !/^[^:@]*$/.test(v))) return v
        continue
      }
      // a URL in any other option too: `--edit=git+https://...` is --editable
      if (pipIndexArg(a) || (!ctx.uv && beginsOne(a, [...PIP_INDEX])) || /^--(?!proxy=)[\w-]+=.*:\/\//.test(a)) return a
    }
    if (env.some((w) => REGISTRY_ENV.test(w))) return env.find((w) => REGISTRY_ENV.test(w))
    if (ctx.segment) {
      const venv = venvOf(ctx.segment.word, ctx.segment.dir)
      // Any config file ends the exception, the venv's own too: pip reads more spellings (`index_url`, `index-url:`,
      // `requirement =`) than the line patterns above
      if (venv && pipUpgrade(args, venv, ctx) && !pipConfigFiles([venv.root], home).some(ctx.exists ?? existsSync)) return null
    }
    return pos.slice(1).find((p) => !pipOk(p)) ?? null
  }
  // `uv add <pkg>` adds a new dependency; `uv run --with <pkg>` installs one for the run (Samu B6)
  if (cmd === 'uv' && (args[0] === 'add' || args[0] === 'run')) {
    const pkgs = []
    for (let k = 1; k < args.length; k++) {
      const m = /^(--with|-w|--with-editable|--with-requirements)(?:=(.*))?$/.exec(args[k])
      if (m) { pkgs.push(...String(m[2] ?? args[++k] ?? '').split(',')); continue }
      if (args[0] === 'add' && !args[k].startsWith('-') && !TOOL_VALUE.has(args[k - 1])) pkgs.push(args[k])
      if (args[0] === 'run' && LIST_WORD.test(args[k])) pkgs.push(args[k]) // `uv run {--with,x} y.py`
      if (args[0] === 'run' && !args[k].startsWith('-') && !TOOL_VALUE.has(args[k - 1]) && !mayTakeValue(args[k - 1])) break
    }
    if (pkgs.length && (args.some(pipIndexArg) || env.some((w) => REGISTRY_ENV.test(w)))) return args.find(pipIndexArg) ?? env.find((w) => REGISTRY_ENV.test(w))
    return pkgs.find((p) => !pipOk(p)) ?? null
  }
  let toolArgs = null
  if (cmd === 'uvx') toolArgs = ['run', ...args]
  else if (cmd === 'pipx') toolArgs = args
  const toolSource = (a) => pipIndexArg(a) || (cmd === 'pipx' && !ctx.uv && (beginsOne(a, [...PIP_INDEX]) || /^--spe?(?:=|$)/.test(a)))
  if (toolArgs && (toolArgs.some(toolSource) || env.some((w) => REGISTRY_ENV.test(w)))) {
    if (['install', 'run', 'inject', 'upgrade'].includes(toolArgs[0])) return toolArgs.find(toolSource) ?? env.find((w) => REGISTRY_ENV.test(w))
  }
  if (toolArgs) {
    // the tool's own options stand before the tool; --with / --from name packages, the first word is the tool
    const at = toolArgs.findIndex((a, k) => k > 0 && !a.startsWith('-') && !TOOL_VALUE.has(toolArgs[k - 1]))
    const own = at === -1 ? toolArgs.slice(1) : toolArgs.slice(1, at)
    if (!['install', 'run', 'inject', 'upgrade'].includes(toolArgs[0])) return null
    const pkgs = []
    for (let k = 0; k < own.length; k++) {
      const m = /^(--with|-w|--from|--spec|--with-editable)(?:=(.*))?$/.exec(own[k])
      if (m) pkgs.push(...String(m[2] ?? own[++k] ?? '').split(','))
    }
    const tool = at === -1 ? undefined : toolArgs[at]
    const fromGiven = own.some((a) => /^(--from|--spec)(=|$)/.test(a))
    if (tool !== undefined && !fromGiven && !/^python[0-9.]*$/.test(tool)) pkgs.push(tool)
    if (toolArgs[0] === 'inject' && at !== -1) pkgs.push(...toolArgs.slice(at + 1).filter((a) => !a.startsWith('-')))
    return pkgs.find((p) => !pipOk(p)) ?? null
  }
  return null
}

// ---------------------------------------------------------------------------------------------------------------
// Paths

// on varsOf's reach: (name) => what a name without a value in this command may be
const UNSET = Symbol('unset')
const VAR_RX = /\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/
// -> the literal values a word stands for, or null. A variable this command assigned a literal to
// (`S=/x/y; gh ... > $S/f`) or loops over (`for f in a b; do ...`) is expanded; any other expansion is unknown.
// below: past MAX_VALUES the answer is the anyBelow patterns, not a throw (the ledger question, candidates)
// trim: `${a%x}`, `${a%%x}`, `${a#x}`, `${a##x}` are read as what is left of the value (reach only: a destination
// written so stays unknown)
function expandWord(w, home, vars = {}, { below = false, trim = false } = {}) {
  if (typeof w !== 'string' || w === '' || w.includes('`')) return null
  let out = [w]
  // a value holds no `$`, so every round leaves one variable less in the word
  while (out.some((x) => VAR_RX.test(x))) {
    const n = out.length
    let many = false
    const next = out.flatMap((x) => {
      const m = VAR_RX.exec(x)
      if (!m) return [x]
      const v = vars[m[1]]
      if (v === undefined) return [null]
      // F19 (Samu 49502): a subscript of an array (`$a[2]`, `${a[2]}`, `${a[@]}`) stands for any one of its values
      let end = m.index + m[0].length
      const sub = Array.isArray(v) && !v.scalar && (m[0].startsWith('${') && !m[0].endsWith('}') ? /^\\?\[[^\]]*\]\}/ : /^\\?\[[^\]]*\]/).exec(x.slice(end))
      const cut = trim && m[0].startsWith('${') && !sub ? /^(%%?|##?)([^{}$]*)\}/.exec(x.slice(end)) : null
      if (sub) end += sub[0].length
      else if (cut) end += cut[0].length
      // F25: `${a%x}`, `${a:-x}`, `${a[1]}` on a scalar and the other `${a<op>...}` forms are not the value: unknown
      // (they were read as the value with the rest left as text, so a destination was recorded under a wrong name)
      else if (m[0].startsWith('${') && !m[0].endsWith('}')) return [null]
      const own = Array.isArray(v) ? v : [v]
      const vals = cut ? own.map((val) => trimmed(val, cut[1], cut[2])).filter((val) => val !== null) : own
      if (!vals.length) return [null]
      if (n > 1 && vals.length > 1 && n * vals.length > MAX_VALUES) {
        if (!below) throw new TooManyValues()
        many = true
        return anyBelow(x.slice(0, m.index), vals.join(' ') + x.slice(end))
      }
      // the same name again in the word has the same value (an array's elements apart)
      const again = new RegExp(`\\$(?:\\{${m[1]}\\}|${m[1]}(?![A-Za-z0-9_]|\\\\?\\[))`, 'g')
      return vals.map((val) => x.slice(0, m.index) + val + (sub || cut ? x.slice(end) : x.slice(end).replace(again, () => val)))
    })
    if (next.includes(null)) return null
    out = many ? [...new Set(next)] : next
    if (many) break
  }
  const res = []
  for (let x of out) {
    if (x.includes('$')) return null
    if (x === '~' || x.startsWith('~/')) x = home + x.slice(1)
    else if (x.startsWith('~')) return null
    res.push(x)
  }
  return res
}
// What a word MAY stand for (Samu 50351): the paths the ledger question has to look at, never a destination. Beside the
// values the command gives a name (vars), a name it gives none is what `unset` answers (the environment's value, or nothing
// at all), and so is a positional parameter; `${a:-x}` and the like are the value or x. An array inside a word is
// also the words the shell makes of it: its first element ends the word before it, its last one starts the word after it.
// null: nothing readable. below: as in expandWord; without it too many values are none.
const REACH_VAR_RX = /\$\{?([A-Za-z_][A-Za-z0-9_]*|[1-9@*])\}?/
function reachWord(w, home, vars, unset, below = false) {
  if (typeof w !== 'string' || !w.includes('$') || w.includes('`')) return null
  const isArray = (v) => Array.isArray(v) && !v.scalar && !v.loop
  let open = [w]
  const done = new Set()
  while (open.length) {
    const next = new Set()
    for (const x of open) {
      const m = REACH_VAR_RX.exec(x)
      if (!m) { if (x !== '' && !x.includes('$')) done.add(x); continue }
      const head = x.slice(0, m.index)
      let tail = x.slice(m.index + m[0].length)
      let vals = [vars[m[1]] ?? unset(m[1])].flat()
      let array = isArray(vars[m[1]])
      const braced = m[0].startsWith('${') && !m[0].endsWith('}')
      const sub = (braced ? /^\\?\[[^\]]*\](?::[^{}]*)?\}/ : array && !m[0].endsWith('}') ? /^\\?\[[^\]]*\]/ : /(?!)/).exec(tail)
      const cut = braced && !sub ? /^(%%?|##?)([^{}$]*)\}/.exec(tail) : null
      const or = braced && !sub && !cut ? /^:?[-=+]([^{}]*)\}/.exec(tail) : null
      if (braced && !sub && !cut && !or) continue
      tail = tail.slice((sub ?? cut ?? or ?? [''])[0].length)
      if (sub) array = true
      if (cut) vals = vals.map((v) => trimmed(v, cut[1], cut[2])).filter((v) => v !== null)
      if (or) vals = [...vals, or[1]]
      // the same name again in the word has the same value
      const again = sub || cut || or || !/\w/.test(m[1]) ? null : new RegExp(`\\$(?:\\{${m[1]}\\}|${m[1]}(?!\\w|\\\\?\\[))`, 'g')
      for (const v of vals) {
        const end = again ? tail.replace(again, () => v) : tail
        for (const y of array ? [head + v + end, head + v, v, v + end] : [head + v + end]) next.add(y)
      }
      // one list written out is not cut
      if (open.length > 1 && vals.length > 1 && next.size + done.size > MAX_VALUES) {
        if (!below) return null
        const at = w.indexOf('$')
        return anyBelow(w.slice(0, at), w.slice(at))
      }
    }
    open = [...next]
  }
  const res = [...done].filter((x) => !/^~[^/]/.test(x)).map((x) => (x.startsWith('~') ? home + x.slice(1) : x))
  return res.length ? res : null
}
// What `${a%pat}` (shortest end), `%%` (longest end), `#` (shortest start) and `##` (longest start) leave of a value.
// null for a glob: the shell trims the names it matched, not the pattern (what is left of `*.md` would be every file);
// a closing slash is the same on both.
function trimmed(val, op, pat) {
  if (/[*?[]/.test(val) && pat !== '/') return null
  let rx
  try { rx = new RegExp('^(?:' + globRx(loneOf(pat)) + ')$', 's') } catch { return val }
  const end = op[0] === '%'
  const at = Array.from({ length: val.length + 1 }, (_, i) => i)
  if (end !== (op.length === 2)) at.reverse()
  const i = at.find((k) => rx.test(end ? val.slice(k) : val.slice(0, k)))
  return i === undefined ? val : end ? val.slice(0, i) : val.slice(i)
}
// Samu N2 (#3694): `{a,b}` and a glob stand for the paths the shell finds; a glob is matched against what exists
// (bounded), and one that matches nothing stays as written, as the shell leaves it.
// The count is held while expanding: after it, a word with n brace groups built 2^n words first (a Rust snippet
// in a `python3 -c` text took 62 s on the 14-day corpus, past the hook's 8 s, so a false denial).
function braces(w, below = false) {
  const out = []
  const walk = (x, groups) => {
    if (groups > 1 && out.length >= MAX_VALUES) throw new TooManyValues()
    const m = /\{([^{}]*,[^{}]*)\}/.exec(x)
    if (!m) { out.push(x); return }
    for (const part of m[1].split(',')) walk(x.slice(0, m.index) + part + x.slice(m.index + m[0].length), groups + 1)
  }
  try { walk(w, 0) } catch (e) {
    if (!below || !(e instanceof TooManyValues)) throw e
    const at = w.search(/\{[^{}]*,[^{}]*\}/)
    return anyBelow(w.slice(0, at), w.slice(at))
  }
  return out
}
// Samu F4 (48249, decided B in 106573): with `ledger` (the question "does it reach a ledger path", hitsOf only), no
// level is cut at 64, since a recorded path sorted after the 64th was never checked (`bash many/*/install.sh` in a
// folder of 82). The last level's matches are kept only when they lie at or under a ledger path (under(), the real
// path too), so the list is as long as the hits. Earlier levels are not narrowed by the ledger: a folder may reach it
// through a symlink further down. A walk past GLOB_WALK entries is answered by walkedOut().
const GLOB_WALK = 20000
class WalkedOut extends Error {
  constructor(links) { super('walked out'); this.links = links }
}
// Samu F10 (106796, route A): a path reaches the walk in its glob form, where every backslash escapes the next
// character (globWords): `\*` is a literal `*`, `\\` a literal backslash. hasGlob: an unescaped `*`, `?` or `[`.
function hasGlob(s) {
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\') i++
    else if (s[i] === '*' || s[i] === '?' || s[i] === '[') return true
  }
  return false
}
const unescapeGlob = (s) => s.replace(/\\(.)/gs, '$1')
// A glob part for globRx: a `[` with no `]` after it is a literal character to the shell, and the other glob characters
// around it still expand (`d*[` finds `d[`, Samu R1 48247); as a RegExp it threw, and the hook failed closed on the
// whole command (`grep "x\["`, measured 2026-12-20). Escaped characters are skipped: `\[` is no class opening and `\]`
// closes none (Samu F10).
function loneOf(part) {
  let lone = ''
  for (let i = 0; i < part.length; i++) {
    if (part[i] === '\\') { lone += part.slice(i, i + 2); i++; continue }
    let closes = false
    for (let k = i + 1; part[i] === '[' && k < part.length; k++) {
      if (part[k] === '\\') k++
      else if (part[k] === ']') { closes = true; break }
    }
    lone += part[i] === '[' && !closes ? '\\[' : part[i]
  }
  return lone
}
function globbed(abs, ledger = null) {
  if (!hasGlob(abs)) return [unescapeGlob(abs)]
  if (ledger) {
    try { return globWalk(abs, ledger) } catch (e) {
      if (!(e instanceof WalkedOut)) throw e
      return [...walkedOut(abs, ledger, e.links), ...globWalk(abs, null)]
    }
  }
  return globWalk(abs, null)
}
// Samu 106851 (A): a walk past GLOB_WALK entries fell back to the walk cut at 64, so a recorded path beyond the cut
// passed a runner, and the downloaded content can bring the entries itself. Here every ledger path, in its path and its
// real form, is matched against the whole pattern instead: `**`
// is zero or more folders (a hidden one too, as the walk reads it), a glob part is read by globRx, and a ledger path the
// pattern could still go on below counts when it is a folder (the glob may reach a file inside it). A symlink the walk
// met at a level it follows (depth 0 of `**`, a glob part's match) is resolved: a ledger path at or above its target
// counts, and one below it when the rest of the pattern fits. Not seen: a symlink past the point the walk stopped that
// lies outside the recorded content (one inside it, as a downloaded tree brings, is matched by its path).
function walkedOut(abs, ledger, links) {
  const parts = abs.split('/').filter(Boolean)
  const fixed = []
  // the parts are in glob form (Samu F10): an escaped sign is a literal character, as in globWalk
  for (const part of parts) { if (hasGlob(part)) break; fixed.push(unescapeGlob(part)) }
  const tests = parts.map((part, pi) => {
    if ((part === '**' || part === '***') && pi < parts.length - 1) return '**'
    // a fixed part names an entry as the disk reads it (Samu 106886): another case or Unicode form of the same entry,
    // or a link to the same place, is the same name (both resolved, never lowercased)
    if (!hasGlob(part)) { const name = unescapeGlob(part); return (n, dir) => n === name || sameEntry(dir, name, n) }
    try { const rx = new RegExp('^' + globRx(loneOf(part)) + '$'); return (n) => rx.test(n) } catch { return () => true }
  })
  // the pattern with its fixed start in the form the disk stores (the ledger keeps that form as `real`)
  const start = '/' + fixed.join('/')
  const starts = [...new Set([start, diskForm(start)])]
  const sameEntry = (dir, a, b) => {
    try { return realpathSync.native(join(dir, a)) === realpathSync.native(join(dir, b)) } catch { return false }
  }
  const fits = (at, comps, from, folder) => {
    if (from > parts.length) return false
    const seen = new Map()
    const go = (pi, ci) => {
      const key = pi * 4096 + ci
      if (seen.has(key)) return seen.get(key)
      let r
      // the whole path is matched, or (a recorded folder) the pattern goes on below it
      if (ci === comps.length) r = pi === parts.length || folder
      else if (pi === parts.length) r = false
      else if (tests[pi] === '**') r = go(pi + 1, ci) || go(pi, ci + 1)
      else r = tests[pi](comps[ci], join(at, ...comps.slice(0, ci))) && go(pi + 1, ci + 1)
      seen.set(key, r)
      return r
    }
    return go(from, 0)
  }
  const isFolder = (x) => { try { return statSync(x).isDirectory() } catch { return false } }
  // the roots a match can lie under: the fixed start (both forms), and each symlink's target with the part it continues at
  const roots = [...starts.map((st) => ({ at: st, from: fixed.length, link: false }))]
  for (const l of links) {
    try { roots.push({ at: realpathSync.native(l.path), from: l.from, link: true }) } catch {}
  }
  const hits = []
  for (const e of ledger) {
    for (const x of [e.path, e.real].filter(Boolean)) {
      for (const { at, from, link } of roots) {
        // a link's target inside the recorded path: whatever it reaches lies under it
        if (link && (x === at || at.startsWith(x + '/'))) { hits.push(e.path); continue }
        if (!(x === at || x.startsWith(at === '/' ? '/' : at + '/'))) continue
        if (fits(at, x.slice(at.length).split('/').filter(Boolean), from, isFolder(x))) hits.push(e.path)
      }
    }
  }
  return [...new Set(hits)]
}
// Samu F8 (48386) / card F2: a bracket class is read as the shell reads it. `[!x]` and `[^x]` negate (as a RegExp the
// `!` was a member and the `^` was escaped to one, so the class matched the opposite of the shell's), a leading `]` is a
// member, and `[:alpha:]` and the other POSIX names stand for their sets; an unknown name throws, so the part matches
// every entry (the strict side). Outside a class the translation is the one before.
const POSIX_CLASS = {
  alpha: 'a-zA-Z', digit: '0-9', alnum: 'a-zA-Z0-9', upper: 'A-Z', lower: 'a-z', xdigit: '0-9A-Fa-f', space: '\\s',
  blank: ' \\t', word: '\\w', punct: '!-\\/:-@\\[-`{-~', cntrl: '\\x00-\\x1f\\x7f', print: '\\x20-\\x7e', graph: '\\x21-\\x7e',
}
// Samu F10 (106796 c): `\x` is a literal x, inside a class and outside it, and an escaped `]` does not close a class
// (`[i\]]` is i or `]`, `[a\-c]` is a, `-` or c, `[\!a]` does not negate: measured the same in /bin/bash and zsh).
const litRx = (x) => (/[A-Za-z0-9]/.test(x) ? x : '\\' + x)
function globRx(lone) {
  let out = ''
  for (let i = 0; i < lone.length; i++) {
    const c = lone[i]
    if (c === '\\') { out += litRx(lone[i + 1] ?? '\\'); i++; continue }
    if (c === '[') {
      let j = i + 1
      const neg = lone[j] === '!' || lone[j] === '^'
      if (neg) j++
      let body = ''
      if (lone[j] === ']') { body += '\\]'; j++ }
      while (j < lone.length && lone[j] !== ']') {
        // Samu F11 (106762): a collating `[.x.]` or equivalence `[=x=]` element (bash reads it, zsh does not) is read
        // as an unknown name: the part matches every entry (the strict side)
        if (lone.startsWith('[.', j) || lone.startsWith('[=', j)) throw new Error('collating element')
        if (lone.startsWith('[:', j)) {
          const k = lone.indexOf(':]', j + 2)
          const set = k === -1 ? undefined : POSIX_CLASS[lone.slice(j + 2, k)]
          if (set === undefined) throw new Error('unknown class')
          body += set; j = k + 2; continue
        }
        if (lone[j] === '\\') { body += litRx(lone[j + 1] ?? '\\'); j += 2; continue }
        body += /[\\\]\[^]/.test(lone[j]) ? '\\' + lone[j] : lone[j]
        j++
      }
      if (j >= lone.length) { out += '\\['; continue } // no closing `]`: a literal `[`, as to the shell
      out += '[' + (neg ? '^' : '') + body + ']'
      i = j
      continue
    }
    out += /[.+^${}()|]/.test(c) ? '\\' + c : c === '*' ? '.*' : c === '?' ? '.' : c
  }
  return out
}
// A folder's entries, read once per decision: the readings of one command walk the same folders again and again, and the hook
// has seconds (a command that took 4 s of them took 7 with the folder-name reading). None for a folder that cannot be read.
const listings = new Map()
function listing(d) {
  if (!listings.has(d)) {
    let ents = []
    try { ents = readdirSync(d, { withFileTypes: true }) } catch { /* none */ }
    listings.set(d, ents)
  }
  return listings.get(d)
}
function globWalk(abs, ledger) {
  let walked = 0
  const links = [] // symlinks met at a level the walk follows, with the pattern part their target continues at
  let found = ['/']
  const parts = abs.split('/').filter(Boolean)
  for (let pi = 0; pi < parts.length; pi++) {
    const part = parts[pi]
    if ((part === '**' || part === '***') && pi < parts.length - 1) {
      // Samu F9 (48386): zsh, the Bash tool's shell, reads `**/` as zero or more folder levels (no symlink below the
      // first level); bash without globstar reads it as `*/`, one level, symlinks too. Both are covered: the first
      // level takes a symlinked folder as well. A hidden folder is walked too, since `setopt globdots` in the same
      // command makes zsh reach it (Samu G1, 106823). The walk counts against GLOB_WALK as any other.
      // Samu F12: zsh reads `***/` the same way, following a symlinked folder at every level; a folder whose real path
      // the walk has already read is not read again, so a link loop ends.
      const follow = part === '***'
      const seen = new Set()
      const all = []
      let level = found
      for (let depth = 0; level.length; depth++) {
        all.push(...level)
        level = level.flatMap((d) => {
          if (follow) {
            let r
            try { r = realpathSync.native(d) } catch { return [] }
            if (seen.has(r)) return []
            seen.add(r)
          }
          const ents = listing(d)
          walked += ents.length
          const takesLinks = depth === 0 || follow
          if (takesLinks) for (const e of ents) if (e.isSymbolicLink()) links.push({ path: join(d, e.name), from: pi })
          if (ledger && walked > GLOB_WALK) throw new WalkedOut(links)
          return ents.filter((e) => e.isDirectory() || (takesLinks && e.isSymbolicLink())).map((e) => join(d, e.name))
        })
        if (!ledger && (all.length >= 64 || walked > GLOB_WALK)) break
      }
      found = ledger ? all : all.slice(0, 64)
      continue
    }
    if (!hasGlob(part)) { found = found.map((d) => join(d, unescapeGlob(part))); continue }
    // A pattern that does not compile (`[z-a]`) matches every entry: the gate errs to the strict side.
    let rx
    try { rx = new RegExp('^' + globRx(loneOf(part)) + '$') } catch { rx = { test: () => true } }
    found = found.flatMap((d) => {
      const ents = listing(d)
      walked += ents.length
      const hit = ents.filter((e) => rx.test(e.name))
      for (const e of hit) if (e.isSymbolicLink()) links.push({ path: join(d, e.name), from: pi + 1 })
      if (ledger && walked > GLOB_WALK) throw new WalkedOut(links)
      return hit.map((e) => join(d, e.name))
    })
    // a pattern that does not compile matches every entry. With a ledger it is not cut either (Samu F11 review
    // 6435125121: a recorded path after the 64th passed): the walk is bounded by GLOB_WALK, and past it walkedOut
    // reads such a part as matching every name.
    if (!ledger) found = found.slice(0, 64)
  }
  if (!found.length) return [unescapeGlob(abs)]
  return ledger ? found.filter((x) => under(x, ledger)) : found
}
// Samu F13 (48698, A): zsh reads a `(...)` at the end of a word (unquoted, no `|` inside; `(#q...)` too) as glob
// qualifiers. On the word's glob form: { rest, kind } or null. 'select' only picks among the matches of the rest
// (walked with hidden entries, a superset); 'name' changes the names (a `:` modifier, `P`) and 'code' runs code
// (`e`, `+name`): neither is read.
function qualifierOf(g) {
  if (typeof g !== 'string') return null
  const marks = []
  for (let i = 0; i < g.length; i++) { if (g[i] === '\\') { i++; continue } if ('()|\uE000'.includes(g[i])) marks.push(i) }
  let end = g.length
  const quals = []
  while (marks.length >= 2 && marks.at(-1) === end - 1 && g[marks.at(-1)] === ')' && g[marks.at(-2)] === '(') {
    quals.push(g.slice(marks.at(-2) + 1, end - 1).replace(/^#q/, ''))
    end = marks.at(-2)
    marks.length -= 2
  }
  // an array assignment (`a=(x y)`) is no glob
  if (!quals.length || end === 0 || /^[A-Za-z_][A-Za-z0-9_]*\+?=$/.test(g.slice(0, end))) return null
  const kinds = quals.map(qualifierKind)
  const kind = kinds.includes('code') ? 'code' : kinds.includes('name') ? 'name' : 'select'
  return { rest: g.slice(0, end), kind }
}
// One set's kind. The qualifier letters stand before the first `:` (after it: modifiers and their text, `:s/safe/x/`).
// Samu F13-3: a parameter among the letters (`($q:'true':)`, `(${q}f)`) is expanded first, so the letters cannot be
// read: such a set counts as one that runs code.
function qualifierKind(q) {
  const letters = q.split(':')[0]
  return /e|\+[A-Za-z_]|\$/.test(letters) ? 'code' : /[:P]/.test(q) ? 'name' : 'select'
}
// Samu F13-2: whether the word zsh builds from a brace member may have text before position `at` of the written word
// (`*{(e:..:),x}` gives `*(e:..:)`). Anything before it but a `{` or a `,` counts, an earlier member's text too: the
// glob form keeps a quoted comma unescaped, and zsh keeps `{'x,'(e:..:),y}` one member and runs the code (measured
// zsh 5.9, shell-read-f13-2 E1), so a comma cannot be read as a member's end. Strict side: `{x,(e)}` counts too.
function textBefore(g, at) {
  return /[^{,]/.test(g.slice(0, at))
}
// Samu F13-1 (review 6436869936): zsh reads a qualifier on each word after its own splitting, not on the written word.
// An array assignment's element: shellWords splits `a=(x *(+f))` into `a=(x` and `*(+f))`; the element is the word
// without the `NAME=(` head and without a closing `)` the word does not open.
function arrayElementOf(g) {
  let w = g.replace(/^[A-Za-z_][A-Za-z0-9_]*\+?=\(/, '')
  const depth = (s) => { let d = 0; for (let i = 0; i < s.length; i++) { if (s[i] === '\\') i++; else if (s[i] === '(') d++; else if (s[i] === ')') d-- } return d }
  while (w.endsWith(')') && w.at(-2) !== '\\' && depth(w) < 0) w = w.slice(0, -1)
  return w
}
// A brace member's qualifier: a `(...)` (and the sets chained before it) that ends a member, so is followed by `,` or
// `}`. Found by pairing the parentheses, not by braces(): the glob form keeps a quoted or escaped comma unescaped
// (`{x,*(e:'a,b':)}`), so braces() would cut the qualifier in two, while zsh keeps it whole and runs it (measured
// zsh 5.9, shell-read-d.sh D14). -> { kinds, rest }: rest is the word without those sets.
function braceQualifiers(g) {
  const groups = []
  const stack = []
  let inBrace = 0
  for (let i = 0; i < g.length; i++) {
    if (g[i] === '\\') { i++; continue }
    if (g[i] === '{') inBrace++
    else if (g[i] === '}' && inBrace) inBrace--
    else if (g[i] === '(') stack.push(i)
    else if (g[i] === ')' && stack.length) { const o = stack.pop(); if (!stack.length && inBrace) groups.push([o, i]) }
  }
  const bar = (o, c) => { for (let i = o + 1; i < c; i++) { if (g[i] === '\\') i++; else if (g[i] === '|' || g[i] === GROUP_BAR) return true } return false }
  const sets = []
  for (let k = 0; k < groups.length; k++) {
    if (!',}'.includes(g[groups[k][1] + 1] ?? '') || bar(...groups[k])) continue
    let first = k
    while (first > 0 && groups[first - 1][1] === groups[first][0] - 1 && !bar(...groups[first - 1])) first--
    // a set that opens its member is a qualifier too when the built word has text before it (Samu F13-2)
    if (!textBefore(g, groups[first][0])) continue
    for (let j = first; j <= k; j++) sets.push(groups[j])
  }
  const kinds = sets.map(([o, c]) => qualifierKind(g.slice(o + 1, c).replace(/^#q/, '')))
  let rest = g
  for (const [o, c] of [...sets].reverse()) rest = rest.slice(0, o) + rest.slice(c + 1)
  return { kinds, rest }
}
// Samu F13-3/F13-4 (49036): a parameter expansion with the `~` flag in its head globs the value, a qualifier in it too,
// and what follows it in the word (an empty `$e`, `{,}`) is built only then: ANYWHERE in the word such an expansion
// stands, the word cannot be read for a qualifier and counts as code. Heads: `$~s`, `$=~s`, `$^~s`, `$~a[1]`, `${~s}`,
// `${=~s}`, `${(@)~s}`, `${~${s}}`. `${~~s}` turns it off in zsh; it stays on the strict side. `${(~)s}` (the flag form)
// does not glob the value (measured, Samu shell-read-36).
// Samu F13-5 P1: the flag part's delimiter text may hold a `)` (`${(j.).)~a}`), so the head is read over any number of
// `)`-ended chunks, not to the first `)` alone.
const GLOB_PARAM = /\$(?:[\^=~]*~[\^=~]*[A-Za-z_0-9@*#?$!-]|\{(?:\((?:[^)]*\))+)?[\^=~]*~)/
// Samu F13-4 R9: with GLOB_SUBST on, every expanded value is globbed, so a parameter alone builds a qualifier. zsh
// ignores case and underscores in option names. Read from the segments zsh reads (`setopt`, `set -o`, `emulate -o`,
// `zsh -o`, `unsetopt no...`), not from text a heredoc or a quoted program carries (corpus43); strict on order and
// scope: set anywhere in the command, it counts for all of it.
// Samu F13-5 (49103): the option is read in every form zsh takes, strict on direction: a leading `no` is cut off and
// either direction counts (`set +o noglobsubst`, `unsetopt glob_subst`, `setopt no_glob_subst` all count); a name zsh
// computes or matches (`setopt $o`, `setopt -m "globsu*"`) counts: in a setopt name, any sign outside letters, digits,
// `_` and `-` (`-m` with a plain name matches that name only); an assignment to the `options` array of this key, a
// computed key or the whole array counts; `noglob`, `nocorrect`, `-`, `builtin`, `command` and `exec` before the
// command word are stepped over.
const OPT_PREFIX = new Set(['noglob', 'nocorrect', '-', 'builtin', 'command', 'exec'])
const OPTIONS_WRITE = /(?:^|\$\{)options(?:\[([^\]]*)\])?\+?:{0,2}=/
// a parameter named by another's value (Dani shell-read-f13-5 X7, X12): `${(P)n::=on}` and `typeset -g "$n=on"` with
// n=options[globsubst] set it; any (P) expansion with an assignment sign, and a typeset-family name with `$` or a
// backtick, count.
const P_ASSIGN = /\$\{\([^)]*P[^)]*\)[^}]*?=/
const TYPESET_CMDS = new Set(['typeset', 'declare', 'local', 'export', 'readonly', 'integer', 'float', 'private'])
// F15: the same reading serves any option (extendedglob too). -> whether the command sets `opt` in a zsh text.
function setsZshOption(texts, opt) {
  const name = (a) => lc(a).replace(/_/g, '').replace(/^[-+]o/, '').replace(/^no/, '')
  opt = name(opt)
  const computed = (a) => /[$`*?[]/.test(a)
  const hit = (p) => {
    if (p.words.some((w) => P_ASSIGN.test(w) || ((m) => m && (m[1] === undefined || computed(m[1]) || name(m[1]) === opt))(OPTIONS_WRITE.exec(w)))) return true
    let ci = p.ci ?? 0
    while (ci < p.words.length && OPT_PREFIX.has(lc(p.words[ci]))) ci++
    const cmd = lc(basename(p.words[ci] ?? ''))
    const args = p.words.slice(ci + 1)
    if (cmd === 'setopt' || cmd === 'unsetopt') return args.some((a) => /[^A-Za-z0-9_-]/.test(a) || name(a) === opt)
    if (TYPESET_CMDS.has(cmd)) return args.some((a) => !a.startsWith('-') && /[$`]/.test(a.split('=')[0]))
    if (['set', 'emulate', 'zsh', 'zsh5'].includes(cmd)) {
      return args.some((a, k) => name(a) === opt
        || ((/^[-+]o$/.test(args[k - 1] ?? '') || /^[-+]o./.test(a)) && computed(a)))
    }
    return false
  }
  return texts.some((t) => t.some((p) => p.zsh && hit(p)))
}
const setsGlobSubst = (texts) => setsZshOption(texts, 'globsubst')
// Samu F15: zsh reads more pattern syntax than `*`, `?` and `[...]`: a group or alternation (`(a|b)`, the ksh forms
// `@(a|b)`, and a word-ending `(...)` too, which zsh reads as a group when bare qualifiers are off, as in the Bash
// tool here), a number range (`<1-9>`, `<->`), and with extendedglob `^`, `#`, `~` and the `(#...)` flags. The gate
// does not translate them; it reads a superset of what zsh finds: a path part holding one matches every name, and
// from a part where the pattern may go on past it (a group not closed in the part, a `(#...)` flag) the word stands
// for everything below the parts before it. With extendedglob, `a~b` finds no more than `a`. -> the form, or null.
function zshPatternOver(g, ext) {
  let changed = false
  if (ext) {
    for (let i = 1; i < g.length; i++) { if (g[i] === '\\') { i++; continue } if (g[i] === '~') { g = g.slice(0, i); changed = true; break } }
  }
  // g is an array element already (arrayElementOf: no `NAME=(` head, no closing `)` the word does not open). A `(`
  // that opens the word and is never closed in it is a subshell (corpus49: `F() { (cd x; ...); }`) or an array's first
  // element: no group. A group the segmenter cut at a space (`(dl| x)`, `(d l|dl)`) is a group all the same: zsh keeps
  // it one word (shell-read-f15-lead L2), and only an ARGUMENT group carries a GROUP_BAR (markGroupBars), so a half with
  // one counts, the first and the second alike. Any name a cut group reaches without a space is one of its
  // alternatives, so it is whole in one half, between bars and parentheses. A `)` never opened in a word with no
  // GROUP_BAR is a parse error in zsh, no pattern (corpus48: a heredoc body the segmenter reads as commands, `névvel):`).
  let open = 0
  for (let i = 0; i < g.length; i++) { if (g[i] === '\\') { i++; continue } if (g[i] === '(') open++; else if (g[i] === ')') open-- }
  if (g[0] === '(' && open > 0) g = g.slice(1)
  if (open < 0 && !g.includes(GROUP_BAR)) return null
  const parts = g.split('/')
  for (let k = 0; k < parts.length; k++) {
    const part = parts[k]
    let depth = 0; let found = false; let flag = false
    for (let i = 0; i < part.length; i++) {
      const c = part[i]
      if (c === '\\') { i++; continue }
      if (c === '(') { depth++; found = true; if (part[i + 1] === '#') flag = true } else if (c === ')') { depth--; found = true }
      else if (c === GROUP_BAR) found = true
      else if (c === '<' && /^<\d*-\d*>/.test(part.slice(i))) found = true
      else if (ext && (c === '^' || c === '#')) found = true
    }
    if (depth !== 0 || flag) return [...parts.slice(0, k), '***', '*'].join('/')
    if (found) { parts[k] = '*'; changed = true }
  }
  return changed ? parts.join('/') : null
}
// The qualifier kinds of a written word: the word itself, its array element, and its brace members.
function qualifierKinds(g) {
  if (typeof g !== 'string') return []
  const el = arrayElementOf(g)
  return [...[g, el].map(qualifierOf).filter(Boolean).map((q) => q.kind), ...braceQualifiers(el).kinds,
    ...(GLOB_PARAM.test(g) ? ['code'] : [])]
}
// A sign of a name no expansion reads (asName), and the same sign with a backslash before it (named)
const NAME_SIGNS = '*?[]{},\\'
const asName = (s) => s.replace(/[*?[\]{},\\]/g, (c) => String.fromCharCode(0xE010 + NAME_SIGNS.indexOf(c)))
const named = (s) => s.replace(/[\uE010-\uE017]/g, (c) => `\\${NAME_SIGNS[c.charCodeAt(0) - 0xE010]}`)
// ledger: for hitsOf only, globs are walked whole and narrowed to ledger hits (globbed)
// glob: the word's glob form (segmentParts' globOf, Samu F10); without one, every backslash in the word is literal.
// What enters the glob form from outside the word (a variable's value, the home) keeps its backslashes literal and its
// glob signs as they are (Samu #3721 review); a cwd is a folder's name, so its glob signs are literal too.
// zsh: for the ledger question in a text zsh reads, { ext } (extendedglob set in the command): its other patterns
// are read too (zshPatternOver, Samu F15).
function candidates(word, cwds, home, vars = {}, ledger = null, glob = undefined, zsh = null) {
  const eb = (s) => (typeof s === 'string' ? s.replace(/\\/g, '\\\\') : s)
  const gv = {}
  const unset = vars[UNSET] && ((n) => vars[UNSET](n).map(eb))
  for (const k of Object.keys(vars)) gv[k] = Array.isArray(vars[k]) ? Object.assign(vars[k].map(eb), { scalar: vars[k].scalar, loop: vars[k].loop }) : eb(vars[k])
  const g = glob ?? eb(word)
  if (qualifierKinds(g).some((k) => k !== 'select')) return null
  const q = qualifierOf(g)
  const own = q ? q.rest : g
  // a selecting set that ends a brace member (F13-1): the word without it is walked as well as the word as written
  const { rest } = braceQualifiers(own)
  // an array assignment's element is the word (Samu F13-1): `a=(x` is no group
  const over = zsh && ledger && glob !== undefined ? zshPatternOver(arrayElementOf(g), zsh.ext) : null
  // Samu 49394 (2): with globstarshort zsh reads a `**` (`***`) that starts a longer path part as `**/*` (`***/*`)
  const short = zsh?.short ? own.replace(/(^|\/)(\*\*\*?)(?=[^/*])/g, '$1$2/*') : own
  const ws = [own, ...(rest !== own ? [rest] : []), ...(over ? [over] : []), ...(short !== own ? [short] : [])]
    .map((f) => {
      const known = expandWord(f, eb(home), gv, { below: ledger !== null, trim: ledger !== null })
      const more = unset ? reachWord(f, eb(home), gv, unset, ledger !== null) : null
      return known && more ? [...new Set([...known, ...more])] : known ?? more
    })
  if (ws.includes(null)) return null
  // a value's signs, and a brace list the word quotes, may be the letters of a folder's name (`D='app[1]'; bash "$D/s"*/x`,
  // `'{x,y}'/x`): the word is read that way too, apart, so a name that holds one of asName's characters itself stays as it is
  const asNames = []
  const signed = own.includes('$') && Object.values(vars).flat().some((v) => typeof v === 'string' && /[*?[{]/.test(v))
  const list = /\{[^{}]*,[^{}]*\}/.test(own)
  if (signed || list) {
    const names = { ...gv }
    for (const k of Object.keys(vars)) names[k] = Array.isArray(vars[k]) ? Object.assign(vars[k].map((v) => (typeof v === 'string' ? asName(v) : v)), { scalar: vars[k].scalar, loop: vars[k].loop }) : typeof vars[k] === 'string' ? asName(vars[k]) : vars[k]
    const lists = own.replace(/\{[^{}]*,[^{}]*\}/g, (x) => asName(x))
    for (const f of [...(signed ? [own] : []), ...(list ? [lists] : [])]) asNames.push((expandWord(f, eb(home), names, { below: ledger !== null, trim: ledger !== null }) ?? []))
  }
  const inCwd = cwds.map((c) => c.replace(/[\\*?[]/g, '\\$&'))
  // the path as written is always one of the answers: a variable's glob sign is literal where the word quotes it
  // (`D='app[1]'; bash "$D/x"`), and the glob form does not say whether it did
  const below = (words) => words.flat().flatMap((w) => braces(w, ledger !== null))
  return [...below(ws), ...below(asNames).map(named)].flatMap((w) => (w.startsWith('/') ? [resolve(w)] : inCwd.map((c) => resolve(c, w))))
    .flatMap((a) => [...new Set([unescapeGlob(a), ...globbed(a, ledger)])])
}
// Samu F7 (106584): the disk may not tell case or the Unicode form of a name apart (APFS: `W/M/zz` and a decomposed
// `é` open the recorded `W/m/zz` and `é`), so a path and a ledger entry are compared in the form the disk stores
// (the native realpath gives it; the JS one keeps the case as written). A path whose end does not exist yet keeps
// that end as written after its longest existing parent in disk form. Not lowercased: a case-sensitive volume
// would then deny a different folder.
function diskForm(p) {
  let head = p
  let tail = ''
  for (let k = 0; k < 64 && head !== '/' && !existsSync(head); k++) {
    tail = '/' + basename(head) + tail
    head = dirname(head)
  }
  try { return realpathSync.native(head) + tail } catch { return p }
}
function under(p, ledger) {
  const real = diskForm(p)
  return ledger.find((e) => [p, real].some((x) => x === e.path || x === e.real || x.startsWith(e.path + '/') || x.startsWith(e.real + '/')))
}
// The recorded path a PATH folder offers to run: the folder lies in recorded content, or a recorded file lies in it.
function heldIn(dir, ledger) {
  const real = diskForm(dir)
  return under(dir, ledger) ?? ledger.find((e) => [e.path, e.real].some((x) => [dir, real].includes(dirname(x)) && !isDir(x)))
}
function isDir(p) {
  try { return statSync(p).isDirectory() } catch { return false }
}
// The current directory written as `$(pwd)` or `~+`, and the one before it as `~-`, put as the name of its variable: the
// gate cannot read a substitution's place in a word (GATEOLDGAPS1222)
const PWD_SUBST = /\$\(\s*pwd(?:\s+-[LP])?\s*\)|`\s*pwd(?:\s+-[LP])?\s*`/g
const TILDE_CWD = /(^|[\s=:(<>;|&])~([+-])/g
const cwdByName = (command) => command.replace(PWD_SUBST, '${PWD}').replace(TILDE_CWD, (_m, before, sign) => `${before}\${${sign === '+' ? 'PWD' : 'OLDPWD'}}`)
// The values a segment gives to PATH: an assignment before a command or alone, `export` and its kin, and zsh's `path`
// (the same list as an array). The command word is asked too: a lone `PATH+=:x` is read as one.
function pathValuesOf(p) {
  const name = p.zsh ? /^\(*(?:PATH|path)\+?=/ : /^\(*PATH\+?=/
  if (p.arrayEls.length && p.words.some((w) => name.test(w) && ARRAY_ASSIGN.test(w))) return p.arrayEls
  const declared = ['export', 'declare', 'typeset', 'readonly', 'local'].includes(p.cmd) ? p.args : []
  return [...p.words.slice(0, p.ci + 1), ...declared].filter((w) => name.test(w)).map((w) => w.slice(w.indexOf('=') + 1))
}
function receivedPlace(p, home) {
  if (p === join(home, 'Downloads') || p.startsWith(join(home, 'Downloads') + '/')) return '~/Downloads'
  const tmp = /^\/(?:private\/)?(?:tmp|var\/folders)\//.exec(p)
  if (tmp && !/^\/(?:private\/)?tmp\/claude-\d+\//.test(p)) return 'a temp dir'
  return null
}

// ---------------------------------------------------------------------------------------------------------------
// Parsing

// Samu H8 (#3694, 4th round): env(1) takes every word with a `=` as an assignment, also one whose name is no shell
// identifier (`env X-Y=1 npx pkg`, `env "npm_config_@scope:registry=<url>" npx pkg`); the shared commandIndex stops on
// it, so the command after it is found here. ASSIGN_WORD: such an assignment, the identifier form included. Samu H8b
// (5th round): env takes a name that starts with a blank or is empty as well (`env " a=1" npx pkg`): any word with a
// `=` that does not start with `-`.
const ASSIGN_WORD = /^(?!-)[^=]*=/
// F19: a word that starts an array assignment (`a=(`, `a+=(`, `a[1]=(`)
const ARRAY_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=\(/
function commandIndexEnv(words) {
  let ci = commandIndex(words)
  while (ci < words.length && ASSIGN_WORD.test(words[ci]) && words.slice(0, ci).some((w) => lc(basename(w)) === 'env')) {
    let j = ci
    while (j < words.length && ASSIGN_WORD.test(words[j])) j++
    ci = j >= words.length ? j : j + commandIndex(words.slice(j))
  }
  return ci
}

// The tools this gate judges, by name anywhere in a text (Samu N6: an unreadable command; H8c: a closed env).
const JUDGED_TOOL = /\b(?:gh|git|curl|wget|npx|npm|pnpm|pnpx|yarn(?:pkg)?|bunx?|pip[0-9.]*|pipx|uvx?|python[0-9.]*)\b/
// Samu H8c (#3694, 6th round, card comment 48081): env is closed, not read shape by shape. Its plain forms
// (NAME=value, -i, -, --ignore-environment, -u NAME, --unset=NAME, --) stay on the usual path. Any other option
// (-S, --split-string, -P, -C, an unknown one) or a backslash among its words: the gate does not find the command,
// and the rest of the segment, its escapes (\_ \t \n ...) read as blanks, is the text judged by name. -> that text,
// or null when every env of the segment is plain. A `$` in that text (a variable or a substitution) denies whatever
// it names, see decide() (Samu 48136).
function envClosedText(words) {
  for (let k = 0; k < words.length; k++) {
    if (lc(basename(words[k])) !== 'env') continue
    let j = k + 1
    let closed = false
    while (j < words.length && !closed) {
      const w = words[j]
      if (w.includes('\\')) closed = true
      else if (w === '--') { j++; break }
      else if (w === '-u' || w === '--unset') j += 2
      else if (/^(?:-i|-|--ignore-environment|-u.+|--unset=.*)$/.test(w) || ASSIGN_WORD.test(w)) j++
      else if (w.startsWith('-')) closed = true
      else break
    }
    if (!closed && j < words.length && words[j].includes('\\')) closed = true
    // a glued option value (`-S<text>`, `-P<dir>`, `--split-string=<text>`) is read without its option, and the
    // names in lower case (a Mac file system finds NPX as npx)
    if (closed) {
      return lc(words.slice(k + 1).map((w) => w.replace(/^--[a-z-]+=/, '').replace(/^-[A-Za-z](?=.)/, '')).join(' ')
        .replace(/\\([_tnvfr])/g, ' ').replace(/\\(.)/g, '$1'))
    }
  }
  return null
}

// The keywords a subshell or an assignment may follow; coproc takes a name before a compound command.
const PLAIN_KEYWORD = String.raw`(?:time|-p|!|if|elif|then|else|while|until|do|\{|coproc)(?=[\s(])`
const KEYWORD = String.raw`(?:coproc\s+(?!${PLAIN_KEYWORD})\w+(?=[\s(])|${PLAIN_KEYWORD})`
// `time (npx pkg)`, `coproc n (npx pkg)`: the parenthesis opens a subshell there as well, so it is a word of its own.
const KEYWORD_SUBSHELL = new RegExp(String.raw`^([\s(]*)(${KEYWORD}(?:[\s(]|${KEYWORD})*)`)
// `a=(x y) npx pkg`: bash runs the command behind an array literal. The segment is cut there, on its text: the words
// have lost the quotes that tell `a=("x)" y) npx pkg` where the literal ends. A literal over several lines leaves its last
// line, `y) npx pkg`.
const TEXT_CHAR = String.raw`(?:[^\s'"\\()]|\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*")`
const ASSIGN_HEAD_TEXT = String.raw`[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=`
// The lookahead leaves one way to read `2>&1`: with two, a row of them doubles the time at each one.
const REDIRECTION = String.raw`\d*[<>]{1,3}[&|]?(?![<>&|])\s*${TEXT_CHAR}+(?=\s)`
const ARRAY_THEN_COMMAND = new RegExp(
  String.raw`^(?:(?:[\s(]|${KEYWORD}|${REDIRECTION}|${ASSIGN_HEAD_TEXT}${TEXT_CHAR}*(?=\s))*${ASSIGN_HEAD_TEXT}\((?:\s|${TEXT_CHAR})*\)\s+(?=\S)`
  + String.raw`|(?:\s|${TEXT_CHAR})*\)\s+(?=\S))`)
function cutArrayLiterals(seg) {
  const out = []
  for (let m; (m = ARRAY_THEN_COMMAND.exec(seg.own)); seg = { ...seg, own: seg.own.slice(m[0].length) }) {
    out.push({ own: m[0], bodies: [], sep: ';' })
  }
  return [...out, seg]
}

// A segment's words, split into argument words and redirection targets.
function segmentParts(seg) {
  seg = seg.replace(KEYWORD_SUBSHELL, (m, lead, keywords) => lead + keywords.replaceAll('(', ' ( '))
  let words
  let dynFlags
  let globs
  try { words = shellWords(seg); dynFlags = expandedWords(seg); globs = globWords(seg) } catch { words = seg.trim().split(/\s+/) }
  if (!dynFlags || dynFlags.length !== words.length) dynFlags = words.map((w) => /[$`]/.test(w))
  // a glob form only where it is the word, escapes aside (else the word is read as before: the strict side)
  if (!globs || globs.length !== words.length) globs = []
  const rawWords = words; const rawGlobs = globs
  const plain = []; const outs = []; const ins = []; const plainDyn = []
  // Samu B5 (#3694): a subshell's parentheses stay on its first and last word (`(cd dir`, `make)`); unquoted, they
  // are no part of the word
  const unparen = (w, k) => {
    let x = w
    if (k === 0) x = x.replace(/^\(+/, '')
    if (!x.includes('(')) x = x.replace(/\)+$/, '')
    return x
  }
  const kept = words.map((w, k) => {
    const x = unparen(w, k)
    return { x, d: dynFlags[k], g: globs[k] === undefined ? undefined : unparen(globs[k], k), keep: x !== '' || w === '' }
  }).filter((o) => o.keep)
  words = kept.map((o) => o.x)
  const flags = kept.map((o) => o.d)
  // Samu F10: the word -> its glob form; a word written twice with two different forms keeps none (read as before)
  const globOf = new Map()
  for (const o of kept) {
    if (o.g === undefined || unescapeGlob(o.g) !== o.x) continue
    globOf.set(o.x, globOf.has(o.x) && globOf.get(o.x) !== o.g ? null : o.g)
  }
  for (const [w, g] of globOf) if (g === null) globOf.delete(w)
  // F19: bash and zsh glob an array assignment's elements (`a=(d*/x.sh)`, `local a=(...)`, `a+=(...)`; measured,
  // zsh-array-glob.sh), so each one is a path word of the segment: every word from the assignment to the segment's
  // end (a superset), without the `NAME=(` head and a closing `)`. A quoted glob sign keeps no glob form: bash globs
  // `$a` where it is used (zsh-array-quoted.sh), so the element is read with its signs live, as an env value is.
  const arrayEls = []
  const lead = (w, k) => (k === 0 ? w.replace(/^\(+/, '') : w)
  const at = rawWords.findIndex((w, k) => ARRAY_ASSIGN.test(lead(w, k)))
  for (let j = at; at !== -1 && j < rawWords.length; j++) {
    const x = arrayElementOf(lead(rawWords[j], j))
    if (x === '') continue
    arrayEls.push(x)
    const g = rawGlobs[j] === undefined ? undefined : arrayElementOf(lead(rawGlobs[j], j))
    if (g !== undefined && unescapeGlob(g) === x && !/\\[*?[]/.test(g)) globOf.set(x, globOf.has(x) && globOf.get(x) !== g ? null : g)
  }
  for (const [w, g] of globOf) if (g === null) globOf.delete(w)
  for (let k = 0; k < words.length; k++) {
    const w = words[k]
    let m = REDIR_OUT.exec(w)
    if (m) {
      // `2>&1`, `>&2`: a descriptor copy, no file
      if (/^&-?\d*-?$/.test(m[3]) && m[3] !== '') continue
      const t = m[3] || words[++k] || ''
      if (!/^&\d*-?$/.test(t) && t !== '/dev/null') outs.push(t)
      continue
    }
    m = REDIR_IN.exec(w)
    if (m) { ins.push(m[2] || words[++k] || ''); continue }
    if (w.startsWith('<<')) { if (w === '<<' || w === '<<-' || w === '<<<') k++; continue }
    plain.push(w)
    plainDyn.push(flags[k])
  }
  const ci = commandIndexEnv(plain)
  const cmd = programName(plain[ci] ?? '')
  const env = plain.slice(0, ci).filter((w) => ASSIGN_WORD.test(w))
  return { words: plain, ci, cmd, args: plain.slice(ci + 1), dyn: plainDyn.slice(ci + 1), outs, ins, env, path: (plain[ci] ?? '').includes('/'),
    bare: plain[ci] === undefined, globOf, arrayEls }
}

// Samu F10 (106796, route A): per word of shellWords(text), its glob form. shellWords drops a quote or a backslash
// before the glob sees the word, so `'*'`, `"*"` and `\*` reached the walk as a bare `*` and globbed; the shell does
// not glob them. Here a character that came quoted or escaped keeps a backslash before it when it is a glob sign
// (`*`, `?`, `[`, `]`, and `!`, `^`, `-` for a class) or a backslash, and every literal backslash is written `\\`:
// unescapeGlob gives the word back.
// The walk then reads `\x` as a literal x (hasGlob, globRx).
function globWords(text) {
  const out = []; let cur = null; let i = 0
  const push = () => { if (cur !== null) out.push(cur); cur = null; parted = false }
  // a quoted or escaped `~` is literal too: no home, and no `$~` glob flag (Samu F13-4, corpus43 `'-Pa$~k./nokey'`)
  // and a quoted `#`: no extendedglob `#` (Samu F15; a quoted number range is literal already by its escaped `-`)
  // and a character that a quote or a backslash parts from `$name` before it: it is no part of the name (`"$a"b`)
  let parted = false
  const part = () => { parted = /\$[A-Za-z_]\w*$/.test(cur ?? '') }
  const lit = (ch) => {
    const esc = /[*?[\]\\!^()|~#-]/.test(ch) || (parted && /\w/.test(ch))
    parted = false
    return esc ? '\\' + ch : ch
  }
  while (i < text.length) {
    const c = text[i]
    if (/\s/.test(c)) { push(); i++; continue }
    cur ??= ''
    if (c === "'") { part(); const e = text.indexOf("'", i + 1); const end = e === -1 ? text.length : e; for (const ch of text.slice(i + 1, end)) cur += lit(ch); part(); i = end + 1; continue }
    if (c === '"') {
      part()
      let j = i + 1
      while (j < text.length && text[j] !== '"') { if (text[j] === '\\' && j + 1 < text.length && /[$`"\\\n]/.test(text[j + 1])) { cur += lit(text[j + 1]); j += 2; continue } cur += lit(text[j]); j++ }
      part(); i = j + 1; continue
    }
    if (c === '\\' && i + 1 < text.length) { part(); cur += lit(text[i + 1]); i += 2; continue }
    cur += c === '\\' || (parted && /\w/.test(c)) ? '\\' + c : c; parted = false; i++
  }
  push()
  return out
}

// Per word of shellWords(text): whether the shell expands something in it (a `$` or a backtick outside single
// quotes, not escaped). A lifted substitution stands as `$$$...`, so it counts. Samu H3 (#3694, 3rd round): an awk,
// sed or jq program is read only when it is literal.
function expandedWords(text) {
  const out = []; let cur = null; let i = 0
  const push = () => { if (cur !== null) out.push(cur); cur = null }
  while (i < text.length) {
    const c = text[i]
    if (/\s/.test(c)) { push(); i++; continue }
    cur ??= false
    if (c === "'") { const e = text.indexOf("'", i + 1); i = (e === -1 ? text.length : e) + 1; continue }
    if (c === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== '"') {
        if (text[j] === '\\' && j + 1 < text.length && /[$`"\\\n]/.test(text[j + 1])) { j += 2; continue }
        if (text[j] === '$' || text[j] === '`') cur = true
        j++
      }
      i = j + 1; continue
    }
    if (c === '\\' && i + 1 < text.length) { i += 2; continue }
    if (c === '$' || c === '`') cur = true
    i++
  }
  push()
  return out
}

// Samu F15: in zsh a `(` that follows a word's text (unquoted, not `$(`, `=(`, `<(`, `>(`) opens a group of that word, and
// a `|` inside it is part of the word, never a pipe (measured zsh 5.9, shell-read-f15-pipe: `a(b|print X)`,
// `{x,a(b|print X)}`, `"q"(b|print X)` print themselves). The shared segmenter cuts there; here such a `|` becomes
// GROUP_BAR (same length, so the offsets hold), which zshPatternOver reads as a bar. A `;`, `&` or line end ends the
// marking (not measured: left to the segmenter).
// Dani shell-read-f15-lead (zsh 5.9): a `(` that starts an ARGUMENT word opens a group of that word too (`print --
// (a|print X)y`, `print -r -- (dl| print X)` print themselves); in command position it is a subshell (after the text
// start, a line end, `;`, `&`, `|`, `(`, `{`, `!`, a reserved word or an assignment word, which zsh refuses).
// Samu 49394: also after `)` and `]]` (a case pattern, a short for list, `[[ ]]`, `(( ))`) and after the short loops'
// head (`for x`, `foreach x`, `select x`: their `(` is the word list). When in doubt the `(` is not a group, and its
// pipe stays a pipe (the stricter reading).
function markGroupBars(text) {
  // closed: where the last marked group closed; a `(` right after another `)` (a case pattern, a short for list, a
  // subshell) is no group of a word (Samu 49394)
  let out = ''; let q = null; let depth = 0; let closed = -1
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (q === "'") { if (c === "'") q = null; out += c; continue }
    if (c === '\\') { out += text.slice(i, i + 2); i++; continue }
    if (q === '"') { if (c === '"') q = null; out += c; continue }
    if (c === "'" || c === '"') { q = c; out += c; continue }
    if (depth) {
      if (c === '(') depth++
      else if (c === ')' && !--depth) closed = i
      else if (c === ';' || c === '&' || c === '\n') depth = 0
      out += c === '|' && depth ? GROUP_BAR : c
      continue
    }
    if (c === '(' && i > 0 && !/[\s$<>=(|;&`]/.test(text[i - 1]) && (text[i - 1] !== ')' || closed === i - 1)) depth = 1
    else if (c === '(' && (i === 0 || /[ \t]/.test(text[i - 1])) && !commandPosition(out)) depth = 1
    out += c
  }
  return out
}


// commandIndex finds a command behind `NAME=value`. The shell also runs the one behind an array, glued to its `)` or not
// and over several lines, behind `NAME+=` and `NAME[i]=`, and in zsh behind `1=`; and a value that only begins with a
// quoted `(` opens no array (measured with zsh 5.9 and bash 3.2). -> the text with each such assignment written as
// `NAME=`, blanks in place of the rest (same length), or null when no word follows one. skip: the here-document bodies.
const ASSIGN_HEAD = /(\w+)(\[[^\n]*?\])?(\+?)=/y
const WORD_BEHIND = /[ \t]*[^\s;&|)]/y
// words the shell runs the command behind, an assignment before it included: `eval X=a cmd`, zsh's `repeat 2 cmd` and
// `f() cmd` (measured)
const LEAD_HEAD = /(?:eval(?=[ \t]+(?:--[ \t]+)?\w+(?:\[[^\n\]]*\])?\+?=)(?:[ \t]+--)?|repeat[ \t]+\S+(?=[ \t]+[^\s;&|)])|(?:[\w-]{1,64}(?:[ \t]+[\w-]{1,64}){0,8})?[ \t]*\(\)(?=[ \t]*[^\s;&|(){}]))/y
// braces: a `)` or a blank inside `${...}` closes nothing
function plainAssignments(text, skip = [], braces = false) {
  const n = text.length
  const out = text.split('')
  let found = false
  // past the quoted or escaped text at i, or i when there is none
  const pastQuote = (i) => {
    const c = text[i]
    if (c === '\\') return i + 2
    if (c !== "'" && c !== '"') return i
    // `$'a\'b'`; but no `\$'a\'`, and no lifted substitution (`$$$`) with a quote behind it
    const escapes = c === '"' || /(?:^|[^\\$])(?:\\\\)*\$$/.test(text.slice(Math.max(0, i - 9), i))
    let j = i + 1
    while (j < n && text[j] !== c) j += escapes && text[j] === '\\' ? 2 : 1
    return j + 1
  }
  // past the `}` that closes the `${` at i
  const pastBrace = (i) => {
    let depth = 0
    for (let j = i; j < n;) {
      const q = pastQuote(j)
      if (q !== j) { j = q; continue }
      if (text.startsWith('${', j)) { depth++; j += 2; continue }
      if (text[j] === '}' && --depth === 0) return j + 1
      j++
    }
    return n
  }
  const lineEnd = (i) => { const e = text.indexOf('\n', i); return e === -1 ? n : e }
  const comment = (i) => text[i] === '#' && /[\s;&|(]/.test(text[i - 1] ?? ' ')
  // past the `)` that closes the `(` at i
  const pastGroup = (i) => {
    let depth = 0
    for (let j = i; j < n;) {
      if (comment(j)) { j = lineEnd(j); continue }
      const q = pastQuote(j)
      if (q !== j) { j = q; continue }
      if (braces && text.startsWith('${', j)) { j = pastBrace(j); continue }
      if (text[j] === '(') depth++
      else if (text[j] === ')' && --depth === 0) return j + 1
      j++
    }
    return n
  }
  let start = true
  for (let i = 0; i < n;) {
    const body = skip.find(([a, z]) => i >= a && i < z)
    if (body) { i = body[1]; start = true; continue }
    if (comment(i)) { i = lineEnd(i); continue }
    if (text.startsWith('\\\n', i)) { i += 2; continue } // the shell drops it
    LEAD_HEAD.lastIndex = i
    const lead = start && /\S/.test(text[i]) ? LEAD_HEAD.exec(text) : null
    if (lead) {
      i += lead[0].length
      out.fill(' ', i - lead[0].length, i)
      found = true
      continue
    }
    ASSIGN_HEAD.lastIndex = i
    const m = start ? ASSIGN_HEAD.exec(text) : null
    if (m) {
      const value = i + m[0].length
      const array = text[value] === '('
      let end = array ? pastGroup(value) : value
      while (!array && end < n && !/[\s;&|<>()]/.test(text[end])) { const q = pastQuote(end); end = q !== end ? q : braces && text.startsWith('${', end) ? pastBrace(end) : end + 1 }
      end = Math.min(end, n)
      // a quoted `(` first, or an escaped quote in `$'...'`
      const noValue = array || /^\$?["'\\]+\(|\$'(?:[^'\\]|\\[^'])*\\'/.test(text.slice(value, end))
      if (noValue || m[2] !== undefined || m[3] !== '' || /^\d/.test(m[1])) {
        out.fill(' ', i, noValue ? end : value)
        const at = noValue ? i : value - m[1].length - 1
        for (const [k, c] of [...`${m[1].replace(/^\d/, '_')}=`].entries()) out[at + k] = c
        WORD_BEHIND.lastIndex = end
        found ||= WORD_BEHIND.test(text)
      }
      i = end
      continue
    }
    const q = pastQuote(i)
    start = q === i && /[\s;&|(){}!]/.test(text[i])
    i = q === i ? i + 1 : q
  }
  return found ? out.join('') : null
}

// QUOTEDSUBST1226: keeps every substitution as written in shellSegments (its markers are for its own gate's words)
const KEEP_SUBST = Object.freeze({ keepSubst: () => true })
// The `\$` and `` \` `` that liftSubstitutions blanked (inside double quotes and an unquoted heredoc body), or null
// when it blanked none. The shell hands such a text on with a live `$` or backtick in it. -> { written: the stripped
// text with the escapes written back, handed: the same with the backslash dropped, as it is handed on, at: where }.
function revealedEscapes(text, stripped) {
  if (stripped.length !== text.length || !/\\[$`]/.test(text)) return null
  const written = stripped.split('')
  const handed = stripped.split('')
  const at = []
  for (let k = 0; k + 1 < text.length; k++) {
    if (text[k] !== '\\') continue
    if ((text[k + 1] === '$' || text[k + 1] === '`') && stripped[k] === ' ' && stripped[k + 1] === ' ') {
      written[k] = '\\'; written[k + 1] = text[k + 1]; handed[k + 1] = text[k + 1]; at.push(k)
    }
    k++
  }
  return at.length ? { written: written.join(''), handed: handed.join(''), at } : null
}
// QUOTEDSUBST1226: a `$'...'` word (ANSI-C quoting) and bash's `$"..."` are rewritten by the shell before anything
// runs, and shellWords knows neither: it left the `$` on the word, so `bash -c $'npm install x'` was read as a command
// named `$npm` (measured 2026-12-26). The text is therefore read again as bash and as zsh hand it on, each span decoded
// (\n, \t, \xHH, \NNN, \uHHHH, \cX ...) and written as a plain quoted word. The reader is the install-file gate's
// (ansiCReadings, DBGATEANSIC1212: measured against bash 3.2 and zsh 5.9; it follows quotes, comments, substitutions
// and heredoc bodies). A span it cannot resolve (a `\$'`, a backslash-newline between the `$` and the quote, a quoting
// that does not close) is noted, and denies a command that nothing else denies (the other reason, when there is one,
// says more): a later shell may still read the span, and it can spell any name.
const UNREADABLE_QUOTE_MSG = "the command holds a $'...' or $\"...\" word this gate cannot resolve (a backslash before the `$`, or a quote that does not close). Write that word in plain quotes."
function ansiQuoteReadings(text, notes) {
  const r = ansiCReadings(text)
  if (r === 'undecidable') notes.unreadableQuote = true
  return Array.isArray(r) ? r : []
}

// Every text the command carries, each as its segments: [{ seg, own, sep }] per text.
// cmdVars (the by-value pass, Samu 48254 follow-up): a whole-word `$S` command word whose value the command sets is
// read as that command here too, so `S=bash; $S -c '<text>'` has its text judged like `bash -c '<text>'`.
// Each segment carries zsh: whether zsh reads its text (the command itself, and what it hands on unless the
// command is another shell), since only zsh reads glob qualifiers (F13).
// data (SEARCHARGDATA1226): { command, words } of an own memory-search call; its quoted words are no text.
// notes (QUOTEDSUBST1226): unreadableQuote is set on it when a text holds a $'...' or $"..." that cannot be resolved.
function textsOf(command, cmdVars = null, data = null, notes = {}) {
  const queue = [{ text: String(command ?? ''), depth: 0, zsh: true }]
  const seen = new Set()
  const out = []
  out.funcs = new Set()
  while (queue.length) {
    const { text, depth, arith, zsh } = queue.shift()
    // an arithmetic text is judged apart: the same text in backticks is a command; a zsh text apart from another
    // shell's
    const key = (arith ? '$((' : '') + (zsh ? 'z:' : 'o:') + text
    if (seen.has(key)) continue
    seen.add(key)
    if (seen.size > MAX_TEXTS || depth > MAX_DEPTH) throw new BudgetExceeded()
    if (depth > 0 && !arith) for (const r of heredocReadings(text)) queue.push({ text: r, depth, zsh })
    // QUOTEDSUBST1226: the same text with its $'...' words written as the plain words the shell makes of them
    if (!arith) for (const r of ansiQuoteReadings(text, notes)) queue.push({ text: r, depth, zsh })
    const lift = liftSubstitutions(text)
    lift.inners.forEach((inner, k) => queue.push({ text: inner, depth: depth + 1, zsh, arith: text.startsWith('$((', lift.innerAts[k]) }))
    // `$((n+45))` lifts as `(n+45)`: arithmetic runs nothing, only the substitutions inside it are judged. Text
    // with two words side by side (`$((cd x && make))`) is no valid arithmetic, and bash runs it as a command.
    if (arith && /^\([^;\n]*\)$/.test(text) && !/[A-Za-z_][\w.]*\s+[A-Za-z_./~-]/.test(lift.stripped.slice(1, -1))) continue
    const hereAt = lift.bodies ?? []
    for (const braces of lift.stripped.includes('${') ? [false, true] : [false]) {
      const plain = plainAssignments(lift.stripped, hereAt, braces)
      if (plain !== null) queue.push({ text: plain, depth: depth + 1, zsh })
    }
    const read = caseBranches(zsh ? markGroupBars(lift.stripped) : lift.stripped, hereAt)
    const quoted = shellSegments(read)
    const segs = (quoted
      ? quoted.map((s) => ({ own: s.own, bodies: s.bodies, sep: s.sep }))
      : splitSegments(read).filter(Boolean).map((own) => ({ own, bodies: [], sep: '?' }))).flatMap(cutArrayLiterals)
    // a function found inside a here-document body (`name() {` in a script fed to python or cat) is no zsh text: zsh
    // reads that body only when it is fed to zsh, and then it is judged as a text of its own. Samu F13b: the bodies
    // are where liftSubstitutions found them (the stripped text keeps the offsets), and a `name() {` inside quotes
    // outside a body (`echo 'fn main() {'`, `grep "f(x) {"`) is no definition at all.
    const inHere = (at) => hereAt.some(([a, z]) => at >= a && at < z)
    const outside = hereAt.reduce((t, [a, z]) => t.slice(0, a) + ' '.repeat(z - a) + t.slice(z), lift.stripped)
    const defs = functionDefs(lift.stripped).filter((d) => inHere(d.start) || !insideQuote(outside, d.start))
    for (const d of defs) {
      queue.push({ text: lift.stripped.slice(d.bodyStart, d.bodyEnd), depth: depth + 1, zsh: zsh && !inHere(d.bodyStart) })
    }
    const partsOf = (list) => {
      const parts = list.map((s) => ({ ...segmentParts(s.own), bodies: s.bodies, sep: s.sep, zsh }))
      for (const p of cmdVars ? parts : []) {
        const m = /^\$\{?([A-Za-z_]\w*)\}?$/.exec(p.words[p.ci] ?? '')
        if (m && typeof cmdVars[m[1]] === 'string') p.cmd = lc(basename(cmdVars[m[1]]))
      }
      return parts
    }
    // The texts a text's segments hand on: a shell's heredoc bodies, and the quoted words of a command that runs text.
    const handOn = (parsed) => {
      const pipedShell = parsed.some((p) => SHELLS.has(p.cmd) && !p.args.some((a) => !a.startsWith('-')))
      const pipedZsh = parsed.some((p) => /^zsh5?$/.test(p.cmd) && !p.args.some((a) => !a.startsWith('-')))
      for (const p of parsed) {
        // a body p hands on is read by zsh when p is zsh, or p runs in zsh and is no other shell
        const shellOf = [p.cmd, lc(basename(p.words[0] ?? ''))].find((c) => SHELLS.has(c))
        const hands = shellOf === undefined ? zsh : /^zsh5?$/.test(shellOf)
        // a quoted word is shell text zsh reads when p is zsh, a zsh reads it from the pipe, or p is a text runner:
        // eval or trap in a zsh text, another (su, tmux, xargs, ...) through a shell that may be zsh. A plain program
        // behind a wrapper (`timeout 110 q.sh "select max(x)"`) takes it as an argument.
        const wordsZsh = shellOf !== undefined ? hands
          : pipedZsh || (SHELL_TEXT_CMDS.has(p.cmd) && (['eval', 'trap', 'emulate'].includes(p.cmd) ? zsh : true))
        if (SHELLS.has(p.cmd) || p.cmd === 'eval' || p.cmd === 'source' || p.cmd === '.') for (const b of p.bodies) queue.push({ text: b, depth: depth + 1, zsh: hands })
        // a shell behind a wrapper that find starts (`find -exec xargs sh -c '<text>'`); xargs itself takes no text
        for (const q of p.cmd === 'find' ? innerCommands(p) : []) {
          if (q.cmd === 'xargs' || !SHELL_TEXT_CMDS.has(q.cmd)) continue
          for (const w of q.args) if (/\s/.test(w) && w !== XARGS_INPUT) queue.push({ text: w, depth: depth + 1, zsh: true })
        }
        if (pipedShell || SHELL_TEXT_CMDS.has(p.cmd) || SHELL_TEXT_CMDS.has(lc(basename(p.words[0] ?? '')))) {
          // Samu H8b (#3694, 5th round): the text of `env -S '<text>'` is env's own words, so it is read after an `env`
          // (its assignments, `a.b=1` included, then the command); an attached `-S<text>` / `--split-string=<text>` too
          const underEnv = p.words.slice(0, p.ci + 1).some((w) => lc(basename(w)) === 'env')
          // only in the command as it was written, where it is the one segment, and only the words read from it
          const dataCall = data !== null && depth === 0 && text === data.command && parsed.length === 1 && p.cmd === 'bash'
          for (const w of p.words) {
            if (!/\s/.test(w)) continue
            if (dataCall && data.words.has(w)) continue
            queue.push({ text: underEnv ? `env ${w.replace(/^(?:-S|--split-string=)/, '')}` : w, depth: depth + 1, zsh: wordsZsh })
          }
        }
      }
    }
    const parsed = partsOf(segs)
    handOn(parsed)
    // QUOTEDSUBST1226: what a word hands on is the word as the shell passes it, and the reading above loses two parts
    // of it. shellSegments writes a flat `$(cmd)` as an opaque marker wherever it stands, also inside single quotes
    // and a quoted heredoc body, where this shell runs nothing and the next one runs it (`sh -c 'echo $(cmd)'`:
    // measured 2026-12-26, the inner command was never judged). And liftSubstitutions blanks an escaped `\$` or
    // `` \` `` inside double quotes, which the shell hands on as a live `$` (`sh -c "echo \$(cmd)"`). So the segments
    // are read twice more, with the substitutions kept and with the escapes back, and only for what they hand on:
    // these readings add texts to judge and take none away, and the segments judged as this text's own stay as before.
    const escaped = revealedEscapes(text, lift.stripped)
    for (const kept of [read.includes('$(') || read.includes('`') ? read : null, escaped === null ? null : caseBranches(zsh ? markGroupBars(escaped.written) : escaped.written, hereAt)]) {
      if (kept === null) continue
      const again = shellSegments(kept, KEEP_SUBST)
      handOn(partsOf((again
        ? again.map((s) => ({ own: s.own, bodies: s.bodies, sep: s.sep }))
        : splitSegments(kept).filter(Boolean).map((own) => ({ own, bodies: [], sep: '?' }))).flatMap(cutArrayLiterals)))
    }
    // an unquoted heredoc body with such an escape, next to a segment that feeds a body to a shell: the body as handed on
    if (escaped !== null && parsed.some((p) => p.bodies.length && (SHELLS.has(p.cmd) || p.cmd === 'eval' || p.cmd === 'source' || p.cmd === '.'))) {
      for (const [a, z] of hereAt) {
        if (escaped.at.some((k) => k >= a && k < z)) queue.push({ text: escaped.handed.slice(a, z), depth: depth + 1, zsh })
      }
    }
    for (const d of defs) if (d.name) out.funcs.add(d.name)
    out.push(parsed)
  }
  return out
}

// The literal values this command assigns (`S=/x/y` or `export S=/x/y` as a segment of its own). A name assigned a
// non-literal, or two different values, is unknown.
// F25 (Samu 49728): a value the gate cannot read is one more of the name's values, so the known ones stay (`a=$(x);
// a=D/dl` reaches D/dl). Returns { vars, reach }: vars without a name that had an unknown value (where an unknown
// value is the strict answer: a cd, a recorded destination), reach with its known values (where a value is the strict
// answer: does a word reach a ledger path).
// Samu 49796 b: words before an assignment or a loop that open a body or hand the command on; it binds as it does alone
const LEAD_WORDS = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '{', '!', 'builtin', 'command'])
// The shell itself keeps these two on the directories it goes to, so a value the command gives one of them is only one more
// (GATEOLDGAPS1222): it may be set in a subshell or in a branch that does not run.
const CWD_NAMES = new Set(['PWD', 'OLDPWD'])
function varsOf(texts, home, unset) {
  const vars = {}
  const bad = new Set()
  const valuesOf = (name) => (name in vars ? [vars[name]].flat() : CWD_NAMES.has(name) ? unset(name) : [])
  // a value taken from a name that has no single known one has none either
  const solid = (w) => ([...String(w).matchAll(new RegExp(VAR_RX.source, 'g'))].some((m) => bad.has(m[1])) ? null : expandWord(w, home, vars))
  // a list's values: [the ones it may have, whether each is known]
  const listOf = (ws) => {
    const known = ws.map(solid)
    return [known.flatMap((v, i) => v ?? reachWord(ws[i], home, vars, unset) ?? []), !known.includes(null)]
  }
  // F19 r3 (Samu 49641): a name given values more than once (`a=1; a=D`, `a=(); a+=(D)`, `a=(x); a=(D)`, `a[1]=D`)
  // stands for any of them, as a loop variable's values do; it was unknown, and an unknown part reached no path. A name
  // only plain assignments gave several values to keeps its subscript literal (`.scalar`).
  const arrays = new Set()
  const unite = (name, vals, scalar) => {
    if (!scalar) arrays.add(name)
    const all = [...new Set([...valuesOf(name), ...vals])]
    vars[name] = !arrays.has(name) && all.length === 1 ? all[0] : Object.assign(all, { scalar: !arrays.has(name) })
  }
  for (const parsed of texts) {
    for (const { words: all } of parsed) {
      const p = { words: all.slice(all.findIndex((w) => !LEAD_WORDS.has(w))) }
      if (p.words[0] === 'for' && p.words[2] === 'in' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(p.words[1] ?? '')) {
        const [known, all] = listOf(p.words.slice(3))
        if (!all) bad.add(p.words[1])
        // a name given values before the loop keeps them too (F25)
        if (valuesOf(p.words[1]).length) unite(p.words[1], known, false)
        else if (known.length) vars[p.words[1]] = Object.assign(known, { loop: true })
        continue
      }
      // F19 (Samu 49502): an array assignment binds its elements, so `$a/x`, `$a[2]/x` reach the path an element is
      // part of; `$a` is read as any one of them (zsh's is all of them, bash's the first). Declaration words before it
      // (`local`, `typeset -a`) are passed over; `+=` adds to the values.
      const ak = p.words.findIndex((w) => ARRAY_ASSIGN.test(w))
      if (ak !== -1 && p.words.slice(0, ak).every((w) => /^(?:export|local|typeset|declare|readonly|-[A-Za-z]+)$/.test(w))) {
        const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(p.words[ak])[0]
        const [els, all] = listOf(p.words.slice(ak).map(arrayElementOf).filter((x) => x !== ''))
        if (!all) bad.add(name)
        unite(name, els, false)
        continue
      }
      // F19 r3 (Samu 49641): zsh's `set -A a x y` binds an array as `a=(x y)` does
      if (p.words[0] === 'set' && p.words[1] === '-A' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(p.words[2] ?? '')) {
        const [els, all] = listOf(p.words.slice(3))
        if (!all) bad.add(p.words[2])
        unite(p.words[2], els, false)
        continue
      }
      // F25: a declaration (`typeset a=1`, `local -x a=1 b`) assigns as a plain assignment does; a bare name in it
      // gives no value
      let d = /^(?:export|local|typeset|declare|readonly)$/.test(p.words[0] ?? '') ? 1 : 0
      while (d && /^(?:--|[-+][A-Za-z]+)$/.test(p.words[d] ?? '')) d++
      const ws = p.words.slice(d)
      if (!ws.length || !ws.every((w) => /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/.test(w) || (d && /^[A-Za-z_][A-Za-z0-9_]*$/.test(w)))) continue
      for (const w of ws) {
        const eq = w.indexOf('=')
        if (eq === -1) continue
        const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(w)[0]
        // `a=` is a known value, the empty one (a substitution leaves its `$` signs in the word)
        const known = eq === w.length - 1 ? [''] : solid(w.slice(eq + 1))
        // an element assignment (`a[1]=x`) adds a value to the array; `+=` appends to each value, and on an array or an
        // element (`a+=x` on `a=(...)`, `a[1]+=x`) the appended word is also a value of its own (zsh adds an element,
        // bash appends to the first; a new element is the word alone) (F25)
        const element = w[name.length] === '['
        const plus = w[eq - 1] === '+'
        // several values (`c=$b`) or a trimmed one (`c=${b%/}`) are no single known one, and each is one the name may have
        if (known === null || known.length !== 1) bad.add(name)
        const v = known ?? reachWord(w.slice(eq + 1), home, vars, unset)
        if (v === null) continue
        const had = valuesOf(name).length ? valuesOf(name) : ['']
        const own = element || arrays.has(name)
        if (plus && had.length > 1 && had.length * (v.length + 1) > MAX_VALUES) throw new TooManyValues()
        unite(name, plus ? [...had.flatMap((x) => v.map((y) => x + y)), ...(own ? v : [])] : v, !element)
      }
    }
  }
  const reach = { ...vars, [UNSET]: unset }
  for (const n of bad) delete vars[n]
  return { vars, reach }
}

// The cwds this command may run in: the hook's cwd, then every cd / pushd / -C target against every cwd so far.
// reach (F25): a target unknown by vars is unknown, and the cwds its known values give are added as well
function cwdsOf(texts, cwd, home, vars, reach = vars) {
  const cwds = [cwd]
  let unknown = false
  for (const parsed of texts) {
    for (const p of parsed) {
      let target
      if (p.cmd === 'cd' || p.cmd === 'pushd') target = p.args.find((a) => !a.startsWith('-')) ?? home
      else if (p.cmd === 'git' && gitSub(p.args).chdir !== null) target = gitSub(p.args).chdir
      else continue
      const c = candidates(target, cwds, home, vars, null, p.globOf?.get(target))
      if (c === null) {
        unknown = true
        for (const x of candidates(target, cwds, home, reach, null, p.globOf?.get(target)) ?? []) if (!cwds.includes(x)) cwds.push(x)
        continue
      }
      for (const x of c) if (!cwds.includes(x)) cwds.push(x)
    }
  }
  return { cwds, unknown }
}

// Samu B4 (#3694): where an unpacking or a byte copy writes, as words ([] = it writes no file of its own, null = a
// place the gate cannot read). tar / bsdtar into -C, unzip into -d, dd of=, pax -rw, cpio -p, 7z -o, and a
// decompressor next to its input; an unpacking into the cwd (no -C / -d) cannot be recorded without taking in the
// whole directory, so it is null.
function extractDests(p) {
  const a = p.args
  const bundle = (letter) => a.some((x) => (/^-[a-zA-Z]+$/.test(x) && x.includes(letter)))
  if (['tar', 'bsdtar', 'gtar'].includes(p.cmd)) {
    const mode = a[0] && !a[0].startsWith('-') ? a[0] : ''
    if (!(mode.includes('x') || bundle('x') || a.some((x) => x === '--extract' || x === '--get'))) return []
    return [optValue(a, ['-C', '--directory']) ?? null]
  }
  if (p.cmd === 'unzip' || p.cmd === 'ditto' && a.includes('-x')) {
    if (p.cmd === 'unzip' && (bundle('l') || bundle('t') || bundle('v') || bundle('p') || bundle('Z'))) return []
    return p.cmd === 'unzip' ? [optValue(a, ['-d']) ?? null] : []
  }
  if (p.cmd === 'dd') return a.filter((x) => x.startsWith('of=')).map((x) => x.slice(3))
  if (p.cmd === 'pax') {
    if (!bundle('r')) return []
    const pos = positionals(a, new Set(['-f', '-s', '-o', '-x', '-b', '-p']))
    return bundle('w') ? [pos[pos.length - 1] ?? null] : [null]
  }
  if (p.cmd === 'cpio') {
    if (bundle('p') || a.includes('--pass-through')) { const pos = positionals(a, new Set()); return [pos[pos.length - 1] ?? null] }
    return bundle('i') || a.includes('--extract') ? [null] : []
  }
  if (['7z', '7za', '7zz', '7zr'].includes(p.cmd)) {
    if (!['x', 'e'].includes(a[0])) return []
    const o = a.find((x) => x.startsWith('-o'))
    return [o ? o.slice(2) : null]
  }
  const unpack = /^(?:gunzip|unxz|bunzip2|unzstd|uncompress|unlzma|lunzip)$/.test(p.cmd)
    || (/^(?:gzip|xz|bzip2|zstd|lzma|lzip)$/.test(p.cmd) && (bundle('d') || a.includes('--decompress')))
  if (unpack) {
    if (bundle('c') || a.includes('--stdout') || a.includes('--to-stdout')) return []
    return positionals(a, new Set(['-S', '--suffix', '-o'])).map((w) => w.replace(/\.(?:tgz)$/i, '.tar').replace(/\.(?:gz|xz|bz2|zst|lzma|lz|Z|z)$/, ''))
  }
  return []
}

// ---------------------------------------------------------------------------------------------------------------
// Readers and writers (Samu 47828, the structural proposal for N1-N3)
//
// What receives foreign content (every other segment of a command that downloads, and every segment that names a
// ledger path, is fed one through a pipe, or runs in a ledger directory) may only be a known READER, a known
// WRITER whose destination the gate records, or shell structure. Anything else may run what it reads (tcsh,
// crontab, ssh, sqlite3 `.shell`), or write it where the gate cannot record it (sort -o, sed w, awk print >,
// base64 -o, split, sponge): it is denied with "read it in a call of its own". The lists name what is safe, so a
// command missing from them is denied, not let through.

const STRUCTURAL = new Set(['', 'for', 'do', 'done', 'while', 'until', 'if', 'then', 'else', 'elif', 'fi', 'case', 'esac',
  '{', '}', '!', 'select', 'export', 'unset', 'local', 'declare', 'typeset', 'readonly', 'cd', 'pushd', 'popd', 'dirs',
  'mkdir', 'rmdir', 'rm', 'mktemp', 'touch', 'set', 'shift', 'return', 'exit', 'wait', 'break', 'continue', 'read',
  'true', 'false', ':', 'test', '[', '[[', ']]', 'sleep', 'pwd', 'echo', 'printf', 'date', 'basename', 'dirname',
  'realpath', 'readlink', 'which', 'whoami', 'hostname', 'uname', 'id', 'type', 'hash', 'umask'])
// Samu H2 (#3694, 3rd round): less, more, ag, ack and bat are no readers here: each runs a program its options, its
// environment or a config file names (LESSOPEN, --pager, .ackrc).
const READERS = new Set(['cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'jq', 'yq',
  'wc', 'cmp', 'comm', 'diff', 'colordiff', 'shasum', 'sha1sum', 'sha224sum', 'sha256sum', 'sha384sum', 'sha512sum', 'md5',
  'md5sum', 'cksum', 'b2sum', 'file', 'ls', 'stat', 'du', 'df', 'tree', 'strings', 'hexdump', 'od', 'nl', 'cut', 'tr',
  'fold', 'column', 'rev', 'tac', 'expand', 'unexpand', 'fmt', 'paste', 'iconv', 'zipinfo', 'otool', 'nm', 'lipo',
  'zcat', 'gzcat', 'bzcat', 'xzcat', 'zstdcat', 'lzcat', 'look'])
// Samu H2: the environment a reader or a writer may be given in the same command (a prefix, an export); any other
// name may name a program it runs (LESSOPEN, GIT_EXTERNAL_DIFF, GIT_PAGER, PAGER, BASH_ENV, RIPGREP_CONFIG_PATH).
const ENV_OK = /^(?:LC_[A-Z]+|LANG|LANGUAGE|TZ|NO_COLOR|FORCE_COLOR|CLICOLOR|CLICOLOR_FORCE|COLUMNS|LINES|TERM)$/
const envName = (w) => w.slice(0, w.indexOf('='))
// the index in args of the first positional (the program of awk or jq), -1 when there is none
function firstPositional(args, valueOpts) {
  for (let k = 0; k < args.length; k++) {
    const a = args[k]
    if (a === '--') return k + 1 < args.length ? k + 1 : -1
    if (a.startsWith('-') && a.length > 1) { if (valueOpts.has(a)) k++; continue }
    return k
  }
  return -1
}
const JQ_VALUE = new Set(['--arg', '--argjson', '--slurpfile', '--rawfile', '--indent', '-L', '--tab', '--jsonargs', '--args'])
const GIT_READ = new Set(['log', 'show', 'diff', 'status', 'grep', 'ls-files', 'ls-tree', 'ls-remote', 'rev-parse', 'rev-list',
  'blame', 'branch', 'tag', 'describe', 'shortlog', 'cat-file', 'remote', 'reflog', 'whatchanged', 'show-ref', 'name-rev',
  'merge-base', 'count-objects', 'config', 'fetch'])
// gh groups that do not run local code (an extension, an alias, `gh config set pager`, a codespace shell do)
const GH_READ = new Set(['pr', 'issue', 'repo', 'run', 'release', 'api', 'search', 'gist', 'workflow', 'label', 'auth',
  'browse', 'status', 'cache', 'ruleset', 'secret', 'variable', 'project', 'org', 'attestation'])
// sed that only prints, deletes or substitutes (no w, W, e, r, R command or flag): `sed -n 1,40p`, `sed 's/a/b/g'`
const SED_ADDR = String.raw`(?:\d+|\$\{[A-Za-z_]\w*\}|\$[A-Za-z_]\w*|\$+|\/(?:[^\/\\]|\\.)*\/)`
const SED_PRINT = new RegExp(String.raw`^\s*(?:${SED_ADDR}(?:\s*,\s*${SED_ADDR})?\s*!?\s*)?[pdq=]\s*$`)
const SED_SUBST = new RegExp(String.raw`^\s*(?:${SED_ADDR}(?:\s*,\s*${SED_ADDR})?\s*)?s(.)(?:(?!\1)[^\\]|\\.)*\1(?:(?!\1)[^\\]|\\.)*\1[gpiI0-9]*\s*$`)
const sedReads = (script) => script.split(/[;\n]/).every((c) => c.trim() === '' || SED_PRINT.test(c) || SED_SUBST.test(c))
const COPY_VALUE = new Set(['-t', '--target-directory', '-m', '--mode', '-o', '--owner', '-g', '--group', '-S', '--suffix',
  '--exclude', '--include', '-f', '--filter', '-T'])
const COPIERS_WRITE = new Set(['cp', 'mv', 'rsync', 'ditto', 'ln', 'install'])

// -> the archive file a `tar c` writes (null = it cannot be read), or undefined when the segment is no tar create
function tarCreateFile(p) {
  if (!['tar', 'bsdtar', 'gtar'].includes(p.cmd)) return undefined
  const a = p.args
  const at = a.findIndex((x) => (/^-?[a-zA-Z]+$/.test(x) && !x.startsWith('--') && x.includes('c') && (x.startsWith('-') || x === a[0])))
  if (at === -1 && !a.includes('--create')) return undefined
  const long = optValue(a, ['--file'])
  if (long !== null) return long
  for (let k = 0; k < a.length; k++) {
    const x = a[k]
    if (x === '-f') return a[k + 1] ?? null
    if (/^-?[a-zA-Z]+$/.test(x) && !x.startsWith('--') && x.includes('f') && (x.startsWith('-') || k === 0)) return x.endsWith('f') ? a[k + 1] ?? null : null
  }
  return null
}

/** Where a writer segment writes, as words (null = it cannot be read), or null when it is no known writer. */
export function writerDests(p) {
  const a = p.args
  if (p.cmd === 'tee') return a.filter((x) => !x.startsWith('-'))
  if (p.cmd === 'base64') { const o = optValue(a, ['-o', '--output']); return o === null ? null : [o] }
  if (p.cmd === 'dd') return a.filter((x) => x.startsWith('of='))
    .map((x) => x.slice(3))
  // `tar c` writes its archive to -f (`czf <file>`, `-czf <file>`, `-f <file>`); `-f -` is stdout ([])
  const tarCreate = tarCreateFile(p)
  if (tarCreate !== undefined) return tarCreate === '-' ? [] : [tarCreate]
  if (COPIERS_WRITE.has(p.cmd)) {
    const t = optValue(a, ['-t', '--target-directory'])
    const pos = positionals(a, COPY_VALUE)
    return [t ?? (pos.length >= 2 ? pos[pos.length - 1] : null)]
  }
  const x = extractDests(p)
  return x.length ? x : null
}

/** 'structural' | 'reader' | 'writer' | null: what a segment that receives foreign content may be. */
export function safeKind(p, funcs = new Set()) {
  const a = p.args
  const bundle = (letter) => a.some((x) => /^-[a-zA-Z]+$/.test(x) && x.includes(letter))
  if (p.path || /[$`]/.test(p.cmd)) return null
  // Samu H2 (#3694, 3rd round): an environment assignment before a command, or exported, may name a program it runs.
  // A bare assignment (no command after it) is not exported, unless `set -a` is on (then it is no structure here).
  if (!p.bare && p.env.some((w) => !ENV_OK.test(envName(w)))) return null
  if (['export', 'declare', 'typeset'].includes(p.cmd) && (p.cmd === 'export' || a.some((x) => /^-[a-zA-Z]*x/.test(x)))
    && a.some((x) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(x) ? !ENV_OK.test(envName(x)) : !x.startsWith('-') && !ENV_OK.test(x))) return null
  if (p.cmd === 'set' && a.some((x) => /^-[a-zA-Z]*a/.test(x) || x === 'allexport')) return null
  if (p.cmd === 'exec' && !a.length) return 'structural'
  if (STRUCTURAL.has(p.cmd) || funcs.has(p.cmd) || /^[A-Za-z_][\w.-]*\(\)/.test(p.cmd) || p.cmd === 'function') return 'structural'
  // `command -v x`: prints, runs nothing. Samu H1 (#3694, 3rd round): `x -v` or `x --version` is no shortcut for any
  // other command: a program that reads its stdin (vim -v, ed, a shell) runs what it reads whatever the flag.
  if (p.words[0] === 'command' && /^-[vV]$/.test(p.words[1] ?? '')) return 'structural'
  // Only the long `--version` / `--help` alone, with nothing on stdin (no pipe in, no input redirection), prints and
  // runs nothing (`gpg --version | head -1`); an environment off the short list is caught above.
  if (a.length === 1 && /^--(?:version|help)$/.test(a[0]) && !p.piped && !p.ins.length) return 'structural'
  // Samu H2: a reader option that names a program to run (a pre-processor, a pager)
  if (p.cmd === 'rg' && a.some((x) => /^--pre(?:-glob)?(?:=|$)/.test(x))) return null
  if (['tar', 'bsdtar', 'gtar'].includes(p.cmd) && a.some((x, k) => /^--(?:use-compress-program|compress-program|to-command|checkpoint-action|rsh-command|info-script|new-volume-script)(?:=|$)/.test(x)
    || (/^-[a-zA-Z]+/.test(x) && !x.startsWith('--') && /[IF]/.test(x.slice(1).replace(/[^a-zA-Z].*$/, ''))) || (k === 0 && !x.startsWith('-') && /[IF]/.test(x)))) return null
  // Samu H3: awk, sed and jq read only with a literal program; an expansion in it may carry foreign text
  const dynAt = (k) => k !== -1 && (p.dyn?.[k] ?? false)
  if (READERS.has(p.cmd) && !['jq', 'yq'].includes(p.cmd)) return 'reader'
  switch (p.cmd) {
    case 'jq': case 'yq': return dynAt(firstPositional(a, JQ_VALUE)) ? null : 'reader'
    case 'sort': return a.some((x) => x.startsWith('--output') || /^-[a-zA-Z]*o/.test(x) || /^--compress-program(?:=|$)/.test(x)) ? null : 'reader'
    case 'uniq': return positionals(a, new Set(['-f', '-s', '-w'])).length <= 1 ? 'reader' : null
    case 'base64': if (!a.some((x) => x === '-o' || x.startsWith('--output'))) return 'reader'
      break
    case 'xxd': return bundle('r') || a.includes('-revert') || positionals(a, new Set(['-c', '-g', '-l', '-s', '-o', '-n', '-C'])).length > 1 ? null : 'reader'
    case 'find': return a.some((x) => /^-(?:exec|execdir|ok|okdir|delete|fprint0?|fprintf|fls)$/.test(x)) ? null : 'reader'
    case 'sed': {
      if (a.some((x) => /^-(?:i|I|f|s)/.test(x) || /^--(?:in-place|file|separate)/.test(x) || (/^-[a-zA-Z]+$/.test(x) && /[iIf]/.test(x)))) return null
      const scripts = []; const at = []
      for (let k = 0; k < a.length; k++) if (a[k] === '-e' || a[k] === '--expression') { at.push(k + 1); scripts.push(a[++k] ?? '') }
      if (!scripts.length) { const k = firstPositional(a, new Set()); if (k !== -1) { at.push(k); scripts.push(a[k]) } }
      return scripts.length && scripts.every(sedReads) && !at.some(dynAt) ? 'reader' : null
    }
    case 'plutil': return a.some((x) => /^-(?:convert|insert|replace|remove|create|extract|o)$/.test(x)) ? null : 'reader'
    case 'codesign': return a.some((x) => /^--(?:sign|remove-signature|force)$/.test(x) || (/^-[a-zA-Z]+$/.test(x) && /[sf]/.test(x))) ? null : 'reader'
    case 'git': {
      if (a.slice(0, a.length - gitSub(a).rest.length - 1).some((x) => x === '-c' || x.startsWith('--config-env') || x.startsWith('--exec-path'))) return null
      const { sub, rest } = gitSub(a)
      // Samu H2: `git grep -O<pager>`, `git fetch|ls-remote --upload-pack=<cmd>` run a program
      if ((sub === 'grep' && rest.some((x) => /^(?:-O|--open-files-in-pager)/.test(x)))
        || rest.some((x) => /^--(?:upload-pack|receive-pack|exec)(?:=|$)/.test(x)) || (sub === 'ls-remote' && rest.some((x) => /^-u/.test(x)))) return null
      if (sub === 'config') return rest.some((x) => /^--(?:get|get-all|get-regexp|list)$|^-l$/.test(x)) ? 'reader' : null
      return GIT_READ.has(sub) && !rest.some((x) => /^--(?:ext-diff|textconv|output)(?:=|$)/.test(x)) ? 'reader' : null
    }
    case 'gh': return GH_READ.has(positionals(a, GH_VALUE)[0] ?? '') ? 'reader' : null
    case 'awk': case 'gawk': case 'nawk': case 'mawk': {
      if (a.some((x) => /^-(?:f|i|l|E)$|^--(?:file|include|load|exec|source)/.test(x) || /^-[a-zA-Z]*[fiE]$/.test(x) && x !== '-F')) return null
      const progAt = firstPositional(a, new Set(['-F', '-v', '--field-separator', '--assign']))
      if (dynAt(progAt)) return null
      const prog = progAt === -1 ? '' : a[progAt]
      return /system|getline|@include|@load|close\s*\(|fflush|\bprintf?\b[^;{}]*>/.test(prog) || /\|/.test(prog.replace(/\|\|/g, '')) ? null : 'reader'
    }
    case 'unzip': return bundle('l') || bundle('t') || bundle('v') || bundle('p') || bundle('Z') ? 'reader' : 'writer'
    case 'tar': case 'bsdtar': case 'gtar': {
      const mode = a[0] && !a[0].startsWith('-') ? a[0] : ''
      if (mode.includes('t') || bundle('t') || a.includes('--list')) return 'reader'
      break
    }
    case 'rsync': if (a.some((x) => x === '-e' || x.startsWith('--rsh'))) return null
  }
  if (/^(?:gunzip|unxz|bunzip2|unzstd|gzip|xz|bzip2|zstd)$/.test(p.cmd) && (bundle('l') || bundle('t') || a.some((x) => /^--(?:list|test)$/.test(x)))) return 'reader'
  const w = writerDests(p)
  if (w !== null) return 'writer'
  if (/^(?:gunzip|unxz|bunzip2|unzstd|gzip|xz|bzip2|zstd)$/.test(p.cmd) && (bundle('c') || bundle('l') || bundle('t') || a.some((x) => /^--(?:stdout|to-stdout|list|test)$/.test(x)))) return 'reader'
  return null
}

// Samu N6 (#3694, 2nd round): a place that is loaded or run without anyone naming its path later: a shell profile,
// a git hook or config, ssh's rc and keys, a launchd agent, the agent settings and skills, a PATH directory,
// node_modules (a later `npx` or `npm run` takes its bins), a Python site directory. Foreign content never lands
// there, recorded or not.
export function autoLoadPlace(p, home) {
  const h = (x) => join(home, x)
  const rel = p.startsWith(home + '/') ? p.slice(home.length + 1) : null
  if (rel !== null) {
    if (/^\.(?:zshrc|zshenv|zprofile|zlogin|zlogout|bashrc|bash_profile|bash_login|bash_logout|profile|kshrc|mkshrc|cshrc|tcshrc|login|logout|xprofile|xinitrc|gitconfig|npmrc|yarnrc|yarnrc\.yml|bunfig\.toml|curlrc|wgetrc|netrc|pythonrc|pythonstartup|irbrc|pryrc|psqlrc|sqliterc|lldbinit|gdbinit|vimrc|exrc|inputrc|envrc)$/.test(rel)) return h(rel)
    if (/^(?:\.ssh|\.config\/(?:fish|zsh|git|autostart|systemd|environment\.d|pip|uv|direnv|nushell|xonsh|elvish)|\.oh-my-zsh|\.zsh|Library\/LaunchAgents|\.claude|\.codex|\.local\/bin|bin|\.npm-global\/bin|\.bun\/bin|\.cargo\/bin|go\/bin|\.deno\/bin|\.pyenv\/shims)(?:\/|$)/.test(rel)) return h(rel)
  }
  if (/(?:^|\/)\.git\/(?:hooks(?:\/|$)|config$|info\/attributes$)/.test(p)) return p
  if (/(?:^|\/)(?:\.husky|\.claude|\.githooks|node_modules|site-packages|dist-packages)(?:\/|$)/.test(p)) return p
  if (/(?:^|\/)(?:\.envrc|\.mcp\.json|\.gitattributes|\.npmrc|\.yarnrc(?:\.yml)?|bunfig\.toml|pip\.conf|uv\.toml|sitecustomize\.py|usercustomize\.py|[^/]+\.pth)$/.test(p)) return p
  if (/^\/(?:private\/)?etc\/|^\/Library\/(?:LaunchAgents|LaunchDaemons|StartupItems)\/|^\/usr\/local\/bin\/|^\/opt\/homebrew\/bin\/|^\/usr\/local\/sbin\//.test(p)) return p
  for (const d of String(process.env.PATH ?? '').split(':')) if (d.startsWith('/') && d !== '/' && (p === d || p.startsWith(d.replace(/\/+$/, '') + '/'))) return p
  return null
}

// A package-manager config written in the command (`npm config set registry x && npm i -g <listed>`): the list
// precondition (Samu 47828).
// npm takes `config` by any beginning only it has, and `set` is `config set` (npm 10.9 and pnpm 10.32, their command tables)
const CONFIG_WORDS = { npm: words('config confi conf con c set'), pnpm: words('config c set') }
function writesPkgConfig(p) {
  const [cmd, args] = packageTool(p.cmd, p.args)
  const pm = ['npm', 'pnpm', 'yarn', 'bun', 'uv'].includes(cmd) || isPip(cmd)
  const verbs = CONFIG_WORDS[cmd] ?? words('config')
  if (pm && toolLines(cmd, args).flatMap((line) => readings(line, valuesOf(cmd), verbs)).some((r) => {
    const pos = positionals(r, valuesOf(cmd))
    return verbs.has(pos[0]) && (pos[0] === 'set' || !['get', 'list', 'ls', 'debug'].includes(pos[1] ?? ''))
  })) return true
  return [...p.outs, ...(writerDests(p) ?? [])].some((w) => w !== null && CONFIG_WRITE_NAME.test(basename(String(w))))
}

// Samu H7 (#3694, 4th round): a segment that may leave a package manager's registry, index, config or proxy steered
// for a later command of the same command line (a subshell and `bash -c` are segments here too): an export, declare,
// typeset, readonly or local of a steering name, a plain assignment of one (it may be exported already, or by `set -a`),
// `read` or `printf -v` into one, and `.` / `source` (an environment the gate cannot read). Only a listed name meets it.
const steeringName = (n) => NPM_STEER_ENV.test(n) || PIP_STEER_ENV.test(n) || REGISTRY_ENV.test(n + '=') || PROXY_ENV.test(n + '=')
function setsSteeringEnv(p) {
  if (p.cmd === '.' || p.cmd === 'source') return true
  if (p.bare && p.env.some((w) => steeringName(envName(w)))) return true
  if (['export', 'declare', 'typeset', 'readonly', 'local'].includes(p.cmd)) {
    // Samu H7b (5th round): a NAME the shell computes (`export $K=x`, `export $(cat f)`, a loop variable) may be a
    // steering name; a `$` on the value side (`export PATH=$PATH:/x`) is not. A backtick substitution reaches here
    // lifted, as `$`.
    return p.args.some((x) => {
      if (x.startsWith('-')) return false
      const name = x.includes('=') ? envName(x) : x
      return name.includes('$') || steeringName(name)
    })
  }
  if (p.cmd === 'read') return p.args.some((x) => !x.startsWith('-') && steeringName(x))
  if (p.cmd === 'printf') return p.args.some((x, k) => p.args[k - 1] === '-v' && steeringName(x))
  return false
}

// xargs, BSD and GNU: the short options whose value may be the next word; -e, -i and -l take one only joined to them. The
// long ones of GNU take theirs as the next word too, and any start of the name will do (`--max-a 1`); --eof, --replace and
// --max-lines only behind a `=`.
const XARGS_SHORT = /^-[^-adEIJLnPRSseil]*[adEIJLnPRSs]$/
const XARGS_INPUT = '<xargs input>'
const XARGS_LONG = ['--arg-file', '--delimiter', '--max-args', '--max-chars', '--max-procs', '--process-slot-var']
const xargsTakesNext = (w) => XARGS_SHORT.test(w) || (w.startsWith('--') && w.length > 2 && XARGS_LONG.some((o) => o.startsWith(w)))
// The command a wrapper starts: `xargs <cmd>`, `find -exec <cmd> ;`, `corepack <pm>` (Samu N4)
// and the ones that one starts in turn (`xargs corepack yarn@4 add`). A find below a find is not followed: the first one
// already looks through all the words, and the time would double with each.
function innerCommands(outer) {
  const out = []
  const todo = [{ p: outer, belowFind: false }]
  for (const { p, belowFind } of todo) {
    const below = belowFind || p.cmd === 'find'
    const as = (words) => {
      if (!words.length) return
      const ci = commandIndexEnv(words)
      if (words[ci] === undefined) return
      const q = { cmd: programName(words[ci]), args: words.slice(ci + 1), env: [...(p.env ?? []), ...words.slice(0, ci).filter((w) => ASSIGN_WORD.test(w))] }
      out.push(q)
      if (q.cmd !== 'find' || !below) todo.push({ p: q, belowFind: below })
    }
    if (p.cmd === 'xargs' || p.cmd === 'parallel') {
      let k = 0
      while (k < p.args.length && p.args[k].startsWith('-')) k += xargsTakesNext(p.args[k]) ? 2 : 1
      // xargs appends what it reads: `echo <pkg> | xargs npx -y` names the package only on stdin
      as([...p.args.slice(k), XARGS_INPUT])
    }
    if (p.cmd === 'find') {
      const isEnd = (w) => w === ';' || w === '\\;' || w === '+'
      let started = false
      let fed = false // by an xargs in between: `find -exec xargs find -exec npm i`
      for (let k = 0; k < p.args.length; k++) {
        if (isEnd(p.args[k])) started = fed = false
        else if (started && ['xargs', 'parallel'].includes(programName(p.args[k]))) fed = true
        if (!['-exec', '-execdir', '-ok', '-okdir'].includes(p.args[k])) continue
        started = true
        const end = p.args.findIndex((x, j) => j > k && isEnd(x))
        as([...p.args.slice(k + 1, end === -1 ? undefined : end), ...(fed ? [XARGS_INPUT] : [])])
      }
    }
    // `corepack yarn@4 add x` runs that version of yarn
    if (p.cmd === 'corepack' && p.args[0] && !p.args[0].startsWith('-')) as([p.args[0].replace(/@.*/s, ''), ...p.args.slice(1)])
  }
  return out
}

// A ledger repository whose own git config runs a program on a read (core.fsmonitor on `git status`, a pager, an
// external diff or textconv, a filter): an unpacked archive brings its .git/config with it (Samu 47828, note 4).
const GIT_RUNS_KEY = /^\s*(?:fsmonitor|hookspath|pager|editor|external|textconv|sshcommand|askpass|gitproxy|program|helper|clean|smudge|process|command|cmd)\s*=|^\s*\[(?:filter|alias|diff|pager)\b/mi
function ledgerGitConfigRuns(dirs, ledger) {
  for (const c of dirs) {
    if (!under(c, ledger)) continue
    for (let d = c; ; d = dirname(d)) {
      try { if (GIT_RUNS_KEY.test(readFileSync(join(d, '.git', 'config'), 'utf8'))) return join(d, '.git', 'config') } catch { /* none here */ }
      try { const h = readdirSync(join(d, '.git', 'hooks')).find((n) => !n.endsWith('.sample')); if (h) return join(d, '.git', 'hooks', h) } catch { /* none here */ }
      if (dirname(d) === d) break
    }
  }
  return null
}

// ---------------------------------------------------------------------------------------------------------------
// Decision

const deny = (reason) => ({ allow: false, reason: `${TAG}: ${reason}` })
const nameOf = (p) => p.cmd || p.words[p.ci] || p.words[0] || '?'
const NOT_READER = 'which is no known reader or writer (cat, head, grep, jq, diff, tee, cp, tar x...): it may run what it reads, schedule it, or write it where the gate cannot record it. Read the content in a call of its own (cat, head, the Read tool).'

/**
 * -> { allow: true, record: [abs paths] } or { allow: false, reason }.
 * opts: { ledger: [{path, real}], allowed: readAllowed() shape, home }
 */
export function decide(command, cwd, opts = {}) {
  listings.clear()
  // SEARCHARGDATA1226: read from the command itself here, never taken from the caller
  const words = ownSearchWords(command, cwd)
  opts = { ...opts, searchData: words?.size ? { command, words } : null }
  const judge = (text) => bothCaseReadings(() => decideReadings(text, cwd, opts), (r) => !r.allow)
  // a deny in any of these readings denies too, and what one of them records is recorded
  let seen = null
  for (const text of everyReading(command, shellReadings)) {
    const r = judge(text)
    if (!r.allow) return r
    seen = seen ? bothRecords(seen, r) : r
  }
  const own = judge(command)
  return own.allow && seen ? bothRecords(own, seen) : own
}
// The second readings this gate takes (it joins continuations itself).
const shellReadings = (c) => [oddBlankReading(c), closedFdReading(c), coprocReading(c), substitutionReading(c), ...heredocReadings(c)].filter((r) => r != null)
function decideReadings(command, cwd, opts) {
  const asWritten = decideByValue(command, cwd, opts)
  const named = typeof command === 'string' ? cwdByName(command) : command
  if (!asWritten.allow || named === command) return asWritten
  // likewise only a further denial
  const byName = decideByValue(named, cwd, opts)
  return byName.allow ? bothRecords(asWritten, byName) : byName
}
const bothRecords = (a, b) => ({ allow: true, record: [...new Set([...(a.record ?? []), ...(b.record ?? [])])] })
function decideByValue(command, cwd, opts) {
  // Samu R1 on #3710 (card GHCOMMENTMALWAREFU1220): reading a command word's value may only ADD a denial. The gate does
  // not follow order or scope (`(T=cat); $T f`, an assignment after the use, unset, declare / read / printf -v), so
  // the value it reads may not be what the shell runs: the command is judged as written and by the value, and either
  // denial denies.
  // The second pass runs only when a command word has a value to read (the cost of every other call stays one pass).
  const info = { varCmd: false }
  const asWritten = decideOnce(command, cwd, opts, false, info)
  if (!asWritten.allow || !info.varCmd) return asWritten
  const byValue = decideOnce(command, cwd, opts, true, {})
  if (!byValue.allow) return byValue
  return bothRecords(asWritten, byValue)
}

function decideOnce(command, cwd, opts, readVarCmd, info) {
  try {
    const v = judgeOnce(command, cwd, opts, readVarCmd, info)
    // QUOTEDSUBST1226: a quoting no reading resolved denies what would pass; a denial keeps its own reason
    return v.allow && info.unreadableQuote ? deny(UNREADABLE_QUOTE_MSG) : v
  } catch (e) {
    if (e instanceof BudgetExceeded) return deny('the command nests too deep to read (workspace words in a row). Run the last one in a call of its own.')
    if (!(e instanceof TooManyValues)) throw e
    return deny(`a name or a word of the command stands for more values than the gate reads (${MAX_VALUES}): loops, brace groups or \`+=\` that multiply. Write the paths out, or split the command.`)
  }
}

function judgeOnce(command, cwd, opts, readVarCmd, info) {
  // for the tests: how many passes a call took (opts.passes, an array, when given)
  if (Array.isArray(opts.passes)) opts.passes.push(readVarCmd ? 'byValue' : 'asWritten')
  if (typeof command !== 'string' || command.trim() === '') return { allow: true, record: [] }
  const home = opts.home ?? process.env.HOME ?? homedir()
  const allowed = opts.allowed ?? readAllowed()
  const ledger = opts.ledger ?? readLedger()
  const here = typeof cwd === 'string' && cwd.startsWith('/') ? cwd : process.cwd()
  let texts
  try { texts = textsOf(command, null, opts.searchData ?? null, info) } catch (e) {
    if (e instanceof BudgetExceeded) return deny('the command nests too deep to read (substitutions, heredocs, shell text). Split it into simpler calls.')
    // QUOTEDSUBST1226: no pass for "names nothing" here, since such a quoting can spell any name (`$'\x6epm'`)
    if (info.unreadableQuote) return deny(UNREADABLE_QUOTE_MSG)
    // Samu N6 (#3694): an unreadable command passes only when it names nothing this gate judges
    if (JUDGED_TOOL.test(command)) return deny('the command cannot be read (an unbalanced quote or substitution) and it names a download or package tool. Write it again in a form the shell reads.')
    return { allow: true, record: [] }
  }
  const env = opts.env ?? process.env
  // the current directory's name is every directory the command goes to, as `cwds` is (GATEOLDGAPS1222)
  let cwds = [here]
  const unset = (n) => [...new Set([...(n === 'PWD' || n === 'OLDPWD' ? cwds : [n === 'HOME' ? home : /[$`]/.test(env[n] ?? '$') ? '' : env[n]]), ''])]
  let { vars, reach } = varsOf(texts, home, unset)
  const globSubst = setsGlobSubst(texts)
  const extGlob = setsZshOption(texts, 'extendedglob')
  const starShort = setsZshOption(texts, 'globstarshort')
  const byName = {}
  if (readVarCmd) {
    // Samu R1 on #3711: a text read through a variable may set the next one (`S=bash; $S -c 'T=sh; $T -c "..."'`), so
    // the reading repeats while it finds new names, at most MAX_DEPTH times (past that: denied). It only adds: a name
    // keeps the first value it was read with, also when a later text assigns it again and varsOf drops it, so a text
    // once read as a shell's stays read (`S=bash; $S -c 'S=sh; ...'`).
    for (let round = 0; ; round++) {
      const fresh = Object.entries(vars).filter(([n, v]) => typeof v === 'string' && !(n in byName))
      if (!fresh.length) break
      if (round >= MAX_DEPTH) return deny('the command nests too deep to read (substitutions, heredocs, shell text). Split it into simpler calls.')
      for (const [n, v] of fresh) byName[n] = v
      try { texts = textsOf(command, byName, opts.searchData ?? null, info) } catch (e) {
        if (e instanceof BudgetExceeded) return deny('the command nests too deep to read (substitutions, heredocs, shell text). Split it into simpler calls.')
        return deny('the command cannot be read with its command-word variables put in. Write the command words out.')
      }
      ;({ vars, reach } = varsOf(texts, home, unset))
    }
  }
  const went = cwdsOf(texts, here, home, vars, reach)
  const { unknown } = went
  cwds = went.cwds
  // a name set from it (`d=$PWD`) is read again; a cd to such a name is one the gate cannot follow (unknown)
  if (cwds.length > 1 && command.includes('PWD')) ({ vars, reach } = varsOf(texts, home, unset))
  const segs = texts.flat()
  // Samu F1 (48247, card GHCOMMENTMALWAREFU1220): `T=npx; $T -y <pkg>`, a whole-word command word whose value one
  // plain or export assignment of this command gives, is judged as that command
  for (const p of segs) {
    const m = /^\$\{?([A-Za-z_]\w*)\}?$/.exec(p.words[p.ci] ?? '')
    if (!m || typeof vars[m[1]] !== 'string') continue
    info.varCmd = true
    if (readVarCmd) { p.cmd = programName(vars[m[1]]); p.path ||= vars[m[1]].includes('/') }
  }
  for (const p of segs) {
    // Samu J17 (card GHCOMMENTMALWAREFU1220): `E=env; $E -S'...'`, a command word this command assigned is read as its value
    const closed = envClosedText(p.words.map((w) => w.replace(/^\$\{?([A-Za-z_]\w*)\}?$/, (m, n) => (typeof vars[n] === 'string' ? vars[n] : m))))
    // Samu J1/J2 (card GHCOMMENTMALWAREFU1220): a `$` among a closed env's words takes its text from a variable or a
    // substitution, so the text cannot be known: denied whatever it names
    if (closed !== null && closed.includes('$')) return deny('`env` is used with an option the gate does not read (-S, --split-string, -P or another) or with a backslash among its words, and a `$` among its words takes the text from a variable or a substitution, so the gate cannot read what it runs. Write the command without env, or as `env NAME=value <command>`, with the words written out.')
    if (closed !== null && JUDGED_TOOL.test(closed)) return deny('`env` is used with an option the gate does not read (-S, --split-string, -P or another) or with a backslash among its words, and its words name a download or package tool. Write the command without env, or as `env NAME=value <command>`.')
  }
  // what a segment reads on stdin through a pipe (safeKind: a program fed one is never "prints only")
  segs.forEach((p, i) => { p.piped = i > 0 && ['|', '|&', '?'].includes(segs[i - 1].sep) })
  // Samu N5 (#3694, 2nd round): a git config or transport given through the environment steers every clone
  const gitSteered = /\bGIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|PARAMETERS|GLOBAL|SYSTEM)=|\bGIT_CONFIG=|\bGIT_(?:SSH|SSH_COMMAND|PROXY_COMMAND|EXEC_PATH|TEMPLATE_DIR|ALLOW_PROTOCOL)=/.test(command)
  for (const p of segs) {
    // ... and a URL rewrite saved for later calls makes a foreign source look like ours in every later clone
    if (p.cmd === 'git' && gitSub(p.args).sub === 'config' && !p.args.some((a) => /^--(?:get|get-all|get-regexp|list|unset|unset-all)$|^-l$/.test(a))
      && p.args.some((a) => /^url\..+\.(?:push)?insteadof(?:=|$)/i.test(a))) {
      return deny('`git config url.<x>.insteadOf` rewrites a GitHub URL, so a foreign source would look like one of our own owners in every later clone. URL rewrites are not set by an agent; ask the owner if one is needed.')
    }
    // `git clone 'ext::<command>'` and the other `<helper>::` transports run a program as the remote (Samu 47828)
    if (p.cmd === 'git' && helperRemote(gitSub(p.args).sub, gitSub(p.args).rest)) {
      return deny('git with a `<helper>::` remote (`ext::<command>` and the like) runs a program as the remote. Use an https or ssh URL.')
    }
    // `gh extension install <repo>` installs a program that runs on every `gh <name>`
    if (p.cmd === 'gh') {
      const [g, v, src] = positionals(p.args, GH_VALUE)
      if (['extension', 'extensions', 'ext'].includes(g) && v === 'install' && src && !isLocalSpec(src) && src !== '.') {
        const o = sourceOwner(src) ?? repoOwner(src)
        if (!(o && allowed.owners.has(lc(o)))) return deny(`\`gh extension install ${src}\` installs a program from outside our own GitHub owners; it would run on every \`gh\` call of its name. Ask the owner to add the owner to the list if it is needed.`)
      }
    }
  }
  const downloads = []
  for (const p of segs) {
    const d = foreignDownload(p.cmd, p.args.map((w) => w.replace(new RegExp(VAR_RX.source, 'g'), (m, n) => (typeof vars[n] === 'string' ? vars[n] : m))), allowed, p.env, gitSteered)
    if (d) downloads.push({ ...d, p })
  }
  // a command run with PATH set before it may be found in any of those directories (Samu N3)
  const runsHere = (p) => runs(p.cmd, p.args) || p.path || p.env.some((w) => w.startsWith('PATH='))
    || (p.cmd === 'rsync' && p.args.some((a) => a === '-e' || a.startsWith('--rsh')))
  const record = []
  const recordTargets = (targets, what) => {
    for (const t of targets) {
      const c = t === null ? null : candidates(t, cwds, home, vars)
      if (c === null || (unknown && !String(t).startsWith('/') && !String(t).startsWith('~'))) {
        return deny(`cannot tell where ${what} writes (a variable, a substitution, a cd the gate cannot follow, no -D/-O, or an unpacking without -C/-d), so it cannot record the path. Write the destination literally.`)
      }
      record.push(...c.filter((x) => !/^\/dev\//.test(x)))
    }
    return null
  }
  // (a)/(c): a foreign download and, in the same command, anything that runs or is no known reader or writer
  if (downloads.length) {
    const runner = segs.find(runsHere)
    if (runner) {
      return deny(`\`${downloads[0].what}\` fetches from a source outside our own GitHub owners, and the same command runs code (\`${nameOf(runner)}\`). Nothing fetched from a foreign source is run: a fix offered in an issue or PR comment is written again in our own code, with our own review. To read it, download it in a call of its own; the path then goes into the download ledger and can be read, not run.`)
    }
    const dl = new Set(downloads.map((d) => d.p))
    const other = segs.find((p) => !dl.has(p) && !safeKind(p, texts.funcs))
    if (other) return deny(`\`${downloads[0].what}\` fetches from a source outside our own GitHub owners, and the same command also runs \`${nameOf(other)}\`, ${NOT_READER}`)
    // Samu N2 (#3694, 2nd round): the content may reach any file the command writes (a group, a loop or an exec
    // redirection, a substitution echoed into a file, a writer in a pipe): every one of them is recorded
    for (const d of downloads) { const r = recordTargets([...d.dests, ...d.p.outs], `\`${d.what}\``); if (r) return r }
    for (const p of segs) {
      if (dl.has(p)) continue
      const r = recordTargets([...p.outs, ...(safeKind(p, texts.funcs) === 'writer' ? writerDests(p) : [])], `\`${nameOf(p)}\` (next to \`${downloads[0].what}\`)`)
      if (r) return r
    }
  }
  // The words of a segment that may be paths: its arguments after the subcommand (git's own), input redirections,
  // the command word itself when it is a path, option values (`--x=<p>`, `if=<p>`, and glued `-C<p>`: Samu N7),
  // `file://` URLs, env assignment values, and an array assignment's elements (F19).
  const pathWordsOf = (p) => {
    const args = p.cmd === 'git' ? gitSub(p.args).rest : p.args
    const values = args.map((w) => /^(?:if|--?[a-z][a-z-]*)=(.+)$/.exec(w)?.[1] ?? /^-[A-Za-z]([^=-].*)$/.exec(w)?.[1]).filter(Boolean)
    const urls = args.map((w) => /^file:\/\/(\/.*)$/i.exec(w)?.[1]).filter(Boolean)
    // Samu N3: an assignment before the command (`PATH=<dir>:$PATH`, `PYTHONPATH=<dir>`, `BASH_ENV=<file>`) loads
    // code from its paths
    const envPaths = p.env.flatMap((w) => w.slice(w.indexOf('=') + 1).split(':')).filter(Boolean)
    return [...args, ...values, ...urls, ...envPaths, ...p.ins, ...(p.path ? [p.words[p.ci]] : []), ...p.arrayEls].filter((w) => !/^-/.test(w))
  }
  const pipedIn = (i) => i > 0 && ['|', '|&', '?'].includes(segs[i - 1].sep)
  // A ledger path written out inside a longer word (`python3 -c "exec(open('<p>').read())"`, `".shell sh <p>"`)
  // Samu F7: on a disk that folds case (the path with its case swapped opens it) the text is matched without case, and
  // in NFC on both sides when the decomposed form opens it too; a disk that tells them apart keeps the exact match
  const folds = new Map()
  const foldsOf = (x) => {
    if (!folds.has(x)) {
      const swapped = x.replace(/[A-Za-z]/g, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()))
      folds.set(x, { caseless: swapped !== x && existsSync(swapped), form: x.normalize('NFD') !== x.normalize('NFC') ? existsSync(x.normalize('NFD')) && existsSync(x.normalize('NFC')) : true })
    }
    return folds.get(x)
  }
  const literalHit = (p) => ledger.find((e) => [e.path, e.real].some((x) => {
    const f = foldsOf(x)
    const nf = (t) => (f.form ? t.normalize('NFC') : t)
    const rx = new RegExp(nf(x).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?=$|[/\\s\'"`);:,])', f.caseless ? 'i' : '')
    return p.words.some((w) => rx.test(nf(w)))
  }))
  // Ledger hits per segment, and whether foreign content reaches it through a pipe (`cat <ledger file> | bash`).
  const hitsOf = segs.map((p) => {
    const hits = []
    if (!ledger.length) return hits
    for (const w of pathWordsOf(p)) {
      for (const c of candidates(w, cwds, home, reach, ledger, p.globOf?.get(w), p.zsh ? { ext: extGlob, short: starShort } : null) ?? []) { const e = under(c, ledger); if (e) hits.push({ w, e }) }
    }
    const lit = literalHit(p)
    if (lit) hits.push({ w: lit.path, e: lit })
    return hits
  })
  const tainted = []
  segs.forEach((p, i) => { tainted[i] = hitsOf[i].length ? hitsOf[i][0].e : pipedIn(i) ? tainted[i - 1] : undefined })
  const cwdHit = ledger.length ? cwds.map((c) => under(c, ledger)).find(Boolean) : undefined
  // A recorded file is also run by its bare name once PATH takes the folder it lies in, set before the command or
  // earlier in the same text. What runs may be found by a program too (`make`), so the name that runs is not asked.
  for (const w of ledger.length ? segs.flatMap(pathValuesOf) : []) {
    for (const piece of w.split(':')) {
      // the PATH that is already there is not taken by this command (read as unset it would be the current directory)
      if (/^\$(?:PATH|path|\{(?:PATH|path)\})$/.test(piece)) continue
      // an empty piece is the current directory; a variable may hold several pieces
      const dirs = (candidates(piece || '.', cwds, home, reach, ledger) ?? []).flatMap((c) => c.split(':')).filter(Boolean)
      const e = dirs.map((d) => heldIn(d, ledger)).find(Boolean)
      if (e) return deny(`the command puts a folder on PATH that holds ${e.path}, which was fetched from a foreign source (download ledger): it would run by its bare name. It may be read (cat, head, the Read tool), not run.`)
    }
  }
  const configWrite = segs.some(writesPkgConfig)
  // Samu H7 (#3694, 4th round): a steering name set earlier in the same command reaches a later install too
  const envSteered = segs.some(setsSteeringEnv)
  const corepackEnv = segs.map(setsCorepackEnv).find(Boolean)
  // Where the install of an upgrade call runs. A `..` in the cd target is out: the shell climbs from its logical directory
  const upgrade = UPGRADE_CALL.exec(command)
  const upgradeDir = upgrade && literal(upgrade[1] ?? '') ? resolve(here, upgrade[1] ?? '') : null
  for (const [i, p] of segs.entries()) {
    const isRun = runsHere(p)
    // (d) a package that is not a locked dependency, also one a wrapper starts (xargs, find -exec, corepack)
    for (const q of [p, ...innerCommands(p)]) {
      const sub = computedSubcommand(q === p ? p.words[p.ci] ?? '' : q.cmd, q.cmd, q.args)
      if (sub !== null) {
        return deny(`\`${sub.slice(0, 120)}\` stands where a package tool's command or subcommand is read, and its value is computed (a brace list, a variable, a substitution, a glob or piped input), so the gate cannot tell whether it installs a package. Write the subcommand out: \`npm run $X\`, \`pip show $X\`.`)
      }
      // the command is the segment's first word: a wrapper or an assignment before it (`env -C`, `HOME=x`) ends the exception
      const segment = upgradeDir !== null && q === p && p.ci === 0 ? { word: p.words[0], dir: upgradeDir } : null
      const ctx = { home, exists: opts.exists, configWrite, envSteered, corepackEnv, segment }
      const pkg = unlockedPackage(q.cmd, q.args, cwds, allowed, q.env, ctx)
      if (pkg !== null) {
        return deny(`\`${q.cmd} ${q.args.join(' ').slice(0, 120)}\` installs or runs the package \`${pkg}\`, which is not a locked dependency of the project and not on the owner's allowed list (store/download-allowed.json), or comes from another source than the default registry (a URL, a registry, index, proxy or config the command, its environment or a config file names). A package recommended in an issue or PR comment is exactly the trick this gate stops. If the package is needed, ask the owner to add it to the list.${ctx.why ? ` The upgrade exception does not apply: ${ctx.why}.` : ''}`)
      }
    }
    // (e) a patch from a received place
    const patching = (p.cmd === 'git' && ['apply', 'am'].includes(gitSub(p.args).sub)) || p.cmd === 'patch'
    if (patching) {
      // each word is read in its own segment's glob form (Samu #3721 review)
      const from = [...pathWordsOf(p), ...(p.cmd === 'patch' ? [optValue(p.args, ['-i', '--input'])] : [])].filter(Boolean).map((w) => [w, p])
      if (pipedIn(i)) from.push(...pathWordsOf(segs[i - 1]).map((w) => [w, segs[i - 1]]))
      for (const [w, s] of from) {
        for (const c of candidates(w, cwds, home, reach, null, s.globOf?.get(w)) ?? []) {
          const place = under(c, ledger) ? 'the download ledger' : receivedPlace(c, home)
          if (place) return deny(`\`${p.cmd === 'patch' ? 'patch' : 'git ' + gitSub(p.args).sub}\` applies \`${w}\`, which lies in ${place}. A patch received from outside (a comment, a download) is not applied: write the change in our own worktree and review it. A patch made with \`git diff\` in our own worktree, or kept in the session scratchpad, passes.`)
        }
      }
    }
    // (b) running from a ledger path (as a word, as the cwd, or fed through a pipe), and copies out of one
    if (!ledger.length) continue
    // Samu F13: a glob qualifier that runs code, in any command; one that changes the name, in a runner or fed into one.
    // Only in a text zsh reads: no other shell has qualifiers.
    // With GLOB_SUBST set anywhere in the command (Samu F13-4 R9), any word with a parameter counts as code.
    const qual = (q, words) => words.find((w) => qualifierKinds(q.globOf?.get(w) ?? w.replace(/\\/g, '\\\\')).includes('code')
      || (globSubst && w.includes('$')))
    const coded = p.zsh ? qual(p, p.words) : undefined
    if (coded) return deny(`\`${coded}\` carries a zsh glob qualifier that runs code for each match, while the download ledger holds foreign downloads. Write the paths literally, without the qualifier.`)
    const renamed = (q) => !q.zsh ? undefined : pathWordsOf(q).find((w) => qualifierKinds(q.globOf?.get(w) ?? w.replace(/\\/g, '\\\\')).includes('name'))
    const opaque = isRun ? renamed(p) ?? (pipedIn(i) ? renamed(segs[i - 1]) : undefined) : undefined
    if (opaque) return deny(`\`${nameOf(p)}\` takes \`${opaque}\`, whose zsh glob qualifier changes the name, so the gate cannot read the path, while the download ledger holds foreign downloads. Write the path literally, without the qualifier.`)
    const e = tainted[i] ?? cwdHit
    if (isRun) {
      if (e) return deny(`\`${nameOf(p)}\` would run code from ${e.path}, which was fetched from a foreign source (download ledger). It may be read (cat, head, the Read tool), not run, built, installed or sourced.`)
      if (unknown) return deny(`the command changes into a directory the gate cannot read (a variable, a substitution or a zsh glob qualifier) and then runs \`${p.cmd}\`, while the download ledger holds foreign downloads. Write the directory literally.`)
    }
    if (!e) continue
    const kind = safeKind(p, texts.funcs)
    if (!kind) return deny(`\`${nameOf(p)}\` takes ${e.path} (download ledger, fetched from a foreign source), ${NOT_READER}`)
    if (p.cmd === 'git') {
      const cfg = ledgerGitConfigRuns([...cwds, ...hitsOf[i].map((h) => resolve(here, h.w))], ledger)
      if (cfg) return deny(`\`git ${gitSub(p.args).sub}\` in ${e.path} (download ledger) would read ${cfg}, which came with the foreign content and names a program git runs (fsmonitor, a pager, a diff driver, a filter). Read the files with cat or the Read tool instead.`)
    }
    // a copy out of a ledger path is still foreign: its destination joins the ledger
    const r = recordTargets([...(kind === 'writer' ? writerDests(p) : []), ...p.outs], `\`${nameOf(p)}\` (copying or unpacking from ${e.path}, download ledger)`)
    if (r) return r
  }
  // Samu B2 (#3694): ledger content read in a command that also runs something can reach the runner through a
  // substitution, a variable or a here-string (`eval "$(cat f)"`, `x=$(cat f); bash -c "$x"`, `bash <<< "$(cat f)"`).
  // Samu H3 (3rd round): as (A), every other segment of such a command is a known reader, writer or structure, not
  // only "no known runner" (`x=$(cat f); echo "$x" | m4`, `emulate sh -c "$x"`, `awk "$x"`).
  const read = hitsOf.findIndex((h) => h.length)
  const runnerAt = segs.findIndex(runsHere)
  const unsafeAt = read === -1 ? -1 : segs.findIndex((p) => !safeKind(p, texts.funcs))
  if (read !== -1 && (runnerAt !== -1 || unsafeAt !== -1)) {
    return deny(`the command reads ${hitsOf[read][0].e.path} (download ledger, fetched from a foreign source) and also runs \`${nameOf(segs[runnerAt !== -1 ? runnerAt : unsafeAt])}\`, which is no known reader or writer: what it read can reach what runs. Read the file in a call of its own (cat, head, the Read tool); it is not run.`)
  }
  const out = [...new Set(record)]
  // Samu N6 (#3694, 2nd round): never into a place that is loaded or run without naming it
  for (const p of out) {
    const place = autoLoadPlace(p, home)
    if (place) return deny(`the command writes foreign content (a download, or a copy out of the download ledger) to ${place}, a place that is loaded or run without anyone naming it (a shell profile, a git hook or config, a launch agent, the agent settings, a PATH directory, node_modules, a Python site directory). Write it into a plain directory and read it there.`)
    // the current directory or home in the ledger would make every later command there foreign
    if (p === here || here.startsWith(p + '/') || p === home) return deny(`the command would record ${p} as foreign content: it is the current directory or one of its parents (a download or unpacking into \`.\`), and every later command there would count as running foreign code. Download into a fresh directory of its own.`)
  }
  return { allow: true, record: out }
}

export function appendLedger(paths, file = LEDGER_FILE, meta = {}) {
  const at = new Date().toISOString()
  const lines = paths.map((path) => JSON.stringify({ path, at, ...meta })).join('\n')
  if (lines) appendFileSync(file, lines + '\n', { mode: 0o600 })
}

// GATEDEADLINE1222: the decision runs in a worker thread against a deadline, as in the self-pace and db-write gates: a decision
// that throws, never answers or outlives the deadline is a DENY, said by the main thread, which stays responsive. The limit is
// inside every limit around the hook. DOWNLOAD_EXEC_GATE_DEADLINE_MS can only lower it.
const DECISION_DEADLINE_MS = Math.min(5000, Math.max(100, Number(process.env.DOWNLOAD_EXEC_GATE_DEADLINE_MS) || 5000))

function decideInWorker(command, cwd) {
  return new Promise((done, fail) => {
    const w = new Worker(new URL(import.meta.url), { workerData: { downloadExecGateWorker: true, command, cwd } })
    const timer = setTimeout(() => {
      w.terminate()
      fail(new Error(`decision exceeded ${DECISION_DEADLINE_MS} ms`))
    }, DECISION_DEADLINE_MS)
    w.once('message', (m) => {
      clearTimeout(timer)
      w.terminate()
      const v = m?.verdict
      if (v?.allow === true ? Array.isArray(v.record) : v?.allow === false) done(v)
      else fail(new Error(m?.error ?? 'malformed verdict from the decision worker'))
    })
    w.once('error', (e) => { clearTimeout(timer); fail(e) })
    w.once('exit', (code) => { clearTimeout(timer); fail(new Error(`decision worker exited ${code} without a verdict`)) })
  })
}

function failClosed(e) {
  process.stderr.write(`${TAG}: the command could not be checked (${String(e?.message ?? e).split('\n')[0].slice(0, 200)}), so it is not allowed. If it is long or goes through many folders, split it; long text goes into a file with the Write tool first.\n`)
  process.exit(2)
}

async function main() {
  process.on('uncaughtException', failClosed)
  process.on('unhandledRejection', failClosed)
  let payload
  try { payload = JSON.parse(readFileSync(0, 'utf8')) } catch { process.exit(0) }
  if (payload?.tool_name !== 'Bash') process.exit(0)
  let verdict
  try { verdict = await decideInWorker(payload?.tool_input?.command, payload?.cwd) } catch (e) { failClosed(e) }
  if (!verdict.allow) {
    process.stderr.write(verdict.reason + '\n')
    process.exit(2)
  }
  if (verdict.record.length) {
    try {
      appendLedger(verdict.record, LEDGER_FILE, { agent: process.env.MARVEEN_AGENT_NAME ?? '' })
    } catch (e) {
      process.stderr.write(`${TAG}: a foreign download cannot be recorded in ${LEDGER_FILE} (${e?.code ?? e}), so it is not allowed: without the record, the downloaded file could be run later.\n`)
      process.exit(2)
    }
  }
  process.exit(0)
}

function isEntryPoint() {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false }
}

if (!isMainThread && workerData?.downloadExecGateWorker) {
  try {
    parentPort.postMessage({ verdict: decide(workerData.command, workerData.cwd) })
  } catch (e) {
    parentPort.postMessage({ error: String(e?.message ?? e) })
  }
} else if (isMainThread && isEntryPoint()) {
  // HOOKVERDICT1202: the main branch ran. The launcher lets an exit 0 through only with this mark.
  try { (await import('./gate-verdict.mjs')).markGateEntered() } catch { /* no helper, no mark */ }
  await main()
}
