// MEMSOURCE1223: which external content a session had read before it wrote a memory.
//
// A page, a mail or a pull request an agent read can shape what it later saves as its own memory, and the saved row
// says nothing about it. Two facts already existed apart from each other: the content-notice hook knows which session
// read external content, and the helper's process knows which session is saving. This module joins them, on the server,
// so the model fills in neither half.
//
// memories.external_sources has three states, and they must not be mixed up:
//   NULL       unknown: the writer sent no session id (raw curl, an import, a row older than the column), or a read of
//              its session could not be reported
//   '[]'       the session was named and no external read is recorded for it
//   '["x"]'    the session had read these sources before the write; a last item '(more)' = the list is not complete
// It is a label, not a gate: nothing is refused. It says what was read BEFORE the write, not that the text came from
// there. The session id is self-reported, as X-Agent-Id is.
import type { IncomingMessage } from 'node:http'
import { readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { STORE_DIR } from './config.js'
import { getDb } from './db.js'

const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,128}$/
const MAX_SOURCES_PER_READ = 5
/** One row lists at most this many; the overflow is named, never dropped silently. */
export const MAX_SOURCES_PER_MEMORY = 50
/** Closes a list that is not complete: it was cut, or a part of what was read is unknown. */
export const MORE_SOURCES = '(more)'
const KEEP_SECS = 90 * 86400

export function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID_RE.test(value)
}

/** The writer's session (X-Session-Id), or undefined when absent or malformed. */
export function sessionIdFrom(req: IncomingMessage): string | undefined {
  const raw = req.headers?.['x-session-id']
  return isSessionId(raw) ? raw : undefined
}

/** A host or a short tag (`web-search`, `mcp:gmail`, `bash:gh`). It is shown next to memories, so no free text. */
export function cleanSource(value: unknown): string {
  return typeof value === 'string' ? value.toLowerCase().replace(/[^a-z0-9.:_-]/g, '').slice(0, 100) : ''
}

// The hook puts a `<session>.<random hex>` file here before it reports a read and removes it once the server took the report, so
// a report that failed, or a hook that was killed on the way, leaves its file behind. Read at call time, for the tests.
const UNREPORTED_FILE_RE = /^[A-Za-z0-9_-]{8,128}\.[0-9a-f]{16}$/
const unreportedDir = () => process.env.UNREPORTED_READS_DIR || join(STORE_DIR, 'unreported-reads')

/** null = the folder is there but cannot be read, so nobody can tell. */
function unreportedFiles(): string[] | null {
  try {
    return readdirSync(unreportedDir())
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null // absent: no report has failed on this install
  }
}

function pruneUnreported(before: number): void {
  for (const name of unreportedFiles() ?? []) {
    if (!UNREPORTED_FILE_RE.test(name)) continue // the folder can be set by an environment variable: only our own files go
    const file = join(unreportedDir(), name)
    try {
      if (statSync(file).mtimeMs < before * 1000) rmSync(file)
    } catch {
      // its hook removed it in the meantime
    }
  }
}

/**
 * Records one read; returns how many sources were stored. `more`: the sender had more sources than it named. That, or a
 * list cut here, is kept as a (more) row of the session; cleanSource takes the parentheses off, so no source can pose as it.
 */
export function recordExternalRead(
  sessionId: string, sources: unknown[], agentId: string | null, now = Math.floor(Date.now() / 1000), more = false,
): number {
  const all = [...new Set(sources.map(cleanSource).filter(Boolean))]
  const clean = all.slice(0, MAX_SOURCES_PER_READ)
  const marks = clean.length > 0 && (more || all.length > clean.length) ? [MORE_SOURCES] : []
  const db = getDb()
  const upsert = db.prepare(`
    INSERT INTO external_reads (session_id, source, agent_id, reads, first_at, last_at) VALUES (?, ?, ?, 1, ?, ?)
    ON CONFLICT(session_id, source) DO UPDATE SET reads = reads + 1, last_at = excluded.last_at`)
  db.transaction(() => {
    for (const source of [...clean, ...marks]) upsert.run(sessionId, source, agentId, now, now)
    db.prepare('DELETE FROM external_reads WHERE last_at < ?').run(now - KEEP_SECS)
  })()
  pruneUnreported(now - KEEP_SECS)
  return clean.length
}

/** The sources a session has read so far, or null (unknown) without a session id. A read that was never reported is unknown too. */
export function sessionSources(sessionId: string | undefined): string[] | null {
  if (!sessionId) return null
  const named = (getDb().prepare('SELECT source FROM external_reads WHERE session_id = ? ORDER BY first_at, source').all(sessionId) as { source: string }[])
    .map((r) => r.source)
  const lost = unreportedFiles()?.some((f) => f.startsWith(`${sessionId}.`)) ?? true
  return mergeSources(named, lost ? null : [])
}

export function parseSources(stored: unknown): string[] | null {
  if (typeof stored !== 'string') return null
  try {
    const v: unknown = JSON.parse(stored)
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : null
  } catch {
    return null
  }
}

/** Joins what was known with what this write adds. A named source never disappears; "nothing read" and a complete list need both halves known. */
export function mergeSources(a: string[] | null, b: string[] | null): string[] | null {
  const all = [...new Set([...(a ?? []), ...(b ?? [])])].filter((s) => s !== MORE_SOURCES)
  if (all.length === 0) return a === null || b === null ? null : []
  const incomplete = all.length > MAX_SOURCES_PER_MEMORY || a === null || b === null || a.includes(MORE_SOURCES) || b.includes(MORE_SOURCES)
  return incomplete ? [...all.slice(0, MAX_SOURCES_PER_MEMORY), MORE_SOURCES] : all
}

export function memorySources(id: number): string[] | null {
  const row = getDb().prepare('SELECT external_sources FROM memories WHERE id = ?').get(id) as { external_sources: string | null } | undefined
  return parseSources(row?.external_sources)
}

/**
 * Labels a memory after its text was written. `inherited` are the labels of the texts this one was built from: the
 * row's own previous state on an edit, the replaced rows on a superseding save.
 */
export function labelMemory(id: number, sessionId: string | undefined, inherited: Array<string[] | null> = []): string[] | null {
  const sources = [...inherited, sessionSources(sessionId)].reduce(mergeSources, []) // the older sources first; the [] makes a lone list pass the cap too
  getDb().prepare('UPDATE memories SET external_sources = ? WHERE id = ?').run(sources === null ? null : JSON.stringify(sources), id)
  return sources
}
