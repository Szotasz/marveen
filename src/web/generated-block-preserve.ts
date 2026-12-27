import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { atomicWriteFileSync } from './atomic-write.js'
import { STORE_DIR } from '../config.js'
import { logger } from '../logger.js'

// GENBLOCKHAND1013. The ensure*Section passes replace a whole
// `<!-- BEGIN GENERATED: x -->...<!-- END GENERATED: x -->` block with the
// template on every boot/respawn. A line a human (or the main agent) writes
// INSIDE such a block was silently dropped by the next replace: measured
// 2026-10-13 15:08:03.108, the dashboard boot's ensureEvidenceSection(MAIN)
// removed a rule line, which had been added inside the evidence-rule block (the
// "Tények és találgatás" section reads like ordinary prose, nothing on screen
// says the paragraph is generated).
//
// The guard: every block body the generator writes (or finds already current)
// is recorded in store/generated-blocks.json. Before a replace, a body that is
// NOT the recorded one has been edited by hand. Its hand-written lines are the
// lines that are not in the RECORDED generated body, compared in order (not as
// a set, so a hand line equal to a template line, or a hand-written code fence,
// is kept); they are moved right after the END marker, so they survive outside
// the block and every later replace. Because the comparison is against the
// recorded body, not the new one, a template change or a switch to a shorter
// body never copies old generated lines out of the block, also when the block
// holds a hand-written line. A body equal to the recorded one is pure generator
// output and is replaced as before.
//
// The store holds every generated body: about 34 KB for one sub-agent's
// CLAUDE.md (15 blocks), so roughly 0.6 MB of JSON for a fleet of ~17 files,
// rewritten when any block changes (an estimate from one file, not measured
// fleet-wide).
//
// An older store that kept only a hash that no longer matches: the hand edit is
// certain but the generated text unknown, so the old body's lines missing from
// the new one are moved out as before (once; the pass then records the body).
// Rather a spilled template line than a dropped hand line.
//
// With NO record at all (the first pass after this guard shipped, a store that
// was reset) the generated text is unknown. Then the lines are rescued only when the old
// body is the new template with lines inserted (the 2026-10-13 case); a body
// that also lacks template lines is a stale template and is replaced, but the
// dropped lines go to a WARN in the log, never silently.

const RECORD_FILE = 'generated-blocks.json'

// A record is the generated body; an older store holds only its hash (a string).
type Recorded = string | { body: string }
type Records = Record<string, Record<string, Recorded>>

