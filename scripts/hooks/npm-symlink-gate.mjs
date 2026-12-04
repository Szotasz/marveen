#!/usr/bin/env node
// PreToolUse hook (matcher: Bash): no package install into a node_modules that is a SYMLINK
// (NPMSYMLINK1020).
//
// WHY. A worktree often borrows another checkout's dependencies with `ln -s <other>/node_modules`.
// `npm ci` starts by removing node_modules, and through the link it removes the CONTENTS of the
// other checkout's directory; the install then writes there or into a fresh directory. Measured
// 2026-10-20 18:36: `npm ci` in a PR worktree whose node_modules linked to the live install emptied
// the live /home/etelka/marveen/node_modules (0 entries). The dashboard kept running only because it
// was already in memory; a restart would not have come up. Nothing in npm's output said so.
//
// WHAT IS JUDGED. A package-manager call that writes node_modules -- npm ci / install / i / add /
// update / uninstall / rebuild / prune / dedupe (and their aliases), pnpm and yarn and bun alike --
// in the directory it would run in: the payload's cwd, moved by a `cd` / `pushd` earlier in the
// command, or named by --prefix / -C / --dir / --cwd. npm acts on the nearest ancestor holding a
// package.json, so every node_modules from that directory up to that ancestor is checked. If any
// of them is a symlink, the call is denied (exit 2) with the way out: remove the link, then install.
//
// Fail-closed, but only for those calls: a directory that cannot be resolved (`cd "$X"`) denies
// the install, everything else passes. A global install (-g) does not touch a project's
// node_modules and passes. Unparseable input passes: this guards an accident, it does not police.
// Quoted text is inert, so `bash -c "npm ci"` passes too: this is not a full guard against an
// install that is meant to happen, only against the one that happens by accident.

