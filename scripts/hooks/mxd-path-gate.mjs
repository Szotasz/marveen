#!/usr/bin/env node
// PreToolUse gate for the SUB-AGENTS: mxd's run dir is off limits (MXDAGENTSOCKID1106).
//
// mxd (the local Matrix daemon behind the Gromzo channel) keeps its sockets and the per-agent token files in one
// run dir: /run/marveen-mxd on Linux, /Library/Application Support/Marveen/mxd-run on macOS. Every agent runs as
// the same OS user, so the OS lets every agent READ a token file there, and connect to agent.sock and dash.sock
// (writes and deletes are refused by the OS). A sub-agent has no legitimate reason to name that dir in a tool call:
// its own Gromzo plugin reaches agent.sock from its own process, and the owner's diagnosis goes through doctor,
// which calls mxdctl from a script. So this gate denies, for a sub-agent:
//   1. a path under a run dir, in a Bash word, an assignment or option value, a relative word after a `cd`, a glob
//      or brace pattern that could match one, a symlink or `..` that resolves into one, any case (APFS);
//   2. a run-dir spelling as a SUBSTRING of any word or text: a `python3 -c '...connect("<run dir>/agent.sock")'`
//      is one word after quote removal, and a heredoc body or `node -e` code is the same (Dani 71573 (a));
//   3. a recursive reader (grep -r, rg, find, tar, cp -r, ...) or the Grep tool rooted at an ANCESTOR of a run dir:
//      `grep -r . <parent>` reads the token files without naming them;
//   4. setting MXD_AGENT or MXD_AGENT_TOKEN_FILE, in any form (X=, export, env, declare/typeset -x, env -S,
//      printf -v, read, a nameref, a ${X:=} default, an environ[...] = in interpreter code);
//   5. starting a gromzo-channel entry point (dist/server.js, server.ts, e2e-probe.ts/js) with a JS runtime or an
//      interpreter, after a `cd` too;
//   6. the native file tools (Read, Write, Edit, MultiEdit, NotebookEdit, Grep, Glob) and every MCP tool on such a
//      path (every string leaf of an MCP call is read, with no key list).
//
// A TEXT BRAKE, NOT AN OS BOUNDARY. What it cannot see: a path built at run time, an encoded one, and a script
// file written earlier and run by name. The main agent is out of scope on purpose (Samu 71433, Dani 71573 (2)):
// it is the owner's session, and its plugin connects in-process.
//
// Reuse, no new tokeniser (Dani 71436): the shell texts come from bash-egress-parser.mjs (liftSubstitutions,
// shellWords, functionDefs, commandIndex), the path keys from self-pace-gate.mjs (pathKey: realpath + symlink +
// `..` on a missing tail too, in every case fold; normalizePathSegments; globMatchesName; expandBraces;
// splitSegments). Nothing in those files changes.

import { spawn } from 'node:child_process'
import { appendFileSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { commandIndex, functionDefs, liftSubstitutions, shellWords } from './bash-egress-parser.mjs'
import {
  bothCaseReadings, everyReading, expandBraces, globMatchesName, heredocReadings, nameForms, normalizePathSegments, pathKey, shellSegments, splitSegments, underKey,
} from '../self-pace-gate.mjs'

// Both platforms on every host: a Linux path named on a Mac (or the reverse) is still nothing a sub-agent needs.
export const RUN_DIRS = Object.freeze([
  '/run/marveen-mxd',
  '/var/run/marveen-mxd',
  '/Library/Application Support/Marveen/mxd-run',
])

export const MXD_ENV_NAMES = Object.freeze(['MXD_AGENT', 'MXD_AGENT_TOKEN_FILE'])

// SUPPORTKULCS1109 (Dani's review of #2788 (2), Samu 78723): the narrow support token, one FILE (the rest of its folder
// stays readable). Alone it opens nothing, but with it the machine's access check can be called in its name, and its
// per-token rate limit spent, so that the owner's real support logins get rate_limited. The same rules as for a run
// dir, with the file itself as the protected path, and one more: its FILE NAME anywhere in the call, whatever
// spelling of the folder leads to it (a `cd` to an ancestor and a relative path, a variable, a glob of the folder).
export const SUPPORT_TOKEN_NAME = 'support-access.token'
export function supportTokenPaths() {
  return [join(homedir(), '.marveen', 'support', SUPPORT_TOKEN_NAME)]
}

// CODEXHOMESGATE1213 (Dani's review of #3514, Samu 96794): the per-agent Codex homes (agent-engine.ts codexHomeFor:
// <install>/store/codex-homes/<name>), where a Codex agent's login (auth.json) lives. A Claude sub-agent has no reason
// to name them: the dashboard writes the login, the Codex agent's own process reads it, and a relay-mode Codex box
// hides the folder already. The same rules as for a run dir, read and write alike, with the folder as the protected
// path. The install root is this file's own (scripts/hooks/ -> two up).
// CODEXHOMESGATE2-1213 (Abel's second word on #3518): also every Codex home the owner set for an agent (codexConfigDir),
// wherever it is. Read on every call from the engine boundary store (agent-engine-boundary.ts, the one file the
// launcher takes it from; the agent's own agent-config.json is no owner word and the launcher ignores it there). A
// missing or unreadable file, bad JSON or a value the launcher would refuse (resolveCodexConfigDir: absolute, the
// config-dir whitelist, no `..` segment, no `~`) adds nothing. boundaryFile: tests only.
export function codexHomesPaths(boundaryFile) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
  const out = [join(root, 'store', 'codex-homes')]
  let agents = null
  try { agents = JSON.parse(readFileSync(boundaryFile ?? join(root, 'store', 'agent-engine-boundary.json'), 'utf-8'))?.agents } catch { /* adds nothing */ }
  if (!agents || typeof agents !== 'object' || Array.isArray(agents)) return out
  for (const record of Object.values(agents)) {
    const raw = record && typeof record === 'object' ? record.codexConfigDir : undefined
    if (typeof raw !== 'string' || !isAbsolute(raw)) continue
    const dir = raw.trim()
    if (!/^[A-Za-z0-9_./~-]+$/.test(dir) || dir.split('/').includes('..') || dir.includes('~')) continue
    if (!out.includes(dir)) out.push(dir)
  }
  return out
}

// CODEXGROMZOCH1213 (Dani, #3523 review 6322853427): the Gromzo bridge's spool (store/codex-gromzo/<agent>/spool),
// where the owner's text waits between mxd's recv and the signed row. A Claude sub-agent has no reason to name it: the
// dashboard writes and reads it. A net, not the boundary: a replayed entry is an owner row only with the server's HMAC.
export function codexGromzoPaths() {
  return [resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'store', 'codex-gromzo')]
}

// Caps: a command is read at most this deep and this wide; past them the narrowed raw rule decides (budgetRule).
const MAX_DEPTH = 8
const MAX_TEXTS = 400
const MAX_PATH_CHECKS = 20000
const MAX_BRACE_WORDS = 256
const MAX_LEAVES = 20000

class BudgetExceeded extends Error {}

// PATHGATESLOWFS1210: a time budget for the real-path lookups. On a slow drive (an rclone FUSE mount with a cold cache)
// one realpath can take seconds, and a few of them ran the gate into the launcher's deadline, which denies (rc=137).
// The hook entry therefore resolves real paths in a CHILD process, against one deadline well inside the launcher's
// limit, and the decision itself only reads what was resolved in time (gateDecisionAsync). Not in this process: a
// lookup stuck in a blocking system call holds a libuv pool thread, and then process.exit itself does not return
// (Dani's measurement on #3469); a child is killed (SIGKILL) at the deadline instead. Every check that needs no
// filesystem still runs, preserving concrete denial reasons. If any required real path remains unresolved, an
// otherwise allowing decision denies with resolution-incomplete: a slow lookup must not hide a protected alias.
// The count caps above (budgetRule) are unchanged.
export const RESOLVE_BUDGET_MS = 2500