function sha(body: string): string {
  return createHash('sha256').update(body).digest('hex').slice(0, 32)
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function blockRe(name: string): RegExp {
  const n = escapeRe(name)
  return new RegExp(`(<!-- BEGIN GENERATED: ${n}(?:\\s[^\\n]*?)?-->)([\\s\\S]*?)(<!-- END GENERATED: ${n} -->)`)
}

/** The text between the BEGIN and END marker of block `name`, or null. */
export function generatedBlockBody(text: string, name: string): string | null {
  const m = blockRe(name).exec(text)
  return m ? m[2] : null
}

export const SHARED_RULES_BLOCK = 'shared-rules'

/** Rules no operator text stands for: these sections stay, whatever the replaces line says. */
export const NEVER_REPLACED: readonly string[] = [
  'autonomy-wiring', 'system-directive-auth', 'fleet-auth', 'evidence-rule', 'memory-search-label', 'mcp-list-channel',
]

/** The names on the `<!-- replaces: id, id -->` line of a shared rules text. */
export function replacesIds(body: string): string[] {
  return /^<!-- replaces: (.+) -->$/m.exec(body)?.[1].split(/[\s,]+/) ?? []
}

/** True when the shared-rules block of `text` stands for block `name`: named there, and not one that never is. */
export function sharedRulesReplace(text: string, name: string): boolean {
  return !NEVER_REPLACED.includes(name) && replacesIds(generatedBlockBody(text, SHARED_RULES_BLOCK) ?? '').includes(name)
}

/** Exactly this text of the block stands in the CLAUDE-details.md beside `path` (an older one is not the rule in force). */
function inDetailsFile(path: string, name: string, body: string | null): boolean {
  try {
    return generatedBlockBody(readFileSync(join(dirname(path), 'CLAUDE-details.md'), 'utf-8'), name) === body && body !== null
  } catch {
    return false
  }
}

export function withoutBlock(text: string, name: string): string {
  const m = blockRe(name).exec(text)
  if (!m) return text
  return [text.slice(0, m.index).trimEnd(), text.slice(m.index + m[0].length).trim()].filter(Boolean).join('\n\n') + '\n'
}

/** Non-blank lines of `oldBody` that `newBody` does not contain, in order;
 *  a blank line in the result separates runs that were not adjacent. */
export function handLines(oldBody: string, newBody: string): string[] {
  const keep = new Set(newBody.split('\n').map(l => l.trimEnd()))
  const out: string[] = []
  let gap = false
  for (const line of oldBody.split('\n')) {
    const t = line.trimEnd()
    if (t.trim() === '' || keep.has(t)) { gap = out.length > 0; continue }
    if (gap) out.push('')
    out.push(t)
    gap = false
  }
  return out
}

/** For each closing code-fence line of `lines`, the index of the line that opened it (CommonMark-lite: an opener
 *  is ``` or ~~~ with any info string; it closes on a bare fence of the same character, at least as long).
 *  A fence still open at the end has no closer. */
function fenceClosers(lines: string[]): Map<number, number> {
  const closers = new Map<number, number>()
  let open: { at: number; ch: string; len: number } | null = null
  lines.forEach((line, i) => {
    const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(line)
    if (!m) return
    if (open === null) open = { at: i, ch: m[1][0], len: m[1].length }
    else if (m[2].trim() === '' && m[1][0] === open.ch && m[1].length >= open.len) { closers.set(i, open.at); open = null }
  })
  return closers
}

/** Indexes of `A` not matched to `B`. Over all longest common subsequences, the one that (1) splits the fewest
 *  code fences of `A` (opener and closer on different sides: a moved snippet would read broken), then (2) has
 *  the fewest hand runs; ties: generated lines matched as early as possible. One DP over (i, j, side of the
 *  previous line, side of the open fence's opener), O(n*m) like the LCS table itself. */
function alignHand(A: string[], B: string[]): Set<number> {
  const n = A.length
  const m = B.length
  const W = m + 1
  // lcs[i*W+j] = LCS length of A[i..] and B[j..]
  const lcs = new Int32Array((n + 1) * W)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * W + j] = A[i] === B[j] ? lcs[(i + 1) * W + j + 1] + 1 : Math.max(lcs[(i + 1) * W + j], lcs[i * W + j + 1])
    }
  }
  const closers = fenceClosers(A)
  const openers = new Set(closers.values())
  // A split fence outweighs any number of extra hand runs (at most n runs). State s = prev * 2 + fence side;
  // side 0 = generated, 1 = hand; the line before the first is generated.
  const SPLIT = n + 1
  const at = (i: number, j: number, s: number) => (i * W + j) * 4 + s
  const cost = new Int32Array((n + 1) * W * 4)
  const canMatch = (i: number, j: number) => j < m && A[i] === B[j] && lcs[i * W + j] === lcs[(i + 1) * W + j + 1] + 1
  const canSkipB = (i: number, j: number) => j < m && lcs[i * W + j + 1] === lcs[i * W + j]
  const canHand = (i: number, j: number) => lcs[(i + 1) * W + j] === lcs[i * W + j]
  // cost of putting A[i] on `side` from state s, and the state after it
  const step = (i: number, s: number, side: number): [number, number] => {
    const prev = s >> 1
    const fence = s & 1
    let c = side === 1 && prev === 0 ? 1 : 0
    if (closers.has(i) && fence !== side) c += SPLIT
    return [c, side * 2 + (openers.has(i) ? side : fence)]
  }
  const via = (i: number, j: number, s: number, side: number) => {
    const [c, next] = step(i, s, side)
    return c + cost[at(i + 1, side === 0 ? j + 1 : j, next)]
  }
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m; j >= 0; j--) {
      for (let s = 0; s < 4; s++) {
        let best = Number.MAX_SAFE_INTEGER
        if (canMatch(i, j)) best = Math.min(best, via(i, j, s, 0))
        if (canSkipB(i, j)) best = Math.min(best, cost[at(i, j + 1, s)])
        if (canHand(i, j)) best = Math.min(best, via(i, j, s, 1))
        cost[at(i, j, s)] = best
      }
    }
  }
  const hand = new Set<number>()
  let i = 0
  let j = 0
  let s = 0
  while (i < n) {
    const best = cost[at(i, j, s)]
    if (canMatch(i, j) && via(i, j, s, 0) === best) { s = step(i, s, 0)[1]; i++; j++ }
    else if (canSkipB(i, j) && cost[at(i, j + 1, s)] === best) j++
    else { hand.add(i); s = step(i, s, 1)[1]; i++ }
  }
  return hand
}

