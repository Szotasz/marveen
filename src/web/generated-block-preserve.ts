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

/** Indexes of `a` not matched to `b` in one maximal common subsequence, matched early or late. */
function alignHand(a: string[], b: string[], late: boolean): Set<number> {
  const A = late ? [...a].reverse() : a
  const Bv = late ? [...b].reverse() : b
  // lcs[i][j] = LCS length of A[i..] and Bv[j..]
  const lcs = Array.from({ length: A.length + 1 }, () => new Array<number>(Bv.length + 1).fill(0))
  for (let i = A.length - 1; i >= 0; i--) {
    for (let j = Bv.length - 1; j >= 0; j--) {
      lcs[i][j] = A[i] === Bv[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
    }
  }
  const hand = new Set<number>()
  let i = 0
  let j = 0
  while (i < A.length) {
    if (j < Bv.length && A[i] === Bv[j] && lcs[i][j] === lcs[i + 1][j + 1] + 1) { i++; j++ }
    else if (j < Bv.length && lcs[i][j + 1] === lcs[i][j]) j++
    else { hand.add(late ? A.length - 1 - i : i); i++ }
  }
  return hand
}

/** How often the lines switch between hand and generated: fewer switches = runs kept whole on both sides. */
function switches(hand: Set<number>, n: number): number {
  let r = 0
  for (let k = 1; k < n; k++) if (hand.has(k) !== hand.has(k - 1)) r++
  return r
}

/** Non-blank lines of `oldBody` that are not part of `generatedBody`, compared
 *  in order: a longest common subsequence of the non-blank lines, matched as
 *  early as possible, so a hand line equal to a generated line (a repeated line,
 *  a code fence) is still a hand line. Same output shape as handLines. */
export function handLinesInOrder(oldBody: string, generatedBody: string): string[] {
  const oldLines = oldBody.split('\n').map(l => l.trimEnd())
  const a = oldLines.map((l, i) => ({ l, i })).filter(x => x.l.trim() !== '')
  const b = generatedBody.split('\n').map(l => l.trimEnd()).filter(l => l.trim() !== '')
  // Two maximal alignments: generated lines matched as early as possible, and as late as possible. A hand run
  // that repeats template lines (a fence opener) stays whole in only one of them, so the one that switches
  // less often between hand and generated lines wins (ties: early). shortcut: two candidates, not the minimum
  // over all alignments; enough for one hand run before or after a repeated template run, revisit if a review
  // finds a split run between two.
  const lines = a.map(x => x.l)
  const early = alignHand(lines, b, false)
  const late = alignHand(lines, b, true)
  const pick = switches(late, a.length) < switches(early, a.length) ? late : early
  const hand = new Set<number>([...pick].map(k => a[k].i))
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
 * Returns true when the file was written.
 */
export function writeGeneratedClaudeMd(path: string, existing: string, updated: string, name: string, storeDir: string = STORE_DIR): boolean {
  if (updated === existing) {
    recordBody(storeDir, path, name, generatedBlockBody(updated, name))
    return false
  }
  const recorded = readRecords(storeDir)[resolve(path)]?.[name]
  const { text, moved, dropped } = keepHandLines(existing, updated, name, recorded)
  atomicWriteFileSync(path, text)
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