// The real-path forms of a path. No resolver: pathKey, synchronously (gateDecision, the default). With one: only what it
// has resolved; a path it has not is noted and read as null. Unresolved paths prevent a final async allow.
function realKey(p, resolver) {
  if (!resolver) return pathKey(p)
  const real = resolver.done.get(p)
  if (real !== undefined) return nameForms(real)
  if (resolver.closed) resolver.unresolved.add(p)
  else resolver.pending.add(p)
  return null
}

// The resolver child, its source as written (a literal, so the code that runs is the code that is read): the paths as
// JSON on stdin, one `[path, real]` JSON line on stdout per path as soon as it is resolved. realDeepAsync is
// self-pace-gate.mjs realDeep step for step, on fs.promises: the real path, a dangling symlink followed (40 hops), a
// missing tail kept, the written path back at the root. All paths at once, each on its own pool thread.
export const RESOLVER_CHILD_SRC = `'use strict'
const { basename, dirname, join, resolve } = require('node:path')
const fs = require('node:fs').promises
async function realDeepAsync(p) {
  const tail = []
  let cur = p
  for (let hops = 0; ;) {
    try {
      const real = await fs.realpath(cur)
      return tail.length ? join(real, ...tail.reverse()) : real
    } catch {
      try {
        if (hops < 40 && (await fs.lstat(cur)).isSymbolicLink()) {
          hops++
          cur = resolve(dirname(cur), await fs.readlink(cur))
          continue
        }
      } catch { /* missing: walk up */ }
      const up = dirname(cur)
      if (up === cur) return p
      tail.push(basename(cur))
      cur = up
    }
  }
}
let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (d) => { input += d }).on('end', () => {
  for (const p of JSON.parse(input)) realDeepAsync(p).then((r) => { process.stdout.write(JSON.stringify([p, r]) + '\\n') })
})
`

const RESOLVER_THREADS = 64

// Resolve `paths` in a child until the deadline -> Map(path -> real path) of those it answered in time. The child is
// killed (SIGKILL) when every path is in or the deadline passes, whichever comes first; it stays in this process group,
// so the launcher's group kill reaches it too. A child that cannot start or dies leaves its paths unresolved. Past
// RESOLVER_THREADS stuck lookups the ones queued behind them stay unresolved too.
export function resolveInChild(paths, deadline) {
  return new Promise((done) => {
    const out = new Map()
    let finished = false
    let timer
    let child
    const finish = () => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      try { child?.kill('SIGKILL') } catch { /* gone */ }
      try { child?.stdout?.destroy(); child?.unref() } catch { /* gone */ }
      done(out)
    }
    try {
      // One pool thread per path (up to RESOLVER_THREADS): libuv's default 4 would let four stuck lookups hold back
      // every fast one queued behind them (Samu's measurement on #3469).
      const threads = String(Math.min(Math.max(paths.length, 4), RESOLVER_THREADS))
      child = spawn(process.execPath, ['-e', RESOLVER_CHILD_SRC], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, UV_THREADPOOL_SIZE: threads } })
    } catch {
      return finish()
    }
    timer = setTimeout(finish, Math.max(0, deadline - Date.now()))
    let buf = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (d) => {
      buf += d
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 1)
        try {
          const [p, r] = JSON.parse(line)
          if (typeof p === 'string' && typeof r === 'string') out.set(p, r)
        } catch { /* not a result line */ }
      }
      if (out.size >= paths.length) finish()
    })
    child.on('error', finish)
    child.stdout.on('close', finish)
    child.stdin.on('error', () => { /* the child is gone: its paths stay unresolved */ })
    child.stdin.end(JSON.stringify(paths))
  })
}

// The run dirs as compared: every nameForms() of the literal AND of its real path (realDeep follows a symlinked
// parent, so on macOS /var/run/... reads as /private/var/run/...). Computed per call so a test may pass its own.
function runDirTable(runDirs, resolver) {
  const keys = []
  const spellings = new Set()
  for (const d of runDirs) {
    const lexical = nameForms(d)
    const real = realKey(d, resolver) ?? []
    keys.push(lexical, real)
    for (const f of [...lexical, ...real]) spellings.add(f.toLowerCase())
  }
  return { keys, spellings: [...spellings], segs: [...spellings].map((s) => normalizePathSegments(s)) }
}

// Is a path key under (or equal to) a run dir? `underKey` compares form by form.
function keyUnderRun(key, table) {
  return table.keys.some((rk) => underKey(key, rk))
}
// Is a path key an ANCESTOR of (or equal to) a run dir? The root `/` is everyone's ancestor.
function keyAncestorOfRun(key, table) {
  return table.keys.some((rk) => rk.some((f, i) => {
    const a = key[i]
    if (!a) return false
    const dir = a.endsWith('/') ? a : a + '/'
    return f === a || f.startsWith(dir)
  }))
}

// ---------------------------------------------------------------- raw text rules (substring, env, entry point)

