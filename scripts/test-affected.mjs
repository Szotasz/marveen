#!/usr/bin/env node
/**
 * `test:affected` - opt-in test selection for the INNER development loop.
 *
 *   npm run test:affected -- [--base <REF>] [--list]
 *   npm run test:affected -- --related <PATH>... [--list]
 *
 * The selection is the union of three sources:
 *   - graph        Vitest's own import-graph selection. `--base` uses
 *                  `vitest list --changed=<commit> --filesOnly --json`; `--related` uses the
 *                  public `vitest/node` API because Vitest 4 has no list-only CLI syntax for
 *                  explicit paths (see docs/test-affected.md).
 *   - script       a supplement generated from the CURRENT source of every candidate test.
 *                  Tests that run files below `scripts/` (spawned, executed, enumerated) are
 *                  invisible to the import graph, so their path references are extracted here.
 *   - changed-test changed test files that Vitest itself discovers as candidates.
 *
 * Nothing in this file replaces `npm test`: the full suite is mandatory before an upstream PR.
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const BANNER = 'Inner development loop only. The FULL test suite is mandatory before an upstream PR.'

const SCRIPTS_DIRECTORY = 'scripts'
/** Marks a dynamic part (template expression, glob star) inside an extracted path. */
const PLACEHOLDER = '\u0000'
const DYNAMIC_CHARACTER = /[\u0000*?]/
/** A file "mentions scripts" when either form occurs anywhere in its source. */
const SCRIPTS_MENTION = /scripts[\\/]|['"`]scripts['"`]/
const CODE_EXTENSION_NAMES = 'bat|cjs|cmd|cts|fish|js|jsx|lua|mjs|mts|php|pl|ps1|py|rb|sh|ts|tsx|zsh'
const CODE_EXTENSION = new RegExp(`\\.(?:${CODE_EXTENSION_NAMES})$`, 'i')
const JS_LIKE_EXTENSION = /\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/i
const MAX_SOURCE_BYTES = 4 * 1024 * 1024
const SIGNAL_EXIT_CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 }

export class UsageError extends Error {}
/** A Git, Vitest or JSON failure while computing the selection. Always fatal and visible. */
export class SelectionError extends Error {}
class InterruptedError extends Error {
  constructor(signal) {
    super(`interrupted by ${signal}`)
    this.signal = signal
  }
}

function toPosix(value) {
  return path.sep === '\\' ? value.split(path.sep).join('/') : value
}

/**
 * Repo-relative POSIX form of a path that is either already repo-relative or absolute below
 * `root`. `./a//b/../c` becomes `a/c`; paths above the root keep their leading `../`.
 */
export function toRepoPath(root, value) {
  let candidate = String(value)
  if (path.isAbsolute(candidate)) candidate = path.relative(root, candidate)
  const normalized = path.posix.normalize(toPosix(candidate))
  return normalized === '.' ? '' : normalized
}

const insideScripts = (file) => file === SCRIPTS_DIRECTORY || file.startsWith(`${SCRIPTS_DIRECTORY}/`)

function describe(value) {
  if (Array.isArray(value)) return `an array of ${value.length} item(s)`
  if (value && typeof value === 'object') return `an object with key(s) ${Object.keys(value).join(', ') || 'none'}`
  return value === undefined ? 'undefined' : `${typeof value} ${JSON.stringify(value)}`
}

function excerpt(text, limit = 600) {
  const lines = String(text).trim()
  return lines.length > limit ? `${lines.slice(0, limit)}…` : lines
}

// ---------------------------------------------------------------------------
// Reference extraction (pure string analysis, no JavaScript parser dependency)
//
// JavaScript-like sources are scanned for string and template literals; other script languages
// (shell, Python, ...) are scanned as raw text. Every extracted reference is one of:
//   exact         { kind: 'exact', path }               a static file path
//   pattern       { kind: 'pattern', prefix, suffix }   a template or glob with dynamic parts
//   directory     { kind: 'directory', path }           a directory below scripts/ that the
//                                                       test enumerates or joins dynamically
//   conservative  { kind: 'conservative', path }        scripts/** - scripts/ is referenced
//                                                       through a construction that could not
//                                                       be resolved (may select extra tests)
// ---------------------------------------------------------------------------