import { readFileSync, realpathSync, lstatSync, readlinkSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const Q_SPACE = '\u0001'
const Q_SEP = '\u0002'
const SEGMENT_SPLIT = /\|\||&&|[;|&\n]|\(|\)/
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
const WRAPPERS = new Set(['exec', 'nohup', 'time', 'command', 'builtin', 'sudo', 'nice', 'setsid', 'stdbuf'])

// Subcommands that write node_modules, per manager (npm's own alias table included).
const WRITES = {
  npm: new Set(['ci', 'clean-install', 'ic', 'install-clean', 'isntall-clean', 'install-ci-test', 'cit',
    'install', 'i', 'in', 'ins', 'inst', 'insta', 'instal', 'isnt', 'isnta', 'isntal', 'isntall', 'add',
    'install-test', 'it', 'update', 'up', 'upgrade', 'udpate', 'uninstall', 'unlink', 'remove', 'rm', 'r', 'un',
    'rebuild', 'rb', 'prune', 'dedupe', 'ddp', 'link', 'ln']),
  pnpm: new Set(['install', 'i', 'add', 'update', 'up', 'upgrade', 'remove', 'rm', 'uninstall', 'un',
    'rebuild', 'rb', 'prune', 'dedupe', 'import', 'install-test', 'it', 'link', 'ln', 'unlink']),
  yarn: new Set(['install', 'add', 'remove', 'upgrade', 'up', 'import', 'dedupe', 'link', 'unlink']),
  bun: new Set(['install', 'i', 'add', 'a', 'remove', 'rm', 'update', 'link', 'unlink']),
}
// Options that take the next word as their value, so it is not read as the subcommand.
const VALUE_OPTS = new Set(['--prefix', '-C', '--dir', '--cwd', '--loglevel', '--registry', '--cache',
  '--userconfig', '--globalconfig', '-w', '--workspace', '--filter', '-F', '--omit', '--include', '--tag',
  '--scope', '--otp', '--reporter', '--store-dir', '--modules-folder', '--cache-folder'])
const DIR_OPTS = new Set(['--prefix', '-C', '--dir', '--cwd'])

// Heredoc bodies and quoted text are not commands. Inside quotes whitespace and separators become
// placeholders, so a quoted word stays one word and cannot split a segment.
export function stripInertText(command) {
  const mask = (s) => s.replace(/\s/g, Q_SPACE).replace(/[;|&()`]/g, Q_SEP)
  let out = command.replace(/<<-?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[^\n]*\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g, ' ')
  out = out.replace(/'[^']*'/g, (m) => mask(m))
  out = out.replace(/"(?:\\.|[^"\\])*"/g, (m) => mask(m))
  // A live substitution is a word nobody can read here (`cd $(mktemp -d)`), and its inside still
  // runs: the opening becomes an unknown word that ends the segment, the inside its own segment.
  return out.replace(/\$\(|`/g, ' $SUB; ')
}

function words(segment) {
  return segment.trim().split(/\s+/).filter(Boolean)
}

// A path word as the shell would see it, or null when it depends on something not written here
// (a variable this command did not assign a literal to, a substitution, quoted text holding a
// separator, `cd -`). `vars` holds this command's literal assignments so far.
function pathOf(word, env, vars = {}) {
  if (word.includes(Q_SEP) || word.includes('`') || word === '-') return null
  let unknown = false
  word = word.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (m, name) => {
    if (typeof vars[name] === 'string') return vars[name]
    unknown = true
    return m
  })
  if (unknown || word.includes('$')) return null
  let w = word.replaceAll(Q_SPACE, ' ').replace(/^(['"])(.*)\1$/, '$2').replace(/\\(.)/g, '$1')
  if (w === '~' || w.startsWith('~/')) w = (env.HOME || homedir()) + w.slice(1)
  else if (w.startsWith('~')) return null
  return w
}

// The command word of a segment and the words after it, wrappers and assignments skipped;
// chdir is the directory `env -C DIR` moves the command to.
function commandOf(segment) {
  const t = words(segment)
  let i = 0
  let chdir = null
  while (i < t.length) {
    const w = t[i]
    if (ASSIGNMENT.test(w) || WRAPPERS.has(w)) { i++; continue }
    if (w === 'env') {
      i++
      while (i < t.length && (t[i].startsWith('-') || ASSIGNMENT.test(t[i]))) {
        if (t[i] === '-C' || t[i] === '--chdir') chdir = t[i + 1] ?? ''
        else if (t[i].startsWith('--chdir=')) chdir = t[i].slice(8)
        i += ['-u', '--unset', '-C', '--chdir', '-S', '--split-string'].includes(t[i]) ? 2 : 1
      }
      continue
    }
    if (w === 'timeout') { i++; while (i < t.length && t[i].startsWith('-')) i++; i++; continue }
    break
  }
  return { cmd: (t[i] ?? '').split('/').pop(), args: t.slice(i + 1), chdir }
}

// For a package-manager call that writes node_modules: { dirWord } (null = its working directory),
// or null when the segment is no such call.
export function installCall(segment) {
  const { cmd, args } = commandOf(segment)
  const writes = WRITES[cmd]
  if (!writes) return null
  let dirWord = null
  let sub = null
  for (let k = 0; k < args.length; k++) {
    const a = args[k]
    if (a === '-g' || a === '--global' || a === '--location=global') return null
    const eq = /^(--[a-z-]+)=(.*)$/.exec(a)
    if (eq) { if (DIR_OPTS.has(eq[1])) dirWord = eq[2]; continue }
    if (a.startsWith('-')) {
      if (VALUE_OPTS.has(a)) { if (DIR_OPTS.has(a)) dirWord = args[k + 1] ?? ''; k++ }
      continue
    }
    if (sub === null) sub = a
  }
  // A bare `yarn` installs; a bare npm / pnpm / bun prints help.
  if (sub === null) return cmd === 'yarn' ? { dirWord } : null
  return writes.has(sub) ? { dirWord } : null
}

// Every node_modules that is a symlink, from `dir` up to the nearest ancestor with a package.json.
export function linkedNodeModules(dir) {
  const found = []
  for (let d = resolve(dir); ; d = dirname(d)) {
    const nm = join(d, 'node_modules')
    try {
      if (lstatSync(nm).isSymbolicLink()) {
        let target = '?'
        try { target = readlinkSync(nm) } catch { /* unreadable link: still a link */ }
        found.push({ path: nm, target })
      }
    } catch { /* no node_modules here */ }
    if (existsSync(join(d, 'package.json')) || dirname(d) === d) break
  }
  return found
}

// `p` taken from `base`; null when either is unknown (an absolute `p` needs no base).
const within = (base, p) => (p === null ? null : p.startsWith('/') ? resolve(p) : base === null ? null : resolve(base, p))
// { allow } or { allow: false, reason }.
export function decide(command, cwd, env = process.env) {
  if (typeof command !== 'string' || !/\b(?:npm|pnpm|yarn|bun)\b/.test(command)) return { allow: true }
  let here = typeof cwd === 'string' && cwd.startsWith('/') ? cwd : process.cwd()
  const vars = {}
  for (const segment of stripInertText(command).split(SEGMENT_SPLIT)) {
    const w = words(segment)
    // `W=/x/y; cd $W && npm ci`: a segment of plain assignments sets the values later paths use.
    if (w.length && w.every((x, k) => ASSIGNMENT.test(x) || (k === 0 && x === 'export'))) {
      for (const x of w.filter((y) => ASSIGNMENT.test(y))) {
        const eq = x.indexOf('=')
        const v = pathOf(x.slice(eq + 1), env, vars)
        if (v === null) delete vars[x.slice(0, eq)]
        else vars[x.slice(0, eq)] = v
      }
      continue
    }
    const { cmd, args } = commandOf(segment)
    if (cmd === 'cd' || cmd === 'pushd') {
      const target = args.find((a) => !a.startsWith('-') || a === '-')
      if (target === undefined) { here = env.HOME || homedir(); continue }
      here = within(here, pathOf(target, env, vars))
      continue
    }
    const call = installCall(segment)
    if (!call) continue
    const { chdir } = commandOf(segment)
    const from = chdir === null ? here : within(here, pathOf(chdir, env, vars))
    const dir = call.dirWord === null ? from : within(from, pathOf(call.dirWord, env, vars))
    const shown = segment.trim().replaceAll(Q_SPACE, ' ').replaceAll(Q_SEP, '_').slice(0, 160)
    if (dir === null) {
      return { allow: false, reason: `npm-symlink-gate (NPMSYMLINK1020): cannot tell which directory \`${shown}\` installs into (a variable or substitution in the path), so it cannot check that its node_modules is not a symlink. Write the directory literally, or cd into it in a separate call.` }
    }
    const links = linkedNodeModules(dir)
    if (links.length) {
      const l = links[0]
      return { allow: false, reason: [
        `npm-symlink-gate (NPMSYMLINK1020): ${l.path} is a symlink -> ${l.target}.`,
        `\`${shown}\` would write THROUGH the link: npm ci first empties node_modules, so the directory it points to`,
        '(2026-10-20: the live install\'s node_modules) is emptied and rewritten.',
        `Remove the link only, then install:  rm '${l.path}'   (no -r, no trailing slash), then run the install again.`,
      ].join('\n') }
    }
  }
  return { allow: true }
}

function main() {
  let payload
  try { payload = JSON.parse(readFileSync(0, 'utf8')) } catch { process.exit(0) }
  if (payload?.tool_name !== 'Bash') process.exit(0)
  const verdict = decide(payload?.tool_input?.command, payload?.cwd)
  if (verdict.allow) process.exit(0)
  process.stderr.write(verdict.reason + '\n')
  process.exit(2)
}

function isEntryPoint() {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false }
}

if (isEntryPoint()) main()