/** Non-blank lines of `oldBody` that are not part of `generatedBody`, compared
 *  in order: a longest common subsequence of the non-blank lines, so a hand line
 *  equal to a generated line (a repeated line, a code fence) is still a hand
 *  line. Among the longest ones the alignment that splits no code fence of the
 *  old body, then has the fewest hand runs, wins (alignHand). Same output shape
 *  as handLines. */
export function handLinesInOrder(oldBody: string, generatedBody: string): string[] {
  const oldLines = oldBody.split('\n').map(l => l.trimEnd())
  const a = oldLines.map((l, i) => ({ l, i })).filter(x => x.l.trim() !== '')
  const b = generatedBody.split('\n').map(l => l.trimEnd()).filter(l => l.trim() !== '')
  const hand = new Set<number>([...alignHand(a.map(x => x.l), b)].map(k => a[k].i))
  const out: string[] = []
  let gap = false
  oldLines.forEach((t, idx) => {
    if (!hand.has(idx)) { gap = out.length > 0; return }
    if (gap) out.push('')
    out.push(t)
    gap = false
  })
  return out
}

/** True when every non-blank line of `newBody` appears in `oldBody`, in order:
 *  the old body is the current template with lines inserted into it. */
export function isInsertionOf(oldBody: string, newBody: string): boolean {
  const want = newBody.split('\n').map(l => l.trimEnd()).filter(l => l.trim() !== '')
  let i = 0
  for (const line of oldBody.split('\n')) {
    if (i < want.length && line.trimEnd() === want[i]) i++
  }
  return i === want.length
}

/** Pure core: `updated` with the hand-written lines of block `name` (taken
 *  from `existing`) re-inserted right after that block's END marker. Lines are
 *  only rescued when `existing`'s body is not the recorded generated body. */
export function keepHandLines(existing: string, updated: string, name: string, recorded: Recorded | undefined): { text: string; moved: string[]; dropped: string[] } {
  const none = { text: updated, moved: [] as string[], dropped: [] as string[] }
  const oldBody = generatedBlockBody(existing, name)
  const newBody = generatedBlockBody(updated, name)
  if (oldBody === null || oldBody === newBody) return none
  const recordedBody = typeof recorded === 'object' && recorded !== null && typeof recorded.body === 'string' ? recorded.body : undefined
  if (newBody === null) {
    // The pass removed the block (e.g. a profile change). Only a recorded body tells hand lines apart;
    // they stay where the block stood. shortcut: with no recorded body the removal stays as before.
    if (recordedBody === undefined || oldBody === recordedBody) return none
    const moved = handLinesInOrder(oldBody, recordedBody)
    const at = new RegExp(`\\n*${blockRe(name).source}`).exec(existing)?.index
    if (moved.length === 0) return none
    if (at === undefined || updated.slice(0, at) !== existing.slice(0, at)) return { ...none, dropped: moved }
    return { text: `${updated.slice(0, at)}\n\n${moved.join('\n')}${updated.slice(at)}`, moved, dropped: [] }
  }
  if (recordedBody !== undefined ? oldBody === recordedBody : recorded !== undefined && sha(oldBody) === recorded) return none
  const known = recordedBody !== undefined
  const moved = known ? handLinesInOrder(oldBody, recordedBody) : handLines(oldBody, newBody)
  if (moved.length === 0) return none
  // an older hash-only record that does not match: the hand edit is certain, so move as before (rather spill than drop)
  if (recorded === undefined && !isInsertionOf(oldBody, newBody)) return { ...none, dropped: moved }
  const text = updated.replace(blockRe(name), (_m, b: string, body: string, e: string) =>
    `${b}${body}${e}\n\n${moved.join('\n')}`)
  return { text, moved, dropped: [] }
}

function recordPath(storeDir: string): string {
  return join(storeDir, RECORD_FILE)
}

function readRecords(storeDir: string): Records {
  try {
    const d = JSON.parse(readFileSync(recordPath(storeDir), 'utf-8'))
    return d && typeof d === 'object' && !Array.isArray(d) ? d as Records : {}
  } catch {
    return {}
  }
}