const REGEX_KEYWORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'case', 'do', 'else', 'yield', 'await', 'throw'])
/** After these characters a `/` opens a regular-expression literal instead of a division. */
const REGEX_PRECEDERS = new Set(['', '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '/', '%', '~', '^', '<'])
const SCRIPTS_SEGMENT = /(?:^|\/)scripts(?=\/|$)/
const RELATIVE_PREFIX = /^(?:\.{1,2}\/)*$/
/** Only placeholders and separators precede the `scripts` segment: `${root}/scripts/x.sh`. */
const ROOTED_PREFIX = /^[\u0000/]*$/
const PATH_TOKEN = /scripts(?:\/[^\s"'`<>|\\()[\]{},;:]*)?/
const TRAILING_PUNCTUATION = /[.,;:!?)\]]+$/
/** `join(root, 'scripts', 'x.sh')` and `'scripts' + '/x.sh'` continue the path. */
const FIRST_SEPARATOR = /^\s*[+,]?\s*$/
const NEXT_SEPARATOR = /^\s*,\s*$/
const RELATIVE_FILE_PATH = /^[^\s"'`<>|:,;()[\]{}$]+$/
const RAW_SCRIPTS_PATH = new RegExp(`(?<![\\w.@$-])(${PATH_TOKEN.source})`, 'g')
const RAW_RELATIVE_PATH = new RegExp(`(?<![\\w./-])((?:\\.\\.?/)?[A-Za-z_][\\w.-]*(?:/[A-Za-z_][\\w.-]*)*\\.(?:${CODE_EXTENSION_NAMES}))(?![\\w.-])`, 'g')

const conservativeReference = () => ({ kind: 'conservative', path: `${SCRIPTS_DIRECTORY}/` })
const directoryReference = (directory) => ({ kind: 'directory', path: directory })
const cleanToken = (token) => token.replace(TRAILING_PUNCTUATION, '')

function pathToken(text) {
  const match = PATH_TOKEN.exec(text)
  return match.index === 0 ? cleanToken(match[0]) : null
}

function lineEnd(source, index) {
  const end = source.indexOf('\n', index)
  return end === -1 ? source.length : end
}

function skipRegex(source, start) {
  let characterClass = false
  for (let index = start + 1; index < source.length; index++) {
    const character = source[index]
    if (character === '\n') return start + 1 // a division after all
    if (character === '\\') { index++; continue }
    if (characterClass) { if (character === ']') characterClass = false; continue }
    if (character === '[') characterClass = true
    else if (character === '/') return index + 1
  }
  return start + 1
}

/** Resolves one backslash escape; path separators become `/`, control characters become blanks. */
function cookEscape(source, index) {
  const character = source[index]
  if (character === undefined) return { text: '', length: 0 }
  if (character === '\\' || character === '/') return { text: '/', length: 1 }
  if (character === 'u' || character === 'x') {
    let length = 1
    if (source[index + 1] === '{') {
      const close = source.indexOf('}', index + 2)
      length = close === -1 ? 1 : close - index
    } else {
      const hex = /^[0-9a-f]+/i.exec(source.slice(index + 1, index + 5))
      length += hex ? Math.min(hex[0].length, character === 'x' ? 2 : 4) : 0
    }
    return { text: ' ', length }
  }
  if (character === '\n' || character === '\r') {
    return { text: '', length: character === '\r' && source[index + 1] === '\n' ? 2 : 1 }
  }
  if ('nrtbfv0'.includes(character)) return { text: ' ', length: 1 }
  return { text: character, length: 1 }
}

function readQuoted(source, start) {
  const quote = source[start]
  let text = ''
  for (let index = start + 1; index < source.length; index++) {
    const character = source[index]
    if (character === quote) return { text, end: index + 1, closed: true }
    // Single/double quoted literals never span lines: an apostrophe in prose is not a literal.
    if (character === '\n') return { text: '', end: index, closed: false }
    if (character === '\\') {
      const cooked = cookEscape(source, index + 1)
      text += cooked.text
      index += cooked.length
      continue
    }
    text += character
  }
  return { text: '', end: source.length, closed: false }
}

/** Index of the `}` closing a template expression that starts right after `start`. */
function endOfExpression(source, start) {
  let depth = 1
  let index = start
  while (index < source.length) {
    const character = source[index]
    if (character === '/' && source[index + 1] === '/') { index = lineEnd(source, index); continue }
    if (character === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2)
      if (end === -1) return -1
      index = end + 2
      continue
    }
    if (character === "'" || character === '"') {
      const inner = readQuoted(source, index)
      if (!inner.closed) return -1
      index = inner.end
      continue
    }
    if (character === '`') {
      const inner = readTemplate(source, index)
      if (!inner.closed) return -1
      index = inner.end
      continue
    }
    if (character === '{') depth++
    else if (character === '}') {
      depth--
      if (depth === 0) return index
    }
    index++
  }
  return -1
}

function readTemplate(source, start) {
  let text = ''
  let index = start + 1
  let unresolved = false
  while (index < source.length) {
    const character = source[index]
    if (character === '`') return { text, end: index + 1, closed: true, unresolved }
    if (character === '\\') {
      const cooked = cookEscape(source, index + 1)
      text += cooked.text
      index += 1 + cooked.length
      continue
    }
    if (character === '$' && source[index + 1] === '{') {
      const end = endOfExpression(source, index + 2)
      if (end === -1) return { text, end: source.length, closed: false }
      // Expressions are deliberately opaque to this lexer. A hidden scripts
      // construction needs fallback even when another literal was resolved.
      if (SCRIPTS_MENTION.test(source.slice(index + 2, end))) unresolved = true
      text += PLACEHOLDER
      index = end + 1
      continue
    }
    text += character
    index++
  }
  return { text, end: source.length, closed: false }
}

/**
 * String and template literals of a JavaScript-like source, with comments and regular-expression
 * literals skipped. `complete` is false when an unterminated template may have hidden literals.
 */
function lexStringLiterals(source) {
  const pieces = []
  const comments = []
  let complete = true
  let last = ''
  let word = ''
  let index = 0
  while (index < source.length) {
    const character = source[index]
    const next = source[index + 1]
    if (character === '/' && next === '/') {
      const end = lineEnd(source, index)
      comments.push([index, end])
      index = end
      continue
    }
    if (character === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2)
      comments.push([index, end === -1 ? source.length : end + 2])
      index = end === -1 ? source.length : end + 2
      continue
    }
    if (character === '/' && (word ? REGEX_KEYWORDS.has(word) : REGEX_PRECEDERS.has(last))) {
      index = skipRegex(source, index)
      last = '/'
      word = ''
      continue
    }
    if (character === "'" || character === '"') {
      const literal = readQuoted(source, index)
      if (literal.closed) pieces.push({ text: literal.text, start: index, end: literal.end, template: false })
      index = literal.end
      last = character
      word = ''
      continue
    }
    if (character === '`') {
      const literal = readTemplate(source, index)
      if (literal.closed) pieces.push({ text: literal.text, start: index, end: literal.end, template: true })
      else complete = false
      if (literal.unresolved) complete = false
      index = literal.end
      last = character
      word = ''
      continue
    }
    if (/\s/.test(character)) { index++; continue }
    if (/[\w$]/.test(character)) word += character
    else { last = character; word = '' }
    index++
  }
  return { pieces, complete, comments }
}

function classifyToken(token, isDirectory) {
  token = path.posix.normalize(token)
  if (token === SCRIPTS_DIRECTORY || token === `${SCRIPTS_DIRECTORY}/`) return conservativeReference()
  if (DYNAMIC_CHARACTER.test(token)) {
    const first = token.search(DYNAMIC_CHARACTER)
    let last = token.length - 1
    while (!DYNAMIC_CHARACTER.test(token[last])) last--
    const prefix = token.slice(0, first)
    const suffix = token.slice(last + 1)
    if (suffix === '' && prefix === `${SCRIPTS_DIRECTORY}/`) return conservativeReference()
    return { kind: 'pattern', prefix, suffix }
  }
  if (token.endsWith('/')) return directoryReference(token)
  const lastSegment = token.slice(token.lastIndexOf('/') + 1)
  // `join(root, 'scripts', '__tests__')` names a directory that is joined file by file later.
  if (!lastSegment.includes('.') || isDirectory(token)) return directoryReference(`${token}/`)
  return { kind: 'exact', path: token }
}

/** Reference to scripts/ carried by one literal, following `join(root, 'scripts', ...)` chains. */
function scriptsReference(source, pieces, index, isDirectory) {
  const piece = pieces[index]
  const match = SCRIPTS_SEGMENT.exec(piece.text)
  if (!match) return null
  const start = match.index + match[0].length - SCRIPTS_DIRECTORY.length
  const before = piece.text.slice(0, start)
  if (/(?:^|\/)node_modules\//.test(before)) return null
  // `web/scripts/app.js` names another directory: keep the dependency, lose the precision.
  if (!RELATIVE_PREFIX.test(before) && !ROOTED_PREFIX.test(before)) return { ref: conservativeReference(), consumed: 0 }
  let token = pathToken(piece.text.slice(start))
  if (!token) return { ref: conservativeReference(), consumed: 0 }
  let consumed = 0
  if (token === SCRIPTS_DIRECTORY) {
    let previousEnd = piece.end
    while (pieces[index + consumed + 1]) {
      const next = pieces[index + consumed + 1]
      const gap = source.slice(previousEnd, next.start)
      if (!(consumed === 0 ? FIRST_SEPARATOR : NEXT_SEPARATOR).test(gap)) break
      token = pathToken(`${token}/${next.text}`)
      consumed++
      previousEnd = next.end
      if (!token || next.template) break
    }
    if (consumed === 0 || !token) return { ref: conservativeReference(), consumed: 0 }
  }
  // A literal prefix followed by computation is not an exact path. Do not let
  // another resolved reference in the same source suppress its fallback.
  const tail = source.slice(pieces[index + consumed].end)
  if (/^\s*(?:\+|,\s*[^'"`\s)\]])/.test(tail)) {
    return { ref: conservativeReference(), consumed }
  }
  const normalized = path.posix.normalize(token)
  // `scripts/../src/x.ts` leaves scripts/ and is not a script dependency.
  if (normalized === '.' || !insideScripts(normalized)) return null
  return { ref: classifyToken(normalized, isDirectory), consumed }
}

/** Reference relative to the directory of the script being scanned (imports, sibling helpers). */
function relativeReference(source, pieces, index, fileDirectory) {
  const piece = pieces[index]
  if (piece.template) return null
  const next = pieces[index + 1]
  const candidates = []
  if (next && !next.template && NEXT_SEPARATOR.test(source.slice(piece.end, next.start))) {
    candidates.push([`${piece.text}/${next.text}`, 1])
  }
  candidates.push([piece.text, 0])
  for (const [text, consumed] of candidates) {
    if (!RELATIVE_FILE_PATH.test(text) || !CODE_EXTENSION.test(text) || text.includes('//')) continue
    const resolved = path.posix.normalize(path.posix.join(fileDirectory, text))
    if (insideScripts(resolved) && resolved !== fileDirectory) return { ref: { kind: 'exact', path: resolved }, consumed }
  }
  return null
}

function literalReferences(source, fileDirectory, isDirectory) {
  const { pieces, complete } = lexStringLiterals(source)
  const refs = []
  for (let index = 0; index < pieces.length; index++) {
    const scripts = scriptsReference(source, pieces, index, isDirectory)
    if (scripts) {
      refs.push(scripts.ref)
      index += scripts.consumed
      continue
    }
    if (!fileDirectory) continue
    const relative = relativeReference(source, pieces, index, fileDirectory)
    if (relative) {
      refs.push(relative.ref)
      index += relative.consumed
    }
  }
  return { refs, complete }
}

const isRootedPrefix = (before) => before === '' || RELATIVE_PREFIX.test(before) || /^[./]+$/.test(before) || before.includes('$')

/** Raw scan for shell, Python and other non-JavaScript script sources. */
function rawReferences(source, fileDirectory, isDirectory) {
  // Drop whole-line comments, then fold shell variables and command substitutions and Python's
  // `"a" / "b"` path joins into plain separators: "$HERE/x.py" and "$(dirname "$0")/x.sh"
  // name files next to the script, like "./x.py".
  const text = source
    .replace(/^[ \t]*#.*/gm, '')
    .replace(/\$\{[^}]*\}|\$\([^)]*\)|\$[A-Za-z_][A-Za-z0-9_]*|\$[0-9@*#?!$-]/g, '.')
    .replace(/(["'])\s*\/\s*(["'])/g, '/')
  const refs = []
  for (const match of text.matchAll(RAW_SCRIPTS_PATH)) {
    const before = /[^\s"'`=(:|&;$]*$/.exec(text.slice(0, match.index))?.[0] ?? ''
    if (/node_modules/.test(before)) continue
    refs.push(isRootedPrefix(before) ? classifyToken(cleanToken(match[1]), isDirectory) : conservativeReference())
  }
  for (const match of text.matchAll(RAW_RELATIVE_PATH)) {
    const resolved = path.posix.normalize(path.posix.join(fileDirectory, match[1]))
    if (insideScripts(resolved)) refs.push({ kind: 'exact', path: resolved })
  }
  return { refs, complete: true }
}

function extractReferences(source, file, isDirectory) {
  const belowScripts = insideScripts(file)
  const extracted = JS_LIKE_EXTENSION.test(file)
    ? literalReferences(source, belowScripts ? path.posix.dirname(file) : null, isDirectory)
    : rawReferences(source, path.posix.dirname(file), isDirectory)
  const refs = []
  const seen = new Set()
  for (const ref of extracted.refs) {
    const key = `${ref.kind}:${ref.path ?? `${ref.prefix} * ${ref.suffix}`}`
    if (!seen.has(key)) {
      seen.add(key)
      refs.push(ref)
    }
  }
  // The source clearly mentions scripts/ in a way that could not be resolved (or the scan was
  // cut short): keep the dependency and drop the precision.
  if (!extracted.complete || (refs.length === 0 && SCRIPTS_MENTION.test(source))) {
    refs.push({ ...conservativeReference(), unresolved: true })
  }
  return refs
}

// ---------------------------------------------------------------------------
// Script path map
// ---------------------------------------------------------------------------

const isSkippedDirectory = (name) => name === 'node_modules' || name === 'dist' || name === 'build' || name === '__pycache__' || name === 'venv' || name.startsWith('.')

/** Every regular file below `<root>/<directory>`, repo-relative and POSIX, symlinks excluded. */
function listFilesBelow(absoluteRoot, directory) {
  const files = []
  const visit = (relativeDirectory) => {
    let entries
    try {
      entries = fs.readdirSync(path.join(absoluteRoot, relativeDirectory), { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const relative = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (!isSkippedDirectory(entry.name)) visit(relative)
      } else if (entry.isFile()) {
        files.push(relative)
      }
    }
  }
  visit(directory)
  return files.sort()
}

function readSource(absoluteRoot, file) {
  try {
    const absolute = path.join(absoluteRoot, file)
    if (fs.statSync(absolute).size > MAX_SOURCE_BYTES) return null
    return fs.readFileSync(absolute, 'utf8')
  } catch {
    return null
  }
}

/** Only source paths inside this checkout; do not traverse hidden/dependency or symlink trees. */
function localSourcePath(root, file) {
  const parts = file.split('/')
  if (!file || file.startsWith('../') || path.posix.isAbsolute(file) || parts.some(isSkippedDirectory)) return false
  let current = root
  for (const part of parts) {
    current = path.join(current, part)
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return false
    } catch (error) {
      // A deleted dependency still needs an edge, even though it cannot be scanned now.
      return error.code === 'ENOENT'
    }
  }
  return true
}

/** Mask Python comments and strings without erasing following statements. */
function pythonCode(source) {
  let code = ''
  let index = 0
  while (index < source.length) {
    const start = index
    const character = source[index]
    if (character === '#') {
      while (index < source.length && source[index] !== '\n') index++
    } else if (character === "'" || character === '"') {
      const delimiter = source.startsWith(character.repeat(3), index) ? character.repeat(3) : character
      index += delimiter.length
      while (index < source.length && !source.startsWith(delimiter, index)) {
        index += source[index] === '\\' ? 2 : 1
      }
      if (index < source.length) index += delimiter.length
      index = Math.min(index, source.length)
    } else {
      code += character
      index++
      continue
    }
    code += source.slice(start, index).replace(/[^\r\n]/g, ' ')
  }
  return code
}

/** Static local module edges complement the path literals of spawned scripts. */
function moduleReferences(root, source, file) {
  const refs = new Set()
  const directory = path.posix.dirname(file)
  const add = (candidate) => {
    const normalized = path.posix.normalize(candidate)
    if (localSourcePath(root, normalized)) refs.add(normalized)
  }
  if (JS_LIKE_EXTENSION.test(file)) {
    const { pieces, comments } = lexStringLiterals(source)
    // Comments are JS whitespace; preserve offsets and quoted/regex contents.
    let code = ''
    let previous = 0
    for (const [start, end] of comments) {
      code += source.slice(previous, start) + source.slice(start, end).replace(/[^\r\n]/g, ' ')
      previous = end
    }
    code += source.slice(previous)
    for (const piece of pieces) {
      if (piece.template || !piece.text.startsWith('.')) continue
      const before = code.slice(0, piece.start)
      if (!/(?:\bfrom\s*|\bimport\s*|\b(?:import|require)\s*\(\s*)$/.test(before)) continue
      const target = path.posix.normalize(path.posix.join(directory, piece.text))
      const extension = path.posix.extname(target)
      if (!extension) {
        for (const suffix of ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']) {
          add(target + suffix)
          add(target + '/index' + suffix)
        }
      } else if (JS_LIKE_EXTENSION.test(target)) {
        add(target)
        // TS source commonly imports its eventual JS output filename.
        const substitutions = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] }
        for (const suffix of substitutions[extension] ?? []) add(target.slice(0, -extension.length) + suffix)
      }
    }
  } else if (file.endsWith('.py')) {
    const modulePaths = (base, name) => {
      const segments = name.split('.').filter(Boolean)
      for (let i = 1; i <= segments.length; i++) add(path.posix.join(base, ...segments.slice(0, i), '__init__.py'))
      if (segments.length) add(path.posix.join(base, ...segments) + '.py')
    }
    const statements = pythonCode(source).replace(/\\\r?\n/g, ' ')
      .replace(/(\bfrom[ \t]+[.\w]+[ \t]+import[ \t]*\()([\s\S]*?)(\))/g,
        (_, start, names, end) => start + names.replace(/\r?\n/g, ' ') + end)
    for (const match of statements.matchAll(/(?:^|[;:])[ \t]*(?:import[ \t]+([^\n;]+)|from[ \t]+([.\w]+)[ \t]+import(?:[ \t]+|(?=\())([^\n;]+))/gm)) {
      if (match[1]) {
        for (const item of match[1].split(',')) {
          const name = item.trim().split(/\s+/)[0]
          if (!/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(name)) continue
          for (const base of new Set([directory, '.'])) modulePaths(base, name)
        }
      } else {
        const name = match[2]
        const dots = /^\.+/.exec(name)?.[0].length ?? 0
        const module = name.slice(dots)
        let relativeBase = directory
        for (let i = 1; i < dots; i++) relativeBase = path.posix.dirname(relativeBase)
        for (const base of dots ? [relativeBase] : new Set([directory, '.'])) {
          if (module) modulePaths(base, module)
          else add(path.posix.join(base, '__init__.py'))
          for (const item of match[3].replace(/[()]/g, '').split(',')) {
            const imported = item.trim().split(/\s+/)[0]
            if (/^[A-Za-z_]\w*$/.test(imported)) modulePaths(base, [module, imported].filter(Boolean).join('.'))
          }
        }
      }
    }
  }
  return [...refs].map((file) => ({ kind: 'exact', path: file }))
}

/**
 * Generates the script path supplement from CURRENT test/script sources and reachable local
 * modules. Nothing is stored: the map is rebuilt on every run.
 *
 * @param {string} root  repository root (absolute)
 * @param {string[]} testFiles  Vitest candidate test files (repo-relative POSIX, or absolute)
 * @returns {{ root: string, tests: Array<{ test: string, refs: object[] }>, testPaths: Set<string>,
 *             scripts: Array<{ path: string, refs: object[] }> }}
 */
export function generateScriptMap(root, testFiles) {
  const absoluteRoot = path.resolve(root)
  const isDirectory = (file) => {
    try {
      return fs.statSync(path.join(absoluteRoot, file)).isDirectory()
    } catch {
      return false
    }
  }
  const tests = [...new Set(testFiles.map((file) => toRepoPath(absoluteRoot, file)))].filter(Boolean).sort()
    .map((file) => {
      const source = readSource(absoluteRoot, file)
      // A candidate that cannot be read might reference anything below scripts/.
      if (source === null) return { test: file, refs: [{ ...conservativeReference(), unresolved: true }] }
      return { test: file, refs: extractReferences(source, file, isDirectory) }
    })
  // Start with scripts, then visit only local modules reachable from them, once each.
  const pending = listFilesBelow(absoluteRoot, SCRIPTS_DIRECTORY)
  const queued = new Set(pending)
  const scripts = []
  for (let index = 0; index < pending.length; index++) {
    const file = pending[index]
    if (!localSourcePath(absoluteRoot, file)) continue
    const source = readSource(absoluteRoot, file)
    if (source === null) continue
    const refs = [...extractReferences(source, file, isDirectory), ...moduleReferences(absoluteRoot, source, file)]
    scripts.push({ path: file, refs })
    for (const ref of refs) {
      if (ref.kind !== 'exact' || queued.has(ref.path) || !CODE_EXTENSION.test(ref.path) || !localSourcePath(absoluteRoot, ref.path)) continue
      queued.add(ref.path)
      pending.push(ref.path)
    }
  }
  return { root: absoluteRoot, tests, testPaths: new Set(tests.map((entry) => entry.test)), scripts }
}

function referenceMatches(ref, target) {
  if (ref.kind === 'exact') return ref.path === target
  if (ref.kind === 'pattern') {
    return target.startsWith(ref.prefix) && target.endsWith(ref.suffix) && target.length >= ref.prefix.length + ref.suffix.length
  }
  // An extensionless path may name a deleted executable, whose old type can no
  // longer be inspected. Keep both that exact path and directory descendants.
  if (ref.kind === 'directory') return target === ref.path.slice(0, -1) || target.startsWith(ref.path)
  return insideScripts(target) // conservative references cover scripts/** only
}

/**
 * The changed file plus every script that reaches it through specific script-to-script
 * references (a helper regression must reach the tests of its callers).
 */
function dependentScripts(map, changedFile) {
  const targets = [changedFile]
  const seen = new Set(targets)
  for (let index = 0; index < targets.length; index++) {
    for (const script of map.scripts) {
      if (seen.has(script.path)) continue
      const references = script.refs.some((ref) => ref.kind !== 'conservative' && referenceMatches(ref, targets[index]))
      if (!references) continue
      seen.add(script.path)
      targets.push(script.path)
    }
  }
  return targets
}

/** A file that looks like an executable script: a code extension, or no extension and executable. */
function isScriptLike(absoluteRoot, file) {
  if (CODE_EXTENSION.test(file)) return true
  if (path.posix.extname(file) !== '') return false
  try {
    return (fs.statSync(path.join(absoluteRoot, file)).mode & 0o111) !== 0
  } catch {
    return false
  }
}

function hitLabel(ref, target, changedFile) {
  if (ref.kind === 'conservative') return 'scripts/**'
  const via = target === changedFile ? '' : ` (changed: ${changedFile})`
  if (ref.kind === 'pattern') return `${ref.prefix}…${ref.suffix}${via}`
  return `${ref.path}${via}`
}

/**
 * Tests reached by changed scripts or their local source-module dependencies.
 *
 * @returns {Array<{ test: string, hits: Array<{ kind: string, labels: string[] }> }>}
 */
export function selectScriptTestsWithReasons(map, changedFiles) {
  const changed = [...new Set(changedFiles.map((file) => toRepoPath(map.root, file).replace(/\/+$/, '')))]
    .filter(Boolean)
  const hits = new Map()
  const record = (test, kind, label) => {
    const kinds = hits.get(test) ?? new Map()
    const labels = kinds.get(kind) ?? new Set()
    labels.add(label)
    kinds.set(kind, labels)
    hits.set(test, kinds)
  }
  for (const file of changed) {
    const targets = dependentScripts(map, file)
    let mapped = false
    for (const entry of map.tests) {
      for (const target of targets) {
        for (const ref of entry.refs) {
          if (!referenceMatches(ref, target)) continue
          if (ref.kind !== 'conservative') mapped = true
          record(entry.test, ref.kind, hitLabel(ref, target, file))
        }
      }
    }
    // A changed script that no test references specifically may feed any test that touches
    // scripts/ through a construction this map cannot see.
    if (insideScripts(file) && !mapped && !map.testPaths.has(file) && isScriptLike(map.root, file)) {
      for (const entry of map.tests) {
        if (entry.refs.length > 0) record(entry.test, 'unmapped', `${file} is not referenced by any test`)
      }
    }
  }
  return [...hits]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([test, kinds]) => ({ test, hits: [...kinds].map(([kind, labels]) => ({ kind, labels: [...labels].sort() })) }))
}

/** Test files selected by changed scripts or reachable local modules (repo-relative paths). */
export function selectScriptTests(map, changedFiles) {
  return selectScriptTestsWithReasons(map, changedFiles).map((entry) => entry.test)
}

// ---------------------------------------------------------------------------
// Child processes: argument arrays only, never a shell
// ---------------------------------------------------------------------------

const activeChildren = new Set()
let signalHandlersInstalled = false
let forwardedSignal = null

function signalChild(child, signal) {
  if (!Number.isInteger(child.pid) || child.pid <= 0) return
  try {
    if (process.platform === 'win32') child.kill(signal)
    else process.kill(-child.pid, signal) // Only our own detached process group.
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
}

// The supplied cwd owns selection, even inside a hook or a linked worktree.
// Clear overrides for both our Git calls and Vitest's internal Git calls.
function repositoryEnvironment(source = process.env) {
  const environment = { ...source, GIT_OPTIONAL_LOCKS: '0' }
  for (const key of Object.keys(environment)) {
    if (key.startsWith('GIT_') && key !== 'GIT_OPTIONAL_LOCKS') delete environment[key]
  }
  return environment
}

/** Forwards interruptions to the running child and reports them instead of a test result. */
function installSignalHandlers() {
  if (signalHandlersInstalled) return
  signalHandlersInstalled = true
  for (const [signal, exitCode] of Object.entries(SIGNAL_EXIT_CODES)) {
    process.on(signal, () => {
      const running = [...activeChildren].filter((child) => child.exitCode === null && child.signalCode === null)
      if (running.length === 0) process.exit(exitCode)
      forwardedSignal = signal
      for (const child of running) {
        signalChild(child, signal)
        // A child that ignores the signal must not outlive this command.
        const forceKill = setTimeout(() => signalChild(child, 'SIGKILL'), 10_000)
        forceKill.unref()
        child.once('close', () => clearTimeout(forceKill))
      }
    })
  }
}

function write(sink, chunk) {
  try {
    if (typeof sink === 'number') fs.writeSync(sink, chunk)
    else sink.write(chunk)
  } catch {
    // A closed output stream must not hide the real outcome.
  }
}

/**
 * @returns {Promise<{ code: number|null, signal: string|null, stdout: Buffer, errors: string,
 *                     interrupted: string|null }>}
 */
export function execFile(command, args, { cwd, env, input, capture = true, stdout, stderr, timeoutMs = 180_000 }) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new UsageError('A positive subprocess deadline is required.')
  installSignalHandlers()
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(command, args, {
        cwd,
        env: repositoryEnvironment(env),
        detached: process.platform !== 'win32',
        // Selection steps never read the terminal; the test run inherits the caller's output.
        stdio: [input === undefined ? 'ignore' : 'pipe', capture ? 'pipe' : stdout, 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      reject(error)
      return
    }
    activeChildren.add(child)
    const chunks = []
    let errors = ''
    let timedOut = false
    let forceKill
    const deadline = setTimeout(() => {
      timedOut = true
      errors += `Subprocess deadline exceeded after ${timeoutMs}ms.\n`
      signalChild(child, 'SIGTERM')
      forceKill = setTimeout(() => signalChild(child, 'SIGKILL'), 10_000)
      forceKill.unref()
    }, timeoutMs)
    deadline.unref()
    child.stdout?.on('data', (chunk) => chunks.push(chunk))
    child.stderr?.on('data', (chunk) => {
      errors = (errors + chunk.toString()).slice(-4000)
      write(stderr, chunk)
    })
    child.stdin?.on('error', () => {})
    if (input !== undefined) child.stdin.end(input)
    const finish = (settle) => {
      // A leader can exit while a descendant ignores TERM and closes its pipes.
      // Finish termination of our group before cancelling the escalation timer.
      if (timedOut || forwardedSignal) signalChild(child, 'SIGKILL')
      clearTimeout(deadline)
      clearTimeout(forceKill)
      activeChildren.delete(child)
      settle()
    }
    child.once('error', (error) => finish(() => reject(error)))
    child.once('close', (code, signal) => finish(() => {
      const interrupted = forwardedSignal
      forwardedSignal = null
      resolve({ code: timedOut ? 124 : code, signal, stdout: Buffer.concat(chunks), errors, interrupted, timedOut })
    }))
  })
}

/** Runs a selection step and turns every non-zero outcome into a visible, fatal error. */
async function runChecked(command, args, settings, purpose) {
  let result
  try {
    result = await execFile(command, args, settings)
  } catch (error) {
    throw new SelectionError(`${purpose}: ${command} could not be started (${error.message}).`)
  }
  if (result.interrupted) throw new InterruptedError(result.interrupted)
  if (result.code !== 0) {
    const outcome = result.code === null ? `signal ${result.signal}` : `exit code ${result.code}`
    const details = result.errors.trim() ? `\n${result.errors.trim()}\n` : ''
    throw new SelectionError(`${purpose}: ${command} ${args.join(' ')} ended with ${outcome}.${details}`)
  }
  return result
}

// ---------------------------------------------------------------------------
// Git: changed file names
// ---------------------------------------------------------------------------

const git = (root, args) => runChecked('git', args, { cwd: root, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }, 'Git')

/**
 * Committed changes since `reference` plus staged, unstaged and untracked changes.
 * @returns {Promise<{ changed: string[], commit: string }>} repo-relative POSIX paths
 */
export async function gitChangedFiles(root, reference) {
  const revision = `${reference}^{commit}`
  let commit
  try {
    commit = (await git(root, ['rev-parse', '--verify', '--end-of-options', revision])).stdout.toString('utf8').trim()
  } catch (error) {
    throw new SelectionError(`Invalid --base ${JSON.stringify(reference)}: it does not resolve to a commit in ${root}.\n${error.message}`)
  }
  if (!/^[0-9a-f]{7,64}$/.test(commit)) {
    throw new SelectionError(`Invalid --base ${JSON.stringify(reference)}: git rev-parse --verify --end-of-options ${JSON.stringify(revision)} answered ${JSON.stringify(commit)}.`)
  }
  // git prints paths relative to the repository top level; make them relative to the root.
  const prefix = (await git(root, ['rev-parse', '--show-prefix'])).stdout.toString('utf8').trim()
  // --no-renames: both sides of a rename appear; --no-ext-diff/--no-textconv: no external tools.
  const diff = ['--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv']
  const outputs = [
    await git(root, ['diff', ...diff, `${commit}...HEAD`]),
    await git(root, ['diff', '--cached', ...diff]),
    await git(root, ['diff', ...diff]),
    await git(root, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]
  const changed = new Set()
  for (const output of outputs) {
    for (const entry of output.stdout.toString('utf8').split('\0')) {
      if (entry && (!prefix || entry.startsWith(prefix))) changed.add(toRepoPath(root, prefix ? entry.slice(prefix.length) : entry))
    }
  }
  return { changed: [...changed].sort(), commit }
}

function isDirectoryPath(absolute) {
  try {
    return fs.statSync(absolute).isDirectory()
  } catch {
    return false
  }
}

/** Explicit `--related` inputs: files as given, directories expanded to the files below them. */
export function relatedInputPaths(root, inputs) {
  const absoluteRoot = path.resolve(root)
  const files = new Set()
  for (const input of inputs) {
    const absolute = path.resolve(absoluteRoot, input)
    if (isDirectoryPath(absolute)) {
      for (const file of listFilesBelow(absoluteRoot, toRepoPath(absoluteRoot, absolute))) files.add(file)
    } else {
      files.add(toRepoPath(absoluteRoot, absolute))
    }
  }
  return [...files].sort()
}

// ---------------------------------------------------------------------------
// Vitest: candidate list and import-graph selection (listing never executes test modules)
// ---------------------------------------------------------------------------

function vitestEntry(root) {
  const entry = path.join(root, 'node_modules', 'vitest', 'vitest.mjs')
  if (!fs.existsSync(entry)) {
    throw new SelectionError(`Vitest is not installed at ${path.join('node_modules', 'vitest', 'vitest.mjs')} below ${root}. Run npm install; this command never downloads packages.`)
  }
  return entry
}

/**
 * Validates the output of `vitest list --filesOnly --json`: a JSON array whose items are file
 * names (Vitest 3) or objects with a `file` name (Vitest 4).
 */
export function parseFileList(stdout) {
  const text = stdout.toString('utf8').trim()
  let data
  try {
    data = JSON.parse(text)
  } catch {
    try {
      // Vitest may print log lines around the document; retry on the outermost JSON array.
      data = JSON.parse(text.slice(text.indexOf('['), text.lastIndexOf(']') + 1))
    } catch {
      data = undefined
    }
  }
  if (!Array.isArray(data)) {
    throw new SelectionError(`Vitest did not return a JSON array of test files. Output: ${excerpt(text, 300) || '(empty)'}`)
  }
  return data.map((item) => {
    const file = typeof item === 'string' ? item : item && typeof item.file === 'string' ? item.file : null
    if (!file || !file.trim()) {
      throw new SelectionError(`Vitest returned an unexpected test file entry (${describe(item)}); expected a file name or an object with a "file" string.`)
    }
    return file
  })
}

/** `node node_modules/vitest/vitest.mjs list [--changed=<commit>] --filesOnly --json` */
async function vitestList(context, extraArguments, purpose) {
  const args = [context.entry, 'list', ...extraArguments, '--filesOnly', '--json']
  const result = await runChecked(process.execPath, args, { cwd: context.root, stderr: context.stderr }, purpose)
  return parseFileList(result.stdout).map((file) => context.repoPath(file))
}

/**
 * Vitest 4 has no list-only CLI syntax for explicit paths: `vitest list --related` is rejected
 * (`related` is not a registered option) and `vitest related` always executes tests. The same
 * selection is therefore computed through the public `vitest/node` API in a short-lived child.
 */
const RELATED_GRAPH_HELPER = `
import { pathToFileURL } from 'node:url'

const payload = JSON.parse(await new Promise((resolve, reject) => {
  let text = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => { text += chunk })
  process.stdin.on('end', () => resolve(text))
  process.stdin.on('error', reject)
}))
try {
  const { createVitest } = await import(pathToFileURL(payload.vitestNode).href)
  // Same state as "vitest list": modules are transformed, never collected or executed.
  const vitest = await createVitest('test', { root: payload.root, watch: false, run: true, related: payload.related, passWithNoTests: true }, undefined, { stdout: process.stderr, stderr: process.stderr })
  try {
    const specifications = await vitest.getRelevantTestSpecifications()
    if (process.exitCode) throw new Error('Vitest stopped with exit code ' + process.exitCode + ' before the selection was computed')
    process.stdout.write(JSON.stringify(specifications.map((specification) => specification.moduleId)))
  } finally {
    await vitest.close()
  }
} catch (error) {
  process.stderr.write(String((error && error.stack) || error) + '\\n')
  process.exitCode = 1
}
if (process.exitCode) setTimeout(() => process.exit(process.exitCode), 5000).unref()
`

function vitestNodeEntry(root, entry) {
  let resolved
  try {
    resolved = createRequire(path.join(root, 'package.json')).resolve('vitest/node')
  } catch (error) {
    throw new SelectionError(`Cannot resolve the Vitest Node API ("vitest/node") needed by --related below ${root}: ${error.message}`)
  }
  // Compare real paths: node_modules/vitest is often a symlink (workspaces, fixtures).
  const relative = path.relative(canonicalPath(path.dirname(entry)), canonicalPath(resolved))
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new SelectionError(`"vitest/node" resolves to ${resolved}, which is not the package providing ${entry}.`)
  }
  return resolved
}

async function vitestRelated(context, absolutePaths) {
  const payload = JSON.stringify({ vitestNode: vitestNodeEntry(context.root, context.entry), root: context.realRoot, related: absolutePaths })
  const result = await runChecked(
    process.execPath,
    ['--input-type=module', '--eval', RELATED_GRAPH_HELPER],
    { cwd: context.root, input: payload, stderr: context.stderr },
    'Selecting the tests related to the given paths',
  )
  return parseFileList(result.stdout).map((file) => context.repoPath(file))
}

// ---------------------------------------------------------------------------
// Selection and report
// ---------------------------------------------------------------------------

const SCRIPT_REASON_NAMES = { exact: 'exact', pattern: 'template', directory: 'directory', unmapped: 'unmapped', conservative: 'conservative' }
const SCRIPT_REASON_ORDER = ['exact', 'pattern', 'directory', 'unmapped', 'conservative']

function summarize(items, limit = 20) {
  return `${items.slice(0, limit).join(', ')}${items.length > limit ? ` … (+${items.length - limit} more)` : ''}`
}

function formatReasons(reasons) {
  const tags = []
  if (reasons.graph) tags.push('graph')
  for (const kind of SCRIPT_REASON_ORDER) {
    const labels = reasons.script.get(kind)
    if (!labels) continue
    tags.push(`script:${SCRIPT_REASON_NAMES[kind]} ${summarize(labels, 3)}`)
  }
  if (reasons.changedTest) tags.push('changed-test')
  return tags.join(', ')
}

export function selectionReport({ header, changed, candidateCount, selection }) {
  const lines = [`${header}: ${changed.length} changed file(s), ${candidateCount} candidate test file(s).`]
  lines.push(`Changed files: ${changed.length ? summarize(changed) : '(none)'}`)
  if (selection.size === 0) {
    lines.push(`No tests selected: none of the ${candidateCount} candidate test file(s) is affected by the ${changed.length} changed file(s).`)
    lines.push('Nothing was run - in particular the full test suite was NOT started.')
    return lines.join('\n')
  }
  let graph = 0
  let script = 0
  let changedTests = 0
  for (const reasons of selection.values()) {
    if (reasons.graph) graph++
    if (reasons.script.size > 0) script++
    if (reasons.changedTest) changedTests++
  }
  lines.push(`Selected ${selection.size} test file(s) (${graph} graph, ${script} script, ${changedTests} changed-test):`)
  for (const [file, reasons] of [...selection].sort(([left], [right]) => left.localeCompare(right))) {
    lines.push(`  ${file}  ${formatReasons(reasons)}`)
  }
  return lines.join('\n')
}

/** Real path of a file that may not exist any more (deleted inputs stay addressable). */
function canonicalPath(absolute) {
  try {
    return fs.realpathSync(absolute)
  } catch {
    const parent = path.dirname(absolute)
    return parent === absolute ? absolute : path.join(canonicalPath(parent), path.basename(absolute))
  }
}

async function selectAffected(options, { root, stdout, stderr }) {
  const context = { root, stdout, stderr, entry: vitestEntry(root), realRoot: canonicalPath(root) }
  // Vitest reports real absolute paths; prefer the plain root and fall back when it is a symlink.
  context.repoPath = (file) => {
    const relative = toRepoPath(root, file)
    return relative.startsWith('../') ? toRepoPath(context.realRoot, file) : relative
  }

  let changed
  let commit = ''
  if (options.mode === 'base') {
    // Fail fast on an invalid base before Vitest is started.
    ;({ changed, commit } = await gitChangedFiles(root, options.base))
  } else {
    changed = relatedInputPaths(root, options.related)
  }
  const candidates = await vitestList(context, [], 'Listing the candidate test files')
  const graph = options.mode === 'base'
    ? await vitestList(context, [`--changed=${commit}`], 'Selecting the tests affected by the changes')
    : await vitestRelated(context, changed.map((file) => canonicalPath(path.resolve(root, file))))

  const candidateSet = new Set(candidates)
  const selection = new Map()
  const reasonsFor = (file) => {
    let reasons = selection.get(file)
    if (!reasons) {
      reasons = { graph: false, script: new Map(), changedTest: false }
      selection.set(file, reasons)
    }
    return reasons
  }
  for (const file of graph) {
    candidateSet.add(file)
    reasonsFor(file).graph = true
  }
  // The script path supplement is generated from the current source of every candidate.
  for (const entry of selectScriptTestsWithReasons(generateScriptMap(root, candidates), changed)) {
    const reasons = reasonsFor(entry.test)
    for (const hit of entry.hits) {
      reasons.script.set(hit.kind, [...new Set([...(reasons.script.get(hit.kind) ?? []), ...hit.labels])].sort())
    }
  }
  for (const file of changed) {
    if (candidateSet.has(file)) reasonsFor(file).changedTest = true
  }

  const header = options.mode === 'base'
    ? `test:affected: --base ${options.base} (resolved ${commit.slice(0, 12)})`
    : `test:affected: --related ${summarize(options.related, 3)}`
  write(stdout, `${selectionReport({ header, changed, candidateCount: candidateSet.size, selection })}\n`)

  // An empty selection is a valid result: never fall through to a no-filter (full) run.
  if (selection.size === 0 || options.list) return 0

  const files = [...selection.keys()].sort()
  // Vitest filters are case-insensitive substrings of the test path. The "./" prefix keeps a
  // dash-leading file name from becoming an option; "--" would make Vitest ignore the filters.
  const args = [context.entry, 'run', '--maxWorkers=1', ...files.map((file) => `./${file}`)]
  write(stdout, `Running: node ${path.join('node_modules', 'vitest', 'vitest.mjs')} run --maxWorkers=1 (${files.length} file filter(s)).\n`)
  let result
  try {
    result = await execFile(process.execPath, args, { cwd: root, capture: false, stdout, stderr, timeoutMs: 30 * 60_000 })
  } catch (error) {
    throw new SelectionError(`Could not start Vitest: ${error.message}`)
  }
  if (result.interrupted) return SIGNAL_EXIT_CODES[result.interrupted]
  if (result.timedOut) write(stderr, result.errors)
  if (result.code !== null) return result.code
  return SIGNAL_EXIT_CODES[result.signal] ?? 1
}

// ---------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------

const USAGE = [
  'Usage: npm run test:affected -- [--base <REF>] [--list]',
  '       npm run test:affected -- --related <PATH>... [--list]',
].join('\n')

const HELP_TEXT = `${USAGE}

Selects the tests affected by a change and runs them once with the local Vitest.
Inner development loop only - the full test suite (npm test) stays mandatory
before an upstream PR.

Options:
  --base <REF>        Tests affected by committed changes since REF (everything on HEAD
                      since the merge base of REF and HEAD) plus staged, unstaged and
                      untracked changes. Default: HEAD (working-tree changes only).
  --related <PATH>... Tests related to explicit files or directories instead of Git
                      changes. Paths are relative to the repository root. Mutually
                      exclusive with --base.
  --list              Print the selection without running any test.
  --help, -h          Show this help.

Selection = graph (Vitest import graph) + script (tests referencing changed files below
scripts/, generated from the current test sources) + changed-test (changed test files).

Other Vitest options are not forwarded: none of them may silently change the root, the
configuration or the selection. Exit codes: 0 on success or when nothing is selected, 1
when Git or Vitest fails or tests fail (the Vitest exit code is propagated), 2 for a
usage error, 128+signal when interrupted.

Subprocess deadlines: 180 seconds per Git/discovery step, 30 minutes for the
selected test run (exit 124 on deadline). A deadline never counts as test success.

Details: docs/test-affected.md
`

/** @returns {{ mode: 'base'|'related', base: string, related: string[], list: boolean, help: boolean }} */
export function parseArguments(argv) {
  const options = { mode: 'base', base: 'HEAD', baseExplicit: false, related: [], list: false, help: false }
  let collectingRelated = false
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]
    if (argument === '--help' || argument === '-h') return { ...options, help: true }
    if (argument === '--list') {
      options.list = true
      continue
    }
    if (argument === '--base' || argument.startsWith('--base=')) {
      if (collectingRelated) throw new UsageError('--base and --related are mutually exclusive.')
      if (options.baseExplicit) throw new UsageError('--base may be given only once.')
      const value = argument === '--base' ? argv[++index] : argument.slice('--base='.length)
      if (!value || value.startsWith('-')) throw new UsageError('--base needs a commit, tag or branch, for example: --base HEAD~1')
      options.base = value
      options.baseExplicit = true
      continue
    }
    if (argument === '--related') {
      if (options.baseExplicit) throw new UsageError('--base and --related are mutually exclusive.')
      collectingRelated = true
      continue
    }
    if (collectingRelated && !argument.startsWith('-')) {
      options.related.push(argument)
      continue
    }
    if (collectingRelated) {
      // Only options are collected after --related; a path is never allowed to become one.
      throw new UsageError(`Unknown option ${argument} after --related (a path starting with a dash is written as ./${argument}).`)
    }
    throw new UsageError(argument.startsWith('-')
      ? `Unknown option ${argument}.`
      : `Unexpected argument ${JSON.stringify(argument)}: tests are selected automatically; pass --related <PATH>... for explicit paths.`)
  }
  if (collectingRelated) {
    if (options.related.length === 0) throw new UsageError('--related needs at least one path.')
    options.mode = 'related'
  }
  return options
}

/**
 * Runs the command. Resolves with the exit code; output goes to the given sinks (streams or
 * file descriptors) so that tests can capture it without touching the real standard streams.
 */
export async function runCli(argv, io = {}) {
  const root = path.resolve(io.cwd ?? process.cwd())
  const stdout = io.stdout ?? process.stdout
  const stderr = io.stderr ?? process.stderr
  try {
    const options = parseArguments(argv)
    if (options.help) {
      write(stdout, HELP_TEXT)
      return 0
    }
    return await selectAffected(options, { root, stdout, stderr })
  } catch (error) {
    if (error instanceof UsageError) {
      write(stderr, `test:affected: ${error.message}\n\n${USAGE}\n`)
      return 2
    }
    if (error instanceof InterruptedError) {
      write(stderr, `test:affected: ${error.message}; no further step was run.\n`)
      return SIGNAL_EXIT_CODES[error.signal]
    }
    write(stderr, `test:affected: ${error instanceof SelectionError ? error.message : (error?.stack ?? String(error))}\n`)
    return 1
  } finally {
    write(stdout, `${BANNER}\n`)
  }
}

function isEntryPoint() {
  if (!process.argv[1]) return false
  try {
    return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isEntryPoint()) {
  runCli(process.argv.slice(2)).then(
    (code) => { process.exitCode = code },
    (error) => {
      process.stderr.write(`test:affected: ${error?.stack ?? error}\n`)
      process.exitCode = 1
    },
  )
}
