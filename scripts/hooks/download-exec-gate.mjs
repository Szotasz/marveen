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
//     assets / gists, `gh release download` and `gh run download` with -R/--repo or GH_REPO, `gh repo clone`,
//     `git clone` of a URL, and `curl` / `wget` from a GitHub code host (GITHUB_CODE_HOSTS: github.com, its api,
//     gist and codeload hosts, and raw, gist, objects and release-assets .githubusercontent.com). Foreign = a gist (its owner is
//     not visible), a non-GitHub URL, a GitHub path with `.`/`..` segments, `%` or `\`, or a GitHub owner not on the
//     own-owner list. A foreign download and anything that RUNS in the same command: DENIED. RUNS = a shell, an
//     interpreter, a builder or package tool, eval, expect, `awk -f`, a command word made by a substitution or a
//     variable, a path word, or an env assignment that steers what runs (PATH=, PYTHONPATH=, BASH_ENV= and the like).
//     A substitution body that downloads, or reads a ledger path, next to anything that runs: DENIED (eval "$(...)",
//     `bash <(...)`, a here-string, `x=$(...); bash -c "$x"`). Alone, a download passes, and the file or directory it
//     writes goes into the download ledger. A destination the gate cannot read (a variable, `gh release download`
//     without -D/-O, `tar x` without -C): DENIED, write it literally.
// (b) Running from a ledger path in a later command: a running segment whose cwd, or any of whose words (globs and
//     braces expanded against the disk, `if=`/`--x=` values and env assignment values included), lies under a ledger
//     path: DENIED. A subshell `(cd x; make)` counts as a cd. A copy out of a ledger path (cp, mv, rsync, ditto, ln,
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
//     `npm ci`, a bare `npm install`, `pip install -r <project file>`, `pip install -e .` pass.
// (e) `git apply`, `git am`, `patch` from a ledger path, from ~/Downloads, or from /tmp (outside a session
//     scratchpad, /tmp/claude-*): DENIED. A patch made with `git diff` in our own worktree passes.
//
// FILES (both under the install's store/, on the db-write-gate protected list):
// - download-ledger.jsonl: one JSON line per recorded path, written by this gate only.
// - download-allowed.json: the owner's list, {"owners": ["MyOrg"], "npm": ["pkg"], "pip": ["pkg"]}. Missing = none.
//   The product's own GitHub owner (Szotasz) is always own.
//
// LIMITS (stated, not hidden): a text-based brake, not isolation. It does not see code a script file or an
// interpreter one-liner builds at run time (`python3 -c "exec(open(f).read())"`, `awk '{system($0)}'`, `sed e`,
// `osascript -e 'do shell script ...'`), a curl / wget download from a host other than GitHub's (the egress gates
// judge those), a `PATH` set by `export` in an earlier segment, issue or PR comment text piped to an interpreter
// (`gh api .../comments | sh`, `gh issue view --comments | sh`), a fork PR's code fetched with `git fetch`,
// `gh pr checkout` or `gh pr diff` (owner decision 2026-12-20: the rule covers that), the Read and Write tools
// copying a downloaded text into an own file, or other package managers (cargo install, go install, brew).
// Unparseable input passes when it names nothing this gate judges (gh, git, curl, wget, npm, pip...), else it is
// DENIED; a budget overrun denies.

import { appendFileSync, existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { commandIndex, functionDefs, liftSubstitutions, shellWords } from './bash-egress-parser.mjs'
import { shellSegments, splitSegments } from '../self-pace-gate.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
// The env names exist for the tests: gate-run.sh starts the gate from env -i, and a tool call cannot set its own
// hook's environment.
export const LEDGER_FILE = process.env.DOWNLOAD_EXEC_LEDGER_FILE || join(ROOT, 'store', 'download-ledger.jsonl')
export const ALLOWED_FILE = process.env.DOWNLOAD_EXEC_ALLOWED_FILE || join(ROOT, 'store', 'download-allowed.json')
export const OWN_OWNERS = Object.freeze(['szotasz'])
const TAG = 'download-exec-gate (GHCOMMENTMALWARE1220)'
const MAX_TEXTS = 200
const MAX_DEPTH = 8

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'mksh', 'fish', 'busybox'])
// Commands whose quoted arguments are shell text of their own.
const SHELL_TEXT_CMDS = new Set([...SHELLS, 'eval', 'su', 'xargs', 'watch', 'parallel', 'trap', 'script', 'tmux',
  'screen', 'sudo', 'env', 'nohup', 'setsid', 'timeout', 'exec', 'command', 'builtin', 'stdbuf', 'nice', 'time'])