function recordBody(storeDir: string, file: string, name: string, body: string | null): void {
  // No store dir (a test tree, a fresh checkout): nothing to record into.
  if (body === null || !existsSync(storeDir)) return
  try {
    const all = readRecords(storeDir)
    const key = resolve(file)
    const cur = all[key]?.[name]
    if (typeof cur === 'object' && cur !== null && cur.body === body) return
    all[key] = { ...(all[key] ?? {}), [name]: { body } }
    atomicWriteFileSync(recordPath(storeDir), JSON.stringify(all, null, 2) + '\n', { mode: 0o600 })
  } catch (err) {
    logger.warn({ err, file, block: name }, 'generated-block-preserve: block record not written')
  }
}

/**
 * The write step of an ensure*Section pass. `existing` is the file as read,
 * `updated` the same text with block `name` regenerated. Writes only when the
 * text changes; in every case records the generated body, and before a
 * write rescues the hand-written lines of the block (see the header comment).
 * `legacyBody`, when supplied by a migrating section, recognizes its old template(s) with hand-line insertions
 * even without a full body record. Other sections retain the existing preservation policy.
 * `restoredBody`, when supplied by a section, is the generated body the section's launch fallback put back
 * into the file outside this writer (PR 3497): while the block is that body or was edited from it, its
 * lines are told apart from that body, whatever an older record says.
 * A block the shared-rules block stands for is left out, once exactly this text is in CLAUDE-details.md.
 * Returns true when the file was written.
 */
export function writeGeneratedClaudeMd(path: string, existing: string, updated: string, name: string, storeDir: string = STORE_DIR, legacyBody?: string | string[], restoredBody?: string): boolean {
  const replaced = sharedRulesReplace(existing, name) && inDetailsFile(path, name, generatedBlockBody(updated, name))
  if (replaced && generatedBlockBody(existing, name) === null) return false
  if (updated === existing && !replaced) {
    recordBody(storeDir, path, name, generatedBlockBody(updated, name))
    return false
  }
  // A section may supply its previous template for first regeneration without a body record.
  // Use it only when the old block is that template with insertions; unrelated stale text keeps the existing guard.
  const oldBody = generatedBlockBody(existing, name)
  const baselines = legacyBody === undefined ? [] : typeof legacyBody === 'string' ? [legacyBody] : legacyBody
  const baseline = oldBody === null ? undefined : baselines.find(body => isInsertionOf(oldBody, body))
  const fallback = baseline === undefined ? undefined : { body: baseline }
  const stored = readRecords(storeDir)[resolve(path)]?.[name]
  // An existing block that is byte for byte one of the section's generated templates carries no
  // hand-written line, whatever an older record says (the launch fallback of PR 3497 restores the
  // complete template outside this writer, so the record keeps naming the shortened body). Recognise it first.
  const exact = oldBody === null ? undefined : baselines.find(body => body === oldBody)
  // The same block with lines added since: those lines are the hand-written ones. Only when the
  // record's body is no longer in the block (lines of it are missing). A record whose body the block
  // still holds in full comes first: a line written again by hand that equals a template line is
  // kept, not dropped.
  const storedBody = typeof stored === 'object' && stored !== null && typeof stored.body === 'string' ? stored.body : undefined
  const recordHeld = oldBody !== null && storedBody !== undefined && isInsertionOf(oldBody, storedBody)
  const original = typeof stored === 'object' ? stored : fallback ?? stored
  // Restored outside this writer, and edited since or no longer a current template: the record still names the
  // shortened body, so the restored body tells the generated lines from the hand-written ones (a deleted line
  // is not copied back). Not while the record's body is held in the block and the restored one is not: a later
  // pass wrote the shortened body back and the receipt kept the mark of the restore (a rewrite that failed).
  const restoredIsBase = restoredBody !== undefined && oldBody !== null && (!recordHeld || isInsertionOf(oldBody, restoredBody))
  const recorded = exact !== undefined ? { body: exact }
    : restoredIsBase ? { body: restoredBody }
    : storedBody !== undefined && !recordHeld && baseline !== undefined ? { body: baseline }
    : original
  const { text, moved, dropped } = keepHandLines(existing, updated, name, recorded)
  atomicWriteFileSync(path, replaced ? withoutBlock(text, name) : text)
  recordBody(storeDir, path, name, generatedBlockBody(text, name))
  if (moved.length) {
    logger.warn({ file: path, block: name, lines: moved.filter(l => l !== '').length, dir: dirname(path) },
      'generated-block-preserve: hand-written lines found inside a generated block; moved after its END marker instead of dropping them')
  }
  if (dropped.length) {
    logger.warn({ file: path, block: name, dropped },
      'generated-block-preserve: a stale generated block with no recorded body was replaced; these lines were not in the new template and are NOT kept -- re-add any that were written by hand OUTSIDE the block')
  }
  return true
}
