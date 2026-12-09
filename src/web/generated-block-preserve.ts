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
// is recorded by hash in store/generated-blocks.json. Before a replace, a body
// whose hash is NOT the recorded one has been edited by hand; its lines that
// the new template does not contain are moved right after the END marker, so
// they survive outside the block and every later replace. A body whose hash IS
// the recorded one is pure generator output and is replaced as before, so a
// template change never spills old template lines into the file.
//
// With NO recorded hash (the first pass after this guard shipped, or a store
// that was reset) the two cases cannot be told apart by hash. Then the lines
// are rescued only when the old body is the new template with lines inserted
// (the 2026-10-13 case); a body that also lacks template lines is a stale
// template and is replaced, but the dropped lines go to a WARN in the log,
// never silently.

const RECORD_FILE = 'generated-blocks.json'

type Records = Record<string, Record<string, string>>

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

/** Pure core: `updated` with the hand-written lines of block `name` (taken
 *  from `existing`) re-inserted right after that block's END marker. Lines are
 *  only rescued when `existing`'s body hash differs from `recordedSha`. */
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

export function keepHandLines(existing: string, updated: string, name: string, recordedSha: string | undefined): { text: string; moved: string[]; dropped: string[] } {
  const none = { text: updated, moved: [] as string[], dropped: [] as string[] }
  const oldBody = generatedBlockBody(existing, name)
  const newBody = generatedBlockBody(updated, name)
  if (oldBody === null || newBody === null || oldBody === newBody) return none
  if (recordedSha !== undefined && sha(oldBody) === recordedSha) return none
  const moved = handLines(oldBody, newBody)
  if (moved.length === 0) return none
  if (recordedSha === undefined && !isInsertionOf(oldBody, newBody)) return { ...none, dropped: moved }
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
    const h = sha(body)
    if (all[key]?.[name] === h) return
    all[key] = { ...(all[key] ?? {}), [name]: h }
    atomicWriteFileSync(recordPath(storeDir), JSON.stringify(all, null, 2) + '\n', { mode: 0o600 })
  } catch (err) {
    logger.warn({ err, file, block: name }, 'generated-block-preserve: hash record not written')
  }
}

/**
 * The write step of an ensure*Section pass. `existing` is the file as read,
 * `updated` the same text with block `name` regenerated. Writes only when the
 * text changes; in every case records the generated body's hash, and before a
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
      'generated-block-preserve: a stale generated block with no recorded hash was replaced; these lines were not in the new template and are NOT kept -- re-add any that were written by hand OUTSIDE the block')
  }
  return true
}
