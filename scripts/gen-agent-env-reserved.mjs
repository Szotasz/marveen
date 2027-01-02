#!/usr/bin/env node
// The reserved list of the per-agent "env" field (src/web/agent-env.ts): every environment variable name this
// install's own code reads or sets, collected from the code, not written from memory.
//
// A sub-agent's "env" entries are exported in its launch shell, so they reach the agent's claude process AND every hook
// command under it. A name the code reads is a switch someone could flip that way (a gate's mode, a hook's state dir, a
// token path), so all of them are reserved. Sources (tests excluded):
// Directories: src/, scripts/, plugins/ (Marveen's own Claude Code plugins: their hooks run in the agent), vendor/ (the
// shipped channel plugin and MCP server forks), and the install root's *.sh.
//   - TypeScript / JavaScript: process.env.NAME, process.env['NAME'], env.NAME, env['NAME'], env.get('NAME'),
//     and every `export NAME=` / `unset NAME` a launcher string carries;
//   - Python: os.environ[...] / .get / .setdefault / .pop, os.getenv;
//   - shell: ${NAME:-...} and its siblings (a name with a default is an override
//     by construction), `export NAME=`, and $NAME where the same file never sets NAME;
//   - TypeScript / JavaScript and Python, a name that is not written at the read itself (addIndirectReads): the quoted
//     names in a call of an env helper (envValue('NAME'), _env("NAME"), readEnvFile(['NAME'])), a constant used as the
//     key (env[SOME_KEY], wherever it is defined), and, in a file that reads a computed name (os.environ.get(name)),
//     every quoted name with an underscore. That can reserve a name nobody reads, never miss one that is.
//
// Usage: node scripts/gen-agent-env-reserved.mjs          rewrites src/web/agent-env-reserved.ts
//        node scripts/gen-agent-env-reserved.mjs --check  exits 1 and names the missing ones (the drift test runs this)
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const OUT = join(ROOT, 'src', 'web', 'agent-env-reserved.ts')
const FIELD = join(ROOT, 'src', 'web', 'agent-env.ts') // the field's own rules: names it refuses, not names it reads
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '__tests__', 'coverage'])
const NAME = '([A-Z_][A-Z0-9_]*)'

function walk(dir, out) {
  for (const n of readdirSync(dir)) {
    if (SKIP_DIRS.has(n)) continue
    const p = join(dir, n)
    let s
    try { s = statSync(p) } catch { continue }
    if (s.isDirectory()) walk(p, out)
    else if (s.isFile()) out.push(p)
  }
  return out
}

function add(set, m) {
  set.add(m[1])
}