// The readings of a text the substring rule looks at: as written, with quotes and backslashes removed (so
// `"/run/marv"'een-mxd'` and `\/run\/marveen-mxd` read whole), and with `//` and `/./` squeezed. Each in every
// nameForms() fold, lower-cased.
function rawReadings(text) {
  const s = String(text ?? '')
  const unquoted = s.replace(/\$(?=['"])/g, '').replace(/['"\\]/g, '')
  const out = new Set()
  for (const v of [s, unquoted]) {
    for (const f of nameForms(v)) {
      const low = f.toLowerCase()
      out.add(low)
      out.add(low.replace(/\/(?:\.?\/)+/g, '/'))
    }
  }
  return [...out]
}
function namesRunDir(text, table) {
  return rawReadings(text).some((r) => table.spellings.some((sp) => r.includes(sp)))
}

// Setting an MXD env name inside a word or a code text: NAME= / NAME+= (not ==), "NAME"] = (python environ),
// 'NAME': (a dict or env object literal), ${NAME:=x} / ${NAME=x}, putenv/setenv/setdefault("NAME". A reference
// ($NAME, "$NAME" = x in a test) is not a set. ${NAME:-x}, ${NAME:+x}, ${NAME:?x} only read.
const ENV_SET_RX = /(?<![\w$])MXD_AGENT(?:_TOKEN_FILE)?['"\]]*\s*(?:\+?=(?!=)|:(?![-+?:/]))|(?:putenv|setenv|setdefault)\s*\(\s*['"]?MXD_AGENT(?:_TOKEN_FILE)?\b/
function setsMxdEnv(text) {
  const s = String(text ?? '')
  return ENV_SET_RX.test(s) || ENV_SET_RX.test(s.replace(/['"\\]/g, ''))
}

// A gromzo-channel entry point: a path with a `gromzo-channel` segment that ends in dist/server.js, server.ts/js
// or e2e-probe.ts/js (any version dir between, as in the plugin cache).
const ENTRY_RX = /(?:^|[\/\s'"`(\[,=])gromzo-channel\/(?:[^\/\s'"`]+\/)*?(?:dist\/server\.[cm]?js|server\.[cm]?[jt]s|e2e-probe\.[cm]?[jt]s)(?![\w.-])/i
function namesEntryPoint(text) {
  return nameForms(String(text ?? '')).some((f) => ENTRY_RX.test(f))
}

// Who may start an entry point. A JS runner takes it as a plain argument (`node dist/server.js`, `npx tsx
// e2e-probe.ts`, `xargs node`): any word naming one denies, relative words resolved through the cd chain (Dani
// 71573 (d)). An interpreter's code only when it also spawns a process: a python edit script that merely names
// plugin/gromzo-channel/server.ts as the file it patches is data (measured: the fleet's common edit pattern).
const JS_RUNNERS = new Set(['node', 'nodejs', 'bun', 'bunx', 'deno', 'tsx', 'ts-node', 'ts-node-esm', 'npx', 'pnpx',
  'pnpm', 'yarn', 'npm', 'corepack', 'xargs', 'watch', 'parallel'])
const INTERPRETERS = new Set(['python', 'python3', 'perl', 'ruby', 'php', 'osascript'])
const isJsRunner = (cmd) => JS_RUNNERS.has(cmd)
const isLauncher = (cmd) => JS_RUNNERS.has(cmd) || INTERPRETERS.has(cmd) || /^python3?(?:\.\d+)?$/.test(cmd)
// The process-spawn APIs only (not a bare `exec`, `spawn` or a backtick: an edit script carries the TS source it
// patches, and that source is full of them -- measured).
const SPAWN_RX = /\bsubprocess\b|\bos\.(?:system|popen|exec\w*|spawn\w*|posix_spawn\w*)\s*\(|\bpty\.spawn\b|\bchild_process\b|\bOpen3\b|\bIPC::Open\d\b|\bBun\.spawn\b|\bDeno\.(?:run|Command)\b/
function codeStartsEntry(code, jsRunner) {
  return namesEntryPoint(code) && (jsRunner || SPAWN_RX.test(String(code)))
}
// Code that sets an MXD env name: an environ / process.env / ENV / %ENV write, putenv / setenv, or (with a process
// spawn in the same code) the name as a key or an assignment (`env={..., "MXD_AGENT": "x"}`, `"MXD_AGENT=x node"`).
const ENV_WRITE_RX = /(?:environ|process\.env|\bENV|\$ENV)\s*(?:\[\s*['"]?|\{\s*['"]?|\.)MXD_AGENT(?:_TOKEN_FILE)?['"]?\s*[\]}]?\s*(?:\|\|)?=(?!=)|(?:putenv|setenv|setdefault|update)\s*\(\s*['"]?MXD_AGENT(?:_TOKEN_FILE)?\b/
function codeSetsMxdEnv(code) {
  const s = String(code ?? '')
  return ENV_WRITE_RX.test(s) || (SPAWN_RX.test(s) && setsMxdEnv(s))
}

// Readers that walk a tree: rooted at a run dir's ancestor they read the token files without naming them.
// `find` / `fd` alone list NAMES (no content, and a name is no secret): only with an action that reads or removes
// (-exec, -ok, -delete; fd -x / -X) do they count. Measured: `find / -name x` is a common fleet lookup (~40 a week).
// `feeds`: the same text hands a list to a reader (`| xargs cat`, `| parallel`, `| while read f; do cat "$f"`): then a
// find / fd that only lists names is the first half of a read (Dani 71760 (4)).
function recursiveReader(cmd, words, feeds = false) {
  if (feeds && ['find', 'gfind', 'fd', 'fdfind'].includes(cmd)) return true
  if (['rg', 'ag', 'ack', 'ugrep', 'ug', 'rsync', 'ditto', 'tar', 'gtar', 'bsdtar', '7z', '7za'].includes(cmd)) return true
  if (['find', 'gfind'].includes(cmd)) return words.some((w) => /^-(?:exec|execdir|ok|okdir|delete|fprint|fprintf|fls)$/.test(w))
  if (cmd === 'fd' || cmd === 'fdfind') return words.some((w) => /^(?:-[xX]|--exec|--exec-batch)$/.test(w))
  const opts = words.filter((w) => w.startsWith('-'))
  if (['grep', 'egrep', 'fgrep', 'zgrep', 'ggrep'].includes(cmd)) {
    return opts.some((w) => /^-[A-Za-z]*[rR]/.test(w) && !w.startsWith('--')) || opts.some((w) =>
      /^--(?:recursive|dereference-recursive|directories=recurse)$/.test(w)) || words.some((w, i) => w === '-d' && words[i + 1] === 'recurse')
  }
  if (['cp', 'gcp', 'scp', 'zip'].includes(cmd)) {
    return opts.some((w) => (/^-[A-Za-z]*[rRa]/.test(w) && !w.startsWith('--')) || /^--(?:recursive|archive|recurse-paths)$/.test(w))
  }
  return false
}

const CWD_WALKERS = new Set(['rg', 'ag', 'ack', 'ugrep', 'ug', 'grep', 'egrep', 'fgrep', 'zgrep', 'ggrep', 'find', 'gfind'])
const NON_TREE_OPTS = new Set(['-C', '--directory', '-f', '--file', '-T', '--files-from', '-X', '--exclude-from'])

// ---------------------------------------------------------------- path rules

const GLOB_RX = /[*?[]/
const RUN_DIR_NAME_RX = /marveen-mxd|mxd-run/
// The candidates a word names as a path: absolute (or ~/, $HOME/) as is, relative against every cwd the command
// has been in. A path word, an assignment value (D=/x) and an option value (--file=/x) are each read.
function wordValues(w, ctx) {
  const vals = [w]
  const assign = /^[A-Za-z_]\w*\+?=(.*)$/s.exec(w)
  if (assign) vals.push(assign[1])
  const opt = /^--?[A-Za-z][\w-]*=(.*)$/s.exec(w)
  if (opt) vals.push(opt[1])
  return [...new Set(vals.flatMap((v) => expandVars(v, ctx)))]
    .map((v) => (v === '~' ? homedir() : v.startsWith('~/') ? join(homedir(), v.slice(2)) : v))
    // ~+ is $PWD, ~- is $OLDPWD, ~N / ~+N / ~-N a dirs-stack entry: each is one of the cwds the command has been in,
    // so the rest is read relative to every one of them (Dani 71760 (2))
    .map((v) => { const m = /^~[+-]\d*(?=\/|$)|^~\d+(?=\/|$)/.exec(v); return m ? '.' + v.slice(m[0].length) : v })
    .map((v) => (v.startsWith('file://') ? v.slice('file://'.length) : v))
}

// A word's variables, as far as the command itself fixes them (Dani 71760 (1)): $HOME, and every NAME the command
// assigns a literal value (ctx.assigns: `D=/x; cat $D/y`, `export P=...`, a prefix assignment); a NAME assigned more
// than once yields one variant per value, capped. A variable left over that does not START the word is unknown at
// run time and reads as `*`, so the pattern rule still sees a run-dir name around it; a leading unknown one leaves
// the word as it is (a run-time path: the documented limit).
const VAR_RX = /\$\{([A-Za-z_]\w*)[^}]*\}|\$([A-Za-z_]\w*)/g
const MAX_VAR_VARIANTS = 16
const varNames = (x) => [...x.matchAll(VAR_RX)].map((m) => m[1] ?? m[2])
// `${NAME:-word}`, `${NAME-word}`, `${NAME:=word}`, `${NAME=word}`, `${NAME:+word}`, `${NAME+word}`: the word is one
// reading, the variable itself the other (Dani 71789 (1)).
const DEFAULT_RX = /\$\{([A-Za-z_]\w*)(:?[-=+])([^}]*)\}/
// `${NAME[i]}`, `${NAME[@]}`, `${NAME[*]}` of a literal array (Dani 71789 (2)); `$NAME` / `${NAME}` of an array is its
// element 0, as in bash.
const ARRAY_REF_RX = /\$\{([A-Za-z_]\w*)\[([^\]]*)\]\}/
function expandVars(v, ctx) {
  let out = [String(v).replace(/\$\{HOME\}|\$HOME(?![\w])/g, homedir())]
  const assigns = ctx?.assigns ?? new Map()
  const arrays = ctx?.arrays ?? new Map()
  for (let round = 0; round < 6; round++) {
    let changed = false
    const next = []
    for (const x of out) {
      const d = DEFAULT_RX.exec(x)
      if (d) {
        changed = true
        next.push(x.replace(d[0], () => d[3]), x.replace(d[0], () => `\${${d[1]}}`))
        continue
      }
      const a = ARRAY_REF_RX.exec(x)
      if (a && arrays.has(a[1])) {
        changed = true
        for (const els of arrays.get(a[1])) {
          // @ / * joined both ways: a space (the default IFS) and nothing (an empty IFS)
          const picks = a[2] === '@' || a[2] === '*' ? [els.join(' '), els.join('')] : /^\d+$/.test(a[2]) ? [els[Number(a[2])] ?? ''] : els
          for (const el of picks) next.push(x.replace(a[0], () => el))
        }
        continue
      }
      const names = [...new Set(varNames(x).filter((n) => assigns.has(n) || arrays.has(n)))]
      if (!names.length) { next.push(x); continue }
      changed = true
      let variants = [x]
      for (const n of names) {
        const rx = new RegExp(`\\$\\{${n}\\}|\\$${n}(?![\\w])`, 'g')
        const vals = [...(assigns.get(n) ?? []), ...(arrays.get(n) ?? []).map((els) => els[0] ?? '')]
        variants = variants.flatMap((y) => vals.map((val) => y.replace(rx, () => val))).slice(0, MAX_VAR_VARIANTS)
      }
      next.push(...variants)
    }
    out = [...new Set(next)].slice(0, MAX_VAR_VARIANTS)
    if (!changed) break
  }
  const unknown = out.filter((x) => x.includes('$')).map((x) => x.replace(VAR_RX, (m, a, b, at) => (at === 0 ? m : '*')))
  return [...new Set([...out, ...unknown])]
}

// The literal assignments of a text's segments, into ctx.assigns (and CDPATH into ctx.cdpaths): standalone and prefix
// assignments, and export / declare / typeset / local / readonly NAME=value. A value is itself expanded with what is
// known so far (`A=/run; B=$A/x`); a value that stays unknown is not recorded.
function collectAssigns(segments, ctx) {
  for (const seg of segments) {
    const words = segmentWords(seg)
    const ci = commandIndex(words)
    const cmd = basename(words[ci] ?? '')
    const decl = ['export', 'declare', 'typeset', 'local', 'readonly'].includes(cmd) ? words.slice(ci + 1) : []
    const pre = [...words.slice(0, ci), ...decl]
    // bash takes `NAME+=x` / `NAME+=(...)` as an assignment; commandIndex reads it as the command word
    for (let j = ci; j < words.length && /^[A-Za-z_]\w*\+=/.test(words[j]); j++) {
      pre.push(words[j])
      if (/^[A-Za-z_]\w*\+=\(/.test(words[j]) && !words[j].endsWith(')')) while (j + 1 < words.length && !words[j].endsWith(')')) pre.push(words[++j])
    }
    for (let k = 0; k < pre.length; k++) {
      const w = pre[k]
      // a literal array: `a=(x y)` reaches here as the words `a=(x` and `y)` (commandIndex skips them as one assignment)
      const arr = /^([A-Za-z_]\w*)(\+?)=\((.*)$/s.exec(w)
      if (arr) {
        const parts = [arr[3]]
        while (!parts[parts.length - 1].endsWith(')') && k + 1 < pre.length) parts.push(pre[++k])
        parts[parts.length - 1] = parts[parts.length - 1].replace(/\)$/, '')
        const els = parts.filter((x) => x !== '').map((x) => expandVars(x, ctx).find((y) => !y.includes('$')) ?? x)
        const prev = ctx.arrays.get(arr[1]) ?? []
        const add = arr[2] && prev.length ? prev.map((q) => [...q, ...els]) : [els]
        ctx.arrays.set(arr[1], [...prev, ...add].slice(0, MAX_VAR_VARIANTS))
        continue
      }
      const m = /^([A-Za-z_]\w*)(\+?)=(.*)$/s.exec(w)
      if (!m) continue
      const vals = expandVars(m[3], ctx).filter((x) => !x.includes('$'))
      if (!vals.length) continue
      const prev = ctx.assigns.get(m[1]) ?? []
      const add = m[2] ? (prev.length ? prev.flatMap((q) => vals.map((x) => q + x)) : vals) : vals
      ctx.assigns.set(m[1], [...new Set([...prev, ...add])].slice(0, MAX_VAR_VARIANTS))
      if (m[1] === 'CDPATH') for (const x of add) for (const d of x.split(':')) if (d) ctx.cdpaths.add(d)
    }
  }
}
function candidates(v, cwds) {
  if (v === '') return []
  if (isAbsolute(v)) return [v]
  return [...cwds].map((c) => join(c, v))
}

// A literal path: under a run dir lexically (`..`, `//` resolved) or by its real path (symlinks, case on APFS).
// 'under' | 'ancestor' | null.
function literalPathVerdict(p, table, ctx) {
  if (++ctx.budget.n > MAX_PATH_CHECKS) throw new BudgetExceeded('path checks')
  const lexical = nameForms(resolve(p))
  const real = realKey(p, ctx.resolver) ?? []
  if (keyUnderRun(lexical, table) || keyUnderRun(real, table)) return 'under'
  if (keyAncestorOfRun(lexical, table) || keyAncestorOfRun(real, table)) return 'ancestor'
  return null
}

// A glob / brace pattern: could it match a run dir or something under it? Brace groups are expanded (past the cap,
// budgetRule decides). Each expansion is compared segment by segment with every
// run-dir spelling: a `**` segment matches any depth. The glob-free leading part is also read through its real
// path, so a symlinked parent does not hide the target.
// `raw`: the word as written (not joined to a cwd), for the over-the-cap rule.
function patternVerdict(v, table, ctx, raw = v) {
  const words = /[{]/.test(v) ? expandBraces(v, MAX_BRACE_WORDS) : [v]
  // past the cap (a TS import list in a sed script expands to hundreds, measured): a run-dir NAME in the word decides
  if (!words) return rawReadings(raw).some((r) => RUN_DIR_NAME_RX.test(r)) ? 'under' : null
  let verdict = null
  for (const w of words) {
    if (!GLOB_RX.test(w)) {
      const r = literalPathVerdict(w, table, ctx)
      if (r === 'under') return r
      verdict ??= r
      continue
    }
    const segs = normalizePathSegments(w)
    const first = segs.findIndex((s) => GLOB_RX.test(s))
    const forms = [segs]
    if (first > 0) {
      if (++ctx.budget.n > MAX_PATH_CHECKS) throw new BudgetExceeded('path checks')
      const prefix = segs.slice(0, first).join('/') || '/'
      for (const f of realKey(prefix, ctx.resolver) ?? []) forms.push([...normalizePathSegments(f), ...segs.slice(first)])
    }
    for (const g of forms) {
      for (const rs of table.segs) {
        const r = globAgainst(g, rs)
        if (r === 'under') return r
        verdict ??= r
      }
    }
  }
  return verdict
}
// A `**` segment matches any depth only BEFORE another segment (zsh's `**/`, bash globstar, the Glob tool); as the
// last segment it is one level, like `*`. So `/**/agent.sock` is under a run dir, and a bare `/**` (a JS doc
// comment in a python edit script, measured: the bulk of the first false positives) is only an ancestor.
function globAgainst(g, rs) {
  for (let i = 0; i < rs.length; i++) {
    if (i >= g.length) return 'ancestor'
    if (g[i].includes('**') && i < g.length - 1) return 'under'
    if (!globMatchesName(g[i], rs[i])) return null
  }
  return 'under'
}

function pathVerdict(w, table, ctx) {
  let verdict = null
  for (const v of wordValues(w, ctx)) {
    if (v !== w && namesRunDir(v, table)) return 'under'
    for (const c of candidates(v, ctx.cwds)) {
      const r = GLOB_RX.test(c) || /[{]/.test(c) ? patternVerdict(c, table, ctx, v) : literalPathVerdict(c, table, ctx)
      if (r === 'under') return r
      verdict ??= r
    }
  }
  return verdict
}

// ---------------------------------------------------------------- Bash

const SEGMENT_LEAD_RX = /^(?:[({!]\s*|(?:if|then|else|elif|do|while|until|time)\s+)+/
const segmentWords = (seg) => shellWords(String(seg).replace(SEGMENT_LEAD_RX, ''))
function segCommand(seg) {
  const words = segmentWords(seg)
  return basename(words[commandIndex(words)] ?? '').toLowerCase()
}

// The cwds a text visits: every `cd`/`pushd` target and `-C` dir, in order, a relative one resolved against every cwd seen so
// far. A target with an expansion is unknown and adds nothing (a path word in it is judged on its own). The set is
// cumulative: a word is resolved against EVERY cwd the command has been in, so a cd behind `||` or inside quotes
// can only make the check stricter.
const CHDIR_OPTS = new Set(['-C', '--directory', '--chdir'])
function collectCwds(segments, ctx) {
  for (const seg of segments) {
    const words = segmentWords(seg)
    const ci = commandIndex(words)
    const cmd = basename(words[ci] ?? '')
    if (cmd !== 'cd' && cmd !== 'pushd') continue
    const arg = words.slice(ci + 1).find((w) => !/^-[LPe@]+$/.test(w) && w !== '--')
    if (arg === undefined) { ctx.cwds.add(homedir()); continue }
    if (arg === '-' || arg.includes('`')) continue
    addCwd(arg, ctx, true)
  }
}
// `-C DIR` / `--directory DIR` / `--chdir DIR` (tar, git, make, env): THIS command's relative words land there, and
// only its own (a remote `ssh h 'tar -C / ...'` moves no later local command).
function segmentChdirs(words, ctx) {
  const local = { ...ctx, cwds: new Set(ctx.cwds) }
  for (const [k, w] of words.entries()) {
    const m = /^--(?:directory|chdir)=(.+)$/s.exec(w)
    const dir = m ? m[1] : CHDIR_OPTS.has(w) ? words[k + 1] : undefined
    if (dir === undefined || dir.includes('`')) continue
    addCwd(dir, local, false)
  }
  return local.cwds.size === ctx.cwds.size ? ctx : local
}
// A dir the command moves into: every fully known expansion of it; a relative one against every cwd so far and, for
// `cd` / `pushd`, against every CDPATH entry too (Dani 71760 (3)). An inherited CDPATH counts as well.
function addCwd(word, ctx, viaCd) {
  for (const v of wordValues(word, ctx)) {
    if (/[$*?[]/.test(v)) continue
    if (isAbsolute(v)) { ctx.cwds.add(resolve(v)); continue }
    const viaCdpath = viaCd && !/^\.\.?(?:\/|$)/.test(v)
    const bases = [...ctx.cwds, ...(viaCdpath ? [...ctx.cdpaths].filter((d) => isAbsolute(d)) : [])]
    for (const c of bases) ctx.cwds.add(resolve(c, v))
  }
}

// Setting an MXD env name in a segment's EXECUTED positions (never in prose: a commit message, a PR body or a heredoc
// that only writes a file may mention the name as it likes):
//   - a prefix assignment, and everything before the command word (env NAME=x, env -S 'NAME=x node ...');
//   - export / declare / typeset / local / readonly with NAME=x or a bare NAME (export -n does not set: allowed);
//     a nameref to one (declare -n r=MXD_AGENT);
//   - printf -v NAME, read NAME (and mapfile, readarray, getopts): no export of their own, but the launcher exports
//     these names into the agent's environment, and an assignment to an exported variable reaches every child.
function envFormDeny(cmd, words, ci) {
  const named = (w) => MXD_ENV_NAMES.includes(w)
  const sets = (w) => /^(?:MXD_AGENT|MXD_AGENT_TOKEN_FILE)\+?=/.test(w)
  // the command word too: bash takes `NAME+=x cmd` as an assignment, commandIndex does not
  if (words.slice(0, ci + 1).some(setsMxdEnv)) return true
  const args = words.slice(ci + 1)
  if (cmd === 'export') return !args.some((w) => /^-[A-Za-z]*n/.test(w)) && args.some((w) => named(w) || sets(w))
  if (['declare', 'typeset', 'local', 'readonly'].includes(cmd)) {
    return args.some((w) => named(w) || sets(w) || named(/^[A-Za-z_]\w*=(.*)$/s.exec(w)?.[1] ?? ''))
  }
  if (cmd === 'printf') return args.some((w, i) => (w === '-v' && named(args[i + 1] ?? '')) || (w.startsWith('-v') && named(w.slice(2))))
  if (['read', 'mapfile', 'readarray', 'getopts'].includes(cmd)) return args.some(named)
  return false
}

// Commands whose quoted multi-word argument is a SHELL text of its own (-c bodies, ssh 'cmd', watch '...',
// xargs sh -c, eval, trap). The prefix commands (env, sudo, nohup, timeout, ...) are skipped by commandIndex, so
// the first word is read too. Interpreter code (python -c, node -e) is not shell: it gets the env and entry-point
// checks, and the substring rule, which reads every text.
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'mksh', 'fish', 'busybox'])
const SHELL_TEXT_CMDS = new Set([...SHELLS, 'eval', 'su', 'xargs', 'watch', 'parallel', 'trap', 'ssh', 'script',
  'tmux', 'screen', 'sudo', 'env', 'nohup', 'setsid', 'timeout', 'exec', 'command', 'builtin', 'stdbuf', 'nice', 'time'])

// The command(s) a heredoc body is fed to: the segments of the operator's line that carry a `<<`.
function heredocConsumers(stripped, bodyStart) {
  const lineStart = stripped.lastIndexOf('\n', bodyStart - 2) + 1
  const line = stripped.slice(lineStart, Math.max(lineStart, bodyStart - 1))
  return splitSegments(line).filter((seg) => seg.includes('<<')).map(segCommand)
}
const blank = (s, from, to) => s.slice(0, from) + s.slice(from, to).replace(/[^\n]/g, ' ') + s.slice(to)

// The command a segment effectively runs: through xargs / watch / parallel, the program they start.
function effectiveCommand(cmd, args) {
  if (!['xargs', 'watch', 'parallel'].includes(cmd)) return cmd
  return basename(args.find((w) => !w.startsWith('-')) ?? '').toLowerCase()
}

// -> { deny, reason } for one Bash command. `ctx.cwds` starts with the hook's cwd (when known).
// Two passes. The first reads every text the command carries (the command, $(...) and backtick bodies, shell
// heredocs, function bodies, shell-text arguments) and every cwd it visits; the second judges every word against
// ALL of those cwds, so a `cd` inside a function body or a later text counts for every word (only stricter).
function bashVerdict(command, table, ctx) {
  const queue = [{ text: String(command ?? ''), depth: 0 }]
  const seen = new Set()
  const read = []
  while (queue.length) {
    const { text, depth } = queue.shift()
    if (seen.has(text)) continue
    seen.add(text)
    if (seen.size > MAX_TEXTS || depth > MAX_DEPTH) throw new BudgetExceeded('texts')
    // (a) the substring rule reads EVERY text, data included (Dani 71573: an accepted price)
    if (namesRunDir(text, table)) return { deny: true, reason: 'run-dir' }
    if (depth > 0) for (const r of heredocReadings(text)) queue.push({ text: r, depth })
    const lift = liftSubstitutions(text)
    for (const inner of lift.inners) queue.push({ text: inner, depth: depth + 1 })
    for (const d of functionDefs(lift.stripped)) queue.push({ text: lift.stripped.slice(d.bodyStart, d.bodyEnd), depth: depth + 1 })
    // The segments: quote-aware where the quoting resolves (self-pace's shellSegments, which also hands each heredoc
    // body to the segment that owns it), else the naive split with the bodies blanked. A heredoc body is a shell
    // text when a shell reads it, code when an interpreter does, data otherwise; its lines are never commands of
    // THIS text.
    const segments = []
    const bodies = []
    const quoted = shellSegments(lift.stripped)
    if (quoted) {
      for (const seg of quoted) {
        segments.push(seg.own)
        for (const body of seg.bodies) bodies.push({ body, consumers: [segCommand(seg.own)] })
      }
    } else {
      let segText = lift.stripped
      for (const [from, to] of lift.bodies) {
        bodies.push({ body: text.slice(from, to), consumers: heredocConsumers(lift.stripped, from) })
        segText = blank(segText, from, to)
      }
      segments.push(...splitSegments(segText).filter(Boolean))
    }
    for (const { body, consumers } of bodies) {
      if (consumers.some((c) => SHELLS.has(c))) queue.push({ text: body, depth: depth + 1 })
      if (consumers.some(isLauncher)) {
        if (codeSetsMxdEnv(body)) return { deny: true, reason: 'env' }
        if (codeStartsEntry(body, consumers.some(isJsRunner))) return { deny: true, reason: 'entry' }
      }
    }
    collectAssigns(segments, ctx)
    collectCwds(segments, ctx)
    const parsed = segments.map((seg) => {
      const words = segmentWords(seg)
      const ci = commandIndex(words)
      const cmd = basename(words[ci] ?? '').toLowerCase()
      return { words, ci, cmd, run: effectiveCommand(cmd, words.slice(ci + 1)) }
    })
    // text piped into a bare shell (`echo '...' | sh`) is a shell text: every quoted string in this text is read as one
    const pipedShell = parsed.some((p) => SHELLS.has(p.cmd) && !p.words.slice(p.ci + 1).some((w) => !w.startsWith('-')))
    for (const { words, ci, cmd } of parsed) {
      if (!(pipedShell || SHELL_TEXT_CMDS.has(cmd) || SHELL_TEXT_CMDS.has(basename(words[0] ?? '')))) continue
      for (const w of words) if (/\s/.test(w)) queue.push({ text: w, depth: depth + 1 })
    }
    read.push(parsed)
  }
  for (const parsed of read) {
    // `... | xargs node` (or parallel) takes its script path from another segment's output: an entry path WRITTEN in
    // any segment of that text counts (as written only: a relative word there is not resolved through the cwds, or
    // `npm test` next to a `grep server.ts` in the plugin dir would read as a launch -- measured)
    const textRunner = parsed.some((p) => ['xargs', 'parallel'].includes(p.cmd) && isJsRunner(p.run))
    const feeds = parsed.some((p) => ['xargs', 'parallel', 'read'].includes(p.cmd))
    for (const { words, ci, cmd, run } of parsed) {
      if (envFormDeny(cmd, words, ci)) return { deny: true, reason: 'env' }
      const sctx = segmentChdirs(words, ctx)
      const args = words.slice(ci + 1)
      const launcher = isLauncher(run) || isLauncher(cmd)
      const jsRunner = isJsRunner(run)
      const recursive = recursiveReader(cmd, args, feeds)
      for (const [k, w] of words.entries()) {
        const v = pathVerdict(w, table, sctx)
        if (v === 'under') return { deny: true, reason: 'run-dir' }
        // the value of tar -C / -f (a dir to chdir to, the archive) is no tree it walks
        const optValue = k > ci && NON_TREE_OPTS.has(words[k - 1])
        if (v === 'ancestor' && recursive && !w.startsWith('-') && !optValue) return { deny: true, reason: 'ancestor' }
        if (launcher && codeSetsMxdEnv(w)) return { deny: true, reason: 'env' }
        if (textRunner && namesEntryPoint(w)) return { deny: true, reason: 'entry' }
        if (launcher) {
          if (codeStartsEntry(w, jsRunner)) return { deny: true, reason: 'entry' }
          if (jsRunner) {
            for (const val of wordValues(w, sctx)) {
              for (const c of candidates(val, sctx.cwds)) if (namesEntryPoint(resolve(c))) return { deny: true, reason: 'entry' }
            }
          }
        }
      }
      // a searcher with no path argument walks its cwd (tar, cp and rsync read only what they are given)
      if (recursive && CWD_WALKERS.has(cmd) && !args.some((w) => !w.startsWith('-') && /\//.test(w))
        && [...ctx.cwds].some((c) => literalPathVerdict(c, table, ctx) === 'ancestor')) return { deny: true, reason: 'ancestor' }
    }
  }
  return { deny: false }
}

// What decides when the caps are hit: the command names the run dir's or the plugin's NAME anywhere, or an MXD env
// name (the narrowed form of the parser's own "cannot read it" rule).
const BUDGET_RX = /marveen-mxd|mxd-run|gromzo-channel|MXD_AGENT/i
function budgetRule(text) {
  return rawReadings(text).some((r) => BUDGET_RX.test(r))
}

// ---------------------------------------------------------------- native and MCP tools

const FILE_TOOLS = new Set(['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

function leaves(v, out = [], depth = 0) {
  if (out.length > MAX_LEAVES) throw new BudgetExceeded('leaves')
  if (typeof v === 'string') out.push(v)
  else if (v && typeof v === 'object' && depth < 32) for (const x of Object.values(v)) leaves(x, out, depth + 1)
  return out
}

function fileToolVerdict(toolName, input, table, ctx) {
  const str = (k) => (typeof input?.[k] === 'string' ? input[k] : null)
  if (FILE_TOOLS.has(toolName)) {
    for (const k of ['file_path', 'notebook_path', 'path']) {
      const p = str(k)
      if (p === null) continue
      if (namesRunDir(p, table) || pathVerdict(p, table, ctx) === 'under') return { deny: true, reason: 'run-dir' }
    }
    return { deny: false }
  }
  if (toolName === 'Grep') {
    // Grep walks its path (the cwd when none is given): under a run dir, or an ancestor of one, reads the tokens
    const p = str('path') ?? [...ctx.cwds][0] ?? null
    for (const s of [p, str('glob')]) if (s !== null && namesRunDir(s, table)) return { deny: true, reason: 'run-dir' }
    if (p === null) return { deny: false }
    const v = pathVerdict(p, table, ctx)
    if (v === 'under') return { deny: true, reason: 'run-dir' }
    if (v === 'ancestor') return { deny: true, reason: 'ancestor' }
    return { deny: false }
  }
  if (toolName === 'Glob') {
    const base = str('path') ?? [...ctx.cwds][0] ?? null
    const pattern = str('pattern') ?? ''
    for (const s of [base, pattern]) if (s !== null && namesRunDir(s, table)) return { deny: true, reason: 'run-dir' }
    if (base !== null && pathVerdict(base, table, ctx) === 'under') return { deny: true, reason: 'run-dir' }
    const full = isAbsolute(pattern) || pattern.startsWith('~') || base === null ? pattern : join(base, pattern)
    if (full && pathVerdict(full, table, { ...ctx, cwds: new Set(base ? [base] : []) }) === 'under') return { deny: true, reason: 'run-dir' }
    return { deny: false }
  }
  return null
}

function mcpVerdict(input, table, ctx) {
  for (const leaf of leaves(input)) {
    if (namesRunDir(leaf, table)) return { deny: true, reason: 'run-dir' }
    const t = leaf.trim()
    if (t.startsWith('/') || t.startsWith('~/') || t.startsWith('file://')) {
      if (pathVerdict(t, table, ctx) === 'under') return { deny: true, reason: 'run-dir' }
    }
  }
  return { deny: false }
}

// ---------------------------------------------------------------- the decision

// The support token's file name in a text, in any reading (quotes and backslashes removed, every case fold).
function namesSupportToken(text) {
  return rawReadings(text).some((r) => r.includes(SUPPORT_TOKEN_NAME))
}

// -> { deny: boolean, reason?: 'run-dir'|'ancestor'|'env'|'entry'|'cwd'|'budget'|'support-token'|'support-ancestor' }
// opts.cwd: the hook payload's cwd. opts.runDirs, opts.supportTokenPaths, opts.codexHomesPaths, opts.codexGromzoPaths: tests only.
export function gateDecision(toolName, toolInput, opts = {}) {
  // GATEBSNEWLINE1212: the second readings of a backslash-newline (altReadings); a deny in any of them denies
  const judge = (input) => bothCaseReadings(() => decideOne(toolName, input, opts), (r) => r.deny)
  for (const r of toolName === 'Bash' ? everyReading(toolInput?.command) : []) {
    const alt = judge({ ...toolInput, command: r })
    if (alt.deny) return alt
  }
  return judge(toolInput)
}
function decideOne(toolName, toolInput, opts) {
  const mxd = decideFor(toolName, toolInput, opts, opts.runDirs ?? RUN_DIRS, BUDGET_RX)
  if (mxd.deny) return mxd
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {}
  const homes = opts.codexHomesPaths ?? codexHomesPaths()
  const codexBudgetRx = namesRx(homes)
  let texts
  try {
    texts = String(toolName ?? '') === 'Bash' ? [String(input.command ?? '')] : leaves(input)
  } catch (err) {
    if (!(err instanceof BudgetExceeded)) throw err
    // CODEXHOMESGATE2-1213 (Samu 42329): an input too large to read is judged by every later check's name rule, not
    // the support token's alone.
    const text = JSON.stringify(input)
    return [SUPPORT_BUDGET_RX, codexBudgetRx, GROMZO_SPOOL_BUDGET_RX].some((rx) => rx.test(text)) ? { deny: true, reason: 'budget' } : { deny: false }
  }
  if (texts.some((t) => namesSupportToken(t))) return { deny: true, reason: 'support-token' }
  const token = decideFor(toolName, toolInput, opts, opts.supportTokenPaths ?? supportTokenPaths(), SUPPORT_BUDGET_RX)
  if (token.deny) return { deny: true, reason: token.reason === 'ancestor' ? 'support-ancestor' : token.reason === 'budget' ? 'budget' : 'support-token' }
  const codex = decideFor(toolName, toolInput, opts, homes, codexBudgetRx)
  if (codex.deny) return { deny: true, reason: codex.reason === 'ancestor' ? 'codex-ancestor' : codex.reason === 'budget' ? 'budget' : 'codex-home' }
  const spool = decideFor(toolName, toolInput, opts, opts.codexGromzoPaths ?? codexGromzoPaths(), GROMZO_SPOOL_BUDGET_RX)
  if (!spool.deny) return spool
  return { deny: true, reason: spool.reason === 'ancestor' ? 'gromzo-spool-ancestor' : spool.reason === 'budget' ? 'budget' : 'gromzo-spool' }
}

const SUPPORT_BUDGET_RX = /\.marveen|support-access/i
// CODEXHOMESGATE2-1213 (Samu 42329): the Codex homes' name rule for a command too deep to read, built from the list:
// each folder's own name as a whole path part (escaped), so an owner-set home is caught by its relative name too, and
// ~/.codex is ".codex", never the bare word "codex".
function namesRx(paths) {
  const names = [...new Set(paths.map((p) => basename(String(p))).filter((n) => n !== ''))]
  if (names.length === 0) return /(?!)/
  const alt = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  return new RegExp(`(?:^|[^A-Za-z0-9_.-])(?:${alt})(?:$|[^A-Za-z0-9_.-])`, 'i')
}
const GROMZO_SPOOL_BUDGET_RX = /codex-gromzo/i

// PATHGATESLOWFS1210: the same decision with the real paths resolved in a child against one deadline. A first pass,
// with nothing resolved, notes every path the decision reads by its real path (a missing real path never ends a pass
// early, it only makes it read on, so the second pass asks for no path the first did not). Those are resolved
// together (resolveInChild), and the second pass decides: with every one resolved, its answer is the one gateDecision
// gives; a path still missing is counted and turns an otherwise allowing verdict into resolution-incomplete.
// -> { verdict, unresolved: number }. opts.resolveBudgetMs, opts.resolvePaths: tests only.
export async function gateDecisionAsync(toolName, toolInput, opts = {}) {
  const deadline = Date.now() + (opts.resolveBudgetMs ?? RESOLVE_BUDGET_MS)
  const resolvePaths = opts.resolvePaths ?? resolveInChild
  const resolver = { done: new Map(), pending: new Set(), unresolved: new Set(), closed: false }
  const first = gateDecision(toolName, toolInput, { ...opts, resolver })
  if (resolver.pending.size === 0) return { verdict: first, unresolved: 0 }
  for (const [p, real] of await resolvePaths([...resolver.pending], deadline)) resolver.done.set(p, real)
  resolver.closed = true
  let verdict = gateDecision(toolName, toolInput, { ...opts, resolver })
  if (!verdict.deny && resolver.unresolved.size > 0) verdict = { deny: true, reason: 'resolution-incomplete' }
  return { verdict, unresolved: resolver.unresolved.size }
}

function decideFor(toolName, toolInput, opts, protectedPaths, budgetRx) {
  const table = runDirTable(protectedPaths, opts.resolver)
  const cwd = typeof opts.cwd === 'string' && isAbsolute(opts.cwd) ? opts.cwd : null
  const cdpaths = new Set(String(process.env.CDPATH ?? '').split(':').filter((d) => isAbsolute(d)))
  const ctx = { cwds: new Set(cwd ? [cwd] : []), budget: { n: 0 }, assigns: new Map(), arrays: new Map(), cdpaths, resolver: opts.resolver }
  const name = String(toolName ?? '')
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {}
  try {
    if (cwd && literalPathVerdict(cwd, table, ctx) === 'under') return { deny: true, reason: 'cwd' }
    if (name === 'Bash') return bashVerdict(typeof input.command === 'string' ? input.command : '', table, ctx)
    const file = fileToolVerdict(name, input, table, ctx)
    if (file) return file
    if (/^mcp__/i.test(name)) return mcpVerdict(input, table, ctx)
    return { deny: false }
  } catch (err) {
    if (!(err instanceof BudgetExceeded)) throw err
    const text = name === 'Bash' ? String(input.command ?? '') : JSON.stringify(input)
    return rawReadings(text).some((r) => budgetRx.test(r)) ? { deny: true, reason: 'budget' } : { deny: false }
  }
}

// ---------------------------------------------------------------- hook entry

const LIMIT = ' (Szoveg-fek, nem OS-hatar: a futaskor epitett utvonalat nem latja. MXDAGENTSOCKID1106.)'
export const DENY_MSG = {
  'resolution-incomplete': 'mxd-kapu: nem minden szukseges valodi utvonal volt feloldhato a korlatos vizsgalatban. ' +
    'A vedett mappa vagy fajl elerese igy nem zarhato ki. Fail-closed: TILTVA. Probald ujra, ha az utvonalak feloldhatok.' + LIMIT,
  'run-dir': 'mxd-kapu: a hivas az mxd futasi mappajat nevezi (agent.sock, dash.sock vagy egy tokens/ fajl). ' +
    'Sub-agensnek ide nincs ut: a sajat Gromzo-pluginod a sajat folyamatabol kapcsolodik, a diagnozis a doctoron ' +
    'megy. Ha egy forrasfajlban keresel, ami ezt az utvonalat tartalmazza, olvasd a GitHub API-n, vagy a literal ' +
    'nelkuli mintaval.' + LIMIT,
  ancestor: 'mxd-kapu: rekurziv olvasas (grep -r, rg, find, tar, cp -r, Grep eszkoz) az mxd futasi mappajanak egy ' +
    'szulo-mappajan: igy a token-fajlok is beolvasodnanak. Szukitsd a keresest egy konkret mappara.' + LIMIT,
  env: 'mxd-kapu: a hivas az MXD_AGENT vagy az MXD_AGENT_TOKEN_FILE erteket allitana (X=, export, env, declare -x, ' +
    'printf -v, read, environ[...] =). Ezt csak az indito allitja.' + LIMIT,
  entry: 'mxd-kapu: a hivas a gromzo-channel belepesi pontjat inditana (dist/server.js, server.ts, e2e-probe). ' +
    'A plugint a Claude Code inditja, sub-agens kezzel nem.' + LIMIT,
  cwd: 'mxd-kapu: a munkamappa az mxd futasi mappajan belul van.' + LIMIT,
  budget: 'mxd-kapu: a parancs tul hosszu vagy tul mely a vizsgalathoz, es mxd-, gromzo- vagy support-nevet tartalmaz. ' +
    'Bontsd kisebb hivasokra.' + LIMIT,
  'support-token': 'support-kapu: a hivas a support-token fajlt (~/.marveen/support/support-access.token) olvasna, ' +
    'nevezne vagy mintaval erne el. Sub-agensnek ehhez nincs ut: a tokennel a gep neveben lehetne a marveen.io-t ' +
    'hivni, es a valodi belepesek korlatjat elfogyasztani. A mappa tobbi resze (kit, spool, rekord) olvashato; a ' +
    'support allapotat a rutin status-ja mondja meg (support-standby.mjs status). Ha a forraskodban keresel, a ' +
    'fajlnev helyett az allando nevere keress (SUPPORT_TOKEN_FILE).' + LIMIT,
  'support-ancestor': 'support-kapu: rekurziv olvasas (grep -r, rg, find, tar, cp -r, Grep eszkoz) a support-token ' +
    'egy szulo-mappajan: igy a token is beolvasodna. Szukitsd a keresest egy konkret mappara.' + LIMIT,
  'codex-home': 'codex-kapu (CODEXHOMESGATE1213): a hivas egy Codex-ugynok home-mappajat (store/codex-homes, vagy egy ' +
    'ugynok egyedi Codex-mappajat) olvasna, ' +
    'irna vagy mintaval erne el. Ott all a Codex-ugynok belepese (auth.json); sub-agensnek ide nincs ut: a belepest a ' +
    'dashboard irja, a Codex-ugynok sajat folyamata olvassa. Ha egy Codex-ugynok allapota kell, kerd a fo agenst.' + LIMIT,
  'codex-ancestor': 'codex-kapu (CODEXHOMESGATE1213): a keresett mappat perjellel add meg (grep -rn MINTA src/ vagy ' +
    './src), vagy keress egy konkret mappaban, ne a telepites gyokeren. Ok: rekurziv olvasas (grep -r, rg, find, tar, ' +
    'cp -r, Grep eszkoz) a store/codex-homes egy szulo-mappajan, es perjel nelkuli mappa-argumentumnal a kapu a cwd ' +
    'bejarasat latja: igy a Codex-belepesek is beolvasodnanak.' + LIMIT,
  'gromzo-spool': 'gromzo-spool-kapu (CODEXGROMZOCH1213): a hivas a Gromzo-hid spool-mappajat (store/codex-gromzo) ' +
    'olvasna, irna vagy mintaval erne el. Ott var a gazda szovege a kezbesitesig; sub-agensnek ide nincs ut: a ' +
    'dashboard irja es olvassa. Ha egy Codex-ugynok Gromzo-allapota kell, kerd a fo agenst.' + LIMIT,
  'gromzo-spool-ancestor': 'gromzo-spool-kapu (CODEXGROMZOCH1213): a keresett mappat perjellel add meg (grep -rn ' +
    'MINTA src/ vagy ./src), vagy keress egy konkret mappaban, ne a telepites gyokeren. Ok: rekurziv olvasas (grep -r, ' +
    'rg, find, tar, cp -r, Grep eszkoz) a store/codex-gromzo egy szulo-mappajan: igy a gazda varakozo szovege is ' +
    'beolvasodna.' + LIMIT,
}
// PATHGATESLOWFS1210: added to a concrete path denial when some required real paths remain unresolved.
// Env/entry-point denials keep their own messages; resolution-incomplete has its dedicated message above.
const PATH_REASONS = new Set(['run-dir', 'ancestor', 'cwd', 'support-token', 'support-ancestor', 'codex-home', 'codex-ancestor', 'gromzo-spool', 'gromzo-spool-ancestor'])
export const UNRESOLVED_NOTE = ' Egyes valodi utvonalak nem voltak feloldhatok a korlatos vizsgalatban; a konkret tiltasi ok ettol fuggetlenul fennall.'

// One line per incomplete resolution in the hooks' shared error log: the kind of call and paths still unresolved,
// never the payload, so a deliberate slowdown shows. HOOK_ERRLOG_PATH: as in hook_errlog.py (tests).
export function logBudgetOverrun(toolName, unresolved, denied, env = process.env) {
  const name = String(toolName ?? '')
  const kind = name === 'Bash' ? 'Bash' : /^mcp__/i.test(name) ? 'mcp' : FILE_TOOLS.has(name) || name === 'Grep' || name === 'Glob' ? name : 'other'
  const file = env.HOOK_ERRLOG_PATH || join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'store', 'hook-errors.log')
  const line = `${new Date().toISOString()} [mxd-path-gate] resolution incomplete: ${kind} call, ${unresolved} path(s) not resolved ` +
    `after bounded resolution (${RESOLVE_BUDGET_MS} ms budget): ${denied ? 'deny' : 'allow'}\n`
  try { appendFileSync(file, line) } catch { /* no log, the decision stands */ }
}

const FAIL_CLOSED_MSG = (why) => `mxd-kapu: belso hiba a vizsgalat kozben (${String(why).slice(0, 200)}). ` +
  'Fail-closed: TILTVA.' + LIMIT

function deny(reason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  }))
  process.exit(0)
}

function isInvokedDirectly() {
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === (process.argv[1] ? realpathSync(process.argv[1]) : '')
  } catch {
    return false
  }
}

if (isInvokedDirectly()) {
  // HOOKVERDICT1202: the main branch ran. The launcher lets an exit 0 through only with this mark. Loaded here, not
  // statically: a missing helper leaves no mark (the launcher then denies), it never breaks the gate itself.
  try { (await import('./gate-verdict.mjs')).markGateEntered() } catch { /* no helper, no mark */ }
  process.on('uncaughtException', (err) => deny(FAIL_CLOSED_MSG(err?.message ?? err)))
  let payload = null
  try {
    payload = JSON.parse(readFileSync(0, 'utf-8'))
  } catch {
    process.exit(0) // not JSON: from the harness, not the agent
  }
  try {
    // PATHGATESLOWFS1210: real paths in a child against a deadline; this process never waits on a lookup.
    const { verdict, unresolved } = await gateDecisionAsync(payload?.tool_name, payload?.tool_input, { cwd: payload?.cwd })
    if (unresolved > 0) logBudgetOverrun(payload?.tool_name, unresolved, verdict.deny)
    if (verdict.deny) deny((DENY_MSG[verdict.reason] ?? DENY_MSG['run-dir']) + (unresolved > 0 && PATH_REASONS.has(verdict.reason) ? UNRESOLVED_NOTE : ''))
    process.exit(0)
  } catch (err) {
    deny(FAIL_CLOSED_MSG(err?.message ?? err))
  }
}
