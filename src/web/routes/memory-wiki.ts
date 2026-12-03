import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { MAIN_AGENT_ID } from '../../config.js'
import { getDb } from '../../db.js'
import { logger } from '../../logger.js'
import { liveFleetFileMemory, readMemoryFiles, type FileMemory } from '../agent-file-memory.js'
import { json } from '../http-helpers.js'
import { maskDeep, maskForDisplay } from '../memory-wiki-redact.js'
import type { RouteContext } from './types.js'

// Memory Wiki: a browsable, read-only view of what an agent remembers (#3220).
// Idea from the Hermes "memory-wiki" plugin (NousResearch/hermes-official-plugins, MIT); no code copied:
// Hermes reads its own state.db, this reads what Marveen already keeps.
//
//   - subjects: the comma-separated `memories.keywords` the agents write, folded (case + accents) so
//     "rádió" and "radio" are one subject; a subject page lists the memories, daily-log entries, chat
//     messages and memory files that mention it, plus related subjects
//   - days: `daily_logs`, the memories created that day and the owner's inbound channel messages
//     (`conversation_log`)
//   - files: the agent's Claude Code file memory (MEMORY.md + pages, [[wiki links]]), located the way
//     agent-file-memory.ts locates it for the agent bundle
//
// READ ONLY: every endpoint is a GET, runs SELECTs and reads the memory folder, and writes nothing.
// No LLM call. All /api/* routes sit behind the dashboard auth gate; the scoped credentials (sub-agent
// tokens, federation peers, operator/messenger/companion device keys, colleague and approver sessions)
// are deny-by-default there, so they never reach this module.
// MASKED: every string in every answer goes through maskDeep (memory-wiki-redact.ts) before it is sent,
// and each clipped text is masked BEFORE it is cut, so a cut cannot leave half a key unrecognised.

const BASE = '/api/memwiki'
const AGENT_RE = /^[a-z0-9][a-z0-9_-]{0,40}$/
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const FILE_RE = /^[\w.-]{1,120}\.md$/
// Keywords that tag a kind of entry rather than a subject.
const STOP = new Set(['napi naplo', 'daily log', 'memory', 'emlek'])

type MemRow = { id: number, agent: string, content: string, keywords: string | null, category: string, created_at: number }
type LogRow = { id: number, agent: string, date: string, content: string, created_at: number }
type ChatRow = { id: number, agent: string, text: string | null, created_at: number, direction: string }