const QUOTED = /['"`]([A-Z][A-Z0-9_]+)['"`]/g
const HELPER_CALL = /\b\w*env\w*(?:\??\.\w+)?\(([^()]{1,600})/gi
const COMPUTED_READ = /\benv(?:iron)?(?:\.get\(|\[)\s*[a-z_]\w*\s*[\],)]/i
const KEY_CONSTANT = /\benv(?:iron)?(?:\.get\(|\[)\s*([A-Z][A-Z0-9_]*)\s*[\],)]/g
const CONSTANT = /\b([A-Z][A-Z0-9_]*)\s*(?::\s*\w+\s*)?=\s*['"`]([A-Z][A-Z0-9_]*)['"`]/g

/** The names a TypeScript, JavaScript or Python file reads without writing them at the read itself. */
function addIndirectReads(names, text, constants, keys) {
  for (const call of text.matchAll(HELPER_CALL)) for (const m of call[1].matchAll(QUOTED)) add(names, m)
  if (COMPUTED_READ.test(text)) for (const m of text.matchAll(QUOTED)) if (m[1].includes('_')) add(names, m)
  for (const m of text.matchAll(KEY_CONSTANT)) add(keys, m)
  for (const m of text.matchAll(CONSTANT)) constants.push([m[1], m[2]])
}

/** The names the code reads or sets, sorted. */
export function collectReservedNames(root = ROOT) {
  const files = ['src', 'scripts', 'plugins', 'vendor'].flatMap((d) => walk(join(root, d), []))
  for (const n of readdirSync(root)) if (n.endsWith('.sh')) files.push(join(root, n))
  const names = new Set()
  const constants = []
  const keys = new Set()
  for (const f of files) {
    if (/\.test\.|\.spec\./.test(f) || f === OUT || f === FIELD) continue
    let t
    try { t = readFileSync(f, 'utf8') } catch { continue }
    if (/\.(ts|mts|cts|js|mjs|cjs|py)$/.test(f)) addIndirectReads(names, t, constants, keys)
    if (/\.(ts|mts|cts|js|mjs|cjs)$/.test(f)) {
      for (const m of t.matchAll(new RegExp(`process\\.env\\.${NAME}`, 'g'))) add(names, m)
      for (const m of t.matchAll(new RegExp(`process\\.env\\[\\s*['"\`]${NAME}['"\`]\\s*\\]`, 'g'))) add(names, m)
      for (const m of t.matchAll(new RegExp(`\\benv\\.${NAME}\\b`, 'g'))) add(names, m)
      for (const m of t.matchAll(new RegExp(`\\benv\\[\\s*['"\`]${NAME}['"\`]\\s*\\]`, 'g'))) add(names, m)
      // A Claude Code plugin hook reads its switches through the plugin API: $.env.get('NAME').
      for (const m of t.matchAll(new RegExp(`\\benv\\.get\\(\\s*['"\`]${NAME}['"\`]`, 'g'))) add(names, m)
      for (const m of t.matchAll(new RegExp(`\\bexport ${NAME}=`, 'g'))) add(names, m)
      for (const m of t.matchAll(new RegExp(`\\bunset ${NAME}\\b`, 'g'))) add(names, m)
    } else if (f.endsWith('.py')) {
      for (const m of t.matchAll(new RegExp(`os\\.environ(?:\\.get\\(|\\[|\\.setdefault\\(|\\.pop\\()\\s*['"]${NAME}['"]`, 'g'))) add(names, m)
      for (const m of t.matchAll(new RegExp(`os\\.getenv\\(\\s*['"]${NAME}['"]`, 'g'))) add(names, m)
    } else if (f.endsWith('.sh') || f.endsWith('.bash') || !/\.[A-Za-z0-9]+$/.test(f)) {
      for (const m of t.matchAll(new RegExp(`\\$\\{${NAME}:?[-=?+]`, 'g'))) add(names, m)
      for (const m of t.matchAll(new RegExp(`\\bexport ${NAME}=`, 'g'))) add(names, m)
      const own = new Set()
      for (const m of t.matchAll(new RegExp(`(?:^|[\\s;(&|])${NAME}\\+?=`, 'gm'))) add(own, m)
      for (const m of t.matchAll(new RegExp(`\\b(?:read(?: -\\w+)*|for) ${NAME}\\b`, 'g'))) add(own, m)
      for (const m of t.matchAll(/\$\{?([A-Z][A-Z0-9_]+)\b/g)) if (!own.has(m[1])) add(names, m)
    }
  }
  for (const [constant, name] of constants) if (keys.has(constant)) names.add(name)
  return [...names].sort()
}

function render(names) {
  const lines = []
  let line = ' '
  for (const n of names) {
    const piece = ` '${n}',`
    if (line.length + piece.length > 118) { lines.push(line); line = ' ' }
    line += piece
  }
  if (line.trim()) lines.push(line)
  return [
    '// GENERATED by scripts/gen-agent-env-reserved.mjs: do not edit by hand. Every environment variable name this',
    '// install\'s own code reads or sets (src/, scripts/, plugins/, vendor/, the install root\'s *.sh; tests excluded). The per-agent "env"',
    '// field refuses all of them (src/web/agent-env.ts). Regenerate after adding an env read; the drift test fails until then.',
    'export const CODE_RESERVED_ENV_NAMES: readonly string[] = [',
    ...lines,
    ']',
    '',
  ].join('\n')
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const names = collectReservedNames()
  if (process.argv.includes('--check')) {
    const current = readFileSync(OUT, 'utf8')
    const missing = names.filter((n) => !current.includes(`'${n}'`))
    if (missing.length) {
      console.error(`${relative(ROOT, OUT)} is missing ${missing.length} name(s): ${missing.join(' ')}`)
      console.error('Run: node scripts/gen-agent-env-reserved.mjs')
      process.exit(1)
    }
    console.log(`ok: ${names.length} names covered`)
  } else {
    writeFileSync(OUT, render(names))
    console.log(`wrote ${names.length} names to ${relative(ROOT, OUT)}`)
  }
}