const INTERPRETERS = /^(?:python[0-9.]*|pypy[0-9.]*|node|nodejs|deno|bun|ruby|perl|php|pwsh|powershell|osascript|tsx|ts-node|lua|rscript|java|swift|dotnet)$/
const BUILDERS = new Set(['make', 'gmake', 'cmake', 'just', 'rake', 'bundle', 'cargo', 'go', 'gradle', 'gradlew', 'mvn',
  'xcodebuild', 'docker', 'podman', 'open', 'source', '.', 'npx', 'bunx', 'pnpx', 'uvx', 'pipx', 'uv', 'pip', 'pip3',
  'npm', 'pnpm', 'yarn', 'git-apply', 'patch'])
const COPIERS = new Set(['cp', 'mv', 'rsync', 'ditto', 'ln', 'install', 'tee'])
const REDIR_OUT = /^(\d*|&)(>>|>\||>)(.*)$/
const REDIR_IN = /^(\d*)<(?![<(])(.*)$/

class BudgetExceeded extends Error {}

const lc = (s) => String(s ?? '').toLowerCase()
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
    let real = p
    try { real = realpathSync(p) } catch { /* keep as written */ }
    out.push({ path: p, real })
  }
  return out
}

export function readAllowed(file = ALLOWED_FILE) {
  let j = {}
  try { j = JSON.parse(readFileSync(file, 'utf8')) } catch { /* missing or broken: nothing extra */ }
  const list = (k) => (Array.isArray(j?.[k]) ? j[k].filter((x) => typeof x === 'string').map(lc) : [])
  return { owners: new Set([...OWN_OWNERS, ...list('owners')]), npm: new Set(list('npm')), pip: new Set(list('pip')) }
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
// `owner/repo` -> owner (the repo part may be a variable: the owner is what decides)
const repoOwner = (ownerRepo) => (/^([A-Za-z0-9_.-]+)\/\S+$/.exec(String(ownerRepo ?? ''))?.[1] ?? '')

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
export function foreignDownload(cmd, args, allowed, env = []) {
  const own = (o) => o !== '' && allowed.owners.has(lc(o))
  if (cmd === 'curl' || cmd === 'wget') return fetchDownload(cmd, args, own)
  if (cmd === 'git') {
    const { sub, rest } = gitSub(args)
    if (sub !== 'clone') return null
    const [src, dir] = positionals(rest, GIT_CLONE_VALUE)
    const owner = sourceOwner(src)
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
    const raw = args.some((a) => /application\/vnd\.github[^,\s]*raw/i.test(a))
    if (/^gists\b/.test(path)) return { what: `gh api ${path}`, dests: [], stdout: true }
    const m = /^repos\/([^/]+)\/[^/]+\/(contents|tarball|zipball|git\/blobs|releases\/assets|readme)\b/.exec(path)
    if ((m || (raw && /^repos\//.test(path))) && !own(m ? m[1] : path.split('/')[1])) return { what: `gh api ${path}`, dests: [], stdout: true }
  }
  return null
}

// Samu K1 (#3694): curl / wget from a GitHub code host. The Bash egress gates judge every other host; these hosts
// were granted on the vendor list before (a temporary github.com grant, 2026-12-10), and while one is listed, a
// `curl -o f` of a foreign file and a later run would pass both gates. Measured 2026-12-20: today the list holds no
// GitHub host, so the egress gates deny these curls first.
const GITHUB_CODE_HOSTS = new Set(['github.com', 'www.github.com', 'raw.githubusercontent.com', 'codeload.github.com',
  'api.github.com', 'gist.github.com', 'gist.githubusercontent.com', 'objects.githubusercontent.com',
  'release-assets.githubusercontent.com'])
function fetchDownload(cmd, args, own) {
  for (const a of args) {
    const m = /^https?:\/\/(?:[^@/]+@)?([^/:?#]+)(?::\d+)?(\/[^?#]*)?/i.exec(a)
    if (!m || !GITHUB_CODE_HOSTS.has(lc(m[1]))) continue
    const host = lc(m[1])
    const segs = String(m[2] ?? '/').split('/').filter(Boolean)
    const suspicious = segs.some((x) => x === '.' || x === '..') || /%|\\/.test(m[2] ?? '')
    // api.github.com as `gh api` reads it: only code (repo contents, raw, archives, blobs, release assets, gists) is a
    // download; /rate_limit, issues, pulls and the like are data (corpus 12-20: a rate_limit check was denied)
    const apiPath = segs.join('/')
    const raw = args.some((x) => /application\/vnd\.github[^,\s]*raw/i.test(x))
    if (host === 'api.github.com' && !suspicious && !/^gists\b/.test(apiPath) && !(raw && /^repos\//.test(apiPath))
      && !/^repos\/[^/]+\/[^/]+\/(contents|tarball|zipball|git\/blobs|releases\/assets|readme)\b/.test(apiPath)) continue
    const owner = suspicious ? '' : host === 'api.github.com' ? (segs[0] === 'repos' ? segs[1] ?? '' : '')
      : ['github.com', 'www.github.com', 'raw.githubusercontent.com', 'codeload.github.com'].includes(host) ? segs[0] ?? '' : ''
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
  if (cmd === 'git') { const { sub } = gitSub(args); return sub === 'apply' || sub === 'am' }
  if (cmd === 'chmod') return args.some((a) => /^(?:[ugoa]*\+[rwX]*x|[0-7]*[1357][0-7]{0,2})$/.test(a) && !a.startsWith('-'))
  if (cmd === 'xargs' || cmd === 'parallel' || cmd === 'watch') return true
  if (cmd === 'find') return args.some((a) => ['-exec', '-execdir', '-ok', '-okdir'].includes(a))
  return false
}

// ---------------------------------------------------------------------------------------------------------------
// Packages (d)

// `npm it` (install-test) and `npm link <pkg>` install too (Samu B6)
const NPM_INSTALL = { npm: new Set(['install', 'i', 'in', 'ins', 'inst', 'insta', 'instal', 'isnt', 'isnta', 'isntal', 'isntall', 'add',
  'it', 'install-test', 'link', 'ln']),
  pnpm: new Set(['add', 'install', 'i']), yarn: new Set(['add']), bun: new Set(['add', 'a', 'install', 'i']) }
const NPM_VALUE = new Set(['--prefix', '-C', '--dir', '--cwd', '--loglevel', '--registry', '--cache', '--userconfig',
  '--globalconfig', '-w', '--workspace', '--filter', '-F', '--omit', '--include', '--tag', '--scope', '--otp',
  '-p', '--package', '-c', '--call'])
const PIP_VALUE = new Set(['-r', '--requirement', '-c', '--constraint', '-e', '--editable', '-i', '--index-url',
  '--extra-index-url', '-f', '--find-links', '-t', '--target', '--prefix', '--root', '--python', '-p'])
const TOOL_VALUE = new Set(['--with', '-w', '--from', '--spec', '--with-editable', '--python', '-p', '--index',
  '--index-url', '--extra-index-url', '-i', '--default-index', '--find-links', '-f', '--directory', '--project'])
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
const NPM_REGISTRY = (a) => a === '--registry' || a.startsWith('--registry=') || /^--@[^:]+:registry(=|$)/.test(a)
const PIP_INDEX = new Set(['-i', '--index-url', '--extra-index-url', '-f', '--find-links', '--trusted-host', '--index'])
const pipIndexArg = (a) => PIP_INDEX.has(a) || [...PIP_INDEX].some((o) => o.startsWith('--') && a.startsWith(o + '=')) || /^-[if]\S/.test(a)
const REGISTRY_ENV = /^(?:npm_config_(?:@[^=]*:)?registry|NPM_CONFIG_REGISTRY|YARN_REGISTRY|YARN_NPM_REGISTRY_SERVER|BUN_CONFIG_REGISTRY|PIP_(?:EXTRA_)?INDEX_URL|PIP_FIND_LINKS|UV_(?:EXTRA_)?INDEX_URL|UV_INDEX|UV_DEFAULT_INDEX|UV_FIND_LINKS)=/i
// `npm init x` / `npm create x` / `yarn create x` run the package create-x (an `@scope` alone is @scope/create).
const createPkg = (s) => (s.startsWith('@') ? (s.includes('/') ? s.replace(/\/(?=[^/]*$)/, '/create-') : `${s}/create`) : `create-${s}`)

// -> the package spec (d) denies, or null.
export function unlockedPackage(cmd, args, cwds, allowed, env = []) {
  const npmOk = (s) => isLocalSpec(s) || (allowed.npm.has(pkgName(s)) && plainNpmSpec(s))
  const pipOk = (s) => isLocalSpec(s) || (allowed.pip.has(pkgName(s)) && plainPipSpec(s))
  const isNpmish = ['npx', 'bunx', 'pnpx', 'npm', 'pnpm', 'yarn', 'bun'].includes(cmd)
  // `python3 -mpip` is `python3 -m pip` (Samu B6)
  if (/^python[0-9.]*$/.test(cmd)) args = args.flatMap((a) => (/^-m[a-z]/.test(a) ? ['-m', a.slice(2)] : [a]))
  if (/^python[0-9.]*$/.test(cmd) && args[args.indexOf('-m') + 1] === 'pipx' && args.includes('-m')) return unlockedPackage('pipx', args.slice(args.indexOf('-m') + 2), cwds, allowed, env)
  // npx / bunx / pnpx / bun x / npm exec|x / pnpm dlx / yarn dlx
  let execArgs = null
  const npmSub = args.find((a, k) => !a.startsWith('-') && !NPM_VALUE.has(args[k - 1]))
  if (cmd === 'npx' || cmd === 'bunx' || cmd === 'pnpx') execArgs = args
  else if (cmd === 'npm' && ['exec', 'x'].includes(npmSub)) execArgs = args.slice(args.indexOf(npmSub) + 1)
  else if ((cmd === 'pnpm' || cmd === 'yarn') && args[0] === 'dlx') execArgs = args.slice(1)
  else if (cmd === 'bun' && args[0] === 'x') execArgs = args.slice(1)
  // a registry or index other than the default one, in the command or its environment: the spec is from elsewhere
  const exec = execArgs !== null
  const installing = exec || (NPM_INSTALL[cmd] && NPM_INSTALL[cmd].has(positionals(cmd === 'yarn' && args[0] === 'global' ? args.slice(1) : args, NPM_VALUE)[0]))
  if (isNpmish && installing && (args.some(NPM_REGISTRY) || env.some((w) => REGISTRY_ENV.test(w)))) return args.find(NPM_REGISTRY) ?? env.find((w) => REGISTRY_ENV.test(w))
  if (cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn' || cmd === 'bun') {
    const pos = positionals(args, NPM_VALUE)
    if (['init', 'create', 'innit'].includes(pos[0]) && pos[1] !== undefined) {
      const p = createPkg(pos[1])
      return npmOk(p) ? null : p
    }
  }
  if (execArgs) {
    // npx's own options stand before the command; everything after it belongs to the command (`npx tsc -p x.json`)
    const at = execArgs.findIndex((a, k) => !a.startsWith('-') && !NPM_VALUE.has(execArgs[k - 1]))
    const own = at === -1 ? execArgs : execArgs.slice(0, at)
    if (own.includes('--no-install') || own.includes('--no')) return null
    const pkgs = []
    for (let k = 0; k < own.length; k++) {
      if (['-p', '--package'].includes(own[k])) pkgs.push(own[++k] ?? '')
      else if (own[k].startsWith('--package=')) pkgs.push(own[k].slice(10))
    }
    // `npm exec -c "<cmd> ..."` runs <cmd>: a package unless it is a local bin (Samu B6)
    const call = optValue(own, ['-c', '--call'])
    const first = at === -1 ? (call ? call.trim().split(/\s+/)[0] : undefined) : execArgs[at]
    if (!pkgs.length && first !== undefined) {
      if (cmd !== 'pnpm' && cmd !== 'yarn' && !first.includes('@', 1) && localBin(basename(first), cwds)) return null
      pkgs.push(first)
    }
    return pkgs.find((p) => !npmOk(p)) ?? null
  }
  if (NPM_INSTALL[cmd]) {
    let rest = args
    if (cmd === 'yarn' && args[0] === 'global') rest = args.slice(1)
    const pos = positionals(rest, NPM_VALUE)
    if (!NPM_INSTALL[cmd].has(pos[0])) return null
    return pos.slice(1).find((p) => !npmOk(p)) ?? null
  }
  // pip, python -m pip, uv pip, pipx, uvx, uv tool
  let pipArgs = null
  if (isPip(cmd)) pipArgs = args
  else if (INTERPRETERS.test(cmd) && cmd.startsWith('python')) {
    const m = args.indexOf('-m')
    if (m !== -1 && isPip(args[m + 1] ?? '')) pipArgs = args.slice(m + 2)
  } else if (cmd === 'uv' && args[0] === 'pip') pipArgs = args.slice(1)
  if (pipArgs) {
    const pos = positionals(pipArgs, PIP_VALUE)
    if (pos[0] !== 'install') return null
    // Samu B6/B7: a requirements or constraints file from a URL, an editable install from a VCS or URL, and any
    // index or find-links other than the default one (in the command or its environment) install from elsewhere
    for (let k = 0; k < pipArgs.length; k++) {
      const a = pipArgs[k]
      const m = /^(-r|--requirement|-c|--constraint|-e|--editable)(?:=(.*))?$/.exec(a) ?? /^(-[rce])(.+)$/.exec(a)
      if (m) {
        const v = String(m[2] ?? pipArgs[k + 1] ?? '')
        if (m[2] === undefined) k++
        const editable = m[1] === '-e' || m[1] === '--editable'
        if (/:\/\/|^git\+|^[a-z]+\+/i.test(v) || (editable && !isLocalSpec(v) && !/^[^:@]*$/.test(v))) return v
        continue
      }
      if (pipIndexArg(a)) return a
    }
    if (env.some((w) => REGISTRY_ENV.test(w))) return env.find((w) => REGISTRY_ENV.test(w))
    return pos.slice(1).find((p) => !pipOk(p)) ?? null
  }
  // `uv add <pkg>` adds a new dependency; `uv run --with <pkg>` installs one for the run (Samu B6)
  if (cmd === 'uv' && (args[0] === 'add' || args[0] === 'run')) {
    const pkgs = []
    for (let k = 1; k < args.length; k++) {
      const m = /^(--with|-w|--with-editable|--with-requirements)(?:=(.*))?$/.exec(args[k])
      if (m) { pkgs.push(...String(m[2] ?? args[++k] ?? '').split(',')); continue }
      if (args[0] === 'add' && !args[k].startsWith('-') && !TOOL_VALUE.has(args[k - 1])) pkgs.push(args[k])
      if (args[0] === 'run' && !args[k].startsWith('-') && !TOOL_VALUE.has(args[k - 1])) break
    }
    if (pkgs.length && (args.some(pipIndexArg) || env.some((w) => REGISTRY_ENV.test(w)))) return args.find(pipIndexArg) ?? env.find((w) => REGISTRY_ENV.test(w))
    return pkgs.find((p) => !pipOk(p)) ?? null
  }
  let toolArgs = null
  if (cmd === 'uvx') toolArgs = ['run', ...args]
  else if (cmd === 'pipx' || (cmd === 'uv' && args[0] === 'tool')) toolArgs = cmd === 'uv' ? args.slice(1) : args
  if (toolArgs && (toolArgs.some(pipIndexArg) || env.some((w) => REGISTRY_ENV.test(w)))) {
    if (['install', 'run', 'inject', 'upgrade'].includes(toolArgs[0])) return toolArgs.find(pipIndexArg) ?? env.find((w) => REGISTRY_ENV.test(w))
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

const VAR_RX = /\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/
// -> the literal values a word stands for, or null. A variable this command assigned a literal to
// (`S=/x/y; gh ... > $S/f`) or loops over (`for f in a b; do ...`) is expanded; any other expansion is unknown.
function expandWord(w, home, vars = {}) {
  if (typeof w !== 'string' || w === '' || w.includes('`')) return null
  let out = [w]
  for (let guard = 0; out.some((x) => VAR_RX.test(x)); guard++) {
    if (guard > 8 || out.length > 64) return null
    out = out.flatMap((x) => {
      const m = VAR_RX.exec(x)
      if (!m) return [x]
      const v = vars[m[1]]
      if (v === undefined) return [null]
      return (Array.isArray(v) ? v : [v]).map((val) => x.slice(0, m.index) + val + x.slice(m.index + m[0].length))
    })
    if (out.includes(null)) return null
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
// Samu N2 (#3694): `{a,b}` and a glob stand for the paths the shell finds; a glob is matched against what exists
// (bounded), and one that matches nothing stays as written, as the shell leaves it.
function braces(w) {
  const m = /\{([^{}]*,[^{}]*)\}/.exec(w)
  if (!m) return [w]
  return m[1].split(',').flatMap((x) => braces(w.slice(0, m.index) + x + w.slice(m.index + m[0].length))).slice(0, 64)
}
function globbed(abs) {
  if (!/[*?[]/.test(abs)) return [abs]
  let found = ['/']
  for (const part of abs.split('/').filter(Boolean)) {
    if (!/[*?[]/.test(part)) { found = found.map((d) => join(d, part)); continue }
    const rx = new RegExp('^' + part.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$')
    found = found.flatMap((d) => { try { return readdirSync(d).filter((n) => rx.test(n)).map((n) => join(d, n)) } catch { return [] } }).slice(0, 64)
  }
  return found.length ? found : [abs]
}
function candidates(word, cwds, home, vars = {}) {
  const ws = expandWord(word, home, vars)
  if (ws === null) return null
  return ws.flatMap(braces).flatMap((w) => (w.startsWith('/') ? [resolve(w)] : cwds.map((c) => resolve(c, w)))).flatMap(globbed)
}
function under(p, ledger) {
  let real = p
  if (existsSync(p)) { try { real = realpathSync(p) } catch { /* as is */ } }
  return ledger.find((e) => [p, real].some((x) => x === e.path || x === e.real || x.startsWith(e.path + '/') || x.startsWith(e.real + '/')))
}
function receivedPlace(p, home) {
  if (p === join(home, 'Downloads') || p.startsWith(join(home, 'Downloads') + '/')) return '~/Downloads'
  const tmp = /^\/(?:private\/)?(?:tmp|var\/folders)\//.exec(p)
  if (tmp && !/^\/(?:private\/)?tmp\/claude-\d+\//.test(p)) return 'a temp dir'
  return null
}

// ---------------------------------------------------------------------------------------------------------------
// Parsing

// A segment's words, split into argument words and redirection targets.
function segmentParts(seg) {
  let words
  try { words = shellWords(seg) } catch { words = seg.trim().split(/\s+/) }
  const plain = []; const outs = []; const ins = []
  // Samu B5 (#3694): a subshell's parentheses stay on its first and last word (`(cd dir`, `make)`); unquoted, they
  // are no part of the word
  words = words.map((w, k) => {
    let x = w
    if (k === 0) x = x.replace(/^\(+/, '')
    if (!x.includes('(')) x = x.replace(/\)+$/, '')
    return x
  }).filter((w, k) => w !== '' || words[k] === '')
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
  }
  const ci = commandIndex(plain)
  const cmd = lc(basename(plain[ci] ?? ''))
  const env = plain.slice(0, ci).filter((w) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w))
  return { words: plain, ci, cmd, args: plain.slice(ci + 1), outs, ins, env, path: (plain[ci] ?? '').includes('/') }
}

// Every text the command carries, each as its segments: [{ seg, own, sep }] per text.
function textsOf(command) {
  const queue = [{ text: String(command ?? ''), depth: 0 }]
  const seen = new Set()
  const out = []
  while (queue.length) {
    const { text, depth } = queue.shift()
    if (seen.has(text)) continue
    seen.add(text)
    if (seen.size > MAX_TEXTS || depth > MAX_DEPTH) throw new BudgetExceeded()
    const lift = liftSubstitutions(text)
    for (const inner of lift.inners) queue.push({ text: inner, depth: depth + 1 })
    for (const d of functionDefs(lift.stripped)) queue.push({ text: lift.stripped.slice(d.bodyStart, d.bodyEnd), depth: depth + 1 })
    const quoted = shellSegments(lift.stripped)
    const segs = quoted
      ? quoted.map((s) => ({ own: s.own, bodies: s.bodies, sep: s.sep }))
      : splitSegments(lift.stripped).filter(Boolean).map((own) => ({ own, bodies: [], sep: '?' }))
    const parsed = segs.map((s) => ({ ...segmentParts(s.own), bodies: s.bodies, sep: s.sep }))
    const pipedShell = parsed.some((p) => SHELLS.has(p.cmd) && !p.args.some((a) => !a.startsWith('-')))
    for (const p of parsed) {
      if (SHELLS.has(p.cmd) || p.cmd === 'eval' || p.cmd === 'source' || p.cmd === '.') for (const b of p.bodies) queue.push({ text: b, depth: depth + 1 })
      if (pipedShell || SHELL_TEXT_CMDS.has(p.cmd) || SHELL_TEXT_CMDS.has(lc(basename(p.words[0] ?? '')))) {
        for (const w of p.words) if (/\s/.test(w)) queue.push({ text: w, depth: depth + 1 })
      }
    }
    out.push(parsed)
  }
  return out
}

// The literal values this command assigns (`S=/x/y` or `export S=/x/y` as a segment of its own). A name assigned a
// non-literal, or two different values, is unknown.
function varsOf(texts, home) {
  const vars = {}
  const bad = new Set()
  for (const parsed of texts) {
    for (const p of parsed) {
      if (p.words[0] === 'for' && p.words[2] === 'in' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(p.words[1] ?? '')) {
        const vals = p.words.slice(3).map((w) => expandWord(w, home, vars))
        if (vals.includes(null) || p.words[1] in vars) bad.add(p.words[1])
        else vars[p.words[1]] = vals.flat()
        continue
      }
      const ws = p.words[0] === 'export' ? p.words.slice(1) : p.words
      if (!ws.length || !ws.every((w) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w))) continue
      for (const w of ws) {
        const eq = w.indexOf('=')
        const name = w.slice(0, eq)
        const v = expandWord(w.slice(eq + 1), home, vars)
        if (v === null || v.length !== 1 || (name in vars && vars[name] !== v[0])) bad.add(name)
        else vars[name] = v[0]
      }
    }
  }
  for (const n of bad) delete vars[n]
  return vars
}

// The cwds this command may run in: the hook's cwd, then every cd / pushd / -C target against every cwd so far.
function cwdsOf(texts, cwd, home, vars) {
  const cwds = [cwd]
  let unknown = false
  for (const parsed of texts) {
    for (const p of parsed) {
      let target
      if (p.cmd === 'cd' || p.cmd === 'pushd') target = p.args.find((a) => !a.startsWith('-')) ?? home
      else if (p.cmd === 'git' && gitSub(p.args).chdir !== null) target = gitSub(p.args).chdir
      else continue
      const c = candidates(target, cwds, home, vars)
      if (c === null) { unknown = true; continue }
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
// Decision

const deny = (reason) => ({ allow: false, reason: `${TAG}: ${reason}` })

/**
 * -> { allow: true, record: [abs paths] } or { allow: false, reason }.
 * opts: { ledger: [{path, real}], allowed: readAllowed() shape, home }
 */
export function decide(command, cwd, opts = {}) {
  if (typeof command !== 'string' || command.trim() === '') return { allow: true, record: [] }
  const home = opts.home ?? process.env.HOME ?? homedir()
  const allowed = opts.allowed ?? readAllowed()
  const ledger = opts.ledger ?? readLedger()
  const here = typeof cwd === 'string' && cwd.startsWith('/') ? cwd : process.cwd()
  let texts
  try { texts = textsOf(command) } catch (e) {
    if (e instanceof BudgetExceeded) return deny('the command nests too deep to read (substitutions, heredocs, shell text). Split it into simpler calls.')
    // Samu N6 (#3694): an unreadable command passes only when it names nothing this gate judges
    if (/\b(?:gh|git|curl|wget|npx|npm|pnpm|pnpx|yarn|bunx?|pip[0-9.]*|pipx|uvx?|python[0-9.]*)\b/.test(command)) return deny('the command cannot be read (an unbalanced quote or substitution) and it names a download or package tool. Write it again in a form the shell reads.')
    return { allow: true, record: [] }
  }
  const vars = varsOf(texts, home)
  const { cwds, unknown } = cwdsOf(texts, here, home, vars)
  const segs = texts.flat()
  const downloads = []
  for (const p of segs) {
    const d = foreignDownload(p.cmd, p.args, allowed, p.env)
    if (d) downloads.push({ ...d, p })
  }
  // (a)/(c): a foreign download and anything that runs, in one command
  // a command run with PATH set before it may be found in any of those directories (Samu N3)
  const runsHere = (p) => runs(p.cmd, p.args) || p.path || p.env.some((w) => w.startsWith('PATH='))
  const runner = segs.find(runsHere)
  if (downloads.length && runner) {
    return deny(`\`${downloads[0].what}\` fetches from a source outside our own GitHub owners, and the same command runs code (\`${runner.cmd || runner.words[runner.ci]}\`). Nothing fetched from a foreign source is run: a fix offered in an issue or PR comment is written again in our own code, with our own review. To read it, download it in a call of its own; the path then goes into the download ledger and can be read, not run.`)
  }
  const record = []
  for (const d of downloads) {
    const targets = [...d.dests, ...d.p.outs]
    if (d.stdout) {
      // piped on (`| base64 -d | grep x`, `| tee f`): reading passes (a runner in the command was denied above);
      // every file the pipeline writes holds foreign content and is recorded
      for (let k = segs.indexOf(d.p); k < segs.length - 1 && ['|', '|&', '?'].includes(segs[k].sep); k++) {
        const next = segs[k + 1]
        if (next.cmd === 'tee') targets.push(...next.args.filter((a) => !a.startsWith('-')))
        targets.push(...next.outs, ...extractDests(next))
      }
    }
    for (const t of targets) {
      const c = t === null ? null : candidates(t, cwds, home, vars)
      if (c === null || (unknown && !String(t).startsWith('/') && !String(t).startsWith('~'))) {
        return deny(`cannot tell where \`${d.what}\` writes (a variable, a substitution, a cd the gate cannot follow, or no -D/-O), so it cannot record the path. Write the destination literally.`)
      }
      record.push(...c)
    }
  }
  // The words of a segment that may be paths: its arguments after the subcommand (git's own), input redirections,
  // and the command word itself when it is a path.
  const pathWordsOf = (p) => {
    const args = p.cmd === 'git' ? gitSub(p.args).rest : p.args
    // `dd if=<file>`, `--file=<file>`: the value is a path too
    const values = args.map((w) => /^(?:if|--?[a-z][a-z-]*)=(.+)$/.exec(w)?.[1]).filter(Boolean)
    // Samu N3: an assignment before the command (`PATH=<dir>:$PATH`, `PYTHONPATH=<dir>`, `BASH_ENV=<file>`) loads
    // code from its paths
    const envPaths = p.env.flatMap((w) => w.slice(w.indexOf('=') + 1).split(':')).filter((x) => x && !x.includes('$'))
    return [...args, ...values, ...envPaths, ...p.ins, ...(p.path ? [p.words[p.ci]] : [])].filter((w) => !/^-/.test(w))
  }
  const pipedIn = (i) => i > 0 && ['|', '|&', '?'].includes(segs[i - 1].sep)
  // Ledger hits per segment, and whether foreign content reaches it through a pipe (`cat <ledger file> | bash`).
  const hitsOf = segs.map((p) => {
    const hits = []
    if (!ledger.length) return hits
    for (const w of pathWordsOf(p)) {
      for (const c of candidates(w, cwds, home, vars) ?? []) { const e = under(c, ledger); if (e) hits.push({ w, e }) }
    }
    return hits
  })
  const tainted = []
  segs.forEach((p, i) => { tainted[i] = hitsOf[i].length ? hitsOf[i][0].e : pipedIn(i) ? tainted[i - 1] : undefined })
  for (const [i, p] of segs.entries()) {
    const isRun = runsHere(p)
    // (d) a package that is not a locked dependency
    const pkg = unlockedPackage(p.cmd, p.args, cwds, allowed, p.env)
    if (pkg !== null) {
      return deny(`\`${p.cmd} ${p.args.join(' ').slice(0, 120)}\` installs or runs the package \`${pkg}\`, which is not a locked dependency of the project and not on the owner's allowed list (store/download-allowed.json). A package recommended in an issue or PR comment is exactly the trick this gate stops. If the package is needed, ask the owner to add it to the list.`)
    }
    if (!isRun && !COPIERS.has(p.cmd) && !p.outs.length && !extractDests(p).length) continue
    // (e) a patch from a received place
    const patching = (p.cmd === 'git' && ['apply', 'am'].includes(gitSub(p.args).sub)) || p.cmd === 'patch'
    if (patching) {
      const from = [...pathWordsOf(p), ...(p.cmd === 'patch' ? [optValue(p.args, ['-i', '--input'])] : [])].filter(Boolean)
      if (pipedIn(i)) from.push(...pathWordsOf(segs[i - 1]))
      for (const w of from) {
        for (const c of candidates(w, cwds, home, vars) ?? []) {
          const place = under(c, ledger) ? 'the download ledger' : receivedPlace(c, home)
          if (place) return deny(`\`${p.cmd === 'patch' ? 'patch' : 'git ' + gitSub(p.args).sub}\` applies \`${w}\`, which lies in ${place}. A patch received from outside (a comment, a download) is not applied: write the change in our own worktree and review it. A patch made with \`git diff\` in our own worktree, or kept in the session scratchpad, passes.`)
        }
      }
    }
    // (b) running from a ledger path (as a word, as the cwd, or fed through a pipe), and copies out of one
    if (!ledger.length) continue
    if (isRun) {
      const e = tainted[i] ?? cwds.map((c) => under(c, ledger)).find(Boolean)
      if (e) return deny(`\`${p.cmd || p.words[p.ci]}\` would run code from ${e.path}, which was fetched from a foreign source (download ledger). It may be read (cat, less, the Read tool), not run, built, installed or sourced.`)
      if (unknown) return deny(`the command changes into a directory the gate cannot read (a variable or substitution) and then runs \`${p.cmd}\`, while the download ledger holds foreign downloads. Write the directory literally.`)
    }
    if (tainted[i]) {
      // a copy out of a ledger path is still foreign: its destination joins the ledger
      const pw = pathWordsOf(p)
      const dests = p.cmd === 'tee' ? p.args.filter((a) => !a.startsWith('-'))
        : COPIERS.has(p.cmd) && hitsOf[i].length ? [optValue(p.args, ['-t', '--target-directory']) ?? pw[pw.length - 1]] : []
      for (const t of [...dests, ...extractDests(p), ...p.outs]) {
        const c = t === null ? null : candidates(t, cwds, home, vars)
        if (c === null) return deny(`\`${p.cmd}\` copies or unpacks from ${tainted[i].path} (download ledger) to a place the gate cannot read (a variable, or the current directory: give tar -C, unzip -d). Write the destination literally.`)
        record.push(...c)
      }
    }
  }
  // Samu B2 (#3694): ledger content read in a command that also runs something can reach the runner through a
  // substitution, a variable or a here-string (`eval "$(cat f)"`, `x=$(cat f); bash -c "$x"`, `bash <<< "$(cat f)"`)
  const read = hitsOf.findIndex((h) => h.length)
  const runnerAt = segs.findIndex(runsHere)
  if (read !== -1 && runnerAt !== -1) {
    return deny(`the command reads ${hitsOf[read][0].e.path} (download ledger, fetched from a foreign source) and also runs \`${segs[runnerAt].cmd || segs[runnerAt].words[segs[runnerAt].ci]}\`: what it read can reach what runs. Read the file in a call of its own (cat, less, the Read tool); it is not run.`)
  }
  return { allow: true, record: [...new Set(record)] }
}

export function appendLedger(paths, file = LEDGER_FILE, meta = {}) {
  const at = new Date().toISOString()
  const lines = paths.map((path) => JSON.stringify({ path, at, ...meta })).join('\n')
  if (lines) appendFileSync(file, lines + '\n', { mode: 0o600 })
}

function main() {
  let payload
  try { payload = JSON.parse(readFileSync(0, 'utf8')) } catch { process.exit(0) }
  if (payload?.tool_name !== 'Bash') process.exit(0)
  const verdict = decide(payload?.tool_input?.command, payload?.cwd)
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

if (isEntryPoint()) {
  // HOOKVERDICT1202: the main branch ran. The launcher lets an exit 0 through only with this mark.
  try { (await import('./gate-verdict.mjs')).markGateEntered() } catch { /* no helper, no mark */ }
  main()
}
