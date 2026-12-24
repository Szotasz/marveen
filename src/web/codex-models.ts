// CODEXMODELPICK1214: the Codex models and reasoning efforts the agent forms offer as drop-downs.
//
// The source is the Codex CLI's own model cache, models_cache.json in a signed-in Codex home (codex-cli 0.172.0; Samu
// measured the fields on the owner's machine: slug, display_name, visibility "list" or "hide", default_reasoning_level,
// supported_reasoning_levels). It is the CLI's internal file, so it is read defensively: a missing, unreadable, linked,
// oversized or differently shaped file is "no list", and the form keeps its text fields. Only these fields leave the
// server, for the models the CLI itself lists ("list"): slug, display name, default effort, supported efforts. Nothing
// else of the file (its etag, client version, instructions or anything from the account) is sent, and this module
// opens no other file of the home.
//
// Which home: the agent's own Codex home when the form edits an agent that has one (the server resolves it from the
// agent's config, the request only names the agent), else the dashboard's own Codex home (CODEX_HOME, or ~/.codex),
// the one signed-in home an install has before any Codex agent is signed in (measured 2026-12-14: no agent home held a
// cache). Neither path ever comes from the request.
//
// NOT MEASURED: when Codex refreshes the cache (the owner's file changed at 17:49 on 2026-12-14 with a Codex run), and
// whether two accounts see different lists. The bundled catalog (`codex debug models --bundled`) and the app-server's
// model/list are follow-ups, not used here.

import { lstatSync, openSync, readSync, closeSync, fstatSync, constants as fsConstants } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { CODEX_LAUNCH_VALUE_RE } from './agent-engine.js'

export const CODEX_MODELS_CACHE_FILE = 'models_cache.json'
/** The largest cache read (the measured file is a few hundred KiB at most with its instructions; a bigger one is not read). */
export const CODEX_MODELS_CACHE_MAX_BYTES = 4 * 1024 * 1024
/** At most this many models go to the page; the measured cache lists 8. */
export const CODEX_MODELS_MAX = 100
const NAME_MAX = 80
const EFFORTS_MAX = 16

export interface CodexModelChoice {
  slug: string
  name: string
  defaultEffort: string | null
  efforts: string[]
}

export type CodexModelSource = 'agent' | 'install' | 'none'

export interface CodexModelList {
  models: CodexModelChoice[]
  source: CodexModelSource
  /** The cache's own fetched_at when it is a plain date string; null otherwise. */
  fetchedAt: string | null
}

/** The dashboard's own Codex home: CODEX_HOME when it is an absolute path, else ~/.codex. */
export function installCodexHome(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const v = env.CODEX_HOME
  return typeof v === 'string' && v.startsWith('/') && !v.includes('\0') ? v : join(home, '.codex')
}

/** The file's bytes, or null: a regular file only (a link is not followed), at most CODEX_MODELS_CACHE_MAX_BYTES. */
function readCacheBytes(home: string): string | null {
  const path = join(home, CODEX_MODELS_CACHE_FILE)
  try {
    if (!lstatSync(path).isFile()) return null
  } catch {
    return null
  }
  let fd: number
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
  } catch {
    return null
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.size > CODEX_MODELS_CACHE_MAX_BYTES) return null
    const buf = Buffer.alloc(st.size)
    let got = 0
    while (got < st.size) {
      const n = readSync(fd, buf, got, st.size - got, got)
      if (n <= 0) break
      got += n
    }
    return buf.subarray(0, got).toString('utf8')
  } catch {
    return null
  } finally {
    try { closeSync(fd) } catch { /* closed */ }
  }
}

const isPlainText = (s: string) => !/[\u0000-\u001f\u007f\u2028\u2029]/.test(s)

function effortWord(v: unknown): string | null {
  const w = typeof v === 'string' ? v : (v && typeof v === 'object' ? (v as Record<string, unknown>).effort : undefined)
  return typeof w === 'string' && CODEX_LAUNCH_VALUE_RE.test(w) ? w : null
}

/** One cache entry as a choice, or null when it is not a listed model of a valid shape. */
export function codexModelChoice(raw: unknown): CodexModelChoice | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const m = raw as Record<string, unknown>
  if (m.visibility !== 'list') return null
  const slug = m.slug
  if (typeof slug !== 'string' || !CODEX_LAUNCH_VALUE_RE.test(slug)) return null
  const dn = m.display_name
  const name = typeof dn === 'string' && dn.trim() && dn.length <= NAME_MAX && isPlainText(dn) ? dn.trim() : slug
  const levels = Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : []
  const efforts: string[] = []
  for (const l of levels.slice(0, EFFORTS_MAX)) {
    const w = effortWord(l)
    if (w && !efforts.includes(w)) efforts.push(w)
  }
  const d = effortWord(m.default_reasoning_level)
  return { slug, name, defaultEffort: d && (efforts.length === 0 || efforts.includes(d)) ? d : null, efforts }
}

/** The listed models of one home's cache, or null when the home has no readable cache of the known shape. */
export function readCodexModelCache(home: string): { models: CodexModelChoice[], fetchedAt: string | null } | null {
  const text = readCacheBytes(home)
  if (text === null) return null
  let data: unknown
  try { data = JSON.parse(text) } catch { return null }
  const list = Array.isArray(data) ? data : (data && typeof data === 'object' ? (data as Record<string, unknown>).models : undefined)
  if (!Array.isArray(list)) return null
  const models: CodexModelChoice[] = []
  for (const raw of list) {
    const c = codexModelChoice(raw)
    if (c && !models.some((x) => x.slug === c.slug)) models.push(c)
    if (models.length >= CODEX_MODELS_MAX) break
  }
  const f = data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>).fetched_at : undefined
  const fetchedAt = typeof f === 'string' && f.length <= 40 && /^[0-9T:.+\-Z ]+$/.test(f) ? f : null
  return { models, fetchedAt }
}

/**
 * The list for a form: the agent's own home first (when given and it has a cache with at least one model), then the
 * install's. An empty list with source "none" means neither had one; the form keeps its text fields.
 */
export function codexModelList(agentHome: string | null, installHome: string): CodexModelList {
  if (agentHome) {
    const own = readCodexModelCache(agentHome)
    if (own && own.models.length > 0) return { models: own.models, source: 'agent', fetchedAt: own.fetchedAt }
  }
  const inst = readCodexModelCache(installHome)
  if (inst && inst.models.length > 0) return { models: inst.models, source: 'install', fetchedAt: inst.fetchedAt }
  return { models: [], source: 'none', fetchedAt: null }
}