export function fold(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[_\-–—/]+/g, ' ').replace(/\s+/g, ' ').trim()
}
const slugOf = (key: string) => key.replace(/ /g, '-')
const keyOf = (slug: string) => fold(slug.replace(/-/g, ' '))
const two = (n: number) => String(n).padStart(2, '0')
// The host's local time, the same clock the SQL `localtime` modifier uses.
const localDate = (unix: number) => {
  const d = new Date(unix * 1000)
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`
}
const localTime = (unix: number) => {
  const d = new Date(unix * 1000)
  return `${two(d.getHours())}:${two(d.getMinutes())}`
}
// Mask first, then cut: a key cut in half no longer matches its pattern.
const clip = (s: string, n: number) => {
  const m = maskForDisplay(s)
  return m.length > n ? m.slice(0, n - 1) + '…' : m
}

// 'all' = every agent at once; each row then says which agent it belongs to.
const ALL = 'all'
function agentOf(url: URL): string | null {
  const a = url.searchParams.get('agent') || MAIN_AGENT_ID
  return AGENT_RE.test(a) ? a : null
}
function scope(agent: string): { where: string, params: string[] } {
  return agent === ALL ? { where: '1 = 1', params: [] } : { where: 'agent_id = ?', params: [agent] }
}
function intParam(url: URL, name: string, def: number, max: number): number {
  const n = Number.parseInt(url.searchParams.get(name) || '', 10)
  return Number.isFinite(n) && n > 0 ? Math.min(n, max) : def
}

function memories(agent: string): MemRow[] {
  const s = scope(agent)
  return getDb().prepare(
    `SELECT id, agent_id AS agent, content, keywords, category, created_at FROM memories
     WHERE ${s.where} AND retracted_at IS NULL ORDER BY created_at DESC`,
  ).all(...s.params) as MemRow[]
}
function dailyLogs(agent: string): LogRow[] {
  const s = scope(agent)
  return getDb().prepare(
    `SELECT id, agent_id AS agent, date, content, created_at FROM daily_logs WHERE ${s.where} ORDER BY created_at DESC`,
  ).all(...s.params) as LogRow[]
}

function keyAccepted(k: string): boolean {
  return k.length >= 2 && k.length <= 60 && !STOP.has(k) && !/^\d{4} \d{2} \d{2}$/.test(k) && !/^[\d ]+$/.test(k)
}
function keywordKeys(m: MemRow): string[] {
  if (!m.keywords) return []
  return [...new Set(m.keywords.split(',').map(fold).filter(keyAccepted))]
}

// key -> label (the most used spelling), memory ids, first/last seen
function buildSubjects(mems: MemRow[]) {
  const subj = new Map<string, { labels: Map<string, number>, ids: number[], first: number, last: number }>()
  for (const m of mems) {
    if (!m.keywords) continue
    const seen = new Set<string>()
    for (const raw of m.keywords.split(',')) {
      const label = raw.trim()
      const k = fold(label)
      if (!keyAccepted(k) || seen.has(k)) continue
      seen.add(k)
      let s = subj.get(k)
      if (!s) { s = { labels: new Map(), ids: [], first: m.created_at, last: m.created_at }; subj.set(k, s) }
      s.labels.set(label, (s.labels.get(label) || 0) + 1)
      s.ids.push(m.id)
      s.first = Math.min(s.first, m.created_at)
      s.last = Math.max(s.last, m.created_at)
    }
  }
  return [...subj.entries()].map(([key, s]) => ({
    slug: slugOf(key),
    key,
    name: [...s.labels.entries()].sort((a, b) => b[1] - a[1])[0][0],
    count: s.ids.length,
    first: localDate(s.first),
    last: localDate(s.last),
    ids: s.ids,
  })).sort((a, b) => b.count - a.count || b.last.localeCompare(a.last))
}

// --- file memory -------------------------------------------------------------

type MemFile = { file: string, name: string, description: string, type: string, aliases: string, modified: string, links: string[], body: string }

// The main agent (and the 'all' view) shows the main agent's folder. An agent with no folder, or a folder
// over agent-file-memory's size cap, shows no files.
function fileMemoryOf(agent: string, fleet: Map<string, FileMemory>): FileMemory {
  return fleet.get(agent === ALL ? MAIN_AGENT_ID : agent) ?? { dir: null, shared: false }
}

function parseFile(dir: string, file: string, text: string): MemFile {
  let body = text
  const meta: Record<string, string> = {}
  const fm = text.match(/^---\n([\s\S]*?)\n---\n?/)
  if (fm) {
    body = text.slice(fm[0].length)
    for (const line of fm[1].split('\n')) {
      const m = line.match(/^\s*([a-zA-Z_]+):\s*(.*)$/)
      if (m && m[2]) meta[m[1]] = m[2].replace(/^["']|["']$/g, '')
    }
  }
  const links = [...new Set([
    ...[...body.matchAll(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g)].map(m => m[1].trim()),
    ...[...body.matchAll(/\]\(([\w.-]+\.md)(?:#[^)]*)?\)/g)].map(m => m[1]),
  ])]
  return {
    file,
    name: meta['name'] || file.replace(/\.md$/, ''),
    description: meta['description'] || '',
    type: meta['type'] || '',
    aliases: meta['aliases'] || '',
    modified: statSync(join(dir, file)).mtime.toISOString(),
    links,
    body,
  }
}

function memFiles(agent: string, fleet = liveFleetFileMemory()): { shared: boolean, files: MemFile[] } {
  const fm = fileMemoryOf(agent, fleet)
  if (!fm.dir) return { shared: false, files: [] }
  // readMemoryFiles: plain *.md files only, links not followed, size-capped.
  const read = readMemoryFiles(fm.dir)
  if (!read.ok) return { shared: fm.shared, files: [] }
  const dir = fm.dir
  return {
    shared: fm.shared,
    files: read.files.filter(f => FILE_RE.test(f.name)).map(f => parseFile(dir, f.name, f.bytes.toString('utf8'))),
  }
}

// --- handlers ----------------------------------------------------------------

function overview(agent: string, url: URL) {
  const mems = memories(agent)
  const logs = dailyLogs(agent)
  const subjects = buildSubjects(mems)
  const { files } = memFiles(agent)
  return {
    agent,
    stats: {
      memories: mems.length,
      by_category: mems.reduce<Record<string, number>>((a, m) => { a[m.category] = (a[m.category] || 0) + 1; return a }, {}),
      daily_logs: logs.length,
      subjects: subjects.length,
      files: files.filter(f => f.file !== 'MEMORY.md').length,
    },
    subjects: subjects.slice(0, intParam(url, 'subject_limit', 80, 10000)).map(({ ids: _ids, key: _key, ...s }) => s),
    days: listDays(agent, mems, logs).slice(0, intParam(url, 'day_limit', 30, 400)),
    hot: mems.filter(m => m.category === 'hot').map(m => ({ id: m.id, agent: m.agent, created: localDate(m.created_at), text: clip(m.content, 400) })),
    recent: mems.slice(0, 10).map(m => ({ id: m.id, agent: m.agent, category: m.category, created: localDate(m.created_at), text: clip(m.content, 300) })),
  }
}

function subjectList(agent: string, url: URL) {
  const q = fold(url.searchParams.get('q') || '')
  const all = buildSubjects(memories(agent))
  const hit = q ? all.filter(s => s.key.includes(q)) : all
  return { subjects: hit.slice(0, intParam(url, 'limit', 200, 2000)).map(({ ids: _ids, key: _key, ...s }) => s), total: hit.length }
}

function subjectDetail(agent: string, slug: string) {
  const key = keyOf(slug)
  if (!key) return null
  const mems = memories(agent)
  const subjects = buildSubjects(mems)
  const s = subjects.find(x => x.key === key)
  const tagged = new Set(s ? s.ids : [])
  // Text mentions count only for keys long enough not to match everywhere.
  const textMatch = key.length >= 4
  const items = mems.filter(m => tagged.has(m.id) || (textMatch && fold(m.content).includes(key)))
  const sc = scope(agent)
  const msgs = textMatch
    ? (getDb().prepare(
      `SELECT id, agent_id AS agent, text, created_at, direction FROM conversation_log
       WHERE ${sc.where} AND text IS NOT NULL AND text <> '' ORDER BY created_at DESC`,
    ).all(...sc.params) as ChatRow[]).filter(m => fold(m.text as string).includes(key))
    : []
  if (!s && !items.length && !msgs.length) return null
  const related = new Map<string, number>()
  for (const m of mems) {
    if (!tagged.has(m.id)) continue
    for (const k of keywordKeys(m)) if (k !== key) related.set(k, (related.get(k) || 0) + 1)
  }
  const names = new Map(subjects.map(x => [x.key, x.name]))
  const logs = textMatch ? dailyLogs(agent).filter(l => fold(l.content).includes(key)) : []
  const { files } = memFiles(agent)
  const fileHits = files.filter(f => fold([f.file, f.name, f.description, f.aliases].join(' ')).includes(key))
  return {
    slug: slugOf(key),
    name: s?.name || key,
    count: s?.count || 0,
    first: s?.first || (items.length ? localDate(items[items.length - 1].created_at) : null),
    last: s?.last || (items.length ? localDate(items[0].created_at) : null),
    related: [...related.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15)
      .map(([k, n]) => ({ slug: slugOf(k), name: names.get(k) || k, count: n })),
    memories: items.slice(0, 120).map(m => ({
      id: m.id, agent: m.agent, category: m.category, created: localDate(m.created_at), tagged: tagged.has(m.id), text: clip(m.content, 900),
    })),
    memories_total: items.length,
    daily: logs.slice(0, 100).map(l => ({ date: l.date, agent: l.agent, text: clip(l.content, 600) })),
    daily_total: logs.length,
    files: fileHits.map(f => ({ file: f.file, name: f.name, description: f.description })),
    messages: msgs.slice(0, 150).map(m => ({
      when: `${localDate(m.created_at)} ${localTime(m.created_at)}`, agent: m.agent, from_owner: m.direction === 'in', text: clip(m.text as string, 700),
    })),
    messages_total: msgs.length,
    messages_from_owner: msgs.filter(m => m.direction === 'in').length,
  }
}

function listDays(agent: string, mems: MemRow[], logs: LogRow[]) {
  const days = new Map<string, { date: string, logs: number, memories: number, messages_in: number, messages_out: number }>()
  const get = (d: string) => {
    let x = days.get(d)
    if (!x) { x = { date: d, logs: 0, memories: 0, messages_in: 0, messages_out: 0 }; days.set(d, x) }
    return x
  }
  for (const l of logs) if (DATE_RE.test(l.date)) get(l.date).logs++
  for (const m of mems) get(localDate(m.created_at)).memories++
  const sc = scope(agent)
  const conv = getDb().prepare(
    `SELECT date(created_at, 'unixepoch', 'localtime') AS d, direction, COUNT(*) AS n
     FROM conversation_log WHERE ${sc.where} GROUP BY d, direction`,
  ).all(...sc.params) as { d: string, direction: string, n: number }[]
  for (const c of conv) {
    if (!DATE_RE.test(c.d)) continue
    if (c.direction === 'in') get(c.d).messages_in += c.n
    else get(c.d).messages_out += c.n
  }
  return [...days.values()].sort((a, b) => b.date.localeCompare(a.date))
}

function dayDetail(agent: string, date: string) {
  const logs = dailyLogs(agent).filter(l => l.date === date).reverse()
  const mems = memories(agent).filter(m => localDate(m.created_at) === date).reverse()
  const sc = scope(agent)
  const msgs = getDb().prepare(
    `SELECT id, agent_id AS agent, text, created_at, direction FROM conversation_log
     WHERE ${sc.where} AND date(created_at, 'unixepoch', 'localtime') = ?
     ORDER BY created_at`,
  ).all(...sc.params, date) as ChatRow[]
  if (!logs.length && !mems.length && !msgs.length) return null
  const subj = new Map<string, { name: string, n: number }>()
  for (const m of mems) {
    for (const raw of (m.keywords || '').split(',')) {
      const label = raw.trim(); const k = fold(label)
      if (!keyAccepted(k)) continue
      const e = subj.get(k) || { name: label, n: 0 }; e.n++; subj.set(k, e)
    }
  }
  return {
    date,
    log: logs.map(l => ({ time: localTime(l.created_at), agent: l.agent, text: l.content })),
    memories: mems.map(m => ({ id: m.id, agent: m.agent, category: m.category, time: localTime(m.created_at), text: clip(m.content, 800) })),
    subjects: [...subj.entries()].sort((a, b) => b[1].n - a[1].n).map(([k, v]) => ({ slug: slugOf(k), name: v.name, count: v.n })),
    messages_in: msgs.filter(m => m.direction === 'in').length,
    messages_out: msgs.filter(m => m.direction !== 'in').length,
    requests: msgs.filter(m => m.direction === 'in' && m.text)
      .map(m => ({ time: localTime(m.created_at), agent: m.agent, text: clip(m.text as string, 500) })),
  }
}

// A link is either a [[name]] (the target's `name:` slug) or a markdown link to a .md file.
function resolver(files: MemFile[]) {
  const byName = new Map(files.map(x => [x.name, x.file]))
  const byFile = new Set(files.map(x => x.file))
  return (l: string): string | null => (byFile.has(l) ? l : byName.get(l) || null)
}

function fileList(agent: string) {
  const { shared, files } = memFiles(agent)
  const resolve = resolver(files)
  const back = new Map<string, number>()
  for (const f of files) {
    if (f.file === 'MEMORY.md') continue
    for (const l of f.links) { const t = resolve(l); if (t) back.set(t, (back.get(t) || 0) + 1) }
  }
  return {
    shared_with_main: agent !== MAIN_AGENT_ID && agent !== ALL && shared,
    files: files.filter(f => f.file !== 'MEMORY.md')
      .map(f => ({ file: f.file, name: f.name, description: f.description, type: f.type, modified: f.modified, backlinks: back.get(f.file) || 0, summary: /osszefoglalo|summary/.test(f.file) }))
      .sort((a, b) => Number(b.summary) - Number(a.summary) || b.modified.localeCompare(a.modified)),
  }
}

function fileDetail(agent: string, file: string) {
  if (!FILE_RE.test(file)) return null
  const { files } = memFiles(agent)
  const f = files.find(x => x.file === file)
  if (!f) return null
  const resolve = resolver(files)
  return {
    ...f,
    links: f.links.map(l => ({ name: l, file: resolve(l) })),
    // MEMORY.md is the index: it links to every page, so it is left out here as in fileList.
    backlinks: files.filter(x => x.file !== f.file && x.file !== 'MEMORY.md' && x.links.some(l => resolve(l) === f.file)).map(x => ({ file: x.file, name: x.name })),
  }
}

// Agents with something to show: the main agent, any agent with memories or a daily log, and an agent
// with chat rows that has a file-memory entry in the fleet (a real agent id, not a stray chat label).
function agentList() {
  const db = getDb()
  const count = (sql: string) => new Map((db.prepare(sql).all() as { a: string, n: number }[]).map(r => [r.a, r.n]))
  const mem = count('SELECT agent_id AS a, COUNT(*) AS n FROM memories WHERE retracted_at IS NULL GROUP BY agent_id')
  const log = count('SELECT agent_id AS a, COUNT(*) AS n FROM daily_logs GROUP BY agent_id')
  const chat = count('SELECT agent_id AS a, COUNT(*) AS n FROM conversation_log GROUP BY agent_id')
  const fleet = liveFleetFileMemory()
  const ids = new Set<string>([MAIN_AGENT_ID, ...mem.keys(), ...log.keys()])
  for (const a of chat.keys()) if (fleet.has(a)) ids.add(a)
  return [...ids].filter(a => AGENT_RE.test(a) && a !== ALL).map(a => {
    const fm = fleet.get(a)
    return {
      id: a, main: a === MAIN_AGENT_ID, memories: mem.get(a) || 0, daily_logs: log.get(a) || 0, messages: chat.get(a) || 0,
      memory_files: !fm?.dir ? 'none' : (a !== MAIN_AGENT_ID && fm.shared ? 'shared' : 'own'),
    }
  }).sort((x, y) => Number(y.main) - Number(x.main) || (y.memories + y.messages) - (x.memories + x.messages))
}

// Every answer leaves through here: masked, whatever the handler put in it.
function send(ctx: RouteContext, data: unknown, status = 200): true {
  json(ctx.res, maskDeep(data), status)
  return true
}

export async function tryHandleMemoryWiki(ctx: RouteContext): Promise<boolean> {
  const { path, method, url } = ctx
  if (path !== BASE && !path.startsWith(BASE + '/')) return false
  if (method !== 'GET') return send(ctx, { error: 'GET only' }, 405)
  const rest = path.slice(BASE.length)
  if (rest === '/agents') return send(ctx, { agents: agentList() })
  const agent = agentOf(url)
  if (!agent) return send(ctx, { error: 'bad agent' }, 400)
  try {
    if (rest === '/overview' || rest === '' || rest === '/') return send(ctx, overview(agent, url))
    if (rest === '/subjects') return send(ctx, subjectList(agent, url))
    if (rest === '/days') return send(ctx, { days: listDays(agent, memories(agent), dailyLogs(agent)) })
    if (rest === '/files') return send(ctx, fileList(agent))
    let m = rest.match(/^\/subjects\/([^/]+)$/)
    if (m) {
      let slug: string
      try { slug = decodeURIComponent(m[1]) } catch { return send(ctx, { error: 'bad subject' }, 400) }
      const d = subjectDetail(agent, slug)
      return d ? send(ctx, d) : send(ctx, { error: 'no such subject' }, 404)
    }
    m = rest.match(/^\/days\/(\d{4}-\d{2}-\d{2})$/)
    if (m) {
      const d = dayDetail(agent, m[1])
      return d ? send(ctx, d) : send(ctx, { error: 'nothing on that day' }, 404)
    }
    m = rest.match(/^\/files\/([^/]+)$/)
    if (m) {
      let name: string
      try { name = decodeURIComponent(m[1]) } catch { return send(ctx, { error: 'bad file name' }, 400) }
      const d = fileDetail(agent, name)
      return d ? send(ctx, d) : send(ctx, { error: 'no such file' }, 404)
    }
    return send(ctx, { error: 'not found' }, 404)
  } catch (e) {
    logger.warn({ path, err: (e as Error).message }, 'memwiki: request failed')
    return send(ctx, { error: 'internal error' }, 500)
  }
}
